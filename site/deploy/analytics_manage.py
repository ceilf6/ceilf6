#!/usr/bin/python3
"""Production wrapper for analytics management commands (`analytics_inspect` / `analytics_rollup`).

Acquires `/var/lock/wangjinghong-server-deploy.lock` via `fcntl.flock`, refuses execution while
`/opt/wangjinghong/shared/.maintenance` is active, and invokes `systemd-run --wait --pipe --collect`
with the exact `User`, `Group`, `WorkingDirectory`, `Environment`, `EnvironmentFile`, `UMask`,
`NoNewPrivileges`, and `PrivateTmp` properties of `wangjinghong-api.service`.
"""

from __future__ import annotations

import contextlib
import datetime
import fcntl
import grp
import os
import pwd
import re
import subprocess
import sys
import time
import uuid
from collections.abc import Iterator, Mapping, Sequence
from pathlib import Path

INSTALLED_PRODUCTION_WRAPPER = False
DEFAULT_APP_ROOT = Path("/opt/wangjinghong")
DEFAULT_VAR_DIR = Path("/var/lib/wangjinghong")
DEFAULT_LOCK_FILE = Path("/var/lock/wangjinghong-server-deploy.lock")
DEFAULT_ENV_FILE = Path("/etc/wangjinghong/server.env")
DEFAULT_SERVICE_USER = "www-data"
DEFAULT_SERVICE_GROUP = "www-data"
DEFAULT_SYSTEMD_RUN = "systemd-run"
SYSTEMD_RUN_DESCRIPTION = "wangjinghong analytics management command"
DEFAULT_LOCK_TIMEOUT_SEC = 60.0
LOCK_POLL_INTERVAL_SEC = 0.05
SAFE_SERVICE_ACCOUNT_RE = re.compile(r"^[a-z_][a-z0-9_-]*[$]?$")

ALLOWED_SUBCOMMANDS = frozenset({"analytics_inspect", "analytics_rollup"})


def _build_unit_environments(
    app_root: Path, var_dir: Path
) -> tuple[str, ...]:
    return (
        "DJANGO_DOTENV_PATH=/dev/null",
        "DJANGO_DEBUG=false",
        f"WANGJINGHONG_MAINTENANCE_FILE={app_root / 'shared' / '.maintenance'}",
        f"SQLITE_PATH={var_dir / 'db.sqlite3'}",
        f"DJANGO_CACHE_PATH={var_dir / 'cache'}",
        f"EMAIL_FILE_PATH={var_dir / 'mail'}",
    )


API_UNIT_ENVIRONMENTS: tuple[str, ...] = _build_unit_environments(
    DEFAULT_APP_ROOT, DEFAULT_VAR_DIR
)


class AnalyticsManageError(RuntimeError):
    """Raised when lock acquisition, maintenance check, or argument validation fails."""


def resolve_service_identity(service_user: str) -> tuple[str, str]:
    """Validate non-root service account and resolve `(user, primary_group)`."""
    cleaned = service_user.strip()
    if (
        not cleaned
        or cleaned in {"root", "0"}
        or not SAFE_SERVICE_ACCOUNT_RE.fullmatch(cleaned)
    ):
        raise AnalyticsManageError(
            f"Invalid or privileged service_user {service_user!r}; must be a non-root system account."
        )
    try:
        pw_entry = pwd.getpwnam(cleaned)
    except KeyError:
        return cleaned, cleaned
    if pw_entry.pw_uid == 0:
        raise AnalyticsManageError(
            f"Refusing to run analytics-manage as UID 0 account {cleaned!r}."
        )
    try:
        gr_name = grp.getgrgid(pw_entry.pw_gid).gr_name
    except KeyError:
        gr_name = str(pw_entry.pw_gid)
    if gr_name in {"root", "0"} or pw_entry.pw_gid == 0:
        raise AnalyticsManageError(
            f"Refusing to run analytics-manage with GID 0 group for account {cleaned!r}."
        )
    return cleaned, gr_name


