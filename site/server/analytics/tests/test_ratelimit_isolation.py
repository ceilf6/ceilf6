"""Tests for generic consume_rate_limit extraction and analytics cache isolation."""

from __future__ import annotations

import tempfile

from django.conf import settings
from django.core.cache import caches
from django.test import RequestFactory, TestCase, override_settings

from comments.ratelimit import consume_comment_rate_limit, consume_rate_limit
from config.env import FILEBASED_CACHE_BACKEND, LOCMEM_CACHE_BACKEND


class AnalyticsRateLimitIsolationTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        caches["default"].clear()
        caches["analytics_ratelimit"].clear()
        self.rf = RequestFactory()

    def test_memory_mode_analytics_and_default_caches_do_not_share_pool(
        self,
    ) -> None:
        mem_caches = {
            "default": {
                "BACKEND": LOCMEM_CACHE_BACKEND,
                "LOCATION": "site-server-memory-cache",
                "OPTIONS": {"MAX_ENTRIES": 10000},
            },
            "analytics_ratelimit": {
                "BACKEND": LOCMEM_CACHE_BACKEND,
                "LOCATION": "site-server-analytics-ratelimit-cache",
                "OPTIONS": {"MAX_ENTRIES": 10000},
            },
        }
        with override_settings(CACHES=mem_caches, ALLAUTH_TRUSTED_PROXY_COUNT=0):
            caches["default"].clear()
            caches["analytics_ratelimit"].clear()
            caches["analytics_ratelimit"].set("probe_key", "analytics_only", 60)
            self.assertIsNone(caches["default"].get("probe_key"))

            req = self.rf.post(
                "/api/analytics/collect/", REMOTE_ADDR="198.51.100.25"
            )
            self.assertEqual(
                consume_rate_limit(
                    request=req,
                    buckets=((1, 60),),
                    key_prefix="analytics_rl",
                    cache_alias="analytics_ratelimit",
                    lock_name=".analytics_ratelimit.lock",
                ),
                (True, 0),
            )
            allowed, retry_after = consume_rate_limit(
                request=req,
                buckets=((1, 60),),
                key_prefix="analytics_rl",
                cache_alias="analytics_ratelimit",
                lock_name=".analytics_ratelimit.lock",
            )
            self.assertFalse(allowed)
            self.assertGreaterEqual(retry_after, 1)

            # Same IP hitting comment rate limit in default cache is completely unaffected
            comment_req = self.rf.post(
                "/api/notes/x/comments/", REMOTE_ADDR="198.51.100.25"
            )
            with override_settings(COMMENT_RATE_LIMITS={"guest_ip": ((1, 60),)}):
                self.assertEqual(
                    consume_comment_rate_limit(comment_req, user_id=None),
                    (True, 0),
                )
                self.assertFalse(
                    consume_comment_rate_limit(comment_req, user_id=None)[0]
                )

    def test_analytics_cache_cull_does_not_evict_comment_rate_limits(
        self,
    ) -> None:
        with (
            tempfile.TemporaryDirectory(prefix="ceilf6-rl-def-") as def_dir,
            tempfile.TemporaryDirectory(prefix="ceilf6-rl-arl-") as arl_dir,
        ):
            file_caches = {
                "default": {
                    "BACKEND": FILEBASED_CACHE_BACKEND,
                    "LOCATION": def_dir,
                    "OPTIONS": {"MAX_ENTRIES": 10000},
                },
                "analytics_ratelimit": {
                    "BACKEND": FILEBASED_CACHE_BACKEND,
                    "LOCATION": arl_dir,
                    "OPTIONS": {"MAX_ENTRIES": 10, "CULL_FREQUENCY": 2},
                },
            }
            with override_settings(
                CACHES=file_caches,
                ALLAUTH_TRUSTED_PROXY_COUNT=0,
                COMMENT_RATE_LIMITS={"guest_ip": ((2, 60),)},
            ):
                comment_req = self.rf.post(
                    "/api/notes/x/comments/", REMOTE_ADDR="203.0.113.77"
                )
                self.assertEqual(
                    consume_comment_rate_limit(comment_req, user_id=None),
                    (True, 0),
                )
                self.assertEqual(
                    consume_comment_rate_limit(comment_req, user_id=None),
                    (True, 0),
                )

                # Flood analytics_ratelimit cache past MAX_ENTRIES=10 to force multiple culls
                for idx in range(40):
                    ip = f"198.51.100.{(idx % 200) + 1}"
                    arl_req = self.rf.post(
                        "/api/analytics/collect/", REMOTE_ADDR=ip
                    )
                    consume_rate_limit(
                        request=arl_req,
                        buckets=((60, 60), (1000, 3600)),
                        key_prefix="analytics_rl",
                        cache_alias="analytics_ratelimit",
                        lock_name=".analytics_ratelimit.lock",
                    )

                # Comment rate limit for 203.0.113.77 MUST still enforce 429
                allowed, retry_after = consume_comment_rate_limit(
                    comment_req, user_id=None
                )
                self.assertFalse(allowed)
                self.assertGreaterEqual(retry_after, 1)

    def test_analytics_cache_max_entries_10000_retains_quota_beyond_300_ips(
        self,
    ) -> None:
        self.assertEqual(
            settings.CACHES["analytics_ratelimit"]["OPTIONS"]["MAX_ENTRIES"],
            10000,
        )
        with tempfile.TemporaryDirectory(prefix="ceilf6-arl-10k-") as arl_dir:
            file_caches = {
                **settings.CACHES,
                "analytics_ratelimit": {
                    "BACKEND": FILEBASED_CACHE_BACKEND,
                    "LOCATION": arl_dir,
                    "OPTIONS": settings.CACHES["analytics_ratelimit"]["OPTIONS"],
                },
            }
            with override_settings(
                CACHES=file_caches, ALLAUTH_TRUSTED_PROXY_COUNT=0
            ):
                target_req = self.rf.post(
                    "/api/analytics/collect/", REMOTE_ADDR="203.0.113.200"
                )
                for _ in range(60):
                    self.assertEqual(
                        consume_rate_limit(
                            request=target_req,
                            buckets=((60, 60), (1000, 3600)),
                            key_prefix="analytics_rl",
                            cache_alias="analytics_ratelimit",
                            lock_name=".analytics_ratelimit.lock",
                        ),
                        (True, 0),
                    )

                # Write 350 distinct IPs (> Django's 300 default MAX_ENTRIES; 700 keys total)
                for idx in range(350):
                    octet_a = 10 + (idx // 250)
                    octet_b = (idx % 250) + 1
                    other_req = self.rf.post(
                        "/api/analytics/collect/",
                        REMOTE_ADDR=f"10.20.{octet_a}.{octet_b}",
                    )
                    self.assertEqual(
                        consume_rate_limit(
                            request=other_req,
                            buckets=((60, 60), (1000, 3600)),
                            key_prefix="analytics_rl",
                            cache_alias="analytics_ratelimit",
                            lock_name=".analytics_ratelimit.lock",
                        ),
                        (True, 0),
                    )

                # Request #61 from 203.0.113.200 MUST still return False (429), not evicted!
                allowed, retry_after = consume_rate_limit(
                    request=target_req,
                    buckets=((60, 60), (1000, 3600)),
                    key_prefix="analytics_rl",
                    cache_alias="analytics_ratelimit",
                    lock_name=".analytics_ratelimit.lock",
                )
                self.assertFalse(allowed)
                self.assertGreaterEqual(retry_after, 1)
