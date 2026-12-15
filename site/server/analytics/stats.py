"""Read-only snapshot reporting engine shared by Admin dashboard and `analytics_inspect --summary`."""

from __future__ import annotations

from collections.abc import Callable, Iterator
import contextlib
from dataclasses import dataclass
import datetime
from decimal import Decimal, ROUND_HALF_UP
import re
from typing import Literal

from django.conf import settings
from django.db import connections, transaction
from django.db.models import Count, Min, Sum
from django.db.models.functions import Coalesce
from django.utils import timezone

from analytics.models import DailyPageStat, Manifest, PageVisit, RollupDay, State
from analytics.paths import (
    SITEWIDE_ROLLUP_PATH,
    STATIC_WHITELIST_PATHS,
    UNLISTED_ROLLUP_PATH,
    get_listed_dynamic_paths,
    is_syntactically_trackable_path,
    normalize_path,
    verify_manifest_payload,
)

ReportMode = Literal["exact", "hybrid"]
PageRowKind = Literal["static", "listed", "historical"]

MAX_CUSTOM_RANGE_DAYS = 180
MAX_TREND_DAYS = MAX_CUSTOM_RANGE_DAYS
UNLISTED_PAGE_SIZE = 50
ALLOWED_RANGE_PRESETS: frozenset[str] = frozenset(
    {"today", "7d", "30d", "all", "custom"}
)
_STRICT_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_POSITIVE_INT_RE = re.compile(r"^[1-9]\d{0,5}$")


class StatsQueryValidationError(ValueError):
    """Raised when dashboard query string parameters (`range`, `start`, `end`, `path`, `unlisted_page`) are invalid."""


@dataclass(frozen=True)
class OverviewStats:
    uv: int | None
    pv: int
    pv_per_uv: float | None

    @property
    def pv_per_uv_display(self) -> str:
        if self.uv is None or self.pv_per_uv is None:
            return "—"
        if self.uv <= 0:
            return "0.00"
        quantized = (Decimal(self.pv) / Decimal(self.uv)).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_UP
        )
        return f"{quantized:.2f}"


@dataclass(frozen=True)
class PageRow:
    path: str
    kind: PageRowKind
    uv: int | None
    pv: int

    @property
    def is_historical(self) -> bool:
        return self.kind == "historical"

    @property
    def link_href(self) -> str | None:
        if self.kind == "historical":
            return None
        return self.path


@dataclass(frozen=True)
class UnlistedDetailRow:
    path: str
    uv: int | None
    pv: int


@dataclass(frozen=True)
class UnlistedSummary:
    uv: int | None
    pv: int
    raw_path_count: int
    rollup_merged_days: int
    raw_coverage_start: datetime.date | None
    detail_items: tuple[UnlistedDetailRow, ...]
    page: int
    total_pages: int

    @property
    def has_data(self) -> bool:
        return self.pv > 0 or self.raw_path_count > 0


@dataclass(frozen=True)
class DailyTrendPoint:
    day: datetime.date
    uv: int | None
    pv: int | None
    is_unrecoverable: bool = False


@dataclass(frozen=True)
class ReferrerRow:
    referrer_host: str
    uv: int
    pv: int


@dataclass(frozen=True)
class TrendSvgPoint:
    x: float
    y: float
    day: datetime.date
    value: int


@dataclass(frozen=True)
class TrendSvgChart:
    width: int
    height: int
    max_y: int
    pv_polylines: tuple[str, ...]
    uv_polylines: tuple[str, ...]
    pv_points: tuple[TrendSvgPoint, ...]
    uv_points: tuple[TrendSvgPoint, ...]


@dataclass(frozen=True)
class AnalyticsReport:
    range_key: str
    start: datetime.date
    end: datetime.date
    selected_path: str
    mode: ReportMode
    raw_floor: datetime.date | None
    raw_segment_start: datetime.date | None
    rollup_days_count: int
    overview: OverviewStats
    page_rows: tuple[PageRow, ...]
    unlisted: UnlistedSummary
    daily_trend: tuple[DailyTrendPoint, ...]
    trend_svg: TrendSvgChart
    top_referrers: tuple[ReferrerRow, ...]
    referrer_empty_rollup_only: bool
    selectable_paths: tuple[str, ...]
    trend_start: datetime.date
    trend_truncated: bool


