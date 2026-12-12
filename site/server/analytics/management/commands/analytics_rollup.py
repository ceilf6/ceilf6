"""Daily analytics rollup and continuous-prefix raw retention cleanup (`analytics_rollup`)."""

from __future__ import annotations

from collections import defaultdict
import datetime
import logging
from typing import Any

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError, CommandParser
from django.db import transaction
from django.utils import timezone

from analytics.models import DailyPageStat, Manifest, PageVisit, RollupDay, State
from analytics.paths import verify_manifest_payload
from analytics.rollup import (
    compute_expected_rollup_rows_by_day,
    compute_raw_day_rollup_rows,
    current_manifest_snapshot,
    validate_rollup_day_integrity,
)

logger = logging.getLogger(__name__)


class Command(BaseCommand):
    help = "Roll up finished days into DailyPageStat (recomputing stale/corrupt raw-retained days) and purge expired continuous prefix."

    def create_parser(
        self, prog_name: str, subcommand: str, **kwargs: Any
    ) -> CommandParser:
        parser = super().create_parser(prog_name, subcommand, **kwargs)
        parser.allow_abbrev = False
        return parser

    def add_arguments(self, parser: CommandParser) -> None:
        parser.add_argument(
            "--retain-days",
            type=int,
            default=None,
            help="Number of recent calendar days (including today) to retain in PageVisit (default: settings.ANALYTICS_RETAIN_DAYS).",
        )

    def handle(self, *args: Any, **options: Any) -> None:
        raw_retain = options.get("retain_days")
        retain_days = (
            int(getattr(settings, "ANALYTICS_RETAIN_DAYS", 180))
            if raw_retain is None
            else int(raw_retain)
        )
        if retain_days < 1:
            raise CommandError("--retain-days must be a positive integer >= 1.")

        listed_paths, current_digest, manifest_json = current_manifest_snapshot(
            using="default"
        )
        mf_obj, mf_created = Manifest.objects.using("default").get_or_create(
            digest=current_digest,
            defaults={
                "slugs": manifest_json,
                "first_seen": timezone.now(),
            },
        )
        if not mf_created and (
            verify_manifest_payload(mf_obj.digest, mf_obj.slugs) is None
        ):
            mf_obj.slugs = manifest_json
            mf_obj.save(update_fields=["slugs"])

        # Step 1: Identify candidate days (< today, >= raw_floor) needing initial rollup, manifest recomputation, or per-row integrity repair
        initial_today = timezone.localdate()
        state = State.objects.using("default").filter(pk=1).first()
        initial_floor = state.raw_floor if state is not None else None

        raw_qs = PageVisit.objects.using("default").filter(day__lt=initial_today)
        if initial_floor is not None:
            raw_qs = raw_qs.filter(day__gte=initial_floor)

        raw_days = sorted(
            raw_qs.values_list("day", flat=True).distinct()
        )

        markers_by_day: dict[datetime.date, RollupDay] = (
            {
                m.day: m
                for m in RollupDay.objects.using("default").filter(
                    day__in=raw_days
                )
            }
            if raw_days
            else {}
        )
        stat_rows_by_day: dict[datetime.date, list[DailyPageStat]] = defaultdict(
            list
        )
        if markers_by_day:
            for stat in DailyPageStat.objects.using("default").filter(
                day__in=markers_by_day.keys()
            ):
                stat_rows_by_day[stat.day].append(stat)

        current_mf = (
            Manifest.objects.using("default")
            .filter(digest=current_digest)
            .first()
        )
        current_manifest_exists = (
            current_mf is not None
            and verify_manifest_payload(current_mf.digest, current_mf.slugs)
            is not None
        )

        candidate_set: set[datetime.date] = set()
        days_to_verify_exact: list[datetime.date] = []
        for day in raw_days:
            marker = markers_by_day.get(day)
            if (
                marker is None
                or marker.manifest_digest != current_digest
                or not validate_rollup_day_integrity(
                    marker,
                    stat_rows_by_day[day],
                    manifest_exists=current_manifest_exists,
                    expected_rows=None,
                )
            ):
                candidate_set.add(day)
            else:
                days_to_verify_exact.append(day)

        if days_to_verify_exact:
            expected_by_day = compute_expected_rollup_rows_by_day(
                days_to_verify_exact,
                listed_dynamic_paths=listed_paths,
                using="default",
            )
            for day in days_to_verify_exact:
                if not validate_rollup_day_integrity(
                    markers_by_day[day],
                    stat_rows_by_day[day],
                    manifest_exists=current_manifest_exists,
                    expected_rows=expected_by_day.get(day, []),
                ):
                    candidate_set.add(day)

        candidate_days = sorted(candidate_set)
        rolled_count = 0
        for target_day in candidate_days:
            try:
                if self._rollup_single_day(
                    target_day,
                    listed_paths=listed_paths,
                    current_digest=current_digest,
                ):
                    rolled_count += 1
            except Exception as exc:
                raise CommandError(
                    f"Rollup failed on {target_day.isoformat()}; aborting without cleanup: {exc}"
                ) from exc

        # Step 2: Continuous-prefix cleanup (only executed if every per-day rollup succeeded)
        purged_days, updated_floor, blocked_unready = self._cleanup_expired_prefix(
            retain_days=retain_days,
            current_digest=current_digest,
            listed_paths=listed_paths,
        )
        if blocked_unready is not None:
            warn_msg = (
                f"warning: retention cleanup stopped before unready day "
                f"{blocked_unready.isoformat()} (<= cutoff)"
            )
            logger.warning(warn_msg)
            self.stderr.write(warn_msg)

        floor_str = updated_floor.isoformat() if updated_floor is not None else "NULL"
        self.stdout.write(
            f"rolled_days={rolled_count} purged_days={purged_days} "
            f"raw_floor={floor_str} manifest_digest={current_digest}"
        )

    def _rollup_single_day(
        self,
        target_day: datetime.date,
        *,
        listed_paths: frozenset[str],
        current_digest: str,
    ) -> bool:
        with transaction.atomic(using="default"):
            now = timezone.now()
            tx_today = timezone.localdate(now)
            if target_day >= tx_today:
                return False
            state = State.objects.using("default").filter(pk=1).first()
            if state is not None and state.raw_floor is not None and target_day < state.raw_floor:
                return False

            raw_count, computed_rows = compute_raw_day_rollup_rows(
                target_day,
                listed_dynamic_paths=listed_paths,
                using="default",
            )
            if raw_count == 0:
                return False

            DailyPageStat.objects.using("default").filter(day=target_day).delete()
            DailyPageStat.objects.using("default").bulk_create(
                [
                    DailyPageStat(day=target_day, path=path, uv=uv, pv=pv)
                    for path, uv, pv in computed_rows
                ]
            )
            RollupDay.objects.using("default").update_or_create(
                day=target_day,
                defaults={
                    "completed_at": now,
                    "page_rows": len(computed_rows),
                    "manifest_digest": current_digest,
                },
            )
            return True

    def _cleanup_expired_prefix(
        self,
        *,
        retain_days: int,
        current_digest: str,
        listed_paths: frozenset[str] | None = None,
    ) -> tuple[int, datetime.date | None, datetime.date | None]:
        effective_listed_paths = (
            current_manifest_snapshot(using="default")[0]
            if listed_paths is None
            else listed_paths
        )
        with transaction.atomic(using="default"):
            tx_today = timezone.localdate(timezone.now())
            cutoff = tx_today - datetime.timedelta(days=retain_days)
            state = State.objects.using("default").filter(pk=1).first()
            existing_floor = state.raw_floor if state is not None else None

            # Strictly restrict write-lock queries to expired rows (`day <= cutoff`);
            # when no expired rows exist, return immediately without scanning retained days.
            expired_raw_days = sorted(
                PageVisit.objects.using("default")
                .filter(day__lte=cutoff)
                .values_list("day", flat=True)
                .distinct()
            )
            if not expired_raw_days:
                return 0, existing_floor, None

            tx_mf = (
                Manifest.objects.using("default")
                .filter(digest=current_digest)
                .first()
            )
            manifest_ok = (
                tx_mf is not None
                and verify_manifest_payload(tx_mf.digest, tx_mf.slugs)
                is not None
            )
            expected_by_day = compute_expected_rollup_rows_by_day(
                expired_raw_days,
                listed_dynamic_paths=effective_listed_paths,
                using="default",
            )
            markers_by_day = {
                m.day: m
                for m in RollupDay.objects.using("default").filter(
                    day__in=expired_raw_days,
                    day__lt=tx_today,
                    manifest_digest=current_digest,
                )
            }
            stat_rows_by_day: dict[datetime.date, list[DailyPageStat]] = (
                defaultdict(list)
            )
            if markers_by_day:
                for stat in DailyPageStat.objects.using("default").filter(
                    day__in=markers_by_day.keys()
                ):
                    stat_rows_by_day[stat.day].append(stat)

            ready_days = {
                d
                for d, marker in markers_by_day.items()
                if validate_rollup_day_integrity(
                    marker,
                    stat_rows_by_day[d],
                    manifest_exists=manifest_ok,
                    expected_rows=expected_by_day.get(d, []),
                )
            }

            first_unready: datetime.date | None = None
            for d in expired_raw_days:
                if d not in ready_days:
                    first_unready = d
                    break

            deletable_days = [
                d
                for d in expired_raw_days
                if first_unready is None or d < first_unready
            ]

            if not deletable_days:
                return 0, existing_floor, first_unready

            PageVisit.objects.using("default").filter(
                day__in=deletable_days
            ).delete()
            candidate_floor = max(deletable_days) + datetime.timedelta(days=1)
            new_floor = (
                max(existing_floor, candidate_floor)
                if existing_floor is not None
                else candidate_floor
            )
            State.objects.using("default").update_or_create(
                pk=1,
                defaults={"raw_floor": new_floor},
            )
            return len(deletable_days), new_floor, first_unready
