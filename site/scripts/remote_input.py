#!/usr/bin/env python3
"""Controlled local remote-input dispatcher for `wangjinghong.com/creation`.

Runs in isolated per-slug background worker threads managed by `agy_session_sync.py`
without ever blocking the 5-second read-only transcript sync loop.

Safety invariants (Fail-Closed):
1. Double explicit opt-in: only runs when `remote_input.enabled is True` in local
   `config.json`, `source_tool == "agy"`, AND server `input_enabled` is enabled.
2. Strict At-Most-Once launch barrier: after `POST /api/creation/sync/inputs/claim/`,
   must receive HTTP 200 ACK from `POST /api/creation/sync/inputs/heartbeat/`
   (`status="running"`) BEFORE calling `subprocess.Popen`.
3. Conservative 4-layer busy detection (optional loopback ConversationService RPC,
   non-zombie `ps` process matching, transcript `mtime` quiet grace, and open step
   check filtering permanently-RUNNING `GENERIC`/`BG_TASK_START_RE` receipts).
4. Deadlock-free subprocess execution: `stderr` routed to `tempfile.TemporaryFile`,
   isolated process group (`start_new_session=True, close_fds=True`), stripped
   ambient Antigravity/shell/token env vars, locked `os.killpg` preventing PID reuse,
   and bounded `slots.json` coordinate mapping for multi-source pages.
"""

from __future__ import annotations

from bisect import bisect_left
from dataclasses import dataclass, field
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Callable
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

import agy_session_sync as sync

DEFAULT_INPUT_POLL_INTERVAL_SEC = 2.0
DEFAULT_DISABLED_POLL_INTERVAL_SEC = 10.0
DEFAULT_QUIET_GRACE_SEC = 3.0
DEFAULT_ORPHAN_RUNNING_GRACE_SEC = 300.0
DEFAULT_LEASE_SECONDS = 120
DEFAULT_HEARTBEAT_INTERVAL_SEC = 20.0
DEFAULT_TURN_TIMEOUT_SEC = 3600.0
DEFAULT_SLOT_POLL_TIMEOUT_SEC = 6.0
DEFAULT_SLOT_POLL_STEP_SEC = 0.5
POST_RESULT_WAIT_SEC = 5.0
TERMINAL_REPORT_BACKOFFS = (1.0, 2.0, 4.0)
TRANSIENT_BACKOFF_STEPS = (15.0, 30.0, 60.0)
MAX_STDERR_TAIL_BYTES = 4096

STRIPPED_CHILD_ENV_KEYS = frozenset(
    {
        "ANTIGRAVITY_CONVERSATION_ID",
        "ANTIGRAVITY_ROOT_CONVERSATION_ID",
        "ANTIGRAVITY_TRAJECTORY_ID",
        "BASH_ENV",
        "ENV",
        "CREATION_SYNC_TOKEN",
    }
)

WORKER_ID_SANITIZE_RE = re.compile(r"[^A-Za-z0-9._:-]+")
EXPLICIT_CONV_ID_RE = re.compile(r"--(?:conversation|resume)(?:=|\s+)(\S+)")
RUNNING_STEP_STATUSES = frozenset(
    {
        "RUNNING",
        "PENDING",
        "running",
        "pending",
        "STEP_STATUS_RUNNING",
        "STEP_STATUS_PENDING",
    }
)
IDLE_RPC_STATES = frozenset(
    {
        "RUN_STATE_IDLE",
        "IDLE",
        "RUN_STATE_UNSPECIFIED",
        "",
    }
)


def strip_leading_whitespace_and_cf(text: str) -> str:
    """Strip leading whitespace and Unicode `Cf` format/zero-width characters."""
    idx = 0
    n = len(text)
    while idx < n:
        ch = text[idx]
        if ch.isspace() or unicodedata.category(ch) == "Cf":
            idx += 1
            continue
        break
    return text[idx:]


def is_blocked_slash_command(content: str) -> bool:
    """Defense-in-depth fail-closed slash command check aligned with server `creation.inputs`."""
    return strip_leading_whitespace_and_cf(content or "").startswith("/")


def _sanitize_worker_id(raw: str) -> str:
    cleaned = WORKER_ID_SANITIZE_RE.sub("-", (raw or "").strip()).strip("-")
    if not cleaned:
        return "local-daemon"
    return cleaned[:64]


def _default_worker_id() -> str:
    host = socket.gethostname().split(".")[0][:32]
    return _sanitize_worker_id(f"{host}-pid{os.getpid()}")


def _validate_loopback_hub_url(raw_url: str) -> str:
    cleaned = (raw_url or "").strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urllib.parse.urlsplit(cleaned)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme not in ("http", "https") or host not in sync.LOOPBACK_HOSTS:
        return ""
    return cleaned


@dataclass(frozen=True)
class RemoteInputConfig:
    enabled: bool = False
    poll_interval_sec: float = DEFAULT_INPUT_POLL_INTERVAL_SEC
    quiet_grace_sec: float = DEFAULT_QUIET_GRACE_SEC
    orphan_running_grace_sec: float = DEFAULT_ORPHAN_RUNNING_GRACE_SEC
    lease_seconds: int = DEFAULT_LEASE_SECONDS
    heartbeat_interval_sec: float = DEFAULT_HEARTBEAT_INTERVAL_SEC
    turn_timeout_sec: float = DEFAULT_TURN_TIMEOUT_SEC
    slot_poll_timeout_sec: float = DEFAULT_SLOT_POLL_TIMEOUT_SEC
    agy_bin: str = ""
    model: str = ""
    effort: str = ""
    worker_id: str = ""
    hub_url: str = ""
    hub_csrf_token_env: str = ""
    env: tuple[tuple[str, str], ...] = field(default_factory=tuple)

    @classmethod
    def from_raw(cls, raw: Any) -> "RemoteInputConfig":
        if not isinstance(raw, dict):
            return cls(enabled=False)
        enabled = raw.get("enabled") is True
        try:
            poll_interval = max(0.2, float(raw.get("poll_interval_sec", DEFAULT_INPUT_POLL_INTERVAL_SEC)))
        except (TypeError, ValueError):
            poll_interval = DEFAULT_INPUT_POLL_INTERVAL_SEC
        try:
            quiet_grace = max(0.1, float(raw.get("quiet_grace_sec", DEFAULT_QUIET_GRACE_SEC)))
        except (TypeError, ValueError):
            quiet_grace = DEFAULT_QUIET_GRACE_SEC
        try:
            orphan_grace = max(
                5.0, float(raw.get("orphan_running_grace_sec", DEFAULT_ORPHAN_RUNNING_GRACE_SEC))
            )
        except (TypeError, ValueError):
            orphan_grace = DEFAULT_ORPHAN_RUNNING_GRACE_SEC
        try:
            lease_sec = max(30, min(600, int(raw.get("lease_seconds", DEFAULT_LEASE_SECONDS))))
        except (TypeError, ValueError):
            lease_sec = DEFAULT_LEASE_SECONDS
        try:
            hb_sec = float(raw.get("heartbeat_interval_sec", DEFAULT_HEARTBEAT_INTERVAL_SEC))
        except (TypeError, ValueError):
            hb_sec = DEFAULT_HEARTBEAT_INTERVAL_SEC
        hb_sec = max(1.0, min(hb_sec, max(5.0, lease_sec / 3.0)))
        try:
            turn_timeout = max(5.0, float(raw.get("turn_timeout_sec", DEFAULT_TURN_TIMEOUT_SEC)))
        except (TypeError, ValueError):
            turn_timeout = DEFAULT_TURN_TIMEOUT_SEC
        try:
            slot_poll_timeout = max(
                0.0, min(30.0, float(raw.get("slot_poll_timeout_sec", DEFAULT_SLOT_POLL_TIMEOUT_SEC)))
            )
        except (TypeError, ValueError):
            slot_poll_timeout = DEFAULT_SLOT_POLL_TIMEOUT_SEC

        raw_bin = str(raw.get("agy_bin") or str(Path.home() / ".local/bin/agy")).strip()
        agy_bin = os.path.expanduser(raw_bin)
        model = str(raw.get("model") or "").strip()[:80]
        effort = str(raw.get("effort") or "").strip()[:32]
        raw_wid = str(raw.get("worker_id") or "").strip()
        worker_id = _sanitize_worker_id(raw_wid) if raw_wid else _default_worker_id()
        hub_url = _validate_loopback_hub_url(str(raw.get("hub_url") or ""))
        hub_csrf_env = str(raw.get("hub_csrf_token_env") or "").strip()

        env_pairs: list[tuple[str, str]] = []
        raw_env = raw.get("env")
        if isinstance(raw_env, dict):
            for k, v in sorted(raw_env.items()):
                if isinstance(k, str) and k.strip() and isinstance(v, str):
                    env_pairs.append((k.strip(), v))

        return cls(
            enabled=enabled,
            poll_interval_sec=poll_interval,
            quiet_grace_sec=quiet_grace,
            orphan_running_grace_sec=orphan_grace,
            lease_seconds=lease_sec,
            heartbeat_interval_sec=hb_sec,
            turn_timeout_sec=turn_timeout,
            slot_poll_timeout_sec=slot_poll_timeout,
            agy_bin=agy_bin,
            model=model,
            effort=effort,
            worker_id=worker_id,
            hub_url=hub_url,
            hub_csrf_token_env=hub_csrf_env,
            env=tuple(env_pairs),
        )


