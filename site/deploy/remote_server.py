#!/usr/bin/env python3
"""Atomic release deployment, SQLite hot backup, health probe, and auto-rollback CLI for site/server."""

from __future__ import annotations

import argparse
import contextlib
import dataclasses
import fcntl
import fnmatch
import json
import os
import re
import shlex
from shlex import quote as shlex_quote
import shutil
import stat
import subprocess
import sys
import time
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

if not __package__:
    _SELF_DIR = str(Path(__file__).resolve().parent)
    if _SELF_DIR not in sys.path:
        sys.path.insert(0, _SELF_DIR)
    import analytics_manage  # type: ignore[import-not-found]
    import history as _hist  # type: ignore[import-not-found]
    import runtime as _rt  # type: ignore[import-not-found]
    import sqlite_ops  # type: ignore[no-redef]
else:
    from . import analytics_manage
    from . import history as _hist
    from . import runtime as _rt
    from . import sqlite_ops

DEFAULT_APP_ROOT = _rt.DEFAULT_APP_ROOT
DEFAULT_ETC_ENV = _rt.DEFAULT_ETC_ENV
DEFAULT_VAR_DIR = _rt.DEFAULT_VAR_DIR
DEFAULT_LOCK_FILE = _rt.DEFAULT_LOCK_FILE
DEFAULT_SERVICE_NAME = _rt.DEFAULT_SERVICE_NAME
DEFAULT_SERVICE_USER = _rt.DEFAULT_SERVICE_USER
DEFAULT_SYSTEMCTL_BIN = _rt.DEFAULT_SYSTEMCTL_BIN
DEFAULT_HEALTH_URL = _rt.DEFAULT_HEALTH_URL
DEFAULT_KEEP_RELEASES = _rt.DEFAULT_KEEP_RELEASES
DEFAULT_KEEP_BACKUPS = _rt.DEFAULT_KEEP_BACKUPS
DEFAULT_HEALTH_RETRIES = _rt.DEFAULT_HEALTH_RETRIES
DEFAULT_HEALTH_INTERVAL = _rt.DEFAULT_HEALTH_INTERVAL
DEFAULT_HEALTH_TIMEOUT = _rt.DEFAULT_HEALTH_TIMEOUT
DeployConfig = _rt.DeployConfig
DeployError = _rt.DeployError
activate_venv_for_release = _rt.activate_venv_for_release
atomic_switch_symlink = _rt.atomic_switch_symlink
build_runtime_env = _rt.build_runtime_env
ensure_release_venv = _rt.ensure_release_venv
exclusive_lock = _rt.exclusive_lock
is_healthy_payload = _rt.is_healthy_payload
load_and_validate_env_file = _rt.load_and_validate_env_file
normalize_tree_permissions = _rt.normalize_tree_permissions
prepare_var_dirs = _rt.prepare_var_dirs
run_checked = _rt.run_checked
stage_release = _rt.stage_release
validate_release_id = _rt.validate_release_id
wait_for_healthy = _rt.wait_for_healthy


def _install_sqlite_ops_helper(app_root: Path) -> Path:
    shared_dir = app_root / "shared"
    shared_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(app_root, 0o755)
    os.chmod(shared_dir, 0o755)
    src = Path(sqlite_ops.__file__).resolve()
    dst = shared_dir / "sqlite_ops.py"
    if src != dst:
        tmp = shared_dir / f".sqlite_ops.py.tmp.{os.getpid()}"
        shutil.copyfile(src, tmp)
        os.chmod(tmp, 0o644)
        os.replace(tmp, dst)
    else:
        os.chmod(dst, 0o644)
    return dst


def _install_gunicorn_conf_helper(app_root: Path) -> Path:
    shared_dir = app_root / "shared"
    shared_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(app_root, 0o755)
    os.chmod(shared_dir, 0o755)
    src = Path(__file__).resolve().parent / "gunicorn_conf.py"
    if not src.is_file():
        raise DeployError(f"Required Gunicorn config helper missing at {src}")
    dst = shared_dir / "gunicorn_conf.py"
    if src != dst:
        tmp = shared_dir / f".gunicorn_conf.py.tmp.{os.getpid()}"
        shutil.copyfile(src, tmp)
        os.chmod(tmp, 0o644)
        os.replace(tmp, dst)
    else:
        os.chmod(dst, 0o644)
    return dst


_DEPLOY_ICON_KEY_RE = re.compile(r"^img_[A-Za-z0-9_-]{8,100}$")


def _icon_map_is_populated(map_path: Path) -> bool:
    try:
        raw = json.loads(map_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError) as exc:
        raise DeployError(f"Invalid JSON in TOKENSIG_ICON_MAP_FILE at {map_path}: {exc}") from exc
    if not isinstance(raw, dict):
        raise DeployError(f"Expected JSON object in TOKENSIG_ICON_MAP_FILE at {map_path}")
    for raw_k, raw_v in raw.items():
        if not isinstance(raw_k, str):
            continue
        k = raw_k.strip()
        if not k or k.startswith("_") or not isinstance(raw_v, dict):
            continue
        for ek, ev in raw_v.items():
            if (
                isinstance(ek, str)
                and ek.strip()
                and isinstance(ev, str)
                and _DEPLOY_ICON_KEY_RE.fullmatch(ev.strip())
            ):
                return True
    return False


def _write_populated_icon_map_marker(marker: Path) -> None:
    if marker.is_symlink():
        raise DeployError(f"Refusing symlink at icon-map populated marker: {marker}")
    if marker.exists():
        if not marker.is_file():
            raise DeployError(f"Expected regular file at icon-map populated marker: {marker}")
        return
    tmp = marker.parent / f".tokensig-icon-map.populated.tmp.{os.getpid()}"
    tmp.unlink(missing_ok=True)
    try:
        tmp.write_text("1\n", encoding="utf-8")
        os.chmod(tmp, 0o644)
        try:
            os.link(tmp, marker)
        except FileExistsError:
            if marker.is_symlink() or not marker.is_file():
                raise DeployError(
                    f"Unsafe concurrent entry at icon-map populated marker: {marker}"
                ) from None
    finally:
        tmp.unlink(missing_ok=True)


def _resolve_tokensig_icon_map_target(
    app_root: Path, parsed_env: Mapping[str, str] | None = None
) -> tuple[Path, Path]:
    raw_override = (parsed_env or {}).get("TOKENSIG_ICON_MAP_FILE", "").strip()
    if raw_override:
        dst = Path(raw_override)
        if not dst.is_absolute():
            raise DeployError(
                f"TOKENSIG_ICON_MAP_FILE in server.env must be an absolute path, got {raw_override!r}"
            )
    else:
        dst = app_root / "shared" / "tokensig-icon-map.json"
    marker_name = (
        ".tokensig-icon-map.populated"
        if dst.name == "tokensig-icon-map.json"
        else f".{dst.name}.populated"
    )
    return dst, dst.parent / marker_name


@contextlib.contextmanager
def _exclusive_lock_with_timeout(lock_file: Path, *, timeout_sec: float = 30.0):
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    open_flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(lock_file), open_flags, 0o600)
    except OSError as exc:
        raise DeployError(f"Unable to open icon-map lock file {lock_file}: {exc}") from exc
    deadline = time.monotonic() + max(0.0, timeout_sec)
    locked = False
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except BlockingIOError as exc:
                if time.monotonic() >= deadline:
                    raise DeployError(
                        f"Timed out after {timeout_sec:.1f}s waiting for icon-map lock {lock_file}"
                    ) from exc
                time.sleep(0.05)
        yield
    finally:
        if locked:
            with contextlib.suppress(OSError):
                fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _ensure_tokensig_icon_map_file(
    app_root: Path,
    *,
    staged_server: Path,
    parsed_env: Mapping[str, str] | None = None,
    map_lock_file: Path | None = None,
    lock_timeout_sec: float = 30.0,
) -> Path | None:
    """Idempotently initialize `TOKENSIG_ICON_MAP_FILE` (`0644`) on first deploy under the map lock,
    while failing closed if a previously populated icon map was accidentally lost or cleared."""
    if not (staged_server / "tokensig").is_dir():
        return None
    eff_map_lock = map_lock_file or Path("/var/lock/wangjinghong-tokensig-map.lock")
    with _exclusive_lock_with_timeout(eff_map_lock, timeout_sec=lock_timeout_sec):
        shared_dir = app_root / "shared"
        shared_dir.mkdir(parents=True, exist_ok=True)
        os.chmod(app_root, 0o755)
        os.chmod(shared_dir, 0o755)
        dst, marker = _resolve_tokensig_icon_map_target(app_root, parsed_env)
        parent_dir = dst.parent
        if parent_dir.is_symlink():
            raise DeployError(f"Refusing symlink parent directory for TOKENSIG_ICON_MAP_FILE: {parent_dir}")
        parent_dir.mkdir(parents=True, exist_ok=True)
        if dst.is_symlink():
            raise DeployError(f"Refusing symlink at TOKENSIG_ICON_MAP_FILE: {dst}")
        if marker.is_symlink():
            raise DeployError(f"Refusing symlink at icon-map populated marker: {marker}")
        has_prior_history = marker.exists() or any(
            parent_dir.glob(f"{dst.name}.bak-*")
        )
        if dst.exists():
            if not dst.is_file():
                raise DeployError(f"Expected regular file at TOKENSIG_ICON_MAP_FILE: {dst}")
            if _icon_map_is_populated(dst):
                _write_populated_icon_map_marker(marker)
            elif has_prior_history:
                raise DeployError(
                    f"TOKENSIG_ICON_MAP_FILE at {dst} is empty on a host with prior populated icon mappings; "
                    "restore from backup instead of clearing cross-app isolation."
                )
            return dst
        if has_prior_history:
            raise DeployError(
                f"TOKENSIG_ICON_MAP_FILE missing at {dst} on an already-populated host; "
                "restore from backup instead of auto-initializing {} and reopening cross-app key pass-through."
            )
        tmp = parent_dir / f".{dst.name}.tmp.{os.getpid()}"
        tmp.unlink(missing_ok=True)
        try:
            tmp.write_text("{}\n", encoding="utf-8")
            os.chmod(tmp, 0o644)
            try:
                os.link(tmp, dst)
            except FileExistsError:
                if dst.is_symlink() or not dst.is_file():
                    raise DeployError(
                        f"Unsafe concurrent entry at TOKENSIG_ICON_MAP_FILE: {dst}"
                    ) from None
        finally:
            tmp.unlink(missing_ok=True)
        return dst


