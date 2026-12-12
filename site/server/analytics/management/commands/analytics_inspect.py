"""Read-only inspection command for page analytics (`--vid <uuid> [--day YYYY-MM-DD]`)."""

from __future__ import annotations

import contextlib
import datetime
import sys
from collections.abc import Iterator
from typing import Any

from django.core.management.base import BaseCommand, CommandError, CommandParser
from django.db import connection
from django.utils import timezone

from analytics.identity import compute_visitor_key, parse_visitor_uuid
from analytics.models import PageVisit


@contextlib.contextmanager
def _sqlite_read_only_guard() -> Iterator[None]:
    """Enforce SQLite `PRAGMA query_only=ON` for the duration of the command."""
    connection.ensure_connection()
    if connection.vendor != "sqlite" or connection.connection is None:
        yield
        return
    raw_conn = connection.connection
    prev_row = raw_conn.execute("PRAGMA query_only;").fetchone()
    prev_val = int(prev_row[0]) if prev_row else 0
    raw_conn.execute("PRAGMA query_only=ON;")
    try:
        yield
    finally:
        if prev_val == 0:
            raw_conn.execute("PRAGMA query_only=OFF;")


def _parse_iso_day(raw_day: str | None) -> datetime.date:
    if not raw_day:
        return timezone.localdate()
    try:
        return datetime.date.fromisoformat(raw_day.strip())
    except ValueError as exc:
        raise CommandError(
            f"Invalid --day {raw_day!r}; expected YYYY-MM-DD."
        ) from exc


class Command(BaseCommand):
    help = "Read-only inspection of analytics rows for a visitor UUID on a given day."

    def create_parser(
        self, prog_name: str, subcommand: str, **kwargs: Any
    ) -> CommandParser:
        parser = super().create_parser(prog_name, subcommand, **kwargs)
        parser.allow_abbrev = False
        return parser

    def add_arguments(self, parser: CommandParser) -> None:
        vid_group = parser.add_mutually_exclusive_group(required=True)
        vid_group.add_argument(
            "--vid",
            default=None,
            help="Visitor UUID to inspect (hashed via ANALYTICS_VISITOR_SALT).",
        )
        vid_group.add_argument(
            "--vid-stdin",
            action="store_true",
            default=False,
            help="Read visitor UUID from a single line on standard input (avoids argv/systemd log exposure).",
        )
        parser.add_argument(
            "--day",
            default=None,
            help="Target date in YYYY-MM-DD (defaults to today in local timezone).",
        )

    def handle(self, *args: Any, **options: Any) -> None:
        if options.get("vid_stdin"):
            raw_vid = sys.stdin.readline().strip()
        else:
            raw_vid = options.get("vid")
        canonical_vid = parse_visitor_uuid(raw_vid)
        if canonical_vid is None:
            raise CommandError(
                "Invalid visitor UUID; expected canonical UUID format."
            )
        target_day = _parse_iso_day(options.get("day"))
        visitor_key = compute_visitor_key(canonical_vid)

        with _sqlite_read_only_guard():
            rows = list(
                PageVisit.objects.filter(
                    day=target_day, visitor_key=visitor_key
                ).order_by("path")
            )

        self.stdout.write(
            f"day={target_day.isoformat()} visitor_key={visitor_key} count={len(rows)}"
        )
        for row in rows:
            self.stdout.write(
                f"path={row.path}\tviews={row.views}\treferrer_host={row.referrer_host}\t"
                f"first_seen={row.first_seen.isoformat()}\tlast_seen={row.last_seen.isoformat()}"
            )
