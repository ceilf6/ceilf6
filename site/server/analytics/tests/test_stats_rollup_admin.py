"""Tests for S3 `stats.py`, `analytics_rollup`, `analytics_inspect`, and Admin dashboard."""

from __future__ import annotations

import datetime
import io
from unittest.mock import patch
import uuid

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connections
from django.test import TestCase, TransactionTestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from analytics.identity import compute_visitor_key
from analytics.models import DailyPageStat, Manifest, PageVisit, RollupDay, State
from analytics.paths import SITEWIDE_ROLLUP_PATH, UNLISTED_ROLLUP_PATH
from analytics.stats import StatsQueryValidationError, build_analytics_report

User = get_user_model()


def _mk_visit(
    *,
    day: datetime.date,
    path: str,
    vid_seed: int,
    views: int = 1,
    ref: str = "",
) -> PageVisit:
    vid = str(uuid.UUID(int=vid_seed))
    vkey = compute_visitor_key(vid)
    ts = datetime.datetime.combine(
        day, datetime.time(12, 0), tzinfo=datetime.timezone.utc
    )
    return PageVisit.objects.create(
        day=day,
        path=path,
        visitor_key=vkey,
        views=views,
        first_seen=ts,
        last_seen=ts,
        referrer_host=ref,
    )


