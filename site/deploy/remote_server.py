#!/usr/bin/env python3
"""Atomic release deployment, SQLite hot backup, health probe, and auto-rollback CLI for site/server."""

from __future__ import annotations

import argparse
import dataclasses
import fnmatch
import os
import re
import shlex
from shlex import quote as shlex_quote
import shutil
import stat
import subprocess
import sys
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


def _strip_nginx_comments(nginx_text: str) -> str:
    """Strip `#` comments at Nginx token boundaries (`ngx_conf_file.c`) while preserving quoted literals and URL fragments."""
    buf: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    in_comment = False
    at_token_start = True
    for ch in nginx_text:
        if in_comment:
            if ch == "\n":
                in_comment = False
                at_token_start = True
                buf.append("\n")
            continue
        if escaped:
            buf.append(ch)
            escaped = False
            at_token_start = False
            continue
        if ch == "\\" and (in_single or in_double):
            buf.append(ch)
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            at_token_start = False
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            at_token_start = False
            continue
        if not in_single and not in_double:
            if ch == "#" and at_token_start:
                in_comment = True
                continue
            buf.append(ch)
            at_token_start = ch.isspace() or ch in {";", "{", "}"}
        else:
            buf.append(ch)
    return "".join(buf)


def _extract_nginx_location_blocks(
    clean_nginx: str,
) -> list[tuple[str, int, str]]:
    """Extract `(normalized_header, start_offset, top_level_directives)` for each `location ... { ... }` block."""
    blocks: list[tuple[str, int, str]] = []
    loc_re = re.compile(r"(?:^|[;{}])\s*(location\s+[^{;]+?)\s*\{", re.MULTILINE)
    pos = 0
    while True:
        match = loc_re.search(clean_nginx, pos)
        if match is None:
            break
        header = " ".join(match.group(1).split())
        brace_open = clean_nginx.find("{", match.start(1))
        depth = 1
        idx = brace_open + 1
        top_level_chars: list[str] = []
        in_single = False
        in_double = False
        escaped = False
        while idx < len(clean_nginx) and depth > 0:
            ch = clean_nginx[idx]
            if escaped:
                if depth == 1:
                    top_level_chars.append(ch)
                escaped = False
                idx += 1
                continue
            if ch == "\\" and (in_single or in_double):
                if depth == 1:
                    top_level_chars.append(ch)
                escaped = True
                idx += 1
                continue
            if ch == "'" and not in_double:
                in_single = not in_single
            elif ch == '"' and not in_single:
                in_double = not in_double
            elif not in_single and not in_double:
                if ch == "{":
                    depth += 1
                    idx += 1
                    continue
                if ch == "}":
                    depth -= 1
                    idx += 1
                    continue
            if depth == 1:
                top_level_chars.append(ch)
            idx += 1
        if depth == 0:
            blocks.append((header, match.start(1), "".join(top_level_chars)))
        pos = brace_open + 1
    return blocks


def _split_nginx_top_statements(top_body: str) -> list[str]:
    """Split semicolon-terminated statements outside single/double quotes."""
    statements: list[str] = []
    cur: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    for ch in top_body:
        if escaped:
            cur.append(ch)
            escaped = False
            continue
        if ch == "\\" and (in_single or in_double):
            cur.append(ch)
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            cur.append(ch)
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            cur.append(ch)
            continue
        if ch == ";" and not in_single and not in_double:
            norm = " ".join("".join(cur).split())
            if norm:
                statements.append(norm)
            cur = []
            continue
        cur.append(ch)
    return statements


def _has_collect_access_log_off(nginx_text: str) -> bool:
    """Verify both exact `/api/analytics/collect/` and `/api/analytics/collect` blocks disable access_log and error_log."""
    cleaned = _strip_nginx_comments(nginx_text)
    blocks = _extract_nginx_location_blocks(cleaned)
    api_offsets = [
        offset
        for header, offset, _ in blocks
        if header == "location ^~ /api/"
    ]
    required_headers = {
        "location = /api/analytics/collect/",
        "location = /api/analytics/collect",
    }
    matched_headers: set[str] = set()
    for header, offset, top_body in blocks:
        if header not in required_headers:
            continue
        if api_offsets and offset >= min(api_offsets):
            continue
        statements = _split_nginx_top_statements(top_body)
        access_stmts = [
            s for s in statements if s == "access_log" or s.startswith("access_log ")
        ]
        error_stmts = [
            s for s in statements if s == "error_log" or s.startswith("error_log ")
        ]
        if (
            access_stmts
            and all(s == "access_log off" for s in access_stmts)
            and error_stmts
            and all(s == "error_log /dev/null emerg" for s in error_stmts)
        ):
            matched_headers.add(header)
    return matched_headers == required_headers