def _render_analytics_manage_script(cfg: DeployConfig) -> str:
    try:
        return analytics_manage.render_bound_script(
            app_root=cfg.app_root,
            var_dir=cfg.var_dir,
            lock_file=cfg.lock_file,
            env_file=cfg.etc_env,
            service_user=cfg.service_user,
        )
    except analytics_manage.AnalyticsManageError as exc:
        raise DeployError(str(exc)) from exc


def _snapshot_analytics_manage_bytes(app_root: Path) -> bytes | None:
    dst = app_root / "shared" / "analytics-manage"
    if dst.is_file() and not dst.is_symlink():
        return dst.read_bytes()
    return None


def _restore_analytics_manage_bytes(
    app_root: Path, prior_bytes: bytes | None
) -> None:
    dst = app_root / "shared" / "analytics-manage"
    if prior_bytes is None:
        dst.unlink(missing_ok=True)
        return
    shared_dir = app_root / "shared"
    shared_dir.mkdir(parents=True, exist_ok=True)
    tmp = shared_dir / f".analytics-manage.restore.{os.getpid()}"
    tmp.write_text(prior_bytes.decode("utf-8"), encoding="utf-8")
    os.chmod(tmp, 0o755)
    os.replace(tmp, dst)


def _write_bound_analytics_manage_helper(
    app_root: Path, bound_script: str
) -> Path:
    shared_dir = app_root / "shared"
    shared_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(app_root, 0o755)
    os.chmod(shared_dir, 0o755)
    dst = shared_dir / "analytics-manage"
    tmp = shared_dir / f".analytics-manage.tmp.{os.getpid()}"
    tmp.write_text(bound_script, encoding="utf-8")
    os.chmod(tmp, 0o755)
    os.replace(tmp, dst)
    return dst


_INSECURE_VISITOR_SALTS = frozenset(
    {
        "analytics-insecure-local-dev-visitor-salt",
        "analytics-insecure-example-placeholder",
        "change-me",
        "changeme",
        "secret",
        "salt",
    }
)
_MIN_PRODUCTION_VISITOR_SALT_LENGTH = 32
_MIN_PRODUCTION_VISITOR_SALT_UNIQUE_CHARS = 5


def is_strong_production_visitor_salt(raw_salt: str) -> bool:
    cleaned = raw_salt.strip()
    return not (
        not cleaned
        or cleaned in _INSECURE_VISITOR_SALTS
        or cleaned.startswith("analytics-insecure-")
        or len(cleaned) < _MIN_PRODUCTION_VISITOR_SALT_LENGTH
        or len(set(cleaned)) < _MIN_PRODUCTION_VISITOR_SALT_UNIQUE_CHARS
    )


def ensure_visitor_salt_in_env_file(env_path: Path) -> bool:
    """Idempotently append ANALYTICS_VISITOR_SALT to an existing systemd EnvironmentFile if absent.

    Follows `load_and_validate_env_file` whitespace/comment rules so indented existing keys are
    never rotated, and inserts a leading newline if the existing file lacks a trailing LF.
    Returns True if a new salt was appended, False if an existing strong salt was preserved.
    """
    import secrets

    parsed = load_and_validate_env_file(env_path)
    if "ANALYTICS_VISITOR_SALT" in parsed:
        if not is_strong_production_visitor_salt(
            parsed["ANALYTICS_VISITOR_SALT"]
        ):
            raise DeployError(
                f"Existing ANALYTICS_VISITOR_SALT in {env_path} is empty or weak; replace it explicitly."
            )
        return False

    raw_text = env_path.read_text(encoding="utf-8")
    separator = "" if (not raw_text or raw_text.endswith("\n")) else "\n"
    generated = secrets.token_urlsafe(48)
    with env_path.open("a", encoding="utf-8") as fh:
        fh.write(f"{separator}ANALYTICS_VISITOR_SALT={generated}\n")
    load_and_validate_env_file(env_path)
    return True


def _upgrade_salt_command_hint(etc_env: Path) -> str:
    quoted_path = shlex_quote(str(etc_env))
    return (
        "(umask 077 && python3 -c '"
        "import secrets, sys; from pathlib import Path; "
        "p = Path(sys.argv[1]); raw = p.read_text(encoding=\"utf-8\"); "
        "vals = [l.strip().split(\"=\", 1)[1].strip().strip(\"\\x27\\x22\") for l in raw.splitlines() "
        "if (s := l.strip()) and not s.startswith(\"#\") and \"=\" in s and s.split(\"=\", 1)[0].strip() == \"ANALYTICS_VISITOR_SALT\"]; "
        "existing = vals[-1] if vals else None; "
        "sep = \"\" if (not raw or raw.endswith(\"\\n\")) else \"\\n\"; "
        "p.open(\"a\", encoding=\"utf-8\").write(f\"{sep}ANALYTICS_VISITOR_SALT={secrets.token_urlsafe(48)}\\n\") if existing is None "
        "else (sys.exit(\"weak ANALYTICS_VISITOR_SALT\") if (len(existing) < 32 or len(set(existing)) < 5 or existing.startswith(\"analytics-insecure-\")) else None)"
        f"' {quoted_path})"
    )


def _validate_analytics_env_preflight(
    parsed_env: Mapping[str, str], *, staged_server: Path, etc_env: Path
) -> None:
    """Fail fast before staging if releasing analytics without a strong ANALYTICS_VISITOR_SALT in server.env."""
    if not (staged_server / "analytics").is_dir():
        return
    raw_salt = parsed_env.get("ANALYTICS_VISITOR_SALT", "")
    if not is_strong_production_visitor_salt(raw_salt):
        hint = _upgrade_salt_command_hint(etc_env)
        raise DeployError(
            f"Missing or weak ANALYTICS_VISITOR_SALT in {etc_env}. "
            f"Before deploying analytics, idempotently append a strong 48-byte random salt once (see site/deploy/README.md §3): {hint}"
        )


MAX_NGINX_INCLUDE_DEPTH = 16
_COLLECT_EXACT_PATHS: frozenset[str] = frozenset(
    {"/api/analytics/collect/", "/api/analytics/collect"}
)
_COMMENT_IMAGES_PATH = "/api/comments/images/"
_MIN_COMMENT_IMAGE_UPLOAD_BODY_BYTES = 6 * 1024 * 1024


class _NginxIncludeExpandError(RuntimeError):
    """Raised when Nginx configuration or `include` directives cannot be safely parsed/expanded."""


_POSIX_BRACKET_CLASS_RE = re.compile(r"\[:|\[\.|\[=|\[\^")


@dataclasses.dataclass(frozen=True)
class _NginxDirective:
    args: tuple[str, ...]
    block: tuple[_NginxDirective, ...] | None = None


def _unescape_nginx_token_char(nxt: str) -> str:
    """Apply Nginx `ngx_conf_read_token` (`ngx_conf_file.c:724-753`) backslash unescaping."""
    if nxt in {'"', "'", "\\"}:
        return nxt
    if nxt == "t":
        return "\t"
    if nxt == "r":
        return "\r"
    if nxt == "n":
        return "\n"
    return "\\" + nxt


