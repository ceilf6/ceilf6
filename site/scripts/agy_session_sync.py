#!/usr/bin/env python3
"""Read-only multi-session incremental sync daemon for `wangjinghong.com/creation`.

Design guarantees:
1. 100% physical zero-interference read-only collection: only opens transcript/history/.git
   files with read-only descriptors (`"r"`) and snapshots `ps`; never touches `.lock` files
   in target workspaces or `~/.gemini/antigravity-cli/presence/`, and never spawns `git`
   or `colab` subprocesses in target workspaces.
2. Three-stage outbound redaction + four-stage UTF-8 byte truncation (`<= 24576` B/step,
   `<= 12288` B runtime snapshot, `<= 32768` B wire batch) preserving ML/systems research
   hyperparameters (`codebook`, `keypoint`, `passthrough`, `pass_at_*`, `token_*`, etc.).
3. Per-session isolated state & flock files (`~/.cache/agy-session-sync/sessions/<slug>--<hash12>.json`),
   contiguous cursor advancement with write-ahead gap tracking, `open_after` multi-page
   open-step reconciliation, and `config.json` `mtime` hot-reload.
"""

from __future__ import annotations

import abc
import argparse
from dataclasses import dataclass, field
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import signal
import ssl
import subprocess
import sys
import time
from typing import Any, Callable
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

# ---------------------------------------------------------------------------
# Constants & Protocol Limits
# ---------------------------------------------------------------------------

SESSION_SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")

MAX_WIRE_BODY_BYTES = 32_768
MAX_STEP_JSON_BYTES = 24_576
MAX_RUNTIME_JSON_BYTES = 12_288

STAGE_B_THINKING_BYTES = 6_144
STAGE_B_TOOL_CALLS_BYTES = 6_144
STAGE_B_TOOL_SUMMARY_BYTES = 448
STAGE_B_TOOL_MAX_ITEMS = 10
STAGE_B_TOOL_CONTENT_HEAD = 2_800
STAGE_B_TOOL_CONTENT_TAIL = 900
STAGE_B_TOOL_CONTENT_MAX = 4_096
STAGE_B_PROSE_CONTENT_HEAD = 7_168
STAGE_B_PROSE_CONTENT_TAIL = 2_048
STAGE_B_PROSE_CONTENT_MAX = 10_240

RUNTIME_TASK_TITLE_BYTES = 384
RUNTIME_MAX_TASKS = 16

MAX_STEPS_PER_BATCH = 50
MAX_ENTRIES_PER_BATCH = 500

DEFAULT_POLL_INTERVAL_SEC = 5.0
DEFAULT_HEARTBEAT_INTERVAL_SEC = 60.0
DEFAULT_CORRUPT_GRACE_SEC = 30.0
DEFAULT_GAP_GRACE_SEC = 60.0
TRANSIENT_BACKOFF_STEPS = (15.0, 30.0, 60.0)

DEFAULT_CONFIG_PATH = Path.home() / ".config/agy-session-sync/config.json"
DEFAULT_STATE_DIR = Path.home() / ".cache/agy-session-sync"
DEFAULT_RUNTIME_INSTALL_DIR = Path.home() / ".local/share/agy-session-sync"
LAUNCHD_LABEL = "com.wangjinghong.agy-session-sync"


LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def validate_session_slug(raw_slug: Any) -> str:
    """Validate single-segment lowercase slug (`1..64` chars) before any file or API access."""
    if not isinstance(raw_slug, str):
        raise ValueError("invalid_slug: slug must be a string.")
    slug = raw_slug.strip()
    if not SESSION_SLUG_RE.fullmatch(slug):
        raise ValueError(
            f"invalid_slug: {raw_slug!r} must match ^[a-z0-9](?:[a-z0-9-]{{0,62}}[a-z0-9])?$"
        )
    return slug


def validate_server_origin(raw_origin: Any) -> str:
    """Enforce `https://` for all non-loopback sync endpoints to protect Bearer sync tokens."""
    if not isinstance(raw_origin, str) or not raw_origin.strip():
        raise ValueError("invalid_server_origin: server_origin must be a non-empty URL.")
    cleaned = raw_origin.strip().rstrip("/")
    parsed = urllib.parse.urlsplit(cleaned)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if not host or parsed.query or parsed.fragment or (parsed.path and parsed.path != "/"):
        raise ValueError(f"invalid_server_origin: {raw_origin!r} must be a bare origin URL.")
    if scheme == "https":
        return cleaned
    if scheme == "http" and host in LOOPBACK_HOSTS:
        return cleaned
    raise ValueError(
        f"insecure_server_origin: non-loopback server_origin {raw_origin!r} must use https://"
    )


def strip_illegal_control_chars(text: str, *, allow_newlines: bool = True) -> str:
    """Strip C0/C1 control chars and lone surrogates rejected by `creation.services`."""
    if not text:
        return ""
    out: list[str] = []
    for ch in text:
        if allow_newlines and ch in ("\t", "\n", "\r"):
            out.append(ch)
            continue
        if not allow_newlines and ch == "\t":
            out.append(" ")
            continue
        code = ord(ch)
        if code < 32 or code == 127 or (0x80 <= code <= 0x9F):
            continue
        if unicodedata.category(ch) == "Cs":
            continue
        out.append(ch)
    return "".join(out)


def _safe_nonneg_int(val: Any) -> int:
    if isinstance(val, bool) or val is None:
        return 0
    try:
        return max(0, int(val))
    except (TypeError, ValueError):
        return 0


# ---------------------------------------------------------------------------
# Authoritative `compute_step_payload_hash` (Byte-Identical to `creation.services`)
# ---------------------------------------------------------------------------


def compute_step_payload_hash(step: dict[str, Any]) -> str:
    """Compute canonical SHA-256 hex digest over the 10 content fields (byte-identical to `creation.services`)."""
    raw_calls = step.get("toolCalls")
    if isinstance(raw_calls, str):
        raise TypeError("toolCalls must be a parsed list of dicts, not a serialized string.")
    normalized_calls: list[dict[str, str]] = []
    for item in raw_calls or []:
        if not isinstance(item, dict):
            raise TypeError("Each toolCalls item must be a dict.")
        normalized_calls.append(
            {
                "name": str(item.get("name") or ""),
                "status": str(item.get("status") or ""),
                "summary": str(item.get("summary") or ""),
            }
        )

    canonical_obj = {
        "kind": str(step.get("kind") or ""),
        "status": str(step.get("status") or ""),
        "createdAtSource": str(step.get("createdAtSource") or ""),
        "modelName": str(step.get("modelName") or ""),
        "thinkingText": str(step.get("thinkingText") or ""),
        "toolCalls": normalized_calls,
        "contentMd": str(step.get("contentMd") or ""),
        "inputTokens": int(step.get("inputTokens") or 0),
        "outputTokens": int(step.get("outputTokens") or 0),
        "cacheReadTokens": int(step.get("cacheReadTokens") or 0),
    }
    encoded = json.dumps(
        canonical_obj,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


# ---------------------------------------------------------------------------
# Pure Read-Only Git Branch Reader (§5.1)
# ---------------------------------------------------------------------------

HEX40_RE = re.compile(r"^[0-9a-fA-F]{40}$")


def read_git_branch_readonly(workspace_path: str | Path | None) -> str:
    """Read current git branch or `detached@<sha7>` using only `os.stat` + `open(..., 'r')`."""
    if not workspace_path:
        return ""
    try:
        ws = Path(workspace_path)
        dot_git = ws / ".git"
        if dot_git.is_dir():
            git_dir = dot_git
        elif dot_git.is_file():
            with dot_git.open("r", encoding="utf-8", errors="replace") as fh:
                first_line = fh.readline().strip()
            if not first_line.startswith("gitdir:"):
                return ""
            raw_gitdir = first_line[len("gitdir:") :].strip()
            if not raw_gitdir:
                return ""
            if os.path.isabs(raw_gitdir):
                git_dir = Path(raw_gitdir)
            else:
                git_dir = Path(os.path.normpath(os.path.join(str(ws), raw_gitdir)))
        else:
            return ""

        head_file = git_dir / "HEAD"
        with head_file.open("r", encoding="utf-8", errors="replace") as fh:
            head_line = fh.readline().strip()
        if head_line.startswith("ref: refs/heads/"):
            return head_line[len("ref: refs/heads/") :].strip()[:120]
        if HEX40_RE.fullmatch(head_line):
            return f"detached@{head_line[:7].lower()}"
        if head_line.startswith("ref: "):
            return head_line[len("ref: ") :].strip()[:120]
        return ""
    except OSError:
        return ""


# ---------------------------------------------------------------------------
# Three-Stage Dual-Layer Outbound Redaction Pipeline (§5.2)
# ---------------------------------------------------------------------------

HOME_USER_PATH_RE = re.compile(r"/Users/[A-Za-z0-9._-]+")

ENV_VAR_REF_RE = re.compile(
    r"--(?:password|passcode|new-passcode|token|secret)-env(?:\s+|=)(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1"
)

# Case-sensitive true identifier segment splitter (v20 r19-seat01-R2)
IDENT_SEG_RE = re.compile(r"[A-Z]+(?=[A-Z][a-z]|[^A-Za-z]|$)|[A-Z]?[a-z]+|\d+")

FUSED_SENSITIVE_SEG_RE = re.compile(
    r"^(?:.*(?:password|passwords|passcode|passcodes|passwd|passphrase|passphrases|"
    r"credential|credentials|seedphrase|seedphrases|mnemonic|mnemonics)|"
    r".*(?:secret|secrets)|"
    r"(?:api|access|secret|private|session|auth|refresh|bearer|csrf|sync|write|client|"
    r"user|db|admin|root|bot|hf|gh|github|npm|pypi|aws|ssh|jwt|oauth|master|signing|"
    r"webhook|service)(?:tokens?|keys?|pass(?:word|code|wd|phrase)?|secrets?|pwds?|pws?|"
    r"codes?|pins?|creds?|cookies?|salts?))$"
)

NON_SECRET_TOKEN_KEYS = frozenset(
    {
        "maxtokens",
        "maxnewtokens",
        "mintokens",
        "numtokens",
        "inputtokens",
        "outputtokens",
        "cachereadtokens",
        "cachecreationtokens",
        "prompttokens",
        "completiontokens",
        "totaltokens",
        "reasoningtokens",
        "tokenizer",
        "tokenizername",
        "tokenizersparallelism",
        "passat1",
        "passat5",
        "passat10",
        "passatk",
        "passrate",
        "numpasses",
        "forwardpass",
        "bypass",
    }
)

PASS_METRIC_RE = re.compile(
    r"(?i)^(?:pass[_-]?(?:at[_-]?(?:\d+|k)|rate)|num[_-]?passes|forward[_-]?pass)$"
)
NON_SECRET_CODE_KEY_RE = re.compile(
    r"(?i)^(?:exit|status|return|ret|http|error|err|resp|response|lang|language|"
    r"country|region|postal|zip|area|op|byte|char|color|hash)[_-]?codes?$"
)
TOKEN_SUFFIX_METRIC_RE = re.compile(
    r"(?i)^(?:(?:max|min|num|total|input|output|prompt|completion|reasoning|cached?|"
    r"cache[_-]?read|cache[_-]?creation|new|eval|train|gen|context|target)[_-]?)+tokens$"
)
TOKEN_PREFIX_METRIC_RE = re.compile(
    r"(?i)^tokens?[_-](?:counts?|ids?|usage|lengths?|len|types?|budgets?|limits?|"
    r"per[_-]?sec(?:ond)?|rates?|logits?|embeddings?|index|indices|masks?|offsets?|"
    r"positions?|pos|maps?|dicts?|lists?|arrays?|sizes?|dims?|shapes?|scores?|probs?|"
    r"weights?|num|total|max|min)$"
)
TOKENIZER_KEY_RE = re.compile(
    r"(?i)^tokenizers?(?:[_-]?(?:name|path|parallelism|class|type))?$"
)

SENSITIVE_CRED_MODIFIER_SEGS = frozenset(
    {
        "secret",
        "secrets",
        "pass",
        "password",
        "passwords",
        "passcode",
        "passcodes",
        "passwd",
        "passphrase",
        "passphrases",
        "salt",
        "salts",
        "mnemonic",
        "mnemonics",
        "api",
        "access",
        "refresh",
        "private",
        "authorization",
        "auth",
        "cookie",
        "cookies",
        "csrf",
        "session",
        "credential",
        "credentials",
        "cred",
        "creds",
        "write",
        "sync",
        "bearer",
        "jwt",
        "pwd",
        "pwds",
        "pw",
        "pws",
        "psk",
        "otp",
        "pin",
        "pins",
        "ak",
        "sk",
        "key",
        "keys",
        "code",
        "codes",
    }
)

SENSITIVE_EXACT_SEGS = (
    SENSITIVE_CRED_MODIFIER_SEGS
    - {"api", "access", "refresh", "private", "session", "write", "sync"}
) | {"token", "tokens"}

SAFE_RESEARCH_VARS_LOWER = frozenset(
    {
        "model",
        "model_name",
        "model_path",
        "base_model",
        "ckpt",
        "checkpoint",
        "dtype",
        "torch_dtype",
        "name",
        "exp_name",
        "run_name",
        "task",
        "split",
        "subset",
        "optimizer",
        "scheduler",
        "dataset",
        "benchmark",
        "output_dir",
        "save_dir",
        "log_dir",
        "cache_dir",
        "work_dir",
        "cwd",
        "lr",
        "learning_rate",
        "weight_decay",
        "warmup_ratio",
        "warmup_steps",
        "batch_size",
        "micro_batch_size",
        "per_device_train_batch_size",
        "per_device_eval_batch_size",
        "gradient_accumulation_steps",
        "epochs",
        "num_epochs",
        "max_steps",
        "eval_steps",
        "save_steps",
        "temperature",
        "top_p",
        "top_k",
        "beam_size",
        "max_length",
        "seq_len",
        "context_length",
        "device",
        "gpu",
        "gpus",
        "gpu_tier",
        "cuda_visible_devices",
        "world_size",
        "tp_size",
        "pp_size",
        "workers",
        "num_workers",
        "seed",
        "random_seed",
        "mode",
        "condition",
        "conditions",
        "stage",
        "phase",
        "slot",
        "session_name",
        "session_tag",
        "backend",
        "engine",
        "format",
        "lang",
        "encoding",
        "codebook",
        "codebooks",
        "codec",
        "codecs",
        "codepoint",
        "codepoints",
        "codebase",
        "keypoint",
        "keypoints",
        "keyboard",
        "keyframe",
        "keyframes",
        "monkey",
        "sketch",
        "spinner",
        "passthrough",
        "bypass",
        "region",
        "zone",
        "host",
        "port",
        "timeout",
        "retries",
    }
)


def split_identifier_segments(name: str) -> list[str]:
    return [seg.lower() for seg in IDENT_SEG_RE.findall(name) if not seg.isdigit()]


def _has_seed_phrase_pair(segs: list[str]) -> bool:
    return any(
        segs[i] == "seed" and segs[i + 1] in {"phrase", "phrases", "words"}
        for i in range(len(segs) - 1)
    )


def is_non_secret_token_key(name: str) -> bool:
    stripped = name.strip().lstrip("-")
    if not stripped:
        return False
    norm = re.sub(r"[-_]", "", stripped).lower()
    if (
        norm in NON_SECRET_TOKEN_KEYS
        or PASS_METRIC_RE.fullmatch(stripped)
        or NON_SECRET_CODE_KEY_RE.fullmatch(stripped)
    ):
        return True
    segs = split_identifier_segments(stripped)
    if _has_seed_phrase_pair(segs) or any(
        seg in SENSITIVE_CRED_MODIFIER_SEGS or FUSED_SENSITIVE_SEG_RE.fullmatch(seg)
        for seg in segs
    ):
        return False
    if (
        TOKEN_SUFFIX_METRIC_RE.fullmatch(stripped)
        or TOKEN_PREFIX_METRIC_RE.fullmatch(stripped)
        or TOKENIZER_KEY_RE.fullmatch(stripped)
    ):
        return True
    return False


def is_sensitive_key_name(name: str) -> bool:
    stripped = name.strip().lstrip("-_")
    if not stripped:
        return False
    leaf = stripped.split(".")[-1].split("/")[-1].lstrip("-_")
    for target in (stripped, leaf) if leaf and leaf != stripped else (stripped,):
        if is_non_secret_token_key(target):
            return False
    for target in (stripped, leaf) if leaf and leaf != stripped else (stripped,):
        segs = split_identifier_segments(target)
        if _has_seed_phrase_pair(segs) or any(
            seg in SENSITIVE_EXACT_SEGS or FUSED_SENSITIVE_SEG_RE.fullmatch(seg)
            for seg in segs
        ):
            return True
    return False


# Bidirectional `--*-stdin` command & heredoc line scanner (v20 r19-seat01-R1)
STDIN_FLAG_RE = re.compile(
    r"--(?:password|passcode|new-passcode|token|secret)-stdin\b"
)
FENCED_BLOCK_RE = re.compile(
    r"(?m)(^[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n)([\s\S]*?)(^[ \t]*\2[ \t]*$|\Z)"
)
INLINE_BACKTICK_STDIN_RE = re.compile(
    r"`[^`\r\n]*--(?:password|passcode|new-passcode|token|secret)-stdin\b[^`\r\n]*`"
)
HEREDOC_OPEN_RE = re.compile(
    r"(?<!<)<<(?!<)(-?)\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2"
)
CONT_START_RE = re.compile(r"^[ \t]*(?:\|&?|\|\||&&)(?:[ \t]|$)")
CONT_END_RE = re.compile(r"(?:\|&?|\|\||&&|\\)[ \t]*\r?\n?$")
SUBSHELL_CLOSE_PIPE_RE = re.compile(r"^[ \t]*[)}][ \t]*(?:\|&?|\|\||&&)")
SUBSHELL_OPEN_RE = re.compile(r"(?:^[ \t]*[({]|[({][ \t]*\r?\n?$)")


def scrub_stdin_commands(text: str) -> str:
    if "--" not in text or "-stdin" not in text:
        return text

    def _fenced_repl(match: re.Match[str]) -> str:
        open_line, _ticks, body, close_line = (
            match.group(1),
            match.group(2),
            match.group(3),
            match.group(4),
        )
        if STDIN_FLAG_RE.search(body):
            nl = "\n" if not close_line or close_line.startswith(("`", "~", " ", "\t")) else ""
            return f"{open_line}[REDACTED: credential-stdin command]\n{close_line}"
        return match.group(0)

    text = FENCED_BLOCK_RE.sub(_fenced_repl, text)
    text = INLINE_BACKTICK_STDIN_RE.sub("`[REDACTED: credential-stdin command]`", text)

    if not STDIN_FLAG_RE.search(text):
        return text

    lines = text.splitlines(keepends=True)
    n = len(lines)
    heredoc_open_to_close: dict[int, int] = {}
    heredoc_close_to_open: dict[int, int] = {}

    idx = 0
    while idx < n:
        m = HEREDOC_OPEN_RE.search(lines[idx])
        if m:
            delim = m.group(3)
            cur = idx + 1
            closed_end: int | None = None
            while cur < n:
                if lines[cur].strip() == delim:
                    closed_end = cur
                    break
                cur += 1
            if closed_end is not None:
                heredoc_open_to_close[idx] = closed_end
                heredoc_close_to_open[closed_end] = idx
                idx = closed_end + 1
                continue
        idx += 1

    intervals: list[tuple[int, int]] = []
    for i, line in enumerate(lines):
        if not STDIN_FLAG_RE.search(line):
            continue
        start = i
        steps_up = 0
        while start > 0 and steps_up < 50:
            steps_up += 1
            cur_line = lines[start]
            prev_idx = start - 1
            prev_line = lines[prev_idx]

            if SUBSHELL_CLOSE_PIPE_RE.search(cur_line):
                sub_idx = prev_idx
                found_open: int | None = None
                for _ in range(25):
                    if sub_idx < 0:
                        break
                    if SUBSHELL_OPEN_RE.search(lines[sub_idx]):
                        found_open = sub_idx
                        break
                    sub_idx -= 1
                if found_open is not None:
                    start = found_open
                    continue

            if CONT_START_RE.search(cur_line):
                if prev_idx in heredoc_close_to_open:
                    start = heredoc_close_to_open[prev_idx]
                else:
                    start = prev_idx
                continue

            if prev_idx in heredoc_close_to_open:
                hd_open = heredoc_close_to_open[prev_idx]
                if CONT_END_RE.search(lines[hd_open]):
                    start = hd_open
                    continue

            if CONT_END_RE.search(prev_line):
                start = prev_idx
                continue
            break

        end = i
        changed = True
        while changed:
            changed = False
            for k in range(start, end + 1):
                if k in heredoc_open_to_close and heredoc_open_to_close[k] > end:
                    end = heredoc_open_to_close[k]
                    changed = True
                elif k not in heredoc_open_to_close and HEREDOC_OPEN_RE.search(lines[k]):
                    if end < n - 1:
                        end = n - 1
                        changed = True
            while end + 1 < n and (
                CONT_END_RE.search(lines[end]) or CONT_START_RE.search(lines[end + 1])
            ):
                end += 1
                changed = True

        intervals.append((start, end))

    if not intervals:
        return text

    intervals.sort()
    merged: list[list[int]] = []
    for s, e in intervals:
        if merged and s <= merged[-1][1] + 1:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])

    out_lines: list[str] = []
    cursor = 0
    for s, e in merged:
        out_lines.extend(lines[cursor:s])
        trailing_nl = "\n" if lines[e].endswith(("\n", "\r")) else ""
        out_lines.append(f"[REDACTED: credential-stdin command]{trailing_nl}")
        cursor = e + 1
    out_lines.extend(lines[cursor:])
    return "".join(out_lines)