@override_settings(
    VALID_NOTE_SLUGS=frozenset({"listed-a", "listed-b"}),
    VALID_CREATION_SLUGS=frozenset({"up-to-the-moon"}),
)
class StatsAndRollupEngineTests(TestCase):
    def test_exact_mode_cross_day_uv_dedup_unlisted_pagination_and_zero_fill_trend(
        self,
    ) -> None:
        d1 = datetime.date(2026, 12, 1)
        d2 = datetime.date(2026, 12, 2)
        d3 = datetime.date(2026, 12, 3)

        # Visitor 1 visits `/` and `/blog/listed-a` on d1, and `/` again on d3 -> sitewide UV=1 for visitor 1!
        _mk_visit(day=d1, path="/", vid_seed=1, views=2, ref="github.com")
        _mk_visit(day=d1, path="/blog/listed-a", vid_seed=1, views=1, ref="github.com")
        _mk_visit(day=d3, path="/", vid_seed=1, views=3)
        # Visitor 2 visits `/blog/listed-a` on d3
        _mk_visit(day=d3, path="/blog/listed-a", vid_seed=2, views=1, ref="news.ycombinator.com")

        # 55 distinct unlisted blog paths across d1 & d2 (all by visitor 2 & 3) -> tests folding & 50/page pagination
        for idx in range(55):
            _mk_visit(
                day=d1 if idx < 30 else d2,
                path=f"/blog/unlisted-{idx:03d}",
                vid_seed=2 if idx % 2 == 0 else 3,
                views=1 + (idx % 3),
            )

        rep_p1 = build_analytics_report(
            start=d1,
            end=d3,
            selected_path="/blog/listed-a",
            unlisted_page=1,
        )
        self.assertEqual(rep_p1.mode, "exact")
        # Sitewide distinct visitors = {1, 2, 3} -> 3 (strictly less than sum of per-page UVs!)
        self.assertEqual(rep_p1.overview.uv, 3)
        per_page_uv_sum = sum(r.uv or 0 for r in rep_p1.page_rows) + (
            rep_p1.unlisted.uv or 0
        )
        self.assertGreater(per_page_uv_sum, rep_p1.overview.uv or 0)

        # Sitewide PV == sum(page_rows.pv) + unlisted.pv
        self.assertEqual(
            rep_p1.overview.pv,
            sum(r.pv for r in rep_p1.page_rows) + rep_p1.unlisted.pv,
        )

        # Unlisted folding & pagination: 55 raw paths -> 2 pages (50 + 5), folded UV deduplicated across {2, 3} = 2
        self.assertEqual(rep_p1.unlisted.raw_path_count, 55)
        self.assertEqual(rep_p1.unlisted.uv, 2)
        self.assertEqual(rep_p1.unlisted.total_pages, 2)
        self.assertEqual(len(rep_p1.unlisted.detail_items), 50)

        rep_p2 = build_analytics_report(
            start=d1,
            end=d3,
            selected_path="/blog/listed-a",
            unlisted_page=2,
        )
        self.assertEqual(len(rep_p2.unlisted.detail_items), 5)

        # Single-page trend for /blog/listed-a fills missing d2 with 0
        self.assertEqual(
            [(pt.day, pt.uv, pt.pv) for pt in rep_p1.daily_trend],
            [
                (d1, 1, 1),
                (d2, 0, 0),
                (d3, 1, 1),
            ],
        )
        self.assertEqual(
            [(r.referrer_host, r.uv) for r in rep_p1.top_referrers],
            [("github.com", 1), ("news.ycombinator.com", 1)],
        )

    def test_rollup_manifest_recompute_cleanup_archived_trend_dash_and_historical_removed_slug(
        self,
    ) -> None:
        today = timezone.localdate()
        d_old1 = today - datetime.timedelta(days=10)
        d_old2 = today - datetime.timedelta(days=9)
        d_recent = today - datetime.timedelta(days=2)

        # Initially `new-post` is NOT in VALID_NOTE_SLUGS (falls into /blog/*unlisted), while `listed-a` IS listed
        _mk_visit(day=d_old1, path="/", vid_seed=10, views=2, ref="old-ref.example")
        _mk_visit(day=d_old1, path="/blog/listed-a", vid_seed=10, views=3)
        _mk_visit(day=d_old1, path="/blog/new-post", vid_seed=11, views=4)
        _mk_visit(day=d_old2, path="/blog/new-post", vid_seed=11, views=2)
        _mk_visit(day=d_recent, path="/blog/new-post", vid_seed=12, views=5, ref="recent.example")
        # Today visit must NEVER be rolled up!
        _mk_visit(day=today, path="/", vid_seed=13, views=1)

        # 1. First rollup without cleanup (retain 180 days)
        out1 = io.StringIO()
        call_command("analytics_rollup", "--retain-days", "180", stdout=out1)
        self.assertFalse(RollupDay.objects.filter(day=today).exists())
        self.assertEqual(RollupDay.objects.count(), 3)
        self.assertIsNone(State.objects.filter(pk=1).first())
        self.assertEqual(
            DailyPageStat.objects.get(
                day=d_old1, path=UNLISTED_ROLLUP_PATH
            ).pv,
            4,
        )
        self.assertFalse(
            DailyPageStat.objects.filter(
                day=d_old1, path="/blog/new-post"
            ).exists()
        )

        # Idempotent rerun when manifest has not changed -> rolled_days=0, Manifest deduplicated (count=1)
        out_idem = io.StringIO()
        call_command("analytics_rollup", "--retain-days", "180", stdout=out_idem)
        self.assertIn("rolled_days=0", out_idem.getvalue())
        self.assertEqual(Manifest.objects.count(), 1)

        # 2. Add `new-post` to manifest while raw rows are still retained -> inspect reports 3 pending_recompute
        with override_settings(
            VALID_NOTE_SLUGS=frozenset({"listed-a", "listed-b", "new-post"})
        ):
            insp_pending = io.StringIO()
            call_command("analytics_inspect", "--rollup", stdout=insp_pending)
            self.assertIn("pending_recompute=3", insp_pending.getvalue())
            self.assertIn(
                "archived_different_digest=0", insp_pending.getvalue()
            )

            # Rerun rollup with retain_days=5 -> recomputes all 3 raw-retained days, then purges d_old1 & d_old2!
            call_command("analytics_rollup", "--retain-days", "5", stdout=io.StringIO())
            self.assertEqual(Manifest.objects.count(), 2)
            state = State.objects.get(pk=1)
            self.assertEqual(
                state.raw_floor, d_old2 + datetime.timedelta(days=1)
            )
            self.assertFalse(
                PageVisit.objects.filter(day__in=[d_old1, d_old2]).exists()
            )
            self.assertTrue(PageVisit.objects.filter(day=d_recent).exists())
            self.assertEqual(
                DailyPageStat.objects.get(
                    day=d_old1, path="/blog/new-post"
                ).pv,
                4,
            )
            self.assertFalse(
                DailyPageStat.objects.filter(
                    day=d_old1, path=UNLISTED_ROLLUP_PATH
                ).exists()
            )

            # Monotonic raw_floor: running again with larger --retain-days=180 MUST NOT decrease raw_floor!
            call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())
            self.assertEqual(
                State.objects.get(pk=1).raw_floor,
                d_old2 + datetime.timedelta(days=1),
            )

        # 3. Now simulate:
        #    (a) `listed-a` ALSO receives raw visits on `d_recent` (PV=5) AND an actual unlisted path `truly-unlisted` receives raw visits on `d_recent` (PV=7),
        #        then `listed-a` is REMOVED from manifest (becomes "historical" in archived d_old1 -> must merge archived PV=3 + raw PV=5 = 8, and NOT leak into unlisted!),
        #    (b) `late-added` is ADDED to manifest AFTER d_old1 & d_old2 were already purged!
        _mk_visit(day=d_recent, path="/blog/listed-a", vid_seed=14, views=5)
        _mk_visit(day=d_recent, path="/blog/truly-unlisted", vid_seed=16, views=7)
        _mk_visit(day=d_recent, path="/blog/late-added", vid_seed=15, views=2)
        with override_settings(
            VALID_NOTE_SLUGS=frozenset({"listed-b", "new-post", "late-added"})
        ):
            # Inspect before recomputing d_recent: d_old1 & d_old2 are archived_different_digest=2, d_recent is pending_recompute=1
            insp_split = io.StringIO()
            call_command("analytics_inspect", "--rollup", stdout=insp_split)
            self.assertIn("pending_recompute=1", insp_split.getvalue())
            self.assertIn("archived_different_digest=2", insp_split.getvalue())

            # Rollup recomputes ONLY d_recent (archived d_old1 & d_old2 are NOT touched!)
            out_re = io.StringIO()
            call_command("analytics_rollup", "--retain-days", "5", stdout=out_re)
            self.assertIn("rolled_days=1", out_re.getvalue())

            # Hybrid report spanning [d_old1, d_recent]:
            # - `overview.uv` is None ("—")
            # - `listed-a` appears as `kind="historical"` with merged PV = 3 (archived) + 5 (raw) = 8,
            #   excluded from unlisted (`unlisted.pv == 7`, only `/blog/truly-unlisted`),
            #   and single-page trend for `/blog/listed-a` sums to 8 while `/blog/*unlisted` trend sums to 7!
            # - `late-added` single-page trend shows None ("—", broken SVG polyline) on d_old1 & d_old2,
            #   0 on intermediate raw days, and 2 on d_recent!
            # - `listed-b` (which WAS in d_old1's manifest with 0 visits!) shows real `0` on d_old1 & d_old2!
            hybrid_late = build_analytics_report(
                start=d_old1,
                end=d_recent,
                selected_path="/blog/late-added",
            )
            self.assertEqual(hybrid_late.mode, "hybrid")
            self.assertIsNone(hybrid_late.overview.uv)
            self.assertEqual(
                hybrid_late.overview.pv,
                sum(r.pv for r in hybrid_late.page_rows)
                + hybrid_late.unlisted.pv,
            )
            hist_rows = [
                r for r in hybrid_late.page_rows if r.path == "/blog/listed-a"
            ]
            self.assertEqual(len(hist_rows), 1)
            self.assertEqual(hist_rows[0].kind, "historical")
            self.assertEqual(hist_rows[0].pv, 8)
            self.assertEqual(hybrid_late.unlisted.pv, 7)
            self.assertEqual(
                [(item.path, item.uv, item.pv) for item in hybrid_late.unlisted.detail_items],
                [("/blog/truly-unlisted", 1, 7)],
            )

            hybrid_hist_trend = build_analytics_report(
                start=d_old1,
                end=d_recent,
                selected_path="/blog/listed-a",
            )
            self.assertEqual(
                sum(pt.pv or 0 for pt in hybrid_hist_trend.daily_trend),
                8,
            )

            hybrid_unlisted_trend = build_analytics_report(
                start=d_old1,
                end=d_recent,
                selected_path=UNLISTED_ROLLUP_PATH,
            )
            self.assertEqual(
                sum(pt.pv or 0 for pt in hybrid_unlisted_trend.daily_trend),
                hybrid_late.unlisted.pv,
            )

            trend_map = {
                pt.day: (pt.uv, pt.pv, pt.is_unrecoverable)
                for pt in hybrid_late.daily_trend
            }
            self.assertEqual(trend_map[d_old1], (None, None, True))
            self.assertEqual(trend_map[d_old2], (None, None, True))
            self.assertEqual(trend_map[d_recent], (1, 2, False))
            # Referrers only cover raw segment (>= raw_floor), excluding d_old1's `old-ref.example`
            self.assertEqual(
                [r.referrer_host for r in hybrid_late.top_referrers],
                ["recent.example"],
            )

            # Compare `listed-b` (was in d_old1's manifest with 0 visits) -> shows real 0, NOT None!
            hybrid_listed_b = build_analytics_report(
                start=d_old1,
                end=d_old2,
                selected_path="/blog/listed-b",
            )
            self.assertTrue(hybrid_listed_b.referrer_empty_rollup_only)
            self.assertEqual(
                [(pt.day, pt.uv, pt.pv) for pt in hybrid_listed_b.daily_trend],
                [(d_old1, 0, 0), (d_old2, 0, 0)],
            )

            # Archived single-day query (`start == end < raw_floor`, `r02-seat02-R2`):
            # recovers exact single-day UV, PV, PV/UV, and per-page UV directly from DailyPageStat!
            single_archived_rep = build_analytics_report(
                start=d_old1, end=d_old1
            )
            self.assertEqual(single_archived_rep.mode, "hybrid")
            self.assertEqual(single_archived_rep.overview.uv, 2)
            self.assertEqual(single_archived_rep.overview.pv, 9)
            self.assertAlmostEqual(
                single_archived_rep.overview.pv_per_uv or 0.0, 4.5
            )
            self.assertEqual(
                [(r.path, r.kind, r.uv, r.pv) for r in single_archived_rep.page_rows],
                [
                    ("/blog/new-post", "listed", 1, 4),
                    ("/blog/listed-a", "historical", 1, 3),
                    ("/", "static", 1, 2),
                ],
            )
            archived_summary_out = io.StringIO()
            call_command(
                "analytics_inspect",
                "--summary",
                "--day",
                d_old1.isoformat(),
                stdout=archived_summary_out,
            )
            archived_summary_text = archived_summary_out.getvalue()
            self.assertIn(
                "site_uv=2 site_pv=9 pv_per_uv=4.50", archived_summary_text
            )
            self.assertIn(
                "path=/blog/listed-a\tkind=historical\tuv=1\tpv=3",
                archived_summary_text,
            )

        # Restoring `listed-a` back into manifest switches its row back to `kind="listed"`!
        with override_settings(
            VALID_NOTE_SLUGS=frozenset({"listed-a", "listed-b", "new-post", "late-added"})
        ):
            restored_rep = build_analytics_report(start=d_old1, end=d_recent)
            restored_row = next(
                r for r in restored_rep.page_rows if r.path == "/blog/listed-a"
            )
            self.assertEqual(restored_row.kind, "listed")

    def test_rollup_failure_aborts_without_cleanup_and_continuous_prefix_never_skips_unready_day(
        self,
    ) -> None:
        today = timezone.localdate()
        d1 = today - datetime.timedelta(days=8)
        d2 = today - datetime.timedelta(days=7)
        _mk_visit(day=d1, path="/", vid_seed=21, views=1)
        _mk_visit(day=d2, path="/blog", vid_seed=22, views=2)

        # 1. Inject failure on d2 during rollup -> non-zero CommandError and ZERO cleanup of d1!
        from analytics.management.commands.analytics_rollup import (
            Command as RollupCommand,
        )

        orig_single = RollupCommand._rollup_single_day

        def fail_on_d2(
            cmd_self: RollupCommand, target_day: datetime.date, **kw: object
        ) -> bool:
            if target_day == d2:
                raise RuntimeError("simulated disk error on d2")
            return orig_single(cmd_self, target_day, **kw)  # type: ignore[arg-type]

        with patch.object(RollupCommand, "_rollup_single_day", fail_on_d2):
            with self.assertRaises(CommandError):
                call_command("analytics_rollup", "--retain-days", "3")

        # d1 was rolled up, d2 failed, NEITHER d1 NOR d2 was purged, raw_floor is still None!
        self.assertTrue(RollupDay.objects.filter(day=d1).exists())
        self.assertFalse(RollupDay.objects.filter(day=d2).exists())
        self.assertTrue(PageVisit.objects.filter(day=d1).exists())
        self.assertTrue(PageVisit.objects.filter(day=d2).exists())
        self.assertIsNone(State.objects.filter(pk=1).first())

        # Rerun normally without cleanup first, then delete d1's marker to prove continuous-prefix guard:
        # d1 < d2 <= cutoff with d1 missing marker -> NEITHER d1 NOR d2 may be deleted during cleanup!
        call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())
        RollupDay.objects.filter(day=d1).delete()

        err_buf = io.StringIO()
        with patch.object(
            RollupCommand, "_rollup_single_day", lambda *_a, **_k: False
        ):
            call_command(
                "analytics_rollup",
                "--retain-days",
                "3",
                stdout=io.StringIO(),
                stderr=err_buf,
            )
        self.assertIn("warning:", err_buf.getvalue())
        self.assertTrue(PageVisit.objects.filter(day=d1).exists())
        self.assertTrue(PageVisit.objects.filter(day=d2).exists())
        self.assertIsNone(State.objects.filter(pk=1).first())
        rep = build_analytics_report(start=d1, end=d2)
        self.assertEqual(rep.overview.pv, 3)

        # 3. Restore d1 via normal rollup without cleanup, then delete d1's `*` DailyPageStat row
        #    while keeping d1's RollupDay marker (`page_rows=2, actual_rows=1`):
        #    - `analytics_inspect --rollup --day d1` MUST report `status=corrupt` (NEVER `status=ready`!)
        #    - cleanup MUST refuse to purge d1 or d2 when rollup step is bypassed!
        #    - normal `analytics_rollup` MUST detect and repair d1 before purging expired continuous prefix!
        call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())
        DailyPageStat.objects.filter(day=d1, path=SITEWIDE_ROLLUP_PATH).delete()

        corrupt_day_out = io.StringIO()
        call_command(
            "analytics_inspect",
            "--rollup",
            "--day",
            d1.isoformat(),
            stdout=corrupt_day_out,
        )
        self.assertIn("status=corrupt", corrupt_day_out.getvalue())
        self.assertIn("page_rows=2 actual_rows=1", corrupt_day_out.getvalue())

        corrupt_overview_out = io.StringIO()
        call_command(
            "analytics_inspect", "--rollup", stdout=corrupt_overview_out
        )
        self.assertIn("pending_recompute=1", corrupt_overview_out.getvalue())
        self.assertIn("corrupt_markers=1", corrupt_overview_out.getvalue())

        corrupt_err = io.StringIO()
        with patch.object(
            RollupCommand, "_rollup_single_day", lambda *_a, **_k: False
        ):
            call_command(
                "analytics_rollup",
                "--retain-days",
                "3",
                stdout=io.StringIO(),
                stderr=corrupt_err,
            )
        self.assertIn("warning:", corrupt_err.getvalue())
        self.assertTrue(PageVisit.objects.filter(day=d1).exists())
        self.assertTrue(PageVisit.objects.filter(day=d2).exists())
        self.assertIsNone(State.objects.filter(pk=1).first())

        # Also test PV mismatch corruption (`*.pv != sum(non_sitewide.pv)`): still blocked!
        call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())
        DailyPageStat.objects.filter(day=d1, path=SITEWIDE_ROLLUP_PATH).update(
            pv=999
        )
        pv_corrupt_err = io.StringIO()
        with patch.object(
            RollupCommand, "_rollup_single_day", lambda *_a, **_k: False
        ):
            call_command(
                "analytics_rollup",
                "--retain-days",
                "3",
                stdout=io.StringIO(),
                stderr=pv_corrupt_err,
            )
        self.assertIn("warning:", pv_corrupt_err.getvalue())
        self.assertTrue(PageVisit.objects.filter(day=d1).exists())
        self.assertIsNone(State.objects.filter(pk=1).first())

        # Full `analytics_rollup --retain-days 3` repairs d1 from raw PageVisit and then cleanly purges d1 & d2!
        heal_out = io.StringIO()
        call_command("analytics_rollup", "--retain-days", "3", stdout=heal_out)
        self.assertIn("rolled_days=1 purged_days=2", heal_out.getvalue())
        self.assertFalse(PageVisit.objects.filter(day__in=[d1, d2]).exists())
        rep_archived = build_analytics_report(start=d1, end=d2)
        self.assertEqual(rep_archived.mode, "hybrid")
        self.assertEqual(rep_archived.overview.pv, 3)
        self.assertEqual(
            sum(r.pv for r in rep_archived.page_rows)
            + rep_archived.unlisted.pv,
            3,
        )

    def test_single_page_uv_corruption_blocks_cleanup_until_repaired_and_cleanup_skips_retained_scan(
        self,
    ) -> None:
        today = timezone.localdate()
        d_exp = today - datetime.timedelta(days=10)
        d_ret = today - datetime.timedelta(days=1)

        # On d_exp: Visitor 41 visits `/` (views=2) and `/blog` (views=1); Visitor 42 visits `/` (views=1).
        # Exact rollup: `*`=(uv=2, pv=4), `/`=(uv=2, pv=3), `/blog`=(uv=1, pv=1).
        _mk_visit(day=d_exp, path="/", vid_seed=41, views=2)
        _mk_visit(day=d_exp, path="/blog", vid_seed=41, views=1)
        _mk_visit(day=d_exp, path="/", vid_seed=42, views=1)
        _mk_visit(day=d_ret, path="/", vid_seed=43, views=2)

        call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())

        # Verify `_cleanup_expired_prefix` when NO expired rows exist (`retain_days=180`)
        # never executes `COUNT(DISTINCT)` across retained rows (`r02-seat02-R4`)!
        from analytics.management.commands.analytics_rollup import (
            Command as RollupCommand,
        )

        cmd = RollupCommand()
        with CaptureQueriesContext(connections["default"]) as ctx_no_expired:
            purged, _, blocked = cmd._cleanup_expired_prefix(
                retain_days=180,
                current_digest=RollupDay.objects.get(day=d_exp).manifest_digest,
            )
        self.assertEqual(purged, 0)
        self.assertIsNone(blocked)
        executed_sql = "\n".join(q["sql"] for q in ctx_no_expired.captured_queries)
        self.assertNotIn("COUNT(DISTINCT", executed_sql.upper())

        # Now tamper ONLY with `/` UV on `d_exp` (2 -> 1):
        # Sitewide `*` UV=2, PV=4 is untouched, and `max(1,1)=1 <= 2 <= 1+1=2` still holds! (`r02-seat02-R1`)
        DailyPageStat.objects.filter(day=d_exp, path="/").update(uv=1)

        insp_corrupt = io.StringIO()
        call_command(
            "analytics_inspect",
            "--rollup",
            "--day",
            d_exp.isoformat(),
            stdout=insp_corrupt,
        )
        self.assertIn("status=corrupt", insp_corrupt.getvalue())

        # Bypassing Step 1 rollup MUST block cleanup in `_cleanup_expired_prefix`!
        uv_err = io.StringIO()
        with patch.object(
            RollupCommand, "_rollup_single_day", lambda *_a, **_k: False
        ):
            call_command(
                "analytics_rollup",
                "--retain-days",
                "3",
                stdout=io.StringIO(),
                stderr=uv_err,
            )
        self.assertIn("warning:", uv_err.getvalue())
        self.assertTrue(PageVisit.objects.filter(day=d_exp).exists())
        self.assertIsNone(State.objects.filter(pk=1).first())

        # Normal `analytics_rollup --retain-days 3` detects single-page UV mismatch, repairs `/` UV back to 2, and purges `d_exp`!
        repair_out = io.StringIO()
        call_command(
            "analytics_rollup", "--retain-days", "3", stdout=repair_out
        )
        self.assertIn("rolled_days=1 purged_days=1", repair_out.getvalue())
        self.assertEqual(
            DailyPageStat.objects.get(day=d_exp, path="/").uv, 2
        )
        self.assertFalse(PageVisit.objects.filter(day=d_exp).exists())

    def test_manifest_slugs_corruption_and_missing_marker_detected_repaired_and_zero_visit_preserved(
        self,
    ) -> None:
        today = timezone.localdate()
        d_exp = today - datetime.timedelta(days=10)
        # Only `/` is visited on `d_exp`; `listed-b` is in VALID_NOTE_SLUGS with 0 visits!
        _mk_visit(day=d_exp, path="/", vid_seed=61, views=2)

        # Before any rollup runs, overview MUST detect the finished raw day missing its marker (`r03-seat02-R3`)!
        pre_overview = io.StringIO()
        call_command("analytics_inspect", "--rollup", stdout=pre_overview)
        self.assertIn("pending_recompute=1", pre_overview.getvalue())
        self.assertIn("missing_markers=1", pre_overview.getvalue())

        call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())
        marker = RollupDay.objects.get(day=d_exp)

        # Deleting `RollupDay` while `DailyPageStat` & `PageVisit` remain MUST show up in `--rollup` overview!
        RollupDay.objects.filter(day=d_exp).delete()
        deleted_marker_overview = io.StringIO()
        call_command(
            "analytics_inspect", "--rollup", stdout=deleted_marker_overview
        )
        self.assertIn("pending_recompute=1", deleted_marker_overview.getvalue())
        self.assertIn("missing_markers=1", deleted_marker_overview.getvalue())

        # Recreate marker via rollup, then corrupt `Manifest.slugs` to `"[]"` while keeping `digest` (`r03-seat02-R2`)!
        call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())
        marker = RollupDay.objects.get(day=d_exp)
        Manifest.objects.filter(digest=marker.manifest_digest).update(slugs="[]")

        corrupt_mf_day = io.StringIO()
        call_command(
            "analytics_inspect",
            "--rollup",
            "--day",
            d_exp.isoformat(),
            stdout=corrupt_mf_day,
        )
        self.assertIn("status=corrupt", corrupt_mf_day.getvalue())

        corrupt_mf_overview = io.StringIO()
        call_command("analytics_inspect", "--rollup", stdout=corrupt_mf_overview)
        self.assertIn("corrupt_markers=1", corrupt_mf_overview.getvalue())
        self.assertIn("pending_recompute=1", corrupt_mf_overview.getvalue())

        # Cleanup transaction directly called with corrupted Manifest MUST refuse to purge `d_exp`!
        from analytics.management.commands.analytics_rollup import (
            Command as RollupCommand,
        )

        cmd = RollupCommand()
        purged_bad, _, blocked_bad = cmd._cleanup_expired_prefix(
            retain_days=3,
            current_digest=marker.manifest_digest,
        )
        self.assertEqual(purged_bad, 0)
        self.assertEqual(blocked_bad, d_exp)
        self.assertTrue(PageVisit.objects.filter(day=d_exp).exists())

        # Full `analytics_rollup --retain-days 3` repairs current `Manifest.slugs`, purges `d_exp`,
        # and preserves genuine `0` (NOT None/"—") for 0-visit `listed-b` on archived `d_exp`!
        call_command("analytics_rollup", "--retain-days", "3", stdout=io.StringIO())
        self.assertFalse(PageVisit.objects.filter(day=d_exp).exists())
        rep_zero = build_analytics_report(
            start=d_exp,
            end=today,
            selected_path="/blog/listed-b",
        )
        d_exp_pt = next(pt for pt in rep_zero.daily_trend if pt.day == d_exp)
        self.assertEqual((d_exp_pt.uv, d_exp_pt.pv, d_exp_pt.is_unrecoverable), (0, 0, False))

        # Corrupting an ARCHIVED historical Manifest (`< raw_floor`) that cannot be repaired from a new current manifest
        # MUST report `status=corrupt` in `inspect` AND safely degrade single-page trend to `None` (`is_unrecoverable=True`)!
        Manifest.objects.filter(digest=marker.manifest_digest).update(slugs="[]")
        with override_settings(VALID_NOTE_SLUGS=frozenset({"listed-a"})):
            arch_corrupt_day = io.StringIO()
            call_command(
                "analytics_inspect",
                "--rollup",
                "--day",
                d_exp.isoformat(),
                stdout=arch_corrupt_day,
            )
            self.assertIn("status=corrupt", arch_corrupt_day.getvalue())
            rep_corrupt_arch = build_analytics_report(
                start=d_exp,
                end=today,
                selected_path="/blog/listed-b",
            )
            d_exp_corrupt_pt = next(
                pt for pt in rep_corrupt_arch.daily_trend if pt.day == d_exp
            )
            self.assertEqual(
                (
                    d_exp_corrupt_pt.uv,
                    d_exp_corrupt_pt.pv,
                    d_exp_corrupt_pt.is_unrecoverable,
                ),
                (None, None, True),
            )

    def test_inspect_raw_day_matches_rollup_day_with_independent_expected_counts_and_detects_tampering(
        self,
    ) -> None:
        today = timezone.localdate()
        d = today - datetime.timedelta(days=1)
        # Visitor 31 hits `/`, `/blog/listed-a`, and TWO unlisted paths (`/blog/draft-x`, `/blog/draft-y`)
        _mk_visit(day=d, path="/", vid_seed=31, views=2)
        _mk_visit(day=d, path="/blog/listed-a", vid_seed=31, views=3)
        _mk_visit(day=d, path="/blog/draft-x", vid_seed=31, views=4)
        _mk_visit(day=d, path="/blog/draft-y", vid_seed=31, views=5)
        # Visitor 32 hits `/blog/listed-a` and `/blog/draft-x`
        _mk_visit(day=d, path="/blog/listed-a", vid_seed=32, views=1)
        _mk_visit(day=d, path="/blog/draft-x", vid_seed=32, views=2)

        call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())

        rollup_out = io.StringIO()
        raw_out = io.StringIO()
        call_command(
            "analytics_inspect",
            "--rollup",
            "--day",
            d.isoformat(),
            stdout=rollup_out,
        )
        call_command(
            "analytics_inspect",
            "--raw-day",
            d.isoformat(),
            stdout=raw_out,
        )
        rollup_rows = [
            line
            for line in rollup_out.getvalue().splitlines()
            if line.startswith("path=")
        ]
        raw_rows = [
            line
            for line in raw_out.getvalue().splitlines()
            if line.startswith("path=")
        ]
        expected_rows = [
            "path=*\tuv=2\tpv=17",
            "path=/\tuv=1\tpv=2",
            "path=/blog/*unlisted\tuv=2\tpv=11",
            "path=/blog/listed-a\tuv=2\tpv=4",
        ]
        self.assertEqual(rollup_rows, expected_rows)
        self.assertEqual(raw_rows, expected_rows)

        # Tamper with one DailyPageStat row -> comparison detects divergence AND status becomes corrupt!
        DailyPageStat.objects.filter(day=d, path="/").update(pv=999)
        tampered_out = io.StringIO()
        call_command(
            "analytics_inspect",
            "--rollup",
            "--day",
            d.isoformat(),
            stdout=tampered_out,
        )
        self.assertIn("status=corrupt", tampered_out.getvalue())
        tampered_rows = [
            line
            for line in tampered_out.getvalue().splitlines()
            if line.startswith("path=")
        ]
        self.assertNotEqual(tampered_rows, raw_rows)


