#!/usr/bin/env python3
"""Django's command-line utility for local administrative and dev tasks."""

from __future__ import annotations

import os
import sys
from pathlib import Path


def main() -> None:
    """Run administrative tasks (process env > .env > DJANGO_DEBUG=true)."""
    server_dir = str(Path(__file__).resolve().parent)
    if server_dir not in sys.path:
        sys.path.insert(0, server_dir)

    is_test_cmd = len(sys.argv) > 1 and sys.argv[1] == "test"
    if is_test_cmd:
        os.environ["_WJH_RUNNING_TESTS"] = "1"
        os.environ.setdefault("DJANGO_CACHE_PATH", ":memory:")
        os.environ.setdefault(
            "DJANGO_EMAIL_BACKEND",
            "django.core.mail.backends.locmem.EmailBackend",
        )
    else:
        os.environ.pop("_WJH_RUNNING_TESTS", None)

    from config.env import bootstrap_env

    bootstrap_env(default_debug="true")
    if is_test_cmd and not os.environ.get("DJANGO_TEST_SQLITE_FILE", "").strip():
        os.environ.setdefault("SQLITE_PATH", ":memory:")
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")

    from django.core.management import execute_from_command_line

    execute_from_command_line(sys.argv)


if __name__ == "__main__":
    main()