def render_bound_script(
    *,
    app_root: Path,
    var_dir: Path,
    lock_file: Path,
    env_file: Path,
    service_user: str = DEFAULT_SERVICE_USER,
) -> str:
    """Render an installed copy of this wrapper with `DEFAULT_*` bound to active `DeployConfig`."""
    bound_user, bound_group = resolve_service_identity(service_user)
    source_text = Path(__file__).resolve().read_text(encoding="utf-8")
    path_replacements = {
        "DEFAULT_APP_ROOT": str(app_root.resolve()),
        "DEFAULT_VAR_DIR": str(var_dir.resolve()),
        "DEFAULT_LOCK_FILE": str(lock_file.resolve()),
        "DEFAULT_ENV_FILE": str(env_file.resolve()),
    }
    for const_name, resolved_path in path_replacements.items():
        pattern = rf"^{const_name}\s*=\s*Path\([^\n]+\)$"
        updated, count = re.subn(
            pattern,
            lambda _m, name=const_name, val=resolved_path: f"{name} = Path({val!r})",
            source_text,
            flags=re.MULTILINE,
        )
        if count != 1:
            raise AnalyticsManageError(
                f"Failed to bind {const_name} when installing analytics-manage (matched {count})."
            )
        source_text = updated

    str_replacements = {
        "DEFAULT_SERVICE_USER": bound_user,
        "DEFAULT_SERVICE_GROUP": bound_group,
    }
    for const_name, str_val in str_replacements.items():
        pattern = rf"^{const_name}\s*=\s*['\"][^\n]*['\"]$"
        updated, count = re.subn(
            pattern,
            lambda _m, name=const_name, val=str_val: f"{name} = {val!r}",
            source_text,
            flags=re.MULTILINE,
        )
        if count != 1:
            raise AnalyticsManageError(
                f"Failed to bind {const_name} when installing analytics-manage (matched {count})."
            )
        source_text = updated

    source_text, flag_count = re.subn(
        r"^INSTALLED_PRODUCTION_WRAPPER\s*=\s*False$",
        "INSTALLED_PRODUCTION_WRAPPER = True",
        source_text,
        flags=re.MULTILINE,
    )
    if flag_count != 1:
        raise AnalyticsManageError(
            f"Failed to bind INSTALLED_PRODUCTION_WRAPPER when installing analytics-manage (matched {flag_count})."
        )
    return source_text


_PATH_OVERRIDE_KEYS: tuple[str, ...] = (
    "ANALYTICS_MANAGE_APP_ROOT",
    "ANALYTICS_MANAGE_VAR_DIR",
    "ANALYTICS_MANAGE_LOCK_FILE",
    "ANALYTICS_MANAGE_ENV_FILE",
)
_EXEC_OVERRIDE_KEYS: tuple[str, ...] = (
    "ANALYTICS_MANAGE_SYSTEMD_RUN",
    "ANALYTICS_MANAGE_LOCK_TIMEOUT_SEC",
)


def _validate_override_policy(source: Mapping[str, str]) -> None:
    """Reject path overrides unconditionally on installed production wrappers; require explicit sandbox flag for exec overrides."""
    if not INSTALLED_PRODUCTION_WRAPPER:
        return
    active_path_overrides = [
        key for key in _PATH_OVERRIDE_KEYS if source.get(key, "").strip()
    ]
    if active_path_overrides:
        raise AnalyticsManageError(
            f"Path override(s) {', '.join(active_path_overrides)} are forbidden on installed analytics-manage wrapper."
        )
    active_exec_overrides = [
        key for key in _EXEC_OVERRIDE_KEYS if source.get(key, "").strip()
    ]
    if (
        active_exec_overrides
        and source.get("ANALYTICS_MANAGE_SANDBOX_MODE", "").strip() != "1"
    ):
        raise AnalyticsManageError(
            f"Override(s) {', '.join(active_exec_overrides)} require ANALYTICS_MANAGE_SANDBOX_MODE=1 on installed analytics-manage wrapper."
        )


def _resolve_overrides(
    env: Mapping[str, str] | None = None,
) -> tuple[Path, Path, Path, Path, str]:
    source = os.environ if env is None else env
    _validate_override_policy(source)
    raw_app_root = (
        ""
        if INSTALLED_PRODUCTION_WRAPPER
        else source.get("ANALYTICS_MANAGE_APP_ROOT", "").strip()
    )
    raw_var_dir = (
        ""
        if INSTALLED_PRODUCTION_WRAPPER
        else source.get("ANALYTICS_MANAGE_VAR_DIR", "").strip()
    )
    raw_lock_file = (
        ""
        if INSTALLED_PRODUCTION_WRAPPER
        else source.get("ANALYTICS_MANAGE_LOCK_FILE", "").strip()
    )
    raw_env_file = (
        ""
        if INSTALLED_PRODUCTION_WRAPPER
        else source.get("ANALYTICS_MANAGE_ENV_FILE", "").strip()
    )
    raw_systemd_run = source.get("ANALYTICS_MANAGE_SYSTEMD_RUN", "").strip()

    app_root = Path(raw_app_root) if raw_app_root else DEFAULT_APP_ROOT
    var_dir = Path(raw_var_dir) if raw_var_dir else DEFAULT_VAR_DIR
    lock_file = Path(raw_lock_file) if raw_lock_file else DEFAULT_LOCK_FILE
    env_file = Path(raw_env_file) if raw_env_file else DEFAULT_ENV_FILE
    systemd_run = raw_systemd_run if raw_systemd_run else DEFAULT_SYSTEMD_RUN
    return app_root, var_dir, lock_file, env_file, systemd_run