def _tokenize_nginx_conf(nginx_text: str) -> list[tuple[str, str]]:
    """Tokenize Nginx config per `ngx_conf_read_token` (token-boundary `#` comments & quotes, `${var}` braces)."""
    tokens: list[tuple[str, str]] = []
    n = len(nginx_text)
    idx = 0
    ws = " \t\r\n"
    delims = ";{}"

    while idx < n:
        ch = nginx_text[idx]
        if ch in ws:
            idx += 1
            continue
        if ch == "#":
            nl = nginx_text.find("\n", idx + 1)
            if nl == -1:
                break
            idx = nl + 1
            continue
        if ch in delims:
            tokens.append(("delim", ch))
            idx += 1
            continue
        if ch in {'"', "'"}:
            quote = ch
            idx += 1
            buf: list[str] = []
            closed = False
            while idx < n:
                c = nginx_text[idx]
                if c == "\\":
                    if idx + 1 >= n:
                        raise _NginxIncludeExpandError(
                            "Trailing backslash in quoted Nginx token."
                        )
                    buf.append(_unescape_nginx_token_char(nginx_text[idx + 1]))
                    idx += 2
                    continue
                if c == quote:
                    idx += 1
                    closed = True
                    break
                buf.append(c)
                idx += 1
            if not closed:
                raise _NginxIncludeExpandError(
                    "Unterminated quoted string in Nginx configuration."
                )
            if (
                idx < n
                and nginx_text[idx] not in ws
                and nginx_text[idx] not in delims
                and nginx_text[idx] != ")"
            ):
                raise _NginxIncludeExpandError(
                    "Missing token separator after quoted string in Nginx configuration."
                )
            tokens.append(("word", "".join(buf)))
            continue

        buf = []
        while idx < n:
            c = nginx_text[idx]
            if c in ws or c in delims:
                break
            if c == "\\":
                if idx + 1 >= n:
                    raise _NginxIncludeExpandError(
                        "Trailing backslash in unquoted Nginx token."
                    )
                buf.append(_unescape_nginx_token_char(nginx_text[idx + 1]))
                idx += 2
                continue
            if c == "$" and idx + 1 < n and nginx_text[idx + 1] == "{":
                close_brace = nginx_text.find("}", idx + 2)
                if close_brace == -1:
                    raise _NginxIncludeExpandError(
                        "Unterminated `${...}` variable in Nginx token."
                    )
                var_body = nginx_text[idx + 2 : close_brace]
                if any(bad in var_body for bad in " \t\r\n;{"):
                    raise _NginxIncludeExpandError(
                        "Malformed `${...}` variable in Nginx token."
                    )
                buf.append(nginx_text[idx : close_brace + 1])
                idx = close_brace + 1
                continue
            buf.append(c)
            idx += 1
        tokens.append(("word", "".join(buf)))

    return tokens


def _parse_nginx_directives(nginx_text: str) -> tuple[_NginxDirective, ...]:
    """Parse tokenized Nginx text into a balanced tree of `_NginxDirective` nodes fail-closed."""
    tokens = _tokenize_nginx_conf(nginx_text)
    total = len(tokens)

    def parse_block(start_idx: int, *, top_level: bool) -> tuple[tuple[_NginxDirective, ...], int]:
        items: list[_NginxDirective] = []
        cur_args: list[str] = []
        idx = start_idx
        while idx < total:
            kind, val = tokens[idx]
            if kind == "word":
                cur_args.append(val)
                idx += 1
                continue
            if val == ";":
                if not cur_args:
                    raise _NginxIncludeExpandError(
                        "Unexpected empty `;` directive in Nginx configuration."
                    )
                items.append(_NginxDirective(tuple(cur_args), None))
                cur_args = []
                idx += 1
                continue
            if val == "{":
                if not cur_args:
                    raise _NginxIncludeExpandError(
                        "Unexpected anonymous `{` block in Nginx configuration."
                    )
                block_args = tuple(cur_args)
                cur_args = []
                children, next_idx = parse_block(idx + 1, top_level=False)
                items.append(_NginxDirective(block_args, children))
                idx = next_idx
                continue
            if val == "}":
                if cur_args:
                    raise _NginxIncludeExpandError(
                        "Unterminated directive before `}` in Nginx configuration."
                    )
                if top_level:
                    raise _NginxIncludeExpandError(
                        "Unmatched `}` at top level of Nginx configuration."
                    )
                return tuple(items), idx + 1
        if not top_level:
            raise _NginxIncludeExpandError(
                "Unclosed `{` block in Nginx configuration."
            )
        if cur_args:
            raise _NginxIncludeExpandError(
                "Unterminated directive at end of Nginx configuration."
            )
        return tuple(items), idx

    parsed, _ = parse_block(0, top_level=True)
    return parsed


def _parse_nginx_dump_sections(
    raw_dump: str,
) -> tuple[str | None, dict[str, str]]:
    """Parse `nginx -T` `# configuration file <path>:` sections fail-closed on duplicate/ambiguous headers."""
    sections: dict[str, list[str]] = {}
    first_file: str | None = None
    current_file: str | None = None
    saw_nonempty_before_header = False
    header_re = re.compile(r"^# configuration file (.+):\s*$")
    for line in raw_dump.splitlines():
        match = header_re.match(line)
        if match is not None:
            if first_file is None and saw_nonempty_before_header:
                raise _NginxIncludeExpandError(
                    "Unexpected configuration content before first `# configuration file` section header."
                )
            candidate_file = match.group(1)
            if not candidate_file or candidate_file != candidate_file.strip() or candidate_file in sections:
                raise _NginxIncludeExpandError(
                    f"Duplicate or invalid `# configuration file` section header: {candidate_file!r}."
                )
            if first_file is None:
                first_file = candidate_file
            current_file = candidate_file
            sections[current_file] = []
            continue
        if current_file is not None:
            sections[current_file].append(line)
        elif line.strip():
            saw_nonempty_before_header = True
    return first_file, {k: "\n".join(v) for k, v in sections.items()}


def _has_glob_magic(pattern: str) -> bool:
    return any(ch in pattern for ch in ("*", "?", "["))


def _normalize_posix_file_parts(raw_path: str) -> tuple[str, ...] | None:
    """Normalize absolute POSIX file path segments fail-closed on trailing `/`, `/.`, or `..`."""
    if (
        not raw_path.startswith("/")
        or raw_path.endswith("/")
        or raw_path.endswith("/.")
    ):
        return None
    raw_segments = raw_path.split("/")
    if ".." in raw_segments:
        raise _NginxIncludeExpandError(
            f"Parent-traversal `..` segment unsupported in Nginx include path: {raw_path!r}."
        )
    parts = [part for part in raw_segments if part and part != "."]
    return tuple(parts) if parts else None


def _nginx_glob_matches(candidate_path: str, full_pattern: str) -> bool:
    """Match `candidate_path` against `full_pattern` with POSIX `glob(3)` / Nginx `ngx_read_glob` semantics."""
    if _POSIX_BRACKET_CLASS_RE.search(full_pattern) is not None:
        raise _NginxIncludeExpandError(
            f"Unsupported POSIX character class in Nginx include pattern: {full_pattern!r}."
        )
    cand_parts = _normalize_posix_file_parts(candidate_path)
    pat_parts = _normalize_posix_file_parts(full_pattern)
    if cand_parts is None or pat_parts is None or len(cand_parts) != len(pat_parts):
        return False
    for seg, pat in zip(cand_parts, pat_parts):
        if seg.startswith(".") and not pat.startswith("."):
            return False
        if not fnmatch.fnmatchcase(seg, pat):
            return False
    return True


def _expand_nginx_directives(
    directives: tuple[_NginxDirective, ...],
    sections: Mapping[str, str],
    *,
    base_dir: Path,
    visited: set[str] | None = None,
    allow_includes: bool = True,
    depth: int = 0,
) -> tuple[_NginxDirective, ...]:
    """Recursively expand `include <pattern>;` AST nodes fail-closed while preserving quote/glob semantics."""
    expanded: list[_NginxDirective] = []
    base_prefix = base_dir.as_posix().rstrip("/")
    for node in directives:
        if node.block is None and node.args and node.args[0] == "include":
            if not allow_includes:
                raise _NginxIncludeExpandError(
                    "Unexpanded Nginx `include` directive present without `# configuration file` sections."
                )
            if len(node.args) != 2:
                raise _NginxIncludeExpandError(
                    f"Malformed Nginx include directive arguments: {node.args!r}."
                )
            if depth >= MAX_NGINX_INCLUDE_DEPTH:
                raise _NginxIncludeExpandError(
                    f"Nginx include nesting exceeded {MAX_NGINX_INCLUDE_DEPTH} levels."
                )
            raw_pattern = node.args[1]
            if not raw_pattern or "\\" in raw_pattern:
                raise _NginxIncludeExpandError(
                    f"Empty or backslash-escaped Nginx include pattern unsupported: {raw_pattern!r}."
                )
            full_pattern = (
                raw_pattern
                if raw_pattern.startswith("/")
                else (f"{base_prefix}/{raw_pattern}" if base_prefix else f"/{raw_pattern}")
            )
            if _has_glob_magic(full_pattern):
                matched_paths = [
                    path
                    for path in sections
                    if _nginx_glob_matches(path, full_pattern)
                ]
            else:
                norm_target = _normalize_posix_file_parts(full_pattern)
                if norm_target is None:
                    raise _NginxIncludeExpandError(
                        f"Directory or invalid literal Nginx include target: {full_pattern!r}."
                    )
                matched_paths = [
                    path
                    for path in sections
                    if _normalize_posix_file_parts(path) == norm_target
                ]
                if not matched_paths:
                    raise _NginxIncludeExpandError(
                        f"Included Nginx file {full_pattern!r} missing from `nginx -T` dump."
                    )

            for matched_path in matched_paths:
                if visited is not None:
                    visited.add(matched_path)
                child_ast = _parse_nginx_directives(sections[matched_path])
                expanded.extend(
                    _expand_nginx_directives(
                        child_ast,
                        sections,
                        base_dir=base_dir,
                        visited=visited,
                        allow_includes=True,
                        depth=depth + 1,
                    )
                )
            continue

        if node.block is not None:
            expanded.append(
                _NginxDirective(
                    node.args,
                    _expand_nginx_directives(
                        node.block,
                        sections,
                        base_dir=base_dir,
                        visited=visited,
                        allow_includes=allow_includes,
                        depth=depth,
                    ),
                )
            )
        else:
            expanded.append(node)

    return tuple(expanded)