@override_settings(
    VALID_NOTE_SLUGS=frozenset({"listed-a"}),
    VALID_CREATION_SLUGS=frozenset({"up-to-the-moon"}),
)
class AdminAnalyticsDashboardTests(TestCase):
    def setUp(self) -> None:
        self.staff_user = User(username="staff_ops", is_staff=True)
        self.staff_user.set_unusable_password()
        self.staff_user.save()
        self.member_user = User(username="normal_member", is_staff=False)
        self.member_user.set_unusable_password()
        self.member_user.save()
        self.dashboard_url = reverse("admin:analytics_dashboard")

    def test_permissions_anonymous_302_non_staff_403_no_redirect_loop_and_staff_200(
        self,
    ) -> None:
        # 1. Anonymous -> 302 to /accounts/login/?next=...
        anon_resp = self.client.get(self.dashboard_url)
        self.assertEqual(anon_resp.status_code, 302)
        self.assertIn("/accounts/login/", anon_resp["Location"])

        # 2. Authenticated non-staff -> explicit 403 (MUST NOT redirect to admin:index or login!)
        self.client.force_login(self.member_user)
        non_staff_resp = self.client.get(self.dashboard_url)
        self.assertEqual(non_staff_resp.status_code, 403)

        # 3. Staff -> 200 on dashboard AND Admin index has entry link to dashboard
        self.client.force_login(self.staff_user)
        index_resp = self.client.get(reverse("admin:index"))
        self.assertEqual(index_resp.status_code, 200)
        self.assertContains(index_resp, self.dashboard_url)

        dash_resp = self.client.get(self.dashboard_url)
        self.assertEqual(dash_resp.status_code, 200)
        self.assertContains(dash_resp, "页面访问统计（UV / PV）")
        self.assertContains(dash_resp, "wjh-admin-optout-btn")
        self.assertContains(dash_resp, "analytics/admin_optout.js")

    def test_query_validation_boundaries_and_summary_parity(self) -> None:
        self.client.force_login(self.staff_user)
        today = timezone.localdate()
        yesterday = today - datetime.timedelta(days=1)

        _mk_visit(
            day=yesterday, path="/", vid_seed=51, views=2, ref="search.example"
        )
        _mk_visit(day=yesterday, path="/blog/listed-a", vid_seed=52, views=1)
        _mk_visit(day=yesterday, path="/blog/unlisted-z", vid_seed=52, views=3)

        # 1 day (same day) and 180 days -> 200
        r_1d = self.client.get(
            self.dashboard_url,
            {
                "range": "custom",
                "start": yesterday.isoformat(),
                "end": yesterday.isoformat(),
            },
        )
        self.assertEqual(r_1d.status_code, 200)

        start_180 = today - datetime.timedelta(days=179)
        r_180d = self.client.get(
            self.dashboard_url,
            {
                "range": "custom",
                "start": start_180.isoformat(),
                "end": today.isoformat(),
                "path": "/blog/*unlisted",
            },
        )
        self.assertEqual(r_180d.status_code, 200)

        # 181 days, start > end, future end, invalid range, invalid path -> all 400!
        start_181 = today - datetime.timedelta(days=180)
        for bad_params in (
            {
                "range": "custom",
                "start": start_181.isoformat(),
                "end": today.isoformat(),
            },
            {
                "range": "custom",
                "start": today.isoformat(),
                "end": yesterday.isoformat(),
            },
            {
                "range": "custom",
                "start": today.isoformat(),
                "end": (today + datetime.timedelta(days=1)).isoformat(),
            },
            {"range": "999d"},
            {"range": "7d", "path": "/blog.html"},
            {"range": "7d", "path": "/blog/bad..slug"},
            {"range": "7d", "unlisted_page": "0"},
        ):
            with self.subTest(bad_params=bad_params):
                resp = self.client.get(self.dashboard_url, bad_params)
                self.assertEqual(resp.status_code, 400)

        # Parity between Admin dashboard context report and `analytics_inspect --summary --day`
        summary_out = io.StringIO()
        call_command(
            "analytics_inspect",
            "--summary",
            "--day",
            yesterday.isoformat(),
            stdout=summary_out,
        )
        text = summary_out.getvalue()
        self.assertIn("site_uv=2 site_pv=6", text)
        self.assertIn("path=/\tkind=static\tuv=1\tpv=2", text)
        self.assertIn("path=/blog/listed-a\tkind=listed\tuv=1\tpv=1", text)
        self.assertIn(
            f"path={UNLISTED_ROLLUP_PATH}\tkind=unlisted_folded\tuv=1\tpv=3",
            text,
        )
        self.assertIn("referrer_host=search.example\tuv=1\tpv=2", text)

        # Verify exact half-up `9 / 8 -> 1.13` rounding parity between dashboard HTML and `--summary` (`r03-seat02-R5`)!
        ratio_day = today - datetime.timedelta(days=2)
        for seed in range(8):
            _mk_visit(
                day=ratio_day,
                path="/",
                vid_seed=200 + seed,
                views=2 if seed == 0 else 1,
            )
        ratio_dash = self.client.get(
            self.dashboard_url,
            {
                "range": "custom",
                "start": ratio_day.isoformat(),
                "end": ratio_day.isoformat(),
            },
        )
        self.assertEqual(ratio_dash.status_code, 200)
        self.assertContains(ratio_dash, "1.13")
        ratio_cli = io.StringIO()
        call_command(
            "analytics_inspect",
            "--summary",
            "--day",
            ratio_day.isoformat(),
            stdout=ratio_cli,
        )
        self.assertIn("site_uv=8 site_pv=9 pv_per_uv=1.13", ratio_cli.getvalue())

        # Unlisted pagination from page 2 back to page 1 preserves `unlisted_page=1` and `<details ... open>` (`r04-seat02-R3`)!
        for idx in range(52):
            _mk_visit(
                day=yesterday,
                path=f"/blog/page-nav-{idx:03d}",
                vid_seed=300 + idx,
                views=1,
            )
        p2_resp = self.client.get(
            self.dashboard_url,
            {
                "range": "custom",
                "start": yesterday.isoformat(),
                "end": yesterday.isoformat(),
                "unlisted_page": "2",
            },
        )
        self.assertEqual(p2_resp.status_code, 200)
        prev_href = p2_resp.context["unlisted_prev_href"]
        self.assertIsNotNone(prev_href)
        self.assertIn("unlisted_page=1", prev_href)
        p1_from_prev = self.client.get(f"{self.dashboard_url}{prev_href}")
        self.assertEqual(p1_from_prev.status_code, 200)
        self.assertTrue(p1_from_prev.context["unlisted_default_open"])
        self.assertContains(p1_from_prev, '<details style="margin-top: 12px;" open>')

    def test_all_time_range_empty_exact_long_hybrid_truncation_and_min_date_boundaries(
        self,
    ) -> None:
        self.client.force_login(self.staff_user)
        today = timezone.localdate()

        # 1. Empty DB: `?range=all` and `analytics_inspect --summary --all` degrade to `[today, today]` with 0 UV / 0 PV
        empty_resp = self.client.get(self.dashboard_url, {"range": "all"})
        self.assertEqual(empty_resp.status_code, 200)
        empty_rep = empty_resp.context["report"]
        self.assertEqual(empty_rep.range_key, "all")
        self.assertEqual(empty_rep.start, today)
        self.assertEqual(empty_rep.end, today)
        self.assertEqual(empty_rep.trend_start, today)
        self.assertFalse(empty_rep.trend_truncated)
        self.assertEqual(empty_rep.mode, "exact")
        self.assertEqual(empty_rep.overview.uv, 0)
        self.assertEqual(empty_rep.overview.pv, 0)
        self.assertContains(empty_resp, "历史总计")

        empty_cli = io.StringIO()
        call_command(
            "analytics_inspect", "--summary", "--all", stdout=empty_cli
        )
        self.assertIn(
            f"range=all start={today.isoformat()} end={today.isoformat()} days=1 mode=exact raw_floor=NULL site_uv=0 site_pv=0 pv_per_uv=0.00",
            empty_cli.getvalue(),
        )

        # 2. Minimum calendar date `0001-01-01` MUST NOT raise OverflowError (`r01-seat02-R2`)
        min_date = datetime.date(1, 1, 1)
        min_rep = build_analytics_report(
            start=None, end=min_date, range_key="all"
        )
        self.assertEqual(min_rep.start, min_date)
        self.assertEqual(min_rep.trend_start, min_date)
        self.assertFalse(min_rep.trend_truncated)

        min_custom_resp = self.client.get(
            self.dashboard_url,
            {"range": "custom", "start": "0001-01-01", "end": "0001-01-01"},
        )
        self.assertEqual(min_custom_resp.status_code, 200)

        min_cli = io.StringIO()
        call_command(
            "analytics_inspect",
            "--summary",
            "--day",
            "0001-01-01",
            stdout=min_cli,
        )
        self.assertIn("day=0001-01-01 mode=exact", min_cli.getvalue())

        # Direct `start > end` call raises StatsQueryValidationError
        with self.assertRaises(StatsQueryValidationError):
            build_analytics_report(
                start=today,
                end=today - datetime.timedelta(days=1),
            )

        # 3. Exact mode all-time (`raw_floor=NULL`, multi-day within retention, plus future row ignored and extra start/end ignored)
        d_start = today - datetime.timedelta(days=12)
        d_mid = today - datetime.timedelta(days=5)
        future_day = today + datetime.timedelta(days=2)
        _mk_visit(day=d_start, path="/", vid_seed=701, views=2, ref="early.example")
        _mk_visit(day=d_mid, path="/", vid_seed=701, views=3)
        _mk_visit(day=d_mid, path="/blog/listed-a", vid_seed=702, views=4)
        for idx in range(52):
            _mk_visit(
                day=d_start if idx < 25 else today,
                path=f"/blog/all-unlisted-{idx:03d}",
                vid_seed=702 if idx % 2 == 0 else 703,
                views=1,
            )
        # Future-dated row (> today) must be excluded from all-time `[resolved_start, today]`
        _mk_visit(day=future_day, path="/", vid_seed=799, views=99)

        exact_all_resp = self.client.get(
            self.dashboard_url,
            {
                "range": "all",
                "start": "not-a-date",
                "end": "9999-99-99",
                "unlisted_page": "2",
            },
        )
        self.assertEqual(exact_all_resp.status_code, 200)
        exact_all_rep = exact_all_resp.context["report"]
        self.assertEqual(exact_all_rep.mode, "exact")
        self.assertEqual(exact_all_rep.start, d_start)
        self.assertEqual(exact_all_rep.end, today)
        self.assertFalse(exact_all_rep.trend_truncated)
        # Distinct visitors across [d_start, today] = {701, 702, 703} -> 3; PV = 2 + 3 + 4 + 52 = 61 (excluding future 99)
        self.assertEqual(exact_all_rep.overview.uv, 3)
        self.assertEqual(exact_all_rep.overview.pv, 61)
        self.assertIn("range=all", exact_all_resp.context["unlisted_prev_href"])
        self.assertIn("range=all", exact_all_resp.context["unlisted_trend_href"])
        for row_disp in exact_all_resp.context["page_rows_display"]:
            self.assertIn("range=all", row_disp["trend_href"])

        PageVisit.objects.filter(day=future_day).delete()

        exact_cli = io.StringIO()
        call_command(
            "analytics_inspect", "--summary", "--all", stdout=exact_cli
        )
        span_exact = (today - d_start).days + 1
        self.assertIn(
            f"range=all start={d_start.isoformat()} end={today.isoformat()} days={span_exact} mode=exact raw_floor=NULL site_uv=3 site_pv=61 pv_per_uv=20.33",
            exact_cli.getvalue(),
        )

        # 4. Long-horizon (> 180 days, e.g. 400 days) hybrid all-time with archived removed article (`r01-seat01-R1`, `r01-seat02-R1`)
        PageVisit.objects.all().delete()
        d_400 = today - datetime.timedelta(days=399)
        d_350 = today - datetime.timedelta(days=349)
        d_recent = today - datetime.timedelta(days=3)

        with override_settings(
            VALID_NOTE_SLUGS=frozenset({"listed-a", "removed-old"})
        ):
            _mk_visit(day=d_400, path="/", vid_seed=801, views=10, ref="ancient.example")
            _mk_visit(day=d_400, path="/blog/removed-old", vid_seed=801, views=6)
            _mk_visit(day=d_350, path="/blog/listed-a", vid_seed=802, views=4)
            _mk_visit(day=d_350, path="/blog/ancient-unlisted", vid_seed=803, views=5)
            # Archive & purge days older than 180 days -> `raw_floor` advances past d_400 & d_350
            call_command(
                "analytics_rollup", "--retain-days", "180", stdout=io.StringIO()
            )

        state = State.objects.get(pk=1)
        self.assertIsNotNone(state.raw_floor)
        assert state.raw_floor is not None
        self.assertGreater(state.raw_floor, d_350)

        # Single archived day all-time boundary (`end = d_400 < raw_floor`) recovers exact single-day UV/PV
        single_arch_all = build_analytics_report(
            start=None, end=d_400, range_key="all"
        )
        self.assertEqual(single_arch_all.mode, "hybrid")
        self.assertEqual(single_arch_all.start, d_400)
        self.assertEqual(single_arch_all.overview.uv, 1)
        self.assertEqual(single_arch_all.overview.pv, 16)

        # Now `removed-old` is NO LONGER in VALID_NOTE_SLUGS (`{"listed-a"}` only),
        # and in the recent retained window (`d_recent`), BOTH `/blog/removed-old` (PV=7) and `/blog/truly-unlisted` (PV=9) receive visits!
        _mk_visit(day=d_recent, path="/", vid_seed=804, views=3, ref="modern.example")
        _mk_visit(day=d_recent, path="/blog/removed-old", vid_seed=805, views=7)
        _mk_visit(day=d_recent, path="/blog/truly-unlisted", vid_seed=806, views=9)

        expected_trend_start = today - datetime.timedelta(days=179)

        hybrid_all_resp = self.client.get(
            self.dashboard_url,
            {"range": "all", "path": "/blog/removed-old"},
        )
        self.assertEqual(hybrid_all_resp.status_code, 200)
        hybrid_rep = hybrid_all_resp.context["report"]
        self.assertEqual(hybrid_rep.mode, "hybrid")
        self.assertEqual(hybrid_rep.start, d_400)
        self.assertEqual(hybrid_rep.end, today)
        self.assertTrue(hybrid_rep.trend_truncated)
        self.assertEqual(hybrid_rep.trend_start, expected_trend_start)
        self.assertEqual(len(hybrid_rep.daily_trend), 180)
        self.assertEqual(hybrid_rep.daily_trend[0].day, expected_trend_start)
        self.assertEqual(hybrid_rep.daily_trend[-1].day, today)

        # Total PV across all 400 days = (10 + 6 + 4 + 5) archived + (3 + 7 + 9) retained = 44
        self.assertIsNone(hybrid_rep.overview.uv)
        self.assertIsNone(hybrid_rep.overview.pv_per_uv)
        self.assertEqual(hybrid_rep.overview.pv, 44)
        self.assertEqual(
            hybrid_rep.overview.pv,
            sum(r.pv for r in hybrid_rep.page_rows) + hybrid_rep.unlisted.pv,
        )
        removed_row = next(
            r for r in hybrid_rep.page_rows if r.path == "/blog/removed-old"
        )
        self.assertEqual(removed_row.kind, "historical")
        self.assertEqual(removed_row.pv, 13)  # 6 archived + 7 retained
        self.assertEqual(hybrid_rep.unlisted.pv, 14)  # 5 archived + 9 retained

        # Point-for-point parity with standalone [trend_start, today] for `*`, static, listed, and historical path
        for check_path in ("*", "/", "/blog/listed-a", "/blog/removed-old"):
            all_path_rep = build_analytics_report(
                start=None,
                end=today,
                selected_path=check_path,
                range_key="all",
            )
            bounded_path_rep = build_analytics_report(
                start=expected_trend_start,
                end=today,
                selected_path=check_path,
                range_key="custom",
            )
            self.assertEqual(
                all_path_rep.daily_trend,
                bounded_path_rep.daily_trend,
                msg=f"Trend mismatch for {check_path}",
            )

        # For `/blog/*unlisted`, `range=all` excludes `removed-old` (historical_paths_seen from d_400),
        # so d_recent has PV=9 (only `/blog/truly-unlisted`), whereas standalone [trend_start, today] has PV=16 (7 + 9)!
        all_unlisted_rep = build_analytics_report(
            start=None,
            end=today,
            selected_path=UNLISTED_ROLLUP_PATH,
            range_key="all",
        )
        bounded_unlisted_rep = build_analytics_report(
            start=expected_trend_start,
            end=today,
            selected_path=UNLISTED_ROLLUP_PATH,
            range_key="custom",
        )
        all_recent_pt = next(
            pt for pt in all_unlisted_rep.daily_trend if pt.day == d_recent
        )
        bounded_recent_pt = next(
            pt for pt in bounded_unlisted_rep.daily_trend if pt.day == d_recent
        )
        self.assertEqual((all_recent_pt.uv, all_recent_pt.pv), (1, 9))
        self.assertEqual((bounded_recent_pt.uv, bounded_recent_pt.pv), (2, 16))

        # UI assertions: badge, SVG X-axis label (`trend_start_iso`), note banner (`d_400`), and custom form prefill (`trend_start_iso`)
        self.assertContains(hybrid_all_resp, 'data-testid="trend-window-badge"')
        self.assertContains(
            hybrid_all_resp,
            f"仅展示最近 180 天：{expected_trend_start.isoformat()} 至 {today.isoformat()}",
        )
        self.assertContains(
            hybrid_all_resp,
            f'text-anchor="start" font-size="11" fill="#6b7280">{expected_trend_start.isoformat()}</text>',
        )
        self.assertContains(
            hybrid_all_resp,
            f"{d_400.isoformat()} 至 {today.isoformat()}（历史总计，共 400 个自然日）",
        )
        self.assertContains(
            hybrid_all_resp,
            f'<input type="date" name="start" value="{expected_trend_start.isoformat()}" required>',
        )
        # Submitting the prefilled custom form directly succeeds with HTTP 200 (never 400!)
        prefilled_submit = self.client.get(
            self.dashboard_url,
            {
                "range": "custom",
                "start": expected_trend_start.isoformat(),
                "end": today.isoformat(),
                "path": "/blog/removed-old",
            },
        )
        self.assertEqual(prefilled_submit.status_code, 200)

        # CLI `analytics_inspect --summary --all` in hybrid mode + invalid `--all` flag combinations
        hybrid_cli = io.StringIO()
        call_command(
            "analytics_inspect", "--summary", "--all", stdout=hybrid_cli
        )
        hybrid_cli_text = hybrid_cli.getvalue()
        self.assertIn(
            f"range=all start={d_400.isoformat()} end={today.isoformat()} days=400 mode=hybrid raw_floor={state.raw_floor.isoformat()} site_uv=— site_pv=44 pv_per_uv=—",
            hybrid_cli_text,
        )
        self.assertIn(
            "path=/blog/removed-old\tkind=historical\tuv=—\tpv=13",
            hybrid_cli_text,
        )

        for bad_cli_args in (
            ("--summary",),
            ("--summary", "--all", "--day", today.isoformat()),
            ("--rollup", "--all"),
            ("--raw-day", today.isoformat(), "--all"),
            ("--vid", str(uuid.UUID(int=1)), "--all"),
        ):
            with self.subTest(bad_cli_args=bad_cli_args):
                with self.assertRaises(CommandError):
                    call_command("analytics_inspect", *bad_cli_args)


