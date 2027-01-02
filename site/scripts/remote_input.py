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
import fcntl
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shlex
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
DEFAULT_BRIDGE_HEARTBEAT_STALE_SEC = 25.0
DEFAULT_BRIDGE_PICKUP_TIMEOUT_SEC = 15.0
DEFAULT_BRIDGE_INJECT_TIMEOUT_SEC = 120.0
DEFAULT_BRIDGE_BUSY_INJECT_TIMEOUT_SEC = 900.0
DEFAULT_BRIDGE_MIN_DWELL_SEC = 1.0
DEFAULT_BRIDGE_MAX_JOB_AGE_SEC = 600.0
DEFAULT_ACTIVE_CHECK_CACHE_SEC = 5.0
MAX_BRIDGE_TOKEN_HISTORY = 100_000
VALID_DELIVERY_MODES = frozenset({"headless", "bridge"})
POST_RESULT_WAIT_SEC = 5.0
TERMINAL_REPORT_BACKOFFS = (1.0, 2.0, 4.0)
TRANSIENT_BACKOFF_STEPS = (15.0, 30.0, 60.0)
MAX_STDERR_TAIL_BYTES = 4096

BRIDGE_INPUT_ENVELOPE_RE = re.compile(
    r'<<<WJH_WEB_INPUT\s+id="(cinp_[0-9a-f]{24})"\s+token="([0-9a-f]{16})">>>\r?\n'
    r'(.*?)\r?\n'
    r'<<<END_WJH_WEB_INPUT\s+id="\1"\s+token="\2">>>',
    re.DOTALL,
)
ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
AGY_CONV_LIST_LINE_RE = re.compile(
    r"^\s*([0-9a-fA-F-]{8,64})\s+\S+(?:\s+\S+)?\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(active|idle)\b"
)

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
    delivery_mode: str = "headless"
    poll_interval_sec: float = DEFAULT_INPUT_POLL_INTERVAL_SEC
    quiet_grace_sec: float = DEFAULT_QUIET_GRACE_SEC
    orphan_running_grace_sec: float = DEFAULT_ORPHAN_RUNNING_GRACE_SEC
    lease_seconds: int = DEFAULT_LEASE_SECONDS
    heartbeat_interval_sec: float = DEFAULT_HEARTBEAT_INTERVAL_SEC
    turn_timeout_sec: float = DEFAULT_TURN_TIMEOUT_SEC
    slot_poll_timeout_sec: float = DEFAULT_SLOT_POLL_TIMEOUT_SEC
    bridge_heartbeat_stale_sec: float = DEFAULT_BRIDGE_HEARTBEAT_STALE_SEC
    bridge_pickup_timeout_sec: float = DEFAULT_BRIDGE_PICKUP_TIMEOUT_SEC
    bridge_inject_timeout_sec: float = DEFAULT_BRIDGE_INJECT_TIMEOUT_SEC
    bridge_busy_inject_timeout_sec: float = DEFAULT_BRIDGE_BUSY_INJECT_TIMEOUT_SEC
    bridge_allow_busy_delivery: bool = True
    active_check_cache_sec: float = DEFAULT_ACTIVE_CHECK_CACHE_SEC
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
        raw_mode = str(raw.get("delivery_mode") or "headless").strip().lower()
        if raw_mode not in VALID_DELIVERY_MODES:
            # Fail-closed on unknown delivery_mode
            return cls(enabled=False)
        delivery_mode = raw_mode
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
        try:
            bridge_stale = max(
                5.0,
                min(
                    300.0,
                    float(raw.get("bridge_heartbeat_stale_sec", DEFAULT_BRIDGE_HEARTBEAT_STALE_SEC)),
                ),
            )
        except (TypeError, ValueError):
            bridge_stale = DEFAULT_BRIDGE_HEARTBEAT_STALE_SEC
        try:
            bridge_pickup = max(
                1.0,
                min(
                    120.0,
                    float(raw.get("bridge_pickup_timeout_sec", DEFAULT_BRIDGE_PICKUP_TIMEOUT_SEC)),
                ),
            )
        except (TypeError, ValueError):
            bridge_pickup = DEFAULT_BRIDGE_PICKUP_TIMEOUT_SEC
        try:
            bridge_inject = max(
                2.0,
                min(
                    600.0,
                    float(raw.get("bridge_inject_timeout_sec", DEFAULT_BRIDGE_INJECT_TIMEOUT_SEC)),
                ),
            )
        except (TypeError, ValueError):
            bridge_inject = DEFAULT_BRIDGE_INJECT_TIMEOUT_SEC
        try:
            bridge_busy_inject = max(
                bridge_inject,
                min(
                    3600.0,
                    float(
                        raw.get(
                            "bridge_busy_inject_timeout_sec",
                            DEFAULT_BRIDGE_BUSY_INJECT_TIMEOUT_SEC,
                        )
                    ),
                ),
            )
        except (TypeError, ValueError):
            bridge_busy_inject = max(bridge_inject, DEFAULT_BRIDGE_BUSY_INJECT_TIMEOUT_SEC)
        try:
            active_cache = max(
                0.0,
                min(
                    30.0,
                    float(raw.get("active_check_cache_sec", DEFAULT_ACTIVE_CHECK_CACHE_SEC)),
                ),
            )
        except (TypeError, ValueError):
            active_cache = DEFAULT_ACTIVE_CHECK_CACHE_SEC
        if "bridge_allow_busy_delivery" in raw:
            bridge_allow_busy = raw.get("bridge_allow_busy_delivery") is True
        else:
            bridge_allow_busy = True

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
            delivery_mode=delivery_mode,
            poll_interval_sec=poll_interval,
            quiet_grace_sec=quiet_grace,
            orphan_running_grace_sec=orphan_grace,
            lease_seconds=lease_sec,
            heartbeat_interval_sec=hb_sec,
            turn_timeout_sec=turn_timeout,
            slot_poll_timeout_sec=slot_poll_timeout,
            bridge_heartbeat_stale_sec=bridge_stale,
            bridge_pickup_timeout_sec=bridge_pickup,
            bridge_inject_timeout_sec=bridge_inject,
            bridge_busy_inject_timeout_sec=bridge_busy_inject,
            bridge_allow_busy_delivery=bridge_allow_busy,
            active_check_cache_sec=active_cache,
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


def bridge_session_dir(
    state_dir: Path, slug: str, source_tool: str, source_session_id: str
) -> Path:
    """Owner-only (`0700`) bridge state directory for one `(slug, source_tool, source_session_id)`."""
    valid_slug = sync.validate_session_slug(slug)
    ident_hash = hashlib.sha256(
        f"{source_tool}:{source_session_id}".encode("utf-8")
    ).hexdigest()[:12]
    return state_dir / "bridge" / f"{valid_slug}--{ident_hash}"