def _iter_all_directives(
    directives: tuple[_NginxDirective, ...],
) -> list[_NginxDirective]:
    out: list[_NginxDirective] = []
    for node in directives:
        out.append(node)
        if node.block is not None:
            out.extend(_iter_all_directives(node.block))
    return out


def _parse_location_header(
    node: _NginxDirective,
) -> tuple[str, str] | None:
    """Return `(modifier, uri)` for a `location` block per `ngx_http_core_location`, or fail-closed."""
    if node.block is None or not node.args or node.args[0] != "location":
        return None
    if len(node.args) == 2:
        raw_target = node.args[1]
        if raw_target.startswith("="):
            return "=", raw_target[1:]
        if raw_target.startswith("~*"):
            return "~*", raw_target[2:]
        if raw_target.startswith("~"):
            return "~", raw_target[1:]
        if raw_target.startswith("^~"):
            return "^~", raw_target[2:]
        return "", raw_target
    if len(node.args) == 3 and node.args[1] in {"=", "^~", "~", "~*"}:
        return node.args[1], node.args[2]
    raise _NginxIncludeExpandError(
        f"Unsupported or malformed Nginx location header: {node.args!r}."
    )


def _directives_have_collect_access_log_off(
    directives: tuple[_NginxDirective, ...],
) -> bool:
    """Verify exact `= /api/analytics/collect/` and `= /api/analytics/collect` blocks disable access & error logs."""
    loc_entries: list[tuple[int, str, str, tuple[_NginxDirective, ...]]] = []
    for idx, node in enumerate(directives):
        parsed_loc = _parse_location_header(node)
        if parsed_loc is not None and node.block is not None:
            loc_entries.append((idx, parsed_loc[0], parsed_loc[1], node.block))

    api_prefix_indices = [
        idx
        for idx, mod, uri, _ in loc_entries
        if mod == "^~"
        and len(uri) > 1
        and any(target.startswith(uri) for target in _COLLECT_EXACT_PATHS)
    ]
    matched_targets: set[str] = set()
    for idx, mod, uri, body in loc_entries:
        if mod != "=" or uri not in _COLLECT_EXACT_PATHS:
            continue
        if api_prefix_indices and idx >= min(api_prefix_indices):
            return False
        top_access = [
            d for d in body if d.block is None and d.args and d.args[0] == "access_log"
        ]
        top_error = [
            d for d in body if d.block is None and d.args and d.args[0] == "error_log"
        ]
        all_nodes = _iter_all_directives(body)
        all_access = [d for d in all_nodes if d.args and d.args[0] == "access_log"]
        all_error = [d for d in all_nodes if d.args and d.args[0] == "error_log"]
        if not (
            top_access
            and all(d.block is None and d.args == ("access_log", "off") for d in all_access)
            and top_error
            and all(
                d.block is None and d.args == ("error_log", "/dev/null", "emerg")
                for d in all_error
            )
        ):
            return False
        matched_targets.add(uri)
    return matched_targets == _COLLECT_EXACT_PATHS


def _has_collect_access_log_off(nginx_text: str) -> bool:
    """Verify standalone Nginx snippet defines both exact collect locations with access_log & error_log suppressed."""
    try:
        directives = _expand_nginx_directives(
            _parse_nginx_directives(nginx_text),
            {},
            base_dir=Path("/etc/nginx"),
            allow_includes=False,
        )
        return _directives_have_collect_access_log_off(directives)
    except _NginxIncludeExpandError:
        return False


def _has_upstream_pass_directive(block: tuple[_NginxDirective, ...]) -> bool:
    return any(
        child.block is None
        and child.args
        and (
            child.args[0]
            in {
                "proxy_pass",
                "fastcgi_pass",
                "uwsgi_pass",
                "scgi_pass",
                "grpc_pass",
                "memcached_pass",
            }
            or child.args[0].endswith("_pass")
        )
        for child in _iter_all_directives(block)
    )


def _server_routes_api_or_collect(
    server_body: tuple[_NginxDirective, ...],
) -> bool:
    """Return True if any `location` in `server_body` can match `/api/...` or `/api/analytics/collect(/)`."""
    for node in _iter_all_directives(server_body):
        parsed_loc = _parse_location_header(node)
        if parsed_loc is None or node.block is None:
            continue
        mod, uri = parsed_loc
        if uri.startswith("@"):
            if _has_upstream_pass_directive(node.block):
                return True
            continue
        if mod == "=":
            if uri in _COLLECT_EXACT_PATHS or uri == "/api" or uri.startswith("/api/"):
                return True
        elif mod in {"", "^~"}:
            if (
                len(uri) > 1
                and (
                    uri == "/api"
                    or uri.startswith("/api/")
                    or any(target.startswith(uri) for target in _COLLECT_EXACT_PATHS)
                )
            ):
                return True
            if uri == "/" and _has_upstream_pass_directive(node.block):
                return True
        elif mod in {"~", "~*"}:
            flags = re.IGNORECASE if mod == "~*" else 0
            try:
                if any(
                    re.search(uri, target, flags) is not None
                    for target in _COLLECT_EXACT_PATHS
                ):
                    return True
            except re.error:
                return True
    return False


def _extract_http_server_blocks(
    directives: tuple[_NginxDirective, ...],
) -> list[tuple[_NginxDirective, ...]]:
    """Collect HTTP `server { ... }` directive bodies from top-level or `http { ... }` blocks fail-closed."""
    servers: list[tuple[_NginxDirective, ...]] = []
    for node in directives:
        if node.args and node.args[0] == "server":
            if node.block is None or len(node.args) != 1:
                raise _NginxIncludeExpandError(
                    "Malformed top-level `server` directive in Nginx configuration."
                )
            servers.append(node.block)
        elif node.block is not None and node.args == ("http",):
            for child in node.block:
                if child.args and child.args[0] == "server":
                    if child.block is None or len(child.args) != 1:
                        raise _NginxIncludeExpandError(
                            "Malformed `server` directive inside `http` block."
                        )
                    servers.append(child.block)
    return servers


def _has_active_server_collect_log_redaction(merged_nginx_text: str) -> bool:
    """Verify every API-serving `server { ... }` block in `nginx -T` enforces collect log suppression."""
    try:
        first_file, sections = _parse_nginx_dump_sections(merged_nginx_text)
        if first_file is not None and first_file in sections:
            visited: set[str] = {first_file}
            root_ast = _parse_nginx_directives(sections[first_file])
            expanded = _expand_nginx_directives(
                root_ast,
                sections,
                base_dir=Path(first_file).parent,
                visited=visited,
                allow_includes=True,
            )
            if visited != set(sections.keys()):
                return False
        else:
            expanded = _expand_nginx_directives(
                _parse_nginx_directives(merged_nginx_text),
                {},
                base_dir=Path("/etc/nginx"),
                allow_includes=False,
            )
        server_bodies = _extract_http_server_blocks(expanded)
        if not server_bodies:
            return _directives_have_collect_access_log_off(expanded)
        api_servers = [
            body for body in server_bodies if _server_routes_api_or_collect(body)
        ]
        if not api_servers:
            api_servers = [
                body
                for body in server_bodies
                if _directives_have_collect_access_log_off(body)
            ]
        return bool(api_servers) and all(
            _directives_have_collect_access_log_off(body) for body in api_servers
        )
    except _NginxIncludeExpandError:
        return False


def _parse_nginx_size_bytes(raw_token: str) -> int | None:
    cleaned = raw_token.strip()
    if not cleaned:
        return None
    if cleaned == "0":
        return 1 << 60
    mult = 1
    if cleaned[-1] in {"k", "K"}:
        mult = 1024
        cleaned = cleaned[:-1]
    elif cleaned[-1] in {"m", "M"}:
        mult = 1024 * 1024
        cleaned = cleaned[:-1]
    elif cleaned[-1] in {"g", "G"}:
        mult = 1024 * 1024 * 1024
        cleaned = cleaned[:-1]
    if not cleaned.isascii() or not cleaned.isdigit():
        return None
    return int(cleaned) * mult