_ISO_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_RETAIN_DAYS_RE = re.compile(r"^[1-9]\d{0,4}$")


def _validate_canonical_uuid_silent(raw_value: str) -> str:
    cleaned = raw_value.strip()
    if not cleaned or len(cleaned) > 64:
        raise AnalyticsManageError("Invalid visitor UUID format.")
    try:
        return str(uuid.UUID(cleaned))
    except (ValueError, AttributeError, TypeError):
        raise AnalyticsManageError("Invalid visitor UUID format.") from None


def _validate_iso_day_silent(raw_value: str) -> str:
    cleaned = raw_value.strip()
    if not _ISO_DAY_RE.fullmatch(cleaned):
        raise AnalyticsManageError("Invalid --day value; expected YYYY-MM-DD.")
    try:
        datetime.date.fromisoformat(cleaned)
    except ValueError:
        raise AnalyticsManageError(
            "Invalid --day value; expected YYYY-MM-DD."
        ) from None
    return cleaned


def _sanitize_subcommand_args(
    subcommand: str, subcommand_args: Sequence[str]
) -> tuple[list[str], bytes | None]:
    """Enforce strict argument allowlists and route `--vid` via stdin so raw UUIDs never enter journald."""
    raw_list = list(subcommand_args)

    if subcommand == "analytics_rollup":
        sanitized_rollup: list[str] = []
        saw_retain = False
        idx = 0
        while idx < len(raw_list):
            token = raw_list[idx]
            if token == "--retain-days":
                if saw_retain or idx + 1 >= len(raw_list):
                    raise AnalyticsManageError(
                        "Invalid or duplicate --retain-days option for analytics_rollup."
                    )
                val = raw_list[idx + 1].strip()
                if not _RETAIN_DAYS_RE.fullmatch(val):
                    raise AnalyticsManageError(
                        "Invalid --retain-days value; expected positive integer."
                    )
                saw_retain = True
                sanitized_rollup.extend(["--retain-days", val])
                idx += 2
                continue
            if token.startswith("--retain-days="):
                if saw_retain:
                    raise AnalyticsManageError(
                        "Duplicate --retain-days option for analytics_rollup."
                    )
                val = token.split("=", 1)[1].strip()
                if not _RETAIN_DAYS_RE.fullmatch(val):
                    raise AnalyticsManageError(
                        "Invalid --retain-days value; expected positive integer."
                    )
                saw_retain = True
                sanitized_rollup.extend(["--retain-days", val])
                idx += 1
                continue
            raise AnalyticsManageError(
                "Unsupported or malformed argument for analytics_rollup."
            )
        return sanitized_rollup, None

    if subcommand != "analytics_inspect":
        raise AnalyticsManageError("Unsupported analytics subcommand.")

    sanitized: list[str] = []
    vid_value: str | None = None
    inspect_mode: str | None = None
    day_clean: str | None = None
    raw_day_clean: str | None = None
    saw_all = False
    idx = 0
    while idx < len(raw_list):
        token = raw_list[idx]
        if token == "--vid":
            if inspect_mode is not None:
                raise AnalyticsManageError(
                    "Conflicting or duplicate inspection mode options."
                )
            if idx + 1 >= len(raw_list):
                raise AnalyticsManageError("--vid requires a UUID value.")
            vid_value = _validate_canonical_uuid_silent(raw_list[idx + 1])
            inspect_mode = "vid"
            sanitized.append("--vid-stdin")
            idx += 2
            continue
        if token.startswith("--vid="):
            if inspect_mode is not None:
                raise AnalyticsManageError(
                    "Conflicting or duplicate inspection mode options."
                )
            vid_value = _validate_canonical_uuid_silent(token.split("=", 1)[1])
            inspect_mode = "vid"
            sanitized.append("--vid-stdin")
            idx += 1
            continue
        if token == "--vid-stdin":
            if inspect_mode is not None:
                raise AnalyticsManageError(
                    "Conflicting or duplicate inspection mode options."
                )
            inspect_mode = "vid"
            sanitized.append("--vid-stdin")
            idx += 1
            continue
        if token == "--summary":
            if inspect_mode is not None:
                raise AnalyticsManageError(
                    "Conflicting or duplicate inspection mode options."
                )
            inspect_mode = "summary"
            sanitized.append("--summary")
            idx += 1
            continue
        if token == "--rollup":
            if inspect_mode is not None:
                raise AnalyticsManageError(
                    "Conflicting or duplicate inspection mode options."
                )
            inspect_mode = "rollup"
            sanitized.append("--rollup")
            idx += 1
            continue
        if token == "--raw-day":
            if inspect_mode is not None or idx + 1 >= len(raw_list):
                raise AnalyticsManageError(
                    "Invalid, conflicting, or duplicate --raw-day option."
                )
            raw_day_clean = _validate_iso_day_silent(raw_list[idx + 1])
            inspect_mode = "raw_day"
            sanitized.extend(["--raw-day", raw_day_clean])
            idx += 2
            continue
        if token.startswith("--raw-day="):
            if inspect_mode is not None:
                raise AnalyticsManageError(
                    "Conflicting or duplicate --raw-day option."
                )
            raw_day_clean = _validate_iso_day_silent(token.split("=", 1)[1])
            inspect_mode = "raw_day"
            sanitized.extend(["--raw-day", raw_day_clean])
            idx += 1
            continue
        if token == "--day":
            if day_clean is not None or idx + 1 >= len(raw_list):
                raise AnalyticsManageError(
                    "Missing or duplicate --day option."
                )
            day_clean = _validate_iso_day_silent(raw_list[idx + 1])
            sanitized.extend(["--day", day_clean])
            idx += 2
            continue
        if token.startswith("--day="):
            if day_clean is not None:
                raise AnalyticsManageError("Duplicate --day option.")
            day_clean = _validate_iso_day_silent(token.split("=", 1)[1])
            sanitized.extend(["--day", day_clean])
            idx += 1
            continue
        if token == "--all":
            if saw_all:
                raise AnalyticsManageError("Duplicate --all option.")
            saw_all = True
            sanitized.append("--all")
            idx += 1
            continue
        # Reject `--vid-stdin=<uuid>`, `--vid-s=<uuid>`, positional UUIDs, or unknown flags WITHOUT echoing token!
        raise AnalyticsManageError(
            "Unsupported or malformed option for analytics_inspect."
        )

    if inspect_mode is None:
        raise AnalyticsManageError(
            "analytics_inspect requires one of --vid, --vid-stdin, --summary, --rollup, or --raw-day."
        )
    if saw_all and inspect_mode != "summary":
        raise AnalyticsManageError(
            "analytics_inspect --all is only valid with --summary."
        )
    if inspect_mode == "summary":
        if saw_all and day_clean is not None:
            raise AnalyticsManageError(
                "analytics_inspect --summary cannot combine --all with --day."
            )
        if not saw_all and day_clean is None:
            raise AnalyticsManageError(
                "analytics_inspect --summary requires --day YYYY-MM-DD or --all."
            )
    if inspect_mode == "raw_day" and day_clean is not None:
        raise AnalyticsManageError(
            "analytics_inspect --raw-day cannot be combined with --day."
        )

    stdin_bytes = (
        f"{vid_value}\n".encode("utf-8") if vid_value is not None else None
    )
    return sanitized, stdin_bytes


