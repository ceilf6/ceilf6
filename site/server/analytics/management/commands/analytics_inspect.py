"""Read-only inspection command for page analytics (`--vid`, `--summary`, `--rollup`, `--raw-day`)."""

from __future__ import annotations

import contextlib
import datetime
import re
import sys
from collections.abc import Iterator
from typing import Any

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError, CommandParser
from django.db import connections
from django.utils import timezone

from analytics.identity import compute_visitor_key, parse_visitor_uuid
from analytics.models import PageVisit
from analytics.paths import UNLISTED_ROLLUP_PATH
from analytics.rollup import (
    compute_raw_day_sql_rows,
    current_manifest_snapshot,
    inspect_rollup_day,
    inspect_rollup_overview,
)
from analytics.stats import build_analytics_report, read_snapshot_atomic

_STRICT_ISO_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


@contextlib.contextmanager
def _sqlite_read_only_guard(*aliases: str) -> Iterator[None]:
    """Enforce SQLite `PRAGMA query_only=ON` across active database connections for the command duration."""
    unique_aliases = list(dict.fromkeys(a for a in aliases if a in settings.DATABASES))
    restores: list[Any] = []
    try:
        for alias in unique_aliases:
            conn = connections[alias]
            conn.ensure_connection()
            if conn.vendor != "sqlite" or conn.connection is None:
                continue
            raw_conn = conn.connection
            prev_row = raw_conn.execute("PRAGMA query_only;").fetchone()
            prev_val = int(prev_row[0]) if prev_row else 0
            raw_conn.execute("PRAGMA query_only=ON;")
            if prev_val == 0:
                restores.append(raw_conn)
        yield
    finally:
        for raw_conn in restores:
            raw_conn.execute("PRAGMA query_only=OFF;")


def _parse_iso_day(raw_day: str | None, *, required: bool = False) -> datetime.date:
    if not raw_day:
        if required:
            raise CommandError("This mode requires --day YYYY-MM-DD.")
        return timezone.localdate()
    cleaned = raw_day.strip()
    if not _STRICT_ISO_DAY_RE.fullmatch(cleaned):
        raise CommandError(
            f"Invalid --day {raw_day!r}; expected YYYY-MM-DD."
        )
    try:
        return datetime.date.fromisoformat(cleaned)
    except ValueError as exc:
        raise CommandError(
            f"Invalid --day {raw_day!r}; expected YYYY-MM-DD."
        ) from exc


def _fmt_opt_int(val: int | None) -> str:
    return "—" if val is None else str(val)


def _fmt_opt_date(val: datetime.date | None) -> str:
    return "NULL" if val is None else val.isoformat()