def input_lock_path(
    state_dir: Path, slug: str, source_tool: str, source_session_id: str
) -> Path:
    valid_slug = sync.validate_session_slug(slug)
    ident_hash = hashlib.sha256(
        f"{source_tool}:{source_session_id}".encode("utf-8")
    ).hexdigest()[:12]
    return state_dir / "inputs" / f"{valid_slug}--{ident_hash}.lock"


def default_ps_snapshot_with_stat() -> list[tuple[int, int, str, str, str]]:
    """Read-only `ps` snapshot returning `(pid, ppid, stat, etime, command)`."""
    try:
        proc = subprocess.run(
            ["ps", "-axo", "pid=,ppid=,stat=,etime=,command="],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    rows: list[tuple[int, int, str, str, str]] = []
    for line in (proc.stdout or "").splitlines():
        parts = line.strip().split(None, 4)
        if len(parts) < 5:
            continue
        try:
            pid = int(parts[0])
            ppid = int(parts[1])
        except ValueError:
            continue
        rows.append((pid, ppid, parts[2], parts[3], parts[4]))
    return rows


def resolve_primary_transcript_file(
    session_cfg: dict[str, Any], cli_root: Path
) -> Path | None:
    """Resolve primary `agy` transcript file, explicitly ignoring multi-source directory `transcript_path`."""
    explicit = session_cfg.get("transcript_path")
    if explicit:
        cand = Path(os.path.expanduser(str(explicit)))
        if cand.is_file():
            return cand
        # If explicit is a directory (e.g. `~/.config/agy-session-sync/paired/<slug>`), ignore it
        # and resolve the primary agy session's own `transcript_full.jsonl`.
    conv_id = str(session_cfg.get("source_session_id") or "").strip()
    if not conv_id:
        return None
    logs_dir = cli_root / "brain" / conv_id / ".system_generated" / "logs"
    full_p = logs_dir / "transcript_full.jsonl"
    if full_p.is_file():
        return full_p
    compact_p = logs_dir / "transcript.jsonl"
    if compact_p.is_file():
        return compact_p
    return None


@dataclass(frozen=True)
class TranscriptActivitySnapshot:
    exists: bool
    file_mtime: float
    max_native_step_index: int
    has_open_running_step: bool
    bg_cmd_candidates: tuple[str, ...]


@dataclass
class _TranscriptActivityCache:
    ino: int
    offset: int
    size: int
    mtime_ns: int
    tail_guard: bytes
    max_idx: int
    open_running_indices: set[int]
    bg_cmds: list[str]


class IncrementalTranscriptActivityReader:
    """O(1) stat-cached + incremental byte-offset reader for primary `transcript_full.jsonl`."""

    def __init__(self) -> None:
        self._caches: dict[str, _TranscriptActivityCache] = {}
        self.bytes_read_total: int = 0

    @staticmethod
    def _is_active_non_bg_running(obj: dict[str, Any]) -> bool:
        status_str = str(obj.get("status") or obj.get("state") or "").strip()
        if status_str not in RUNNING_STEP_STATUSES:
            return False
        content_str = str(obj.get("content") or obj.get("output") or "")
        if sync.BG_TASK_START_RE.search(content_str):
            return False
        return True

    def read(self, transcript_path: Path | None) -> TranscriptActivitySnapshot:
        if transcript_path is None or not transcript_path.is_file():
            return TranscriptActivitySnapshot(
                exists=False,
                file_mtime=0.0,
                max_native_step_index=-1,
                has_open_running_step=False,
                bg_cmd_candidates=(),
            )
        try:
            st = transcript_path.stat()
        except OSError:
            return TranscriptActivitySnapshot(
                exists=False,
                file_mtime=0.0,
                max_native_step_index=-1,
                has_open_running_step=False,
                bg_cmd_candidates=(),
            )

        key = str(transcript_path)
        cached = self._caches.get(key)
        if (
            cached is not None
            and cached.ino == st.st_ino
            and cached.size == st.st_size
            and cached.mtime_ns == st.st_mtime_ns
        ):
            return TranscriptActivitySnapshot(
                exists=True,
                file_mtime=st.st_mtime,
                max_native_step_index=cached.max_idx,
                has_open_running_step=bool(cached.open_running_indices),
                bg_cmd_candidates=tuple(cached.bg_cmds[-20:]),
            )

        try:
            with transcript_path.open("rb") as fh:
                reuse = False
                if (
                    cached is not None
                    and cached.ino == st.st_ino
                    and st.st_size >= cached.offset
                ):
                    guard_len = len(cached.tail_guard)
                    if guard_len == 0 and cached.offset == 0:
                        reuse = True
                    elif guard_len > 0 and cached.offset >= guard_len:
                        fh.seek(cached.offset - guard_len)
                        if fh.read(guard_len) == cached.tail_guard:
                            reuse = True

                if reuse and cached is not None:
                    open_running = set(cached.open_running_indices)
                    max_idx = cached.max_idx
                    bg_cmds = list(cached.bg_cmds)
                    tail_guard = cached.tail_guard
                    fh.seek(cached.offset)
                else:
                    open_running = set()
                    max_idx = -1
                    bg_cmds = []
                    tail_guard = b""
                    fh.seek(0)

                offset = fh.tell()
                while True:
                    raw_line = fh.readline()
                    if not raw_line:
                        break
                    if not raw_line.endswith(b"\n"):
                        # Partial in-flight write; stop before incomplete line
                        break
                    self.bytes_read_total += len(raw_line)
                    offset = fh.tell()
                    tail_guard = (tail_guard + raw_line[-96:])[-96:]
                    try:
                        obj = json.loads(raw_line.decode("utf-8", errors="replace"))
                    except ValueError:
                        continue
                    if not isinstance(obj, dict):
                        continue
                    raw_idx = obj.get("step_index")
                    if isinstance(raw_idx, bool) or not isinstance(raw_idx, int) or raw_idx < 0:
                        continue
                    if raw_idx > max_idx:
                        max_idx = raw_idx
                    if self._is_active_non_bg_running(obj):
                        open_running.add(raw_idx)
                    else:
                        open_running.discard(raw_idx)

                    for tc in obj.get("tool_calls") or []:
                        if not isinstance(tc, dict):
                            continue
                        args = tc.get("args")
                        if isinstance(args, dict):
                            cmd_line = args.get("CommandLine") or args.get("command")
                            if isinstance(cmd_line, str) and cmd_line.strip():
                                bg_cmds.append(cmd_line)
                                if len(bg_cmds) > 40:
                                    bg_cmds = bg_cmds[-20:]
        except OSError:
            return TranscriptActivitySnapshot(
                exists=False,
                file_mtime=0.0,
                max_native_step_index=-1,
                has_open_running_step=False,
                bg_cmd_candidates=(),
            )

        self._caches[key] = _TranscriptActivityCache(
            ino=st.st_ino,
            offset=offset,
            size=st.st_size,
            mtime_ns=st.st_mtime_ns,
            tail_guard=tail_guard,
            max_idx=max_idx,
            open_running_indices=open_running,
            bg_cmds=bg_cmds[-20:],
        )
        return TranscriptActivitySnapshot(
            exists=True,
            file_mtime=st.st_mtime,
            max_native_step_index=max_idx,
            has_open_running_step=bool(open_running),
            bg_cmd_candidates=tuple(bg_cmds[-20:]),
        )


def scan_transcript_activity_readonly(
    transcript_path: Path | None,
) -> TranscriptActivitySnapshot:
    """Stateless wrapper merging `transcript_full.jsonl` by `step_index`."""
    return IncrementalTranscriptActivityReader().read(transcript_path)


def query_conversation_rpc_busy(
    *,
    hub_url: str,
    conv_id: str,
    csrf_token: str = "",
    timeout_sec: float = 1.5,
) -> bool | None:
    """Optional Layer-1 check against documented local `ConversationService/GetConversation`."""
    safe_url = _validate_loopback_hub_url(hub_url)
    if not safe_url or not conv_id:
        return None
    url = f"{safe_url}/product.v1.ConversationService/GetConversation"
    body = json.dumps({"conversationId": conv_id}).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    if csrf_token:
        headers["X-CSRF-Token"] = csrf_token
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout_sec) as resp:
            if resp.status != 200:
                return None
            parsed = json.loads(resp.read().decode("utf-8", errors="replace"))
            if not isinstance(parsed, dict):
                return None
            run_state = parsed.get("runState")
            if run_state is None and isinstance(parsed.get("conversation"), dict):
                run_state = parsed["conversation"].get("runState")
            if not isinstance(run_state, str):
                return None
            return run_state.strip() not in IDLE_RPC_STATES
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None