def prepare_systemd_run(
    subcommand: str,
    subcommand_args: Sequence[str] = (),
    *,
    env: Mapping[str, str] | None = None,
) -> tuple[list[str], bytes | None]:
    """Build deterministic `systemd-run` argv (with redacted description/stdin) matching `wangjinghong-api.service`."""
    if subcommand not in ALLOWED_SUBCOMMANDS:
        raise AnalyticsManageError(
            f"Unsupported subcommand {subcommand!r}; allowed: {', '.join(sorted(ALLOWED_SUBCOMMANDS))}."
        )
    bound_user, _ = resolve_service_identity(DEFAULT_SERVICE_USER)
    if DEFAULT_SERVICE_GROUP in {"root", "0"} or not DEFAULT_SERVICE_GROUP.strip():
        raise AnalyticsManageError(
            f"Invalid or privileged service group {DEFAULT_SERVICE_GROUP!r}."
        )
    sanitized_args, stdin_bytes = _sanitize_subcommand_args(
        subcommand, subcommand_args
    )
    app_root, var_dir, _, env_file, systemd_run = _resolve_overrides(env)
    workdir = app_root / "current" / "server"
    python_bin = app_root / "shared" / "venv" / "bin" / "python"

    cmd: list[str] = [
        systemd_run,
        "--wait",
        "--pipe",
        "--collect",
        f"--description={SYSTEMD_RUN_DESCRIPTION}",
        f"--property=User={bound_user}",
        f"--property=Group={DEFAULT_SERVICE_GROUP}",
        f"--property=WorkingDirectory={workdir}",
    ]
    for env_entry in _build_unit_environments(app_root, var_dir):
        cmd.append(f"--property=Environment={env_entry}")
    cmd.extend(
        [
            f"--property=EnvironmentFile={env_file}",
            "--property=UMask=0027",
            "--property=NoNewPrivileges=true",
            "--property=PrivateTmp=true",
            "--",
            str(python_bin),
            "manage.py",
            subcommand,
            *sanitized_args,
        ]
    )
    return cmd, stdin_bytes