def _extract_nginx_server_blocks(clean_nginx: str) -> list[str]:
    """Extract raw body of each `server { ... }` block in comment-stripped Nginx config."""
    servers: list[str] = []
    srv_re = re.compile(r"(?:^|[;{}])\s*(server)\s*\{", re.MULTILINE)
    pos = 0
    while True:
        match = srv_re.search(clean_nginx, pos)
        if match is None:
            break
        brace_open = clean_nginx.find("{", match.start(1))
        depth = 1
        idx = brace_open + 1
        in_single = False
        in_double = False
        escaped = False
        while idx < len(clean_nginx) and depth > 0:
            ch = clean_nginx[idx]
            if escaped:
                escaped = False
                idx += 1
                continue
            if ch == "\\" and (in_single or in_double):
                escaped = True
                idx += 1
                continue
            if ch == "'" and not in_double:
                in_single = not in_single
            elif ch == '"' and not in_single:
                in_double = not in_double
            elif not in_single and not in_double:
                if ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
            idx += 1
        if depth == 0:
            servers.append(clean_nginx[brace_open + 1 : idx - 1])
        pos = brace_open + 1
    return servers


MAX_NGINX_INCLUDE_DEPTH = 16


class _NginxIncludeExpandError(RuntimeError):
    """Raised when an Nginx `include` directive cannot be safely expanded within depth/section bounds."""


_POSIX_BRACKET_CLASS_RE = re.compile(r"\[:|\[\.|\[=|\[\^")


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
            candidate_file = match.group(1).strip()
            if not candidate_file or candidate_file in sections:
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


def _normalize_posix_path_parts(raw_path: str) -> tuple[str, ...]:
    norm = str(PurePosixPath(raw_path))
    return tuple(part for part in norm.split("/") if part and part != ".")


def _nginx_glob_matches(candidate_path: str, full_pattern: str) -> bool:
    """Match `candidate_path` against `full_pattern` with POSIX `glob(3)` / Nginx `ngx_read_glob` semantics."""
    if _POSIX_BRACKET_CLASS_RE.search(full_pattern) is not None:
        raise _NginxIncludeExpandError(
            f"Unsupported POSIX character class in Nginx include pattern: {full_pattern!r}."
        )
    cand_parts = _normalize_posix_path_parts(candidate_path)
    pat_parts = _normalize_posix_path_parts(full_pattern)
    if len(cand_parts) != len(pat_parts):
        return False
    for seg, pat in zip(cand_parts, pat_parts):
        if seg.startswith(".") and not pat.startswith("."):
            return False
        if not fnmatch.fnmatchcase(seg, pat):
            return False
    return True


def _unquote_nginx_token(token: str) -> str:
    if len(token) >= 2 and token[0] == token[-1] and token[0] in {"'", '"'}:
        quote = token[0]
        inner = token[1:-1]
        out: list[str] = []
        escaped = False
        for ch in inner:
            if escaped:
                out.append(ch)
                escaped = False
                continue
            if ch == "\\":
                escaped = True
                continue
            if ch == quote:
                break
            out.append(ch)
        return "".join(out)
    return token