def _parse_strict_iso_date(raw: str | None, field_name: str) -> datetime.date:
    if not raw or not isinstance(raw, str):
        raise StatsQueryValidationError(f"Missing required parameter `{field_name}`.")
    cleaned = raw.strip()
    if not _STRICT_ISO_DATE_RE.fullmatch(cleaned):
        raise StatsQueryValidationError(
            f"Invalid `{field_name}` format; expected YYYY-MM-DD."
        )
    try:
        return datetime.date.fromisoformat(cleaned)
    except ValueError as exc:
        raise StatsQueryValidationError(
            f"Invalid calendar date for `{field_name}`."
        ) from exc


def validate_date_range(
    *,
    range_key: str | None,
    start_raw: str | None = None,
    end_raw: str | None = None,
    today: datetime.date | None = None,
) -> tuple[str, datetime.date | None, datetime.date]:
    """Validate and resolve `(range_key, start_or_none, end)` (`all` defers `start` resolution into read snapshot)."""
    effective_today = timezone.localdate() if today is None else today
    key = (range_key or "7d").strip() or "7d"
    if key not in ALLOWED_RANGE_PRESETS:
        raise StatsQueryValidationError(f"Unsupported `range` preset: {key!r}.")

    if key == "today":
        return key, effective_today, effective_today
    if key == "7d":
        return (
            key,
            effective_today - datetime.timedelta(days=6),
            effective_today,
        )
    if key == "30d":
        return (
            key,
            effective_today - datetime.timedelta(days=29),
            effective_today,
        )
    if key == "all":
        return key, None, effective_today

    start = _parse_strict_iso_date(start_raw, "start")
    end = _parse_strict_iso_date(end_raw, "end")
    if start > end:
        raise StatsQueryValidationError("`start` must be less than or equal to `end`.")
    if end > effective_today:
        raise StatsQueryValidationError("`end` cannot be in the future.")
    span_days = (end - start).days + 1
    if span_days < 1 or span_days > MAX_CUSTOM_RANGE_DAYS:
        raise StatsQueryValidationError(
            f"Date range cannot exceed {MAX_CUSTOM_RANGE_DAYS} calendar days."
        )
    return "custom", start, end


def validate_selected_path(raw_path: str | None) -> str:
    """Validate `?path=` selector (`*`, `/blog/*unlisted`, or normalized trackable route)."""
    if raw_path is None or raw_path == "" or raw_path == SITEWIDE_ROLLUP_PATH:
        return SITEWIDE_ROLLUP_PATH
    if raw_path == UNLISTED_ROLLUP_PATH:
        return UNLISTED_ROLLUP_PATH
    normalized = normalize_path(raw_path)
    if not normalized or not is_syntactically_trackable_path(normalized):
        raise StatsQueryValidationError("Invalid `path` filter parameter.")
    return normalized


def validate_unlisted_page(raw_page: str | None) -> int:
    """Validate `?unlisted_page=` 1-based positive integer pagination index."""
    if raw_page is None or raw_page.strip() == "":
        return 1
    cleaned = raw_page.strip()
    if not _POSITIVE_INT_RE.fullmatch(cleaned):
        raise StatsQueryValidationError("Invalid `unlisted_page` parameter.")
    return int(cleaned)


