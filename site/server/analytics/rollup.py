"""Daily rollup computation and continuous-prefix retention cleanup (independent of `stats.py`)."""

from __future__ import annotations

from collections import defaultdict
import datetime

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
    """Aggregate raw `PageVisit` rows for `target_day` into `(raw_row_count, [(path, uv, pv), ...])`."""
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


def current_manifest_snapshot(*, using: str = "default") -> tuple[frozenset[str], str, str]:
    """Return `(listed_dynamic_paths, sha256_digest, canonical_json)` for the active content manifest."""
    listed_paths = get_listed_dynamic_paths(using=using)
    digest, payload = serialize_manifest_paths(listed_paths)
    return listed_paths, digest, payload


def inspect_rollup_overview(*, using: str = "default") -> dict[str, object]:
    """Compute marker counts (separating pending recompute vs archived-different-digest) and `raw_floor`."""
    _, current_digest, _ = current_manifest_snapshot(using=using)
    state = State.objects.using(using).filter(pk=1).first()
    raw_floor = state.raw_floor if state is not None else None
    markers = list(RollupDay.objects.using(using).order_by("day"))

    pending_recompute = 0
    archived_different_digest = 0
    for marker in markers:
        if marker.manifest_digest == current_digest:
            continue
        if raw_floor is not None and marker.day < raw_floor:
            archived_different_digest += 1
        else:
            pending_recompute += 1

    return {
        "total_markers": len(markers),
        "pending_recompute": pending_recompute,
        "archived_different_digest": archived_different_digest,
        "raw_floor": raw_floor,
        "current_digest": current_digest,
    }


def inspect_rollup_day(
    target_day: datetime.date, *, using: str = "default"
) -> dict[str, object]:
    """Read `RollupDay` marker and `DailyPageStat` rows for `target_day` directly from rollup tables."""
    _, current_digest, _ = current_manifest_snapshot(using=using)
    state = State.objects.using(using).filter(pk=1).first()
    raw_floor = state.raw_floor if state is not None else None
    marker = RollupDay.objects.using(using).filter(day=target_day).first()
    stat_rows = list(
        DailyPageStat.objects.using(using)
        .filter(day=target_day)
        .order_by("path")
    )
    if marker is None:
        status = "missing"
    elif raw_floor is not None and target_day < raw_floor:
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
        "manifest_exists": (
            Manifest.objects.using(using)
            .filter(digest=marker.manifest_digest)
            .exists()
            if marker is not None
            else False
        ),
    }