def _extract_candidate_snippets(bg_cmd_candidates: tuple[str, ...]) -> set[str]:
    snippets: set[str] = set()
    for raw_cand in bg_cmd_candidates:
        for raw_ln in raw_cand.splitlines():
            ln = raw_ln.strip()
            if (
                not ln
                or ln.startswith("#")
                or ln.startswith("set -")
                or ln.startswith("sleep ")
                or ln.startswith("cd ")
            ):
                continue
            ln_norm = re.sub(r"^python3?\s+", "", ln)
            if len(ln_norm) >= 20:
                snippets.add(ln_norm[:64])
    return snippets


def is_session_busy(
    *,
    session_cfg: dict[str, Any],
    remote_cfg: RemoteInputConfig,
    cli_root: Path,
    now_sec: float | None = None,
    ps_provider: Callable[[], list[tuple[int, int, str, str, str]]] = default_ps_snapshot_with_stat,
    rpc_busy_checker: Callable[[str, str, str], bool | None] | None = None,
    activity_reader: IncrementalTranscriptActivityReader | None = None,
) -> tuple[bool, str, TranscriptActivitySnapshot]:
    """Conservative 4-layer busy detection returning `(is_busy, reason, activity_snapshot)`."""
    now = time.time() if now_sec is None else now_sec
    conv_id = str(session_cfg.get("source_session_id") or "").strip()
    transcript_path = resolve_primary_transcript_file(session_cfg, cli_root)
    activity = (
        activity_reader.read(transcript_path)
        if activity_reader is not None
        else scan_transcript_activity_readonly(transcript_path)
    )

    # Layer 1: Optional loopback ConversationService RPC
    if remote_cfg.hub_url and conv_id:
        csrf_val = (
            os.environ.get(remote_cfg.hub_csrf_token_env, "").strip()
            if remote_cfg.hub_csrf_token_env
            else ""
        )
        if rpc_busy_checker is not None:
            rpc_busy = rpc_busy_checker(remote_cfg.hub_url, conv_id, csrf_val)
        else:
            rpc_busy = query_conversation_rpc_busy(
                hub_url=remote_cfg.hub_url,
                conv_id=conv_id,
                csrf_token=csrf_val,
            )
        if rpc_busy is True:
            return True, "rpc_running", activity

    # Layer 2: Non-zombie `ps` process table matching
    ps_rows = ps_provider()
    self_pid = os.getpid()
    conv_boundary_re = (
        re.compile(rf"(?:^|\s)--(?:conversation|resume)(?:=|\s+){re.escape(conv_id)}(?:\s|$)")
        if conv_id
        else None
    )
    allowed_bins = {"agy"}
    if remote_cfg.agy_bin:
        custom_name = Path(remote_cfg.agy_bin).name
        if custom_name:
            allowed_bins.add(custom_name)
    ignored_inspect_bins = frozenset({"ps", "grep", "egrep", "fgrep", "rg", "pgrep"})
    children_by_ppid: dict[int, list[str]] = {}
    live_agy_rows: list[tuple[int, str]] = []
    for pid, ppid, stat, _etime, cmd in ps_rows:
        if pid == self_pid or "Z" in (stat or "").upper():
            continue
        children_by_ppid.setdefault(ppid, []).append(cmd)
        tokens = cmd.split()
        if not tokens:
            continue
        exe_base = tokens[0].rsplit("/", 1)[-1]
        if (
            conv_boundary_re is not None
            and exe_base not in ignored_inspect_bins
            and conv_boundary_re.search(cmd)
        ):
            return True, "ps_bound_process", activity
        if exe_base not in allowed_bins:
            continue
        live_agy_rows.append((pid, cmd))

    has_unbound_interactive_agy = False
    snippets = _extract_candidate_snippets(activity.bg_cmd_candidates)
    for pid, cmd in live_agy_rows:
        tokens = cmd.split()
        if "--hub" in tokens:
            continue
        explicit_ids = EXPLICIT_CONV_ID_RE.findall(cmd)
        if explicit_ids and conv_id not in explicit_ids:
            continue
        if not explicit_ids and not any(t == "--prompt" or t.startswith("--prompt=") or t == "-p" for t in tokens):
            has_unbound_interactive_agy = True
        if snippets:
            for ccmd in children_by_ppid.get(pid, ()):
                normalized_ccmd = ccmd.replace("\\012", "\n")
                for snip in snippets:
                    if snip in normalized_ccmd:
                        return True, "ps_child_fingerprint", activity

    # Layer 3: Recent transcript write within quiet_grace_sec
    if activity.exists and (now - activity.file_mtime) < remote_cfg.quiet_grace_sec:
        return True, "transcript_recent_write", activity

    # Layer 4: Open running step with unbound interactive agy or within orphan grace window
    if activity.has_open_running_step:
        if has_unbound_interactive_agy:
            return True, "open_step_with_interactive_agy", activity
        if activity.exists and (now - activity.file_mtime) < remote_cfg.orphan_running_grace_sec:
            return True, "open_step_within_orphan_grace", activity

    return False, "idle", activity