def _inspect_directives_comment_images_blocks(
    directives: tuple[_NginxDirective, ...],
) -> str | None:
    """Return None when directives define valid `= /api/comments/images/` and `^~ /api/comments/images/` blocks before `^~ /api/`, else error reason."""
    loc_entries: list[tuple[int, str, str, tuple[_NginxDirective, ...]]] = []
    for idx, node in enumerate(directives):
        parsed_loc = _parse_location_header(node)
        if parsed_loc is not None and node.block is not None:
            loc_entries.append((idx, parsed_loc[0], parsed_loc[1], node.block))

    broader_api_indices = [
        idx
        for idx, mod, uri, _ in loc_entries
        if mod == "^~"
        and 1 < len(uri) < len(_COMMENT_IMAGES_PATH)
        and _COMMENT_IMAGES_PATH.startswith(uri)
    ]

    exact_entry: tuple[int, tuple[_NginxDirective, ...]] | None = None
    prefix_entry: tuple[int, tuple[_NginxDirective, ...]] | None = None
    for idx, mod, uri, body in loc_entries:
        if mod == "=" and uri == _COMMENT_IMAGES_PATH:
            exact_entry = (idx, body)
        elif mod == "^~" and uri == _COMMENT_IMAGES_PATH:
            prefix_entry = (idx, body)

    if exact_entry is None or prefix_entry is None:
        return (
            "must define both `location = /api/comments/images/` and "
            "`location ^~ /api/comments/images/`"
        )

    if broader_api_indices:
        first_api_idx = min(broader_api_indices)
        if exact_entry[0] >= first_api_idx or prefix_entry[0] >= first_api_idx:
            return (
                "`location = /api/comments/images/` and `location ^~ /api/comments/images/` "
                "must appear before `location ^~ /api/`"
            )

    exact_body = exact_entry[1]
    if not _has_upstream_pass_directive(exact_body):
        return "`location = /api/comments/images/` must proxy to upstream"

    size_directives = [
        d
        for d in exact_body
        if d.block is None and len(d.args) == 2 and d.args[0] == "client_max_body_size"
    ]
    if not size_directives:
        return "`location = /api/comments/images/` must set `client_max_body_size >= 6m`"
    parsed_sizes = [_parse_nginx_size_bytes(d.args[1]) for d in size_directives]
    if any(
        sz is None or sz < _MIN_COMMENT_IMAGE_UPLOAD_BODY_BYTES
        for sz in parsed_sizes
    ):
        return "`location = /api/comments/images/` `client_max_body_size` must be at least `6m`"

    prefix_body = prefix_entry[1]
    if not _has_upstream_pass_directive(prefix_body):
        return "`location ^~ /api/comments/images/` must proxy to upstream"

    all_prefix_nodes = _iter_all_directives(prefix_body)
    for d in all_prefix_nodes:
        if d.block is not None or not d.args:
            continue
        if (
            d.args[0] == "proxy_hide_header"
            and len(d.args) >= 2
            and d.args[1].lower() == "cache-control"
        ):
            return "`location ^~ /api/comments/images/` must not hide upstream `Cache-Control`"
        if (
            d.args[0] == "add_header"
            and len(d.args) >= 3
            and d.args[1].lower() == "cache-control"
        ):
            return "`location ^~ /api/comments/images/` must not override upstream `Cache-Control`"

    has_nosniff = any(
        d.block is None
        and len(d.args) >= 3
        and d.args[0] == "add_header"
        and d.args[1].lower() == "x-content-type-options"
        and d.args[2].lower() == "nosniff"
        for d in prefix_body
    )
    has_csp = any(
        d.block is None
        and len(d.args) >= 3
        and d.args[0] == "add_header"
        and d.args[1].lower() == "content-security-policy"
        and "sandbox" in d.args[2].lower()
        for d in prefix_body
    )
    if not (has_nosniff and has_csp):
        return (
            "`location ^~ /api/comments/images/` must emit `X-Content-Type-Options: nosniff` "
            "and sandbox `Content-Security-Policy`"
        )
    return None


def _inspect_snippet_comment_images_blocks(nginx_text: str) -> str | None:
    try:
        directives = _expand_nginx_directives(
            _parse_nginx_directives(nginx_text),
            {},
            base_dir=Path("/etc/nginx"),
            allow_includes=False,
        )
        return _inspect_directives_comment_images_blocks(directives)
    except _NginxIncludeExpandError as exc:
        return f"Nginx parse error: {exc}"


def _inspect_active_server_comment_images_blocks(merged_nginx_text: str) -> str | None:
    try:
        first_file, sections = _parse_nginx_dump_sections(merged_nginx_text)
        if first_file is not None and first_file in sections:
            visited: set[str] = {first_file}
            root_ast = _parse_nginx_directives(sections[first_file])
            expanded = _expand_nginx_directives(
                root_ast,
                sections,
                base_dir=Path(first_file).parent,
                visited=visited,
                allow_includes=True,
            )
            if visited != set(sections.keys()):
                return "unreferenced Nginx section in `nginx -T` output"
        else:
            expanded = _expand_nginx_directives(
                _parse_nginx_directives(merged_nginx_text),
                {},
                base_dir=Path("/etc/nginx"),
                allow_includes=False,
            )
        server_bodies = _extract_http_server_blocks(expanded)
        if not server_bodies:
            return _inspect_directives_comment_images_blocks(expanded)
        api_servers = [
            body for body in server_bodies if _server_routes_api_or_collect(body)
        ]
        if not api_servers:
            return "no `/api/` virtual host found in `nginx -T` output"
        for body in api_servers:
            err = _inspect_directives_comment_images_blocks(body)
            if err is not None:
                return err
        return None
    except _NginxIncludeExpandError as exc:
        return f"Nginx AST expansion error: {exc}"


def _extract_unit_exec_start(unit_text: str) -> str:
    parts: list[str] = []
    collecting = False
    for raw_line in unit_text.splitlines():
        line = raw_line.strip()
        if not collecting and (not line or line.startswith("#") or line.startswith(";")):
            continue
        if line.startswith("ExecStart="):
            collecting = True
            chunk = line[len("ExecStart=") :]
        elif collecting:
            chunk = line
        else:
            continue
        if chunk.endswith("\\"):
            parts.append(chunk[:-1].strip())
        else:
            parts.append(chunk.strip())
            collecting = False
    return " ".join(parts)


def _exec_start_has_exact_gunicorn_conf(
    exec_text: str, allowed_conf_paths: set[str]
) -> bool:
    candidate = exec_text.strip()
    if "argv[]=" in candidate:
        after_argv = candidate.split("argv[]=", 1)[1]
        candidate = after_argv.split(" ; ", 1)[0].rstrip("}").strip()
    try:
        tokens = shlex.split(candidate, posix=True)
    except ValueError:
        tokens = candidate.split()
    found_configs: list[str] = []
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if tok in {"--config", "-c"}:
            if idx + 1 >= len(tokens):
                return False
            found_configs.append(tokens[idx + 1])
            idx += 2
            continue
        if tok.startswith("--config="):
            found_configs.append(tok.split("=", 1)[1])
        elif tok.startswith("-c="):
            found_configs.append(tok.split("=", 1)[1])
        idx += 1
    return bool(found_configs) and all(
        cfg_val in allowed_conf_paths for cfg_val in found_configs
    )


def _resolve_host_etc_root(etc_env: Path) -> Path:
    resolved_env = etc_env.resolve()
    if (
        len(resolved_env.parents) >= 2
        and resolved_env.parent.parent.name == "etc"
    ):
        return resolved_env.parent.parent
    return Path("/etc")


def _resolve_effective_nginx_bin(cfg: DeployConfig) -> str:
    if cfg.nginx_bin != "nginx":
        return cfg.nginx_bin
    sys_bin_path = Path(cfg.systemctl_bin)
    if sys_bin_path.is_absolute():
        sibling = sys_bin_path.parent / "nginx"
        if sibling.is_file() and os.access(sibling, os.X_OK):
            return str(sibling)
    return cfg.nginx_bin


