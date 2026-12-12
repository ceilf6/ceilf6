"""Daily rollup computation, integrity verification, and inspection helpers (independent of `stats.py`)."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Sequence
import datetime

from django.db.models import Count, Sum
from django.db.models.functions import Coalesce
from django.utils import timezone

from analytics.models import DailyPageStat, Manifest, PageVisit, RollupDay, State
from analytics.paths import (
    SITEWIDE_ROLLUP_PATH,
    STATIC_WHITELIST_PATHS,
    UNLISTED_ROLLUP_PATH,
    get_listed_dynamic_paths,
    serialize_manifest_paths,
    verify_manifest_payload,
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


def compute_expected_rollup_rows_by_day(
    days: Sequence[datetime.date],
    *,
    listed_dynamic_paths: frozenset[str],
    using: str = "default",
) -> dict[datetime.date, list[tuple[str, int, int]]]:
    """Independently compute sorted `[(path, uv, pv), ...]` per day via SQL `COUNT(DISTINCT)` / `SUM()`."""
    unique_days = sorted(set(days))
    if not unique_days:
        return {}

    known_paths = STATIC_WHITELIST_PATHS | listed_dynamic_paths
    base_qs = PageVisit.objects.using(using).filter(day__in=unique_days)

    rows_by_day: dict[datetime.date, list[tuple[str, int, int]]] = {}
    for item in base_qs.values("day").annotate(
        uv=Count("visitor_key", distinct=True),
        pv=Sum("views"),
    ):
        pv_val = int(item["pv"] or 0)
        if pv_val > 0:
            rows_by_day[item["day"]] = [
                (SITEWIDE_ROLLUP_PATH, int(item["uv"] or 0), pv_val)
            ]

    if not rows_by_day:
        return {}

    for item in (
        base_qs.filter(path__in=known_paths)
        .values("day", "path")
        .annotate(
            uv=Count("visitor_key", distinct=True),
            pv=Sum("views"),
        )
    ):
        day = item["day"]
        if day in rows_by_day:
            rows_by_day[day].append(
                (
                    str(item["path"]),
                    int(item["uv"] or 0),
                    int(item["pv"] or 0),
                )
            )

    for item in (
        base_qs.exclude(path__in=known_paths)
        .values("day")
        .annotate(
            uv=Count("visitor_key", distinct=True),
            pv=Sum("views"),
        )
    ):
        day = item["day"]
        unlisted_pv = int(item["pv"] or 0)
        if day in rows_by_day and unlisted_pv > 0:
            rows_by_day[day].append(
                (
                    UNLISTED_ROLLUP_PATH,
                    int(item["uv"] or 0),
                    unlisted_pv,
                )
            )

    for day_rows in rows_by_day.values():
        day_rows.sort(key=lambda entry: entry[0])
    return rows_by_day


def compute_raw_day_sql_rows(
    target_day: datetime.date,
    *,
    listed_dynamic_paths: frozenset[str],
    using: str = "default",
) -> tuple[int, list[tuple[str, int, int]]]:
    """Independently aggregate raw `PageVisit` rows via SQL `COUNT(DISTINCT)` / `SUM()` for `--raw-day` cross-checks."""
    raw_count = (
        PageVisit.objects.using(using).filter(day=target_day).count()
    )
    if raw_count == 0:
        return 0, []
    by_day = compute_expected_rollup_rows_by_day(
        [target_day],
        listed_dynamic_paths=listed_dynamic_paths,
        using=using,
    )
    return raw_count, by_day.get(target_day, [])


def validate_rollup_day_integrity(
    marker: RollupDay | None,
    stat_rows: Sequence[DailyPageStat],
    *,
    manifest_exists: bool,
    expected_rows: Sequence[tuple[str, int, int]] | None = None,
) -> bool:
    """Verify structural invariants and (when raw data is available) exact per-row `(path, uv, pv)` equality."""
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

    if expected_rows is not None:
        actual_tuples = sorted(
            ((r.path, int(r.uv), int(r.pv)) for r in stat_rows),
            key=lambda entry: entry[0],
        )
        expected_tuples = sorted(
            ((p, int(u), int(v)) for p, u, v in expected_rows),
            key=lambda entry: entry[0],
        )
        if actual_tuples != expected_tuples:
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
    listed_paths, current_digest, _ = current_manifest_snapshot(using=using)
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

    manifests_by_digest: dict[str, frozenset[str]] = {}
    if markers:
        for mf in Manifest.objects.using(using).filter(
            digest__in={m.manifest_digest for m in markers}
        ):
            verified = verify_manifest_payload(mf.digest, mf.slugs)
            if verified is not None:
                manifests_by_digest[mf.digest] = verified

    retained_days_by_digest: dict[str, list[datetime.date]] = defaultdict(list)
    for marker in markers:
        if (raw_floor is None or marker.day >= raw_floor) and (
            marker.manifest_digest in manifests_by_digest
        ):
            retained_days_by_digest[marker.manifest_digest].append(marker.day)

    expected_rows_by_day: dict[datetime.date, list[tuple[str, int, int]]] = {}
    for digest, digest_days in retained_days_by_digest.items():
        manifest_paths = (
            listed_paths
            if digest == current_digest
            else manifests_by_digest[digest]
        )
        computed = compute_expected_rollup_rows_by_day(
            digest_days,
            listed_dynamic_paths=manifest_paths,
            using=using,
        )
        for d in digest_days:
            expected_rows_by_day[d] = computed.get(d, [])

    today = timezone.localdate()
    finished_raw_qs = PageVisit.objects.using(using).filter(day__lt=today)
    if raw_floor is not None:
        finished_raw_qs = finished_raw_qs.filter(day__gte=raw_floor)
    finished_raw_days = set(
        finished_raw_qs.values_list("day", flat=True).distinct()
    )
    missing_markers = len(finished_raw_days - set(marker_days))

    pending_recompute = missing_markers
    archived_different_digest = 0
    corrupt_markers = 0

    for marker in markers:
        is_archived = raw_floor is not None and marker.day < raw_floor
        manifest_exists = marker.manifest_digest in manifests_by_digest
        expected_rows = (
            None
            if is_archived
            else expected_rows_by_day.get(marker.day, [])
        )
        intact = validate_rollup_day_integrity(
            marker,
            stat_rows_by_day[marker.day],
            manifest_exists=manifest_exists,
            expected_rows=expected_rows,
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
        "missing_markers": missing_markers,
        "archived_different_digest": archived_different_digest,
        "corrupt_markers": corrupt_markers,
        "raw_floor": raw_floor,
        "current_digest": current_digest,
    }


def inspect_rollup_day(
    target_day: datetime.date, *, using: str = "default"
) -> dict[str, object]:
    """Read `RollupDay` marker and `DailyPageStat` rows for `target_day` and verify exact rollup integrity."""
    listed_paths, current_digest, _ = current_manifest_snapshot(using=using)
    state = State.objects.using(using).filter(pk=1).first()
    raw_floor = state.raw_floor if state is not None else None
    marker = RollupDay.objects.using(using).filter(day=target_day).first()
    stat_rows = list(
        DailyPageStat.objects.using(using)
        .filter(day=target_day)
        .order_by("path")
    )
    manifest_obj = (
        Manifest.objects.using(using)
        .filter(digest=marker.manifest_digest)
        .first()
        if marker is not None
        else None
    )
    verified_manifest_paths = (
        verify_manifest_payload(manifest_obj.digest, manifest_obj.slugs)
        if manifest_obj is not None
        else None
    )
    manifest_exists = verified_manifest_paths is not None

    is_archived = raw_floor is not None and target_day < raw_floor
    expected_rows: list[tuple[str, int, int]] | None = None
    if (
        marker is not None
        and not is_archived
        and verified_manifest_paths is not None
    ):
        manifest_paths = (
            listed_paths
            if marker.manifest_digest == current_digest
            else verified_manifest_paths
        )
        expected_rows = compute_expected_rollup_rows_by_day(
            [target_day],
            listed_dynamic_paths=manifest_paths,
            using=using,
        ).get(target_day, [])

    if marker is None:
        status = "missing"
    elif not validate_rollup_day_integrity(
        marker,
        stat_rows,
        manifest_exists=manifest_exists,
        expected_rows=expected_rows,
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
