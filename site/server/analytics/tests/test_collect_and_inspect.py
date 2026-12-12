"""Integration tests for POST /api/analytics/collect/ and analytics_inspect --vid."""

from __future__ import annotations

import contextlib
import datetime
import io
import json
import secrets
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from django.conf import settings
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
            f'{{"v":1,"path":"/","vid":"{valid_vid}","ref":null,"extra":1}}',
            f'{{"v":1,"path":"/","vid":"{valid_vid}"}}',  # missing ref
            f'{{"v":2,"path":"/","vid":"{valid_vid}","ref":null}}',
            f'{{"v":true,"path":"/","vid":"{valid_vid}","ref":null}}',
            f'{{"v":1,"vid":"{valid_vid}","ref":null}}',
            '{"v":1,"path":"/","vid":"not-a-uuid","ref":null}',
            f'{{"v":1,"path":123,"vid":"{valid_vid}","ref":null}}',
            f'{{"v":1,"path":"/\\u0000","vid":"{valid_vid}","ref":null}}',
            f'{{"v":1,"path":"/","vid":"{valid_vid}","ref":123}}',
            json.dumps(
                {
                    "v": 1,
                    "path": "/" + ("a" * 1100),
                    "vid": valid_vid,
                    "ref": None,
                }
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
        ANALYTICS_UNLISTED_PATHS_PER_DAY=2,
    )
    def test_draft_and_unlisted_online_sessions_and_fictional_creation_blog_share_unlisted_cap(
        self,
    ) -> None:
        from creation.models import SyncedSession

        SyncedSession.objects.create(
            slug="draft-sess",
            title="Draft",
            source_tool="agy",
            source_session_id="s-draft",
            is_published=False,
            is_listed=True,
        )
        SyncedSession.objects.create(
            slug="hidden-sess",
            title="Hidden",
            source_tool="agy",
            source_session_id="s-hidden",
            is_published=True,
            is_listed=False,
        )
        SyncedSession.objects.create(
            slug="public-sess",
            title="Public",
            source_tool="agy",
            source_session_id="s-public",
            is_published=True,
            is_listed=True,
        )

        vid = str(uuid.uuid4())
        # Draft session (slot 1/2) and fictional blog/creation-up-to-the-moon (slot 2/2) consume unlisted cap
        self.assertEqual(
            self._post_collect(
                {
                    "v": 1,
                    "path": "/creation/online/draft-sess",
                    "vid": vid,
                    "ref": None,
                }
            ).status_code,
            204,
        )
        self.assertEqual(
            self._post_collect(
                {
                    "v": 1,
                    "path": "/blog/creation-up-to-the-moon",
                    "vid": vid,
                    "ref": None,
                }
            ).status_code,
            204,
        )
        # 3rd unlisted path (hidden-sess) is dropped at cap=2
        self.assertEqual(
            self._post_collect(
                {
                    "v": 1,
                    "path": "/creation/online/hidden-sess",
                    "vid": vid,
                    "ref": None,
                }
            ).status_code,
            204,
        )
        # Public listed session and real creation work path are listed, so they bypass unlisted cap!
        self.assertEqual(
            self._post_collect(
                {
                    "v": 1,
                    "path": "/creation/online/public-sess",
                    "vid": vid,
                    "ref": None,
                }
            ).status_code,
            204,
        )
        self.assertEqual(
            self._post_collect(
                {
                    "v": 1,
                    "path": "/creation/up-to-the-moon",
                    "vid": vid,
                    "ref": None,
                }
            ).status_code,
            204,
        )

        stored_paths = set(PageVisit.objects.values_list("path", flat=True))
        self.assertEqual(
            stored_paths,
            {
                "/creation/online/draft-sess",
                "/blog/creation-up-to-the-moon",
                "/creation/online/public-sess",
                "/creation/up-to-the-moon",
            },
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

        # Verify _record_page_visit enters its own nested savepoint/atomic block before sampling clock
        # (real SQLite BEGIN IMMEDIATE lock-before-clock serialization is verified in ConcurrentFileSqliteUpsertTests).
        outer_savepoint_depth = len(connection.savepoint_ids)
        observed_nested_depth: list[int] = []

        def fake_now() -> datetime.datetime:
            observed_nested_depth.append(
                len(connection.savepoint_ids) - outer_savepoint_depth
            )
            return post_midnight

        with patch("analytics.views.timezone.now", side_effect=fake_now):
            res = self._post_collect(
                {"v": 1, "path": "/", "vid": vid, "ref": None}
            )
        self.assertEqual(res.status_code, 204)
        self.assertEqual(observed_nested_depth, [1])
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

        # DB errors during /creation/online/:slug classification MUST also follow 204/500 degradation contract
        with (
            patch(
                "analytics.views.classify_trackable_path",
                side_effect=OperationalError("database table is locked"),
            ),
            self.assertLogs(
                "analytics.views", level="WARNING"
            ) as cls_warn_logs,
        ):
            res_cls_lock = self._post_collect(
                {
                    "v": 1,
                    "path": "/creation/online/live-sess",
                    "vid": vid,
                    "ref": None,
                }
            )
        self.assertEqual(res_cls_lock.status_code, 204)
        self.assertTrue(
            any("locked" in msg.lower() for msg in cls_warn_logs.output)
        )

        with (
            patch(
                "analytics.views.classify_trackable_path",
                side_effect=OperationalError(
                    "no such table: creation_syncedsession"
                ),
            ),
            self.assertLogs("analytics.views", level="ERROR") as cls_err_logs,
        ):
            res_cls_err = self._post_collect(
                {
                    "v": 1,
                    "path": "/creation/online/live-sess",
                    "vid": vid,
                    "ref": None,
                }
            )
        self.assertEqual(res_cls_err.status_code, 500)
        self.assertNotIn(
            "creation_syncedsession", res_cls_err.content.decode("utf-8")
        )
        self.assertTrue(len(cls_err_logs.output) >= 1)

        # DB errors during lazy request.user / django_session lookup in visitor filtering MUST also degrade cleanly!
        self.csrf_client.cookies["sessionid"] = "stale-or-live-session-cookie"
        try:
            with (
                patch(
                    "django.contrib.sessions.backends.db.SessionStore._get_session_from_db",
                    side_effect=OperationalError("database is locked"),
                ),
                self.assertLogs(
                    "analytics.views", level="WARNING"
                ) as sess_warn_logs,
            ):
                res_sess_lock = self._post_collect(
                    {"v": 1, "path": "/", "vid": vid, "ref": None}
                )
            self.assertEqual(res_sess_lock.status_code, 204)
            self.assertEqual(
                res_sess_lock["Cache-Control"], NO_STORE_CACHE_CONTROL
            )
            self.assertTrue(
                any("locked" in msg.lower() for msg in sess_warn_logs.output)
            )

            with (
                patch(
                    "django.contrib.sessions.backends.db.SessionStore._get_session_from_db",
                    side_effect=OperationalError(
                        "no such table: django_session"
                    ),
                ),
                self.assertLogs(
                    "analytics.views", level="ERROR"
                ) as sess_err_logs,
            ):
                res_sess_err = self._post_collect(
                    {"v": 1, "path": "/", "vid": vid, "ref": None}
                )
            self.assertEqual(res_sess_err.status_code, 500)
            self.assertEqual(
                res_sess_err["Cache-Control"], NO_STORE_CACHE_CONTROL
            )
            self.assertEqual(
                res_sess_err.headers["Content-Type"], "application/json"
            )
            self.assertNotIn(
                "django_session", res_sess_err.content.decode("utf-8")
            )
            self.assertTrue(len(sess_err_logs.output) >= 1)
        finally:
            self.csrf_client.cookies.pop("sessionid", None)

        # Rate-limit cache filesystem OSError MUST also degrade cleanly to 204 + WARNING without throwing 500
        with (
            patch(
                "analytics.views.consume_rate_limit",
                side_effect=OSError("Permission denied on ratelimit cache"),
            ),
            self.assertLogs(
                "analytics.views", level="WARNING"
            ) as cache_warn_logs,
        ):
            res_cache_err = self._post_collect(
                {"v": 1, "path": "/awards", "vid": vid, "ref": None}
            )
        self.assertEqual(res_cache_err.status_code, 204)
        self.assertEqual(
            res_cache_err["Cache-Control"], NO_STORE_CACHE_CONTROL
        )
        self.assertFalse(PageVisit.objects.filter(path="/awards").exists())
        self.assertTrue(
            any("rate-limit cache" in msg.lower() for msg in cache_warn_logs.output)
        )

        # Real bounded process-lock contention on analytics_ratelimit MUST time out fast -> 204 + WARNING
        from config.ratelimit import get_process_lock_for_cache

        proc_lock = get_process_lock_for_cache("analytics_ratelimit")
        proc_locked = threading.Event()
        release_proc_lock = threading.Event()

        def hold_proc_lock() -> None:
            with proc_lock:
                proc_locked.set()
                release_proc_lock.wait(timeout=5.0)

        t_proc = threading.Thread(target=hold_proc_lock)
        t_proc.start()
        try:
            self.assertTrue(proc_locked.wait(timeout=2.0))
            with (
                override_settings(ANALYTICS_COLLECT_BUSY_TIMEOUT_MS=100),
                self.assertLogs(
                    "analytics.views", level="WARNING"
                ) as proc_timeout_logs,
            ):
                t0 = time.monotonic()
                res_proc_timeout = self._post_collect(
                    {"v": 1, "path": "/awards", "vid": vid, "ref": None}
                )
                proc_elapsed = time.monotonic() - t0
            self.assertEqual(res_proc_timeout.status_code, 204)
            self.assertLess(proc_elapsed, 1.0)
            self.assertFalse(PageVisit.objects.filter(path="/awards").exists())
            self.assertTrue(
                any(
                    "timed out" in m.lower()
                    for m in proc_timeout_logs.output
                )
            )
        finally:
            release_proc_lock.set()
            t_proc.join(timeout=2.0)

        # Real bounded file-lock contention on FileBasedCache `.analytics_ratelimit.lock` MUST time out fast -> 204 + WARNING
        import subprocess
        import sys

        with tempfile.TemporaryDirectory(prefix="ceilf6-rl-filelock-") as rl_dir:
            lock_file = Path(rl_dir) / ".analytics_ratelimit.lock"
            holder = subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    "import fcntl, os, sys, time; "
                    "fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600); "
                    "fcntl.flock(fd, fcntl.LOCK_EX); "
                    "sys.stdout.write('LOCKED\\n'); sys.stdout.flush(); "
                    "time.sleep(10)",
                    str(lock_file),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                assert holder.stdout is not None
                self.assertEqual(holder.stdout.readline().strip(), "LOCKED")
                file_caches = {
                    **settings.CACHES,
                    "analytics_ratelimit": {
                        "BACKEND": "django.core.cache.backends.filebased.FileBasedCache",
                        "LOCATION": rl_dir,
                        "OPTIONS": {"MAX_ENTRIES": 10000},
                    },
                }
                with (
                    override_settings(
                        CACHES=file_caches,
                        ANALYTICS_COLLECT_BUSY_TIMEOUT_MS=100,
                    ),
                    self.assertLogs(
                        "analytics.views", level="WARNING"
                    ) as file_timeout_logs,
                ):
                    t0 = time.monotonic()
                    res_file_timeout = self._post_collect(
                        {"v": 1, "path": "/awards", "vid": vid, "ref": None}
                    )
                    file_elapsed = time.monotonic() - t0
                self.assertEqual(res_file_timeout.status_code, 204)
                self.assertLess(file_elapsed, 1.0)
                self.assertFalse(
                    PageVisit.objects.filter(path="/awards").exists()
                )
                self.assertTrue(
                    any(
                        "timed out" in m.lower()
                        for m in file_timeout_logs.output
                    )
                )
            finally:
                holder.terminate()
                holder.wait(timeout=5)
                if holder.stdout is not None:
                    holder.stdout.close()
                if holder.stderr is not None:
                    holder.stderr.close()

            # Corrupted FileBasedCache entries (truncated zlib stream and corrupted pickle header)
            # MUST also degrade cleanly to 204 + WARNING without raising 500!
            import pickle as _pickle
            import zlib

            corrupt_caches = {
                **settings.CACHES,
                "analytics_ratelimit": {
                    "BACKEND": "django.core.cache.backends.filebased.FileBasedCache",
                    "LOCATION": rl_dir,
                    "OPTIONS": {"MAX_ENTRIES": 10000},
                },
            }
            with override_settings(CACHES=corrupt_caches):
                # Seed real FileBasedCache entries via an actual collect call first
                seed_res = self._post_collect(
                    {"v": 1, "path": "/", "vid": vid, "ref": None}
                )
                self.assertEqual(seed_res.status_code, 204)
                djcache_files = sorted(Path(rl_dir).glob("*.djcache"))
                self.assertGreaterEqual(len(djcache_files), 1)
                cache_fname = djcache_files[0]
                raw_cache_bytes = cache_fname.read_bytes()
                with cache_fname.open("rb") as cfh:
                    _pickle.load(cfh)
                    header_end = cfh.tell()
                valid_header = raw_cache_bytes[:header_end]

                # (a) Truncated zlib payload -> triggers zlib.error inside FileBasedCache.get
                for fpath in djcache_files:
                    fpath.write_bytes(valid_header + b"\x78\x9c\xff")
                with self.assertLogs(
                    "analytics.views", level="WARNING"
                ) as zlib_warn:
                    res_zlib = self._post_collect(
                        {"v": 1, "path": "/awards", "vid": vid, "ref": None}
                    )
                self.assertEqual(res_zlib.status_code, 204)
                self.assertEqual(
                    res_zlib["Cache-Control"], NO_STORE_CACHE_CONTROL
                )
                self.assertTrue(
                    any("corrupted" in m.lower() for m in zlib_warn.output)
                )

                # (b) Valid zlib wrapping corrupted pickle payload -> triggers UnpicklingError
                for fpath in djcache_files:
                    fpath.write_bytes(
                        valid_header + zlib.compress(b"not-valid-pickle-stream")
                    )
                with self.assertLogs(
                    "analytics.views", level="WARNING"
                ) as pickle_warn:
                    res_pickle = self._post_collect(
                        {"v": 1, "path": "/awards", "vid": vid, "ref": None}
                    )
                self.assertEqual(res_pickle.status_code, 204)
                self.assertEqual(
                    res_pickle["Cache-Control"], NO_STORE_CACHE_CONTROL
                )
                self.assertTrue(
                    any("corrupted" in m.lower() for m in pickle_warn.output)
                )

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=(
            "https://www.wangjinghong.com",
            "https://wangjinghong.com",
        )
    )
    def test_origin_and_sec_fetch_site_header_presence_combinations_at_endpoint(
        self,
    ) -> None:
        vid = str(uuid.uuid4())
        # Sec-Fetch-Site: same-site MUST be filtered (204, 0 writes) even if Origin is valid
        res_same_site = self._post_collect(
            {"v": 1, "path": "/", "vid": vid, "ref": None},
            origin="https://www.wangjinghong.com",
            sec_fetch_site="same-site",
        )
        self.assertEqual(res_same_site.status_code, 204)
        self.assertEqual(PageVisit.objects.count(), 0)

        # Both headers omitted (privacy/legacy browser compatibility per D5) -> allowed
        res_both_absent = self._post_collect(
            {"v": 1, "path": "/", "vid": vid, "ref": None},
            origin=None,
            sec_fetch_site=None,
        )
        self.assertEqual(res_both_absent.status_code, 204)
        self.assertEqual(PageVisit.objects.get(path="/").views, 1)

        # Valid Origin only (Sec-Fetch-Site omitted) -> allowed
        res_origin_only = self._post_collect(
            {"v": 1, "path": "/blog", "vid": vid, "ref": None},
            origin="https://www.wangjinghong.com",
            sec_fetch_site=None,
        )
        self.assertEqual(res_origin_only.status_code, 204)
        self.assertEqual(PageVisit.objects.get(path="/blog").views, 1)

        # Valid Sec-Fetch-Site only (Origin omitted) -> allowed
        res_sfs_only = self._post_collect(
            {"v": 1, "path": "/vlog", "vid": vid, "ref": None},
            origin=None,
            sec_fetch_site="same-origin",
        )
        self.assertEqual(res_sfs_only.status_code, 204)
        self.assertEqual(PageVisit.objects.get(path="/vlog").views, 1)

        # Self-identifying vid embedded in path slug or referrer subdomain MUST NEVER enter SQLite!
        compact_vid = vid.replace("-", "")
        for self_id_path in (f"/blog/{vid}", f"/blog/{compact_vid}"):
            res_self_path = self._post_collect(
                {"v": 1, "path": self_id_path, "vid": vid, "ref": None}
            )
            self.assertEqual(res_self_path.status_code, 204)
            self.assertFalse(
                PageVisit.objects.filter(path=self_id_path).exists()
            )

        res_self_ref = self._post_collect(
            {
                "v": 1,
                "path": "/awards",
                "vid": vid,
                "ref": f"{vid}.example.com",
            }
        )
        self.assertEqual(res_self_ref.status_code, 204)
        awards_row = PageVisit.objects.get(path="/awards")
        self.assertEqual(awards_row.referrer_host, "")
        for stored in PageVisit.objects.values_list("path", "referrer_host"):
            self.assertNotIn(vid, " ".join(stored).lower())
            self.assertNotIn(compact_vid, " ".join(stored).lower().replace("-", ""))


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

        # Invalid --vid or --day raises CommandError WITHOUT echoing the raw input string
        with self.assertRaises(CommandError) as bad_vid_cm:
            call_command("analytics_inspect", "--vid", "not-a-uuid-secret-probe")
        self.assertNotIn("not-a-uuid-secret-probe", str(bad_vid_cm.exception))

        # --vid-stdin reads UUID from stdin cleanly without passing UUID on argv
        out_stdin = io.StringIO()
        with patch("sys.stdin", io.StringIO(f"{vid}\n")):
            call_command(
                "analytics_inspect",
                "--vid-stdin",
                "--day",
                "2026-12-12",
                stdout=out_stdin,
            )
        self.assertIn("views=2", out_stdin.getvalue())
        self.assertIn("referrer_host=example.com", out_stdin.getvalue())

        with self.assertRaises(CommandError):
            call_command(
                "analytics_inspect", "--vid", vid, "--day", "2026-99-99"
            )
        # Abbreviated flags (e.g. --vid-s) MUST be rejected (allow_abbrev=False)
        with self.assertRaises(CommandError):
            call_command("analytics_inspect", "--vid-s")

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
    def test_concurrent_production_atomic_upsert_and_unlisted_cap_on_file_wal(
        self,
    ) -> None:
        from django.db import transaction
        from django.db.migrations.executor import MigrationExecutor
        from analytics.views import _record_page_visit

        with tempfile.TemporaryDirectory(prefix="ceilf6-analytics-wal-") as tmp:
            db_file = Path(tmp) / "concurrent.sqlite3"
            base_alias = "analytics_concurrent_wal"
            worker_aliases = [f"{base_alias}_w{i}" for i in range(8)]
            db_cfg = {
                **connections.settings["default"],
                "NAME": db_file,
            }
            connections.settings[base_alias] = db_cfg
            for wa in worker_aliases:
                connections.settings[wa] = dict(db_cfg)

            try:
                conn = connections[base_alias]
                executor = MigrationExecutor(conn)
                executor.migrate(executor.loader.graph.leaf_nodes())

                # 1. 8 concurrent writers on same vid + path + day via real transaction.atomic(using=...)
                vkey = compute_visitor_key(str(uuid.uuid4()))
                barrier = threading.Barrier(8)
                errors: list[BaseException] = []

                def worker(idx: int) -> None:
                    wa = worker_aliases[idx]
                    try:
                        barrier.wait(timeout=5.0)
                        _record_page_visit(
                            normalized_path="/",
                            visitor_key=vkey,
                            referrer_host="example.com" if idx == 3 else "",
                            using=wa,
                        )
                    except BaseException as exc:  # noqa: BLE001
                        errors.append(exc)
                    finally:
                        connections[wa].close()

                threads = [
                    threading.Thread(target=worker, args=(i,)) for i in range(8)
                ]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=10.0)

                self.assertEqual(errors, [])
                rows = list(
                    PageVisit.objects.using(base_alias).filter(path="/")
                )
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0].views, 8)
                self.assertEqual(rows[0].referrer_host, "example.com")

                # 2. Concurrent unlisted cap check across 8 threads with cap=3
                cap_barrier = threading.Barrier(8)
                cap_errors: list[BaseException] = []
                with override_settings(ANALYTICS_UNLISTED_PATHS_PER_DAY=3):

                    def cap_worker(idx: int) -> None:
                        wa = worker_aliases[idx]
                        try:
                            cap_barrier.wait(timeout=5.0)
                            _record_page_visit(
                                normalized_path=f"/blog/race-unlisted-{idx}",
                                visitor_key=vkey,
                                referrer_host="",
                                using=wa,
                            )
                        except BaseException as exc:  # noqa: BLE001
                            cap_errors.append(exc)
                        finally:
                            connections[wa].close()

                    cap_threads = [
                        threading.Thread(target=cap_worker, args=(i,))
                        for i in range(8)
                    ]
                    for t in cap_threads:
                        t.start()
                    for t in cap_threads:
                        t.join(timeout=10.0)

                self.assertEqual(cap_errors, [])
                unlisted_count = (
                    PageVisit.objects.using(base_alias)
                    .filter(path__startswith="/blog/race-unlisted-")
                    .count()
                )
                self.assertEqual(unlisted_count, 3)

                # 3. Cross-midnight write-lock serialization: holding BEGIN IMMEDIATE blocks
                # _record_page_visit BEFORE timezone.now() is read!
                holder_alias = worker_aliases[0]
                writer_alias = worker_aliases[1]
                pre_midnight = datetime.datetime(
                    2026, 12, 12, 23, 59, 59, tzinfo=SHANGHAI_TZ
                )
                post_midnight = datetime.datetime(
                    2026, 12, 13, 0, 0, 1, tzinfo=SHANGHAI_TZ
                )
                current_clock = [pre_midnight]
                clock_calls: list[datetime.datetime] = []

                def fake_clock() -> datetime.datetime:
                    val = current_clock[0]
                    clock_calls.append(val)
                    return val

                lock_acquired = threading.Event()
                release_lock = threading.Event()
                holder_errors: list[BaseException] = []
                writer_errors: list[BaseException] = []

                def lock_holder() -> None:
                    try:
                        with transaction.atomic(using=holder_alias):
                            # Force statement execution inside BEGIN IMMEDIATE
                            RollupDay.objects.using(holder_alias).create(
                                day=datetime.date(2026, 12, 12),
                                completed_at=post_midnight,
                                page_rows=1,
                                manifest_digest="b" * 64,
                            )
                            lock_acquired.set()
                            release_lock.wait(timeout=5.0)
                            # Advance clock across midnight right before releasing write lock
                            current_clock[0] = post_midnight
                    except BaseException as exc:  # noqa: BLE001
                        holder_errors.append(exc)
                    finally:
                        connections[holder_alias].close()

                midnight_vkey = compute_visitor_key(str(uuid.uuid4()))

                def delayed_writer() -> None:
                    try:
                        _record_page_visit(
                            normalized_path="/blog",
                            visitor_key=midnight_vkey,
                            referrer_host="",
                            using=writer_alias,
                        )
                    except BaseException as exc:  # noqa: BLE001
                        writer_errors.append(exc)
                    finally:
                        connections[writer_alias].close()

                with patch(
                    "analytics.views.timezone.now", side_effect=fake_clock
                ):
                    t_holder = threading.Thread(target=lock_holder)
                    t_holder.start()
                    self.assertTrue(lock_acquired.wait(timeout=5.0))

                    t_writer = threading.Thread(target=delayed_writer)
                    t_writer.start()
                    # Give writer thread 150ms to block on SQLite BEGIN IMMEDIATE;
                    # clock MUST NOT have been sampled yet!
                    time.sleep(0.15)
                    self.assertEqual(clock_calls, [])
                    self.assertTrue(t_writer.is_alive())

                    release_lock.set()
                    t_holder.join(timeout=5.0)
                    t_writer.join(timeout=5.0)

                self.assertEqual(holder_errors, [])
                self.assertEqual(writer_errors, [])
                self.assertEqual(clock_calls, [post_midnight])
                self.assertFalse(
                    PageVisit.objects.using(base_alias)
                    .filter(
                        day=datetime.date(2026, 12, 12),
                        visitor_key=midnight_vkey,
                    )
                    .exists()
                )
                self.assertTrue(
                    PageVisit.objects.using(base_alias)
                    .filter(
                        day=datetime.date(2026, 12, 13),
                        path="/blog",
                        visitor_key=midnight_vkey,
                    )
                    .exists()
                )

                # 4. Fast lock-timeout degradation via collect_view (< 1.5s vs 5.0s default busy_timeout)
                # and unconditional restoration of PRAGMA busy_timeout = 5000 on default connection!
                import sqlite3
                from django.test import RequestFactory
                from analytics.views import collect_view

                orig_default_wrapper = connections["default"]
                orig_default_cfg = dict(connections.settings["default"])
                orig_default_wrapper.close()
                del connections["default"]
                connections.settings["default"] = dict(db_cfg)
                ext_conn = sqlite3.connect(str(db_file), isolation_level=None)
                try:
                    ext_conn.execute("PRAGMA journal_mode=WAL;")
                    ext_conn.execute("BEGIN IMMEDIATE;")
                    rf = RequestFactory()
                    body_bytes = json.dumps(
                        {
                            "v": 1,
                            "path": "/",
                            "vid": str(uuid.uuid4()),
                            "ref": None,
                        }
                    ).encode("utf-8")
                    req = rf.generic(
                        "POST",
                        COLLECT_URL,
                        body_bytes,
                        content_type="text/plain;charset=UTF-8",
                        HTTP_USER_AGENT=BROWSER_UA,
                        HTTP_ORIGIN="https://www.wangjinghong.com",
                        HTTP_SEC_FETCH_SITE="same-origin",
                    )
                    with (
                        override_settings(
                            ANALYTICS_ALLOWED_ORIGINS=(
                                "https://www.wangjinghong.com",
                            ),
                            ANALYTICS_COLLECT_BUSY_TIMEOUT_MS=200,
                        ),
                        self.assertLogs(
                            "analytics.views", level="WARNING"
                        ) as fast_lock_logs,
                    ):
                        t0 = time.monotonic()
                        fast_res = collect_view(req)
                        elapsed = time.monotonic() - t0

                    self.assertEqual(fast_res.status_code, 204)
                    self.assertLess(elapsed, 1.5)
                    self.assertGreaterEqual(elapsed, 0.15)
                    self.assertTrue(
                        any("locked" in m.lower() for m in fast_lock_logs.output)
                    )

                    # Verify default connection's PRAGMA busy_timeout was restored to 5000ms!
                    with connections["default"].cursor() as cur:
                        cur.execute("PRAGMA busy_timeout;")
                        restored_timeout = cur.fetchone()[0]
                    self.assertEqual(restored_timeout, 5000)
                finally:
                    with contextlib.suppress(sqlite3.Error):
                        ext_conn.execute("ROLLBACK;")
                    ext_conn.close()
                    connections["default"].close()
                    del connections["default"]
                    connections.settings["default"] = orig_default_cfg
                    connections["default"] = orig_default_wrapper
            finally:
                for alias_name in [base_alias, *worker_aliases]:
                    connections[alias_name].close()
                    connections.settings.pop(alias_name, None)