# Rule 4.0, 4a-4f, Rule 5 compiled regexes
URL_USERINFO_RE = re.compile(
    r"(\b[A-Za-z][A-Za-z0-9+.-]*://[^/\s:@\"'`]+:)([^@\s/\"'`]+)(@)"
)
AUTH_HEADER_LINE_RE = re.compile(
    r"(?im)(^|[\s\"'{,\[\(])((?:proxy-)?authorization|set-cookie|cookie|"
    r"x-antigravity-csrf-token|x-csrf-token)([ \t]*:[ \t]*)([^\r\n\"'`\]}]+)"
)
ASSIGN_RE = re.compile(
    r"(?<![-\w?&:=])([A-Za-z_][A-Za-z0-9_-]*)([ \t]*=(?!=)[ \t]*)"
    r"('[^'\r\n]*'|\"[^\"\r\n]*\"|[^\s;&|()`\"'\[\],]+)"
)
PURE_NUMERIC_VAL_RE = re.compile(
    r"^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:,\d+)*$"
)
SAFE_RESEARCH_LITERAL_RE = re.compile(r"^[A-Za-z0-9_./:@+-]{1,120}$")
BOOL_NULL_LITERAL_RE = re.compile(r"^(?:true|false|True|False|None|null)$")

ARRAY_OPT_PAIR_RE = re.compile(
    r"""(["'])(--?[A-Za-z0-9][A-Za-z0-9_-]*)\1(\s*,\s*)(["'])([^"'\r\n]*)\4"""
)
CLI_OPTION_RE = re.compile(
    r"""(^|[\s;|&({"'\[\],=`])(--?[A-Za-z0-9][A-Za-z0-9_-]*)(?:=('[^'\r\n]*'|"[^"\r\n]*"|[^\s;&|()`"'\[\],]+)|((?:[ \t]|\\\r?\n)+)('[^'\r\n]*'|"[^"\r\n]*"|(?!--?[A-Za-z]|\\(?:\r?\n|$))[^\s;&|()`"'\[\],]+))"""
)
SHORT_P_PASS_RE = re.compile(
    r"""(\b(?:mysql|mysqldump|mariadb|docker[ \t]+login|redis-cli)(?:[ \t]|\\\r?\n)+(?:[^\r\n;|&]*?(?:[ \t]|\\\r?\n)+)?-p)(?:('[^'\r\n]*'|"[^"\r\n]*"|[^\s;&|()`"'\[\],]+)|((?:[ \t]|\\\r?\n)+)('[^'\r\n]*'|"[^"\r\n]*"|(?!--?[A-Za-z]|\\(?:\r?\n|$))[^\s;&|()`"'\[\],]+))"""
)
CURL_USER_PASS_RE = re.compile(
    r"""(\bcurl\b[^\r\n;|&]*?(?:[ \t]|\\\r?\n)+(?:--user|-u)(?:=|(?:[ \t]|\\\r?\n)+))('[^'\r\n]*:[^'\r\n]*'|"[^"\r\n]*:[^"\r\n]*"|[^\s;&|()`:]+:[^\s;&|()`]+)"""
)
SUBCMD_SET_RE = re.compile(
    r"""(\b(?:aws(?:[ \t]|\\\r?\n)+configure(?:[ \t]|\\\r?\n)+set|npm(?:[ \t]|\\\r?\n)+config(?:[ \t]|\\\r?\n)+set)(?:[ \t]|\\\r?\n)+([A-Za-z0-9_.:/-]+)(?:[ \t]|\\\r?\n)+)('[^'\r\n]*'|"[^"\r\n]*"|(?!\\(?:\r?\n|$))[^\s;&|()`"'\[\],]+)"""
)
QUERY_COLON_EQ_RE = re.compile(
    r"""([?&:])([A-Za-z0-9_.-]+)=('[^'\r\n]*'|"[^"\r\n]*"|[^\s&#;&|()`"'\[\],]+)"""
)
ASCII_COLON_KV_RE = re.compile(
    r"""(?m)(^|[\s"'{,\[\(])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\2([ \t]*:(?:[ \t]+|(?=[ \t]*['"])))('[^'\r\n]*'|"[^"\r\n]*"|(?:(?:Bearer|Basic|Token|Digest|ApiKey|Bot)[ \t]+)?(?:\[REDACTED[^\]]*\]|[^\s,;\r\n\]}`"']+))"""
)

ZH_CRED_LABELS = (
    r"(?:授权码|访问授权码|新授权码|登录密码|账号密码|初始密码|随机密码|"
    r"同步密钥|写入密钥|访问密钥|私有密钥|私钥|口令|密码|密钥|访问令牌|"
    r"同步令牌|令牌|凭据|访问码|校验码|验证码)"
)
ZH_TECH_EXCLUDE_RE = re.compile(
    r"^(?:[A-Za-z0-9_./-]+\.(?:py|ts|tsx|js|mjs|cjs|css|html|md|json|jsonl|yml|yaml|toml|sh|sql|txt|lock)|"
    r"(?i:\d+-(?:bit|byte|char|digit)s?|sha-?\d+|aes-?\d+|rsa-?\d+|utf-?8|ascii|base64|base32|http-?\d+)|"
    r"(?i:(?:passcode|password|token|secret|auth|sync|session|cookie|header|hash|version|stdin|env|nonce|"
    r"salt|csrf|api|cli|url|uri|http|https|json|jwt|oauth|pbkdf2|argon2|bcrypt|sha256|hmac|django|admin|"
    r"model|view|form|field|table|column|index|error|status|check|verify|make|set|get|post|put|delete|"
    r"update|create|mint|revoke|upsert|replace|provision|code|user|name|type|slug|path|file|step|list|"
    r"dict|bool|test|mock|data|body|text|html|head|meta|link|card|page|tabs)(?:[_-][A-Za-z0-9_-]+)*)|"
    r"(?i:none|null|true|false))$"
)
ZH_COLON_4F_RE = re.compile(
    r"(?m)([*_`\"'「『【]*)("
    + ZH_CRED_LABELS
    + r")([*_`\"'」』】]*)([ \t]*[:：=][ \t]*)('[^'\r\n]*'|\"[^\"\r\n]*\"|`[^`\r\n]*`|(?:\[REDACTED[^\]]*\]|[^\s,，。；;！!？?\r\n\]}）]+))"
)
ZH_PROSE_4F_RE = re.compile(
    r"("
    + ZH_CRED_LABELS
    + r")([*_`\"'」』】]*)(?:([ \t]*(?:为|是)[ \t]*)(['\"`])([^'\"`\r\n]{4,})\4|"
    r"([ \t]*(?:为|是)[ \t]*)(?!\[REDACTED)([A-Za-z0-9!@#$%^&*._+/=~-]{4,})|"
    r"([ \t]*)(['\"`])([^'\"`\r\n]{4,})\9|"
    r"([ \t]*)(?!\[REDACTED)([A-Za-z0-9!@#$%^&*._+/=~-]{4,}))"
)

CLI_ECHO_SECRET_RE = re.compile(
    r"(?im)^(\s*(?:Generated\s+(?:password|passcode)|Minted\s+sync\s+token|"
    r"Sync\s+token|Passcode)\s*(?:\([^)\r\n]*\))?\s*:\s*)\S+"
)
TOKEN_PREFIX_RE = re.compile(
    r"\b(?:ts_live_[A-Za-z0-9_-]{12,}|csync_[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{20,}|"
    r"hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|"
    r"glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|"
    r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,})\b"
)
FULL_PEM_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
HEAD_PEM_KEY_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*")
TAIL_PEM_BODY_AND_END_RE = re.compile(
    r"(?m)(?:^[ \t]*[A-Za-z0-9+/=]{16,}[ \t]*\r?\n)*"
    r"^[ \t]*[A-Za-z0-9+/=]{1,76}[ \t]*\r?\n"
    r"[ \t]*-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
TAIL_PEM_BARE_END_RE = re.compile(
    r"(?m)^[ \t]*-----END [A-Z0-9 ]*PRIVATE KEY-----[ \t]*$"
)


def scan_credential_env_vars(text: str) -> set[str]:
    if not text or "-env" not in text:
        return set()
    return {m.group(2) for m in ENV_VAR_REF_RE.finditer(text)}


def _split_value_and_trailing_punct(raw_val: str) -> tuple[bool, str, str, str]:
    """Return `(was_quoted, quote_ch, core_val, trailing_punct)`."""
    if len(raw_val) >= 2 and raw_val[0] in ("'", '"') and raw_val[-1] == raw_val[0]:
        return True, raw_val[0], raw_val[1:-1], ""
    end = len(raw_val)
    while end > 0:
        ch = raw_val[end - 1]
        if ch in ".,;:":
            end -= 1
            continue
        if ch == ")" and "(" not in raw_val[:end]:
            end -= 1
            continue
        break
    core = raw_val[:end]
    trailing = raw_val[end:]
    if len(core) >= 2 and core[0] in ("'", '"') and core[-1] == core[0]:
        return True, core[0], core[1:-1], trailing
    return False, "", core, trailing


def redact_text_layer2(
    text: str,
    known_vars: set[str] | frozenset[str] = frozenset(),
    *,
    depth: int = 0,
    is_command_field: bool = False,
) -> str:
    if not text:
        return text

    text = HOME_USER_PATH_RE.sub("~", text)

    if is_command_field and STDIN_FLAG_RE.search(text):
        return "[REDACTED: credential-stdin command]"

    text = scrub_stdin_commands(text)

    # Rule 4.0: URL user:pass@host & full auth/cookie/csrf headers
    text = URL_USERINFO_RE.sub(r"\1[REDACTED]\3", text)
    text = AUTH_HEADER_LINE_RE.sub(r"\1\2\3[REDACTED]", text)

    # Rule 5 early pass on token prefixes, CLI echo lines, and full PEM blocks
    text = CLI_ECHO_SECRET_RE.sub(r"\1[REDACTED]", text)
    text = TOKEN_PREFIX_RE.sub("[REDACTED]", text)
    text = FULL_PEM_KEY_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = HEAD_PEM_KEY_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = TAIL_PEM_BODY_AND_END_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = TAIL_PEM_BARE_END_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)

    # Rule 3: Single merged assignment classifier
    def _assign_repl(match: re.Match[str]) -> str:
        full_str = match.group(0)
        var_name, sep, raw_val = match.group(1), match.group(2), match.group(3)
        if "[REDACTED" in raw_val:
            return full_str
        was_quoted, quote_ch, core_val, trailing_punct = _split_value_and_trailing_punct(
            raw_val
        )
        start_pos = match.start()
        prev_ch = text[start_pos - 1] if start_pos > 0 else ""

        # 1. Session-known `--*-env` variable
        if var_name in known_vars:
            return f"{var_name}{sep}[REDACTED]{trailing_punct}"

        # 2. Unquoted boolean / null literal
        if not was_quoted and BOOL_NULL_LITERAL_RE.fullmatch(core_val):
            return full_str

        # 3. Sensitive key name
        if is_sensitive_key_name(var_name.lstrip("_")):
            return f"{var_name}{sep}[REDACTED]{trailing_punct}"

        # 4. Bounded recursive scrub inside quoted command strings before keeping non-sensitive keys
        if (
            was_quoted
            and depth < 2
            and any(sym in core_val for sym in ("-", "=", ":", "@"))
        ):
            inner_scrubbed = redact_text_layer2(
                core_val, known_vars, depth=depth + 1, is_command_field=False
            )
            if inner_scrubbed != core_val:
                return f"{var_name}{sep}{quote_ch}{inner_scrubbed}{quote_ch}{trailing_punct}"

        if sep != "=" or prev_ch in (".", "/"):
            return full_str

        # 5. Unspaced non-sensitive assignment preservation rules
        if not was_quoted and PURE_NUMERIC_VAL_RE.fullmatch(core_val):
            return full_str
        if (
            var_name.lower() in SAFE_RESEARCH_VARS_LOWER
            or is_non_secret_token_key(var_name)
        ) and SAFE_RESEARCH_LITERAL_RE.fullmatch(core_val):
            return full_str

        return f"{var_name}=[REDACTED]{trailing_punct}"

    text = ASSIGN_RE.sub(_assign_repl, text)

    # Rule 4a: Array adjacent option pairs & CLI options
    def _array_pair_repl(match: re.Match[str]) -> str:
        q1, opt, sep, q2, val = (
            match.group(1),
            match.group(2),
            match.group(3),
            match.group(4),
            match.group(5),
        )
        if "[REDACTED" in val:
            return match.group(0)
        opt_name = opt.lstrip("-")
        if opt_name in known_vars or is_sensitive_key_name(opt_name):
            return f"{q1}{opt}{q1}{sep}{q2}[REDACTED]{q2}"
        if depth < 2 and val:
            inner = redact_text_layer2(val, known_vars, depth=depth + 1)
            if inner != val:
                return f"{q1}{opt}{q1}{sep}{q2}{inner}{q2}"
        return match.group(0)

    text = ARRAY_OPT_PAIR_RE.sub(_array_pair_repl, text)

    def _cli_opt_repl(match: re.Match[str]) -> str:
        lead, opt, eq_val, ws_sep, sp_val = (
            match.group(1),
            match.group(2),
            match.group(3),
            match.group(4),
            match.group(5),
        )
        raw_val = eq_val if eq_val is not None else (sp_val or "")
        if "[REDACTED" in raw_val:
            return match.group(0)
        opt_name = opt.lstrip("-")
        was_q, q_ch, core_v, trail_p = _split_value_and_trailing_punct(raw_val)
        if opt_name in known_vars or is_sensitive_key_name(opt_name):
            if eq_val is not None:
                return f"{lead}{opt}=[REDACTED]{trail_p}"
            return f"{lead}{opt}{ws_sep}[REDACTED]{trail_p}"
        if was_q and depth < 2 and core_v:
            inner = redact_text_layer2(core_v, known_vars, depth=depth + 1)
            if inner != core_v:
                rebuilt = f"{q_ch}{inner}{q_ch}{trail_p}"
                if eq_val is not None:
                    return f"{lead}{opt}={rebuilt}"
                return f"{lead}{opt}{ws_sep}{rebuilt}"
        return match.group(0)

    text = CLI_OPTION_RE.sub(_cli_opt_repl, text)

    # Rule 4b: mysql/docker/redis -p<pw> and curl -u user:pass
    def _short_p_repl(match: re.Match[str]) -> str:
        prefix, glued_val, ws_sep, sp_val = (
            match.group(1),
            match.group(2),
            match.group(3),
            match.group(4),
        )
        if glued_val is not None:
            if "[REDACTED" in glued_val:
                return match.group(0)
            return f"{prefix}[REDACTED]"
        if sp_val is not None and not sp_val.startswith("-"):
            if "[REDACTED" in sp_val:
                return match.group(0)
            return f"{prefix}{ws_sep}[REDACTED]"
        return match.group(0)

    text = SHORT_P_PASS_RE.sub(_short_p_repl, text)
    text = CURL_USER_PASS_RE.sub(r"\1[REDACTED]", text)

    # Rule 4c: aws configure set / npm config set
    def _subcmd_set_repl(match: re.Match[str]) -> str:
        prefix, key_path, val = match.group(1), match.group(2), match.group(3)
        if "[REDACTED" in val:
            return match.group(0)
        leaf = key_path.split(".")[-1].split("/")[-1].lstrip("_")
        if key_path in known_vars or leaf in known_vars or is_sensitive_key_name(leaf):
            return f"{prefix}[REDACTED]"
        return match.group(0)

    text = SUBCMD_SET_RE.sub(_subcmd_set_repl, text)

    # Rule 4d: URL query params & npm `:_authToken=...`
    def _query_colon_repl(match: re.Match[str]) -> str:
        sep_ch, key_name, val = match.group(1), match.group(2), match.group(3)
        if "[REDACTED" in val:
            return match.group(0)
        if key_name in known_vars or is_sensitive_key_name(key_name.lstrip("_")):
            return f"{sep_ch}{key_name}=[REDACTED]"
        return match.group(0)

    text = QUERY_COLON_EQ_RE.sub(_query_colon_repl, text)

    # Rule 4e: ASCII key: value (YAML / INI / custom HTTP headers / JSON / prose)
    def _ascii_colon_repl(match: re.Match[str]) -> str:
        lead, q, key_name, colon_sep, raw_val = (
            match.group(1),
            match.group(2),
            match.group(3),
            match.group(4),
            match.group(5),
        )
        if "[REDACTED" in raw_val:
            return match.group(0)
        was_q, _qc, core_v, trail_p = _split_value_and_trailing_punct(raw_val)
        if not was_q and BOOL_NULL_LITERAL_RE.fullmatch(core_v):
            return match.group(0)
        leaf = key_name.split(".")[-1].lstrip("_")
        if key_name in known_vars or leaf in known_vars or is_sensitive_key_name(key_name):
            return f"{lead}{q}{key_name}{q}{colon_sep}[REDACTED]{trail_p}"
        return match.group(0)

    text = ASCII_COLON_KV_RE.sub(_ascii_colon_repl, text)

    # Rule 4f: Chinese credential labels (`授权码: ...` & prose apposition `把授权码 <val> 交给协作者`)
    def _zh_colon_repl(match: re.Match[str]) -> str:
        pre, label, post, sep, raw_val = (
            match.group(1),
            match.group(2),
            match.group(3),
            match.group(4),
            match.group(5),
        )
        if "[REDACTED" in raw_val:
            return match.group(0)
        stripped_v = raw_val.strip().strip("'\"`")
        if not stripped_v or BOOL_NULL_LITERAL_RE.fullmatch(stripped_v):
            return match.group(0)
        return f"{pre}{label}{post}{sep}[REDACTED]"

    text = ZH_COLON_4F_RE.sub(_zh_colon_repl, text)

    def _zh_prose_repl(match: re.Match[str]) -> str:
        label, post = match.group(1), match.group(2)
        if match.group(3) is not None:
            verb_sep, _q, qval = match.group(3), match.group(4), match.group(5)
            if "[REDACTED" in qval:
                return match.group(0)
            return f"{label}{post}{verb_sep}[REDACTED]"
        if match.group(6) is not None:
            verb_sep, bval = match.group(6), match.group(7)
            core = bval.rstrip(".,;:!?")
            trail = bval[len(core) :]
            if len(core) >= 4 and not ZH_TECH_EXCLUDE_RE.fullmatch(core):
                return f"{label}{post}{verb_sep}[REDACTED]{trail}"
            return match.group(0)
        if match.group(8) is not None:
            sp_sep, _q, qval = match.group(8), match.group(9), match.group(10)
            if "[REDACTED" in qval:
                return match.group(0)
            return f"{label}{post}{sp_sep}[REDACTED]"
        if match.group(11) is not None:
            sp_sep, bval = match.group(11), match.group(12)
            core = bval.rstrip(".,;:!?")
            trail = bval[len(core) :]
            if len(core) >= 4 and not ZH_TECH_EXCLUDE_RE.fullmatch(core):
                return f"{label}{post}{sp_sep}[REDACTED]{trail}"
        return match.group(0)

    text = ZH_PROSE_4F_RE.sub(_zh_prose_repl, text)
    return text