@override_settings(
    VALID_NOTE_SLUGS=frozenset({"listed-a"}),
    VALID_CREATION_SLUGS=frozenset({"up-to-the-moon"}),
)
class AutocommitInMemoryInspectReadOnlyGuardTests(TransactionTestCase):
    """Verify `analytics_inspect` works in autocommit mode without an outer TestCase transaction (`r01-seat02-R5`)."""

    def test_inspect_modes_succeed_under_autocommit_and_restore_query_only_and_immediate_mode(
        self,
    ) -> None:
        conn = connections["default"]
        conn.ensure_connection()
        self.assertFalse(conn.in_atomic_block)
        self.assertEqual(getattr(conn, "transaction_mode", None), "IMMEDIATE")

        target_day = timezone.localdate() - datetime.timedelta(days=1)
        target_iso = target_day.isoformat()
        _mk_visit(
            day=target_day,
            path="/",
            vid_seed=91,
            views=3,
            ref="autocommit.example",
        )
        _mk_visit(
            day=target_day,
            path="/blog/listed-a",
            vid_seed=91,
            views=2,
        )
        call_command("analytics_rollup", "--retain-days", "180", stdout=io.StringIO())

        summary_buf = io.StringIO()
        call_command(
            "analytics_inspect",
            "--summary",
            "--day",
            target_iso,
            stdout=summary_buf,
        )
        self.assertIn("site_uv=1 site_pv=5", summary_buf.getvalue())

        rollup_buf = io.StringIO()
        call_command(
            "analytics_inspect",
            "--rollup",
            "--day",
            target_iso,
            stdout=rollup_buf,
        )
        self.assertIn("status=ready", rollup_buf.getvalue())

        raw_buf = io.StringIO()
        call_command(
            "analytics_inspect",
            "--raw-day",
            target_iso,
            stdout=raw_buf,
        )
        self.assertIn("path=*\tuv=1\tpv=5", raw_buf.getvalue())

        # Direct `build_analytics_report` call on `:memory:` ALSO enforces `PRAGMA query_only=ON` inside snapshot (`r04-seat02-R2`)!
        observed_query_only: list[int] = []

        def check_mid_query_only() -> None:
            assert conn.connection is not None
            mid_row = conn.connection.execute("PRAGMA query_only;").fetchone()
            observed_query_only.append(int(mid_row[0]))

        direct_rep = build_analytics_report(
            start=target_day,
            end=target_day,
            _snapshot_mid_hook=check_mid_query_only,
        )
        self.assertEqual(direct_rep.overview.pv, 5)
        self.assertEqual(observed_query_only, [1])

        assert conn.connection is not None
        qo_row = conn.connection.execute("PRAGMA query_only;").fetchone()
        self.assertEqual(int(qo_row[0]), 0)
        self.assertEqual(getattr(conn, "transaction_mode", None), "IMMEDIATE")
        self.assertFalse(conn.in_atomic_block)