def build_systemd_run_command(
    subcommand: str,
    subcommand_args: Sequence[str] = (),
    *,
    env: Mapping[str, str] | None = None,
) -> list[str]:
    """Build deterministic `systemd-run` argv matching `wangjinghong-api.service`."""
    cmd, _ = prepare_systemd_run(subcommand, subcommand_args, env=env)
    return cmd


@contextlib.contextmanager
def acquire_deploy_lock(
    lock_file: Path, *, timeout_sec: float = DEFAULT_LOCK_TIMEOUT_SEC
) -> Iterator[None]:
    """Acquire exclusive `fcntl.flock` on `lock_file` within `timeout_sec` seconds."""
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_file), os.O_CREAT | os.O_RDWR, 0o600)
    acquired = False
    deadline = time.monotonic() + max(0.0, float(timeout_sec))
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise AnalyticsManageError(
                        f"Timed out waiting {timeout_sec}s for deploy lock {lock_file}."
                    ) from None
                time.sleep(LOCK_POLL_INTERVAL_SEC)
        yield
    finally:
        if acquired:
            with contextlib.suppress(OSError):
                fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def main(
    argv: Sequence[str] | None = None,
    *,
    env: Mapping[str, str] | None = None,
    lock_timeout_sec: float = DEFAULT_LOCK_TIMEOUT_SEC,
) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] not in ALLOWED_SUBCOMMANDS:
        allowed = ", ".join(sorted(ALLOWED_SUBCOMMANDS))
        print(
            f"usage: analytics-manage <{allowed}> [args...]",
            file=sys.stderr,
        )
        return 2

    subcommand = args[0]
    subcommand_args = args[1:]
    source_env = os.environ if env is None else env
    try:
        _validate_override_policy(source_env)
    except AnalyticsManageError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    active_overrides = [
        key
        for key in (
            *_PATH_OVERRIDE_KEYS,
            *_EXEC_OVERRIDE_KEYS,
            "ANALYTICS_MANAGE_SANDBOX_MODE",
        )
        if source_env.get(key, "").strip()
    ]
    if active_overrides:
        print(
            f"warning: sandbox override variable(s) active: {', '.join(active_overrides)}",
            file=sys.stderr,
        )
    app_root, _, lock_file, _, _ = _resolve_overrides(env)
    maintenance_file = app_root / "shared" / ".maintenance"

    effective_timeout = lock_timeout_sec
    raw_timeout = source_env.get("ANALYTICS_MANAGE_LOCK_TIMEOUT_SEC", "").strip()
    if raw_timeout:
        try:
            effective_timeout = float(raw_timeout)
        except ValueError:
            print(
                f"error: Invalid ANALYTICS_MANAGE_LOCK_TIMEOUT_SEC={raw_timeout!r}",
                file=sys.stderr,
            )
            return 2

    try:
        cmd, stdin_bytes = prepare_systemd_run(
            subcommand, subcommand_args, env=env
        )
        with acquire_deploy_lock(lock_file, timeout_sec=effective_timeout):
            if maintenance_file.exists() or maintenance_file.is_symlink():
                raise AnalyticsManageError(
                    f"Refusing to run {subcommand} while maintenance barrier exists at {maintenance_file}."
                )
            completed = subprocess.run(cmd, input=stdin_bytes, check=False)
            return int(completed.returncode)
    except (AnalyticsManageError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
