"""Integration tests for POST /api/analytics/collect/ and analytics_inspect --vid."""

from __future__ import annotations

import datetime
import io
import json
import secrets
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from django.core.cache import caches
from django.core.management import CommandError, call_command
from django.db import DatabaseError, OperationalError, connection, connections
from django.test import Client, TestCase, TransactionTestCase, override_settings

from accounts.models import User
from analytics.identity import compute_visitor_key
from analytics.models import PageVisit, RollupDay
from config.middleware import NO_STORE_CACHE_CONTROL

BROWSER_UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0 Safari/537.36"
)
COLLECT_URL = "/api/analytics/collect/"
SHANGHAI_TZ = ZoneInfo("Asia/Shanghai")


class CollectEndpointTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        caches["default"].clear()
        caches["analytics_ratelimit"].clear()
        self.csrf_client = Client(enforce_csrf_checks=True)

    def _post_collect(
        self,
        payload: object,
        *,
        ua: str = BROWSER_UA,
        origin: str | None = "https://www.wangjinghong.com",
        sec_fetch_site: str | None = "same-origin",
        content_type: str = "text/plain;charset=UTF-8",
        remote_addr: str = "198.51.100.10",
        extra_meta: dict[str, object] | None = None,
    ):
        body = (
            payload
            if isinstance(payload, (bytes, str))
            else json.dumps(payload)
        )
        headers: dict[str, object] = {
            "HTTP_USER_AGENT": ua,
            "REMOTE_ADDR": remote_addr,
        }
        if origin is not None:
            headers["HTTP_ORIGIN"] = origin
        if sec_fetch_site is not None:
            headers["HTTP_SEC_FETCH_SITE"] = sec_fetch_site
        if extra_meta:
            headers.update(extra_meta)
        return self.csrf_client.post(
            COLLECT_URL,
            data=body,
            content_type=content_type,
            **headers,
        )

    def test_non_post_methods_return_405_with_no_store(self) -> None:
        for method_name in ("get", "head", "put", "patch", "delete"):
            with self.subTest(method=method_name):
                res = getattr(self.csrf_client, method_name)(
                    COLLECT_URL, HTTP_USER_AGENT=BROWSER_UA
                )
                self.assertEqual(res.status_code, 405)
                self.assertEqual(res["Allow"], "POST")
                self.assertEqual(res["Cache-Control"], NO_STORE_CACHE_CONTROL)

    def test_invalid_payloads_and_content_length_return_400(self) -> None:
        valid_vid = str(uuid.uuid4())
        bad_bodies: list[bytes | str] = [
            b"",
            b"{malformed",
            b"[]",
            b'"string"',
            b"\xff\xfeinvalid-utf8",
            f'{{"v":1,"path":"/","vid":"{valid_vid}","ref":NaN}}',
            f'{{"v":1,"path":"/","vid":"{valid_vid}","extra":1}}',
            f'{{"v":2,"path":"/","vid":"{valid_vid}"}}',
            f'{{"v":true,"path":"/","vid":"{valid_vid}"}}',
            f'{{"v":1,"vid":"{valid_vid}"}}',
            '{"v":1,"path":"/","vid":"not-a-uuid"}',
            f'{{"v":1,"path":123,"vid":"{valid_vid}"}}',
            f'{{"v":1,"path":"/\\u0000","vid":"{valid_vid}"}}',
            f'{{"v":1,"path":"/","vid":"{valid_vid}","ref":123}}',
            json.dumps(
                {"v": 1, "path": "/" + ("a" * 1100), "vid": valid_vid}
            ),
        ]
        for idx, raw in enumerate(bad_bodies):
            with self.subTest(idx=idx):
                res = self._post_collect(raw)
                self.assertEqual(res.status_code, 400)
                self.assertEqual(res["Cache-Control"], NO_STORE_CACHE_CONTROL)

        # Bad CONTENT_LENGTH headers (non-integer, negative, > 1024)
        valid_raw = json.dumps(
            {"v": 1, "path": "/", "vid": valid_vid, "ref": None}
        ).encode("utf-8")
        for bad_cl in ("abc", "-5", "1025", "9" * 40):
            with self.subTest(content_length=bad_cl):
                res = self.csrf_client.generic(
                    "POST",
                    COLLECT_URL,
                    valid_raw,
                    content_type="text/plain;charset=UTF-8",
                    CONTENT_LENGTH=bad_cl,
                    HTTP_USER_AGENT=BROWSER_UA,
                )
                self.assertEqual(res.status_code, 400)

        # Spoofed small CONTENT_LENGTH with oversized stream (> 1024 bytes) caught by request.read(1025)
        oversized = json.dumps(
            {"v": 1, "path": "/", "vid": valid_vid, "ref": "a" * 1100}
        ).encode("utf-8")
        res_spoof = self.csrf_client.generic(
            "POST",
            COLLECT_URL,
            oversized,
            content_type="text/plain;charset=UTF-8",
            CONTENT_LENGTH="32",
            HTTP_USER_AGENT=BROWSER_UA,
        )
        self.assertEqual(res_spoof.status_code, 400)
        self.assertEqual(PageVisit.objects.count(), 0)

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=(
            "https://www.wangjinghong.com",
            "https://wangjinghong.com",
        )
    )
    def test_filtered_requests_and_untrackable_paths_return_204_without_writing(
        self,
    ) -> None:
        vid = str(uuid.uuid4())
        # 1. Bot UA
        res_bot = self._post_collect(
            {"v": 1, "path": "/", "vid": vid, "ref": None}, ua="curl/8.0"
        )
        self.assertEqual(res_bot.status_code, 204)
        # 2. Cross-origin Origin
        res_origin = self._post_collect(
            {"v": 1, "path": "/", "vid": vid, "ref": None},
            origin="https://evil.example",
        )
        self.assertEqual(res_origin.status_code, 204)
        # 3. Sec-Fetch-Site: cross-site
        res_sfs = self._post_collect(
            {"v": 1, "path": "/", "vid": vid, "ref": None},
            sec_fetch_site="cross-site",
        )
        self.assertEqual(res_sfs.status_code, 204)
        # 4. Untrackable legacy/redirect paths
        for untrackable in ("/blog.html", "/viewer", "/tokensig", "/blog/.."):
            res_path = self._post_collect(
                {"v": 1, "path": untrackable, "vid": vid, "ref": None}
            )
            self.assertEqual(res_path.status_code, 204)

        # 5. Authenticated staff user
        staff = User.objects.create_user(
            "staff_ignore",
            "staff-ignore@example.com",
            secrets.token_urlsafe(20),
            is_staff=True,
        )
        self.csrf_client.force_login(staff)
        res_staff = self._post_collect(
            {"v": 1, "path": "/", "vid": vid, "ref": None}
        )
        self.assertEqual(res_staff.status_code, 204)
        self.assertEqual(PageVisit.objects.count(), 0)

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=(
            "https://www.wangjinghong.com",
            "https://wangjinghong.com",
        )
    )
    def test_dedup_views_referrer_case_cross_day_and_zero_raw_vid_persisted(
        self,
    ) -> None:
        vid = str(uuid.uuid4())
        t1 = datetime.datetime(2026, 12, 12, 10, 0, 0, tzinfo=SHANGHAI_TZ)
        t2 = datetime.datetime(2026, 12, 12, 11, 30, 0, tzinfo=SHANGHAI_TZ)
        t3 = datetime.datetime(2026, 12, 12, 14, 0, 0, tzinfo=SHANGHAI_TZ)
        t_next_day = datetime.datetime(
            2026, 12, 13, 0, 5, 0, tzinfo=SHANGHAI_TZ
        )

        # 1st hit: self-referrer degraded to ""
        with patch("analytics.views.timezone.now", return_value=t1):
            r1 = self._post_collect(
                {
                    "v": 1,
                    "path": "/Awards/?x=1",
                    "vid": vid,
                    "ref": "www.wangjinghong.com",
                }
            )
        self.assertEqual(r1.status_code, 204)
        self.assertEqual(r1["Cache-Control"], NO_STORE_CACHE_CONTROL)

        # 2nd hit same day: external referrer fills empty referrer_host
        with patch("analytics.views.timezone.now", return_value=t2):
            r2 = self._post_collect(
                {
                    "v": 1,
                    "path": "/awards",
                    "vid": vid,
                    "ref": "News.YCombinator.COM.",
                }
            )
        self.assertEqual(r2.status_code, 204)

        # 3rd hit same day: later external referrer does NOT overwrite first non-empty referrer
        with patch("analytics.views.timezone.now", return_value=t3):
            r3 = self._post_collect(
                {
                    "v": 1,
                    "path": "/awards/",
                    "vid": vid,
                    "ref": "github.com",
                }
            )
        self.assertEqual(r3.status_code, 204)

        # Next day: creates separate row
        with patch("analytics.views.timezone.now", return_value=t_next_day):
            r4 = self._post_collect(
                {
                    "v": 1,
                    "path": "/awards",
                    "vid": vid,
                    "ref": "github.com",
                }
            )
        self.assertEqual(r4.status_code, 204)

        rows = list(PageVisit.objects.order_by("day"))
        self.assertEqual(len(rows), 2)
        day1_row, day2_row = rows
        self.assertEqual(day1_row.day, datetime.date(2026, 12, 12))
        self.assertEqual(day1_row.path, "/awards")
        self.assertEqual(day1_row.visitor_key, compute_visitor_key(vid))
        self.assertEqual(day1_row.views, 3)
        self.assertEqual(day1_row.first_seen, t1)
        self.assertEqual(day1_row.last_seen, t3)
        self.assertEqual(day1_row.referrer_host, "news.ycombinator.com")

        self.assertEqual(day2_row.day, datetime.date(2026, 12, 13))
        self.assertEqual(day2_row.views, 1)
        self.assertEqual(day2_row.referrer_host, "github.com")

        # Raw vid MUST NOT appear anywhere in analytics_pagevisit
        with connection.cursor() as cur:
            raw_rows = cur.execute(
                "SELECT day, path, visitor_key, views, first_seen, last_seen, referrer_host FROM analytics_pagevisit"
            ).fetchall()
        serialized = json.dumps(raw_rows, default=str)
        self.assertNotIn(vid, serialized)
        self.assertNotIn(vid.replace("-", ""), serialized)

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=("https://www.wangjinghong.com",),
        VALID_NOTE_SLUGS=("listed-alpha", "listed-beta"),
        ANALYTICS_UNLISTED_PATHS_PER_DAY=50,
    )
    def test_unlisted_note_daily_cardinality_cap_excludes_static_and_listed_paths(
        self,
    ) -> None:
        vid = str(uuid.uuid4())
        # Populate 5 static paths and 2 listed note paths first
        for pre_path in (
            "/",
            "/awards",
            "/blog",
            "/vlog",
            "/workshop",
            "/blog/listed-alpha",
            "/blog/listed-beta",
        ):
            res = self._post_collect(
                {"v": 1, "path": pre_path, "vid": vid, "ref": None}
            )
            self.assertEqual(res.status_code, 204)

        # 50 distinct unlisted paths MUST all still be accepted
        for idx in range(50):
            res = self._post_collect(
                {
                    "v": 1,
                    "path": f"/blog/new-draft-{idx}",
                    "vid": vid,
                    "ref": None,
                },
                remote_addr=f"198.51.100.{(idx % 200) + 20}",
            )
            self.assertEqual(res.status_code, 204)

        self.assertEqual(PageVisit.objects.count(), 7 + 50)

        # 51st distinct unlisted path is silently ignored (204, not stored)
        res_51 = self._post_collect(
            {"v": 1, "path": "/blog/new-draft-50", "vid": vid, "ref": None},
            remote_addr="203.0.113.99",
        )
        self.assertEqual(res_51.status_code, 204)
        self.assertFalse(
            PageVisit.objects.filter(path="/blog/new-draft-50").exists()
        )

        # Already-accepted unlisted path AND listed/static paths continue incrementing views!
        self._post_collect(
            {"v": 1, "path": "/blog/new-draft-0", "vid": vid, "ref": None},
            remote_addr="203.0.113.99",
        )
        self._post_collect(
            {"v": 1, "path": "/blog/listed-alpha", "vid": vid, "ref": None},
            remote_addr="203.0.113.99",
        )
        self.assertEqual(
            PageVisit.objects.get(path="/blog/new-draft-0").views, 2
        )
        self.assertEqual(
            PageVisit.objects.get(path="/blog/listed-alpha").views, 2
        )

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=("https://www.wangjinghong.com",),
    )
    def test_date_computed_inside_write_lock_and_defensive_rollupday_invalidation(
        self,
    ) -> None:
        vid = str(uuid.uuid4())
        # Simulate request arriving before midnight, waiting for write lock, and acquiring lock after midnight:
        # timezone.now() is only read INSIDE transaction.atomic(), so row lands on Dec 13, not Dec 12!
        post_midnight = datetime.datetime(
            2026, 12, 13, 0, 0, 2, tzinfo=SHANGHAI_TZ
        )
        RollupDay.objects.create(
            day=datetime.date(2026, 12, 12),
            completed_at=post_midnight,
            page_rows=1,
            manifest_digest="a" * 64,
        )
        # Also seed a defensive impossible RollupDay on Dec 13 to verify fallback deletion
        RollupDay.objects.create(
            day=datetime.date(2026, 12, 13),
            completed_at=post_midnight,
            page_rows=1,
            manifest_digest="a" * 64,
        )

        observed_in_atomic: list[bool] = []

        def fake_now() -> datetime.datetime:
            observed_in_atomic.append(connection.in_atomic_block)
            return post_midnight

        with patch("analytics.views.timezone.now", side_effect=fake_now):
            res = self._post_collect(
                {"v": 1, "path": "/", "vid": vid, "ref": None}
            )
        self.assertEqual(res.status_code, 204)
        self.assertEqual(observed_in_atomic, [True])
        self.assertFalse(
            PageVisit.objects.filter(day=datetime.date(2026, 12, 12)).exists()
        )
        self.assertTrue(
            PageVisit.objects.filter(day=datetime.date(2026, 12, 13)).exists()
        )
        # Dec 12 RollupDay untouched; Dec 13 defensive RollupDay invalidated
        self.assertTrue(
            RollupDay.objects.filter(day=datetime.date(2026, 12, 12)).exists()
        )
        self.assertFalse(
            RollupDay.objects.filter(day=datetime.date(2026, 12, 13)).exists()
        )

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=("https://www.wangjinghong.com",),
        ALLAUTH_TRUSTED_PROXY_COUNT=0,
        ANALYTICS_RATE_LIMITS=((2, 60),),
    )
    def test_rate_limit_returns_429_with_retry_after(self) -> None:
        vid = str(uuid.uuid4())
        for _ in range(2):
            res = self._post_collect(
                {"v": 1, "path": "/", "vid": vid, "ref": None},
                remote_addr="203.0.113.44",
            )
            self.assertEqual(res.status_code, 204)

        limited = self._post_collect(
            {"v": 1, "path": "/", "vid": vid, "ref": None},
            remote_addr="203.0.113.44",
        )
        self.assertEqual(limited.status_code, 429)
        self.assertGreaterEqual(int(limited["Retry-After"]), 1)
        self.assertEqual(limited["Cache-Control"], NO_STORE_CACHE_CONTROL)

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=("https://www.wangjinghong.com",),
    )
    def test_sqlite_lock_degrades_to_204_warning_while_schema_error_returns_500(
        self,
    ) -> None:
        vid = str(uuid.uuid4())
        with (
            patch(
                "analytics.views._record_page_visit",
                side_effect=OperationalError("database is locked"),
            ),
            self.assertLogs("analytics.views", level="WARNING") as warn_logs,
        ):
            res_lock = self._post_collect(
                {"v": 1, "path": "/", "vid": vid, "ref": None}
            )
        self.assertEqual(res_lock.status_code, 204)
        self.assertTrue(
            any("locked" in msg.lower() for msg in warn_logs.output)
        )

        for fatal_err in (
            OperationalError("no such table: analytics_pagevisit"),
            DatabaseError("corrupt btree page"),
        ):
            with self.subTest(err=str(fatal_err)):
                with (
                    patch(
                        "analytics.views._record_page_visit",
                        side_effect=fatal_err,
                    ),
                    self.assertLogs(
                        "analytics.views", level="ERROR"
                    ) as err_logs,
                ):
                    res_err = self._post_collect(
                        {"v": 1, "path": "/", "vid": vid, "ref": None}
                    )
                self.assertEqual(res_err.status_code, 500)
                self.assertEqual(
                    res_err["Cache-Control"], NO_STORE_CACHE_CONTROL
                )
                self.assertNotIn(
                    "analytics_pagevisit", res_err.content.decode("utf-8")
                )
                self.assertNotIn("btree", res_err.content.decode("utf-8"))
                self.assertTrue(len(err_logs.output) >= 1)