def _validate_analytics_host_logging_preflight(
    cfg: DeployConfig, *, staged_server: Path
) -> None:
    """Fail-closed check of BOTH on-disk and runtime-loaded systemd/Nginx log suppression before opening traffic."""
    if not (staged_server / "analytics").is_dir():
        return
    etc_root = _resolve_host_etc_root(cfg.etc_env)
    unit_path = (
        cfg.systemd_unit_path
        if cfg.systemd_unit_path is not None
        else (etc_root / "systemd" / "system" / f"{cfg.service_name}.service")
    )
    nginx_path = (
        cfg.nginx_snippet_path
        if cfg.nginx_snippet_path is not None
        else (etc_root / "nginx" / "snippets" / "wangjinghong-api.conf")
    )

    if not unit_path.is_file():
        raise DeployError(
            f"Analytics preflight failed: systemd unit {unit_path} not found. "
            "Sync wangjinghong-api.service and run `systemctl daemon-reload` before deploying analytics (see site/deploy/README.md §2/§3)."
        )
    unit_text = unit_path.read_text(encoding="utf-8")
    expected_a = f"--config {cfg.app_root / 'shared' / 'gunicorn_conf.py'}"
    conf_path_a = str(cfg.app_root / "shared" / "gunicorn_conf.py")
    conf_path_b = str(cfg.app_root.resolve() / "shared" / "gunicorn_conf.py")
    allowed_confs = {conf_path_a, conf_path_b}
    if not _exec_start_has_exact_gunicorn_conf(
        _extract_unit_exec_start(unit_text), allowed_confs
    ):
        raise DeployError(
            f"Analytics preflight failed: {unit_path} is missing exact `{expected_a}` in ExecStart for Gunicorn access-log redaction. "
            "Install shared/gunicorn_conf.py + updated wangjinghong-api.service and run `systemctl daemon-reload` BEFORE deploying analytics (see site/deploy/README.md §2/§3)."
        )

    # Verify systemd in-memory loaded unit state (`NeedDaemonReload=no` + loaded `ExecStart` exact `--config` match)
    show_proc = subprocess.run(
        [
            cfg.systemctl_bin,
            "show",
            "--property=NeedDaemonReload,ExecStart",
            cfg.service_name,
        ],
        capture_output=True,
        text=True,
    )
    if show_proc.returncode != 0:
        raise DeployError(
            f"Analytics preflight failed: unable to query active systemd unit state for {cfg.service_name}: {show_proc.stderr.strip()}"
        )
    show_lines = [ln.strip() for ln in show_proc.stdout.splitlines() if ln.strip()]
    has_no_reload_needed = "NeedDaemonReload=no" in show_lines
    loaded_exec_lines = [
        ln[len("ExecStart=") :] for ln in show_lines if ln.startswith("ExecStart=")
    ]
    if (
        not has_no_reload_needed
        or not loaded_exec_lines
        or not _exec_start_has_exact_gunicorn_conf(
            " ".join(loaded_exec_lines), allowed_confs
        )
    ):
        raise DeployError(
            f"Analytics preflight failed: systemd runtime state for {cfg.service_name} has not loaded `{conf_path_a}` "
            "(NeedDaemonReload!=no or stale ExecStart). Run `systemctl daemon-reload` before deploying analytics."
        )

    if not nginx_path.is_file():
        raise DeployError(
            f"Analytics preflight failed: Nginx snippet {nginx_path} not found. "
            "Sync nginx-wangjinghong.conf and run `nginx -t && systemctl reload nginx` before deploying analytics (see site/deploy/README.md §2/§3)."
        )
    nginx_text = nginx_path.read_text(encoding="utf-8")
    if not _has_collect_access_log_off(nginx_text):
        raise DeployError(
            f"Analytics preflight failed: {nginx_path} must define both `location = /api/analytics/collect/` and "
            "`location = /api/analytics/collect` with active `access_log off;` and `error_log /dev/null emerg;` before `location ^~ /api/`."
        )

    # Verify merged runtime Nginx config tree (`nginx -T`) actually includes the redacted blocks, then reload Nginx before opening traffic!
    effective_nginx_bin = _resolve_effective_nginx_bin(cfg)
    try:
        nginx_dump = subprocess.run(
            [effective_nginx_bin, "-T"],
            capture_output=True,
            text=True,
        )
    except OSError as exc:
        raise DeployError(
            f"Analytics preflight failed: unable to execute `{effective_nginx_bin} -T` to verify active Nginx config: {exc}"
        ) from exc
    if (
        nginx_dump.returncode != 0
        or not _has_active_server_collect_log_redaction(nginx_dump.stdout)
    ):
        raise DeployError(
            "Analytics preflight failed: active merged Nginx configuration (`nginx -T`) failed validation or does not include "
            f"the `/api/analytics/collect` log-suppression blocks on every `/api/` virtual host from {nginx_path}."
        )
    run_checked([cfg.systemctl_bin, "reload", "nginx"])


def _validate_comment_images_nginx_preflight(
    cfg: DeployConfig, *, staged_server: Path
) -> None:
    """Fail-closed check that Nginx enforces 6 MiB upload and private-cache serving for `/api/comments/images/`."""
    if not (staged_server / "comments" / "image_storage.py").is_file():
        return
    etc_root = _resolve_host_etc_root(cfg.etc_env)
    nginx_path = (
        cfg.nginx_snippet_path
        if cfg.nginx_snippet_path is not None
        else (etc_root / "nginx" / "snippets" / "wangjinghong-api.conf")
    )
    if not nginx_path.is_file():
        raise DeployError(
            f"Comment images preflight failed: Nginx snippet {nginx_path} not found. "
            "Sync nginx-wangjinghong.conf and run `nginx -t && systemctl reload nginx` before deploying comment images."
        )
    snippet_err = _inspect_snippet_comment_images_blocks(
        nginx_path.read_text(encoding="utf-8")
    )
    if snippet_err is not None:
        raise DeployError(
            f"Comment images preflight failed on {nginx_path}: {snippet_err}."
        )

    effective_nginx_bin = _resolve_effective_nginx_bin(cfg)
    try:
        nginx_dump = subprocess.run(
            [effective_nginx_bin, "-T"],
            capture_output=True,
            text=True,
        )
    except OSError as exc:
        raise DeployError(
            f"Comment images preflight failed: unable to execute `{effective_nginx_bin} -T`: {exc}"
        ) from exc
    if nginx_dump.returncode != 0:
        raise DeployError(
            f"Comment images preflight failed: `{effective_nginx_bin} -T` exited {nginx_dump.returncode}."
        )
    active_err = _inspect_active_server_comment_images_blocks(nginx_dump.stdout)
    if active_err is not None:
        raise DeployError(
            f"Comment images preflight failed on active `nginx -T` configuration: {active_err}."
        )
    if not (staged_server / "analytics").is_dir():
        run_checked([cfg.systemctl_bin, "reload", "nginx"])


def _run_sqlite_op(
    action: str, src: Path, dst: Path, *, helper_py: Path, python_bin: str, cwd: Path, as_user: str | None
) -> None:
    run_checked([python_bin, str(helper_py), action, str(src), str(dst)], cwd=cwd, as_user=as_user)


def _run_verify_schema(
    server_dir: Path, *, helper_py: Path, python_bin: str, env: Mapping[str, str], as_user: str | None, allow_newer: bool = False
) -> None:
    flags = ["--allow-newer-migrations"] if allow_newer else []
    run_checked([python_bin, str(helper_py), "verify-schema", *flags, str(server_dir)], cwd=server_dir, env=env, as_user=as_user)


def _safe_prune_backups_on_error(
    var_dir: Path, *, keep: int, protected: set[Path], errors: list[str] | None = None
) -> None:
    try:
        _hist.prune_old_backups(var_dir, keep=keep, protected=protected)
    except DeployError as exc:
        if errors is not None:
            errors.append(f"backup prune aborted: {exc}")


def _restore_release_state(
    cfg: DeployConfig,
    *,
    runtime_env: Mapping[str, str],
    sqlite_path: Path,
    helper_py: Path,
    python_bin: str,
    run_user: str | None,
    db_mutated: bool,
    restore_backup: Path | None,
    remove_new_db: bool,
    restore_target: Path | None,
) -> list[str]:
    errors: list[str] = []
    stopped_ok = True
    try:
        run_checked([cfg.systemctl_bin, "stop", cfg.service_name])
    except BaseException as exc:
        stopped_ok = False
        errors.append(f"service stop failed: {exc}")

    db_restored_ok = not db_mutated
    if db_mutated and stopped_ok:
        if remove_new_db:
            try:
                _rt._confinement_to_deploy_error(_rt._fs.unlink_sqlite_files_nofollow, cfg.var_dir, sqlite_path)
                db_restored_ok = True
            except (DeployError, OSError) as exc:
                errors.append(f"new DB cleanup failed: {exc}")
        elif restore_backup is None or restore_backup.is_symlink() or not restore_backup.is_file():
            errors.append(f"DB restore failed: expected backup snapshot missing or invalid ({restore_backup})")
        else:
            try:
                _run_sqlite_op(
                    "restore", restore_backup, sqlite_path, helper_py=helper_py, python_bin=python_bin, cwd=cfg.var_dir, as_user=run_user
                )
                db_restored_ok = True
            except BaseException as exc:
                errors.append(f"DB restore failed: {exc}")
    elif db_mutated and not stopped_ok:
        errors.append("skipped DB restore/cleanup because service stop failed")

    current_link = cfg.app_root / "current"
    if stopped_ok and db_restored_ok:
        if restore_target is not None and restore_target.is_dir():
            try:
                if not _rt.restore_stashed_legacy_dir(cfg.app_root / "shared" / "venv"):
                    activate_venv_for_release(cfg.app_root, restore_target)
                atomic_switch_symlink(current_link, restore_target)
                run_checked([cfg.systemctl_bin, "restart", cfg.service_name])
                wait_for_healthy(cfg, runtime_env)
            except BaseException as exc:
                errors.append(f"service recovery failed: {exc}")
        elif current_link.is_symlink():
            current_link.unlink(missing_ok=True)
            _rt.restore_stashed_legacy_dir(cfg.app_root / "shared" / "venv")
    return errors


def _warn_post_commit_prune(label: str, fn, *args, **kwargs) -> None:
    try:
        fn(*args, **kwargs)
    except (DeployError, OSError) as exc:
        print(f"warning: post-commit {label} cleanup failed (active release unaffected): {exc}", file=sys.stderr)