def build_trend_svg(points: tuple[DailyTrendPoint, ...]) -> TrendSvgChart:
    """Build inline SVG polyline coordinates, breaking segments across unrecoverable (`None`) days."""
    width = 720
    height = 180
    pad_left = 42
    pad_right = 18
    pad_top = 16
    pad_bottom = 26
    plot_w = width - pad_left - pad_right
    plot_h = height - pad_top - pad_bottom

    known_vals = [
        val
        for pt in points
        for val in (pt.pv, pt.uv)
        if val is not None
    ]
    max_y = max(known_vals) if known_vals and max(known_vals) > 0 else 1
    n = len(points)

    def x_for(idx: int) -> float:
        if n <= 1:
            return round(pad_left + plot_w / 2.0, 2)
        return round(pad_left + (idx / (n - 1)) * plot_w, 2)

    def y_for(val: int) -> float:
        ratio = val / max_y
        return round(pad_top + plot_h * (1.0 - ratio), 2)

    def build_series(
        extractor: Callable[[DailyTrendPoint], int | None],
    ) -> tuple[tuple[str, ...], tuple[TrendSvgPoint, ...]]:
        segments: list[list[TrendSvgPoint]] = []
        current_seg: list[TrendSvgPoint] = []
        all_pts: list[TrendSvgPoint] = []
        for idx, pt in enumerate(points):
            val = extractor(pt)
            if val is None:
                if current_seg:
                    segments.append(current_seg)
                    current_seg = []
                continue
            svg_pt = TrendSvgPoint(
                x=x_for(idx),
                y=y_for(val),
                day=pt.day,
                value=val,
            )
            current_seg.append(svg_pt)
            all_pts.append(svg_pt)
        if current_seg:
            segments.append(current_seg)
        polylines = tuple(
            " ".join(f"{p.x},{p.y}" for p in seg)
            for seg in segments
            if len(seg) >= 2
        )
        return polylines, tuple(all_pts)

    pv_polylines, pv_points = build_series(lambda p: p.pv)
    uv_polylines, uv_points = build_series(lambda p: p.uv)
    return TrendSvgChart(
        width=width,
        height=height,
        max_y=max_y,
        pv_polylines=pv_polylines,
        uv_polylines=uv_polylines,
        pv_points=pv_points,
        uv_points=uv_points,
    )


@contextlib.contextmanager
def read_snapshot_atomic(alias: str) -> Iterator[None]:
    """Enter a DEFERRED + `PRAGMA query_only=ON` read snapshot transaction on `alias`."""
    conn = connections[alias]
    conn.ensure_connection()
    prev_mode = getattr(conn, "transaction_mode", None)
    swap_deferred = (
        conn.vendor == "sqlite"
        and not conn.in_atomic_block
        and prev_mode == "IMMEDIATE"
    )
    raw_conn = conn.connection if conn.vendor == "sqlite" else None
    restore_query_only = False
    if raw_conn is not None:
        prev_row = raw_conn.execute("PRAGMA query_only;").fetchone()
        prev_qo = int(prev_row[0]) if prev_row else 0
        if prev_qo == 0:
            raw_conn.execute("PRAGMA query_only=ON;")
            restore_query_only = True
    if swap_deferred:
        conn.transaction_mode = "DEFERRED"
    try:
        with transaction.atomic(using=alias):
            yield
    finally:
        if swap_deferred:
            conn.transaction_mode = prev_mode
        if restore_query_only and raw_conn is not None:
            raw_conn.execute("PRAGMA query_only=OFF;")