class AnalyticsInspectCommandTests(TestCase):
    def test_inspect_vid_prints_matching_rows_and_is_strictly_read_only(
        self,
    ) -> None:
        vid = str(uuid.uuid4())
        other_vid = str(uuid.uuid4())
        today = datetime.date(2026, 12, 12)
        ts = datetime.datetime(2026, 12, 12, 9, 0, 0, tzinfo=SHANGHAI_TZ)
        PageVisit.objects.create(
            day=today,
            path="/",
            visitor_key=compute_visitor_key(vid),
            views=2,
            first_seen=ts,
            last_seen=ts,
            referrer_host="example.com",
        )
        PageVisit.objects.create(
            day=today,
            path="/blog",
            visitor_key=compute_visitor_key(other_vid),
            views=5,
            first_seen=ts,
            last_seen=ts,
            referrer_host="",
        )

        out = io.StringIO()
        call_command(
            "analytics_inspect",
            "--vid",
            vid,
            "--day",
            "2026-12-12",
            stdout=out,
        )
        rendered = out.getvalue()
        self.assertIn("/", rendered)
        self.assertIn("views=2", rendered)
        self.assertIn("referrer_host=example.com", rendered)
        self.assertNotIn("/blog", rendered)

        # Invalid --vid or --day raises CommandError
        with self.assertRaises(CommandError):
            call_command("analytics_inspect", "--vid", "not-a-uuid")
        with self.assertRaises(CommandError):
            call_command(
                "analytics_inspect", "--vid", vid, "--day", "2026-99-99"
            )

        # Verify query_only=ON read-only enforcement (no DB mutations occur)
        before_snapshot = list(
            PageVisit.objects.values_list(
                "day", "path", "visitor_key", "views", "referrer_host"
            )
        )
        out_empty = io.StringIO()
        call_command(
            "analytics_inspect",
            "--vid",
            str(uuid.uuid4()),
            "--day",
            "2026-12-12",
            stdout=out_empty,
        )
        after_snapshot = list(
            PageVisit.objects.values_list(
                "day", "path", "visitor_key", "views", "referrer_host"
            )
        )
        self.assertEqual(before_snapshot, after_snapshot)