def deploy_release(cfg: DeployConfig, *, staged_server: Path, release_id: str) -> Path:
    clean_id = validate_release_id(release_id)
    _rt._confinement_to_deploy_error(
        _rt._fs.validate_disjoint_roots, cfg.app_root, cfg.var_dir, _rt.DEFAULT_STATIC_WEB_ROOT, etc_env=cfg.etc_env
    )
    with exclusive_lock(cfg.lock_file):
        parsed_env = load_and_validate_env_file(cfg.etc_env)
        _validate_analytics_env_preflight(
            parsed_env, staged_server=staged_server, etc_env=cfg.etc_env
        )
        _validate_analytics_host_logging_preflight(
            cfg, staged_server=staged_server
        )
        _validate_comment_images_nginx_preflight(
            cfg, staged_server=staged_server
        )
        bound_analytics_manage = _render_analytics_manage_script(cfg)
        prior_analytics_manage = _snapshot_analytics_manage_bytes(cfg.app_root)
        runtime_env, sqlite_path, cache_path, mail_path = build_runtime_env(
            parsed_env, var_dir=cfg.var_dir, app_root=cfg.app_root
        )
        run_user, owner_ids = prepare_var_dirs(
            cfg.var_dir,
            sqlite_path=sqlite_path,
            cache_path=cache_path,
            email_file_path=mail_path,
            service_user=cfg.service_user,
            comment_images_path=Path(runtime_env["COMMENT_IMAGES_PATH"]),
        )
        helper_py = _install_sqlite_ops_helper(cfg.app_root)
        _install_gunicorn_conf_helper(cfg.app_root)
        _ensure_tokensig_icon_map_file(
            cfg.app_root,
            staged_server=staged_server,
            parsed_env=parsed_env,
            map_lock_file=cfg.lock_file.parent / "wangjinghong-tokensig-map.lock",
        )
        current_link = cfg.app_root / "current"
        previous_target = _hist.current_release_target(current_link)
        prior_history = _hist.read_release_history(cfg.app_root)

        release_dir = stage_release(staged_server, cfg.app_root, clean_id, previous_target)
        server_dir = release_dir / "server"
        backup_path: Path | None = None
        had_existing_db = sqlite_path.exists()
        has_pending_migrations = True
        try:
            new_venv_dir = ensure_release_venv(cfg.app_root, server_dir / "requirements.txt")
            venv_python = new_venv_dir / "bin" / "python"
            staticfiles_dir = _rt._confinement_to_deploy_error(
                _rt._fs.prepare_temp_writable_dir_nofollow, server_dir, "staticfiles", owner_ids=owner_ids
            )
            run_checked(
                [str(venv_python), "manage.py", "collectstatic", "--noinput"],
                cwd=server_dir,
                env=runtime_env,
                as_user=run_user,
            )
            _rt._confinement_to_deploy_error(
                _rt._fs.reclaim_tree_to_root_nofollow, staticfiles_dir, reclaim_owner=(owner_ids is not None)
            )
            if not any(staticfiles_dir.iterdir()):
                raise DeployError("collectstatic produced an empty staticfiles/ directory.")
            run_checked([str(venv_python), "manage.py", "check", "--deploy"], cwd=server_dir, env=runtime_env, as_user=run_user)
            if had_existing_db:
                mig_cmd = ["runuser", "-u", run_user, "--"] if run_user else []
                mig_cmd.extend([str(venv_python), "manage.py", "migrate", "--check", "--noinput"])
                mig_probe = subprocess.run(mig_cmd, cwd=str(server_dir), env=runtime_env, capture_output=True, text=True)
                has_pending_migrations = mig_probe.returncode != 0
                if not has_pending_migrations:
                    _run_verify_schema(
                        server_dir, helper_py=helper_py, python_bin=str(venv_python), env=runtime_env, as_user=run_user
                    )
                    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
                    backup_path = cfg.var_dir / "backups" / f"db-{ts}-{clean_id}.sqlite3"
                    _run_sqlite_op(
                        "backup", sqlite_path, backup_path, helper_py=helper_py, python_bin=str(venv_python), cwd=cfg.var_dir, as_user=run_user
                    )
        except BaseException:
            shutil.rmtree(release_dir, ignore_errors=True)
            _hist.prune_old_releases_and_venvs(
                cfg.app_root, keep=cfg.keep_releases, protected={previous_target} if previous_target else set()
            )
            _safe_prune_backups_on_error(
                cfg.var_dir, keep=cfg.keep_backups, protected={backup_path} if backup_path else set()
            )
            raise

        db_mutated = False
        try:
            if has_pending_migrations:
                _hist.enter_maintenance(cfg.app_root)
                run_checked([cfg.systemctl_bin, "stop", cfg.service_name])
                if had_existing_db:
                    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
                    backup_path = cfg.var_dir / "backups" / f"db-{ts}-{clean_id}.sqlite3"
                    _run_sqlite_op(
                        "backup", sqlite_path, backup_path, helper_py=helper_py, python_bin=str(venv_python), cwd=cfg.var_dir, as_user=run_user
                    )
                db_mutated = True
                run_checked([str(venv_python), "manage.py", "migrate", "--noinput"], cwd=server_dir, env=runtime_env, as_user=run_user)
                _run_verify_schema(
                    server_dir, helper_py=helper_py, python_bin=str(venv_python), env=runtime_env, as_user=run_user
                )
            atomic_switch_symlink(cfg.app_root / "shared" / "venv", new_venv_dir)
            atomic_switch_symlink(current_link, release_dir)
            run_checked([cfg.systemctl_bin, "restart", cfg.service_name])
            wait_for_healthy(cfg, runtime_env)
            _write_bound_analytics_manage_helper(
                cfg.app_root, bound_analytics_manage
            )
            _hist.record_activated_release(cfg.app_root, release_dir)
            _hist.exit_maintenance(cfg.app_root)
        except BaseException as deploy_exc:
            with _rt.contextlib.suppress(OSError):
                _restore_analytics_manage_bytes(
                    cfg.app_root, prior_analytics_manage
                )
            try:
                (release_dir / ".activated").unlink(missing_ok=True)
            except OSError:
                pass
            rb_errors = _restore_release_state(
                cfg,
                runtime_env=runtime_env,
                sqlite_path=sqlite_path,
                helper_py=helper_py,
                python_bin=str(venv_python),
                run_user=run_user,
                db_mutated=db_mutated,
                restore_backup=backup_path if had_existing_db else None,
                remove_new_db=not had_existing_db,
                restore_target=previous_target,
            )
            try:
                _hist.write_release_history(cfg.app_root, prior_history)
            except OSError as hist_exc:
                rb_errors.append(f"release history restore failed: {hist_exc}")
            if not rb_errors:
                _hist.exit_maintenance(cfg.app_root)
            if _hist.current_release_target(current_link) != release_dir.resolve():
                shutil.rmtree(release_dir, ignore_errors=True)
            _hist.prune_old_releases_and_venvs(
                cfg.app_root, keep=cfg.keep_releases, protected={previous_target} if previous_target else set()
            )
            _safe_prune_backups_on_error(
                cfg.var_dir, keep=cfg.keep_backups, protected={backup_path} if backup_path else set(), errors=rb_errors
            )
            extra = f" | rollback errors: {'; '.join(rb_errors)}" if rb_errors else ""
            raise DeployError(f"Deploy {clean_id} failed and rolled back: {deploy_exc}{extra}") from deploy_exc

        protected = {release_dir} | ({previous_target} if previous_target else set())
        _warn_post_commit_prune(
            "release/venv",
            _hist.prune_old_releases_and_venvs,
            cfg.app_root,
            keep=cfg.keep_releases,
            protected=protected,
            clean_legacy_stash=True,
        )
        _warn_post_commit_prune(
            "backup",
            _hist.prune_old_backups,
            cfg.var_dir,
            keep=cfg.keep_backups,
            protected={backup_path} if backup_path else set(),
        )
        return release_dir


def _resolve_validated_backup(
    var_dir: Path,
    restore_db: str,
    *,
    helper_py: Path,
    python_bin: str,
    run_user: str | None,
) -> Path:
    if "/" in restore_db or "\\" in restore_db:
        raise DeployError(f"--restore-db must be a backup filename inside backups/, got {restore_db!r}.")
    clean_name = validate_release_id(restore_db, label="--restore-db")
    anchored_var = _rt._confinement_to_deploy_error(_rt._fs.anchor_var_root, var_dir)
    backups_root = anchored_var / "backups"
    candidate = backups_root / clean_name
    dir_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
    try:
        var_fd = os.open(str(anchored_var), dir_flags)
    except OSError as exc:
        raise DeployError(f"Unsafe var_dir {anchored_var}: {exc}") from exc
    try:
        try:
            bk_dir_fd = os.open("backups", dir_flags, dir_fd=var_fd)
        except OSError as exc:
            raise DeployError(f"Unsafe backups directory {backups_root}: {exc}") from exc
        try:
            try:
                file_fd = os.open(clean_name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=bk_dir_fd)
            except FileNotFoundError as exc:
                raise DeployError(f"Requested --restore-db backup not found: {candidate}") from exc
            except OSError as exc:
                raise DeployError(f"Requested --restore-db must not be a symlink: {candidate}") from exc
            try:
                if not stat.S_ISREG(os.fstat(file_fd).st_mode):
                    raise DeployError(f"Requested --restore-db must be a regular file: {candidate}")
            finally:
                os.close(file_fd)
        finally:
            os.close(bk_dir_fd)
    finally:
        os.close(var_fd)
    run_checked([python_bin, str(helper_py), "verify", str(candidate)], cwd=anchored_var, as_user=run_user)
    return candidate


