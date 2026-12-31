"""Unit tests for analytics path normalization, visitor HMAC identity, and visitor/referrer filters."""

from __future__ import annotations

import secrets
import unittest.mock
import uuid

from django.contrib.auth.models import AnonymousUser
from django.core.exceptions import ImproperlyConfigured
from django.test import RequestFactory, TestCase, override_settings

from accounts.models import User
from analytics.apps import check_analytics_content_manifest
from analytics.filters import is_filtered_visitor, normalize_referrer_host
from analytics.identity import compute_visitor_key, parse_visitor_uuid
from analytics.paths import (
    STATIC_WHITELIST_PATHS,
    classify_trackable_path,
    get_listed_dynamic_paths,
    load_analytics_content_manifest,
    normalize_path,
)
from creation.models import SyncedSession


class PathNormalizationAndClassificationTests(TestCase):
    def test_normalize_path_strips_query_hash_trailing_slash_and_preserves_slug_case(
        self,
    ) -> None:
        cases = (
            ("/", "/"),
            ("/?wjh_optout=0#hero", "/"),
            ("/awards/", "/awards"),
            ("/AWARDS/?tab=1#top", "/awards"),
            ("/Awards/Viewer/?img=1", "/awards/viewer"),
            ("/Albums/", "/albums"),
            ("/Albums/Viewer/?img=0", "/albums/viewer"),
            ("/BLOG/", "/blog"),
            ("/Blog/Demo_1/?utm=1#sec", "/blog/Demo_1"),
            ("/blog/post--2#anchor?x=1", "/blog/post--2"),
            ("/Creation/up-to-the-moon/", "/creation/up-to-the-moon"),
            ("/Creation/Harness-Study/", "/creation/harness-study"),
            ("/Creation/Random/", "/creation/random"),
            ("/Creation/Online/session-1/", "/creation/online/session-1"),
            ("/WORKSHOP/TokenSig/", "/workshop/tokensig"),
            ("/WORKSHOP/Git-Wrapped/", "/workshop/git-wrapped"),
        )
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(normalize_path(raw), expected)

    def test_static_whitelist_and_legacy_redirects(self) -> None:
        for allowed in (
            "/",
            "/awards",
            "/awards/viewer",
            "/albums",
            "/albums/viewer",
            "/blog",
            "/vlog",
            "/workshop",
            "/workshop/tokensig",
            "/workshop/git-wrapped",
            "/creation",
            "/creation/online",
            "/creation/harness-study",
            "/creation/random",
        ):
            with self.subTest(allowed=allowed):
                self.assertIn(allowed, STATIC_WHITELIST_PATHS)
                self.assertEqual(classify_trackable_path(allowed), "static")

        # Legacy redirects and catch-all routes must NEVER be trackable
        for rejected in (
            "",
            "awards",
            "/index.html",
            "/blog.html",
            "/vlog.html",
            "/viewer",
            "/viewer.html",
            "/tokensig",
            "*",
            "/blog/*unlisted",
            "/ops-console",
            "/api/analytics/collect",
            "/unknown-page",
        ):
            with self.subTest(rejected=rejected):
                self.assertIsNone(classify_trackable_path(normalize_path(rejected)))

    def test_note_and_creation_slug_boundaries_and_full_manifest_compatibility(
        self,
    ) -> None:
        note_slugs, creation_stems = load_analytics_content_manifest()
        self.assertGreater(len(note_slugs), 0)
        self.assertGreater(len(creation_stems), 0)
        self.assertIn("up-to-the-moon", creation_stems)
        self.assertNotIn("creation-up-to-the-moon", note_slugs)

        for slug in note_slugs:
            with self.subTest(note_slug=slug):
                norm = normalize_path(f"/blog/{slug}")
                self.assertEqual(norm, f"/blog/{slug}")
                self.assertEqual(classify_trackable_path(norm), "listed")

        for stem in creation_stems:
            with self.subTest(creation_stem=stem):
                creation_path = normalize_path(f"/creation/{stem}")
                self.assertEqual(
                    classify_trackable_path(creation_path), "listed"
                )
                # Fictional blog path using comment namespace prefix MUST be unlisted, not listed!
                fictional_blog = normalize_path(f"/blog/creation-{stem}")
                self.assertEqual(
                    classify_trackable_path(fictional_blog), "unlisted"
                )

        with override_settings(VALID_NOTE_SLUGS=["Demo_1", "post--2", "a" * 120]):
            self.assertEqual(
                classify_trackable_path("/blog/Demo_1"), "listed"
            )
            # Case-sensitive slug: demo_1 is not Demo_1, so valid format -> unlisted
            self.assertEqual(
                classify_trackable_path("/blog/demo_1"), "unlisted"
            )
            self.assertEqual(
                classify_trackable_path("/blog/post--2"), "listed"
            )
            self.assertEqual(
                classify_trackable_path(f"/blog/{'a' * 120}"), "listed"
            )
            # Length 121 rejected
            self.assertIsNone(classify_trackable_path(f"/blog/{'a' * 121}"))

        self.assertIsNone(classify_trackable_path("/blog/"))
        for invalid_note_path in (
            "/blog/..",
            "/blog/.",
            "/blog/a..b",
            "/blog/a%20b",
            "/blog/a/b",
            "/blog/中文",
            "/blog/*unlisted",
        ):
            with self.subTest(invalid=invalid_note_path):
                self.assertIsNone(
                    classify_trackable_path(normalize_path(invalid_note_path))
                )

        # Online session classification MUST honor both is_published=True and is_listed=True
        SyncedSession.objects.create(
            slug="live-study-public",
            title="Public Listed Study",
            source_tool="agy",
            source_session_id="sess-pub",
            is_published=True,
            is_listed=True,
        )
        SyncedSession.objects.create(
            slug="draft-study",
            title="Draft Study",
            source_tool="agy",
            source_session_id="sess-draft",
            is_published=False,
            is_listed=True,
        )
        SyncedSession.objects.create(
            slug="hidden-study",
            title="Unlisted Study",
            source_tool="agy",
            source_session_id="sess-hidden",
            is_published=True,
            is_listed=False,
        )
        self.assertEqual(
            classify_trackable_path("/creation/online/live-study-public"),
            "listed",
        )
        self.assertEqual(
            classify_trackable_path("/creation/online/draft-study"),
            "unlisted",
        )
        self.assertEqual(
            classify_trackable_path("/creation/online/hidden-study"),
            "unlisted",
        )
        self.assertEqual(
            classify_trackable_path("/creation/online/nonexistent-sess"),
            "unlisted",
        )
        listed_dyn = get_listed_dynamic_paths()
        self.assertIn("/creation/online/live-study-public", listed_dyn)
        self.assertNotIn("/creation/online/draft-study", listed_dyn)
        self.assertNotIn("/creation/online/hidden-study", listed_dyn)
        self.assertIsNone(
            classify_trackable_path("/creation/online/Bad_Upper")
        )

        self.assertEqual(check_analytics_content_manifest(None), [])
        with unittest.mock.patch(
            "analytics.paths.load_analytics_content_manifest",
            side_effect=ImproperlyConfigured("corrupt"),
        ):
            errs = check_analytics_content_manifest(None)
            self.assertEqual(len(errs), 1)
            self.assertEqual(errs[0].id, "analytics.E001")