class Command(BaseCommand):
    help = "Read-only inspection of analytics visitor rows, dashboard summary, rollup markers, or raw-day aggregates."

    def create_parser(
        self, prog_name: str, subcommand: str, **kwargs: Any
    ) -> CommandParser:
        parser = super().create_parser(prog_name, subcommand, **kwargs)
        parser.allow_abbrev = False
        return parser

    def add_arguments(self, parser: CommandParser) -> None:
        mode_group = parser.add_mutually_exclusive_group(required=True)
        mode_group.add_argument(
            "--vid",
            default=None,
            help="Visitor UUID to inspect (hashed via ANALYTICS_VISITOR_SALT).",
        )
        mode_group.add_argument(
            "--vid-stdin",
            action="store_true",
            default=False,
            help="Read visitor UUID from a single line on standard input (avoids argv/systemd log exposure).",
        )
        mode_group.add_argument(
            "--summary",
            action="store_true",
            default=False,
            help="Print daily or all-time summary using the exact same stats.py engine as the Admin dashboard (requires --day or --all).",
        )
        mode_group.add_argument(
            "--rollup",
            action="store_true",
            default=False,
            help="Inspect rollup markers/stats independently of stats.py (optional --day YYYY-MM-DD).",
        )
        mode_group.add_argument(
            "--raw-day",
            default=None,
            metavar="YYYY-MM-DD",
            help="Compute daily rollup rows directly from raw PageVisit rows for independent comparison against --rollup --day.",
        )
        parser.add_argument(
            "--day",
            default=None,
            help="Target date in YYYY-MM-DD.",
        )
        parser.add_argument(
            "--all",
            dest="all_time",
            action="store_true",
            default=False,
            help="With --summary, aggregate all-time history from earliest recorded day through today (mutually exclusive with --day).",
        )

    def handle(self, *args: Any, **options: Any) -> None:
        read_alias = getattr(settings, "ANALYTICS_READ_DB_ALIAS", "default")
        all_time = bool(options.get("all_time"))
        if all_time and not options.get("summary"):
            raise CommandError("--all can only be used with --summary.")
        with _sqlite_read_only_guard("default", read_alias):
            if options.get("summary"):
                self._handle_summary(
                    options.get("day"),
                    all_time=all_time,
                    using=read_alias,
                )
                return
            if options.get("rollup"):
                self._handle_rollup(options.get("day"), using=read_alias)
                return
            if options.get("raw_day") is not None:
                if options.get("day") is not None:
                    raise CommandError(
                        "--raw-day already specifies the date; do not combine with --day."
                    )
                self._handle_raw_day(options["raw_day"], using=read_alias)
                return
            self._handle_vid(options, using=read_alias)

    def _handle_vid(self, options: dict[str, Any], *, using: str) -> None:
        if options.get("vid_stdin"):
            raw_vid = sys.stdin.readline().strip()
        else:
            raw_vid = options.get("vid")
        canonical_vid = parse_visitor_uuid(raw_vid)
        if canonical_vid is None:
            raise CommandError(
                "Invalid visitor UUID; expected canonical UUID format."
            )
        target_day = _parse_iso_day(options.get("day"), required=False)
        visitor_key = compute_visitor_key(canonical_vid)

        with read_snapshot_atomic(using):
            rows = list(
                PageVisit.objects.using(using)
                .filter(day=target_day, visitor_key=visitor_key)
                .order_by("path")
            )

        self.stdout.write(
            f"day={target_day.isoformat()} visitor_key={visitor_key} count={len(rows)}"
        )
        for row in rows:
            self.stdout.write(
                f"path={row.path}\tviews={row.views}\treferrer_host={row.referrer_host}\t"
                f"first_seen={row.first_seen.isoformat()}\tlast_seen={row.last_seen.isoformat()}"
            )

    def _handle_summary(
        self,
        raw_day: str | None,
        *,
        all_time: bool = False,
        using: str,
    ) -> None:
        if all_time and raw_day is not None:
            raise CommandError(
                "--summary cannot combine --all with --day."
            )
        if all_time:
            report = build_analytics_report(
                start=None,
                end=None,
                range_key="all",
                using=using,
            )
            span_days = (report.end - report.start).days + 1
            ratio_str = report.overview.pv_per_uv_display
            self.stdout.write(
                f"range=all start={report.start.isoformat()} end={report.end.isoformat()} "
                f"days={span_days} mode={report.mode} "
                f"raw_floor={_fmt_opt_date(report.raw_floor)} "
                f"site_uv={_fmt_opt_int(report.overview.uv)} "
                f"site_pv={report.overview.pv} pv_per_uv={ratio_str}"
            )
        else:
            if not raw_day:
                raise CommandError(
                    "analytics_inspect --summary requires --day YYYY-MM-DD or --all."
                )
            target_day = _parse_iso_day(raw_day, required=True)
            report = build_analytics_report(
                start=target_day,
                end=target_day,
                range_key="custom",
                using=using,
            )
            ratio_str = report.overview.pv_per_uv_display
            self.stdout.write(
                f"day={target_day.isoformat()} mode={report.mode} "
                f"raw_floor={_fmt_opt_date(report.raw_floor)} "
                f"site_uv={_fmt_opt_int(report.overview.uv)} "
                f"site_pv={report.overview.pv} pv_per_uv={ratio_str}"
            )
        self.stdout.write("[pages]")
        for row in report.page_rows:
            self.stdout.write(
                f"path={row.path}\tkind={row.kind}\tuv={_fmt_opt_int(row.uv)}\tpv={row.pv}"
            )
        if report.unlisted.has_data:
            self.stdout.write(
                f"path={UNLISTED_ROLLUP_PATH}\tkind=unlisted_folded\t"
                f"uv={_fmt_opt_int(report.unlisted.uv)}\tpv={report.unlisted.pv}\t"
                f"raw_paths={report.unlisted.raw_path_count}"
            )
        self.stdout.write("[referrers]")
        if report.referrer_empty_rollup_only:
            self.stdout.write("referrers=rollup_only_unavailable")
        else:
            for ref in report.top_referrers:
                self.stdout.write(
                    f"referrer_host={ref.referrer_host}\tuv={ref.uv}\tpv={ref.pv}"
                )

    def _handle_rollup(self, raw_day: str | None, *, using: str) -> None:
        if raw_day is None:
            with read_snapshot_atomic(using):
                info = inspect_rollup_overview(using=using)
            self.stdout.write(
                f"total_markers={info['total_markers']} "
                f"pending_recompute={info['pending_recompute']} "
                f"missing_markers={info['missing_markers']} "
                f"archived_different_digest={info['archived_different_digest']} "
                f"corrupt_markers={info['corrupt_markers']} "
                f"raw_floor={_fmt_opt_date(info['raw_floor'])} "  # type: ignore[arg-type]
                f"current_digest={info['current_digest']}"
            )
            return

        target_day = _parse_iso_day(raw_day, required=True)
        with read_snapshot_atomic(using):
            detail = inspect_rollup_day(target_day, using=using)
        marker = detail["marker"]
        stat_rows = detail["stat_rows"]
        exists_str = "true" if marker is not None else "false"
        completed_str = (
            marker.completed_at.isoformat() if marker is not None else "NULL"
        )
        marker_rows = marker.page_rows if marker is not None else 0
        marker_digest = (
            marker.manifest_digest if marker is not None else "NULL"
        )
        self.stdout.write(
            f"day={target_day.isoformat()} exists={exists_str} status={detail['status']} "
            f"completed_at={completed_str} page_rows={marker_rows} "
            f"actual_rows={len(stat_rows)} manifest_digest={marker_digest} "  # type: ignore[arg-type]
            f"current_digest={detail['current_digest']} "
            f"raw_floor={_fmt_opt_date(detail['raw_floor'])}"  # type: ignore[arg-type]
        )
        for stat in stat_rows:  # type: ignore[attr-defined]
            self.stdout.write(f"path={stat.path}\tuv={stat.uv}\tpv={stat.pv}")

    def _handle_raw_day(self, raw_day: str, *, using: str) -> None:
        target_day = _parse_iso_day(raw_day, required=True)
        with read_snapshot_atomic(using):
            listed_paths, _, _ = current_manifest_snapshot(using=using)
            raw_count, rows = compute_raw_day_sql_rows(
                target_day,
                listed_dynamic_paths=listed_paths,
                using=using,
            )
        self.stdout.write(
            f"day={target_day.isoformat()} raw_rows={raw_count} stat_rows={len(rows)}"
        )
        for path, uv, pv in rows:
            self.stdout.write(f"path={path}\tuv={uv}\tpv={pv}")