def rollback_release(cfg: DeployConfig, *, to_release: str | None = None, restore_db: str | None = None) -> Path:
    _rt._confinement_to_deploy_error(
        _rt._fs.validate_disjoint_roots, cfg.app_root, cfg.var_dir, _rt.DEFAULT_STATIC_WEB_ROOT, etc_env=cfg.etc_env
    )
    with exclusive_lock(cfg.lock_file):
        parsed_env = load_and_validate_env_file(cfg.etc_env)
        runtime_env, sqlite_path, cache_path, mail_path = build_runtime_env(
            parsed_env, var_dir=cfg.var_dir, app_root=cfg.app_root
        )
        run_user, _ = prepare_var_dirs(
            cfg.var_dir,
            sqlite_path=sqlite_path,
            cache_path=cache_path,
            email_file_path=mail_path,
            service_user=cfg.service_user,
            comment_images_path=Path(runtime_env["COMMENT_IMAGES_PATH"]),
        )
        helper_py = _install_sqlite_ops_helper(cfg.app_root)
        current_link = cfg.app_root / "current"
        prior_target = _hist.current_release_target(current_link)
        prior_history = _hist.read_release_history(cfg.app_root)
        target_dir, next_history = _hist.select_rollback_target(cfg.app_root, prior_target, to_release)
        _validate_analytics_env_preflight(
            parsed_env, staged_server=target_dir / "server", etc_env=cfg.etc_env
        )
        _validate_analytics_host_logging_preflight(
            cfg, staged_server=target_dir / "server"
        )
        _validate_comment_images_nginx_preflight(
            cfg, staged_server=target_dir / "server"
        )
        bound_analytics_manage = _render_analytics_manage_script(cfg)
        prior_analytics_manage = _snapshot_analytics_manage_bytes(cfg.app_root)
        _install_gunicorn_conf_helper(cfg.app_root)
        _ensure_tokensig_icon_map_file(
            cfg.app_root,
            staged_server=target_dir / "server",
            parsed_env=parsed_env,
            map_lock_file=cfg.lock_file.parent / "wangjinghong-tokensig-map.lock",
        )

        target_venv = ensure_release_venv(cfg.app_root, target_dir / "server" / "requirements.txt")
        py_bin = str(target_venv / "bin" / "python")
        backup_candidate = (
            _resolve_validated_backup(cfg.var_dir, restore_db, helper_py=helper_py, python_bin=py_bin, run_user=run_user)
            if restore_db
            else None
        )
        safety_backup: Path | None = None
        had_existing_db = sqlite_path.exists() or sqlite_path.is_symlink()
        if backup_candidate is None:
            if sqlite_path.is_symlink() or not sqlite_path.is_file():
                raise DeployError(
                    f"Cannot run code-only rollback without live SQLite database at {sqlite_path}; pass --restore-db."
                )
            _run_verify_schema(
                target_dir / "server", helper_py=helper_py, python_bin=py_bin, env=runtime_env, as_user=run_user, allow_newer=True
            )
        db_mutated = False

        try:
            if backup_candidate is not None:
                _hist.enter_maintenance(cfg.app_root)
                run_checked([cfg.systemctl_bin, "stop", cfg.service_name])
                if sqlite_path.is_symlink():
                    raise DeployError(f"Refusing symlink at SQLITE_PATH: {sqlite_path}")
                if had_existing_db:
                    verify_cmd = ["runuser", "-u", run_user, "--"] if run_user else []
                    verify_cmd.extend([py_bin, str(helper_py), "verify", str(sqlite_path)])
                    verify_live = subprocess.run(verify_cmd, cwd=str(cfg.var_dir), capture_output=True, text=True)
                    if verify_live.returncode == 0:
                        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
                        safety_backup = cfg.var_dir / "backups" / f"pre-rollback-{ts}-{target_dir.name}.sqlite3"
                        _run_sqlite_op("backup", sqlite_path, safety_backup, helper_py=helper_py, python_bin=py_bin, cwd=cfg.var_dir, as_user=run_user)
                db_mutated = True
                _run_sqlite_op("restore", backup_candidate, sqlite_path, helper_py=helper_py, python_bin=py_bin, cwd=cfg.var_dir, as_user=run_user)
                _run_verify_schema(
                    target_dir / "server", helper_py=helper_py, python_bin=py_bin, env=runtime_env, as_user=run_user
                )
            atomic_switch_symlink(cfg.app_root / "shared" / "venv", target_venv)
            atomic_switch_symlink(current_link, target_dir)
            run_checked([cfg.systemctl_bin, "restart", cfg.service_name])
            wait_for_healthy(cfg, runtime_env)
            _write_bound_analytics_manage_helper(
                cfg.app_root, bound_analytics_manage
            )
            _hist.write_release_history(cfg.app_root, next_history)
            _hist.exit_maintenance(cfg.app_root)
        except BaseException as exc:
            with _rt.contextlib.suppress(OSError):
                _restore_analytics_manage_bytes(
                    cfg.app_root, prior_analytics_manage
                )
            rb_errors = _restore_release_state(
                cfg,
                runtime_env=runtime_env,
                sqlite_path=sqlite_path,
                helper_py=helper_py,
                python_bin=py_bin,
                run_user=run_user,
                db_mutated=db_mutated,
                restore_backup=safety_backup,
                remove_new_db=not had_existing_db,
                restore_target=prior_target,
            )
            try:
                _hist.write_release_history(cfg.app_root, prior_history)
            except OSError as hist_exc:
                rb_errors.append(f"release history restore failed: {hist_exc}")
            if not rb_errors:
                _hist.exit_maintenance(cfg.app_root)
            _safe_prune_backups_on_error(
                cfg.var_dir, keep=cfg.keep_backups, protected={safety_backup} if safety_backup else set(), errors=rb_errors
            )
            extra = f" | recovery errors: {'; '.join(rb_errors)}" if rb_errors else ""
            raise DeployError(f"Rollback to {target_dir.name} failed: {exc}{extra}") from exc

        _warn_post_commit_prune(
            "backup",
            _hist.prune_old_backups,
            cfg.var_dir,
            keep=cfg.keep_backups,
            protected={safety_backup} if safety_backup else set(),
        )
        return target_dir


_COMMON_CLI_SPECS: tuple[tuple[str, type, object], ...] = (
    ("--app-root", Path, DEFAULT_APP_ROOT),
    ("--etc-env", Path, DEFAULT_ETC_ENV),
    ("--var-dir", Path, DEFAULT_VAR_DIR),
    ("--lock-file", Path, DEFAULT_LOCK_FILE),
    ("--service-name", str, DEFAULT_SERVICE_NAME),
    ("--service-user", str, DEFAULT_SERVICE_USER),
    ("--systemctl-bin", str, DEFAULT_SYSTEMCTL_BIN),
    ("--health-url", str, DEFAULT_HEALTH_URL),
    ("--keep-releases", int, DEFAULT_KEEP_RELEASES),
    ("--keep-backups", int, DEFAULT_KEEP_BACKUPS),
    ("--health-retries", int, DEFAULT_HEALTH_RETRIES),
    ("--health-interval", float, DEFAULT_HEALTH_INTERVAL),
    ("--health-timeout", float, DEFAULT_HEALTH_TIMEOUT),
    ("--systemd-unit-path", Path, None),
    ("--nginx-snippet-path", Path, None),
    ("--nginx-bin", str, "nginx"),
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    deploy_p = subparsers.add_parser("deploy", help="Deploy a staged site/server release")
    deploy_p.add_argument("--staged-server", type=Path, required=True)
    deploy_p.add_argument("--release-id", required=True)
    rb_p = subparsers.add_parser("rollback", help="Roll back to a previous release")
    rb_p.add_argument("--to", dest="to_release", help="Specific release_id to activate")
    rb_p.add_argument("--restore-db", help="Backup filename inside backups/ to restore into SQLITE_PATH")
    for sub in (deploy_p, rb_p):
        for flag, typ, default in _COMMON_CLI_SPECS:
            sub.add_argument(flag, type=typ, default=default)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    cfg = DeployConfig(**{f.name: getattr(args, f.name) for f in dataclasses.fields(DeployConfig)})
    try:
        if args.command == "deploy":
            active = deploy_release(cfg, staged_server=args.staged_server, release_id=args.release_id)
            print(f"deployed release {active.name} -> {active}")
        else:
            restored = rollback_release(cfg, to_release=args.to_release, restore_db=args.restore_db)
            print(f"rolled back current -> {restored}")
    except (DeployError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