class VisitorIdentityTests(TestCase):
    def test_uuid_validation_and_hmac_truncation(self) -> None:
        raw_upper = "550E8400-E29B-41D4-A716-446655440000"
        raw_lower = raw_upper.lower()
        self.assertEqual(parse_visitor_uuid(raw_upper), raw_lower)
        self.assertEqual(parse_visitor_uuid(raw_lower), raw_lower)

        for bad_vid in (
            None,
            123,
            "",
            "not-a-uuid",
            "550e8400e29b41d4a716446655440000",  # missing hyphens
            "{550e8400-e29b-41d4-a716-446655440000}",
            "urn:uuid:550e8400-e29b-41d4-a716-446655440000",
        ):
            with self.subTest(bad_vid=bad_vid):
                self.assertIsNone(parse_visitor_uuid(bad_vid))

        key_a = compute_visitor_key(raw_upper, salt="salt-alpha")
        key_b = compute_visitor_key(raw_lower, salt="salt-alpha")
        key_c = compute_visitor_key(raw_lower, salt="salt-beta")
        self.assertEqual(len(key_a), 32)
        self.assertEqual(key_a, key_b)
        self.assertNotEqual(key_a, key_c)
        self.assertNotIn(raw_lower.replace("-", ""), key_a)


class VisitorAndReferrerFilterTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        self.rf = RequestFactory()
        self.browser_ua = (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36"
        )

    def test_staff_user_filtered_while_anonymous_and_regular_member_allowed(
        self,
    ) -> None:
        staff = User.objects.create_user(
            "staff_u",
            "staff@example.com",
            secrets.token_urlsafe(20),
            is_staff=True,
        )
        member = User.objects.create_user(
            "member_u",
            "member@example.com",
            secrets.token_urlsafe(20),
            is_staff=False,
        )

        req_anon = self.rf.post(
            "/api/analytics/collect/", HTTP_USER_AGENT=self.browser_ua
        )
        req_anon.user = AnonymousUser()
        self.assertFalse(is_filtered_visitor(req_anon))

        req_member = self.rf.post(
            "/api/analytics/collect/", HTTP_USER_AGENT=self.browser_ua
        )
        req_member.user = member
        self.assertFalse(is_filtered_visitor(req_member))

        req_staff = self.rf.post(
            "/api/analytics/collect/", HTTP_USER_AGENT=self.browser_ua
        )
        req_staff.user = staff
        self.assertTrue(is_filtered_visitor(req_staff))

    def test_bot_and_empty_user_agents_filtered(self) -> None:
        for bot_ua in (
            "",
            "   ",
            "curl/8.4.0",
            "Wget/1.21.4",
            "python-requests/2.31.0",
            "Go-http-client/2.0",
            "Java/17.0.2",
            "Apache-HttpClient/4.5",
            "Mozilla/5.0 (compatible; Googlebot/2.1)",
            "Mozilla/5.0 HeadlessChrome/120.0",
            "Chrome-Lighthouse",
            "Google PageSpeed Insights",
            "Slackbot-LinkExpanding (+https://api.slack.com/robots)",
            "WhatsApp/2.23 link preview",
        ):
            with self.subTest(ua=bot_ua):
                req = self.rf.post(
                    "/api/analytics/collect/", HTTP_USER_AGENT=bot_ua
                )
                req.user = AnonymousUser()
                self.assertTrue(is_filtered_visitor(req))

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=(
            "https://www.wangjinghong.com",
            "https://wangjinghong.com",
        )
    )
    def test_origin_and_sec_fetch_site_same_origin_enforcement(self) -> None:
        # Both headers missing -> allowed
        req_none = self.rf.post(
            "/api/analytics/collect/", HTTP_USER_AGENT=self.browser_ua
        )
        req_none.user = AnonymousUser()
        self.assertFalse(is_filtered_visitor(req_none))

        # Valid Origin + valid Sec-Fetch-Site -> allowed
        for origin in (
            "https://www.wangjinghong.com",
            "https://wangjinghong.com",
        ):
            req_ok = self.rf.post(
                "/api/analytics/collect/",
                HTTP_USER_AGENT=self.browser_ua,
                HTTP_ORIGIN=origin,
                HTTP_SEC_FETCH_SITE="same-origin",
            )
            req_ok.user = AnonymousUser()
            self.assertFalse(is_filtered_visitor(req_ok))

        # Bad Origin ("null", empty, cross-origin, http://) -> filtered
        for bad_origin in (
            "null",
            "",
            "https://evil.example",
            "http://www.wangjinghong.com",
            "http://localhost:5173",
        ):
            with self.subTest(bad_origin=bad_origin):
                req_bad = self.rf.post(
                    "/api/analytics/collect/",
                    HTTP_USER_AGENT=self.browser_ua,
                    HTTP_ORIGIN=bad_origin,
                    HTTP_SEC_FETCH_SITE="same-origin",
                )
                req_bad.user = AnonymousUser()
                self.assertTrue(is_filtered_visitor(req_bad))

        # Bad Sec-Fetch-Site -> filtered even if Origin is valid
        for bad_sfs in ("cross-site", "same-site", "none", ""):
            with self.subTest(bad_sfs=bad_sfs):
                req_sfs = self.rf.post(
                    "/api/analytics/collect/",
                    HTTP_USER_AGENT=self.browser_ua,
                    HTTP_ORIGIN="https://www.wangjinghong.com",
                    HTTP_SEC_FETCH_SITE=bad_sfs,
                )
                req_sfs.user = AnonymousUser()
                self.assertTrue(is_filtered_visitor(req_sfs))

    @override_settings(
        ANALYTICS_ALLOWED_ORIGINS=(
            "https://www.wangjinghong.com",
            "https://wangjinghong.com",
        )
    )
    def test_referrer_host_normalization_idna_and_self_or_ip_stripping(
        self,
    ) -> None:
        self.assertEqual(normalize_referrer_host(None), "")
        self.assertEqual(normalize_referrer_host(""), "")
        self.assertEqual(normalize_referrer_host("   "), "")
        self.assertEqual(
            normalize_referrer_host("  Example.COM. "), "example.com"
        )
        self.assertEqual(
            normalize_referrer_host("news.ycombinator.com"),
            "news.ycombinator.com",
        )
        self.assertEqual(
            normalize_referrer_host("München.DE."), "xn--mnchen-3ya.de"
        )
        self.assertEqual(
            normalize_referrer_host("例え.テスト"), "xn--r8jz45g.xn--zckzah"
        )

        # Self domains, IP literals, malformed hosts, overlong >253 chars -> ""
        for degraded in (
            "www.wangjinghong.com",
            "WWW.WANGJINGHONG.COM.",
            "wangjinghong.com",
            "127.0.0.1",
            "192.0.2.10",
            "999.999.999.999",
            "2001:db8::1",
            "[2001:db8::1]",
            "https://example.com/path",
            "example.com:8443",
            "example.com/foo",
            "bad_underscore.example.com",
            "example.com..",
            "-bad.example.com",
            "localhost",
            ("a" * 63 + ".") * 4 + "com",  # 259 chars > 253
        ):
            with self.subTest(degraded=degraded):
                self.assertEqual(normalize_referrer_host(degraded), "")

        # URI-shaped or port-bearing ref values MUST degrade to "" AND emit a redacted WARNING
        # without ever leaking raw path/query characters into server logs.
        with self.assertLogs("analytics.filters", level="WARNING") as ref_warn:
            self.assertEqual(
                normalize_referrer_host(
                    "https://example.com/private-doc?invite_code=sensitive987"
                ),
                "",
            )
        joined_warn = "\n".join(ref_warn.output)
        self.assertIn("bare hostname", joined_warn)
        self.assertNotIn("private-doc", joined_warn)
        self.assertNotIn("sensitive987", joined_warn)
