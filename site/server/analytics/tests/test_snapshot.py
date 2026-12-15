"""WAL read-snapshot concurrency & non-blocking write tests (`DJANGO_TEST_SQLITE_FILE` required)."""

from __future__ import annotations

import datetime
import io
import os
import threading
import time
import unittest
import uuid

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.db import connections
from django.test import TransactionTestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from analytics.identity import compute_visitor_key
from analytics.models import PageVisit, State
from analytics.stats import build_analytics_report


@unittest.skipUnless(
    bool(os.environ.get("DJANGO_TEST_SQLITE_FILE", "").strip()),
    "Requires DJANGO_TEST_SQLITE_FILE for file-backed SQLite WAL snapshot concurrency test.",
)
class SqliteWalReadSnapshotConcurrencyTests(TransactionTestCase):
    databases = (
        {"default", "analytics_ro"}
        if "analytics_ro" in settings.DATABASES
        else {"default"}
    )

    def test_deferred_read_snapshot_is_consistent_across_concurrent_write_and_rollup_cleanup(
        self,
    ) -> None:
        self.assertEqual(settings.ANALYTICS_READ_DB_ALIAS, "analytics_ro")

        for alias in ("default", "analytics_ro"):
            conn = connections[alias]
            conn.ensure_connection()
            assert conn.connection is not None
            mode_row = conn.connection.execute("PRAGMA journal_mode;").fetchone()
            self.assertIsNotNone(mode_row)
            self.assertEqual(str(mode_row[0]).lower(), "wal")

        today = timezone.localdate()
        d_old = today - datetime.timedelta(days=5)
        d_yesterday = today - datetime.timedelta(days=1)

        def insert_visit(
            day: datetime.date, path: str, seed: int, views: int
        ) -> None:
            ts = datetime.datetime.combine(
                day, datetime.time(10, 0), tzinfo=datetime.timezone.utc
            )
            PageVisit.objects.using("default").create(
                day=day,
                path=path,
                visitor_key=compute_visitor_key(str(uuid.UUID(int=seed))),
                views=views,
                first_seen=ts,
                last_seen=ts,
                referrer_host="initial.example",
            )

        insert_visit(d_old, "/", 101, 3)
        insert_visit(d_yesterday, "/blog", 102, 4)

        writer_duration_sec: list[float] = []
        writer_errors: list[BaseException] = []

        def concurrent_mutation_during_snapshot() -> None:
            def writer_worker() -> None:
                t0 = time.monotonic()
                try:
                    # 1. Commit new PageVisit rows on `default` while `analytics_ro` holds its DEFERRED read snapshot
                    insert_visit(d_yesterday, "/awards", 103, 9)
                    # 2. Run `analytics_rollup --retain-days 2`, purging `d_old` raw rows and advancing `raw_floor`!
                    call_command(
                        "analytics_rollup",
                        "--retain-days",
                        "2",
                        stdout=io.StringIO(),
                    )
                except BaseException as exc:  # pragma: no cover
                    writer_errors.append(exc)
                finally:
                    connections["default"].close()
                    writer_duration_sec.append(time.monotonic() - t0)

            worker = threading.Thread(target=writer_worker)
            worker.start()
            worker.join(timeout=4.0)
            self.assertFalse(
                worker.is_alive(),
                "Concurrent write/rollup blocked on analytics_ro read transaction!",
            )
            if writer_errors:
                raise writer_errors[0]

        report_in_snapshot = build_analytics_report(
            start=d_old,
            end=d_yesterday,
            _snapshot_mid_hook=concurrent_mutation_during_snapshot,
        )

        # Writer was not blocked by analytics_ro's active read snapshot
        self.assertEqual(len(writer_duration_sec), 1)
        self.assertLess(writer_duration_sec[0], 2.0)

        # Inside the snapshot, the report MUST remain 100% self-consistent with the pre-mutation state (PV = 3 + 4 = 7, exact mode)
        self.assertEqual(report_in_snapshot.mode, "exact")
        self.assertIsNone(report_in_snapshot.raw_floor)
        self.assertEqual(report_in_snapshot.overview.pv, 7)
        self.assertEqual(report_in_snapshot.overview.uv, 2)
        self.assertEqual(
            sum(r.pv for r in report_in_snapshot.page_rows)
            + report_in_snapshot.unlisted.pv,
            7,
        )
        self.assertEqual(
            sum(pt.pv or 0 for pt in report_in_snapshot.daily_trend),
            7,
        )

        # A fresh report after the snapshot closes sees the committed write (+9 PV -> 16) and hybrid `raw_floor`!
        self.assertIsNotNone(State.objects.using("default").get(pk=1).raw_floor)
        report_after = build_analytics_report(start=d_old, end=d_yesterday)
        self.assertEqual(report_after.mode, "hybrid")
        self.assertEqual(report_after.overview.pv, 16)
        self.assertEqual(
            sum(r.pv for r in report_after.page_rows)
            + report_after.unlisted.pv,
            16,
        )

        # Verify Admin dashboard HTTP view and `analytics_inspect` modes over `analytics_ro` (`r01-seat01-R2`)
        user_model = get_user_model()
        staff = user_model(username="snapshot_staff", is_staff=True)
        staff.set_unusable_password()
        staff.save()
        self.client.force_login(staff)

        dash_resp = self.client.get(
            reverse("admin:analytics_dashboard"),
            {
                "range": "custom",
                "start": d_old.isoformat(),
                "end": d_yesterday.isoformat(),
            },
        )
        self.assertEqual(dash_resp.status_code, 200)
        self.assertContains(dash_resp, "混合模式（含历史日汇总表 + 原始明细表")

        summary_out = io.StringIO()
        call_command(
            "analytics_inspect",
            "--summary",
            "--day",
            d_yesterday.isoformat(),
            stdout=summary_out,
        )
        self.assertIn("site_uv=2 site_pv=13", summary_out.getvalue())

        rollup_overview_out = io.StringIO()
        call_command(
            "analytics_inspect",
            "--rollup",
            stdout=rollup_overview_out,
        )
        self.assertIn("pending_recompute=0", rollup_overview_out.getvalue())
        self.assertIn("corrupt_markers=0", rollup_overview_out.getvalue())

        raw_day_out = io.StringIO()
        call_command(
            "analytics_inspect",
            "--raw-day",
            d_yesterday.isoformat(),
            stdout=raw_day_out,
        )
        self.assertIn("path=*\tuv=2\tpv=13", raw_day_out.getvalue())

    def test_all_time_start_resolution_runs_inside_deferred_snapshot_after_state_query(
        self,
    ) -> None:
        self.assertEqual(settings.ANALYTICS_READ_DB_ALIAS, "analytics_ro")

        today = timezone.localdate()
        d_earlier = today - datetime.timedelta(days=10)
        d_initial = today - datetime.timedelta(days=4)
        d_yesterday = today - datetime.timedelta(days=1)

        def insert_visit(
            day: datetime.date, path: str, seed: int, views: int
        ) -> None:
            ts = datetime.datetime.combine(
                day, datetime.time(10, 0), tzinfo=datetime.timezone.utc
            )
            PageVisit.objects.using("default").create(
                day=day,
                path=path,
                visitor_key=compute_visitor_key(str(uuid.UUID(int=seed))),
                views=views,
                first_seen=ts,
                last_seen=ts,
                referrer_host="snap-all.example",
            )

        insert_visit(d_initial, "/", 501, 3)
        insert_visit(d_yesterday, "/blog", 502, 5)

        writer_duration_sec: list[float] = []
        writer_errors: list[BaseException] = []

        def concurrent_earlier_insert_and_rollup_before_min_day() -> None:
            def writer_worker() -> None:
                t0 = time.monotonic()
                try:
                    # Insert an EARLIER historical day and roll up/purge old days while `analytics_ro`
                    # has ALREADY established its DEFERRED snapshot on `State`, BEFORE `Min("day")` executes!
                    insert_visit(d_earlier, "/awards", 503, 11)
                    call_command(
                        "analytics_rollup",
                        "--retain-days",
                        "2",
                        stdout=io.StringIO(),
                    )
                except BaseException as exc:  # pragma: no cover
                    writer_errors.append(exc)
                finally:
                    connections["default"].close()
                    writer_duration_sec.append(time.monotonic() - t0)

            worker = threading.Thread(target=writer_worker)
            worker.start()
            worker.join(timeout=4.0)
            self.assertFalse(
                worker.is_alive(),
                "Concurrent write/rollup blocked on analytics_ro read snapshot during all-time start resolution!",
            )
            if writer_errors:
                raise writer_errors[0]

        with CaptureQueriesContext(connections["analytics_ro"]) as ro_ctx:
            in_snap_all = build_analytics_report(
                start=None,
                end=today,
                range_key="all",
                _snapshot_after_state_hook=concurrent_earlier_insert_and_rollup_before_min_day,
            )

        self.assertEqual(len(writer_duration_sec), 1)
        self.assertLess(writer_duration_sec[0], 2.0)

        # Verify SQL execution order on `analytics_ro`: `analytics_state` runs FIRST to lock DEFERRED snapshot,
        # followed by `MIN(` query on the exact same `analytics_ro` connection!
        sql_list = [q["sql"].upper() for q in ro_ctx.captured_queries]
        state_idx = next(
            i for i, sql in enumerate(sql_list) if "ANALYTICS_STATE" in sql
        )
        min_indices = [i for i, sql in enumerate(sql_list) if "MIN(" in sql]
        self.assertTrue(min_indices, "Expected MIN(day) query on analytics_ro")
        self.assertGreater(min(min_indices), state_idx)

        # Inside the pre-mutation snapshot: earliest day is STILL `d_initial` (NOT `d_earlier`), `mode == "exact"`, PV = 3 + 5 = 8
        self.assertEqual(in_snap_all.start, d_initial)
        self.assertEqual(in_snap_all.end, today)
        self.assertIsNone(in_snap_all.raw_floor)
        self.assertEqual(in_snap_all.mode, "exact")
        self.assertEqual(in_snap_all.overview.uv, 2)
        self.assertEqual(in_snap_all.overview.pv, 8)

        # A fresh snapshot AFTER exit sees `d_earlier`, `raw_floor != None`, `mode == "hybrid"`, and PV = 8 + 11 = 19!
        after_all = build_analytics_report(
            start=None, end=today, range_key="all"
        )
        self.assertEqual(after_all.start, d_earlier)
        self.assertEqual(after_all.mode, "hybrid")
        self.assertIsNotNone(after_all.raw_floor)
        self.assertEqual(after_all.overview.pv, 19)
        self.assertEqual(
            sum(r.pv for r in after_all.page_rows) + after_all.unlisted.pv,
            19,
        )

        # Verify Admin HTTP `?range=all` and `analytics_inspect --summary --all` over `analytics_ro`
        user_model = get_user_model()
        staff = user_model(username="snapshot_all_staff", is_staff=True)
        staff.set_unusable_password()
        staff.save()
        self.client.force_login(staff)

        dash_all_resp = self.client.get(
            reverse("admin:analytics_dashboard"), {"range": "all"}
        )
        self.assertEqual(dash_all_resp.status_code, 200)
        self.assertContains(dash_all_resp, "历史总计")

        all_cli_out = io.StringIO()
        call_command(
            "analytics_inspect", "--summary", "--all", stdout=all_cli_out
        )
        self.assertIn(
            f"range=all start={d_earlier.isoformat()} end={today.isoformat()}",
            all_cli_out.getvalue(),
        )
        self.assertIn("site_pv=19", all_cli_out.getvalue())