def _expand_nginx_section_includes(
    raw_text: str,
    sections: Mapping[str, str],
    *,
    base_dir: Path,
    visited: set[str] | None = None,
    allow_includes: bool = True,
    depth: int = 0,
) -> str:
    """Quote-aware lexical scanner expanding all `include <pattern>;` directives fail-closed."""
    cleaned = _strip_nginx_comments(raw_text)

    out: list[str] = []
    n = len(cleaned)
    idx = 0
    at_stmt_start = True
    in_single = False
    in_double = False
    escaped = False

    while idx < n:
        ch = cleaned[idx]
        if escaped:
            out.append(ch)
            escaped = False
            idx += 1
            continue
        if ch == "\\" and (in_single or in_double):
            out.append(ch)
            escaped = True
            idx += 1
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            at_stmt_start = False
            out.append(ch)
            idx += 1
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            at_stmt_start = False
            out.append(ch)
            idx += 1
            continue

        if not in_single and not in_double:
            if ch.isspace():
                out.append(ch)
                idx += 1
                continue
            if ch in {";", "{", "}"}:
                at_stmt_start = True
                out.append(ch)
                idx += 1
                continue

            if at_stmt_start and cleaned.startswith("include", idx):
                after_kw = idx + len("include")
                if after_kw < n and cleaned[after_kw].isspace():
                    if not allow_includes:
                        raise _NginxIncludeExpandError(
                            "Unexpanded Nginx `include` directive present without `# configuration file` sections."
                        )
                    arg_idx = after_kw
                    while arg_idx < n and cleaned[arg_idx].isspace():
                        arg_idx += 1
                    tok_start = arg_idx
                    if arg_idx < n and cleaned[arg_idx] in {"'", '"'}:
                        q_char = cleaned[arg_idx]
                        arg_idx += 1
                        q_esc = False
                        while arg_idx < n:
                            c2 = cleaned[arg_idx]
                            if q_esc:
                                q_esc = False
                                arg_idx += 1
                                continue
                            if c2 == "\\":
                                q_esc = True
                                arg_idx += 1
                                continue
                            if c2 == q_char:
                                arg_idx += 1
                                break
                            arg_idx += 1
                        else:
                            raise _NginxIncludeExpandError(
                                "Unterminated quoted path in Nginx include directive."
                            )
                        raw_tok = cleaned[tok_start:arg_idx]
                    else:
                        while (
                            arg_idx < n
                            and not cleaned[arg_idx].isspace()
                            and cleaned[arg_idx] not in {";", "{", "}"}
                        ):
                            arg_idx += 1
                        raw_tok = cleaned[tok_start:arg_idx]

                    semi_idx = arg_idx
                    while semi_idx < n and cleaned[semi_idx].isspace():
                        semi_idx += 1
                    if not raw_tok or semi_idx >= n or cleaned[semi_idx] != ";":
                        raise _NginxIncludeExpandError(
                            "Malformed Nginx include directive."
                        )
                    if depth >= MAX_NGINX_INCLUDE_DEPTH:
                        raise _NginxIncludeExpandError(
                            f"Nginx include nesting exceeded {MAX_NGINX_INCLUDE_DEPTH} levels."
                        )

                    raw_pattern = _unquote_nginx_token(raw_tok).strip()
                    if not raw_pattern:
                        raise _NginxIncludeExpandError(
                            "Empty path in Nginx include directive."
                        )
                    full_pattern = (
                        raw_pattern
                        if raw_pattern.startswith("/")
                        else str(base_dir / raw_pattern)
                    )
                    if _has_glob_magic(full_pattern):
                        matched_paths = [
                            path
                            for path in sections
                            if _nginx_glob_matches(path, full_pattern)
                        ]
                    else:
                        norm_target = str(PurePosixPath(full_pattern))
                        matched_paths = [
                            path
                            for path in sections
                            if str(PurePosixPath(path)) == norm_target
                        ]
                        if not matched_paths:
                            raise _NginxIncludeExpandError(
                                f"Included Nginx file {full_pattern!r} missing from `nginx -T` dump."
                            )

                    for matched_path in matched_paths:
                        if visited is not None:
                            visited.add(matched_path)
                        out.append(
                            _expand_nginx_section_includes(
                                sections[matched_path],
                                sections,
                                base_dir=base_dir,
                                visited=visited,
                                allow_includes=True,
                                depth=depth + 1,
                            )
                        )
                        out.append("\n")
                    at_stmt_start = True
                    idx = semi_idx + 1
                    continue

            at_stmt_start = False

        out.append(ch)
        idx += 1

    return "".join(out)


def _has_active_server_collect_log_redaction(merged_nginx_text: str) -> bool:
    """Verify every API-serving `server { ... }` block in `nginx -T` enforces collect log suppression."""
    try:
        first_file, sections = _parse_nginx_dump_sections(merged_nginx_text)
        if first_file is not None and first_file in sections:
            visited: set[str] = {first_file}
            cleaned = _expand_nginx_section_includes(
                sections[first_file],
                sections,
                base_dir=Path(first_file).parent,
                visited=visited,
                allow_includes=True,
            )
            if visited != set(sections.keys()):
                return False
        else:
            cleaned = _expand_nginx_section_includes(
                merged_nginx_text,
                {},
                base_dir=Path("/etc/nginx"),
                allow_includes=False,
            )
    except _NginxIncludeExpandError:
        return False
    server_bodies = _extract_nginx_server_blocks(cleaned)
    if not server_bodies:
        return _has_collect_access_log_off(cleaned)
    api_servers = [
        body
        for body in server_bodies
        if any(
            hdr == "location ^~ /api/" or hdr.startswith("location /api")
            for hdr, _, _ in _extract_nginx_location_blocks(body)
        )
    ]
    if not api_servers:
        api_servers = [
            body for body in server_bodies if _has_collect_access_log_off(body)
        ]
    return bool(api_servers) and all(
        _has_collect_access_log_off(body) for body in api_servers
    )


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
        bound_analytics_manage = _render_analytics_manage_script(cfg)
        prior_analytics_manage = _snapshot_analytics_manage_bytes(cfg.app_root)
        runtime_env, sqlite_path, cache_path, mail_path = build_runtime_env(
            parsed_env, var_dir=cfg.var_dir, app_root=cfg.app_root
        )
        run_user, owner_ids = prepare_var_dirs(
            cfg.var_dir, sqlite_path=sqlite_path, cache_path=cache_path, email_file_path=mail_path, service_user=cfg.service_user
        )
        helper_py = _install_sqlite_ops_helper(cfg.app_root)
        _install_gunicorn_conf_helper(cfg.app_root)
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
            cfg.var_dir, sqlite_path=sqlite_path, cache_path=cache_path, email_file_path=mail_path, service_user=cfg.service_user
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
        bound_analytics_manage = _render_analytics_manage_script(cfg)
        prior_analytics_manage = _snapshot_analytics_manage_bytes(cfg.app_root)
        _install_gunicorn_conf_helper(cfg.app_root)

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