def redact_stage_c_residual(
    text: str, known_vars: set[str] | frozenset[str] = frozenset()
) -> str:
    """Stage C: Re-scan truncated text with left-anchored partial PEM rules (never swallowing preceding prose)."""
    if not text:
        return text
    text = HEAD_PEM_KEY_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = TAIL_PEM_BODY_AND_END_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = TAIL_PEM_BARE_END_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = redact_text_layer2(text, known_vars)
    return text


def redact_structured_value(
    value: Any,
    known_vars: set[str] | frozenset[str] = frozenset(),
    *,
    parent_key: str = "",
) -> Any:
    """Layer 1 + Layer 2 recursive sanitizer for structured tool `args` dicts/lists."""
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            key_str = str(k)
            if key_str in known_vars or is_sensitive_key_name(key_str.lstrip("_")):
                out[key_str] = "[REDACTED]"
            else:
                out[key_str] = redact_structured_value(
                    v, known_vars, parent_key=key_str
                )
        return out
    if isinstance(value, list):
        return [
            redact_structured_value(item, known_vars, parent_key=parent_key)
            for item in value
        ]
    if isinstance(value, str):
        is_cmd = parent_key in ("CommandLine", "command", "cmd")
        if is_cmd and STDIN_FLAG_RE.search(value):
            return "[REDACTED: credential-stdin command]"
        stripped = value.strip()
        if (stripped.startswith("{") and stripped.endswith("}")) or (
            stripped.startswith("[") and stripped.endswith("]")
        ):
            try:
                parsed = json.loads(stripped)
            except ValueError:
                parsed = None
            if isinstance(parsed, (dict, list)):
                redacted_obj = redact_structured_value(parsed, known_vars)
                return json.dumps(redacted_obj, ensure_ascii=False, separators=(",", ":"))
        return redact_text_layer2(
            value, known_vars, is_command_field=is_cmd
        )
    return value


# ---------------------------------------------------------------------------
# Stage B Deterministic Four-Stage UTF-8 Truncation & Wire Encoders (§5.3)
# ---------------------------------------------------------------------------


def truncate_utf8_prefix(text: str, max_bytes: int) -> str:
    if max_bytes <= 0 or not text:
        return ""
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    return raw[:max_bytes].decode("utf-8", errors="ignore")


def truncate_utf8_suffix(text: str, max_bytes: int) -> str:
    if max_bytes <= 0 or not text:
        return ""
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    slice_bytes = raw[-max_bytes:]
    # Advance past any leading UTF-8 continuation bytes (10xxxxxx)
    idx = 0
    while idx < len(slice_bytes) and (slice_bytes[idx] & 0xC0) == 0x80:
        idx += 1
    return slice_bytes[idx:].decode("utf-8", errors="ignore")


def truncate_thinking_utf8(text: str, max_bytes: int = STAGE_B_THINKING_BYTES) -> str:
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    for _ in range(4):
        omitted_est = max(1, len(raw) - max_bytes)
        suffix = f"\n… [思考过程已截断，省略 {omitted_est} 字节]"
        suffix_bytes = len(suffix.encode("utf-8"))
        head_budget = max(0, max_bytes - suffix_bytes)
        head = truncate_utf8_prefix(text, head_budget)
        actual_omitted = max(1, len(raw) - len(head.encode("utf-8")))
        final_suffix = f"\n… [思考过程已截断，省略 {actual_omitted} 字节]"
        candidate = head + final_suffix
        if len(candidate.encode("utf-8")) <= max_bytes:
            return candidate
        max_bytes -= 16
    return truncate_utf8_prefix(text, max(0, max_bytes))


def truncate_content_head_tail(
    text: str,
    *,
    head_bytes: int,
    tail_bytes: int,
    max_bytes: int,
) -> str:
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    eff_head = min(head_bytes, max(0, max_bytes - 160))
    eff_tail = min(tail_bytes, max(0, max_bytes - eff_head - 160))
    head = truncate_utf8_prefix(text, eff_head)
    tail = truncate_utf8_suffix(text, eff_tail) if eff_tail > 0 else ""
    omitted = max(1, len(raw) - len(head.encode("utf-8")) - len(tail.encode("utf-8")))
    marker = f"\n\n> … [长内容已截断，省略 {omitted} 字节] …\n\n"
    candidate = head + marker + tail
    while len(candidate.encode("utf-8")) > max_bytes and eff_head > 64:
        eff_head = max(64, eff_head - 128)
        head = truncate_utf8_prefix(text, eff_head)
        omitted = max(1, len(raw) - len(head.encode("utf-8")) - len(tail.encode("utf-8")))
        marker = f"\n\n> … [长内容已截断，省略 {omitted} 字节] …\n\n"
        candidate = head + marker + tail
    if len(candidate.encode("utf-8")) > max_bytes:
        return truncate_utf8_prefix(candidate, max_bytes)
    return candidate


