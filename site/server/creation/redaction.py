"""Stateless credential/path redaction aligned with `site/scripts/agy_session_sync.py`.

Used to produce `SyncedSessionInput.content_preview` and scrub terminal audit rows so
shared write-access viewers never see raw credentials or local paths, while staying
byte-aligned with `SyncedSessionStep.content_md` for reliable frontend deduplication.
"""

from __future__ import annotations

import re

HOME_USER_PATH_RE = re.compile(r"/Users/[A-Za-z0-9._-]+")
ENV_VAR_REF_RE = re.compile(
    r"--(?:password|passcode|new-passcode|token|secret)-env(?:\s+|=)(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1"
)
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


def _split_identifier_segments(name: str) -> list[str]:
    return [seg.lower() for seg in IDENT_SEG_RE.findall(name) if not seg.isdigit()]


def _has_seed_phrase_pair(segs: list[str]) -> bool:
    return any(
        segs[i] == "seed" and segs[i + 1] in {"phrase", "phrases", "words"}
        for i in range(len(segs) - 1)
    )


def _is_non_secret_token_key(name: str) -> bool:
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
    segs = _split_identifier_segments(stripped)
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


def _is_sensitive_key_name(name: str) -> bool:
    stripped = name.strip().lstrip("-_")
    if not stripped:
        return False
    leaf = stripped.split(".")[-1].split("/")[-1].lstrip("-_")
    targets = (stripped, leaf) if leaf and leaf != stripped else (stripped,)
    for target in targets:
        if _is_non_secret_token_key(target):
            return False
    for target in targets:
        segs = _split_identifier_segments(target)
        if _has_seed_phrase_pair(segs) or any(
            seg in SENSITIVE_EXACT_SEGS or FUSED_SENSITIVE_SEG_RE.fullmatch(seg)
            for seg in segs
        ):
            return True
    return False


def _split_value_and_trailing_punct(raw_val: str) -> tuple[bool, str, str, str]:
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


def scan_credential_env_vars(text: str) -> set[str]:
    """Scan `--*-env <VAR>` references in a single prompt so referenced env assignments are redacted."""
    if not text or "-env" not in text:
        return set()
    return {m.group(2) for m in ENV_VAR_REF_RE.finditer(text)}


def _scrub_stdin_commands(text: str) -> str:
    """Bidirectional continuation + heredoc credential-stdin scrubber aligned with `agy_session_sync.py`."""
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


def sanitize_input_preview(
    text: str,
    known_vars: set[str] | frozenset[str] | None = None,
    *,
    depth: int = 0,
) -> str:
    """Apply stateless Layer-2 redaction aligned with `agy_session_sync.redact_text_layer2`."""
    if not text:
        return ""

    effective_known: frozenset[str] = (
        frozenset(known_vars)
        if known_vars is not None
        else frozenset(scan_credential_env_vars(text))
    )

    text = HOME_USER_PATH_RE.sub("~", text)
    text = _scrub_stdin_commands(text)
    text = URL_USERINFO_RE.sub(r"\1[REDACTED]\3", text)
    text = AUTH_HEADER_LINE_RE.sub(r"\1\2\3[REDACTED]", text)
    text = CLI_ECHO_SECRET_RE.sub(r"\1[REDACTED]", text)
    text = TOKEN_PREFIX_RE.sub("[REDACTED]", text)
    text = FULL_PEM_KEY_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = HEAD_PEM_KEY_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = TAIL_PEM_BODY_AND_END_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)
    text = TAIL_PEM_BARE_END_RE.sub("[REDACTED: PEM PRIVATE KEY]", text)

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

        if var_name in effective_known:
            return f"{var_name}{sep}[REDACTED]{trailing_punct}"
        if not was_quoted and BOOL_NULL_LITERAL_RE.fullmatch(core_val):
            return full_str
        if _is_sensitive_key_name(var_name.lstrip("_")):
            return f"{var_name}{sep}[REDACTED]{trailing_punct}"
        if (
            was_quoted
            and depth < 2
            and any(sym in core_val for sym in ("-", "=", ":", "@"))
        ):
            inner_scrubbed = sanitize_input_preview(
                core_val, effective_known, depth=depth + 1
            )
            if inner_scrubbed != core_val:
                return f"{var_name}{sep}{quote_ch}{inner_scrubbed}{quote_ch}{trailing_punct}"
        if sep != "=" or prev_ch in (".", "/"):
            return full_str
        if not was_quoted and PURE_NUMERIC_VAL_RE.fullmatch(core_val):
            return full_str
        if (
            var_name.lower() in SAFE_RESEARCH_VARS_LOWER
            or _is_non_secret_token_key(var_name)
        ) and SAFE_RESEARCH_LITERAL_RE.fullmatch(core_val):
            return full_str
        return f"{var_name}=[REDACTED]{trailing_punct}"

    text = ASSIGN_RE.sub(_assign_repl, text)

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
        if opt_name in effective_known or _is_sensitive_key_name(opt_name):
            return f"{q1}{opt}{q1}{sep}{q2}[REDACTED]{q2}"
        if depth < 2 and val:
            inner = sanitize_input_preview(val, effective_known, depth=depth + 1)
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
        if opt_name in effective_known or _is_sensitive_key_name(opt_name):
            if eq_val is not None:
                return f"{lead}{opt}=[REDACTED]{trail_p}"
            return f"{lead}{opt}{ws_sep}[REDACTED]{trail_p}"
        if was_q and depth < 2 and core_v:
            inner = sanitize_input_preview(core_v, effective_known, depth=depth + 1)
            if inner != core_v:
                rebuilt = f"{q_ch}{inner}{q_ch}{trail_p}"
                if eq_val is not None:
                    return f"{lead}{opt}={rebuilt}"
                return f"{lead}{opt}{ws_sep}{rebuilt}"
        return match.group(0)

    text = CLI_OPTION_RE.sub(_cli_opt_repl, text)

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

    def _subcmd_set_repl(match: re.Match[str]) -> str:
        prefix, key_path, val = match.group(1), match.group(2), match.group(3)
        if "[REDACTED" in val:
            return match.group(0)
        leaf = key_path.split(".")[-1].split("/")[-1].lstrip("_")
        if key_path in effective_known or leaf in effective_known or _is_sensitive_key_name(leaf):
            return f"{prefix}[REDACTED]"
        return match.group(0)

    text = SUBCMD_SET_RE.sub(_subcmd_set_repl, text)

    def _query_colon_repl(match: re.Match[str]) -> str:
        sep_ch, key_name, val = match.group(1), match.group(2), match.group(3)
        if "[REDACTED" in val:
            return match.group(0)
        if key_name in effective_known or _is_sensitive_key_name(key_name.lstrip("_")):
            return f"{sep_ch}{key_name}=[REDACTED]"
        return match.group(0)

    text = QUERY_COLON_EQ_RE.sub(_query_colon_repl, text)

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
        if key_name in effective_known or leaf in effective_known or _is_sensitive_key_name(key_name):
            return f"{lead}{q}{key_name}{q}{colon_sep}[REDACTED]{trail_p}"
        return match.group(0)

    text = ASCII_COLON_KV_RE.sub(_ascii_colon_repl, text)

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