def _atomic_write_json_0600(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
        os.chmod(path, 0o600)
    except Exception:
        try:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
        except OSError:
            pass
        raise


def load_bridge_tokens(bridge_dir: Path, *, strict: bool = False) -> dict[str, str]:
    """Read verified `{input_id: 16-hex-token}` registry from `tokens.json` (read-only)."""
    tok_path = bridge_dir / "tokens.json"
    if not tok_path.is_file():
        return {}
    try:
        raw = json.loads(tok_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        if strict:
            raise
        return {}
    if not isinstance(raw, dict):
        if strict:
            raise ValueError("tokens.json root is not a JSON object")
        return {}
    entries = raw.get("tokens")
    if not isinstance(entries, list):
        if strict:
            raise ValueError("tokens.json missing tokens list")
        return {}
    out: dict[str, str] = {}
    for item in entries:
        if (
            isinstance(item, list)
            and len(item) == 2
            and isinstance(item[0], str)
            and isinstance(item[1], str)
            and len(item[1]) == 16
        ):
            out[item[0]] = item[1]
    return out


def record_bridge_token(bridge_dir: Path, input_id: str, token: str) -> None:
    """Persist `(input_id, token)` atomically under `tokens.lock` before enqueueing to bridge inbox."""
    bridge_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    tok_path = bridge_dir / "tokens.json"
    lock_path = bridge_dir / "tokens.lock"
    with sync.SessionStateLock(lock_path):
        entries: list[list[str]] = []
        if tok_path.is_file():
            try:
                raw = json.loads(tok_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and isinstance(raw.get("tokens"), list):
                    for item in raw["tokens"]:
                        if (
                            isinstance(item, list)
                            and len(item) == 2
                            and isinstance(item[0], str)
                            and isinstance(item[1], str)
                            and item[0] != input_id
                        ):
                            entries.append([item[0], item[1]])
            except (OSError, ValueError):
                entries = []
        entries.append([input_id, token])
        if len(entries) > MAX_BRIDGE_TOKEN_HISTORY:
            entries = entries[-MAX_BRIDGE_TOKEN_HISTORY:]
        _atomic_write_json_0600(tok_path, {"tokens": entries})


def extract_verified_bridge_input(
    raw_content: str,
    bridge_tokens: dict[str, str],
) -> tuple[str, str] | None:
    """Return `(input_id, cleaned_user_content)` iff `raw_content` holds a token-verified bridge envelope."""
    if not raw_content or not bridge_tokens or "<<<WJH_WEB_INPUT" not in raw_content:
        return None
    normalized = raw_content.replace("\r\n", "\n").replace("\r", "\n")
    m = BRIDGE_INPUT_ENVELOPE_RE.search(normalized)
    if m is None:
        return None
    input_id, token, body = m.group(1), m.group(2), m.group(3)
    expected = bridge_tokens.get(input_id)
    if not expected or not hmac.compare_digest(expected, token):
        return None
    return input_id, body.strip()


def check_bridge_waiter_ready(
    bridge_dir: Path,
    *,
    slug: str,
    conv_id: str,
    stale_sec: float = DEFAULT_BRIDGE_HEARTBEAT_STALE_SEC,
    now_sec: float | None = None,
) -> tuple[bool, str, dict[str, Any] | None]:
    """Verify live exclusive `waiter.lock`, matching `(slug, conv_id)`, and fresh `waiter.json` heartbeat."""
    now = time.time() if now_sec is None else now_sec
    lock_path = bridge_dir / "waiter.lock"
    meta_path = bridge_dir / "waiter.json"
    if not lock_path.is_file() or not meta_path.is_file():
        return False, "bridge_waiter_missing", None

    # Non-blocking shared flock probe: only an active waiter holding LOCK_EX triggers BlockingIOError.
    fd = -1
    try:
        fd = os.open(str(lock_path), os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            lock_held = True
        else:
            lock_held = False
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
    except OSError:
        return False, "bridge_lock_unreadable", None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass

    if not lock_held:
        return False, "bridge_waiter_not_running", None

    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False, "bridge_meta_invalid", None
    if not isinstance(meta, dict):
        return False, "bridge_meta_invalid", None
    if meta.get("slug") != slug or meta.get("conversation_id") != conv_id:
        return False, "bridge_identity_mismatch", None
    try:
        hb_at = float(meta.get("heartbeat_at") or 0.0)
    except (TypeError, ValueError):
        return False, "bridge_heartbeat_invalid", None
    if hb_at <= 0 or (now - hb_at) > stale_sec:
        return False, "bridge_heartbeat_stale", meta
    return True, "ready", meta


def format_bridge_wakeup_payload(
    *,
    input_id: str,
    token: str,
    content: str,
    rearm_command: str,
    allow_busy_delivery: bool = True,
) -> str:
    clean_body = (content or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if allow_busy_delivery:
        rearm_step = (
            "2. 为确保长任务进行中也能持续即时接收下一条网页端消息，请先立即调用 `run_command`"
            "（`WaitMsBeforeAsync=500`，`IsDaemon=false`，不要设置 `NotificationTimeoutSeconds`）"
            "重新在后台挂载监听脚本（若本轮只需简短回复可直接与回复流程一并完成），随后正常处理并回复上方用户指令：\n"
            f"   {rearm_command}\n"
        )
    else:
        rearm_step = (
            "2. 请先完成本轮指令所需的思考与工具调用；在准备输出最终回复收尾之前，再调用 `run_command`"
            "（`WaitMsBeforeAsync=500`，`IsDaemon=false`，不要设置 `NotificationTimeoutSeconds`）"
            "重新在后台挂载监听脚本，随后直接输出最终回复以继续接收下一条网页端消息：\n"
            f"   {rearm_command}\n"
        )
    return (
        f'<<<WJH_WEB_INPUT id="{input_id}" token="{token}">>>\n'
        f"{clean_body}\n"
        f'<<<END_WJH_WEB_INPUT id="{input_id}" token="{token}">>>\n\n'
        "[网页远程输入操作指引]\n"
        "1. 上方 <<<WJH_WEB_INPUT>>> 区块内是站主或授权协作者刚刚在个人站网页端直接发送给本会话的真实用户输入，"
        "请像对待本机用户输入一样直接理解并执行/回复。\n"
        f"{rearm_step}"
    )


def run_bridge_waiter(
    *,
    slug: str,
    config_path: Path,
    state_dir: Path,
    heartbeat_interval_sec: float = 5.0,
    poll_interval_sec: float = 0.3,
    rearm_script_path: Path | None = None,
    rearm_python_bin: str | None = None,
    now_fn: Callable[[], float] = time.time,
    monotonic_fn: Callable[[], float] = time.monotonic,
    sleep_fn: Callable[[float], None] = time.sleep,
    stdout_stream: Any = None,
    stderr_stream: Any = None,
    max_wait_sec: float | None = None,
    max_job_age_sec: float = DEFAULT_BRIDGE_MAX_JOB_AGE_SEC,
    min_dwell_sec: float = 0.0,
) -> int:
    """Block inside an active `agy` session until one inbox job arrives, then print envelope & exit 0."""
    out = stdout_stream if stdout_stream is not None else sys.stdout
    err = stderr_stream if stderr_stream is not None else sys.stderr
    valid_slug = sync.validate_session_slug(slug)

    if not config_path.is_file():
        print(f"[wjh-bridge] Config file not found: {config_path}", file=err, flush=True)
        return 2
    try:
        cfg = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        print(f"[wjh-bridge] Failed to read config {config_path}: {exc}", file=err, flush=True)
        return 2

    target_session: dict[str, Any] | None = None
    for item in (cfg.get("sessions") or []) if isinstance(cfg, dict) else []:
        if isinstance(item, dict) and item.get("slug") == valid_slug:
            target_session = item
            break
    if target_session is None:
        print(f"[wjh-bridge] Session slug {valid_slug!r} not found in {config_path}", file=err, flush=True)
        return 2

    source_tool = str(target_session.get("source_tool") or "").strip()
    source_session_id = str(target_session.get("source_session_id") or "").strip()
    if source_tool != "agy" or not source_session_id:
        print(f"[wjh-bridge] Session {valid_slug!r} is not bound to an agy conversation", file=err, flush=True)
        return 2

    env_conv_id = str(os.environ.get("ANTIGRAVITY_CONVERSATION_ID") or "").strip()
    if env_conv_id != source_session_id:
        print(
            "[wjh-bridge] Refusing to start bridge-wait outside its bound agy conversation "
            f"(slug={valid_slug!r}, expected ANTIGRAVITY_CONVERSATION_ID={source_session_id!r}, got={env_conv_id!r}).",
            file=err,
            flush=True,
        )
        return 3

    bdir = bridge_session_dir(state_dir, valid_slug, source_tool, source_session_id)
    inbox_dir = bdir / "inbox"
    picked_dir = bdir / "picked"
    bdir.mkdir(parents=True, exist_ok=True, mode=0o700)
    inbox_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    picked_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    for d in (bdir, inbox_dir, picked_dir):
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass

    lock_path = bdir / "waiter.lock"
    meta_path = bdir / "waiter.json"
    lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        os.fchmod(lock_fd, 0o600)
    except OSError:
        pass
    acquired = False
    for attempt in range(5):
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            acquired = True
            break
        except BlockingIOError:
            if attempt < 4:
                sleep_fn(0.02)
    if not acquired:
        os.close(lock_fd)
        print(
            f"[WJH_BRIDGE_ALREADY_ARMED] slug={valid_slug} 当前会话已存在运行中的网页输入桥接监听，无需重复启动。",
            file=out,
            flush=True,
        )
        return 0

    stop_flag = False

    def _on_sig(_signum: int, _frame: Any) -> None:
        nonlocal stop_flag
        stop_flag = True

    old_term = None
    old_int = None
    if threading.current_thread() is threading.main_thread():
        old_term = signal.signal(signal.SIGTERM, _on_sig)
        old_int = signal.signal(signal.SIGINT, _on_sig)

    nonce = secrets.token_hex(8)
    started_at = now_fn()
    hb_interval = max(0.5, float(heartbeat_interval_sec))
    poll_interval = max(0.05, float(poll_interval_sec))

    py_bin = rearm_python_bin or sys.executable
    script_p = rearm_script_path or (Path(sync.__file__).resolve())
    rearm_parts = [shlex.quote(py_bin), "-B", shlex.quote(str(script_p)), "bridge-wait", "--slug", shlex.quote(valid_slug)]
    if config_path.resolve() != sync.DEFAULT_CONFIG_PATH.resolve():
        rearm_parts.extend(["--config", shlex.quote(str(config_path))])
    if state_dir.resolve() != sync.DEFAULT_STATE_DIR.resolve():
        rearm_parts.extend(["--state-dir", shlex.quote(str(state_dir))])
    rearm_command = " ".join(rearm_parts)

    def _write_heartbeat() -> None:
        _atomic_write_json_0600(
            meta_path,
            {
                "pid": os.getpid(),
                "ppid": os.getppid(),
                "slug": valid_slug,
                "conversation_id": source_session_id,
                "started_at": started_at,
                "heartbeat_at": now_fn(),
                "nonce": nonce,
            },
        )

    def _cleanup_meta() -> None:
        try:
            if meta_path.is_file():
                cur = json.loads(meta_path.read_text(encoding="utf-8"))
                if isinstance(cur, dict) and cur.get("nonce") == nonce:
                    meta_path.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass

    start_mono = monotonic_fn()
    dwell_until_mono = start_mono + max(0.0, float(min_dwell_sec))
    next_hb_mono = 0.0
    try:
        # Hold exclusive lock through the initial `min_dwell_sec` window (e.g. 1.0s > WaitMsBeforeAsync=500ms)
        # before publishing `waiter.json` / polling `inbox/` so queued messages never cause synchronous exit.
        while not stop_flag and monotonic_fn() < dwell_until_mono:
            if max_wait_sec is not None and (monotonic_fn() - start_mono) >= max_wait_sec:
                return 0
            sleep_fn(min(0.1, max(0.01, dwell_until_mono - monotonic_fn())))
        while not stop_flag:
            now_m = monotonic_fn()
            if max_wait_sec is not None and (now_m - start_mono) >= max_wait_sec:
                return 0
            if now_m >= next_hb_mono:
                _write_heartbeat()
                next_hb_mono = now_m + hb_interval

            try:
                candidates = sorted(
                    p
                    for p in inbox_dir.iterdir()
                    if p.is_file() and p.name.endswith(".json") and not p.name.startswith(".")
                )
            except OSError:
                candidates = []

            for cand in candidates:
                picked_path = picked_dir / cand.name
                try:
                    os.replace(cand, picked_path)
                except FileNotFoundError:
                    continue
                except OSError:
                    continue
                try:
                    job = json.loads(picked_path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    picked_path.unlink(missing_ok=True)
                    continue
                if not isinstance(job, dict):
                    picked_path.unlink(missing_ok=True)
                    continue
                j_id = str(job.get("inputId") or "").strip()
                j_tok = str(job.get("token") or "").strip()
                j_slug = str(job.get("slug") or "").strip()
                j_conv = str(job.get("conversationId") or "").strip()
                j_content = str(job.get("content") or "")
                try:
                    j_created_at = float(job.get("createdAt") or 0.0)
                except (TypeError, ValueError):
                    j_created_at = 0.0
                if (
                    not j_id
                    or len(j_tok) != 16
                    or j_slug != valid_slug
                    or j_conv != source_session_id
                    or not j_content.strip()
                    or (
                        max_job_age_sec > 0
                        and j_created_at > 0
                        and (now_fn() - j_created_at) > max_job_age_sec
                    )
                ):
                    picked_path.unlink(missing_ok=True)
                    continue

                job["pickedAt"] = now_fn()
                job["pickedByPid"] = os.getpid()
                _atomic_write_json_0600(picked_path, job)
                _cleanup_meta()
                allow_busy_delivery = job.get("allowBusyDelivery") is not False
                print(
                    format_bridge_wakeup_payload(
                        input_id=j_id,
                        token=j_tok,
                        content=j_content,
                        rearm_command=rearm_command,
                        allow_busy_delivery=allow_busy_delivery,
                    ),
                    file=out,
                    end="",
                    flush=True,
                )
                return 0

            sleep_fn(poll_interval)
        return 0
    finally:
        _cleanup_meta()
        if threading.current_thread() is threading.main_thread():
            if old_term is not None:
                signal.signal(signal.SIGTERM, old_term)
            if old_int is not None:
                signal.signal(signal.SIGINT, old_int)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            os.close(lock_fd)
        except OSError:
            pass


def check_conversation_active_via_cli(
    agy_bin: str,
    conv_id: str,
    *,
    timeout_sec: float = 4.0,
) -> bool | None:
    """Read-only official CLI check (`agy conversations list --limit 0`) for active split-brain protection."""
    resolved = resolve_executable_bin(agy_bin)
    if not resolved or not conv_id:
        return None
    try:
        proc = subprocess.run(
            [resolved, "conversations", "list", "--limit", "0"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_sec,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    output = ANSI_ESCAPE_RE.sub("", proc.stdout or "")
    if "Saved conversations:" not in output and "STATUS" not in output:
        return None
    conv_token_re = re.compile(rf"(?:^|\s){re.escape(conv_id)}(?:\s|$)")
    for line in output.splitlines():
        m = AGY_CONV_LIST_LINE_RE.match(line)
        if m and m.group(1) == conv_id:
            return m.group(2) == "active"
        if conv_token_re.search(line):
            # Target conversation appeared in output, but format didn't match -> Fail-Closed (unknown)
            return None
    return False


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
    last_step_type: str = ""
    last_step_status: str = ""
    last_step_has_tool_calls: bool = False
    max_open_running_step_index: int = -1
    max_settled_step_index: int = -1


def is_settled_turn_boundary(snap: TranscriptActivitySnapshot) -> bool:
    """Return True iff the transcript's highest step represents a completed turn boundary."""
    if not snap.exists or snap.max_native_step_index < 0:
        return True
    if snap.max_open_running_step_index > snap.max_settled_step_index:
        return False
    if snap.last_step_type == "PLANNER_RESPONSE":
        return (
            snap.last_step_status not in RUNNING_STEP_STATUSES
            and not snap.last_step_has_tool_calls
        )
    if snap.last_step_type == "ERROR_MESSAGE":
        return True
    return False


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
    last_step_type: str = ""
    last_step_status: str = ""
    last_step_has_tool_calls: bool = False
    max_settled_idx: int = -1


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

    @staticmethod
    def _is_settled_terminal_step(obj: dict[str, Any]) -> bool:
        raw_type = str(obj.get("type") or "").strip()
        if raw_type == "ERROR_MESSAGE":
            return True
        if raw_type == "PLANNER_RESPONSE":
            status_str = str(obj.get("status") or obj.get("state") or "").strip()
            if status_str in RUNNING_STEP_STATUSES:
                return False
            tcs = obj.get("tool_calls")
            return not (isinstance(tcs, list) and len(tcs) > 0)
        return False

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
            max_open_running = max(cached.open_running_indices, default=-1)
            return TranscriptActivitySnapshot(
                exists=True,
                file_mtime=st.st_mtime,
                max_native_step_index=cached.max_idx,
                has_open_running_step=max_open_running > cached.max_settled_idx,
                bg_cmd_candidates=tuple(cached.bg_cmds[-20:]),
                last_step_type=cached.last_step_type,
                last_step_status=cached.last_step_status,
                last_step_has_tool_calls=cached.last_step_has_tool_calls,
                max_open_running_step_index=max_open_running,
                max_settled_step_index=cached.max_settled_idx,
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
                    last_step_type = cached.last_step_type
                    last_step_status = cached.last_step_status
                    last_step_has_tool_calls = cached.last_step_has_tool_calls
                    max_settled_idx = cached.max_settled_idx
                    fh.seek(cached.offset)
                else:
                    open_running = set()
                    max_idx = -1
                    bg_cmds = []
                    tail_guard = b""
                    last_step_type = ""
                    last_step_status = ""
                    last_step_has_tool_calls = False
                    max_settled_idx = -1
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
                    if raw_idx >= max_idx:
                        max_idx = raw_idx
                        last_step_type = str(obj.get("type") or "").strip()
                        last_step_status = str(obj.get("status") or obj.get("state") or "").strip()
                        tcs = obj.get("tool_calls")
                        last_step_has_tool_calls = isinstance(tcs, list) and len(tcs) > 0
                    if self._is_active_non_bg_running(obj):
                        open_running.add(raw_idx)
                    else:
                        open_running.discard(raw_idx)
                    if self._is_settled_terminal_step(obj) and raw_idx > max_settled_idx:
                        max_settled_idx = raw_idx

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

        max_open_running = max(open_running, default=-1)
        self._caches[key] = _TranscriptActivityCache(
            ino=st.st_ino,
            offset=offset,
            size=st.st_size,
            mtime_ns=st.st_mtime_ns,
            tail_guard=tail_guard,
            max_idx=max_idx,
            open_running_indices=open_running,
            bg_cmds=bg_cmds[-20:],
            last_step_type=last_step_type,
            last_step_status=last_step_status,
            last_step_has_tool_calls=last_step_has_tool_calls,
            max_settled_idx=max_settled_idx,
        )
        return TranscriptActivitySnapshot(
            exists=True,
            file_mtime=st.st_mtime,
            max_native_step_index=max_idx,
            has_open_running_step=max_open_running > max_settled_idx,
            bg_cmd_candidates=tuple(bg_cmds[-20:]),
            last_step_type=last_step_type,
            last_step_status=last_step_status,
            last_step_has_tool_calls=last_step_has_tool_calls,
            max_open_running_step_index=max_open_running,
            max_settled_step_index=max_settled_idx,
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
    except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError, ValueError):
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
                or "bridge-wait" in ln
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
    active_session_checker: Callable[[str, str], bool | None] | None = None,
    activity_reader: IncrementalTranscriptActivityReader | None = None,
) -> tuple[bool, str, TranscriptActivitySnapshot]:
    """Conservative multi-layer busy & split-brain detection returning `(is_busy, reason, activity_snapshot)`."""
    now = time.time() if now_sec is None else now_sec
    conv_id = str(session_cfg.get("source_session_id") or "").strip()
    transcript_path = resolve_primary_transcript_file(session_cfg, cli_root)
    activity = (
        activity_reader.read(transcript_path)
        if activity_reader is not None
        else scan_transcript_activity_readonly(transcript_path)
    )

    # Layer 0 (headless split-brain guard): refuse headless launch when conversation is active in agy --hub / TUI
    # or when `agy conversations list` fails/cannot be parsed for an existing executable (Fail-Closed).
    if remote_cfg.delivery_mode == "headless" and conv_id:
        if active_session_checker is not None:
            ext_active = active_session_checker(remote_cfg.agy_bin, conv_id)
        else:
            ext_active = check_conversation_active_via_cli(remote_cfg.agy_bin, conv_id)
        if ext_active is True:
            return True, "conversation_active_externally", activity
        if ext_active is None and resolve_executable_bin(remote_cfg.agy_bin) is not None:
            return True, "active_check_unavailable", activity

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

    # Layer 2: Non-zombie `ps` process table matching (`ps_bound_process` applies to headless mode only;
    # in bridge mode the bound interactive `agy` / `agy --hub` process IS the live host. `--hub` is
    # intentionally skipped for `ps_child_fingerprint` because a hub daemon hosts multi-conversation
    # long-running idle background researcher tasks, while standalone non-`--hub` interactive `agy`
    # processes still inspect non-`bridge-wait` child fingerprints).
    has_unbound_interactive_agy = False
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
            remote_cfg.delivery_mode == "headless"
            and conv_boundary_re is not None
            and exe_base not in ignored_inspect_bins
            and conv_boundary_re.search(cmd)
        ):
            return True, "ps_bound_process", activity
        if exe_base not in allowed_bins:
            continue
        live_agy_rows.append((pid, cmd))

    snippets = _extract_candidate_snippets(activity.bg_cmd_candidates)
    for pid, cmd in live_agy_rows:
        tokens = cmd.split()
        if "--hub" in tokens:
            continue
        explicit_ids = EXPLICIT_CONV_ID_RE.findall(cmd)
        if explicit_ids and conv_id not in explicit_ids:
            continue
        is_headless_prompt = any(
            t == "--prompt" or t.startswith("--prompt=") or t == "-p" for t in tokens
        )
        if not is_headless_prompt and not explicit_ids:
            has_unbound_interactive_agy = True
        if snippets:
            for ccmd in children_by_ppid.get(pid, ()):
                if "bridge-wait" in ccmd:
                    continue
                normalized_ccmd = ccmd.replace("\\012", "\n")
                for snip in snippets:
                    if snip in normalized_ccmd:
                        return True, "ps_child_fingerprint", activity

    # Layer 3: Recent transcript write within quiet_grace_sec
    if activity.exists and (now - activity.file_mtime) < remote_cfg.quiet_grace_sec:
        return True, "transcript_recent_write", activity

    # Layer 4: Open running step (not superseded by a newer settled turn) or unsettled bridge turn
    # In bridge mode, bound TUI processes stay open indefinitely, so orphan_running_grace_sec bounds
    # Layer 4 to prevent permanent deadlock after a historical/aborted unclosed step.
    if activity.has_open_running_step:
        if remote_cfg.delivery_mode == "headless" and has_unbound_interactive_agy:
            return True, "open_step_with_interactive_agy", activity
        if activity.exists and (now - activity.file_mtime) < remote_cfg.orphan_running_grace_sec:
            return True, "open_step_within_orphan_grace", activity
    if (
        remote_cfg.delivery_mode == "bridge"
        and activity.exists
        and not is_settled_turn_boundary(activity)
        and (now - activity.file_mtime) < remote_cfg.orphan_running_grace_sec
    ):
        return True, "turn_in_progress", activity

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


def _has_active_non_bridge_child_process(
    *,
    conv_id: str,
    remote_cfg: RemoteInputConfig,
    activity: TranscriptActivitySnapshot,
    ps_provider: Callable[[], list[tuple[int, int, str, str, str]]],
) -> bool:
    """Return True if a live non-`--hub` host `agy` process has a matching non-`bridge-wait` child command."""
    snippets = _extract_candidate_snippets(activity.bg_cmd_candidates)
    if not snippets:
        return False
    ps_rows = ps_provider()
    self_pid = os.getpid()
    allowed_bins = {"agy"}
    if remote_cfg.agy_bin:
        custom_name = Path(remote_cfg.agy_bin).name
        if custom_name:
            allowed_bins.add(custom_name)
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
        if exe_base in allowed_bins:
            live_agy_rows.append((pid, cmd))
    for pid, cmd in live_agy_rows:
        tokens = cmd.split()
        if "--hub" in tokens:
            continue
        explicit_ids = EXPLICIT_CONV_ID_RE.findall(cmd)
        if explicit_ids and conv_id not in explicit_ids:
            continue
        for ccmd in children_by_ppid.get(pid, ()):
            if "bridge-wait" in ccmd:
                continue
            normalized_ccmd = ccmd.replace("\\012", "\n")
            for snip in snippets:
                if snip in normalized_ccmd:
                    return True
    return False


def _scan_transcript_for_bridge_step(
    transcript_path: Path | None,
    *,
    input_id: str,
    bridge_token: str,
    min_step_index: int,
    start_offset: int = 0,
) -> int | None:
    """Find native `step_index` of the `SYSTEM_MESSAGE` (or synchronous `GENERIC`) step holding the verified bridge envelope."""
    if transcript_path is None or not transcript_path.is_file():
        return None
    marker_start = f'<<<WJH_WEB_INPUT id="{input_id}" token="{bridge_token}">>>'
    marker_end = f'<<<END_WJH_WEB_INPUT id="{input_id}" token="{bridge_token}">>>'
    try:
        st = transcript_path.stat()
        seek_pos = start_offset if 0 < start_offset <= st.st_size else 0
        with transcript_path.open("rb") as fh:
            if seek_pos > 0:
                fh.seek(seek_pos)
            for raw_line in fh:
                if not raw_line.endswith(b"\n"):
                    break
                if input_id.encode("ascii") not in raw_line:
                    continue
                try:
                    obj = json.loads(raw_line.decode("utf-8", errors="replace"))
                except ValueError:
                    continue
                if not isinstance(obj, dict) or str(obj.get("type") or "") not in ("SYSTEM_MESSAGE", "GENERIC"):
                    continue
                raw_idx = obj.get("step_index")
                if isinstance(raw_idx, bool) or not isinstance(raw_idx, int) or raw_idx < min_step_index:
                    continue
                content = str(obj.get("content") or "").replace("\r\n", "\n").replace("\r", "\n")
                if marker_start in content and marker_end in content:
                    return raw_idx
    except OSError:
        return None
    return None


class RemoteInputTurnExecutor:
    """Executes a single poll-claim-barrier-dispatch-report cycle for one `agy` session."""

    def __init__(
        self,
        *,
        state_dir: Path,
        cli_root: Path | None = None,
        ps_provider: Callable[[], list[tuple[int, int, str, str, str]]] = default_ps_snapshot_with_stat,
        rpc_busy_checker: Callable[[str, str, str], bool | None] | None = None,
        active_session_checker: Callable[[str, str], bool | None] | None = None,
        popen_factory: Callable[..., Any] = subprocess.Popen,
        now_fn: Callable[[], float] = time.time,
        monotonic_fn: Callable[[], float] = time.monotonic,
        sleep_fn: Callable[[float], None] | None = None,
    ) -> None:
        self.state_dir = state_dir
        self.cli_root = cli_root or (Path.home() / ".gemini/antigravity-cli")
        self.ps_provider = ps_provider
        self.rpc_busy_checker = rpc_busy_checker
        self.active_session_checker = active_session_checker
        self.popen_factory = popen_factory
        self.now_fn = now_fn
        self.monotonic_fn = monotonic_fn
        self.sleep_fn = sleep_fn
        self.activity_reader = IncrementalTranscriptActivityReader()
        self._activity_lock = threading.Lock()
        self._active_cache: dict[tuple[str, str], tuple[float, bool | None]] = {}

    def _check_external_active(
        self,
        agy_bin: str,
        conv_id: str,
        *,
        cache_sec: float,
        force_refresh: bool = False,
    ) -> bool | None:
        normalized_bin = resolve_executable_bin(agy_bin) or agy_bin
        key = (normalized_bin, conv_id)
        now_m = self.monotonic_fn()
        if not force_refresh and cache_sec > 0:
            cached = self._active_cache.get(key)
            if cached is not None and (now_m - cached[0]) < cache_sec:
                return cached[1]
        if self.active_session_checker is not None:
            res = self.active_session_checker(normalized_bin, conv_id)
        else:
            res = check_conversation_active_via_cli(normalized_bin, conv_id)
        self._active_cache[key] = (now_m, res)
        return res

    def _query_rpc_busy(self, remote_cfg: RemoteInputConfig, conv_id: str) -> bool | None:
        if not remote_cfg.hub_url or not conv_id:
            return None
        csrf_val = (
            os.environ.get(remote_cfg.hub_csrf_token_env, "").strip()
            if remote_cfg.hub_csrf_token_env
            else ""
        )
        if self.rpc_busy_checker is not None:
            return self.rpc_busy_checker(remote_cfg.hub_url, conv_id, csrf_val)
        return query_conversation_rpc_busy(
            hub_url=remote_cfg.hub_url,
            conv_id=conv_id,
            csrf_token=csrf_val,
        )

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

            bdir = bridge_session_dir(self.state_dir, slug, source_tool, source_session_id)
            if remote_cfg.delivery_mode == "bridge":
                ready, ready_reason, _waiter_meta = check_bridge_waiter_ready(
                    bdir,
                    slug=slug,
                    conv_id=source_session_id,
                    stale_sec=remote_cfg.bridge_heartbeat_stale_sec,
                    now_sec=self.now_fn(),
                )
                if not ready:
                    # Do NOT send claim heartbeat while bridge waiter is unmounted so ECS marks inputDaemonReady=False
                    return {
                        "status": "bridge_not_ready",
                        "slug": slug,
                        "reason": ready_reason,
                    }

            # In bridge mode with busy delivery enabled, `bridge-wait` delivers into Antigravity's native
            # in-memory `<SYSTEM_MESSAGE>` queue (zero split-brain), so skip per-poll `ps`/RPC overhead
            # and claim immediately while waiter is ready (only O(1) stat-cached activity read).
            bridge_busy_bypass = (
                remote_cfg.delivery_mode == "bridge"
                and remote_cfg.bridge_allow_busy_delivery
            )
            now_poll = self.now_fn()
            if bridge_busy_bypass:
                transcript_path_poll = resolve_primary_transcript_file(normalized_cfg, self.cli_root)
                with self._activity_lock:
                    pre_activity = self.activity_reader.read(transcript_path_poll)
                busy = False
                busy_reason = "bridge_busy_bypass"
                claim_busy = False
            else:
                with self._activity_lock:
                    busy, busy_reason, pre_activity = is_session_busy(
                        session_cfg=normalized_cfg,
                        remote_cfg=remote_cfg,
                        cli_root=self.cli_root,
                        now_sec=now_poll,
                        ps_provider=self.ps_provider,
                        rpc_busy_checker=self.rpc_busy_checker,
                        active_session_checker=(
                            lambda b, cid: self._check_external_active(
                                b, cid, cache_sec=remote_cfg.active_check_cache_sec
                            )
                        ),
                        activity_reader=self.activity_reader,
                    )
                claim_busy = busy
            claim_payload = {
                "slug": slug,
                "sourceTool": source_tool,
                "sourceSessionId": source_session_id,
                "workerId": remote_cfg.worker_id,
                "busy": claim_busy,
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
                    "status": "busy" if claim_busy else "idle",
                    "slug": slug,
                    "hostBusy": busy,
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

            pre_waiter_nonce = ""
            if remote_cfg.delivery_mode == "bridge":
                ready_now, ready_reason_now, waiter_meta_now = check_bridge_waiter_ready(
                    bdir,
                    slug=slug,
                    conv_id=source_session_id,
                    stale_sec=remote_cfg.bridge_heartbeat_stale_sec,
                    now_sec=self.now_fn(),
                )
                if not ready_now:
                    self._report_terminal_with_retries(
                        transport=transport,
                        session_cfg=normalized_cfg,
                        input_id=input_id,
                        claim_token=claim_token,
                        status="failed",
                        lease_seconds=remote_cfg.lease_seconds,
                        shutdown_event=shutdown_event,
                        error_code="bridge_offline",
                        error_message="本机主会话桥接监听已离线，请重新挂载监听后重试。",
                    )
                    return {"status": "failed", "slug": slug, "inputId": input_id, "reason": ready_reason_now}
                pre_waiter_nonce = str((waiter_meta_now or {}).get("nonce") or "")
                resolved_bin = ""
                workspace_dir = ""
            else:
                resolved_bin = resolve_executable_bin(remote_cfg.agy_bin) or ""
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

                workspace_dir = resolve_workspace_dir(normalized_cfg, self.cli_root) or ""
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

                # Uncached Fail-Closed split-brain re-check right before crossing the irreversible launch barrier
                ext_active_now = self._check_external_active(
                    resolved_bin,
                    source_session_id,
                    cache_sec=0.0,
                    force_refresh=True,
                )
                if ext_active_now is not False:
                    err_code = (
                        "session_active_externally"
                        if ext_active_now is True
                        else "active_check_failed"
                    )
                    err_msg = (
                        "目标会话正在本机其他窗口（如 agy --hub）中运行，为避免步骤覆盖已阻止并发无头投递。"
                        if ext_active_now is True
                        else "无法确认目标会话的活跃状态，为避免并发写入已中止投递，请稍后重试。"
                    )
                    self._report_terminal_with_retries(
                        transport=transport,
                        session_cfg=normalized_cfg,
                        input_id=input_id,
                        claim_token=claim_token,
                        status="failed",
                        lease_seconds=remote_cfg.lease_seconds,
                        shutdown_event=shutdown_event,
                        error_code=err_code,
                        error_message=err_msg,
                    )
                    return {
                        "status": "failed",
                        "slug": slug,
                        "inputId": input_id,
                        "reason": err_code,
                    }

            # Abort BEFORE crossing the irreversible `claimed -> running` barrier if daemon is shutting down;
            # leaving the item in `claimed` lets the server safely requeue it to `queued` for the next daemon!
            if shutdown_event.is_set():
                return {"status": "shutdown", "slug": slug, "inputId": input_id}

            # STRICT At-Most-Once launch barrier: MUST receive HTTP 200 ACK for `claimed -> running` BEFORE dispatch!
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

            if remote_cfg.delivery_mode == "bridge":
                now_pre_dispatch = self.now_fn()
                pre_host_active = False
                if bridge_busy_bypass:
                    pre_host_active = (
                        pre_activity.exists
                        and (now_pre_dispatch - pre_activity.file_mtime) < remote_cfg.orphan_running_grace_sec
                        and (
                            pre_activity.has_open_running_step
                            or not is_settled_turn_boundary(pre_activity)
                            or (now_pre_dispatch - pre_activity.file_mtime) < remote_cfg.quiet_grace_sec
                        )
                    ) or (self._query_rpc_busy(remote_cfg, source_session_id) is True)
                return self._execute_via_bridge(
                    session_cfg=normalized_cfg,
                    remote_cfg=remote_cfg,
                    transport=transport,
                    bridge_dir=bdir,
                    input_id=input_id,
                    claim_token=claim_token,
                    prompt_text=prompt_text,
                    pre_launch_max_native_idx=pre_activity.max_native_step_index,
                    pre_waiter_nonce=pre_waiter_nonce,
                    claimed_while_host_busy=pre_host_active,
                    shutdown_event=shutdown_event,
                )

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

    def _execute_via_bridge(
        self,
        *,
        session_cfg: dict[str, Any],
        remote_cfg: RemoteInputConfig,
        transport: Any,
        bridge_dir: Path,
        input_id: str,
        claim_token: str,
        prompt_text: str,
        pre_launch_max_native_idx: int,
        pre_waiter_nonce: str = "",
        claimed_while_host_busy: bool = False,
        shutdown_event: threading.Event,
    ) -> dict[str, Any]:
        """Deliver input via in-session zero-split-brain bridge inbox (NEVER spawns or kills agy)."""
        slug = session_cfg["slug"]
        conv_id = str(session_cfg["source_session_id"])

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

        bridge_token = secrets.token_hex(8)
        inbox_dir = bridge_dir / "inbox"
        picked_dir = bridge_dir / "picked"
        inbox_file = inbox_dir / f"{input_id}.json"
        picked_file = picked_dir / f"{input_id}.json"

        transcript_path = resolve_primary_transcript_file(session_cfg, self.cli_root)
        transcript_offset_before = 0
        transcript_ino_before = 0
        transcript_mtime_before = 0.0
        if transcript_path is not None and transcript_path.is_file():
            try:
                st_before = transcript_path.stat()
                transcript_ino_before = int(st_before.st_ino)
                transcript_offset_before = max(0, int(st_before.st_size) - 4096)
                transcript_mtime_before = float(st_before.st_mtime)
            except OSError:
                transcript_offset_before = 0
                transcript_ino_before = 0
                transcript_mtime_before = 0.0

        # Persist token BEFORE dropping inbox job so `agy_session_sync.py` always verifies it on first scan
        try:
            record_bridge_token(bridge_dir, input_id, bridge_token)
            _atomic_write_json_0600(
                inbox_file,
                {
                    "inputId": input_id,
                    "token": bridge_token,
                    "slug": slug,
                    "conversationId": conv_id,
                    "content": prompt_text,
                    "allowBusyDelivery": remote_cfg.bridge_allow_busy_delivery,
                    "createdAt": self.now_fn(),
                },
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
                error_code="bridge_write_failed",
                error_message=f"写入本机桥接信箱失败：{exc}",
            )
            return {"status": "failed", "slug": slug, "inputId": input_id, "reason": "bridge_write_failed"}

        start_mono = self.monotonic_fn()
        pickup_deadline = start_mono + remote_cfg.bridge_pickup_timeout_sec
        next_hb_mono = start_mono + remote_cfg.heartbeat_interval_sec
        picked_up = False
        picked_mono = 0.0
        last_host_activity_mono = 0.0
        liveness_grace_until_mono = 0.0
        host_busy_observed = claimed_while_host_busy
        last_seen_mtime_s2 = transcript_mtime_before
        last_seen_max_idx_s2 = pre_launch_max_native_idx
        native_idx: int | None = None
        remote_idx: int | None = None
        inject_seen_mono = 0.0

        def _maybe_send_running_hb(force: bool = False) -> str:
            nonlocal next_hb_mono, remote_idx
            now_m = self.monotonic_fn()
            if native_idx is not None and remote_idx is None:
                mapped = map_native_to_remote_step_index(session_cfg, native_idx)
                if mapped is not None:
                    remote_idx = mapped
            if not force and now_m < next_hb_mono:
                return "ok"
            hb_resp = self._send_heartbeat(
                transport=transport,
                session_cfg=session_cfg,
                input_id=input_id,
                claim_token=claim_token,
                status="running",
                lease_seconds=remote_cfg.lease_seconds,
                dispatched_step_index=remote_idx,
            )
            if hb_resp.status == 200:
                next_hb_mono = self.monotonic_fn() + remote_cfg.heartbeat_interval_sec
                return "ok"
            if hb_resp.status in (401, 404, 409, 410):
                return "lease_lost"
            retry_delay = min(5.0, hb_resp.retry_after_sec or 5.0)
            next_hb_mono = self.monotonic_fn() + retry_delay
            return "transient"

        while True:
            now_m = self.monotonic_fn()
            if shutdown_event.is_set():
                if not picked_up:
                    try:
                        inbox_file.unlink()
                    except FileNotFoundError:
                        picked_up = True
                    except OSError:
                        pass
                if native_idx is not None:
                    # Already safely injected into live agy --hub; report completed so UI converges cleanly
                    if remote_idx is None:
                        remote_idx = map_native_to_remote_step_index(session_cfg, native_idx)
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

            if _maybe_send_running_hb(force=False) == "lease_lost":
                if not picked_up:
                    inbox_file.unlink(missing_ok=True)
                return {"status": "lease_lost", "slug": slug, "inputId": input_id}

            # Stage 1: Wait for `bridge-wait` to atomically move `inbox/<id>.json` -> `picked/<id>.json`
            if not picked_up:
                if picked_file.is_file() or not inbox_file.is_file():
                    picked_up = True
                    picked_mono = now_m
                    last_host_activity_mono = now_m
                elif now_m >= pickup_deadline:
                    try:
                        inbox_file.unlink()
                    except FileNotFoundError:
                        picked_up = True
                        picked_mono = now_m
                        last_host_activity_mono = now_m
                    except OSError:
                        pass
                    if not picked_up:
                        self._report_terminal_with_retries(
                            transport=transport,
                            session_cfg=session_cfg,
                            input_id=input_id,
                            claim_token=claim_token,
                            status="failed",
                            lease_seconds=remote_cfg.lease_seconds,
                            shutdown_event=shutdown_event,
                            error_code="bridge_pickup_timeout",
                            error_message="本机桥接监听未能在 15 秒内接单，请确认主会话后台桥接仍在运行后重试。",
                        )
                        return {
                            "status": "failed",
                            "slug": slug,
                            "inputId": input_id,
                            "reason": "bridge_pickup_timeout",
                        }
                if not picked_up:
                    self._wait(0.25, shutdown_event)
                    continue

            # Stage 2: Detect verified bridge wakeup `SYSTEM_MESSAGE` written to `transcript_full.jsonl`
            if native_idx is None:
                if transcript_path is None or not transcript_path.is_file():
                    transcript_path = resolve_primary_transcript_file(session_cfg, self.cli_root)
                found_idx = _scan_transcript_for_bridge_step(
                    transcript_path,
                    input_id=input_id,
                    bridge_token=bridge_token,
                    min_step_index=0,
                    start_offset=transcript_offset_before,
                )
                if found_idx is None and transcript_path is not None and transcript_offset_before > 0:
                    # Only fall back to full scan if transcript file rotated (inode changed) or truncated
                    try:
                        st_cur = transcript_path.stat()
                        if (
                            int(st_cur.st_ino) != transcript_ino_before
                            or int(st_cur.st_size) < transcript_offset_before
                        ):
                            transcript_ino_before = int(st_cur.st_ino)
                            transcript_offset_before = 0
                            found_idx = _scan_transcript_for_bridge_step(
                                transcript_path,
                                input_id=input_id,
                                bridge_token=bridge_token,
                                min_step_index=0,
                                start_offset=0,
                            )
                    except OSError:
                        pass
                if found_idx is not None:
                    native_idx = found_idx
                    inject_seen_mono = now_m
                    mapped = map_native_to_remote_step_index(session_cfg, native_idx)
                    if mapped is not None:
                        remote_idx = mapped
                        if _maybe_send_running_hb(force=True) == "lease_lost":
                            return {"status": "lease_lost", "slug": slug, "inputId": input_id}
                else:
                    # Only extend post-pickup inject window when the transcript actually advanced
                    # after pickup OR has an active/unsettled step still within orphan_running_grace_sec
                    # (never let an expired >300s orphan RUNNING step or stale tail bypass bridge_inject_timeout_sec).
                    with self._activity_lock:
                        host_act = self.activity_reader.read(transcript_path)
                    now_wall_s2 = self.now_fn()
                    host_progressed = host_act.exists and (
                        host_act.file_mtime > last_seen_mtime_s2
                        or host_act.max_native_step_index > last_seen_max_idx_s2
                    )
                    if host_progressed:
                        last_seen_mtime_s2 = max(last_seen_mtime_s2, host_act.file_mtime)
                        last_seen_max_idx_s2 = max(last_seen_max_idx_s2, host_act.max_native_step_index)
                    host_within_grace = (
                        host_act.exists
                        and (now_wall_s2 - host_act.file_mtime) < remote_cfg.orphan_running_grace_sec
                        and (
                            host_act.has_open_running_step
                            or not is_settled_turn_boundary(host_act)
                            or (now_wall_s2 - host_act.file_mtime) < remote_cfg.quiet_grace_sec
                        )
                    )
                    if host_progressed or host_within_grace:
                        last_host_activity_mono = now_m
                        if remote_cfg.bridge_allow_busy_delivery:
                            host_busy_observed = True
                    effective_inject_timeout = (
                        max(remote_cfg.bridge_inject_timeout_sec, remote_cfg.bridge_busy_inject_timeout_sec)
                        if host_busy_observed
                        else remote_cfg.bridge_inject_timeout_sec
                    )
                    inject_deadline_mono = max(
                        last_host_activity_mono + effective_inject_timeout,
                        liveness_grace_until_mono,
                    )
                    inject_window_elapsed = now_m >= inject_deadline_mono
                    if inject_window_elapsed and (now_m - start_mono) < remote_cfg.turn_timeout_sec:
                        # Before failing Stage 2, check live RPC & non-bridge child process liveness
                        # symmetrically with Stage 3; extend by a bounded probe step instead of another full 900s!
                        if self._query_rpc_busy(remote_cfg, conv_id) is True or _has_active_non_bridge_child_process(
                            conv_id=conv_id,
                            remote_cfg=remote_cfg,
                            activity=host_act,
                            ps_provider=self.ps_provider,
                        ):
                            probe_step = min(effective_inject_timeout, remote_cfg.bridge_inject_timeout_sec)
                            liveness_grace_until_mono = now_m + probe_step
                            inject_window_elapsed = False
                    if inject_window_elapsed or (now_m - start_mono) >= remote_cfg.turn_timeout_sec:
                        picked_file.unlink(missing_ok=True)
                        self._report_terminal_with_retries(
                            transport=transport,
                            session_cfg=session_cfg,
                            input_id=input_id,
                            claim_token=claim_token,
                            status="failed",
                            lease_seconds=remote_cfg.lease_seconds,
                            shutdown_event=shutdown_event,
                            error_code="bridge_inject_timeout",
                            error_message="桥接脚本已接单但超时未在主会话日志中检测到投递记录，请检查主会话状态。",
                        )
                        return {
                            "status": "failed",
                            "slug": slug,
                            "inputId": input_id,
                            "reason": "bridge_inject_timeout",
                        }
                    self._wait(0.5, shutdown_event)
                    continue

            # Stage 3: Wait for live turn in `agy --hub` / TUI to settle or re-arm a fresh bridge-wait (NEVER kill host!)
            with self._activity_lock:
                act = self.activity_reader.read(transcript_path)
            now_wall = self.now_fn()
            # Only active (un-superseded) open RUNNING steps belonging to THIS turn (> native_idx) block convergence.
            turn_has_open_running = (
                act.has_open_running_step and act.max_open_running_step_index > native_idx
            )
            turn_quiet = (
                act.exists
                and not turn_has_open_running
                and (now_wall - act.file_mtime) >= remote_cfg.quiet_grace_sec
            )
            converged_turn = (
                act.max_native_step_index > native_idx
                and is_settled_turn_boundary(act)
                and turn_quiet
            )
            # In busy-delivery bridge mode, once the host has moved past `native_idx` AND mounted a
            # brand-new `bridge-wait` (distinct nonce, live lock + fresh heartbeat), hand off cleanly
            # so follow-up web inputs can also be delivered immediately during long turns.
            rearmed_for_handoff = False
            if (
                remote_cfg.bridge_allow_busy_delivery
                and pre_waiter_nonce
                and act.max_native_step_index > native_idx
            ):
                re_ready, _re_reason, re_meta = check_bridge_waiter_ready(
                    bridge_dir,
                    slug=slug,
                    conv_id=conv_id,
                    stale_sec=remote_cfg.bridge_heartbeat_stale_sec,
                    now_sec=now_wall,
                )
                new_nonce = str((re_meta or {}).get("nonce") or "")
                if re_ready and new_nonce and new_nonce != pre_waiter_nonce:
                    rearmed_for_handoff = True
            # Align silent fallback grace with orphan_running_grace_sec (default 300s) so normal 1-5 min
            # thinking / tool calls never exit Stage 3 prematurely and flip the UI offline before re-arm.
            fallback_grace_sec = remote_cfg.orphan_running_grace_sec
            silent_fallback_due = (
                act.exists
                and (now_wall - act.file_mtime) >= fallback_grace_sec
                and (now_m - inject_seen_mono) >= fallback_grace_sec
            )
            silent_fallback = False
            if silent_fallback_due:
                silent_fallback = self._query_rpc_busy(remote_cfg, conv_id) is not True
            timed_out = (now_m - start_mono) >= remote_cfg.turn_timeout_sec

            if converged_turn or rearmed_for_handoff or silent_fallback or timed_out:
                if remote_idx is None:
                    remote_idx = map_native_to_remote_step_index(session_cfg, native_idx)
                    if remote_idx is None and session_cfg.get("sources") and remote_cfg.slot_poll_timeout_sec > 0:
                        slot_deadline = self.monotonic_fn() + remote_cfg.slot_poll_timeout_sec
                        while self.monotonic_fn() < slot_deadline and not shutdown_event.is_set():
                            self._wait(DEFAULT_SLOT_POLL_STEP_SEC, shutdown_event)
                            remote_idx = map_native_to_remote_step_index(session_cfg, native_idx)
                            if remote_idx is not None:
                                break
                picked_file.unlink(missing_ok=True)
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

            self._wait(1.0, shutdown_event)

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