def truncate_tool_calls_utf8(
    tool_calls: list[dict[str, str]],
    max_json_bytes: int = STAGE_B_TOOL_CALLS_BYTES,
) -> list[dict[str, str]]:
    total = len(tool_calls)
    kept: list[dict[str, str]] = []
    for item in tool_calls[:STAGE_B_TOOL_MAX_ITEMS]:
        name = strip_illegal_control_chars(str(item.get("name") or "tool"), allow_newlines=False)[:80] or "tool"
        status = strip_illegal_control_chars(str(item.get("status") or "done"), allow_newlines=False)[:24] or "done"
        raw_sum = strip_illegal_control_chars(str(item.get("summary") or ""), allow_newlines=True)
        if len(raw_sum.encode("utf-8")) > STAGE_B_TOOL_SUMMARY_BYTES:
            raw_sum = truncate_utf8_prefix(raw_sum, STAGE_B_TOOL_SUMMARY_BYTES - 12) + " …"
        kept.append({"name": name, "status": status, "summary": raw_sum})

    omitted = max(0, total - len(kept))

    def _assemble(items: list[dict[str, str]], omit_count: int) -> list[dict[str, str]]:
        if omit_count > 0:
            return [
                *items,
                {
                    "name": "more",
                    "status": "done",
                    "summary": f"… 其余 {omit_count} 项工具调用已省略",
                },
            ]
        return list(items)

    assembled = _assemble(kept, omitted)
    while (
        kept
        and len(
            json.dumps(assembled, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        )
        > max_json_bytes
    ):
        kept.pop()
        omitted += 1
        assembled = _assemble(kept, omitted)
    return assembled


def sanitize_and_truncate_step(
    raw_step: dict[str, Any],
    known_vars: set[str] | frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Execute full Stage A (redaction) -> Stage B (4-level UTF-8 truncation <= 24576 B) -> Stage C (residual rescan)."""
    kind = str(raw_step.get("kind") or "assistant")
    if kind not in ("user", "assistant", "tool", "system"):
        kind = "assistant"
    status = str(raw_step.get("status") or "done")
    if status not in ("running", "done", "error"):
        status = "done"

    # Stage A: full-text redaction BEFORE any truncation
    thinking = strip_illegal_control_chars(
        redact_text_layer2(str(raw_step.get("thinkingText") or ""), known_vars),
        allow_newlines=True,
    )
    content = strip_illegal_control_chars(
        redact_text_layer2(str(raw_step.get("contentMd") or ""), known_vars),
        allow_newlines=True,
    )

    sanitized_calls: list[dict[str, str]] = []
    for call in raw_step.get("toolCalls") or []:
        if not isinstance(call, dict):
            continue
        c_name = str(call.get("name") or "tool")
        c_status = str(call.get("status") or "done")
        if "args" in call and call["args"] is not None:
            red_args = redact_structured_value(call["args"], known_vars)
            if isinstance(red_args, dict):
                if "CommandLine" in red_args:
                    c_summary = str(red_args.get("CommandLine") or "")
                elif "Path" in red_args:
                    c_summary = str(red_args.get("Path") or "")
                else:
                    c_summary = json.dumps(red_args, ensure_ascii=False, separators=(",", ":"))
            else:
                c_summary = str(red_args)
        else:
            c_summary = redact_text_layer2(str(call.get("summary") or ""), known_vars)
        sanitized_calls.append({"name": c_name, "status": c_status, "summary": c_summary})

    # Stage B: 4-level UTF-8 byte truncation
    thinking = truncate_thinking_utf8(thinking, STAGE_B_THINKING_BYTES)
    tool_calls = truncate_tool_calls_utf8(sanitized_calls, STAGE_B_TOOL_CALLS_BYTES)
    if kind == "tool":
        content = truncate_content_head_tail(
            content,
            head_bytes=STAGE_B_TOOL_CONTENT_HEAD,
            tail_bytes=STAGE_B_TOOL_CONTENT_TAIL,
            max_bytes=STAGE_B_TOOL_CONTENT_MAX,
        )
    else:
        content = truncate_content_head_tail(
            content,
            head_bytes=STAGE_B_PROSE_CONTENT_HEAD,
            tail_bytes=STAGE_B_PROSE_CONTENT_TAIL,
            max_bytes=STAGE_B_PROSE_CONTENT_MAX,
        )

    # Stage C: residual rescan on truncated fields
    thinking = redact_stage_c_residual(thinking, known_vars)
    content = redact_stage_c_residual(content, known_vars)
    for tc in tool_calls:
        if tc["name"] != "more":
            tc["summary"] = redact_stage_c_residual(tc["summary"], known_vars)

    step_obj: dict[str, Any] = {
        "stepIndex": int(raw_step["stepIndex"]),
        "sourceUpdatedNs": max(0, int(raw_step.get("sourceUpdatedNs") or 0)),
        "kind": kind,
        "status": status,
        "createdAtSource": strip_illegal_control_chars(
            str(raw_step.get("createdAtSource") or ""), allow_newlines=False
        )[:48],
        "modelName": strip_illegal_control_chars(
            str(raw_step.get("modelName") or ""), allow_newlines=False
        )[:80],
        "thinkingText": thinking,
        "toolCalls": tool_calls,
        "contentMd": content,
        "inputTokens": _safe_nonneg_int(raw_step.get("inputTokens")),
        "outputTokens": _safe_nonneg_int(raw_step.get("outputTokens")),
        "cacheReadTokens": _safe_nonneg_int(raw_step.get("cacheReadTokens")),
    }

    # Stage B.4: Full step JSON `<= 24576` B proportional shrink loop
    def _serialized_len(obj: dict[str, Any]) -> int:
        return len(json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    guard = 0
    while _serialized_len(step_obj) > MAX_STEP_JSON_BYTES and guard < 24:
        guard += 1
        c_bytes = len(step_obj["contentMd"].encode("utf-8"))
        t_bytes = len(step_obj["thinkingText"].encode("utf-8"))
        tc_bytes = len(
            json.dumps(step_obj["toolCalls"], ensure_ascii=False, separators=(",", ":")).encode(
                "utf-8"
            )
        )
        largest = max(c_bytes, t_bytes, tc_bytes)
        if largest == 0:
            break
        if c_bytes == largest and c_bytes > 128:
            target = max(128, int(c_bytes * 0.72))
            step_obj["contentMd"] = redact_stage_c_residual(
                truncate_content_head_tail(
                    step_obj["contentMd"],
                    head_bytes=int(target * 0.7),
                    tail_bytes=int(target * 0.2),
                    max_bytes=target,
                ),
                known_vars,
            )
        elif t_bytes == largest and t_bytes > 128:
            target = max(128, int(t_bytes * 0.72))
            step_obj["thinkingText"] = redact_stage_c_residual(
                truncate_thinking_utf8(step_obj["thinkingText"], target),
                known_vars,
            )
        elif len(step_obj["toolCalls"]) > 1:
            step_obj["toolCalls"] = truncate_tool_calls_utf8(
                [tc for tc in step_obj["toolCalls"] if tc["name"] != "more"][:-1],
                max(256, int(tc_bytes * 0.72)),
            )
        else:
            step_obj["toolCalls"] = []

    return step_obj


def sanitize_and_truncate_runtime(
    raw_runtime: dict[str, Any],
    known_vars: set[str] | frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Sanitize and bound runtime snapshot strictly within `<= 12288` UTF-8 bytes."""
    raw_tasks = raw_runtime.get("runningTasks") or []
    total_tasks = len(raw_tasks) + max(0, int(raw_runtime.get("omittedTaskCount") or 0))
    kept_tasks: list[dict[str, str]] = []

    for idx, task in enumerate(raw_tasks[:RUNTIME_MAX_TASKS]):
        if not isinstance(task, dict):
            continue
        t_id = strip_illegal_control_chars(
            str(task.get("id") or f"task-{idx}"), allow_newlines=False
        )[:128] or f"task-{idx}"
        red_title = redact_text_layer2(
            str(task.get("title") or ""), known_vars, is_command_field=True
        )
        clean_title = strip_illegal_control_chars(red_title, allow_newlines=True)
        if len(clean_title.encode("utf-8")) > RUNTIME_TASK_TITLE_BYTES:
            clean_title = truncate_utf8_prefix(clean_title, RUNTIME_TASK_TITLE_BYTES - 8) + " …"
        clean_title = redact_stage_c_residual(clean_title, known_vars)
        t_started = strip_illegal_control_chars(
            str(task.get("startedAt") or ""), allow_newlines=False
        )[:64]
        t_status = (
            strip_illegal_control_chars(
                str(task.get("status") or "running"), allow_newlines=False
            )[:32]
            or "running"
        )
        kept_tasks.append(
            {
                "id": t_id,
                "title": clean_title,
                "startedAt": t_started,
                "status": t_status,
            }
        )

    rep_state = str(raw_runtime.get("reportedState") or "idle")
    if rep_state not in ("running", "idle", "archived"):
        rep_state = "idle"

    ws_label = strip_illegal_control_chars(
        HOME_USER_PATH_RE.sub("~", str(raw_runtime.get("workspaceLabel") or "")),
        allow_newlines=False,
    )[:160]
    git_branch = strip_illegal_control_chars(
        str(raw_runtime.get("gitBranch") or ""), allow_newlines=False
    )[:120]
    active_model = strip_illegal_control_chars(
        str(raw_runtime.get("activeModel") or ""), allow_newlines=False
    )[:80]

    def _build(tasks: list[dict[str, str]]) -> dict[str, Any]:
        return {
            "runtimeUpdatedNs": max(1, int(raw_runtime.get("runtimeUpdatedNs") or time.time_ns())),
            "workspaceLabel": ws_label,
            "gitBranch": git_branch,
            "activeModel": active_model,
            "reportedState": rep_state,
            "agentCount": max(0, int(raw_runtime.get("agentCount") or 0)),
            "runningTasks": tasks,
            "omittedTaskCount": max(0, total_tasks - len(tasks)),
        }

    runtime_obj = _build(kept_tasks)
    while (
        kept_tasks
        and len(
            json.dumps(runtime_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        )
        > MAX_RUNTIME_JSON_BYTES
    ):
        kept_tasks.pop()
        runtime_obj = _build(kept_tasks)
    return runtime_obj


def encode_sync_payload(payload: dict[str, Any]) -> bytes:
    """Measure-is-send UTF-8 JSON serializer (`<= 32768` B guaranteed by batch builder)."""
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def build_minimal_placeholder_step(step: dict[str, Any]) -> dict[str, Any]:
    """Minimal fallback placeholder step preserving `kind`, `status`, and `sourceUpdatedNs`."""
    return {
        "stepIndex": int(step["stepIndex"]),
        "sourceUpdatedNs": max(0, int(step.get("sourceUpdatedNs") or 0)),
        "kind": step.get("kind") if step.get("kind") in ("user", "assistant", "tool", "system") else "assistant",
        "status": step.get("status") if step.get("status") in ("running", "done", "error") else "done",
        "createdAtSource": str(step.get("createdAtSource") or "")[:48],
        "modelName": str(step.get("modelName") or "")[:80],
        "thinkingText": "",
        "toolCalls": [],
        "contentMd": "[该步骤因超出服务端单步格式限制已降级为安全摘要占位]",
        "inputTokens": max(0, int(step.get("inputTokens") or 0)),
        "outputTokens": max(0, int(step.get("outputTokens") or 0)),
        "cacheReadTokens": max(0, int(step.get("cacheReadTokens") or 0)),
    }


# ---------------------------------------------------------------------------
# Pluggable `SessionSourceAdapter` & `AgyTranscriptAdapter`
# ---------------------------------------------------------------------------


@dataclass
class ScannedTranscriptResult:
    raw_steps_by_index: dict[int, dict[str, Any]] = field(default_factory=dict)
    discovered_env_vars: set[str] = field(default_factory=set)
    blocking_corrupt_offset: int | None = None
    newly_ignored_corrupt_offsets: set[int] = field(default_factory=set)
    corrupt_first_seen: dict[int, float] = field(default_factory=dict)
    last_model: str = ""
    raw_runtime: dict[str, Any] = field(default_factory=dict)


class SessionSourceAdapter(abc.ABC):
    """Abstract read-only session collector interface (extensible to `claude`, `codex`, etc.)."""

    source_tool: str

    @abc.abstractmethod
    def scan(
        self,
        session_cfg: dict[str, Any],
        *,
        corrupt_first_seen: dict[int, float],
        ignored_corrupt_offsets: set[int],
        corrupt_grace_sec: float,
        now_sec: float,
    ) -> ScannedTranscriptResult:
        raise NotImplementedError


USER_REQUEST_BLOCK_RE = re.compile(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>")
XML_WRAPPER_STRIP_RE = re.compile(
    r"<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)>[\s\S]*?</(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)>"
)
BG_TASK_START_RE = re.compile(
    r"Tool is running as a background task with task id:\s*(\S+)"
)
BG_TASK_FINISH_RE = re.compile(
    r'(?:Task id "([^"]+)" (?:finished|was killed|terminated|failed)|sender=(\S+/task-\d+)\s+.*?(?:finished|terminated|killed))'
)
GENERIC_BRIDGE_OUTPUT_RE = re.compile(
    r"Command exited with code\s+0\.?\r?\n\r?\nCommand output:\r?\n<<<WJH_WEB_INPUT\s+"
)


def _clean_user_input_content(raw_content: str, media_list: Any) -> str:
    content = raw_content or ""
    req_matches = USER_REQUEST_BLOCK_RE.findall(content)
    if req_matches:
        extracted = "\n\n".join(m.strip() for m in req_matches if m.strip())
    else:
        extracted = XML_WRAPPER_STRIP_RE.sub("", content).strip()

    badges: list[str] = []
    if isinstance(media_list, list):
        for item in media_list:
            if isinstance(item, dict):
                raw_p = str(item.get("path") or item.get("uri") or item.get("name") or "")
            else:
                raw_p = str(item or "")
            base = Path(raw_p.split("?")[0]).name if raw_p else "attachment"
            badges.append(f"[图片附件: {base or 'attachment'}]")
    if badges:
        extracted = f"{extracted}\n\n{' '.join(badges)}".strip()
    return extracted


@dataclass
class _TranscriptFileCache:
    ino: int
    parsed_offset: int
    last_checked_size: int
    last_checked_mtime_ns: int
    prefix_tail_guard: bytes
    has_pending_tail_or_corrupt: bool
    ignored_corrupt_snapshot: frozenset[int]
    raw_steps_by_index: dict[int, dict[str, Any]]
    discovered_env_vars: set[str]
    last_model: str
    bg_cmd_candidates: list[str]
    subagent_spawns: int
    last_cmd_text: str
    bridge_tokens_ver: tuple[int, int, int] = (0, 0, 0)
    promoted_bridge_steps: dict[str, int] = field(default_factory=dict)


class AgyTranscriptAdapter(SessionSourceAdapter):
    """Read-only local session transcript collector (`~/.gemini/antigravity-cli/brain/<id>/...`)."""

    source_tool = "agy"

    def __init__(
        self,
        cli_root: Path | None = None,
        ps_provider: Callable[[], list[tuple[int, int, str, str]]] | None = None,
        state_dir: Path | None = None,
    ) -> None:
        self.cli_root = cli_root or (Path.home() / ".gemini/antigravity-cli")
        self.ps_provider = ps_provider or self._default_ps_snapshot
        self.state_dir = state_dir
        self._file_caches: dict[str, _TranscriptFileCache] = {}
        self._bridge_token_caches: dict[str, tuple[int, int, int, dict[str, str]]] = {}
        self.bytes_read_total: int = 0

    def _load_bridge_tokens_for_session(
        self, session_cfg: dict[str, Any]
    ) -> tuple[dict[str, str], tuple[int, int, int]]:
        state_dir = getattr(self, "state_dir", None)
        if state_dir is None:
            return {}, (0, 0, 0)
        token_caches = getattr(self, "_bridge_token_caches", None)
        if token_caches is None:
            token_caches = {}
            self._bridge_token_caches = token_caches
        raw_slug = str(session_cfg.get("slug") or "").strip()
        source_tool = str(session_cfg.get("source_tool") or "agy").strip()
        source_id = str(session_cfg.get("source_session_id") or "").strip()
        if not raw_slug or source_tool != "agy" or not source_id:
            return {}, (0, 0, 0)
        try:
            valid_slug = validate_session_slug(raw_slug)
        except ValueError:
            return {}, (0, 0, 0)
        ident_hash = hashlib.sha256(
            f"{source_tool}:{source_id}".encode("utf-8")
        ).hexdigest()[:12]
        tok_path = Path(state_dir) / "bridge" / f"{valid_slug}--{ident_hash}" / "tokens.json"
        key = str(tok_path)
        if not tok_path.is_file():
            token_caches.pop(key, None)
            return {}, (0, 0, 0)
        try:
            st = tok_path.stat()
        except OSError:
            if key in token_caches:
                c = token_caches[key]
                return c[3], (c[0], c[1], c[2])
            return {}, (0, 0, 0)
        ver = (int(st.st_ino), int(st.st_mtime_ns), int(st.st_size))
        cached = token_caches.get(key)
        if cached is not None and cached[0] == ver[0] and cached[1] == ver[1] and cached[2] == ver[2]:
            return cached[3], ver
        try:
            from remote_input import load_bridge_tokens
            tokens = load_bridge_tokens(tok_path.parent, strict=True)
        except Exception:
            if cached is not None:
                return cached[3], (cached[0], cached[1], cached[2])
            return {}, (0, 0, 0)
        token_caches[key] = (ver[0], ver[1], ver[2], tokens)
        return tokens, ver

    @staticmethod
    def _default_ps_snapshot() -> list[tuple[int, int, str, str]]:
        """Read-only `ps` process table snapshot: returns `(pid, ppid, etime, command)`."""
        try:
            proc = subprocess.run(
                ["ps", "-axo", "pid=,ppid=,etime=,command="],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return []
        rows: list[tuple[int, int, str, str]] = []
        for line in (proc.stdout or "").splitlines():
            parts = line.strip().split(None, 3)
            if len(parts) < 4:
                continue
            try:
                pid = int(parts[0])
                ppid = int(parts[1])
            except ValueError:
                continue
            rows.append((pid, ppid, parts[2], parts[3]))
        return rows

    def _resolve_transcript_path(self, session_cfg: dict[str, Any]) -> Path:
        explicit = session_cfg.get("transcript_path")
        if explicit:
            return Path(str(explicit))
        conv_id = str(session_cfg["source_session_id"])
        brain = self.cli_root / "brain" / conv_id / ".system_generated/logs"
        full_p = brain / "transcript_full.jsonl"
        if full_p.is_file():
            return full_p
        return brain / "transcript.jsonl"

    def _resolve_workspace_path(self, session_cfg: dict[str, Any]) -> str:
        if session_cfg.get("workspace_path"):
            return str(session_cfg["workspace_path"])
        conv_id = str(session_cfg["source_session_id"])
        hist_file = self.cli_root / "history.jsonl"
        if not hist_file.is_file():
            return ""
        found_ws = ""
        try:
            with hist_file.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if conv_id not in line or not line.endswith("\n"):
                        continue
                    try:
                        obj = json.loads(line)
                    except ValueError:
                        continue
                    if obj.get("conversationId") == conv_id and obj.get("workspace"):
                        found_ws = str(obj["workspace"])
        except OSError:
            return ""
        return found_ws

    @staticmethod
    def _ingest_parsed_lines(
        *,
        raw_chunk_bytes: bytes,
        base_offset: int,
        file_mtime_ns: int,
        now_sec: float,
        corrupt_grace_sec: float,
        result: ScannedTranscriptResult,
        bg_cmd_candidates: list[str],
        subagent_spawns: int,
        last_cmd_text: str,
        bridge_tokens: dict[str, str] | None = None,
        promoted_bridge_steps: dict[str, int] | None = None,
    ) -> tuple[int, bool, int, str]:
        """Parse complete `\n`-terminated lines from `raw_chunk_bytes` starting at `base_offset`.

        Returns `(clean_parsed_end_offset, has_pending_tail_or_corrupt, subagent_spawns, last_cmd_text)`.
        """
        line_records: list[tuple[int, bytes, str]] = []
        offset = base_offset
        has_incomplete_eof = False
        for chunk in raw_chunk_bytes.splitlines(keepends=True):
            if not chunk.endswith(b"\n"):
                has_incomplete_eof = True
                break
            line_records.append((offset, chunk, chunk.decode("utf-8", errors="replace")))
            offset += len(chunk)

        parsed_records: list[tuple[int, bytes, str, dict[str, Any] | None]] = []
        last_valid_pos = -1
        for pos, (line_off, line_bytes, line_text) in enumerate(line_records):
            result.discovered_env_vars.update(scan_credential_env_vars(line_text))
            try:
                obj = json.loads(line_text)
                if (
                    isinstance(obj, dict)
                    and isinstance(obj.get("step_index"), int)
                    and not isinstance(obj.get("step_index"), bool)
                ):
                    parsed_records.append((line_off, line_bytes, line_text, obj))
                    last_valid_pos = pos
                else:
                    parsed_records.append((line_off, line_bytes, line_text, None))
            except ValueError:
                parsed_records.append((line_off, line_bytes, line_text, None))

        clean_end_offset = base_offset
        saw_pending_corrupt_or_tail = has_incomplete_eof

        for pos, (line_off, line_bytes, _line_text, obj) in enumerate(parsed_records):
            if obj is None:
                if pos > last_valid_pos:
                    # Trailing corrupt/unflushed line -> stop before it until next cycle
                    saw_pending_corrupt_or_tail = True
                    break
                if line_off in result.newly_ignored_corrupt_offsets:
                    clean_end_offset = line_off + len(line_bytes)
                    continue
                first_seen = result.corrupt_first_seen.setdefault(line_off, now_sec)
                if now_sec - first_seen < corrupt_grace_sec:
                    result.blocking_corrupt_offset = line_off
                    saw_pending_corrupt_or_tail = True
                    break
                result.newly_ignored_corrupt_offsets.add(line_off)
                clean_end_offset = line_off + len(line_bytes)
                continue

            clean_end_offset = line_off + len(line_bytes)
            step_idx = int(obj["step_index"])
            if step_idx < 0:
                continue

            raw_type = str(obj.get("type") or "")
            raw_status = str(obj.get("status") or "DONE").upper()
            if raw_status == "RUNNING":
                mapped_status = "running"
            elif raw_status == "ERROR" or raw_type == "ERROR_MESSAGE":
                mapped_status = "error"
            else:
                mapped_status = "done"

            created_at = str(obj.get("created_at") or obj.get("timestamp") or "")[:48]
            model_name = str(obj.get("model") or "")[:80]
            if model_name:
                result.last_model = model_name

            thinking_text = str(obj.get("thinking") or "")
            tool_calls_out: list[dict[str, Any]] = []
            content_md = ""

            promoted_bridge: tuple[str, str] | None = None
            if raw_type == "USER_INPUT":
                kind = "user"
                content_md = _clean_user_input_content(
                    str(obj.get("content") or ""), obj.get("media")
                )
            elif raw_type == "PLANNER_RESPONSE":
                kind = "assistant"
                content_md = str(obj.get("content") or obj.get("response") or "")
                if not content_md and obj.get("error"):
                    content_md = str(obj.get("error"))
                for tc in obj.get("tool_calls") or []:
                    if not isinstance(tc, dict):
                        continue
                    tc_name = str(tc.get("name") or "tool")
                    tc_args = tc.get("args")
                    if tc_name == "invoke_subagent":
                        subagent_spawns += 1
                    if tc_name == "run_command" and isinstance(tc_args, dict):
                        cmd_line = str(tc_args.get("CommandLine") or "")
                        if cmd_line:
                            last_cmd_text = cmd_line
                    tool_calls_out.append(
                        {
                            "name": tc_name,
                            "status": mapped_status,
                            "args": tc_args,
                        }
                    )
            elif raw_type == "GENERIC":
                kind = "tool"
                raw_c = str(obj.get("content") or "")
                if obj.get("error") and not raw_c:
                    raw_c = str(obj.get("error"))
                if (
                    bridge_tokens
                    and "<<<WJH_WEB_INPUT" in raw_c
                    and GENERIC_BRIDGE_OUTPUT_RE.search(raw_c) is not None
                ):
                    try:
                        from remote_input import extract_verified_bridge_input
                        cand_bridge = extract_verified_bridge_input(raw_c, bridge_tokens)
                    except Exception:
                        cand_bridge = None
                    if cand_bridge is not None:
                        first_idx = (
                            promoted_bridge_steps.get(cand_bridge[0])
                            if promoted_bridge_steps is not None
                            else None
                        )
                        if first_idx is None or first_idx == step_idx:
                            promoted_bridge = cand_bridge
                            if promoted_bridge_steps is not None:
                                promoted_bridge_steps[cand_bridge[0]] = step_idx
                if promoted_bridge is not None:
                    kind = "user"
                    model_name = ""
                    content_md = promoted_bridge[1]
                    if mapped_status == "running":
                        mapped_status = "done"
                else:
                    content_md = raw_c
                    m_bg = BG_TASK_START_RE.search(raw_c)
                    if m_bg:
                        if last_cmd_text:
                            bg_cmd_candidates.append(last_cmd_text)
                        # Antigravity emits background-launch receipts once as RUNNING and never mutates them;
                        # actual live background processes are tracked in `runningTasks` via `ps`.
                        if mapped_status == "running":
                            mapped_status = "done"
            elif raw_type == "CHECKPOINT":
                kind = "system"
                content_md = "[系统上下文检查点已归档]"
            elif raw_type == "ERROR_MESSAGE":
                kind = "system"
                content_md = str(obj.get("error") or obj.get("content") or "执行异常")
            else:
                kind = "system"
                raw_c = str(obj.get("content") or "")
                if raw_type == "SYSTEM_MESSAGE" and bridge_tokens and "<<<WJH_WEB_INPUT" in raw_c:
                    try:
                        from remote_input import extract_verified_bridge_input
                        cand_bridge = extract_verified_bridge_input(raw_c, bridge_tokens)
                    except Exception:
                        cand_bridge = None
                    if cand_bridge is not None:
                        first_idx = (
                            promoted_bridge_steps.get(cand_bridge[0])
                            if promoted_bridge_steps is not None
                            else None
                        )
                        if first_idx is None or first_idx == step_idx:
                            promoted_bridge = cand_bridge
                            if promoted_bridge_steps is not None:
                                promoted_bridge_steps[cand_bridge[0]] = step_idx
                if promoted_bridge is not None:
                    kind = "user"
                    model_name = ""
                    content_md = promoted_bridge[1]
                elif BG_TASK_FINISH_RE.search(raw_c):
                    first_lines = "\n".join(raw_c.splitlines()[:12])
                    content_md = XML_WRAPPER_STRIP_RE.sub("", first_lines).strip()
                else:
                    content_md = XML_WRAPPER_STRIP_RE.sub("", raw_c).strip()

            digest_input = (
                b"bridge_promoted:"
                + promoted_bridge[0].encode("ascii", errors="ignore")
                + b":"
                + line_bytes
                if promoted_bridge is not None
                else line_bytes
            )
            raw_line_sha = hashlib.sha256(digest_input).hexdigest()
            line_digest_int = int(raw_line_sha[:8], 16)
            rank_bonus = 2_000_000_000 if mapped_status != "running" else 1_000_000_000
            source_ns = max(
                1,
                (file_mtime_ns // 1_000_000) * 1_000_000
                + rank_bonus
                + (line_digest_int % 900_000),
            )

            result.raw_steps_by_index[step_idx] = {
                "stepIndex": step_idx,
                "sourceUpdatedNs": source_ns,
                "kind": kind,
                "status": mapped_status,
                "createdAtSource": created_at,
                "modelName": model_name,
                "thinkingText": thinking_text,
                "toolCalls": tool_calls_out,
                "contentMd": content_md,
                "inputTokens": _safe_nonneg_int(obj.get("input_tokens")),
                "outputTokens": _safe_nonneg_int(obj.get("output_tokens")),
                "cacheReadTokens": _safe_nonneg_int(obj.get("cache_read_tokens")),
                "_rawDigest": raw_line_sha,
            }

        return clean_end_offset, saw_pending_corrupt_or_tail, subagent_spawns, last_cmd_text

    def scan(
        self,
        session_cfg: dict[str, Any],
        *,
        corrupt_first_seen: dict[int, float],
        ignored_corrupt_offsets: set[int],
        corrupt_grace_sec: float,
        now_sec: float,
    ) -> ScannedTranscriptResult:
        conv_id = str(session_cfg["source_session_id"])
        tf_path = self._resolve_transcript_path(session_cfg)
        cache_key = str(tf_path)
        result = ScannedTranscriptResult(
            corrupt_first_seen=dict(corrupt_first_seen),
            newly_ignored_corrupt_offsets=set(ignored_corrupt_offsets),
        )
        if not tf_path.is_file():
            self._file_caches.pop(cache_key, None)
            return result

        try:
            stat_res = tf_path.stat()
            ino = int(stat_res.st_ino)
            fsize = int(stat_res.st_size)
            file_mtime_ns = int(stat_res.st_mtime_ns)
        except OSError:
            return result

        ignored_frozen = frozenset(ignored_corrupt_offsets)
        bridge_tokens, bridge_tokens_ver = self._load_bridge_tokens_for_session(session_cfg)
        cache = self._file_caches.get(cache_key)
        bg_cmd_candidates: list[str] = []
        subagent_spawns = 0
        last_cmd_text = ""
        promoted_bridge_steps: dict[str, int] = {}

        used_incremental = False
        if (
            cache is not None
            and not cache.has_pending_tail_or_corrupt
            and cache.ino == ino
            and cache.ignored_corrupt_snapshot == ignored_frozen
            and cache.bridge_tokens_ver == bridge_tokens_ver
        ):
            if (
                fsize == cache.last_checked_size
                and file_mtime_ns == cache.last_checked_mtime_ns
            ):
                # Zero-read fast path: transcript and bridge token registry unchanged since last tick
                result.raw_steps_by_index = dict(cache.raw_steps_by_index)
                result.discovered_env_vars = set(cache.discovered_env_vars)
                result.last_model = cache.last_model
                bg_cmd_candidates = list(cache.bg_cmd_candidates)
                subagent_spawns = cache.subagent_spawns
                last_cmd_text = cache.last_cmd_text
                used_incremental = True
            elif fsize >= cache.parsed_offset > 0:
                guard_len = len(cache.prefix_tail_guard)
                guard_start = cache.parsed_offset - guard_len
                try:
                    with tf_path.open("rb") as fh:
                        fh.seek(guard_start)
                        guard_and_tail = fh.read()
                    self.bytes_read_total += len(guard_and_tail)
                except OSError:
                    return result
                if guard_and_tail[:guard_len] == cache.prefix_tail_guard:
                    tail_bytes = guard_and_tail[guard_len:]
                    result.raw_steps_by_index = dict(cache.raw_steps_by_index)
                    result.discovered_env_vars = set(cache.discovered_env_vars)
                    result.last_model = cache.last_model
                    bg_cmd_candidates = list(cache.bg_cmd_candidates)
                    subagent_spawns = cache.subagent_spawns
                    last_cmd_text = cache.last_cmd_text
                    promoted_bridge_steps = dict(cache.promoted_bridge_steps)
                    clean_end, has_pend, subagent_spawns, last_cmd_text = self._ingest_parsed_lines(
                        raw_chunk_bytes=tail_bytes,
                        base_offset=cache.parsed_offset,
                        file_mtime_ns=file_mtime_ns,
                        now_sec=now_sec,
                        corrupt_grace_sec=corrupt_grace_sec,
                        result=result,
                        bg_cmd_candidates=bg_cmd_candidates,
                        subagent_spawns=subagent_spawns,
                        last_cmd_text=last_cmd_text,
                        bridge_tokens=bridge_tokens,
                        promoted_bridge_steps=promoted_bridge_steps,
                    )
                    consumed_tail = clean_end - cache.parsed_offset
                    combined_guard = (cache.prefix_tail_guard + tail_bytes[:consumed_tail])[-64:]
                    self._file_caches[cache_key] = _TranscriptFileCache(
                        ino=ino,
                        parsed_offset=clean_end,
                        last_checked_size=fsize,
                        last_checked_mtime_ns=file_mtime_ns,
                        prefix_tail_guard=combined_guard,
                        has_pending_tail_or_corrupt=has_pend,
                        ignored_corrupt_snapshot=frozenset(result.newly_ignored_corrupt_offsets),
                        raw_steps_by_index=dict(result.raw_steps_by_index),
                        discovered_env_vars=set(result.discovered_env_vars),
                        last_model=result.last_model,
                        bg_cmd_candidates=list(bg_cmd_candidates),
                        subagent_spawns=subagent_spawns,
                        last_cmd_text=last_cmd_text,
                        bridge_tokens_ver=bridge_tokens_ver,
                        promoted_bridge_steps=dict(promoted_bridge_steps),
                    )
                    used_incremental = True

        if not used_incremental:
            try:
                with tf_path.open("rb") as fh:
                    raw_bytes = fh.read()
                self.bytes_read_total += len(raw_bytes)
            except OSError:
                return result

            promoted_bridge_steps = {}
            clean_end, has_pend, subagent_spawns, last_cmd_text = self._ingest_parsed_lines(
                raw_chunk_bytes=raw_bytes,
                base_offset=0,
                file_mtime_ns=file_mtime_ns,
                now_sec=now_sec,
                corrupt_grace_sec=corrupt_grace_sec,
                result=result,
                bg_cmd_candidates=bg_cmd_candidates,
                subagent_spawns=subagent_spawns,
                last_cmd_text=last_cmd_text,
                bridge_tokens=bridge_tokens,
                promoted_bridge_steps=promoted_bridge_steps,
            )
            self._file_caches[cache_key] = _TranscriptFileCache(
                ino=ino,
                parsed_offset=clean_end,
                last_checked_size=fsize,
                last_checked_mtime_ns=file_mtime_ns,
                prefix_tail_guard=raw_bytes[max(0, clean_end - 64) : clean_end],
                has_pending_tail_or_corrupt=has_pend,
                ignored_corrupt_snapshot=frozenset(result.newly_ignored_corrupt_offsets),
                raw_steps_by_index=dict(result.raw_steps_by_index),
                discovered_env_vars=set(result.discovered_env_vars),
                last_model=result.last_model,
                bg_cmd_candidates=list(bg_cmd_candidates),
                subagent_spawns=subagent_spawns,
                last_cmd_text=last_cmd_text,
                bridge_tokens_ver=bridge_tokens_ver,
                promoted_bridge_steps=dict(promoted_bridge_steps),
            )

        workspace_path = self._resolve_workspace_path(session_cfg)
        if "workspace_label" in session_cfg and session_cfg.get("workspace_label") is not None:
            workspace_label = str(session_cfg.get("workspace_label"))
        else:
            workspace_label = HOME_USER_PATH_RE.sub("~", workspace_path)
        git_branch = read_git_branch_readonly(workspace_path) if workspace_path else ""

        # Correlate live `agy` process & direct background child tasks from read-only `ps`
        ps_rows = self.ps_provider()
        live_agy_pids: set[int] = set()
        children_by_ppid: dict[int, list[tuple[int, str, str]]] = {}
        for pid, ppid, etime, cmd in ps_rows:
            children_by_ppid.setdefault(ppid, []).append((pid, etime, cmd))
            if (
                f"--conversation={conv_id}" in cmd
                or f"--conversation {conv_id}" in cmd
                or f"--resume={conv_id}" in cmd
            ):
                live_agy_pids.add(pid)

        if not live_agy_pids and bg_cmd_candidates:
            candidate_snippets: set[str] = set()
            for raw_cand in bg_cmd_candidates:
                for raw_ln in raw_cand.splitlines():
                    ln = raw_ln.strip()
                    if (
                        not ln
                        or ln.startswith("#")
                        or ln.startswith("set -")
                        or ln.startswith("sleep ")
                        or ln.startswith("cd ")
                        or "bridge-wait" in ln
                    ):
                        continue
                    ln_norm = re.sub(r"^python3?\s+", "", ln)
                    if len(ln_norm) >= 20:
                        candidate_snippets.add(ln_norm[:64])

            best_pid: int | None = None
            best_score = 0
            for pid, _ppid, _etime, cmd in ps_rows:
                base_bin = cmd.split()[0].split("/")[-1] if cmd.split() else ""
                if base_bin != "agy":
                    continue
                # Never match an `agy` process explicitly bound to a DIFFERENT conversation/resume ID
                explicit_ids = re.findall(
                    r"--(?:conversation|resume)(?:=|\s+)([0-9a-fA-F-]{8,})", cmd
                )
                if explicit_ids and conv_id not in explicit_ids:
                    continue
                matched_snips: set[str] = set()
                for _cpid, _cetime, ccmd in children_by_ppid.get(pid, []):
                    normalized_ccmd = ccmd.replace("\\012", "\n")
                    for snip in candidate_snippets:
                        if snip and snip in normalized_ccmd:
                            matched_snips.add(snip)
                if len(matched_snips) > best_score:
                    best_score = len(matched_snips)
                    best_pid = pid
            if best_pid is not None and best_score > 0:
                live_agy_pids.add(best_pid)

        running_tasks: list[dict[str, str]] = []
        for agy_pid in sorted(live_agy_pids):
            for cpid, cetime, ccmd in children_by_ppid.get(agy_pid, []):
                cleaned_cmd = ccmd.replace("\\012", " ").strip()
                if not cleaned_cmd or cleaned_cmd.startswith("ps "):
                    continue
                if cleaned_cmd.startswith("caffeinate -dimsu"):
                    continue
                if "bridge-wait" in cleaned_cmd and "agy_session_sync" in cleaned_cmd:
                    continue
                for prefix in ("zsh -c ", "/bin/zsh -c ", "bash -c ", "/bin/bash -c "):
                    if cleaned_cmd.startswith(prefix):
                        cleaned_cmd = cleaned_cmd[len(prefix) :].strip()
                        break
                running_tasks.append(
                    {
                        "id": f"pid-{cpid}",
                        "title": cleaned_cmd,
                        "startedAt": cetime.strip(),
                        "status": "running",
                    }
                )

        any_step_running = any(
            s.get("status") == "running" for s in result.raw_steps_by_index.values()
        )
        recent_file_touch = (now_sec - (file_mtime_ns / 1e9)) <= 180.0
        if session_cfg.get("archived"):
            reported_state = "archived"
        elif running_tasks or any_step_running or (live_agy_pids and recent_file_touch):
            reported_state = "running"
        else:
            reported_state = "idle"

        agent_count = (1 if live_agy_pids else 0) + min(subagent_spawns, 16)
        result.raw_runtime = {
            "runtimeUpdatedNs": time.time_ns(),
            "workspaceLabel": workspace_label,
            "gitBranch": git_branch,
            "activeModel": result.last_model,
            "reportedState": reported_state,
            "agentCount": agent_count,
            "runningTasks": running_tasks,
            "omittedTaskCount": 0,
        }
        return result


# ---------------------------------------------------------------------------
# Per-Session Isolated State File & `fcntl.flock` Manager (§5.4)
# ---------------------------------------------------------------------------


def session_state_paths(
    state_dir: Path, slug: str, source_tool: str, source_session_id: str
) -> tuple[Path, Path]:
    """Validate slug first, then return `(state_json_path, lock_file_path)`."""
    valid_slug = validate_session_slug(slug)
    ident_hash = hashlib.sha256(
        f"{source_tool}:{source_session_id}".encode("utf-8")
    ).hexdigest()[:12]
    sessions_dir = state_dir / "sessions"
    base_name = f"{valid_slug}--{ident_hash}"
    return sessions_dir / f"{base_name}.json", sessions_dir / f"{base_name}.lock"


class SessionStateLock:
    def __init__(self, lock_path: Path) -> None:
        self.lock_path = lock_path
        self._fd: int | None = None

    def __enter__(self) -> "SessionStateLock":
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(self.lock_path), os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
        except Exception:
            os.close(fd)
            raise
        self._fd = fd
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._fd is not None:
            try:
                fcntl.flock(self._fd, fcntl.LOCK_UN)
            finally:
                os.close(self._fd)
                self._fd = None


def default_session_state(slug: str, source_tool: str, source_session_id: str) -> dict[str, Any]:
    return {
        "slug": slug,
        "source_tool": source_tool,
        "source_session_id": source_session_id,
        "ack_step_index": -1,
        "open_step_indices": [],
        "pending_gap_indices": [],
        "gap_watches": [],
        "corrupt_first_seen": {},
        "ignored_corrupt_offsets": [],
        "known_credential_env_vars": [],
        "step_hashes": {},
        "step_source_ns": {},
        "last_runtime_fingerprint": "",
        "last_heartbeat_sec": 0.0,
        "placeholder_degraded_count": 0,
        "halted_reason": None,
        "reconciled": False,
    }


def load_session_state(
    state_path: Path, slug: str, source_tool: str, source_session_id: str
) -> dict[str, Any]:
    base = default_session_state(slug, source_tool, source_session_id)
    if not state_path.is_file():
        return base
    try:
        loaded = json.loads(state_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            base.update(loaded)
    except (OSError, ValueError):
        pass
    return base


def atomic_save_session_state(state_path: Path, state: dict[str, Any]) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = state_path.with_name(f".{state_path.name}.tmp.{os.getpid()}")
    encoded = (json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode(
        "utf-8"
    )
    fd = os.open(str(tmp_path), os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    try:
        os.write(fd, encoded)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, state_path)


# ---------------------------------------------------------------------------
# HTTP Sync Transport & Exhaustive Error-Code Dispatch (§5.3)
# ---------------------------------------------------------------------------

TRANSIENT_HTTP_STATUSES = frozenset({429, 500, 502, 503, 504})
CURSOR_REALIGN_ERRORS = frozenset({"cursor_mismatch", "non_contiguous_batch"})
SPLITTABLE_ERRORS = frozenset({"payload_too_large", "invalid_step"})


@dataclass
class HttpSyncResponse:
    status: int
    body: dict[str, Any]
    retry_after_sec: float | None = None
    network_error: str | None = None


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse 3xx redirects so `Authorization: Bearer csync_...` never leaks across hosts or HTTP."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            f"redirect_blocked: HTTP {code} redirect refused",
            headers,
            fp,
        )


def _build_verified_ssl_context() -> ssl.SSLContext:
    """Create a verified TLS context, additively loading system CA bundles when OpenSSL loads 0 root CAs (e.g. Homebrew `.keepme`)."""
    ctx = ssl.create_default_context()
    if ctx.cert_store_stats().get("x509_ca", 0) == 0:
        for candidate in ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt"):
            if os.path.isfile(candidate):
                ctx.load_verify_locations(cafile=candidate)
                if ctx.cert_store_stats().get("x509_ca", 0) > 0:
                    break
    return ctx


class UrllibSyncTransport:
    def __init__(self, server_origin: str, sync_token: str, *, timeout_sec: float = 20.0) -> None:
        self.server_origin = validate_server_origin(server_origin)
        self.sync_token = sync_token.strip()
        self.timeout_sec = timeout_sec
        # Bypass local proxy for direct domestic ECS reliability, enforce verified TLS CAs, and block 3xx Bearer leaks
        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=_build_verified_ssl_context()),
            _NoRedirectHandler(),
        )

    def _request(self, method: str, path_and_query: str, body_bytes: bytes | None = None) -> HttpSyncResponse:
        url = f"{self.server_origin}{path_and_query}"
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {self.sync_token}",
            "User-Agent": "agy-session-sync/1.0",
        }
        if body_bytes is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
        req = urllib.request.Request(url, data=body_bytes, headers=headers, method=method)
        try:
            with self._opener.open(req, timeout=self.timeout_sec) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                try:
                    parsed = json.loads(raw) if raw.strip() else {}
                except ValueError:
                    parsed = {}
                return HttpSyncResponse(
                    status=resp.status,
                    body=parsed if isinstance(parsed, dict) else {},
                )
        except urllib.error.HTTPError as exc:
            raw = ""
            try:
                raw = exc.read().decode("utf-8", errors="replace")
            except (OSError, http.client.HTTPException):
                pass
            try:
                parsed = json.loads(raw) if raw.strip() else {}
            except ValueError:
                parsed = {}
            retry_hdr = exc.headers.get("Retry-After") if exc.headers else None
            retry_val: float | None = None
            if retry_hdr:
                try:
                    retry_val = max(1.0, float(retry_hdr))
                except ValueError:
                    retry_val = None
            if retry_val is None and isinstance(parsed, dict) and isinstance(parsed.get("retryAfter"), (int, float)):
                retry_val = max(1.0, float(parsed["retryAfter"]))
            return HttpSyncResponse(
                status=exc.code,
                body=parsed if isinstance(parsed, dict) else {},
                retry_after_sec=retry_val,
            )
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as exc:
            return HttpSyncResponse(status=0, body={}, network_error=str(exc))

    def get_cursor(
        self, *, slug: str, source_tool: str, source_session_id: str, open_after: int = -1
    ) -> HttpSyncResponse:
        qs = urllib.parse.urlencode(
            {
                "slug": slug,
                "source_tool": source_tool,
                "source_session_id": source_session_id,
                "open_after": str(open_after),
            }
        )
        return self._request("GET", f"/api/creation/sync/cursor/?{qs}")

    def post_sync(self, body_bytes: bytes) -> HttpSyncResponse:
        return self._request("POST", "/api/creation/sync/", body_bytes)

    def post_input_claim(self, body_bytes: bytes) -> HttpSyncResponse:
        return self._request("POST", "/api/creation/sync/inputs/claim/", body_bytes)

    def post_input_heartbeat(self, body_bytes: bytes) -> HttpSyncResponse:
        return self._request("POST", "/api/creation/sync/inputs/heartbeat/", body_bytes)


def classify_sync_error(resp: HttpSyncResponse, *, is_patch_request: bool = False) -> str:
    """Return `'ok' | 'transient' | 'realign' | 'split' | 'halt'` per §5.3 exhaustive dispatch table."""
    if resp.status == 200:
        return "ok"
    if resp.network_error is not None or resp.status == 0 or resp.status in TRANSIENT_HTTP_STATUSES:
        return "transient"
    err_code = str(resp.body.get("error") or resp.body.get("code") or "")
    if (
        (resp.status == 409 and err_code == "cursor_mismatch")
        or (resp.status == 400 and err_code == "non_contiguous_batch")
        or (is_patch_request and resp.status == 400 and err_code == "invalid_patch_step")
    ):
        return "realign"
    if resp.status == 413 or (resp.status == 400 and err_code == "invalid_step"):
        return "split"
    return "halt"


# ---------------------------------------------------------------------------
# Per-Session Sync Engine
# ---------------------------------------------------------------------------


class SessionSyncWorker:
    def __init__(
        self,
        *,
        session_cfg: dict[str, Any],
        adapter: SessionSourceAdapter,
        transport: UrllibSyncTransport,
        state_dir: Path,
        corrupt_grace_sec: float = DEFAULT_CORRUPT_GRACE_SEC,
        gap_grace_sec: float = DEFAULT_GAP_GRACE_SEC,
        heartbeat_interval_sec: float = DEFAULT_HEARTBEAT_INTERVAL_SEC,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.slug = validate_session_slug(session_cfg.get("slug"))
        self.source_tool = str(session_cfg.get("source_tool") or adapter.source_tool).strip()
        self.source_session_id = str(session_cfg.get("source_session_id") or "").strip()
        if not self.source_tool or not self.source_session_id:
            raise ValueError("source_tool and source_session_id must be non-empty.")
        self.session_cfg = dict(session_cfg)
        self.session_cfg["slug"] = self.slug
        self.session_cfg["source_tool"] = self.source_tool
        self.session_cfg["source_session_id"] = self.source_session_id

        self.adapter = adapter
        self.transport = transport
        self.state_dir = state_dir
        self.state_path, self.lock_path = session_state_paths(
            state_dir, self.slug, self.source_tool, self.source_session_id
        )
        self.corrupt_grace_sec = corrupt_grace_sec
        self.gap_grace_sec = gap_grace_sec
        self.heartbeat_interval_sec = heartbeat_interval_sec
        self.sleep_fn = sleep_fn

        self._transient_attempt = 0
        self._next_retry_at = 0.0
        self._instance_reconciled = False
        self._sanitized_cache: dict[int, tuple[str, tuple[str, ...], dict[str, Any]]] = {}
        self.sanitize_call_count = 0

    def _session_meta_envelope(self, *, include_titles: bool = False) -> dict[str, Any]:
        meta: dict[str, Any] = {
            "slug": self.slug,
            "sourceTool": self.source_tool,
            "sourceSessionId": self.source_session_id,
        }
        if include_titles:
            if self.session_cfg.get("title"):
                meta["title"] = str(self.session_cfg["title"])[:160]
            if self.session_cfg.get("subtitle"):
                meta["subtitle"] = str(self.session_cfg["subtitle"])[:240]
        return meta

    def _reconcile_cursor_all_pages(self, state: dict[str, Any]) -> str:
        """Fetch all pages of `GET /api/creation/sync/cursor/?open_after=...` until `hasMoreOpen == False`."""
        open_after = -1
        all_open: set[int] = set()
        prev_local_ack = int(state.get("ack_step_index", -1))
        prev_server_rev = int(state.get("server_current_revision") or 0)
        prev_server_max_ns = int(state.get("server_max_source_ns") or 0)

        ack_index = prev_local_ack
        server_exists = True
        server_rev = 0
        server_max_ns = 0

        for _ in range(500):
            resp = self.transport.get_cursor(
                slug=self.slug,
                source_tool=self.source_tool,
                source_session_id=self.source_session_id,
                open_after=open_after,
            )
            action = classify_sync_error(resp)
            if action == "transient":
                self._schedule_transient_backoff(resp)
                return "transient"
            if action != "ok":
                err_code = str(resp.body.get("error") or f"http_{resp.status}")
                state["halted_reason"] = err_code
                return "halt"

            server_exists = bool(resp.body.get("exists", False))
            ack_index = int(resp.body.get("ackStepIndex", -1))
            server_rev = max(server_rev, int(resp.body.get("currentRevision") or 0))
            server_max_ns = max(server_max_ns, int(resp.body.get("maxSourceUpdatedNs") or 0))
            page_open = [int(i) for i in (resp.body.get("openStepIndices") or [])]
            all_open.update(page_open)
            if not resp.body.get("hasMoreOpen"):
                break
            next_after = resp.body.get("nextOpenAfter")
            if not isinstance(next_after, int) or next_after <= open_after:
                break
            open_after = next_after

        server_rolled_back = (
            (not server_exists and prev_local_ack >= 0)
            or ack_index < prev_local_ack
            or server_rev < prev_server_rev
            or server_max_ns < prev_server_max_ns
        )

        state["ack_step_index"] = ack_index
        state["server_current_revision"] = server_rev
        state["server_max_source_ns"] = server_max_ns
        state["open_step_indices"] = sorted(i for i in all_open if 0 <= i <= ack_index)

        if server_rolled_back:
            # Server underwent replace-session or --restore-db -> clear cached step digests so diverged/replaced rows re-sync cleanly
            state["step_hashes"] = {}
            state["step_source_ns"] = {}
            state["last_runtime_fingerprint"] = ""
            if not server_exists or ack_index < 0:
                state["pending_gap_indices"] = []
                state["gap_watches"] = []
            else:
                state["pending_gap_indices"] = sorted(
                    int(x) for x in (state.get("pending_gap_indices") or []) if 0 <= int(x) <= ack_index
                )
                state["gap_watches"] = [
                    w for w in (state.get("gap_watches") or [])
                    if isinstance(w, dict) and int(w.get("until_index", -1)) > ack_index
                ]
        else:
            state["pending_gap_indices"] = sorted(
                int(x) for x in (state.get("pending_gap_indices") or []) if 0 <= int(x) <= ack_index
            )
            state["step_hashes"] = {
                k: v for k, v in (state.get("step_hashes") or {}).items() if int(k) <= ack_index
            }
            state["step_source_ns"] = {
                k: v for k, v in (state.get("step_source_ns") or {}).items() if int(k) <= ack_index
            }

        state["reconciled"] = True
        self._instance_reconciled = True
        self._transient_attempt = 0
        self._next_retry_at = 0.0
        return "ok"

    def _schedule_transient_backoff(self, resp: HttpSyncResponse, *, now_sec: float | None = None) -> None:
        now = time.time() if now_sec is None else now_sec
        step_delay = TRANSIENT_BACKOFF_STEPS[
            min(self._transient_attempt, len(TRANSIENT_BACKOFF_STEPS) - 1)
        ]
        self._transient_attempt += 1
        delay = max(step_delay, resp.retry_after_sec or 0.0)
        self._next_retry_at = now + delay
        # Force fresh cursor reconciliation when network recovers (§5.4)
        self._instance_reconciled = False

    def _submit_contiguous_entries(
        self,
        *,
        state: dict[str, Any],
        prev_ack: int,
        entries: list[tuple[int, dict[str, Any] | None]],
    ) -> str:
        """Submit `(prev_ack, entries[-1][0]]` with binary split fallback ONLY on 413 / `invalid_step`."""
        if not entries:
            return "ok"
        batch_end = entries[-1][0]
        steps_list = [step for _idx, step in entries if step is not None]
        skipped_list = [idx for idx, step in entries if step is None]

        payload: dict[str, Any] = {
            "session": self._session_meta_envelope(include_titles=(prev_ack == -1)),
            "prevAckStepIndex": prev_ack,
            "batchEndStepIndex": batch_end,
            "steps": steps_list,
        }
        if skipped_list:
            payload["skippedStepIndices"] = skipped_list

        body_bytes = encode_sync_payload(payload)
        if len(body_bytes) > MAX_WIRE_BODY_BYTES and len(entries) > 1:
            mid = len(entries) // 2
            left_res = self._submit_contiguous_entries(
                state=state, prev_ack=prev_ack, entries=entries[:mid]
            )
            if left_res != "ok":
                return left_res
            return self._submit_contiguous_entries(
                state=state, prev_ack=entries[mid - 1][0], entries=entries[mid:]
            )

        resp = self.transport.post_sync(body_bytes)
        action = classify_sync_error(resp)
        if action == "ok":
            self._transient_attempt = 0
            self._next_retry_at = 0.0
            state["ack_step_index"] = batch_end
            if isinstance(resp.body.get("currentRevision"), int):
                state["server_current_revision"] = max(
                    int(state.get("server_current_revision") or 0),
                    int(resp.body["currentRevision"]),
                )
            if isinstance(resp.body.get("maxSourceUpdatedNs"), int):
                state["server_max_source_ns"] = max(
                    int(state.get("server_max_source_ns") or 0),
                    int(resp.body["maxSourceUpdatedNs"]),
                )
            open_set = set(int(x) for x in state.get("open_step_indices") or [])
            hashes: dict[str, str] = state.setdefault("step_hashes", {})
            ns_map: dict[str, int] = state.setdefault("step_source_ns", {})
            for s in steps_list:
                s_idx = int(s["stepIndex"])
                hashes[str(s_idx)] = compute_step_payload_hash(s)
                ns_map[str(s_idx)] = int(s["sourceUpdatedNs"])
                if s["status"] == "running":
                    open_set.add(s_idx)
                else:
                    open_set.discard(s_idx)
            state["open_step_indices"] = sorted(open_set)
            atomic_save_session_state(self.state_path, state)
            return "ok"

        if action == "transient":
            self._schedule_transient_backoff(resp)
            return "transient"

        if action == "realign":
            return "realign"

        if action == "split":
            if len(entries) > 1:
                mid = len(entries) // 2
                left_res = self._submit_contiguous_entries(
                    state=state, prev_ack=prev_ack, entries=entries[:mid]
                )
                if left_res != "ok":
                    return left_res
                return self._submit_contiguous_entries(
                    state=state, prev_ack=entries[mid - 1][0], entries=entries[mid:]
                )
            # Single entry failed with 413 / invalid_step -> degrade to minimal placeholder preserving status & sourceUpdatedNs
            only_idx, only_step = entries[0]
            if only_step is None:
                state["halted_reason"] = str(resp.body.get("error") or "invalid_step")
                atomic_save_session_state(self.state_path, state)
                return "halt"
            placeholder = build_minimal_placeholder_step(only_step)
            ph_payload = {
                "session": self._session_meta_envelope(include_titles=(prev_ack == -1)),
                "prevAckStepIndex": prev_ack,
                "batchEndStepIndex": only_idx,
                "steps": [placeholder],
            }
            ph_resp = self.transport.post_sync(encode_sync_payload(ph_payload))
            ph_action = classify_sync_error(ph_resp)
            if ph_action == "ok":
                state["ack_step_index"] = only_idx
                state["placeholder_degraded_count"] = int(state.get("placeholder_degraded_count") or 0) + 1
                open_set = set(int(x) for x in state.get("open_step_indices") or [])
                if placeholder["status"] == "running":
                    open_set.add(only_idx)
                else:
                    open_set.discard(only_idx)
                state["open_step_indices"] = sorted(open_set)
                state.setdefault("step_hashes", {})[str(only_idx)] = compute_step_payload_hash(placeholder)
                state.setdefault("step_source_ns", {})[str(only_idx)] = int(placeholder["sourceUpdatedNs"])
                atomic_save_session_state(self.state_path, state)
                return "ok"
            if ph_action == "transient":
                self._schedule_transient_backoff(ph_resp)
                return "transient"
            state["halted_reason"] = str(ph_resp.body.get("error") or f"http_{ph_resp.status}")
            atomic_save_session_state(self.state_path, state)
            return "halt"

        # Halt on 401/403/405/410/409 source_mismatch/non-step 400/unknown
        state["halted_reason"] = str(resp.body.get("error") or f"http_{resp.status}")
        atomic_save_session_state(self.state_path, state)
        return "halt"

    def _submit_patch_steps(
        self,
        *,
        state: dict[str, Any],
        patch_steps: list[dict[str, Any]],
    ) -> str:
        """Submit cursorless patch/backfill steps (`step_index <= ack_step_index`)."""
        if not patch_steps:
            return "ok"
        payload = {
            "session": self._session_meta_envelope(include_titles=False),
            "steps": patch_steps,
        }
        body_bytes = encode_sync_payload(payload)
        if len(body_bytes) > MAX_WIRE_BODY_BYTES and len(patch_steps) > 1:
            mid = len(patch_steps) // 2
            r1 = self._submit_patch_steps(state=state, patch_steps=patch_steps[:mid])
            if r1 != "ok":
                return r1
            return self._submit_patch_steps(state=state, patch_steps=patch_steps[mid:])

        resp = self.transport.post_sync(body_bytes)
        action = classify_sync_error(resp, is_patch_request=True)
        if action == "ok":
            self._transient_attempt = 0
            self._next_retry_at = 0.0
            open_set = set(int(x) for x in state.get("open_step_indices") or [])
            gap_set = set(int(x) for x in state.get("pending_gap_indices") or [])
            hashes: dict[str, str] = state.setdefault("step_hashes", {})
            ns_map: dict[str, int] = state.setdefault("step_source_ns", {})
            for s in patch_steps:
                s_idx = int(s["stepIndex"])
                hashes[str(s_idx)] = compute_step_payload_hash(s)
                ns_map[str(s_idx)] = int(s["sourceUpdatedNs"])
                gap_set.discard(s_idx)
                if s["status"] == "running":
                    open_set.add(s_idx)
                else:
                    open_set.discard(s_idx)
            if isinstance(resp.body.get("currentRevision"), int):
                state["server_current_revision"] = max(
                    int(state.get("server_current_revision") or 0),
                    int(resp.body["currentRevision"]),
                )
            ack_max_ns = max((int(s["sourceUpdatedNs"]) for s in patch_steps), default=0)
            if isinstance(resp.body.get("maxSourceUpdatedNs"), int):
                ack_max_ns = max(ack_max_ns, int(resp.body["maxSourceUpdatedNs"]))
            state["server_max_source_ns"] = max(
                int(state.get("server_max_source_ns") or 0),
                ack_max_ns,
            )
            state["open_step_indices"] = sorted(open_set)
            state["pending_gap_indices"] = sorted(gap_set)
            atomic_save_session_state(self.state_path, state)
            return "ok"

        if action == "transient":
            self._schedule_transient_backoff(resp)
            return "transient"

        if action == "realign":
            return "realign"

        if action == "split":
            if len(patch_steps) > 1:
                mid = len(patch_steps) // 2
                r1 = self._submit_patch_steps(state=state, patch_steps=patch_steps[:mid])
                if r1 != "ok":
                    return r1
                return self._submit_patch_steps(state=state, patch_steps=patch_steps[mid:])
            placeholder = build_minimal_placeholder_step(patch_steps[0])
            ph_resp = self.transport.post_sync(
                encode_sync_payload(
                    {
                        "session": self._session_meta_envelope(include_titles=False),
                        "steps": [placeholder],
                    }
                )
            )
            ph_action = classify_sync_error(ph_resp, is_patch_request=True)
            if ph_action == "realign":
                return "realign"
            if ph_action == "ok":
                s_idx = int(placeholder["stepIndex"])
                state["placeholder_degraded_count"] = int(state.get("placeholder_degraded_count") or 0) + 1
                gap_set = set(int(x) for x in state.get("pending_gap_indices") or [])
                gap_set.discard(s_idx)
                open_set = set(int(x) for x in state.get("open_step_indices") or [])
                if placeholder["status"] == "running":
                    open_set.add(s_idx)
                else:
                    open_set.discard(s_idx)
                state["pending_gap_indices"] = sorted(gap_set)
                state["open_step_indices"] = sorted(open_set)
                state.setdefault("step_hashes", {})[str(s_idx)] = compute_step_payload_hash(placeholder)
                state.setdefault("step_source_ns", {})[str(s_idx)] = int(placeholder["sourceUpdatedNs"])
                atomic_save_session_state(self.state_path, state)
                return "ok"
            if ph_action == "transient":
                self._schedule_transient_backoff(ph_resp)
                return "transient"
            state["halted_reason"] = str(ph_resp.body.get("error") or f"http_{ph_resp.status}")
            atomic_save_session_state(self.state_path, state)
            return "halt"

        state["halted_reason"] = str(resp.body.get("error") or f"http_{resp.status}")
        atomic_save_session_state(self.state_path, state)
        return "halt"

    def sync_once(self, *, now_sec: float | None = None) -> dict[str, Any]:
        """Run one non-blocking sync cycle for this session under its dedicated `.lock`."""
        now = time.time() if now_sec is None else now_sec
        if now < self._next_retry_at:
            return {"slug": self.slug, "status": "backoff", "retryAt": self._next_retry_at}

        with SessionStateLock(self.lock_path):
            state = load_session_state(
                self.state_path, self.slug, self.source_tool, self.source_session_id
            )
            if state.get("halted_reason"):
                return {
                    "slug": self.slug,
                    "status": "halted",
                    "reason": state["halted_reason"],
                }

            # 1. Reconcile authoritative cursor + all `open_after` pages on worker startup or after network recovery
            if not self._instance_reconciled or not state.get("reconciled"):
                rec_status = self._reconcile_cursor_all_pages(state)
                atomic_save_session_state(self.state_path, state)
                if rec_status != "ok":
                    return {
                        "slug": self.slug,
                        "status": rec_status,
                        "reason": state.get("halted_reason"),
                    }

            # 2. Scan local source read-only
            corrupt_seen = {
                int(k): float(v)
                for k, v in (state.get("corrupt_first_seen") or {}).items()
            }
            ignored_corrupt = {int(x) for x in (state.get("ignored_corrupt_offsets") or [])}
            scan_res = self.adapter.scan(
                self.session_cfg,
                corrupt_first_seen=corrupt_seen,
                ignored_corrupt_offsets=ignored_corrupt,
                corrupt_grace_sec=self.corrupt_grace_sec,
                now_sec=now,
            )
            state["corrupt_first_seen"] = {
                str(k): v for k, v in scan_res.corrupt_first_seen.items()
            }
            state["ignored_corrupt_offsets"] = sorted(
                scan_res.newly_ignored_corrupt_offsets
            )

            prev_known_vars = set(state.get("known_credential_env_vars") or [])
            known_vars = prev_known_vars | scan_res.discovered_env_vars
            newly_added_vars = known_vars - prev_known_vars
            if newly_added_vars:
                state["known_credential_env_vars"] = sorted(known_vars)

            # Sanitize + 4-stage UTF-8 truncate only newly added or modified steps (in-memory digest cache)
            known_vars_key = tuple(sorted(known_vars))
            sanitized_by_idx: dict[int, dict[str, Any]] = {}
            next_san_cache: dict[int, tuple[str, tuple[str, ...], dict[str, Any]]] = {}
            for s_idx, raw_step in scan_res.raw_steps_by_index.items():
                raw_digest = str(raw_step.get("_rawDigest") or "")
                cached_item = self._sanitized_cache.get(s_idx) if raw_digest else None
                if (
                    cached_item is not None
                    and cached_item[0] == raw_digest
                    and cached_item[1] == known_vars_key
                ):
                    san_obj = dict(cached_item[2])
                    next_san_cache[s_idx] = cached_item
                else:
                    san_obj = sanitize_and_truncate_step(raw_step, known_vars)
                    self.sanitize_call_count += 1
                    if raw_digest:
                        next_san_cache[s_idx] = (raw_digest, known_vars_key, dict(san_obj))
                sanitized_by_idx[s_idx] = san_obj
            self._sanitized_cache = next_san_cache

            realign_attempts = 0
            while realign_attempts < 3:
                ack = int(state.get("ack_step_index", -1))
                hashes: dict[str, str] = state.setdefault("step_hashes", {})
                ns_map: dict[str, int] = state.setdefault("step_source_ns", {})

                # 3. Collect cursorless patch/backfill steps (`0 <= idx <= ack`)
                candidates_to_check: set[int] = set()
                candidates_to_check.update(
                    int(x) for x in (state.get("open_step_indices") or []) if 0 <= int(x) <= ack
                )
                candidates_to_check.update(
                    int(x) for x in (state.get("pending_gap_indices") or []) if 0 <= int(x) <= ack
                )
                if newly_added_vars:
                    # Retroactively re-check all already-synced steps for newly discovered `--*-env <VAR>`
                    candidates_to_check.update(
                        idx for idx in sanitized_by_idx if 0 <= idx <= ack
                    )
                # Also check any step `<= ack` whose content hash changed (e.g. running -> done)
                for idx, s_obj in sanitized_by_idx.items():
                    if 0 <= idx <= ack:
                        new_h = compute_step_payload_hash(s_obj)
                        if hashes.get(str(idx)) != new_h:
                            candidates_to_check.add(idx)

                pending_gaps_set = set(int(x) for x in (state.get("pending_gap_indices") or []))
                open_steps_set = set(int(x) for x in (state.get("open_step_indices") or []))
                running_max_ns = int(state.get("server_max_source_ns") or 0)
                patch_steps: list[dict[str, Any]] = []
                for idx in sorted(candidates_to_check):
                    s_obj = sanitized_by_idx.get(idx)
                    if s_obj is None:
                        continue
                    new_h = compute_step_payload_hash(s_obj)
                    old_h = hashes.get(str(idx))
                    in_gaps = idx in pending_gaps_set
                    in_open = idx in open_steps_set
                    if old_h != new_h or in_gaps or (in_open and s_obj["status"] != "running"):
                        prev_ns = int(ns_map.get(str(idx), 0))
                        if prev_ns == 0:
                            prev_ns = running_max_ns
                        patched = dict(s_obj)
                        if patched["sourceUpdatedNs"] <= prev_ns:
                            patched["sourceUpdatedNs"] = prev_ns + 1
                        running_max_ns = max(running_max_ns, int(patched["sourceUpdatedNs"]))
                        patch_steps.append(patched)

                realign_needed = False
                for i in range(0, len(patch_steps), MAX_STEPS_PER_BATCH):
                    chunk = patch_steps[i : i + MAX_STEPS_PER_BATCH]
                    p_res = self._submit_patch_steps(state=state, patch_steps=chunk)
                    if p_res == "realign":
                        realign_needed = True
                        break
                    if p_res != "ok":
                        return {
                            "slug": self.slug,
                            "status": p_res,
                            "reason": state.get("halted_reason"),
                        }

                if realign_needed:
                    realign_attempts += 1
                    rec = self._reconcile_cursor_all_pages(state)
                    atomic_save_session_state(self.state_path, state)
                    if rec != "ok":
                        return {"slug": self.slug, "status": rec}
                    continue

                # 4. Contiguous forward cursor advancement `(ack, max_available]`
                max_scanned = max(sanitized_by_idx.keys(), default=-1)
                if max_scanned > ack:
                    raw_watches = state.get("gap_watches") or []
                    watches: list[dict[str, float | int]] = [
                        {"until_index": int(w["until_index"]), "first_seen": float(w["first_seen"])}
                        for w in raw_watches
                        if isinstance(w, dict) and int(w.get("until_index", -1)) > ack
                    ]
                    if not watches or max_scanned > int(watches[-1]["until_index"]):
                        # Only append a new interval watch if there is actually at least one missing index in `(prev_until, max_scanned)`
                        prev_until = int(watches[-1]["until_index"]) if watches else ack
                        has_new_gap = any(
                            idx not in sanitized_by_idx
                            for idx in range(max(ack + 1, prev_until + 1), max_scanned)
                        )
                        if has_new_gap:
                            watches.append({"until_index": max_scanned, "first_seen": now})
                    state["gap_watches"] = watches

                    pending_gaps = set(int(x) for x in (state.get("pending_gap_indices") or []))
                    contiguous_entries: list[tuple[int, dict[str, Any] | None]] = []

                    for idx in range(ack + 1, max_scanned + 1):
                        if idx in sanitized_by_idx:
                            contiguous_entries.append((idx, sanitized_by_idx[idx]))
                        else:
                            first_gap_t = now
                            for w in watches:
                                if idx < int(w["until_index"]):
                                    first_gap_t = float(w["first_seen"])
                                    break
                            if now - first_gap_t < self.gap_grace_sec:
                                # Stop before unexpired gap and wait for late step write
                                break
                            contiguous_entries.append((idx, None))

                    # Slice into bounded sub-batches (`<= 50` steps, `<= 500` total entries, `<= 32768` B)
                    cursor_pos = 0
                    cur_prev_ack = ack
                    while cursor_pos < len(contiguous_entries):
                        sub_entries: list[tuple[int, dict[str, Any] | None]] = []
                        sub_steps_count = 0
                        while (
                            cursor_pos < len(contiguous_entries)
                            and len(sub_entries) < MAX_ENTRIES_PER_BATCH
                            and sub_steps_count < MAX_STEPS_PER_BATCH
                        ):
                            cand_idx, cand_step = contiguous_entries[cursor_pos]
                            if cand_step is not None and sub_steps_count + 1 > MAX_STEPS_PER_BATCH:
                                break
                            trial_entries = [*sub_entries, (cand_idx, cand_step)]
                            trial_payload: dict[str, Any] = {
                                "session": self._session_meta_envelope(
                                    include_titles=(cur_prev_ack == -1)
                                ),
                                "prevAckStepIndex": cur_prev_ack,
                                "batchEndStepIndex": cand_idx,
                                "steps": [s for _i, s in trial_entries if s is not None],
                            }
                            trial_skips = [i for i, s in trial_entries if s is None]
                            if trial_skips:
                                trial_payload["skippedStepIndices"] = trial_skips
                            if (
                                sub_entries
                                and len(encode_sync_payload(trial_payload)) > MAX_WIRE_BODY_BYTES
                            ):
                                break
                            sub_entries.append((cand_idx, cand_step))
                            if cand_step is not None:
                                sub_steps_count += 1
                            cursor_pos += 1

                        # Write-ahead gap persistence BEFORE sending `skippedStepIndices` (§5.4)
                        batch_skips = [i for i, s in sub_entries if s is None]
                        if batch_skips:
                            pending_gaps.update(batch_skips)
                            state["pending_gap_indices"] = sorted(pending_gaps)
                            atomic_save_session_state(self.state_path, state)

                        c_res = self._submit_contiguous_entries(
                            state=state,
                            prev_ack=cur_prev_ack,
                            entries=sub_entries,
                        )
                        if c_res == "realign":
                            realign_needed = True
                            break
                        if c_res != "ok":
                            return {
                                "slug": self.slug,
                                "status": c_res,
                                "reason": state.get("halted_reason"),
                            }
                        cur_prev_ack = sub_entries[-1][0]

                    state["gap_watches"] = [
                        w for w in (state.get("gap_watches") or [])
                        if int(w.get("until_index", -1)) > int(state.get("ack_step_index", -1))
                    ]

                    if realign_needed:
                        realign_attempts += 1
                        rec = self._reconcile_cursor_all_pages(state)
                        atomic_save_session_state(self.state_path, state)
                        if rec != "ok":
                            return {"slug": self.slug, "status": rec}
                        continue

                # 5. Independent lightweight runtime / heartbeat packet (`steps: []`, `<= 12288` B)
                if scan_res.raw_runtime:
                    sanitized_rt = sanitize_and_truncate_runtime(
                        scan_res.raw_runtime, known_vars
                    )
                    fp_obj = {
                        k: (
                            [
                                {"id": t["id"], "title": t["title"], "status": t["status"]}
                                for t in v
                            ]
                            if k == "runningTasks"
                            else v
                        )
                        for k, v in sanitized_rt.items()
                        if k != "runtimeUpdatedNs"
                    }
                    rt_fp = hashlib.sha256(
                        json.dumps(fp_obj, ensure_ascii=False, sort_keys=True).encode("utf-8")
                    ).hexdigest()
                    last_hb = float(state.get("last_heartbeat_sec") or 0.0)
                    if (
                        rt_fp != state.get("last_runtime_fingerprint")
                        or (now - last_hb) >= self.heartbeat_interval_sec
                    ):
                        ack_now = int(state.get("ack_step_index", -1))
                        rt_payload: dict[str, Any] = {
                            "session": self._session_meta_envelope(
                                include_titles=(ack_now == -1)
                            ),
                            "runtime": sanitized_rt,
                            "steps": [],
                        }
                        if ack_now == -1:
                            rt_payload["prevAckStepIndex"] = -1
                            rt_payload["batchEndStepIndex"] = -1
                        rt_resp = self.transport.post_sync(encode_sync_payload(rt_payload))
                        rt_action = classify_sync_error(rt_resp, is_patch_request=(ack_now != -1))
                        if rt_action == "ok":
                            state["last_runtime_fingerprint"] = rt_fp
                            state["last_heartbeat_sec"] = now
                        elif rt_action == "transient":
                            self._schedule_transient_backoff(rt_resp, now_sec=now)
                            atomic_save_session_state(self.state_path, state)
                            return {"slug": self.slug, "status": "transient"}
                        elif rt_action == "realign":
                            realign_attempts += 1
                            rec = self._reconcile_cursor_all_pages(state)
                            atomic_save_session_state(self.state_path, state)
                            if rec != "ok":
                                return {"slug": self.slug, "status": rec}
                            continue
                        else:
                            state["halted_reason"] = str(
                                rt_resp.body.get("error") or f"http_{rt_resp.status}"
                            )
                            atomic_save_session_state(self.state_path, state)
                            return {
                                "slug": self.slug,
                                "status": "halt",
                                "reason": state["halted_reason"],
                            }

                atomic_save_session_state(self.state_path, state)
                return {
                    "slug": self.slug,
                    "status": "ok",
                    "ackStepIndex": state["ack_step_index"],
                    "openCount": len(state.get("open_step_indices") or []),
                    "pendingGaps": list(state.get("pending_gap_indices") or []),
                    "placeholderDegradedCount": int(state.get("placeholder_degraded_count") or 0),
                }

            state["halted_reason"] = "cursor_realign_exhausted"
            atomic_save_session_state(self.state_path, state)
            return {
                "slug": self.slug,
                "status": "halt",
                "reason": "cursor_realign_exhausted",
            }


# ---------------------------------------------------------------------------
# Multi-Session Daemon with `config.json` `mtime` Hot-Reload
# ---------------------------------------------------------------------------


class MultiSessionSyncDaemon:
    def __init__(
        self,
        *,
        config_path: Path,
        state_dir: Path,
        adapter_factory: Callable[[dict[str, Any]], SessionSourceAdapter] | None = None,
        transport_factory: Callable[[str, str], UrllibSyncTransport] | None = None,
        enable_remote_input: bool = False,
    ) -> None:
        self.config_path = config_path
        self.state_dir = state_dir
        def make_adapter(item):
            if item.get("sources"):
                from multi_source import MultiSourceAdapter
                adapter = MultiSourceAdapter(item, state_dir)
                adapter.state_dir = state_dir
                return adapter
            adapter = AgyTranscriptAdapter()
            adapter.state_dir = state_dir
            return adapter
        self.adapter_factory = adapter_factory or make_adapter
        self.transport_factory = transport_factory or (
            lambda origin, token: UrllibSyncTransport(origin, token)
        )
        self._loaded_mtime_ns: int | None = None
        self._workers: dict[str, tuple[str, SessionSyncWorker]] = {}
        self._remote_input_manager: Any | None = None
        if enable_remote_input:
            from remote_input import RemoteInputManager
            self._remote_input_manager = RemoteInputManager(
                state_dir=self.state_dir,
                transport_factory=self.transport_factory,
            )

    def reload_if_needed(self) -> None:
        if not self.config_path.is_file():
            self._workers.clear()
            self._loaded_mtime_ns = None
            if self._remote_input_manager is not None:
                self._remote_input_manager.reconcile({})
            return
        try:
            st = self.config_path.stat()
        except OSError as exc:
            print(f"[agy-sync] Failed to stat config {self.config_path}: {exc}", file=sys.stderr)
            return
        if self._loaded_mtime_ns == st.st_mtime_ns:
            return

        try:
            cfg = json.loads(self.config_path.read_text(encoding="utf-8"))
            if not isinstance(cfg, dict):
                raise ValueError("config root must be a JSON object")
            server_origin = validate_server_origin(
                str(cfg.get("server_origin") or "https://www.wangjinghong.com").strip()
            )
        except (OSError, ValueError) as exc:
            print(
                f"[agy-sync] Ignoring invalid config reload at {self.config_path} (retaining active workers): {exc}",
                file=sys.stderr,
            )
            return
        default_token = str(cfg.get("sync_token") or os.environ.get("CREATION_SYNC_TOKEN") or "").strip()
        corrupt_grace = float(cfg.get("corrupt_grace_sec", DEFAULT_CORRUPT_GRACE_SEC))
        gap_grace = float(cfg.get("gap_grace_sec", DEFAULT_GAP_GRACE_SEC))
        hb_interval = float(cfg.get("heartbeat_interval_sec", DEFAULT_HEARTBEAT_INTERVAL_SEC))

        next_workers: dict[str, tuple[str, SessionSyncWorker]] = {}
        active_remote_cfgs: dict[str, tuple[dict[str, Any], str, str]] = {}
        for item in cfg.get("sessions") or []:
            if not isinstance(item, dict) or item.get("enabled", True) is False:
                continue
            raw_slug = item.get("slug")
            try:
                slug = validate_session_slug(raw_slug)
            except ValueError as exc:
                print(f"[agy-sync] Skipping invalid session slug {raw_slug!r}: {exc}", file=sys.stderr)
                continue
            tok = str(item.get("sync_token") or default_token).strip()
            if not tok:
                print(f"[agy-sync] Skipping {slug}: missing sync_token", file=sys.stderr)
                continue
            active_remote_cfgs[slug] = (dict(item), server_origin, tok)
            fp = json.dumps(
                {"origin": server_origin, "token": tok, "item": item},
                ensure_ascii=False,
                sort_keys=True,
            )
            prev = self._workers.get(slug)
            if prev is not None and prev[0] == fp:
                next_workers[slug] = prev
                continue
            adapter = self.adapter_factory(item)
            transport = self.transport_factory(server_origin, tok)
            worker = SessionSyncWorker(
                session_cfg=item,
                adapter=adapter,
                transport=transport,
                state_dir=self.state_dir,
                corrupt_grace_sec=corrupt_grace,
                gap_grace_sec=gap_grace,
                heartbeat_interval_sec=hb_interval,
            )
            next_workers[slug] = (fp, worker)

        self._workers = next_workers
        self._loaded_mtime_ns = st.st_mtime_ns
        if self._remote_input_manager is not None:
            self._remote_input_manager.reconcile(active_remote_cfgs)

    def shutdown(self, timeout_sec: float = 10.0) -> None:
        if self._remote_input_manager is not None:
            self._remote_input_manager.shutdown(timeout_sec=timeout_sec)

    def tick(self, *, now_sec: float | None = None) -> dict[str, dict[str, Any]]:
        self.reload_if_needed()
        results: dict[str, dict[str, Any]] = {}
        for slug, (_fp, worker) in list(self._workers.items()):
            try:
                results[slug] = worker.sync_once(now_sec=now_sec)
            except Exception as exc:  # pragma: no cover - defensive isolation per session
                results[slug] = {"slug": slug, "status": "error", "error": str(exc)}
        return results


# ---------------------------------------------------------------------------
# CLI Commands (`discover`, `add`, `status`, `run`, `install-launchd`)
# ---------------------------------------------------------------------------


def cmd_discover(args: argparse.Namespace) -> int:
    cli_root = Path(args.cli_root).expanduser()
    hist_path = cli_root / "history.jsonl"
    by_conv: dict[str, dict[str, Any]] = {}
    if hist_path.is_file():
        with hist_path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if not line.endswith("\n"):
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                cid = obj.get("conversationId")
                if isinstance(cid, str) and cid:
                    rec = by_conv.setdefault(cid, {"conversationId": cid, "workspace": "", "display": ""})
                    if obj.get("workspace"):
                        rec["workspace"] = str(obj["workspace"])
                    if obj.get("display") and not rec["display"]:
                        rec["display"] = str(obj["display"])[:80]

    brain_root = cli_root / "brain"
    rows: list[dict[str, Any]] = []
    if brain_root.is_dir():
        for child in brain_root.iterdir():
            tf = child / ".system_generated/logs/transcript_full.jsonl"
            if not tf.is_file():
                continue
            meta = by_conv.get(child.name, {})
            st = tf.stat()
            rows.append(
                {
                    "source_session_id": child.name,
                    "mtime": st.st_mtime,
                    "size_kb": round(st.st_size / 1024, 1),
                    "workspace": HOME_USER_PATH_RE.sub("~", str(meta.get("workspace") or "")),
                    "first_prompt": str(meta.get("display") or ""),
                }
            )
    rows.sort(key=lambda r: r["mtime"], reverse=True)
    for r in rows[: args.limit]:
        ts = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(r["mtime"]))
        print(
            f"{r['source_session_id']}  {ts}  {r['size_kb']:>8.1f} KB  "
            f"{r['workspace'] or '-'}  {r['first_prompt']}"
        )
    return 0


def cmd_add(args: argparse.Namespace) -> int:
    slug = validate_session_slug(args.slug)
    cfg_path = Path(args.config).expanduser()
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    if cfg_path.is_file():
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    else:
        cfg = {"server_origin": args.server_origin or "https://www.wangjinghong.com", "sessions": []}

    if args.server_origin:
        cfg["server_origin"] = validate_server_origin(args.server_origin)
    else:
        cfg["server_origin"] = validate_server_origin(
            cfg.get("server_origin") or "https://www.wangjinghong.com"
        )
    if args.sync_token_env:
        tok = os.environ.get(args.sync_token_env, "").strip()
        if not tok:
            raise SystemExit(f"Environment variable {args.sync_token_env!r} is empty.")
        cfg["sync_token"] = tok

    existing_entry = next(
        (s for s in (cfg.get("sessions") or []) if isinstance(s, dict) and s.get("slug") == slug),
        None,
    )
    if existing_entry is not None and existing_entry.get("sources"):
        raise SystemExit(f"Page {slug!r} already merges several sessions. Use `attach` to add another one.")
    sessions: list[dict[str, Any]] = [
        s for s in (cfg.get("sessions") or []) if isinstance(s, dict) and s.get("slug") != slug
    ]
    entry: dict[str, Any] = {
        "slug": slug,
        "source_tool": args.source_tool,
        "source_session_id": args.source_id.strip(),
        "enabled": True,
    }
    if existing_entry is not None and isinstance(existing_entry.get("remote_input"), dict):
        # Preserve existing remote_input opt-in settings when updating metadata for the same agy session
        if (
            args.source_tool == "agy"
            and existing_entry.get("source_tool") == "agy"
            and existing_entry.get("source_session_id") == entry["source_session_id"]
        ):
            entry["remote_input"] = dict(existing_entry["remote_input"])
    if args.workspace:
        entry["workspace_path"] = str(Path(args.workspace).expanduser())
    if args.workspace_label is not None:
        entry["workspace_label"] = args.workspace_label.strip()
    if args.title is not None:
        entry["title"] = args.title.strip()
    if args.subtitle is not None:
        entry["subtitle"] = args.subtitle.strip()
    if args.source_tool != "agy":
        from multi_source import attach
        attach(entry, args.source_tool, entry["source_session_id"], cfg_path)
    sessions.append(entry)
    cfg["sessions"] = sessions
    write_config(cfg_path, cfg)
    print(f"Configured session {slug!r} -> {entry['source_tool']}:{entry['source_session_id']} in {cfg_path}")
    return 0


def cmd_attach(args: argparse.Namespace) -> int:
    """Merge one more agy, Codex or Claude Code session into an existing page."""
    from multi_source import attach

    slug = validate_session_slug(args.slug)
    cfg_path = Path(args.config).expanduser()
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    item = next((s for s in cfg.get("sessions") or [] if s.get("slug") == slug), None)
    if item is None:
        raise SystemExit(f"Page {slug!r} is not configured. Use `add` first.")
    raw_role = getattr(args, "role", None)
    attach(item, args.source_tool, args.source_id.strip(), cfg_path, role=raw_role)
    write_config(cfg_path, cfg)
    effective_role = raw_role or "researcher"
    role_suffix = f" (role={effective_role})" if effective_role != "researcher" else ""
    print(f"Attached {args.source_tool}:{args.source_id.strip()}{role_suffix} to {slug!r}")
    return 0


def write_config(cfg_path: Path, cfg: dict[str, Any]) -> None:
    tmp = cfg_path.with_name(f".{cfg_path.name}.tmp.{os.getpid()}")
    fd = os.open(str(tmp), os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    try:
        os.write(fd, (json.dumps(cfg, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(tmp, 0o600)
    os.replace(tmp, cfg_path)


def cmd_status(args: argparse.Namespace) -> int:
    cfg_path = Path(args.config).expanduser()
    state_dir = Path(args.state_dir).expanduser()
    if not cfg_path.is_file():
        print(f"No config found at {cfg_path}")
        return 0
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    out: list[dict[str, Any]] = []
    for item in cfg.get("sessions") or []:
        if not isinstance(item, dict):
            continue
        slug = validate_session_slug(item.get("slug"))
        st_tool = str(item.get("source_tool") or "agy")
        st_id = str(item.get("source_session_id") or "")
        st_path, _lk = session_state_paths(state_dir, slug, st_tool, st_id)
        st = load_session_state(st_path, slug, st_tool, st_id)
        out.append(
            {
                "slug": slug,
                "source": f"{st_tool}:{st_id}",
                "attached": [
                    f"{s['tool']}:{s['id']} ({s['role']})"
                    if s.get("role") and s.get("role") != "researcher"
                    else f"{s['tool']}:{s['id']}"
                    for s in item.get("sources") or []
                ],
                "enabled": item.get("enabled", True) is not False,
                "ackStepIndex": st.get("ack_step_index", -1),
                "openCount": len(st.get("open_step_indices") or []),
                "pendingGaps": st.get("pending_gap_indices") or [],
                "haltedReason": st.get("halted_reason"),
                "stateFile": str(st_path),
            }
        )
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_reset(args: argparse.Namespace) -> int:
    """Clear `halted_reason` (or reset full cursor cache with `--full`) for `--slug` or `--all`."""
    if not args.slug and not args.all:
        raise SystemExit("Specify --slug <slug> or --all.")
    target_slug = validate_session_slug(args.slug) if args.slug else None
    cfg_path = Path(args.config).expanduser()
    state_dir = Path(args.state_dir).expanduser()
    if not cfg_path.is_file():
        raise SystemExit(f"No config found at {cfg_path}")
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))

    reset_slugs: list[str] = []
    for item in cfg.get("sessions") or []:
        if not isinstance(item, dict):
            continue
        slug = validate_session_slug(item.get("slug"))
        if target_slug is not None and slug != target_slug:
            continue
        st_tool = str(item.get("source_tool") or "agy")
        st_id = str(item.get("source_session_id") or "")
        st_path, lk_path = session_state_paths(state_dir, slug, st_tool, st_id)
        with SessionStateLock(lk_path):
            if args.full:
                next_state = default_session_state(slug, st_tool, st_id)
            else:
                next_state = load_session_state(st_path, slug, st_tool, st_id)
                next_state["halted_reason"] = None
                next_state["reconciled"] = False
            atomic_save_session_state(st_path, next_state)
        reset_slugs.append(slug)

    if target_slug is not None and not reset_slugs:
        raise SystemExit(f"Session {target_slug!r} not found in {cfg_path}")
    print(f"Reset session state ({'full' if args.full else 'unhalt'}): {', '.join(reset_slugs)}")
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    cfg_path = Path(args.config).expanduser()
    state_dir = Path(args.state_dir).expanduser()
    if args.once:
        daemon = MultiSessionSyncDaemon(
            config_path=cfg_path,
            state_dir=state_dir,
            enable_remote_input=False,
        )
        res = daemon.tick()
        print(json.dumps(res, ensure_ascii=False))
        return 0

    daemon = MultiSessionSyncDaemon(
        config_path=cfg_path,
        state_dir=state_dir,
        enable_remote_input=True,
    )
    stop_requested = False
    stop_signal: int | None = None

    def _handle_stop_signal(signum: int, _frame: Any) -> None:
        # Strictly async-signal-safe: never perform stdio I/O inside signal handlers
        nonlocal stop_requested, stop_signal
        stop_requested = True
        stop_signal = signum

    signal.signal(signal.SIGTERM, _handle_stop_signal)
    signal.signal(signal.SIGINT, _handle_stop_signal)

    interval = max(1.0, float(args.interval))
    try:
        print(f"[agy-sync] Starting multi-session sync loop (config={cfg_path}, interval={interval}s)", flush=True)
        while not stop_requested:
            res = daemon.tick()
            for slug, info in res.items():
                if info.get("status") in ("halt", "error", "transient"):
                    print(f"[agy-sync] {slug}: {info}", file=sys.stderr, flush=True)
            deadline = time.monotonic() + interval
            while not stop_requested and time.monotonic() < deadline:
                time.sleep(min(0.5, max(0.05, deadline - time.monotonic())))
        if stop_signal is not None:
            print(f"[agy-sync] Received signal {stop_signal}, shutting down gracefully...", flush=True)
    finally:
        daemon.shutdown(timeout_sec=10.0)
    return 0


def cmd_install_launchd(args: argparse.Namespace) -> int:
    """Install runtime copy to `~/.local/share/agy-session-sync/agy_session_sync.py` (outside `~/Desktop` TCC) and load LaunchAgent."""
    install_dir = Path(args.install_dir).expanduser().resolve()
    install_dir.mkdir(parents=True, exist_ok=True)
    installed_script = install_dir / "agy_session_sync.py"
    src_script = Path(__file__).resolve()
    if src_script != installed_script:
        shutil.copy2(src_script, installed_script)
        src_remote = src_script.with_name("remote_input.py")
        if src_remote.is_file():
            shutil.copy2(src_remote, install_dir / "remote_input.py")
        dest_multi = install_dir / "multi_source.py"
        if not (getattr(args, "keep_multi_source", False) and dest_multi.is_file()):
            shutil.copy2(src_script.with_name("multi_source.py"), dest_multi)
    os.chmod(installed_script, 0o755)

    cfg_path = Path(args.config).expanduser().resolve()
    state_dir = Path(args.state_dir).expanduser().resolve()
    state_dir.mkdir(parents=True, exist_ok=True)
    log_dir = state_dir / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)

    python_bin = str(Path(args.python).expanduser().resolve())
    plist_dir = Path(args.launch_agents_dir).expanduser().resolve()
    plist_dir.mkdir(parents=True, exist_ok=True)
    plist_path = plist_dir / f"{LAUNCHD_LABEL}.plist"
    local_bin = str(Path.home() / ".local/bin")

    plist_payload = {
        "Label": LAUNCHD_LABEL,
        "ProgramArguments": [
            python_bin,
            str(installed_script),
            "run",
            "--config",
            str(cfg_path),
            "--state-dir",
            str(state_dir),
            "--interval",
            str(args.interval),
        ],
        "WorkingDirectory": str(install_dir),
        "RunAtLoad": True,
        "KeepAlive": True,
        "ProcessType": "Background",
        "StandardOutPath": str(log_dir / "daemon.out.log"),
        "StandardErrorPath": str(log_dir / "daemon.err.log"),
        "EnvironmentVariables": {
            "PATH": f"{local_bin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "PYTHONUNBUFFERED": "1",
        },
    }
    plist_path.write_bytes(plistlib.dumps(plist_payload))

    if not args.no_load and sys.platform == "darwin":
        uid = os.getuid()
        subprocess.run(
            ["launchctl", "bootout", f"gui/{uid}/{LAUNCHD_LABEL}"],
            capture_output=True,
            check=False,
        )
        for attempt in range(15):
            boot = subprocess.run(
                ["launchctl", "bootstrap", f"gui/{uid}", str(plist_path)],
                capture_output=True,
                text=True,
                check=False,
            )
            if boot.returncode == 0:
                break
            if attempt == 14:
                raise subprocess.CalledProcessError(
                    boot.returncode, boot.args, output=boot.stdout, stderr=boot.stderr
                )
            time.sleep(0.3)
        subprocess.run(
            ["launchctl", "kickstart", "-k", f"gui/{uid}/{LAUNCHD_LABEL}"],
            check=False,
        )
    print(f"Installed runtime copy -> {installed_script}")
    print(f"Wrote LaunchAgent plist -> {plist_path}")
    return 0


def cmd_bridge_wait(args: argparse.Namespace) -> int:
    from remote_input import run_bridge_waiter

    return run_bridge_waiter(
        slug=args.slug,
        config_path=Path(args.config).expanduser(),
        state_dir=Path(args.state_dir).expanduser(),
        heartbeat_interval_sec=float(args.heartbeat_interval),
        poll_interval_sec=float(args.poll_interval),
        min_dwell_sec=float(args.min_dwell),
    )


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="agy_session_sync",
        description="Read-only multi-session incremental sync daemon for wangjinghong.com/creation",
    )
    sub = p.add_subparsers(dest="subcommand", required=True)

    p_disc = sub.add_parser("discover", help="List local Antigravity sessions (read-only)")
    p_disc.add_argument("--cli-root", default=str(Path.home() / ".gemini/antigravity-cli"))
    p_disc.add_argument("--limit", type=int, default=20)
    p_disc.set_defaults(func=cmd_discover)

    p_add = sub.add_parser("add", help="Add or update a session in config.json (0600)")
    p_add.add_argument("--config", default=str(DEFAULT_CONFIG_PATH))
    p_add.add_argument("--slug", required=True)
    p_add.add_argument("--source-tool", default="agy")
    p_add.add_argument("--source-id", required=True)
    p_add.add_argument("--workspace", default="")
    p_add.add_argument("--workspace-label", default=None)
    p_add.add_argument("--title", default=None)
    p_add.add_argument("--subtitle", default=None)
    p_add.add_argument("--server-origin", default="")
    p_add.add_argument("--sync-token-env", default="")
    p_add.set_defaults(func=cmd_add)

    p_att = sub.add_parser("attach", help="Merge another agy, Codex or Claude Code session into an existing page")
    p_att.add_argument("--config", default=str(DEFAULT_CONFIG_PATH))
    p_att.add_argument("--slug", required=True)
    p_att.add_argument("--source-tool", required=True)
    p_att.add_argument("--source-id", required=True)
    p_att.add_argument(
        "--role",
        choices=("researcher", "reader"),
        default=None,
        help="Role label for the attached session (default: researcher)",
    )
    p_att.set_defaults(func=cmd_attach)

    p_st = sub.add_parser("status", help="Inspect per-session sync cursor & pending gaps")
    p_st.add_argument("--config", default=str(DEFAULT_CONFIG_PATH))
    p_st.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR))
    p_st.set_defaults(func=cmd_status)

    p_rst = sub.add_parser("reset", help="Clear halted state or reset local sync cache for a session")
    p_rst.add_argument("--config", default=str(DEFAULT_CONFIG_PATH))
    p_rst.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR))
    p_rst.add_argument("--slug", default="")
    p_rst.add_argument("--all", action="store_true")
    p_rst.add_argument("--full", action="store_true", help="Reset full local cursor & digest cache")
    p_rst.set_defaults(func=cmd_reset)

    p_run = sub.add_parser("run", help="Run multi-session sync daemon loop (or single pass with --once)")
    p_run.add_argument("--config", default=str(DEFAULT_CONFIG_PATH))
    p_run.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR))
    p_run.add_argument("--interval", type=float, default=DEFAULT_POLL_INTERVAL_SEC)
    p_run.add_argument("--once", action="store_true")
    p_run.set_defaults(func=cmd_run)

    p_ld = sub.add_parser("install-launchd", help="Deploy runtime copy outside ~/Desktop and register macOS LaunchAgent")
    p_ld.add_argument("--config", default=str(DEFAULT_CONFIG_PATH))
    p_ld.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR))
    p_ld.add_argument("--install-dir", default=str(DEFAULT_RUNTIME_INSTALL_DIR))
    p_ld.add_argument("--launch-agents-dir", default=str(Path.home() / "Library/LaunchAgents"))
    p_ld.add_argument("--python", default=sys.executable)
    p_ld.add_argument("--interval", type=float, default=DEFAULT_POLL_INTERVAL_SEC)
    p_ld.add_argument("--no-load", action="store_true")
    p_ld.add_argument(
        "--keep-multi-source",
        action="store_true",
        help="Preserve an already-installed multi_source.py in install-dir instead of overwriting it.",
    )
    p_ld.set_defaults(func=cmd_install_launchd)

    p_bw = sub.add_parser(
        "bridge-wait",
        help="Block inside an active agy conversation until one remote web input arrives",
    )
    p_bw.add_argument("--config", default=str(DEFAULT_CONFIG_PATH))
    p_bw.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR))
    p_bw.add_argument("--slug", required=True)
    p_bw.add_argument("--heartbeat-interval", type=float, default=5.0)
    p_bw.add_argument("--poll-interval", type=float, default=0.3)
    p_bw.add_argument("--min-dwell", type=float, default=1.0)
    p_bw.set_defaults(func=cmd_bridge_wait)

    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