def map_native_to_remote_step_index(
    session_cfg: dict[str, Any], native_step_index: int | None
) -> int | None:
    """Map primary `agy` native step_index into remote session coordinate space (using `slots.json` on multi-source pages)."""
    if native_step_index is None or native_step_index < 0:
        return None
    if not session_cfg.get("sources"):
        return native_step_index
    raw_tp = str(session_cfg.get("transcript_path") or "").strip()
    if not raw_tp:
        return None
    ledger_path = Path(os.path.expanduser(raw_tp)) / "slots.json"
    if not ledger_path.is_file():
        return None
    try:
        book = json.loads(ledger_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(book, dict):
        return None
    expected_owner = f"{session_cfg.get('source_tool')}:{session_cfg.get('source_session_id')}"
    if book.get("slug") != session_cfg.get("slug") or book.get("source") != expected_owner:
        return None
    try:
        high = int(book.get("high", -1))
    except (TypeError, ValueError):
        return None
    if high < native_step_index:
        return None
    slots = book.get("slots")
    if not isinstance(slots, list):
        return None
    afters: list[int] = []
    for entry in slots:
        if not isinstance(entry, list) or len(entry) != 2:
            return None
        try:
            afters.append(int(entry[1]))
        except (TypeError, ValueError):
            return None
    if afters != sorted(afters):
        return None
    return native_step_index + bisect_left(afters, native_step_index)


def build_child_env(remote_cfg: RemoteInputConfig) -> dict[str, str]:
    """Build sanitized child environment for `agy --conversation`, stripping ambient parent/token vars."""
    env = dict(os.environ)
    for k, v in remote_cfg.env:
        env[k] = v

    for key in STRIPPED_CHILD_ENV_KEYS:
        env.pop(key, None)
    if remote_cfg.hub_csrf_token_env:
        env.pop(remote_cfg.hub_csrf_token_env, None)

    local_bin = str(Path.home() / ".local/bin")
    cur_path = env.get("PATH", "")
    parts = [p for p in cur_path.split(os.pathsep) if p]
    if local_bin not in parts:
        env["PATH"] = os.pathsep.join([local_bin, *parts])
    return env


def resolve_executable_bin(raw_bin: str) -> str | None:
    expanded = os.path.expanduser((raw_bin or "").strip())
    if not expanded:
        return None
    if os.path.sep in expanded:
        if os.path.isfile(expanded) and os.access(expanded, os.X_OK):
            return expanded
        return None
    return shutil.which(expanded)


def resolve_workspace_dir(
    session_cfg: dict[str, Any], cli_root: Path
) -> str | None:
    raw_ws = str(session_cfg.get("workspace_path") or "").strip()
    if raw_ws:
        expanded = os.path.expanduser(raw_ws)
        return expanded if os.path.isdir(expanded) else None
    adapter = sync.AgyTranscriptAdapter(cli_root=cli_root)
    discovered = adapter._resolve_workspace_path(session_cfg)
    if discovered:
        expanded = os.path.expanduser(discovered)
        if os.path.isdir(expanded):
            return expanded
    return None


def _sanitize_error_summary(raw_text: str, fallback: str) -> str:
    cleaned = sync.redact_text_layer2(raw_text or "")
    cleaned = sync.strip_illegal_control_chars(cleaned, allow_newlines=False)
    cleaned = " ".join(cleaned.split()).strip()
    if not cleaned:
        return fallback
    return cleaned[:200]


def _read_tempfile_tail(fh: Any, max_bytes: int = MAX_STDERR_TAIL_BYTES) -> str:
    try:
        fh.flush()
        fh.seek(0, os.SEEK_END)
        size = fh.tell()
        fh.seek(max(0, size - max_bytes), os.SEEK_SET)
        raw = fh.read()
        if isinstance(raw, bytes):
            return raw.decode("utf-8", errors="replace")
        return str(raw)
    except OSError:
        return ""


class RemoteInputTurnExecutor:
    """Executes a single poll-claim-barrier-dispatch-report cycle for one `agy` session."""

    def __init__(
        self,
        *,
        state_dir: Path,
        cli_root: Path | None = None,
        ps_provider: Callable[[], list[tuple[int, int, str, str, str]]] = default_ps_snapshot_with_stat,
        rpc_busy_checker: Callable[[str, str, str], bool | None] | None = None,
        popen_factory: Callable[..., Any] = subprocess.Popen,
        now_fn: Callable[[], float] = time.time,
        monotonic_fn: Callable[[], float] = time.monotonic,
        sleep_fn: Callable[[float], None] | None = None,
    ) -> None:
        self.state_dir = state_dir
        self.cli_root = cli_root or (Path.home() / ".gemini/antigravity-cli")
        self.ps_provider = ps_provider
        self.rpc_busy_checker = rpc_busy_checker
        self.popen_factory = popen_factory
        self.now_fn = now_fn
        self.monotonic_fn = monotonic_fn
        self.sleep_fn = sleep_fn
        self.activity_reader = IncrementalTranscriptActivityReader()
        self._activity_lock = threading.Lock()

    def _wait(self, seconds: float, shutdown_event: threading.Event) -> None:
        if seconds <= 0:
            return
        if self.sleep_fn is not None:
            self.sleep_fn(seconds)
            return
        shutdown_event.wait(timeout=seconds)

    def _send_heartbeat(
        self,
        *,
        transport: Any,
        session_cfg: dict[str, Any],
        input_id: str,
        claim_token: str,
        status: str,
        lease_seconds: int,
        dispatched_step_index: int | None = None,
        error_code: str = "",
        error_message: str = "",
    ) -> sync.HttpSyncResponse:
        payload: dict[str, Any] = {
            "slug": session_cfg["slug"],
            "sourceTool": session_cfg["source_tool"],
            "sourceSessionId": session_cfg["source_session_id"],
            "inputId": input_id,
            "claimToken": claim_token,
            "status": status,
            "leaseSeconds": lease_seconds,
        }
        if dispatched_step_index is not None:
            payload["dispatchedStepIndex"] = dispatched_step_index
        if error_code:
            payload["errorCode"] = error_code[:48]
        if error_message:
            payload["errorMessage"] = _sanitize_error_summary(error_message, "")[:240]
        try:
            return transport.post_input_heartbeat(sync.encode_sync_payload(payload))
        except Exception as exc:
            return sync.HttpSyncResponse(status=0, body={}, network_error=str(exc))

    def _report_terminal_with_retries(
        self,
        *,
        transport: Any,
        session_cfg: dict[str, Any],
        input_id: str,
        claim_token: str,
        status: str,
        lease_seconds: int,
        shutdown_event: threading.Event,
        dispatched_step_index: int | None = None,
        error_code: str = "",
        error_message: str = "",
    ) -> sync.HttpSyncResponse:
        last_resp = sync.HttpSyncResponse(status=0, body={}, network_error="not_sent")
        delays = (0.0, *TERMINAL_REPORT_BACKOFFS)
        for attempt, delay in enumerate(delays):
            if delay > 0:
                self._wait(delay, shutdown_event)
            last_resp = self._send_heartbeat(
                transport=transport,
                session_cfg=session_cfg,
                input_id=input_id,
                claim_token=claim_token,
                status=status,
                lease_seconds=lease_seconds,
                dispatched_step_index=dispatched_step_index,
                error_code=error_code,
                error_message=error_message,
            )
            if last_resp.status == 200:
                return last_resp
            if last_resp.status in (400, 401, 403, 404, 409, 410):
                return last_resp
            if attempt == len(delays) - 1:
                break
        return last_resp

    def poll_and_execute_once(
        self,
        *,
        session_cfg: dict[str, Any],
        remote_cfg: RemoteInputConfig,
        transport: Any,
        shutdown_event: threading.Event,
    ) -> dict[str, Any]:
        """Run one locked poll cycle; if a valid input is claimed, execute end-to-end."""
        slug = sync.validate_session_slug(session_cfg.get("slug"))
        source_tool = str(session_cfg.get("source_tool") or "").strip()
        source_session_id = str(session_cfg.get("source_session_id") or "").strip()
        if not remote_cfg.enabled or source_tool != "agy" or not source_session_id:
            return {"status": "disabled", "slug": slug}

        normalized_cfg = {
            **session_cfg,
            "slug": slug,
            "source_tool": source_tool,
            "source_session_id": source_session_id,
        }

        lock_p = input_lock_path(self.state_dir, slug, source_tool, source_session_id)
        with sync.SessionStateLock(lock_p):
            if shutdown_event.is_set():
                return {"status": "shutdown", "slug": slug}

            with self._activity_lock:
                busy, busy_reason, pre_activity = is_session_busy(
                    session_cfg=normalized_cfg,
                    remote_cfg=remote_cfg,
                    cli_root=self.cli_root,
                    now_sec=self.now_fn(),
                    ps_provider=self.ps_provider,
                    rpc_busy_checker=self.rpc_busy_checker,
                    activity_reader=self.activity_reader,
                )
            claim_payload = {
                "slug": slug,
                "sourceTool": source_tool,
                "sourceSessionId": source_session_id,
                "workerId": remote_cfg.worker_id,
                "busy": busy,
                "leaseSeconds": remote_cfg.lease_seconds,
            }
            claim_resp = transport.post_input_claim(sync.encode_sync_payload(claim_payload))
            if claim_resp.status in (401, 410) or (
                claim_resp.status == 409 and claim_resp.body.get("error") == "source_mismatch"
            ):
                reason = str(claim_resp.body.get("error") or f"http_{claim_resp.status}")
                return {"status": "halt", "slug": slug, "reason": reason}
            if (
                claim_resp.network_error is not None
                or claim_resp.status == 0
                or claim_resp.status in sync.TRANSIENT_HTTP_STATUSES
            ):
                return {
                    "status": "transient",
                    "slug": slug,
                    "httpStatus": claim_resp.status,
                    "retryAfter": claim_resp.retry_after_sec,
                    "error": str(claim_resp.body.get("error") or claim_resp.network_error or ""),
                }
            if claim_resp.status != 200:
                return {
                    "status": "transient",
                    "slug": slug,
                    "httpStatus": claim_resp.status,
                    "error": str(claim_resp.body.get("error") or ""),
                }

            if not claim_resp.body.get("enabled"):
                return {"status": "server_disabled", "slug": slug}

            claimed = claim_resp.body.get("input")
            if not isinstance(claimed, dict):
                return {
                    "status": "busy" if busy else "idle",
                    "slug": slug,
                    "busyReason": busy_reason,
                    "queuedCount": int(claim_resp.body.get("queuedCount") or 0),
                }

            input_id = str(claimed.get("inputId") or "").strip()
            claim_token = str(claimed.get("claimToken") or "").strip()
            prompt_text = str(claimed.get("content") or "")
            if not input_id or not claim_token:
                return {"status": "idle", "slug": slug}

            # Local pre-launch validation (poison-pill guard: immediately report `failed` instead of hanging 120s)
            if is_blocked_slash_command(prompt_text):
                self._report_terminal_with_retries(
                    transport=transport,
                    session_cfg=normalized_cfg,
                    input_id=input_id,
                    claim_token=claim_token,
                    status="failed",
                    lease_seconds=remote_cfg.lease_seconds,
                    shutdown_event=shutdown_event,
                    error_code="slash_command_blocked",
                    error_message="本机安全守卫拒绝执行以 / 开头的斜杠控制命令。",
                )
                return {"status": "failed", "slug": slug, "inputId": input_id, "reason": "slash_command_blocked"}

            resolved_bin = resolve_executable_bin(remote_cfg.agy_bin)
            if not resolved_bin:
                self._report_terminal_with_retries(
                    transport=transport,
                    session_cfg=normalized_cfg,
                    input_id=input_id,
                    claim_token=claim_token,
                    status="failed",
                    lease_seconds=remote_cfg.lease_seconds,
                    shutdown_event=shutdown_event,
                    error_code="agy_bin_missing",
                    error_message="本机未找到可执行 agy CLI，请联系站主检查运行环境。",
                )
                return {"status": "failed", "slug": slug, "inputId": input_id, "reason": "agy_bin_missing"}

            workspace_dir = resolve_workspace_dir(normalized_cfg, self.cli_root)
            if not workspace_dir:
                self._report_terminal_with_retries(
                    transport=transport,
                    session_cfg=normalized_cfg,
                    input_id=input_id,
                    claim_token=claim_token,
                    status="failed",
                    lease_seconds=remote_cfg.lease_seconds,
                    shutdown_event=shutdown_event,
                    error_code="workspace_missing",
                    error_message="本机会话工作区目录不存在，无法执行远程指令。",
                )
                return {"status": "failed", "slug": slug, "inputId": input_id, "reason": "workspace_missing"}

            # Abort BEFORE crossing the irreversible `claimed -> running` barrier if daemon is shutting down;
            # leaving the item in `claimed` lets the server safely requeue it to `queued` for the next daemon!
            if shutdown_event.is_set():
                return {"status": "shutdown", "slug": slug, "inputId": input_id}

            # STRICT At-Most-Once launch barrier: MUST receive HTTP 200 ACK for `claimed -> running` BEFORE Popen!
            barrier_resp = self._send_heartbeat(
                transport=transport,
                session_cfg=normalized_cfg,
                input_id=input_id,
                claim_token=claim_token,
                status="running",
                lease_seconds=remote_cfg.lease_seconds,
            )
            if barrier_resp.status != 200:
                if barrier_resp.status in (401, 410) or (
                    barrier_resp.status == 409
                    and barrier_resp.body.get("error") == "source_mismatch"
                ):
                    return {
                        "status": "halt",
                        "slug": slug,
                        "reason": str(barrier_resp.body.get("error") or f"http_{barrier_resp.status}"),
                    }
                if (
                    barrier_resp.network_error is not None
                    or barrier_resp.status == 0
                    or barrier_resp.status in sync.TRANSIENT_HTTP_STATUSES
                ):
                    return {
                        "status": "transient",
                        "slug": slug,
                        "inputId": input_id,
                        "httpStatus": barrier_resp.status,
                        "retryAfter": barrier_resp.retry_after_sec,
                        "error": str(barrier_resp.body.get("error") or barrier_resp.network_error or ""),
                    }
                return {
                    "status": "barrier_aborted",
                    "slug": slug,
                    "inputId": input_id,
                    "httpStatus": barrier_resp.status,
                    "error": str(barrier_resp.body.get("error") or barrier_resp.network_error or ""),
                }

            return self._execute_after_barrier(
                session_cfg=normalized_cfg,
                remote_cfg=remote_cfg,
                transport=transport,
                resolved_bin=resolved_bin,
                workspace_dir=workspace_dir,
                input_id=input_id,
                claim_token=claim_token,
                prompt_text=prompt_text,
                pre_launch_max_native_idx=pre_activity.max_native_step_index,
                shutdown_event=shutdown_event,
            )

    def _execute_after_barrier(
        self,
        *,
        session_cfg: dict[str, Any],
        remote_cfg: RemoteInputConfig,
        transport: Any,
        resolved_bin: str,
        workspace_dir: str,
        input_id: str,
        claim_token: str,
        prompt_text: str,
        pre_launch_max_native_idx: int,
        shutdown_event: threading.Event,
    ) -> dict[str, Any]:
        slug = session_cfg["slug"]
        conv_id = str(session_cfg["source_session_id"])
        argv = [
            resolved_bin,
            "--conversation",
            conv_id,
            "--dangerously-skip-permissions",
            "--output-format",
            "stream-json",
        ]
        if remote_cfg.model:
            argv.extend(["--model", remote_cfg.model])
        if remote_cfg.effort:
            argv.extend(["--effort", remote_cfg.effort])
        argv.append(f"--prompt={prompt_text}")

        child_env = build_child_env(remote_cfg)
        start_mono = self.monotonic_fn()

        # Re-check shutdown right after barrier HTTP roundtrip before spawning child process
        if shutdown_event.is_set():
            self._report_terminal_with_retries(
                transport=transport,
                session_cfg=session_cfg,
                input_id=input_id,
                claim_token=claim_token,
                status="failed",
                lease_seconds=remote_cfg.lease_seconds,
                shutdown_event=shutdown_event,
                error_code="daemon_shutdown",
                error_message="本机同步守护进程正在重启，该指令已中断。",
            )
            return {"status": "failed", "slug": slug, "inputId": input_id, "reason": "daemon_shutdown"}

        with tempfile.TemporaryFile(mode="w+b") as err_file:
            try:
                proc = self.popen_factory(
                    argv,
                    cwd=workspace_dir,
                    env=child_env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=err_file,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    shell=False,
                    start_new_session=True,
                    close_fds=True,
                )
            except OSError as exc:
                self._report_terminal_with_retries(
                    transport=transport,
                    session_cfg=session_cfg,
                    input_id=input_id,
                    claim_token=claim_token,
                    status="failed",
                    lease_seconds=remote_cfg.lease_seconds,
                    shutdown_event=shutdown_event,
                    error_code="spawn_failed",
                    error_message=f"启动本机 agy 进程失败：{exc}",
                )
                return {"status": "failed", "slug": slug, "inputId": input_id, "reason": "spawn_failed"}

            proc_lock = threading.Lock()
            stop_hb_event = threading.Event()
            turn_done_event = threading.Event()
            shared: dict[str, Any] = {
                "native_idx": None,
                "remote_idx": None,
                "kill_reason": None,
                "turn_finished": False,
            }

            def _kill_proc_group(reason: str, *, from_main_thread: bool = False) -> None:
                # POSIX guarantees PGID == proc.pid cannot be recycled while `proc` is unreaped
                # (`turn_finished` only flips True after main thread finishes stdout & reaps `proc`).
                # Never short-circuit on `proc.poll() is not None`: if the group leader exited early
                # while a grandchild still holds `stdout` open, we MUST signal the whole process group!
                with proc_lock:
                    if shared["turn_finished"]:
                        return
                    if shared["kill_reason"] is None:
                        shared["kill_reason"] = reason
                    pgid = proc.pid
                    try:
                        os.killpg(pgid, signal.SIGTERM)
                    except ProcessLookupError:
                        return
                    except OSError:
                        try:
                            proc.terminate()
                        except OSError:
                            return
                if from_main_thread:
                    # Main thread directly waits on `proc.wait` instead of self-waiting on `turn_done_event`
                    try:
                        proc.wait(timeout=5.0)
                        return
                    except subprocess.TimeoutExpired:
                        pass
                else:
                    # Background thread waits for main thread to finish stdout drain & reap `proc`
                    if turn_done_event.wait(timeout=5.0):
                        return
                with proc_lock:
                    if shared["turn_finished"]:
                        return
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        return
                    except OSError:
                        try:
                            proc.kill()
                        except OSError:
                            pass

            def _watchdog_and_heartbeat_loop() -> None:
                next_hb_mono = self.monotonic_fn() + remote_cfg.heartbeat_interval_sec
                while not stop_hb_event.is_set():
                    try:
                        if shutdown_event.is_set():
                            _kill_proc_group("daemon_shutdown")
                            return
                        now_m = self.monotonic_fn()
                        if (now_m - start_mono) >= remote_cfg.turn_timeout_sec:
                            _kill_proc_group("turn_timeout")
                            return
                        if now_m >= next_hb_mono:
                            with proc_lock:
                                nat = shared["native_idx"]
                                rem = shared["remote_idx"]
                            if nat is not None and rem is None:
                                mapped = map_native_to_remote_step_index(session_cfg, nat)
                                if mapped is not None:
                                    with proc_lock:
                                        shared["remote_idx"] = mapped
                                    rem = mapped
                            hb_resp = self._send_heartbeat(
                                transport=transport,
                                session_cfg=session_cfg,
                                input_id=input_id,
                                claim_token=claim_token,
                                status="running",
                                lease_seconds=remote_cfg.lease_seconds,
                                dispatched_step_index=rem,
                            )
                            if hb_resp.status == 200:
                                next_hb_mono = self.monotonic_fn() + remote_cfg.heartbeat_interval_sec
                            elif hb_resp.status in (401, 404, 409, 410):
                                _kill_proc_group("lease_lost")
                                return
                            else:
                                # Transient error: retry faster within lease window
                                retry_delay = min(5.0, hb_resp.retry_after_sec or 5.0)
                                next_hb_mono = self.monotonic_fn() + retry_delay
                    except Exception as exc:  # pragma: no cover - defensive watchdog isolation
                        print(
                            f"[agy-remote-input] {slug} watchdog error (retrying): {exc}",
                            file=sys.stderr,
                            flush=True,
                        )
                        next_hb_mono = self.monotonic_fn() + 5.0
                    stop_hb_event.wait(timeout=min(0.5, remote_cfg.heartbeat_interval_sec))

            hb_thread = threading.Thread(
                target=_watchdog_and_heartbeat_loop,
                name=f"remote-input-hb-{slug}",
                daemon=True,
            )
            hb_thread.start()

            result_status: str | None = None
            result_error: str = ""
            try:
                stdout_pipe = proc.stdout
                if stdout_pipe is not None:
                    for raw_line in stdout_pipe:
                        line = raw_line.strip()
                        if not line:
                            continue
                        try:
                            ev = json.loads(line)
                        except ValueError:
                            continue
                        if not isinstance(ev, dict):
                            continue
                        ev_type = ev.get("event")
                        if ev_type == "step_update":
                            su = ev.get("step_update")
                            if (
                                isinstance(su, dict)
                                and su.get("step_type") == "user_input"
                                and isinstance(su.get("step_index"), int)
                                and not isinstance(su.get("step_index"), bool)
                                and su["step_index"] > pre_launch_max_native_idx
                            ):
                                with proc_lock:
                                    if shared["native_idx"] is None:
                                        shared["native_idx"] = su["step_index"]
                                        mapped = map_native_to_remote_step_index(
                                            session_cfg, su["step_index"]
                                        )
                                        if mapped is not None:
                                            shared["remote_idx"] = mapped
                        elif ev_type == "result":
                            res_obj = ev.get("result")
                            if isinstance(res_obj, dict):
                                raw_st = res_obj.get("status")
                                if isinstance(raw_st, str) and raw_st.strip():
                                    result_status = raw_st.strip()
                                else:
                                    result_status = None
                                raw_err = res_obj.get("error")
                                if raw_err is not None and str(raw_err).strip():
                                    result_error = str(raw_err).strip()
                            else:
                                result_status = None
                            # Pause watchdog once final result is received so post-result drain isn't overwritten
                            stop_hb_event.set()
                            break
            finally:
                if proc.stdout is not None:
                    try:
                        proc.stdout.close()
                    except OSError:
                        pass

            # Confirm main agy process exits cleanly; if a grandchild or leader hangs post-result, terminate group
            try:
                rc = proc.wait(timeout=POST_RESULT_WAIT_SEC)
            except subprocess.TimeoutExpired:
                _kill_proc_group("post_result_hang", from_main_thread=True)
                rc = proc.poll()
                if rc is None:
                    try:
                        rc = proc.wait(timeout=5.0)
                    except subprocess.TimeoutExpired:
                        rc = -9

            with proc_lock:
                shared["turn_finished"] = True
            turn_done_event.set()
            stop_hb_event.set()
            hb_thread.join(timeout=5.0)

            with proc_lock:
                kill_reason = shared["kill_reason"]
                native_idx = shared["native_idx"]
                remote_idx = shared["remote_idx"]

            if kill_reason == "lease_lost":
                return {"status": "lease_lost", "slug": slug, "inputId": input_id}

            if kill_reason == "turn_timeout":
                self._report_terminal_with_retries(
                    transport=transport,
                    session_cfg=session_cfg,
                    input_id=input_id,
                    claim_token=claim_token,
                    status="failed",
                    lease_seconds=remote_cfg.lease_seconds,
                    shutdown_event=shutdown_event,
                    dispatched_step_index=remote_idx,
                    error_code="turn_timeout",
                    error_message="本机执行超过单轮时长上限，已自动终止。",
                )
                return {"status": "failed", "slug": slug, "inputId": input_id, "reason": "turn_timeout"}

            if kill_reason == "daemon_shutdown":
                self._report_terminal_with_retries(
                    transport=transport,
                    session_cfg=session_cfg,
                    input_id=input_id,
                    claim_token=claim_token,
                    status="failed",
                    lease_seconds=remote_cfg.lease_seconds,
                    shutdown_event=shutdown_event,
                    dispatched_step_index=remote_idx,
                    error_code="daemon_shutdown",
                    error_message="本机同步守护进程正在重启，该指令已中断。",
                )
                return {"status": "failed", "slug": slug, "inputId": input_id, "reason": "daemon_shutdown"}

            succeeded = (
                (not result_error)
                and (rc == 0)
                and (result_status in (None, "SUCCESS", "STATUS_SUCCESS"))
            )
            if succeeded:
                # For multi-source pages, short-poll `slots.json` briefly so MultiSourceAdapter
                # running on the 5s sync loop can record the new native step's slot coordinates.
                if native_idx is not None and remote_idx is None:
                    remote_idx = map_native_to_remote_step_index(session_cfg, native_idx)
                    if remote_idx is None and session_cfg.get("sources") and remote_cfg.slot_poll_timeout_sec > 0:
                        deadline = self.monotonic_fn() + remote_cfg.slot_poll_timeout_sec
                        while self.monotonic_fn() < deadline and not shutdown_event.is_set():
                            self._wait(DEFAULT_SLOT_POLL_STEP_SEC, shutdown_event)
                            remote_idx = map_native_to_remote_step_index(session_cfg, native_idx)
                            if remote_idx is not None:
                                break

                self._report_terminal_with_retries(
                    transport=transport,
                    session_cfg=session_cfg,
                    input_id=input_id,
                    claim_token=claim_token,
                    status="completed",
                    lease_seconds=remote_cfg.lease_seconds,
                    shutdown_event=shutdown_event,
                    dispatched_step_index=remote_idx,
                )
                return {
                    "status": "completed",
                    "slug": slug,
                    "inputId": input_id,
                    "dispatchedStepIndex": remote_idx,
                }

            stderr_tail = _read_tempfile_tail(err_file)
            err_detail = result_error or stderr_tail or f"agy exited with code {rc}"
            err_code = (
                "result_error"
                if (
                    result_error
                    or (result_status is not None and result_status not in ("SUCCESS", "STATUS_SUCCESS"))
                )
                else "agy_exit_error"
            )
            self._report_terminal_with_retries(
                transport=transport,
                session_cfg=session_cfg,
                input_id=input_id,
                claim_token=claim_token,
                status="failed",
                lease_seconds=remote_cfg.lease_seconds,
                shutdown_event=shutdown_event,
                dispatched_step_index=remote_idx,
                error_code=err_code,
                error_message=_sanitize_error_summary(
                    err_detail, "本机执行指令失败，请稍后重试。"
                ),
            )
            return {"status": "failed", "slug": slug, "inputId": input_id, "reason": err_code}


@dataclass(frozen=True)
class _WorkerSnapshot:
    fingerprint: str
    session_cfg: dict[str, Any]
    remote_cfg: RemoteInputConfig
    transport: Any


class _SlugWorkerHandle:
    """Single-handle per-slug thread controller supporting lock-free config hot-swap."""

    def __init__(
        self,
        slug: str,
        executor: RemoteInputTurnExecutor,
        shutdown_event: threading.Event,
    ) -> None:
        self.slug = slug
        self.executor = executor
        self.shutdown_event = shutdown_event
        self.lock = threading.Lock()
        self.wake_event = threading.Event()
        self.pending: _WorkerSnapshot | None = None
        self.thread: threading.Thread | None = None
        self.halted_fingerprint: str | None = None
        self.halted_reason: str | None = None

    def update(self, snapshot: _WorkerSnapshot | None) -> None:
        with self.lock:
            if snapshot is not None and snapshot.fingerprint != self.halted_fingerprint:
                self.halted_fingerprint = None
                self.halted_reason = None
            self.pending = snapshot
            should_start = snapshot is not None and (
                self.thread is None or not self.thread.is_alive()
            )
            if should_start:
                t = threading.Thread(
                    target=self._run_loop,
                    name=f"remote-input-{self.slug}",
                    daemon=True,
                )
                self.thread = t
                t.start()
        self.wake_event.set()

    def _run_loop(self) -> None:
        transient_attempt = 0
        while not self.shutdown_event.is_set():
            with self.lock:
                snap = self.pending
                if snap is None:
                    self.thread = None
                    return
                halted_fp = self.halted_fingerprint

            if halted_fp == snap.fingerprint:
                self.wake_event.wait(timeout=10.0)
                self.wake_event.clear()
                continue

            try:
                res = self.executor.poll_and_execute_once(
                    session_cfg=dict(snap.session_cfg),
                    remote_cfg=snap.remote_cfg,
                    transport=snap.transport,
                    shutdown_event=self.shutdown_event,
                )
            except Exception as exc:  # pragma: no cover - defensive thread isolation
                print(
                    f"[agy-remote-input] {self.slug} unexpected error: {exc}",
                    file=sys.stderr,
                    flush=True,
                )
                res = {"status": "transient"}

            st = res.get("status")
            if st == "halt":
                with self.lock:
                    self.halted_fingerprint = snap.fingerprint
                    self.halted_reason = str(res.get("reason") or "halted")
                print(
                    f"[agy-remote-input] {self.slug} halted: {self.halted_reason}",
                    file=sys.stderr,
                    flush=True,
                )
                transient_attempt = 0
                wait_sec = 10.0
            elif st == "transient":
                backoff = TRANSIENT_BACKOFF_STEPS[
                    min(transient_attempt, len(TRANSIENT_BACKOFF_STEPS) - 1)
                ]
                transient_attempt += 1
                retry_after = res.get("retryAfter")
                if isinstance(retry_after, (int, float)) and retry_after > 0:
                    backoff = max(backoff, float(retry_after))
                wait_sec = backoff
            elif st == "server_disabled":
                transient_attempt = 0
                wait_sec = max(snap.remote_cfg.poll_interval_sec, DEFAULT_DISABLED_POLL_INTERVAL_SEC)
            elif st == "completed":
                transient_attempt = 0
                # Short re-poll in case more inputs are queued
                wait_sec = min(1.0, snap.remote_cfg.poll_interval_sec)
            else:
                transient_attempt = 0
                wait_sec = snap.remote_cfg.poll_interval_sec

            if self.shutdown_event.is_set():
                break
            self.wake_event.wait(timeout=wait_sec)
            self.wake_event.clear()

        with self.lock:
            self.thread = None


class RemoteInputManager:
    """Manages per-slug remote-input worker handles without ever blocking `MultiSessionSyncDaemon`."""

    def __init__(
        self,
        *,
        state_dir: Path,
        transport_factory: Callable[[str, str], Any],
        executor: RemoteInputTurnExecutor | None = None,
    ) -> None:
        self.state_dir = state_dir
        self.transport_factory = transport_factory
        self.executor = executor or RemoteInputTurnExecutor(state_dir=state_dir)
        self.shutdown_event = threading.Event()
        self._handles: dict[str, _SlugWorkerHandle] = {}

    def reconcile(
        self,
        active_configs: dict[str, tuple[dict[str, Any], str, str]],
    ) -> None:
        """Hot-reconcile enabled `remote_input` configs; never joins worker threads."""
        if self.shutdown_event.is_set():
            return

        enabled_slugs: set[str] = set()
        for slug, (session_cfg, server_origin, sync_token) in active_configs.items():
            if str(session_cfg.get("source_tool") or "") != "agy":
                continue
            rcfg = RemoteInputConfig.from_raw(session_cfg.get("remote_input"))
            if not rcfg.enabled:
                continue
            enabled_slugs.add(slug)
            fp = json.dumps(
                {
                    "origin": server_origin,
                    "token": hashlib.sha256(sync_token.encode("utf-8")).hexdigest()[:16],
                    "item": session_cfg,
                },
                ensure_ascii=False,
                sort_keys=True,
            )
            handle = self._handles.get(slug)
            if handle is None:
                handle = _SlugWorkerHandle(slug, self.executor, self.shutdown_event)
                self._handles[slug] = handle
            with handle.lock:
                unchanged = (
                    handle.pending is not None
                    and handle.pending.fingerprint == fp
                    and handle.thread is not None
                    and handle.thread.is_alive()
                )
            if unchanged:
                continue
            snap = _WorkerSnapshot(
                fingerprint=fp,
                session_cfg=dict(session_cfg),
                remote_cfg=rcfg,
                transport=self.transport_factory(server_origin, sync_token),
            )
            handle.update(snap)

        # Signal removed or disabled handles to stop cleanly after any in-flight turn
        for slug in list(self._handles.keys()):
            if slug not in enabled_slugs:
                handle = self._handles[slug]
                handle.update(None)
                with handle.lock:
                    if handle.thread is None or not handle.thread.is_alive():
                        self._handles.pop(slug, None)

    def shutdown(self, timeout_sec: float = 10.0) -> None:
        self.shutdown_event.set()
        for handle in list(self._handles.values()):
            handle.wake_event.set()
        deadline = time.monotonic() + max(0.5, timeout_sec)
        for handle in list(self._handles.values()):
            with handle.lock:
                t = handle.thread
            if t is not None and t.is_alive():
                rem = max(0.1, deadline - time.monotonic())
                t.join(timeout=rem)
        self._handles.clear()
