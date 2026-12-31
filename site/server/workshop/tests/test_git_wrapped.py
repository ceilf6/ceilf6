"""Unit tests for `/api/workshop/git-wrapped/` aggregation, validation, caching, and security."""

from __future__ import annotations

import datetime
import io
import json
from unittest import mock

from django.core.cache import cache
from django.test import TestCase, override_settings
from PIL import Image

from workshop.services import (
    CACHE_TTL_DEGRADED,
    GitWrappedError,
    _summarize_calendar,
    compute_rank,
    fetch_official_achievements,
    sanitize_avatar_to_data_url,
    validate_username,
    validate_year,
)


def _make_png_bytes(
    width: int = 32,
    height: int = 24,
    color: tuple[int, int, int] = (20, 140, 90),
) -> bytes:
    img = Image.new("RGB", (width, height), color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _sample_graphql_payload(login: str = "octocat", year: int = 2026) -> bytes:
    payload = {
        "data": {
            "user": {
                "login": login,
                "name": "The Octocat",
                "avatarUrl": "https://avatars.githubusercontent.com/u/583231?v=4",
                "followers": {"totalCount": 320},
                "repositories": {
                    "totalCount": 3,
                    "pageInfo": {"hasNextPage": False, "endCursor": None},
                    "nodes": [
                        {
                            "isFork": False,
                            "stargazerCount": 1200,
                            "forkCount": 80,
                            "createdAt": f"{year}-02-01T00:00:00Z",
                        },
                        {
                            "isFork": False,
                            "stargazerCount": 300,
                            "forkCount": 20,
                            "createdAt": f"{year-1}-06-01T00:00:00Z",
                        },
                        {
                            "isFork": True,
                            "stargazerCount": 9999,
                            "forkCount": 500,
                            "createdAt": f"{year}-03-01T00:00:00Z",
                        },
                    ],
                },
                "contributionsCollection": {
                    "totalCommitContributions": 1200,
                    "totalPullRequestContributions": 150,
                    "totalIssueContributions": 60,
                    "totalPullRequestReviewContributions": 45,
                    "totalRepositoryContributions": 8,
                    "restrictedContributionsCount": 110,
                    "contributionCalendar": {
                        "totalContributions": 1520,
                        "weeks": [
                            {
                                "contributionDays": [
                                    {"date": f"{year}-01-01", "contributionCount": 12, "weekday": 4},
                                    {"date": f"{year}-01-02", "contributionCount": 25, "weekday": 5},
                                    {"date": f"{year}-01-03", "contributionCount": 5, "weekday": 6},
                                ]
                            },
                            {
                                "contributionDays": [
                                    {"date": f"{year}-06-11", "contributionCount": 180, "weekday": 4},
                                ]
                            },
                        ],
                    },
                },
                "prevYear": {
                    "contributionCalendar": {
                        "totalContributions": 380,
                        "weeks": [
                            {
                                "contributionDays": [
                                    {"date": f"{year-1}-12-30", "contributionCount": 3},
                                    {"date": f"{year-1}-12-31", "contributionCount": 4},
                                ]
                            }
                        ],
                    }
                },
            }
        }
    }
    return json.dumps(payload).encode("utf-8")


class GitWrappedValidationAndHelpersTests(TestCase):
    def test_validate_username_accepts_valid_and_strips_leading_at(self) -> None:
        self.assertEqual(validate_username("ceilf6"), "ceilf6")
        self.assertEqual(validate_username("  @octo-cat1  "), "octo-cat1")
        for bad in ("", "   ", "-leading", "trailing-", "bad--dash", "bad_name", "a" * 40, "../evil"):
            with self.subTest(bad=bad):
                with self.assertRaises(GitWrappedError) as ctx:
                    validate_username(bad)
                self.assertEqual(ctx.exception.status, 400)
                self.assertEqual(ctx.exception.code, "invalid_username")

    def test_validate_year_range(self) -> None:
        self.assertEqual(validate_year("2025"), 2025)
        for bad in ("2007", "2099", "abcd", "20260"):
            with self.subTest(bad=bad):
                with self.assertRaises(GitWrappedError) as ctx:
                    validate_year(bad)
                self.assertEqual(ctx.exception.status, 400)

    def test_avatar_sanitization_blocks_ssrf_decompression_bomb_and_oversized_dimensions(self) -> None:
        with mock.patch("workshop.services._http_request") as mock_req:
            self.assertIsNone(sanitize_avatar_to_data_url("http://127.0.0.1/avatar.png"))
            self.assertIsNone(sanitize_avatar_to_data_url("https://evil.example/a.png"))
            self.assertIsNone(sanitize_avatar_to_data_url("file:///etc/passwd"))
            mock_req.assert_not_called()

        png_bytes = _make_png_bytes(48, 30)
        with mock.patch("workshop.services._http_request", return_value=(200, png_bytes, {})):
            data_url = sanitize_avatar_to_data_url("https://avatars.githubusercontent.com/u/1?v=4")
            self.assertIsNotNone(data_url)
            assert data_url is not None
            self.assertTrue(data_url.startswith("data:image/png;base64,"))

        # DecompressionBombError must be swallowed gracefully rather than bubbling up as 500
        with (
            mock.patch("workshop.services._http_request", return_value=(200, png_bytes, {})),
            mock.patch("workshop.services.Image.open", side_effect=Image.DecompressionBombError("bomb")),
        ):
            self.assertIsNone(
                sanitize_avatar_to_data_url("https://avatars.githubusercontent.com/u/2?v=4")
            )

        # Oversized pixel dimensions rejected before load()
        fake_img = mock.MagicMock()
        fake_img.size = (5000, 5000)
        fake_img.__enter__.return_value = fake_img
        with (
            mock.patch("workshop.services._http_request", return_value=(200, png_bytes, {})),
            mock.patch("workshop.services.Image.open", return_value=fake_img),
        ):
            self.assertIsNone(
                sanitize_avatar_to_data_url("https://avatars.githubusercontent.com/u/3?v=4")
            )
            fake_img.load.assert_not_called()

    def test_achievements_parser_does_not_steal_neighbor_tier(self) -> None:
        # Regression for r01-seat01-R4: Quickdraw has NO tier label, followed closely by Starstruck x3
        html = (
            b'<div class="card"><img alt="Achievement: Quickdraw" /></div>'
            b'<div class="card"><img alt="Achievement: Starstruck" />'
            b'<span class="achievement-tier-label">x3</span></div>'
        )
        with mock.patch("workshop.services._http_request", return_value=(200, html, {})):
            badges = fetch_official_achievements("ceilf6")
        by_name = {b["name"]: b["tier"] for b in badges}
        self.assertEqual(by_name["Quickdraw"], "×1")
        self.assertEqual(by_name["Starstruck"], "×3")

    def test_cross_year_streak_and_elapsed_total_days_mid_year(self) -> None:
        # Regression for r01-seat01-R3:
        # Today is 2026-01-04 (morning, count=0 today), prev year ended with 3-day streak (Dec 29-31),
        # and Jan 1-3 had commits. Future date Jan 5 must not inflate totalDays, and today=0 must not
        # wipe out the 6-day cross-year streak (Dec 29..Jan 3).
        weeks = [
            {
                "contributionDays": [
                    {"date": "2026-01-01", "contributionCount": 5, "weekday": 4},
                    {"date": "2026-01-02", "contributionCount": 4, "weekday": 5},
                    {"date": "2026-01-03", "contributionCount": 3, "weekday": 6},
                    {"date": "2026-01-04", "contributionCount": 0, "weekday": 0},
                    {"date": "2026-01-05", "contributionCount": 0, "weekday": 1},
                ]
            }
        ]
        prev_days = [
            {"date": "2025-12-29", "count": 2},
            {"date": "2025-12-30", "count": 1},
            {"date": "2025-12-31", "count": 8},
        ]
        with mock.patch("workshop.services.timezone.localdate", return_value=datetime.date(2026, 1, 4)):
            cal = _summarize_calendar(weeks, 2026, prev_days)

        self.assertEqual(cal["totalDays"], 4)  # Jan 1..4 only (Jan 5 excluded)
        self.assertEqual(cal["activeDays"], 3)
        self.assertEqual(cal["longestStreak"], 3)
        self.assertEqual(cal["continuousStreak"], 6)  # 3 from 2025 + 3 from 2026

    def test_compute_rank_monotonic(self) -> None:
        s_grade, s_top = compute_rank(
            total_contributions=18955,
            commits=13226,
            prs=1320,
            issues=738,
            reviews=71,
            stars=1832,
            followers=251,
        )
        self.assertEqual(s_grade, "S")
        self.assertEqual(s_top, "Top 0.5%")

        low_grade, _ = compute_rank(
            total_contributions=5,
            commits=5,
            prs=0,
            issues=0,
            reviews=0,
            stars=0,
            followers=0,
        )
        self.assertIn(low_grade, {"B-", "C+", "C"})


class GitWrappedEndpointTests(TestCase):
    def setUp(self) -> None:
        cache.clear()

    def tearDown(self) -> None:
        cache.clear()

    @override_settings(GITHUB_TOKEN="mock-token-for-tests", GIT_WRAPPED_RATE_LIMITS=())
    def test_graphql_happy_path_caches_and_excludes_forks_from_stars(self) -> None:
        png_bytes = _make_png_bytes()
        ach_html = (
            b'<img alt="Achievement: Pull Shark" />'
            b'<span class="achievement-tier-label">x4</span>'
            b'<img alt="Achievement: Starstruck" />'
            b'<span class="achievement-tier-label">x3</span>'
        )

        def fake_http(url: str, **_kwargs):
            if "api.github.com/graphql" in url:
                return 200, _sample_graphql_payload("octocat", 2026), {}
            if "avatars.githubusercontent.com" in url:
                return 200, png_bytes, {}
            if "tab=achievements" in url:
                return 200, ach_html, {}
            raise AssertionError(f"Unexpected URL {url}")

        with mock.patch("workshop.services._http_request", side_effect=fake_http) as patched:
            resp = self.client.get("/api/workshop/git-wrapped/?username=octocat&year=2026")
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp["Cache-Control"], "private, no-store, no-cache, must-revalidate")
            body = resp.json()
            self.assertEqual(body["user"]["login"], "octocat")
            self.assertTrue(body["user"]["avatarDataUrl"].startswith("data:image/png;base64,"))
            self.assertEqual(body["contributions"]["total"], 1520)
            self.assertEqual(body["contributions"]["commits"], 1200)
            self.assertEqual(body["contributions"]["prs"], 150)
            self.assertEqual(body["contributions"]["issues"], 60)
            self.assertEqual(body["contributions"]["yoyRatio"], 4.0)
            self.assertEqual(body["achievements"]["totalStars"], 1500)
            self.assertEqual(body["achievements"]["topRepoStars"], 1200)
            self.assertEqual(
                body["achievements"]["badges"],
                [
                    {"name": "Pull Shark", "tier": "×4"},
                    {"name": "Starstruck", "tier": "×3"},
                ],
            )
            self.assertEqual(body["calendar"]["peakDay"], {"date": "2026-06-11", "count": 180})
            self.assertEqual(body["calendar"]["continuousStreak"], 5)  # Dec 30-31 + Jan 1-3
            self.assertEqual(body["source"], "graphql")
            calls_first = patched.call_count

            resp2 = self.client.get("/api/workshop/git-wrapped/?username=OCTOCAT&year=2026")
            self.assertEqual(resp2.status_code, 200)
            self.assertEqual(patched.call_count, calls_first)

    @override_settings(GITHUB_TOKEN="mock-token-for-tests", GIT_WRAPPED_RATE_LIMITS=())
    def test_graphql_partial_errors_and_invalid_json_reject_and_never_poison_cache(self) -> None:
        # Regression for r01-seat01-R1: HTTP 200 with GraphQL partial errors must fail 503/502 and not cache
        partial_err = json.dumps(
            {
                "data": {"user": {"login": "octocat"}},
                "errors": [{"type": "RATE_LIMITED", "message": "API rate limit exceeded"}],
            }
        ).encode("utf-8")
        with mock.patch("workshop.services._http_request", return_value=(200, partial_err, {})) as patched:
            resp = self.client.get("/api/workshop/git-wrapped/?username=octocat&year=2026")
            self.assertEqual(resp.status_code, 503)
            self.assertEqual(resp.json()["code"], "upstream_rate_limited")
            # Must not be cached -> next call hits upstream again
            self.client.get("/api/workshop/git-wrapped/?username=octocat&year=2026")
            self.assertEqual(patched.call_count, 2)

        # Non-JSON upstream response returns clean 502 instead of 500
        with mock.patch("workshop.services._http_request", return_value=(200, b"<html>502 Bad Gateway</html>", {})):
            resp_html = self.client.get("/api/workshop/git-wrapped/?username=octocat&year=2026")
            self.assertEqual(resp_html.status_code, 502)
            self.assertEqual(resp_html.json()["code"], "upstream_error")

    @override_settings(GITHUB_TOKEN="", GIT_WRAPPED_RATE_LIMITS=())
    def test_public_rest_fallback_fails_loud_on_search_rate_limit_and_short_caches_degraded_calendar(self) -> None:
        # Regression for r01-seat01-R1: /search/issues 403 must fail 503 instead of caching 0 PRs/Issues
        def rate_limited_search(url: str, **_kwargs):
            if url.endswith("/users/ceilf6"):
                return 200, json.dumps({"login": "ceilf6", "name": "WJH", "followers": 100, "avatar_url": ""}).encode(), {}
            if "/users/ceilf6/repos" in url:
                return 200, json.dumps([]).encode(), {}
            if "/search/issues" in url:
                return 403, b'{"message":"API rate limit exceeded"}', {}
            raise AssertionError(f"Unexpected URL {url}")

        with mock.patch("workshop.services._http_request", side_effect=rate_limited_search):
            resp = self.client.get("/api/workshop/git-wrapped/?username=ceilf6&year=2026")
            self.assertEqual(resp.status_code, 503)
            self.assertEqual(resp.json()["code"], "upstream_rate_limited")

        # When only optional calendar HTML times out, return 200 with short degraded TTL
        def degraded_cal(url: str, **_kwargs):
            if url.endswith("/users/ceilf6"):
                return 200, json.dumps({"login": "ceilf6", "name": "WJH", "followers": 100, "avatar_url": ""}).encode(), {}
            if "/users/ceilf6/repos" in url:
                return 200, json.dumps([
                    {"fork": False, "stargazers_count": 200, "forks_count": 15, "created_at": "2026-01-05T00:00:00Z"},
                ]).encode(), {}
            if "type%3Apr" in url:
                return 200, json.dumps({"total_count": 12}).encode(), {}
            if "type%3Aissue" in url:
                return 200, json.dumps({"total_count": 4}).encode(), {}
            if "/contributions?" in url or "tab=achievements" in url:
                raise GitWrappedError("upstream_unavailable", "timeout", status=502)
            raise AssertionError(f"Unexpected URL {url}")

        with (
            mock.patch("workshop.services._http_request", side_effect=degraded_cal),
            mock.patch.object(cache, "set", wraps=cache.set) as cache_set_spy,
        ):
            resp = self.client.get("/api/workshop/git-wrapped/?username=ceilf6&year=2026")
            self.assertEqual(resp.status_code, 200)
            body = resp.json()
            self.assertEqual(body["source"], "public_rest")
            self.assertEqual(body["contributions"]["prs"], 12)
            self.assertEqual(body["contributions"]["issues"], 4)
            self.assertEqual(body["achievements"]["totalStars"], 200)
            cache_set_spy.assert_called_once()
            self.assertEqual(cache_set_spy.call_args.args[2], CACHE_TTL_DEGRADED)

    @override_settings(GITHUB_TOKEN="mock-token-for-tests", GIT_WRAPPED_RATE_LIMITS=())
    def test_not_found_user_returns_404_and_is_short_cached(self) -> None:
        not_found = json.dumps({"data": {"user": None}, "errors": [{"type": "NOT_FOUND"}]}).encode()
        with mock.patch("workshop.services._http_request", return_value=(200, not_found, {})) as patched:
            resp = self.client.get("/api/workshop/git-wrapped/?username=no-such-user-999&year=2026")
            self.assertEqual(resp.status_code, 404)
            self.assertEqual(resp.json()["code"], "user_not_found")
            resp2 = self.client.get("/api/workshop/git-wrapped/?username=no-such-user-999&year=2026")
            self.assertEqual(resp2.status_code, 404)
            self.assertEqual(patched.call_count, 1)

    @override_settings(GIT_WRAPPED_ENABLED=False)
    def test_kill_switch_returns_503(self) -> None:
        resp = self.client.get("/api/workshop/git-wrapped/?username=ceilf6")
        self.assertEqual(resp.status_code, 503)
        self.assertEqual(resp.json()["code"], "service_unavailable")

    @override_settings(GIT_WRAPPED_RATE_LIMITS=((1, 60),))
    def test_rate_limit_returns_429_with_retry_after(self) -> None:
        resp1 = self.client.get("/api/workshop/git-wrapped/?username=invalid--name")
        self.assertEqual(resp1.status_code, 400)
        resp2 = self.client.get("/api/workshop/git-wrapped/?username=ceilf6")
        self.assertEqual(resp2.status_code, 429)
        self.assertEqual(resp2.json()["code"], "rate_limited")
        self.assertIn("Retry-After", resp2)

    def test_post_method_not_allowed(self) -> None:
        resp = self.client.post("/api/workshop/git-wrapped/")
        self.assertEqual(resp.status_code, 405)