class ConcurrentFileSqliteUpsertTests(unittest.TestCase):
    def test_concurrent_same_vid_same_path_same_day_produces_single_row_views_n(
        self,
    ) -> None:
        from django.db.backends.sqlite3.base import DatabaseWrapper
        from django.db.migrations.executor import MigrationExecutor

        with tempfile.TemporaryDirectory(prefix="ceilf6-analytics-wal-") as tmp:
            db_file = Path(tmp) / "concurrent.sqlite3"
            alias = "analytics_concurrent_wal"
            db_cfg = {
                **connections.settings["default"],
                "NAME": db_file,
            }
            connections.settings[alias] = db_cfg
            try:
                conn = connections[alias]
                executor = MigrationExecutor(conn)
                executor.migrate(executor.loader.graph.leaf_nodes())

                from analytics.views import _record_page_visit

                vkey = compute_visitor_key(str(uuid.uuid4()))
                barrier = threading.Barrier(8)
                errors: list[BaseException] = []

                def worker(idx: int) -> None:
                    wrapper = DatabaseWrapper(db_cfg, alias=f"{alias}_{idx}")
                    try:
                        barrier.wait(timeout=5.0)
                        _record_page_visit(
                            normalized_path="/",
                            path_kind="static",
                            visitor_key=vkey,
                            referrer_host="example.com" if idx == 3 else "",
                            using_conn=wrapper,
                        )
                    except BaseException as exc:  # noqa: BLE001
                        errors.append(exc)
                    finally:
                        wrapper.close()

                threads = [
                    threading.Thread(target=worker, args=(i,)) for i in range(8)
                ]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=10.0)

                self.assertEqual(errors, [])
                rows = list(PageVisit.objects.using(alias).all())
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0].views, 8)
                self.assertEqual(rows[0].referrer_host, "example.com")
            finally:
                connections[alias].close()
                connections.settings.pop(alias, None)
