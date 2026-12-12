"""Daily rollup computation, integrity verification, and inspection helpers (independent of `stats.py`)."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
import datetime

from django.db.models import Count, Sum
from django.db.models.functions import Coalesce

from analytics.models import DailyPageStat, Manifest, PageVisit, RollupDay, State
from analytics.paths import (
    SITEWIDE_ROLLUP_PATH,
    STATIC_WHITELIST_PATHS,
    UNLISTED_ROLLUP_PATH,
    get_listed_dynamic_paths,
    serialize_manifest_paths,
)


def compute_raw_day_rollup_rows(
    target_day: datetime.date,
    *,
    listed_dynamic_paths: frozenset[str],
    using: str = "default",
) -> tuple[int, list[tuple[str, int, int]]]:
    """Aggregate raw `PageVisit` rows in Python sets/dicts into `(raw_row_count, [(path, uv, pv), ...])`."""
    raw_entries = list(
        PageVisit.objects.using(using)
        .filter(day=target_day)
        .values_list("path", "visitor_key", "views")
    )
    if not raw_entries:
        return 0, []

    known_paths = STATIC_WHITELIST_PATHS | listed_dynamic_paths
    all_visitors: set[str] = set()
    all_pv = 0

    known_visitors: dict[str, set[str]] = defaultdict(set)
    known_pv: dict[str, int] = defaultdict(int)

    unlisted_visitors: set[str] = set()
    unlisted_pv = 0

    for path, visitor_key, views in raw_entries:
        v_count = int(views)
        all_visitors.add(visitor_key)
        all_pv += v_count
        if path in known_paths:
            known_visitors[path].add(visitor_key)
            known_pv[path] += v_count
        else:
            unlisted_visitors.add(visitor_key)
            unlisted_pv += v_count

    rows: list[tuple[str, int, int]] = [
        (SITEWIDE_ROLLUP_PATH, len(all_visitors), all_pv)
    ]
    for path in sorted(known_pv):
        rows.append((path, len(known_visitors[path]), known_pv[path]))
    if unlisted_pv > 0:
        rows.append((UNLISTED_ROLLUP_PATH, len(unlisted_visitors), unlisted_pv))

    rows.sort(key=lambda item: item[0])
    return len(raw_entries), rows


def compute_raw_day_sql_rows(
    target_day: datetime.date,
    *,
    listed_dynamic_paths: frozenset[str],
    using: str = "default",
) -> tuple[int, list[tuple[str, int, int]]]:
    """Independently aggregate raw `PageVisit` rows via SQL `COUNT(DISTINCT)` / `SUM()` for `--raw-day` cross-checks."""
    base_qs = PageVisit.objects.using(using).filter(day=target_day)
    site_agg = base_qs.aggregate(
        raw_rows=Count("id"),
        uv=Count("visitor_key", distinct=True),
        pv=Coalesce(Sum("views"), 0),
    )
    raw_count = int(site_agg["raw_rows"] or 0)
    if raw_count == 0:
        return 0, []

    known_paths = STATIC_WHITELIST_PATHS | listed_dynamic_paths
    rows: list[tuple[str, int, int]] = [
        (
            SITEWIDE_ROLLUP_PATH,
            int(site_agg["uv"] or 0),
            int(site_agg["pv"] or 0),
        )
    ]
    for item in (
        base_qs.filter(path__in=known_paths)
        .values("path")
        .annotate(
            uv=Count("visitor_key", distinct=True),
            pv=Sum("views"),
        )
        .order_by("path")
    ):
        rows.append(
            (
                str(item["path"]),
                int(item["uv"] or 0),
                int(item["pv"] or 0),
            )
        )

    unlisted_agg = base_qs.exclude(path__in=known_paths).aggregate(
        uv=Count("visitor_key", distinct=True),
        pv=Coalesce(Sum("views"), 0),
    )
    unlisted_pv = int(unlisted_agg["pv"] or 0)
    if unlisted_pv > 0:
        rows.append(
            (
                UNLISTED_ROLLUP_PATH,
                int(unlisted_agg["uv"] or 0),
                unlisted_pv,
            )
        )

    rows.sort(key=lambda entry: entry[0])
    return raw_count, rows


def validate_rollup_day_integrity(
    marker: RollupDay | None,
    stat_rows: Sequence[DailyPageStat],
    *,
    manifest_exists: bool,
    expected_raw_totals: tuple[int, int] | None = None,
) -> bool:
    """Verify structural and conservation invariants of a rolled-up day before archival or reporting `ready`."""
    if marker is None or not manifest_exists:
        return False
    if marker.page_rows < 2 or len(stat_rows) != marker.page_rows:
        return False

    seen_paths: set[str] = set()
    site_row: DailyPageStat | None = None
    other_rows: list[DailyPageStat] = []

    for row in stat_rows:
        if row.path in seen_paths:
            return False
        seen_paths.add(row.path)
        if row.uv < 1 or row.pv < 1 or row.uv > row.pv:
            return False
        if row.path == SITEWIDE_ROLLUP_PATH:
            site_row = row
        else:
            other_rows.append(row)

    if site_row is None or not other_rows:
        return False
    if site_row.pv != sum(r.pv for r in other_rows):
        return False

    max_page_uv = max(r.uv for r in other_rows)
    sum_page_uv = sum(r.uv for r in other_rows)
    if not (max_page_uv <= site_row.uv <= sum_page_uv):
        return False

    if expected_raw_totals is not None:
        raw_uv, raw_pv = expected_raw_totals
        if site_row.uv != raw_uv or site_row.pv != raw_pv:
            return False

    return True


def current_manifest_snapshot(
    *, using: str = "default"
) -> tuple[frozenset[str], str, str]:
    """Return `(listed_dynamic_paths, sha256_digest, canonical_json)` for the active content manifest."""
    listed_paths = get_listed_dynamic_paths(using=using)
    digest, payload = serialize_manifest_paths(listed_paths)
    return listed_paths, digest, payload


def inspect_rollup_overview(*, using: str = "default") -> dict[str, object]:
    """Compute marker counts (separating pending recompute, corrupt, and archived-different-digest) and `raw_floor`."""
    _, current_digest, _ = current_manifest_snapshot(using=using)
    state = State.objects.using(using).filter(pk=1).first()
    raw_floor = state.raw_floor if state is not None else None
    markers = list(RollupDay.objects.using(using).order_by("day"))

    marker_days = [m.day for m in markers]
    stat_rows_by_day: dict[datetime.date, list[DailyPageStat]] = defaultdict(list)
    if marker_days:
        for stat in (
            DailyPageStat.objects.using(using)
            .filter(day__in=marker_days)
            .order_by("path")
        ):
            stat_rows_by_day[stat.day].append(stat)

    existing_digests = (
        set(
            Manifest.objects.using(using)
            .filter(digest__in={m.manifest_digest for m in markers})
            .values_list("digest", flat=True)
        )
        if markers
        else set()
    )

    retained_marker_days = [
        d for d in marker_days if raw_floor is None or d >= raw_floor
    ]
    raw_totals_by_day: dict[datetime.date, tuple[int, int]] = {}
    if retained_marker_days:
        for item in (
            PageVisit.objects.using(using)
            .filter(day__in=retained_marker_days)
            .values("day")
            .annotate(
                uv=Count("visitor_key", distinct=True),
                pv=Sum("views"),
            )
        ):
            raw_totals_by_day[item["day"]] = (
                int(item["uv"] or 0),
                int(item["pv"] or 0),
            )

    pending_recompute = 0
    archived_different_digest = 0
    corrupt_markers = 0

    for marker in markers:
        is_archived = raw_floor is not None and marker.day < raw_floor
        expected_raw = (
            None
            if is_archived
            else raw_totals_by_day.get(marker.day, (0, 0))
        )
        intact = validate_rollup_day_integrity(
            marker,
            stat_rows_by_day[marker.day],
            manifest_exists=(marker.manifest_digest in existing_digests),
            expected_raw_totals=expected_raw,
        )
        if not intact:
            corrupt_markers += 1
            if not is_archived:
                pending_recompute += 1
            continue

        if marker.manifest_digest == current_digest:
            continue
        if is_archived:
            archived_different_digest += 1
        else:
            pending_recompute += 1

    return {
        "total_markers": len(markers),
        "pending_recompute": pending_recompute,
        "archived_different_digest": archived_different_digest,
        "corrupt_markers": corrupt_markers,
        "raw_floor": raw_floor,
        "current_digest": current_digest,
    }


def inspect_rollup_day(
    target_day: datetime.date, *, using: str = "default"
) -> dict[str, object]:
    """Read `RollupDay` marker and `DailyPageStat` rows for `target_day` and verify rollup integrity."""
    _, current_digest, _ = current_manifest_snapshot(using=using)
    state = State.objects.using(using).filter(pk=1).first()
    raw_floor = state.raw_floor if state is not None else None
    marker = RollupDay.objects.using(using).filter(day=target_day).first()
    stat_rows = list(
        DailyPageStat.objects.using(using)
        .filter(day=target_day)
        .order_by("path")
    )
    manifest_exists = (
        Manifest.objects.using(using)
        .filter(digest=marker.manifest_digest)
        .exists()
        if marker is not None
        else False
    )

    is_archived = raw_floor is not None and target_day < raw_floor
    expected_raw: tuple[int, int] | None = None
    if marker is not None and not is_archived:
        raw_agg = (
            PageVisit.objects.using(using)
            .filter(day=target_day)
            .aggregate(
                uv=Count("visitor_key", distinct=True),
                pv=Coalesce(Sum("views"), 0),
            )
        )
        expected_raw = (int(raw_agg["uv"] or 0), int(raw_agg["pv"] or 0))

    if marker is None:
        status = "missing"
    elif not validate_rollup_day_integrity(
        marker,
        stat_rows,
        manifest_exists=manifest_exists,
        expected_raw_totals=expected_raw,
    ):
        status = "corrupt"
    elif is_archived:
        status = (
            "archived"
            if marker.manifest_digest == current_digest
            else "archived_different_digest"
        )
    else:
        status = (
            "ready"
            if marker.manifest_digest == current_digest
            else "pending_recompute"
        )

    return {
        "day": target_day,
        "marker": marker,
        "status": status,
        "stat_rows": stat_rows,
        "raw_floor": raw_floor,
        "current_digest": current_digest,
        "manifest_exists": manifest_exists,
    }