def build_analytics_report(
    *,
    start: datetime.date | None = None,
    end: datetime.date | None = None,
    selected_path: str = SITEWIDE_ROLLUP_PATH,
    unlisted_page: int = 1,
    range_key: str = "custom",
    using: str | None = None,
    _snapshot_after_state_hook: Callable[[], None] | None = None,
    _snapshot_mid_hook: Callable[[], None] | None = None,
) -> AnalyticsReport:
    """Execute all report queries inside a single read-only SQLite snapshot (`ANALYTICS_READ_DB_ALIAS`)."""
    effective_end = timezone.localdate() if end is None else end
    if start is not None and start > effective_end:
        raise StatsQueryValidationError(
            "`start` must be less than or equal to `end`."
        )
    end = effective_end

    read_alias = (
        using
        if using is not None
        else getattr(settings, "ANALYTICS_READ_DB_ALIAS", "default")
    )

    with read_snapshot_atomic(read_alias):
        state = State.objects.using(read_alias).filter(pk=1).first()
        raw_floor = state.raw_floor if state is not None else None

        if _snapshot_after_state_hook is not None:
            _snapshot_after_state_hook()

        if start is None:
            if raw_floor is None:
                min_day = (
                    PageVisit.objects.using(read_alias)
                    .filter(day__lte=end)
                    .aggregate(m=Min("day"))["m"]
                )
            else:
                min_archived = (
                    DailyPageStat.objects.using(read_alias)
                    .filter(day__lt=raw_floor, day__lte=end)
                    .aggregate(m=Min("day"))["m"]
                )
                min_retained = (
                    PageVisit.objects.using(read_alias)
                    .filter(day__gte=raw_floor, day__lte=end)
                    .aggregate(m=Min("day"))["m"]
                )
                candidates = [
                    d for d in (min_archived, min_retained) if d is not None
                ]
                min_day = min(candidates) if candidates else None
            start = min_day if min_day is not None else end

        listed_dynamic_paths = get_listed_dynamic_paths(using=read_alias)
        known_paths = STATIC_WHITELIST_PATHS | listed_dynamic_paths

        if raw_floor is None or start >= raw_floor:
            mode: ReportMode = "exact"
            rollup_end: datetime.date | None = None
            rollup_days_count = 0
            raw_segment_start: datetime.date | None = start
        else:
            mode = "hybrid"
            rollup_end = min(end, raw_floor - datetime.timedelta(days=1))
            rollup_days_count = (rollup_end - start).days + 1
            raw_segment_start = raw_floor if end >= raw_floor else None

        is_single_archived_day = mode == "hybrid" and start == end

        # 1. Overview (first SELECT establishes SQLite WAL DEFERRED snapshot)
        if mode == "exact":
            agg = (
                PageVisit.objects.using(read_alias)
                .filter(day__gte=start, day__lte=end)
                .aggregate(
                    uv=Count("visitor_key", distinct=True),
                    pv=Coalesce(Sum("views"), 0),
                )
            )
            ov_uv = int(agg["uv"] or 0)
            ov_pv = int(agg["pv"] or 0)
            ov_ratio: float | None = (ov_pv / ov_uv) if ov_uv > 0 else 0.0
            overview = OverviewStats(uv=ov_uv, pv=ov_pv, pv_per_uv=ov_ratio)
        elif is_single_archived_day:
            site_stat = (
                DailyPageStat.objects.using(read_alias)
                .filter(day=start, path=SITEWIDE_ROLLUP_PATH)
                .first()
            )
            ov_uv = int(site_stat.uv) if site_stat is not None else 0
            ov_pv = int(site_stat.pv) if site_stat is not None else 0
            ov_ratio = (ov_pv / ov_uv) if ov_uv > 0 else 0.0
            overview = OverviewStats(uv=ov_uv, pv=ov_pv, pv_per_uv=ov_ratio)
        else:
            assert rollup_end is not None
            rollup_site_pv = int(
                DailyPageStat.objects.using(read_alias)
                .filter(
                    day__gte=start,
                    day__lte=rollup_end,
                    path=SITEWIDE_ROLLUP_PATH,
                )
                .aggregate(pv=Coalesce(Sum("pv"), 0))["pv"]
                or 0
            )
            raw_site_pv = (
                int(
                    PageVisit.objects.using(read_alias)
                    .filter(day__gte=raw_segment_start, day__lte=end)
                    .aggregate(pv=Coalesce(Sum("views"), 0))["pv"]
                    or 0
                )
                if raw_segment_start is not None
                else 0
            )
            overview = OverviewStats(
                uv=None,
                pv=rollup_site_pv + raw_site_pv,
                pv_per_uv=None,
            )

        if _snapshot_mid_hook is not None:
            _snapshot_mid_hook()

        # 2. Page breakdown + Historical removed articles + Unlisted folded row & pagination
        page_rows_list: list[PageRow] = []
        raw_unlisted_rows: list[UnlistedDetailRow] = []
        historical_paths_seen: set[str] = set()

        if mode == "exact":
            raw_grouped = list(
                PageVisit.objects.using(read_alias)
                .filter(day__gte=start, day__lte=end)
                .values("path")
                .annotate(
                    uv=Count("visitor_key", distinct=True),
                    pv=Sum("views"),
                )
            )
            for row in raw_grouped:
                p = str(row["path"])
                row_uv = int(row["uv"] or 0)
                row_pv = int(row["pv"] or 0)
                if p in STATIC_WHITELIST_PATHS:
                    page_rows_list.append(
                        PageRow(path=p, kind="static", uv=row_uv, pv=row_pv)
                    )
                elif p in listed_dynamic_paths:
                    page_rows_list.append(
                        PageRow(path=p, kind="listed", uv=row_uv, pv=row_pv)
                    )
                else:
                    raw_unlisted_rows.append(
                        UnlistedDetailRow(path=p, uv=row_uv, pv=row_pv)
                    )

            page_rows_list.sort(
                key=lambda r: (-(r.uv or 0), -r.pv, r.path)
            )
            raw_unlisted_rows.sort(
                key=lambda r: (-(r.uv or 0), -r.pv, r.path)
            )
            unlisted_pv = sum(r.pv for r in raw_unlisted_rows)
            unlisted_uv: int | None = (
                PageVisit.objects.using(read_alias)
                .filter(day__gte=start, day__lte=end)
                .exclude(path__in=known_paths)
                .values("visitor_key")
                .distinct()
                .count()
                if raw_unlisted_rows
                else 0
            )
        elif is_single_archived_day:
            single_day_stats = list(
                DailyPageStat.objects.using(read_alias)
                .filter(day=start)
                .exclude(path=SITEWIDE_ROLLUP_PATH)
            )
            unlisted_uv = 0
            unlisted_pv = 0
            for stat_row in single_day_stats:
                p = stat_row.path
                r_uv = int(stat_row.uv)
                r_pv = int(stat_row.pv)
                if p == UNLISTED_ROLLUP_PATH:
                    unlisted_uv = r_uv
                    unlisted_pv = r_pv
                elif p in STATIC_WHITELIST_PATHS:
                    page_rows_list.append(
                        PageRow(path=p, kind="static", uv=r_uv, pv=r_pv)
                    )
                elif p in listed_dynamic_paths:
                    page_rows_list.append(
                        PageRow(path=p, kind="listed", uv=r_uv, pv=r_pv)
                    )
                else:
                    page_rows_list.append(
                        PageRow(path=p, kind="historical", uv=r_uv, pv=r_pv)
                    )
                    historical_paths_seen.add(p)
            page_rows_list.sort(
                key=lambda r: (-(r.uv or 0), -r.pv, r.path)
            )
        else:
            assert rollup_end is not None
            rollup_grouped = list(
                DailyPageStat.objects.using(read_alias)
                .filter(day__gte=start, day__lte=rollup_end)
                .exclude(path=SITEWIDE_ROLLUP_PATH)
                .values("path")
                .annotate(pv=Sum("pv"))
            )
            known_pv_acc: dict[str, int] = {}
            historical_pv_acc: dict[str, int] = {}
            rollup_unlisted_pv = 0

            for row in rollup_grouped:
                p = str(row["path"])
                pv_val = int(row["pv"] or 0)
                if p == UNLISTED_ROLLUP_PATH:
                    rollup_unlisted_pv += pv_val
                elif p in known_paths:
                    known_pv_acc[p] = known_pv_acc.get(p, 0) + pv_val
                else:
                    historical_pv_acc[p] = historical_pv_acc.get(p, 0) + pv_val
                    historical_paths_seen.add(p)

            if raw_segment_start is not None:
                raw_grouped = list(
                    PageVisit.objects.using(read_alias)
                    .filter(day__gte=raw_segment_start, day__lte=end)
                    .values("path")
                    .annotate(
                        uv=Count("visitor_key", distinct=True),
                        pv=Sum("views"),
                    )
                )
                for row in raw_grouped:
                    p = str(row["path"])
                    uv_val = int(row["uv"] or 0)
                    pv_val = int(row["pv"] or 0)
                    if p in known_paths:
                        known_pv_acc[p] = known_pv_acc.get(p, 0) + pv_val
                    elif p in historical_paths_seen:
                        historical_pv_acc[p] = (
                            historical_pv_acc.get(p, 0) + pv_val
                        )
                    else:
                        raw_unlisted_rows.append(
                            UnlistedDetailRow(path=p, uv=uv_val, pv=pv_val)
                        )

            for p, total_pv in known_pv_acc.items():
                kind: PageRowKind = (
                    "static" if p in STATIC_WHITELIST_PATHS else "listed"
                )
                page_rows_list.append(
                    PageRow(path=p, kind=kind, uv=None, pv=total_pv)
                )
            for p, total_pv in historical_pv_acc.items():
                page_rows_list.append(
                    PageRow(path=p, kind="historical", uv=None, pv=total_pv)
                )

            page_rows_list.sort(key=lambda r: (-r.pv, r.path))
            raw_unlisted_rows.sort(
                key=lambda r: (-(r.uv or 0), -r.pv, r.path)
            )
            unlisted_pv = rollup_unlisted_pv + sum(
                r.pv for r in raw_unlisted_rows
            )
            unlisted_uv = None

        total_unlisted_raw_paths = len(raw_unlisted_rows)
        total_pages = max(
            1,
            (total_unlisted_raw_paths + UNLISTED_PAGE_SIZE - 1)
            // UNLISTED_PAGE_SIZE,
        )
        effective_page = min(max(1, unlisted_page), total_pages)
        slice_start = (effective_page - 1) * UNLISTED_PAGE_SIZE
        slice_end = slice_start + UNLISTED_PAGE_SIZE

        unlisted_summary = UnlistedSummary(
            uv=unlisted_uv,
            pv=unlisted_pv,
            raw_path_count=total_unlisted_raw_paths,
            rollup_merged_days=rollup_days_count,
            raw_coverage_start=raw_segment_start,
            detail_items=tuple(raw_unlisted_rows[slice_start:slice_end]),
            page=effective_page,
            total_pages=total_pages,
        )

        # 3. Daily trend (`selected_path` across bounded recent window [trend_start, end])
        if (end - start).days + 1 > MAX_TREND_DAYS:
            trend_start = end - datetime.timedelta(days=MAX_TREND_DAYS - 1)
            trend_truncated = True
        else:
            trend_start = start
            trend_truncated = False

        raw_trend_by_day: dict[datetime.date, tuple[int, int]] = {}
        if raw_segment_start is not None:
            raw_trend_start = max(trend_start, raw_segment_start)
            raw_qs = PageVisit.objects.using(read_alias).filter(
                day__gte=raw_trend_start, day__lte=end
            )
            if selected_path == SITEWIDE_ROLLUP_PATH:
                pass
            elif selected_path == UNLISTED_ROLLUP_PATH:
                raw_qs = raw_qs.exclude(
                    path__in=known_paths | historical_paths_seen
                )
            else:
                raw_qs = raw_qs.filter(path=selected_path)
            for row in raw_qs.values("day").annotate(
                uv=Count("visitor_key", distinct=True),
                pv=Sum("views"),
            ):
                raw_trend_by_day[row["day"]] = (
                    int(row["uv"] or 0),
                    int(row["pv"] or 0),
                )

        rollup_trend_by_day: dict[datetime.date, tuple[int, int]] = {}
        rollup_markers_by_day: dict[datetime.date, str] = {}
        manifests_by_digest: dict[str, frozenset[str]] = {}
        always_recoverable_in_rollup = (
            selected_path in {SITEWIDE_ROLLUP_PATH, UNLISTED_ROLLUP_PATH}
            or selected_path in STATIC_WHITELIST_PATHS
        )

        if rollup_end is not None and trend_start <= rollup_end:
            for stat in DailyPageStat.objects.using(read_alias).filter(
                day__gte=trend_start,
                day__lte=rollup_end,
                path=selected_path,
            ):
                rollup_trend_by_day[stat.day] = (int(stat.uv), int(stat.pv))

            if not always_recoverable_in_rollup:
                for marker in RollupDay.objects.using(read_alias).filter(
                    day__gte=trend_start, day__lte=rollup_end
                ):
                    rollup_markers_by_day[marker.day] = marker.manifest_digest
                if rollup_markers_by_day:
                    for mf in Manifest.objects.using(read_alias).filter(
                        digest__in=set(rollup_markers_by_day.values())
                    ):
                        verified = verify_manifest_payload(
                            mf.digest, mf.slugs
                        )
                        if verified is not None:
                            manifests_by_digest[mf.digest] = verified

        trend_points: list[DailyTrendPoint] = []
        trend_span_days = (end - trend_start).days + 1
        for offset in range(trend_span_days):
            cur_day = trend_start + datetime.timedelta(days=offset)
            if raw_floor is None or cur_day >= raw_floor:
                d_uv, d_pv = raw_trend_by_day.get(cur_day, (0, 0))
                trend_points.append(
                    DailyTrendPoint(
                        day=cur_day,
                        uv=d_uv,
                        pv=d_pv,
                        is_unrecoverable=False,
                    )
                )
            elif always_recoverable_in_rollup:
                d_uv, d_pv = rollup_trend_by_day.get(cur_day, (0, 0))
                trend_points.append(
                    DailyTrendPoint(
                        day=cur_day,
                        uv=d_uv,
                        pv=d_pv,
                        is_unrecoverable=False,
                    )
                )
            else:
                marker_digest = rollup_markers_by_day.get(cur_day)
                day_manifest = (
                    manifests_by_digest.get(marker_digest)
                    if marker_digest is not None
                    else None
                )
                if (
                    day_manifest is not None
                    and selected_path in day_manifest
                ):
                    d_uv, d_pv = rollup_trend_by_day.get(cur_day, (0, 0))
                    trend_points.append(
                        DailyTrendPoint(
                            day=cur_day,
                            uv=d_uv,
                            pv=d_pv,
                            is_unrecoverable=False,
                        )
                    )
                elif cur_day in rollup_trend_by_day:
                    d_uv, d_pv = rollup_trend_by_day[cur_day]
                    trend_points.append(
                        DailyTrendPoint(
                            day=cur_day,
                            uv=d_uv,
                            pv=d_pv,
                            is_unrecoverable=False,
                        )
                    )
                else:
                    trend_points.append(
                        DailyTrendPoint(
                            day=cur_day,
                            uv=None,
                            pv=None,
                            is_unrecoverable=True,
                        )
                    )

        daily_trend_tuple = tuple(trend_points)
        trend_svg = build_trend_svg(daily_trend_tuple)

        # 4. Top 10 external referrers (raw retention days only)
        if raw_segment_start is None:
            referrer_rows: tuple[ReferrerRow, ...] = ()
            referrer_empty_rollup_only = True
        else:
            referrer_empty_rollup_only = False
            ref_qs = (
                PageVisit.objects.using(read_alias)
                .filter(day__gte=raw_segment_start, day__lte=end)
                .exclude(referrer_host="")
                .values("referrer_host")
                .annotate(
                    uv=Count("visitor_key", distinct=True),
                    pv=Sum("views"),
                )
                .order_by("-uv", "-pv", "referrer_host")[:10]
            )
            referrer_rows = tuple(
                ReferrerRow(
                    referrer_host=str(r["referrer_host"]),
                    uv=int(r["uv"] or 0),
                    pv=int(r["pv"] or 0),
                )
                for r in ref_qs
            )

        selectable = [
            SITEWIDE_ROLLUP_PATH,
            *sorted(STATIC_WHITELIST_PATHS),
            *sorted(listed_dynamic_paths),
            *sorted(historical_paths_seen - known_paths),
            UNLISTED_ROLLUP_PATH,
        ]
        if selected_path not in selectable:
            selectable.append(selected_path)

        return AnalyticsReport(
            range_key=range_key,
            start=start,
            end=end,
            selected_path=selected_path,
            mode=mode,
            raw_floor=raw_floor,
            raw_segment_start=raw_segment_start,
            rollup_days_count=rollup_days_count,
            overview=overview,
            page_rows=tuple(page_rows_list),
            unlisted=unlisted_summary,
            daily_trend=daily_trend_tuple,
            trend_svg=trend_svg,
            top_referrers=referrer_rows,
            referrer_empty_rollup_only=referrer_empty_rollup_only,
            selectable_paths=tuple(selectable),
            trend_start=trend_start,
            trend_truncated=trend_truncated,
        )
