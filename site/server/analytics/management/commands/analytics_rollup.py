"""Daily analytics rollup and continuous-prefix raw retention cleanup (`analytics_rollup`)."""

from __future__ import annotations

import datetime
import logging
from typing import Any

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError, CommandParser
from django.db import transaction
from django.utils import timezone

from analytics.models import DailyPageStat, Manifest, PageVisit, RollupDay, State
from analytics.rollup import compute_raw_day_rollup_rows, current_manifest_snapshot

logger = logging.getLogger(__name__)


class Command(BaseCommand):
    help = "Roll up finished days into DailyPageStat (recomputing stale raw-retained days) and purge expired continuous prefix."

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
        Manifest.objects.using("default").get_or_create(
            digest=current_digest,
            defaults={
                "slugs": manifest_json,
                "first_seen": timezone.now(),
            },
        )

        # Step 1: Identify candidate days (< today) needing initial rollup or manifest recomputation
        initial_today = timezone.localdate()
        state = State.objects.using("default").filter(pk=1).first()
        initial_floor = state.raw_floor if state is not None else None

        raw_days_before_today = set(
            PageVisit.objects.using("default")
            .filter(day__lt=initial_today)
            .values_list("day", flat=True)
            .distinct()
        )
        markers_by_day = {
            m.day: m.manifest_digest
            for m in RollupDay.objects.using("default").filter(
                day__lt=initial_today
            )
        }

        candidate_days = sorted(
            day
            for day in raw_days_before_today
            if (day not in markers_by_day)
            or (
                (initial_floor is None or day >= initial_floor)
                and markers_by_day[day] != current_digest
            )
        )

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
    ) -> tuple[int, datetime.date | None, datetime.date | None]:
        with transaction.atomic(using="default"):
            tx_today = timezone.localdate(timezone.now())
            cutoff = tx_today - datetime.timedelta(days=retain_days)

            distinct_raw_days = sorted(
                PageVisit.objects.using("default")
                .values_list("day", flat=True)
                .distinct()
            )
            state = State.objects.using("default").filter(pk=1).first()
            existing_floor = state.raw_floor if state is not None else None

            if not distinct_raw_days:
                return 0, existing_floor, None

            ready_days = set(
                RollupDay.objects.using("default")
                .filter(
                    day__in=distinct_raw_days,
                    day__lt=tx_today,
                    manifest_digest=current_digest,
                )
                .values_list("day", flat=True)
            )

            first_unready: datetime.date | None = None
            for d in distinct_raw_days:
                if d not in ready_days:
                    first_unready = d
                    break

            deletable_days = [
                d
                for d in distinct_raw_days
                if d <= cutoff and (first_unready is None or d < first_unready)
            ]

            blocked_unready = (
                first_unready
                if first_unready is not None and first_unready <= cutoff
                else None
            )

            if not deletable_days:
                return 0, existing_floor, blocked_unready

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
            return len(deletable_days), new_floor, blocked_unready
