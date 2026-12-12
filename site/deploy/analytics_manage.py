#!/usr/bin/python3
"""Production wrapper for analytics management commands (`analytics_inspect` / `analytics_rollup`).

Acquires `/var/lock/wangjinghong-server-deploy.lock` via `fcntl.flock`, refuses execution while
`/opt/wangjinghong/shared/.maintenance` is active, and invokes `systemd-run --wait --pipe --collect`
with the exact `User`, `Group`, `WorkingDirectory`, `Environment`, `EnvironmentFile`, `UMask`,
`NoNewPrivileges`, and `PrivateTmp` properties of `wangjinghong-api.service`.
"""

from __future__ import annotations

import contextlib
import fcntl
import os
import subprocess
import sys
import time
from collections.abc import Iterator, Mapping, Sequence
from pathlib import Path

DEFAULT_APP_ROOT = Path("/opt/wangjinghong")
DEFAULT_LOCK_FILE = Path("/var/lock/wangjinghong-server-deploy.lock")
DEFAULT_ENV_FILE = Path("/etc/wangjinghong/server.env")
DEFAULT_SYSTEMD_RUN = "systemd-run"
DEFAULT_LOCK_TIMEOUT_SEC = 60.0
LOCK_POLL_INTERVAL_SEC = 0.05

ALLOWED_SUBCOMMANDS = frozenset({"analytics_inspect", "analytics_rollup"})

API_UNIT_ENVIRONMENTS: tuple[str, ...] = (
    "DJANGO_DOTENV_PATH=/dev/null",
    "DJANGO_DEBUG=false",
    "WANGJINGHONG_MAINTENANCE_FILE=/opt/wangjinghong/shared/.maintenance",
    "SQLITE_PATH=/var/lib/wangjinghong/db.sqlite3",
    "DJANGO_CACHE_PATH=/var/lib/wangjinghong/cache",
    "EMAIL_FILE_PATH=/var/lib/wangjinghong/mail",
)


class AnalyticsManageError(RuntimeError):
    """Raised when lock acquisition, maintenance check, or argument validation fails."""


def _resolve_overrides(
    env: Mapping[str, str] | None = None,
) -> tuple[Path, Path, Path, str]:
    source = os.environ if env is None else env
    raw_app_root = source.get("ANALYTICS_MANAGE_APP_ROOT", "").strip()
    raw_lock_file = source.get("ANALYTICS_MANAGE_LOCK_FILE", "").strip()
    raw_env_file = source.get("ANALYTICS_MANAGE_ENV_FILE", "").strip()
    raw_systemd_run = source.get("ANALYTICS_MANAGE_SYSTEMD_RUN", "").strip()

    app_root = Path(raw_app_root) if raw_app_root else DEFAULT_APP_ROOT
    lock_file = Path(raw_lock_file) if raw_lock_file else DEFAULT_LOCK_FILE
    env_file = Path(raw_env_file) if raw_env_file else DEFAULT_ENV_FILE
    systemd_run = raw_systemd_run if raw_systemd_run else DEFAULT_SYSTEMD_RUN
    return app_root, lock_file, env_file, systemd_run


def build_systemd_run_command(
    subcommand: str,
    subcommand_args: Sequence[str] = (),
    *,
    env: Mapping[str, str] | None = None,
) -> list[str]:
    """Build deterministic `systemd-run` argv matching `wangjinghong-api.service`."""
    if subcommand not in ALLOWED_SUBCOMMANDS:
        raise AnalyticsManageError(
            f"Unsupported subcommand {subcommand!r}; allowed: {', '.join(sorted(ALLOWED_SUBCOMMANDS))}."
        )
    app_root, _, env_file, systemd_run = _resolve_overrides(env)
    workdir = app_root / "current" / "server"
    python_bin = app_root / "shared" / "venv" / "bin" / "python"

    cmd: list[str] = [
        systemd_run,
        "--wait",
        "--pipe",
        "--collect",
        "--property=User=www-data",
        "--property=Group=www-data",
        f"--property=WorkingDirectory={workdir}",
    ]
    for env_entry in API_UNIT_ENVIRONMENTS:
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
            *subcommand_args,
        ]
    )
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
    active_overrides = [
        key
        for key in (
            "ANALYTICS_MANAGE_APP_ROOT",
            "ANALYTICS_MANAGE_LOCK_FILE",
            "ANALYTICS_MANAGE_ENV_FILE",
            "ANALYTICS_MANAGE_SYSTEMD_RUN",
        )
        if source_env.get(key, "").strip()
    ]
    if active_overrides:
        print(
            f"warning: sandbox override variable(s) active: {', '.join(active_overrides)}",
            file=sys.stderr,
        )
    app_root, lock_file, _, _ = _resolve_overrides(env)
    maintenance_file = app_root / "shared" / ".maintenance"

    try:
        cmd = build_systemd_run_command(
            subcommand, subcommand_args, env=env
        )
        with acquire_deploy_lock(lock_file, timeout_sec=lock_timeout_sec):
            if maintenance_file.exists() or maintenance_file.is_symlink():
                raise AnalyticsManageError(
                    f"Refusing to run {subcommand} while maintenance barrier exists at {maintenance_file}."
                )
            completed = subprocess.run(cmd, check=False)
            return int(completed.returncode)
    except (AnalyticsManageError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
