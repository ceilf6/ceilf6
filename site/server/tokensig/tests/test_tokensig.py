"""Comprehensive tests for tokenSig API endpoints, security, aggregation, and kill-switch."""

from __future__ import annotations

import html
import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest import mock

from allauth.account.models import EmailAddress
from django.contrib import admin
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection
from django.test import Client, RequestFactory, TestCase, override_settings
from django.utils import timezone

from accounts.tests.helpers import gen_test_credential
from config.env import SERVER_DIR, resolve_runtime_settings
from tokensig.models import DEFAULT_REDIRECT_URL, TokenSigDevice, TokenSigProfile
from tokensig.services import (
    FALLBACK_CRAWLER_DESCRIPTION,
    FALLBACK_PREVIEW_TITLE,
    MAX_ARCHIVED_DEVICES,
    MAX_MERGED_BY_TOOL_ENTRIES,
    MAX_SQLITE_INT64,
    aggregate_profile_devices,
    archive_device_into_profile,
    build_feishu_inline_payload,
    build_lark_crawler_description,
    build_signature_url,
    format_tokens,
    format_tools_summary,
    hash_write_token,
    merge_device_fields_monotonic,
    parse_archived_devices,
    render_preview_text,
    validate_redirect_url,
)

User = get_user_model()


def _create_user(
    email: str,
    *,
    verified: bool = True,
    is_active: bool = True,
    password: str | None = None,
):
    user = User.objects.create_user(
        username=f"u_{email.split('@')[0]}",
        email=email,
        password=password or gen_test_credential(),
        display_name=email.split("@")[0],
        is_active=is_active,
    )
    EmailAddress.objects.create(
        user=user,
        email=email,
        verified=verified,
        primary=True,
    )
    return user


def _sample_report_payload(
    *,
    device_id: str = "macbook-pro-a1b2c3d4",
    device_name: str = "MacBook Pro",
    today_date: str | None = None,
    recent_days: dict[str, int] | None = None,
    month_key: str | None = None,
    month_tokens: int = 1_650_000,
    all_tokens: int = 2_521_000_000,
    by_tool: dict[str, int] | None = None,
    collected_at_ms: int | None = None,
) -> dict[str, object]:
    today = timezone.localdate()
    t_str = today_date or today.isoformat()
    m_str = month_key or today.strftime("%Y-%m")
    return {
        "deviceId": device_id,
        "deviceName": device_name,
        "dayTz": "Asia/Shanghai",
        "todayDate": t_str,
        "recentDays": recent_days if recent_days is not None else {t_str: 450_000},
        "monthKey": m_str,
        "monthTokens": month_tokens,
        "allTokens": all_tokens,
        "byTool": by_tool if by_tool is not None else {"Claude Code": 1_800_000_000, "Codex CLI": 721_000_000},
        "collectedAtMs": collected_at_ms if collected_at_ms is not None else int(time.time() * 1000) - 5_000,
    }


class TokenSigApiTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.user = _create_user("alice@example.com", verified=True)
        self.client = Client(enforce_csrf_checks=True)

    def _login_and_csrf(self, user=None) -> str:
        target = user or self.user
        self.client.force_login(target)
        res = self.client.get("/api/me/")
        self.assertEqual(res.status_code, 200)
        return res.json()["csrfToken"]

    def _init_profile(self, user=None) -> tuple[dict, str, str]:
        csrf = self._login_and_csrf(user)
        res = self.client.post(
            "/api/tokensig/me/init/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(res.status_code, 201)
        body = res.json()
        return body["profile"], body["writeToken"], csrf

    def test_get_me_is_read_only_and_tokens_are_hashed_only(self) -> None:
        # Anonymous GET /me/ returns 401
        anon_res = self.client.get("/api/tokensig/me/")
        self.assertEqual(anon_res.status_code, 401)

        csrf = self._login_and_csrf()
        res = self.client.get("/api/tokensig/me/")
        self.assertEqual(res.status_code, 200)
        self.assertIsNone(res.json()["profile"])
        self.assertEqual(TokenSigProfile.objects.count(), 0)

        # Init creates profile and returns plaintext writeToken once
        init_res = self.client.post(
            "/api/tokensig/me/init/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(init_res.status_code, 201)
        data = init_res.json()
        token = data["writeToken"]
        self.assertTrue(token.startswith("ts_live_"))
        self.assertEqual(data["profile"]["iconKey"], "")
        self.assertEqual(
            DEFAULT_REDIRECT_URL, "https://www.wangjinghong.com/workshop/tokensig"
        )
        self.assertEqual(
            TokenSigProfile._meta.get_field("redirect_url").default,
            "https://www.wangjinghong.com/tokensig",
        )
        self.assertEqual(data["profile"]["redirectUrl"], DEFAULT_REDIRECT_URL)
        expected_sig_suffix = f"/api/tokensig/u/{data['profile']['publicId']}"
        self.assertTrue(data["profile"]["signatureUrl"].endswith(expected_sig_suffix))
        self.assertFalse(data["profile"]["signatureUrl"].endswith("/"))

        # Database stores only sha256 hash, never plaintext
        profile = TokenSigProfile.objects.get(user=self.user)
        self.assertEqual(profile.write_token_hash, hash_write_token(token))
        self.assertNotIn(token, profile.write_token_prefix)
        self.assertEqual(
            build_signature_url(None, profile.public_id),
            f"https://www.wangjinghong.com/api/tokensig/u/{profile.public_id}",
        )
        rf_req = RequestFactory().get("/api/tokensig/me/")
        self.assertEqual(
            build_signature_url(rf_req, profile.public_id),
            f"http://testserver/api/tokensig/u/{profile.public_id}",
        )

        # Subsequent GET /me/ never exposes plaintext writeToken
        me_after = self.client.get("/api/tokensig/me/").json()
        self.assertNotIn("writeToken", me_after)
        self.assertNotIn("writeToken", me_after["profile"])
        self.assertEqual(me_after["profile"]["writeTokenPrefix"], profile.write_token_prefix)
        self.assertTrue(me_after["profile"]["signatureUrl"].endswith(expected_sig_suffix))
        self.assertFalse(me_after["profile"]["signatureUrl"].endswith("/"))

        # Second init fails with 409 and returns no token
        dup_res = self.client.post(
            "/api/tokensig/me/init/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(dup_res.status_code, 409)
        self.assertNotIn("writeToken", dup_res.json())

        # Rotate returns new token once and immediately invalidates old token
        rot_res = self.client.post(
            "/api/tokensig/me/rotate-token/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(rot_res.status_code, 200)
        new_token = rot_res.json()["writeToken"]
        self.assertNotEqual(new_token, token)
        self.assertTrue(rot_res.json()["profile"]["signatureUrl"].endswith(expected_sig_suffix))
        self.assertFalse(rot_res.json()["profile"]["signatureUrl"].endswith("/"))

        old_rep = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload()),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(old_rep.status_code, 401)

        new_rep = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload()),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {new_token}",
        )
        self.assertEqual(new_rep.status_code, 200)
        self.assertTrue(new_rep.json()["signatureUrl"].endswith(expected_sig_suffix))
        self.assertFalse(new_rep.json()["signatureUrl"].endswith("/"))

    def test_unverified_email_blocked_on_me_writes(self) -> None:
        unverified = _create_user("unverified@example.com", verified=False)
        csrf = self._login_and_csrf(unverified)
        res = self.client.post(
            "/api/tokensig/me/init/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(res.status_code, 403)
        self.assertEqual(res.json()["error"], "email_not_verified")

    def test_post_me_update_validation_and_redirect_allowlist(self) -> None:
        profile_data, token, csrf = self._init_profile()
        public_id = profile_data["publicId"]

        # Valid updates
        valid_urls = [
            "https://www.wangjinghong.com/workshop/tokensig",
            "https://www.wangjinghong.com/tokensig",
            "https://acme.feishu.cn/wiki/ExampleDocToken123456",
            "https://team.larkoffice.com/docx/abc123",
            "https://github.com/ceilf6/tokenSig",
        ]
        for url in valid_urls:
            res = self.client.post(
                "/api/tokensig/me/",
                data=json.dumps(
                    {
                        "template": "AI {all} / 今日 {today}",
                        "unit": "zh",
                        "iconKey": "img_v3_02e1_cf42a888-b257-4f5a-9ad7-22317623e75g",
                        "redirectUrl": url,
                    }
                ),
                content_type="application/json",
                HTTP_X_CSRFTOKEN=csrf,
            )
            self.assertEqual(res.status_code, 200, f"Expected 200 for {url}: {res.content}")
            self.assertEqual(res.json()["profile"]["redirectUrl"], url)
            self.assertTrue(
                res.json()["profile"]["signatureUrl"].endswith(f"/api/tokensig/u/{public_id}")
            )
            self.assertFalse(res.json()["profile"]["signatureUrl"].endswith("/"))

        # Verify both canonical /u/<public_id> and legacy /u/<public_id>/ return direct 302 with no-store
        for redirect_path in (
            f"/api/tokensig/u/{public_id}",
            f"/api/tokensig/u/{public_id}/",
        ):
            redir = self.client.get(redirect_path)
            self.assertEqual(redir.status_code, 302, f"Expected direct 302 for {redirect_path}")
            self.assertEqual(redir["Location"], "https://github.com/ceilf6/tokenSig")
            self.assertIn("no-store", redir.get("Cache-Control", ""))

        # Invalid redirect URLs (including malformed IPv6 / netloc) must return 400 cleanly
        invalid_urls = [
            "https://applink.feishu.cn/client/web_url/open?url=https://evil.com",
            "https://open.feishu.cn/open-apis/anything",
            "https://acme.feishu.cn/login/sso",
            "https://evil.example.com/phish",
            "javascript:alert(1)",
            "http://www.wangjinghong.com/tokensig",
            "https://[::1",
            "https://github.com:badport/ceilf6/tokenSig",
            "https://www.wangjinghong.com:99999/tokensig",
        ]
        for bad_url in invalid_urls:
            res = self.client.post(
                "/api/tokensig/me/",
                data=json.dumps({"redirectUrl": bad_url}),
                content_type="application/json",
                HTTP_X_CSRFTOKEN=csrf,
            )
            self.assertEqual(res.status_code, 400, f"Expected 400 for {bad_url}")

        # Invalid icon_key rejected
        bad_icon = self.client.post(
            "/api/tokensig/me/",
            data=json.dumps({"iconKey": "not-an-img-key"}),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(bad_icon.status_code, 400)

        # Device report & delete via POST /me/devices/<id>/delete/
        rep = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="laptop-01")),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(rep.status_code, 200)
        self.assertEqual(rep.json()["deviceCount"], 1)

        # Suspended profile must reject device deletion with 403 and keep the device row
        TokenSigProfile.objects.filter(public_id=public_id).update(is_suspended=True)
        susp_del = self.client.post(
            "/api/tokensig/me/devices/laptop-01/delete/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(susp_del.status_code, 403)
        self.assertEqual(susp_del.json()["error"], "account_suspended")
        self.assertTrue(TokenSigDevice.objects.filter(device_id="laptop-01").exists())
        TokenSigProfile.objects.filter(public_id=public_id).update(is_suspended=False)

        del_res = self.client.post(
            "/api/tokensig/me/devices/laptop-01/delete/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(del_res.status_code, 200)
        self.assertEqual(del_res.json()["deletedDeviceId"], "laptop-01")
        self.assertEqual(len(del_res.json()["devices"]), 0)
        self.assertTrue(
            del_res.json()["profile"]["signatureUrl"].endswith(f"/api/tokensig/u/{public_id}")
        )
        self.assertFalse(del_res.json()["profile"]["signatureUrl"].endswith("/"))
        self.assertEqual(self.client.get("/api/tokensig/me/").json()["devices"], [])

    def test_admin_disallows_adding_profile_or_device_directly(self) -> None:
        req = RequestFactory().get("/")
        req.user = self.user
        profile_admin = admin.site._registry[TokenSigProfile]
        device_admin = admin.site._registry[TokenSigDevice]
        self.assertFalse(profile_admin.has_add_permission(req))
        self.assertFalse(device_admin.has_add_permission(req))

    def test_report_payload_contract_validation(self) -> None:
        _, token, _ = self._init_profile()

        # Slash in deviceId must be rejected so delete route always matches
        bad_dev = _sample_report_payload(device_id="bad/device")
        res = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(bad_dev),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json()["error"], "invalid_payload")

        # Wrong timezone rejected
        bad_tz = _sample_report_payload()
        bad_tz["dayTz"] = "UTC"
        res_tz = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(bad_tz),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(res_tz.status_code, 400)

        # Boolean / negative / overlong int rejected
        for bad_val in (True, -1, (1 << 63)):
            bad_num = _sample_report_payload()
            bad_num["allTokens"] = bad_val
            res_num = self.client.post(
                "/api/tokensig/report/",
                data=json.dumps(bad_num),
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {token}",
            )
            self.assertEqual(res_num.status_code, 400)

        # >4KB body rejected with 413
        huge = _sample_report_payload(device_name="a" * 5000)
        res_huge = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(huge),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(res_huge.status_code, 413)

    def test_unknown_token_401_and_suspended_inactive_orphan_403_zero_writes(self) -> None:
        # 1. Unknown token -> 401
        res_unknown = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload()),
            content_type="application/json",
            HTTP_AUTHORIZATION="Bearer ts_live_does_not_exist",
        )
        self.assertEqual(res_unknown.status_code, 401)
        self.assertEqual(TokenSigDevice.objects.count(), 0)

        # 2. Suspended profile -> 403 + callback & redirect degrade
        profile_data, token, _ = self._init_profile()
        public_id = profile_data["publicId"]
        TokenSigProfile.objects.filter(public_id=public_id).update(
            is_suspended=True,
            redirect_url="https://github.com/ceilf6/tokenSig",
        )
        res_susp = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload()),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(res_susp.status_code, 403)
        self.assertEqual(TokenSigDevice.objects.count(), 0)
        cb_susp = self.client.post(
            "/api/tokensig/feishu/callback/",
            data=json.dumps(
                {
                    "header": {"event_type": "url.preview.get"},
                    "event": {"context": {"url": f"https://www.wangjinghong.com/api/tokensig/u/{public_id}/"}},
                }
            ),
            content_type="application/json",
        )
        self.assertEqual(cb_susp.status_code, 200)
        self.assertEqual(cb_susp.json(), {"inline": {"title": "tokenSig · 飞书 AI Token 实时签名"}})
        for suspended_path in (
            f"/api/tokensig/u/{public_id}",
            f"/api/tokensig/u/{public_id}/",
        ):
            redir_susp = self.client.get(suspended_path)
            self.assertEqual(redir_susp.status_code, 302)
            self.assertEqual(redir_susp["Location"], "/workshop/tokensig")

        # 3. Inactive user -> 403
        TokenSigProfile.objects.filter(public_id=public_id).update(is_suspended=False)
        User.objects.filter(pk=self.user.pk).update(is_active=False)
        res_inactive = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload()),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(res_inactive.status_code, 403)
        self.assertEqual(TokenSigDevice.objects.count(), 0)

        # 4. Orphan profile (user deleted via SQL as if rolled-back old code deleted user) -> 403
        with connection.cursor() as cursor:
            cursor.execute("DELETE FROM account_emailaddress WHERE user_id = %s", [self.user.pk])
            cursor.execute("DELETE FROM accounts_user WHERE id = %s", [self.user.pk])
        res_orphan = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload()),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(res_orphan.status_code, 403)
        self.assertEqual(TokenSigDevice.objects.count(), 0)
        for orphan_path in (
            f"/api/tokensig/u/{public_id}",
            f"/api/tokensig/u/{public_id}/",
        ):
            redir_orphan = self.client.get(orphan_path)
            self.assertEqual(redir_orphan.status_code, 302)
            self.assertEqual(redir_orphan["Location"], "/workshop/tokensig")

    def test_report_rechecks_suspension_and_rotation_inside_transaction(self) -> None:
        profile_data, token, _ = self._init_profile()
        public_id = profile_data["publicId"]

        # Simulate suspension occurring right after rate-limit check, before transaction enters
        orig_rl = __import__("tokensig.views", fromlist=["consume_report_rate_limit"]).consume_report_rate_limit

        def _suspend_midflight(*args, **kwargs):
            TokenSigProfile.objects.filter(public_id=public_id).update(is_suspended=True)
            return orig_rl(*args, **kwargs)

        with mock.patch("tokensig.views.consume_report_rate_limit", side_effect=_suspend_midflight):
            res = self.client.post(
                "/api/tokensig/report/",
                data=json.dumps(_sample_report_payload(device_id="race-dev-1")),
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {token}",
            )
        self.assertEqual(res.status_code, 403)
        self.assertEqual(TokenSigDevice.objects.count(), 0)

        # Now unsuspend and simulate token rotation mid-flight
        TokenSigProfile.objects.filter(public_id=public_id).update(is_suspended=False)
        cache.clear()

        def _rotate_midflight(*args, **kwargs):
            TokenSigProfile.objects.filter(public_id=public_id).update(
                write_token_hash=hash_write_token("ts_live_rotated_midflight")
            )
            return orig_rl(*args, **kwargs)

        with mock.patch("tokensig.views.consume_report_rate_limit", side_effect=_rotate_midflight):
            res2 = self.client.post(
                "/api/tokensig/report/",
                data=json.dumps(_sample_report_payload(device_id="race-dev-2")),
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {token}",
            )
        self.assertEqual(res2.status_code, 401)
        self.assertEqual(TokenSigDevice.objects.count(), 0)

    def test_stale_snapshot_ignored(self) -> None:
        _, token, _ = self._init_profile()
        now_ms = int(time.time() * 1000) - 10_000
        r1 = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="dev-order", all_tokens=120, collected_at_ms=now_ms + 2000)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r1.status_code, 200)
        self.assertFalse(r1.json()["ignored"])

        r2 = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="dev-order", all_tokens=100, collected_at_ms=now_ms + 1000)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r2.status_code, 200)
        self.assertTrue(r2.json()["ignored"])
        self.assertEqual(TokenSigDevice.objects.get(device_id="dev-order").all_tokens, 120)

    def test_duplicate_version_ignored(self) -> None:
        _, token, _ = self._init_profile()
        now_ms = int(time.time() * 1000) - 10_000
        r1 = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="dev-dup", all_tokens=120, collected_at_ms=now_ms)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r1.status_code, 200)
        self.assertFalse(r1.json()["ignored"])

        r2 = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="dev-dup", all_tokens=999, collected_at_ms=now_ms)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r2.status_code, 200)
        self.assertTrue(r2.json()["ignored"])
        self.assertEqual(TokenSigDevice.objects.get(device_id="dev-dup").all_tokens, 120)

    def test_future_clock_skew_rejected_and_normal_clock_succeeds(self) -> None:
        _, token, _ = self._init_profile()
        future_ms = int(time.time() * 1000) + 10 * 60 * 1000
        r_future = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="dev-clock", all_tokens=500, collected_at_ms=future_ms)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r_future.status_code, 400)
        self.assertEqual(r_future.json()["error"], "clock_skew")
        self.assertEqual(TokenSigDevice.objects.count(), 0)

        r_ok = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="dev-clock", all_tokens=500)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r_ok.status_code, 200)
        self.assertEqual(TokenSigDevice.objects.get(device_id="dev-clock").all_tokens, 500)

    def test_device_limit_20_and_rate_limits_with_proxy_xff(self) -> None:
        _, token, _ = self._init_profile()
        # 20 distinct devices report in the same minute -> all succeed
        for i in range(20):
            r = self.client.post(
                "/api/tokensig/report/",
                data=json.dumps(_sample_report_payload(device_id=f"dev-{i:02d}")),
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {token}",
            )
            self.assertEqual(r.status_code, 200, f"Device {i} failed: {r.content}")

        # 21st new device -> 409
        r21 = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="dev-20")),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r21.status_code, 409)
        self.assertEqual(r21.json()["error"], "device_limit_reached")

        # Existing device still updates at full capacity
        r_upd = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(
                _sample_report_payload(
                    device_id="dev-00",
                    all_tokens=9_999,
                    collected_at_ms=int(time.time() * 1000) - 1_000,
                )
            ),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r_upd.status_code, 200)

        # 3rd request for dev-00 within same minute hits 2/min device limit with Retry-After
        r_rl = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="dev-00")),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(r_rl.status_code, 429)
        self.assertTrue(int(r_rl["Retry-After"]) >= 1)

    @override_settings(
        ALLAUTH_TRUSTED_PROXY_COUNT=2,
        TOKENSIG_REPORT_RATE_LIMITS={"device": ((10, 60),), "profile": ((10, 60),), "ip": ((2, 60),)},
    )
    def test_multi_hop_xff_buckets_by_real_client_ip(self) -> None:
        _, token, _ = self._init_profile()
        # Two requests from real IP 203.0.113.10 behind CDN+Nginx succeed; 3rd hits IP limit
        for i in range(2):
            res = self.client.post(
                "/api/tokensig/report/",
                data=json.dumps(_sample_report_payload(device_id=f"nat-a-{i}")),
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {token}",
                REMOTE_ADDR="127.0.0.1",
                HTTP_X_FORWARDED_FOR="203.0.113.10, 198.51.100.2",
            )
            self.assertEqual(res.status_code, 200)

        blocked = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="nat-a-2")),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
            REMOTE_ADDR="127.0.0.1",
            HTTP_X_FORWARDED_FOR="203.0.113.10, 198.51.100.2",
        )
        self.assertEqual(blocked.status_code, 429)

        # Different real client IP behind same 127.0.0.1 Nginx + CDN still succeeds
        other_ip = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(device_id="nat-b-0")),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
            REMOTE_ADDR="127.0.0.1",
            HTTP_X_FORWARDED_FOR="203.0.113.99, 198.51.100.2",
        )
        self.assertEqual(other_ip.status_code, 200)

    def test_feishu_callback_read_only_and_default_omits_image_key(self) -> None:
        profile_data, token, csrf = self._init_profile()
        public_id = profile_data["publicId"]

        # url_verification challenge
        verify = self.client.post(
            "/api/tokensig/feishu/callback/",
            data=json.dumps({"type": "url_verification", "challenge": "chal_abc123"}),
            content_type="application/json",
        )
        self.assertEqual(verify.status_code, 200)
        self.assertEqual(verify.json(), {"challenge": "chal_abc123"})

        # Report sample data
        rep = self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(_sample_report_payload(all_tokens=2_521_000_000)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        self.assertEqual(rep.status_code, 200)

        # Default profile callback MUST omit image_key and execute zero DB writes (canonical no-slash URL)
        cb_body = json.dumps(
            {
                "schema": "2.0",
                "header": {"event_type": "url.preview.get"},
                "event": {"context": {"url": f"https://www.wangjinghong.com/api/tokensig/u/{public_id}"}},
            }
        )
        with self.assertNumQueries(2) as ctx:
            cb = self.client.post(
                "/api/tokensig/feishu/callback/",
                data=cb_body,
                content_type="application/json",
            )
        self.assertEqual(cb.status_code, 200)
        inline = cb.json()["inline"]
        self.assertIn("2.52B", inline["title"])
        self.assertNotIn("image_key", inline)
        for q in ctx.captured_queries:
            self.assertTrue(q["sql"].lstrip().upper().startswith("SELECT"), q["sql"])

        # Legacy trailing-slash URL remains compatible in callback parsing
        cb_slash = self.client.post(
            "/api/tokensig/feishu/callback/",
            data=json.dumps(
                {
                    "schema": "2.0",
                    "header": {"event_type": "url.preview.get"},
                    "event": {"context": {"url": f"https://www.wangjinghong.com/api/tokensig/u/{public_id}/"}},
                }
            ),
            content_type="application/json",
        )
        self.assertEqual(cb_slash.status_code, 200)
        self.assertEqual(cb_slash.json(), cb.json())

        # Setting a custom user-uploaded icon_key + zh unit includes image_key and zh formatting
        self.client.post(
            "/api/tokensig/me/",
            data=json.dumps(
                {
                    "unit": "zh",
                    "iconKey": "img_v3_custom_self_uploaded_0001",
                }
            ),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        cb_zh = self.client.post(
            "/api/tokensig/feishu/callback/",
            data=cb_body,
            content_type="application/json",
        )
        self.assertEqual(cb_zh.status_code, 200)
        inline_zh = cb_zh.json()["inline"]
        self.assertIn("25.21亿", inline_zh["title"])
        self.assertEqual(
            inline_zh["image_key"],
            "img_v3_custom_self_uploaded_0001",
        )

        # Strict origin/path parsing: foreign domain, query-embedded URL, extra path, or userinfo must fall back
        for bad_ctx_url in (
            f"https://evil.example.com/api/tokensig/u/{public_id}/",
            f"https://evil.example.com/?q=https://www.wangjinghong.com/api/tokensig/u/{public_id}/",
            f"https://www.wangjinghong.com/api/tokensig/u/{public_id}/extra",
            f"https://user:pass@www.wangjinghong.com/api/tokensig/u/{public_id}/",
            f"https://www.wangjinghong.com:badport/api/tokensig/u/{public_id}/",
            f"https://www.wangjinghong.com:99999/api/tokensig/u/{public_id}/",
        ):
            bad_cb = self.client.post(
                "/api/tokensig/feishu/callback/",
                data=json.dumps(
                    {
                        "schema": "2.0",
                        "header": {"event_type": "url.preview.get"},
                        "event": {"context": {"url": bad_ctx_url}},
                    }
                ),
                content_type="application/json",
            )
            self.assertEqual(bad_cb.status_code, 200)
            self.assertEqual(
                bad_cb.json(),
                {"inline": {"title": "tokenSig · 飞书 AI Token 实时签名"}},
                f"Unexpected match for {bad_ctx_url}",
            )

        # Optional Verification Token enforcement when TOKENSIG_FEISHU_VERIFICATION_TOKENS is configured
        with override_settings(TOKENSIG_FEISHU_VERIFICATION_TOKENS=("vtok_secret_1",)):
            self.assertEqual(
                self.client.post(
                    "/api/tokensig/feishu/callback/",
                    data=json.dumps({"type": "url_verification", "challenge": "c1"}),
                    content_type="application/json",
                ).status_code,
                403,
            )
            self.assertEqual(
                self.client.post(
                    "/api/tokensig/feishu/callback/",
                    data=json.dumps({"type": "url_verification", "challenge": "c1", "token": "wrong"}),
                    content_type="application/json",
                ).status_code,
                403,
            )
            # Non-ASCII and lone-surrogate tokens must return 403 cleanly (no TypeError/UnicodeEncodeError)
            for bad_tok_body in (
                json.dumps({"type": "url_verification", "challenge": "c1", "token": "中文令牌"}),
                '{"type":"url_verification","challenge":"c1","token":"\\ud800"}',
            ):
                self.assertEqual(
                    self.client.post(
                        "/api/tokensig/feishu/callback/",
                        data=bad_tok_body,
                        content_type="application/json",
                    ).status_code,
                    403,
                )
            ok_verify = self.client.post(
                "/api/tokensig/feishu/callback/",
                data=json.dumps({"type": "url_verification", "challenge": "c1", "token": "vtok_secret_1"}),
                content_type="application/json",
            )
            self.assertEqual(ok_verify.status_code, 200)
            self.assertEqual(ok_verify.json(), {"challenge": "c1"})

            ok_event = self.client.post(
                "/api/tokensig/feishu/callback/",
                data=json.dumps(
                    {
                        "schema": "2.0",
                        "header": {"event_type": "url.preview.get", "token": "vtok_secret_1"},
                        "event": {"context": {"url": f"https://www.wangjinghong.com/api/tokensig/u/{public_id}/"}},
                    }
                ),
                content_type="application/json",
            )
            self.assertEqual(ok_event.status_code, 200)
            self.assertIn("25.21亿", ok_event.json()["inline"]["title"])

    def test_deeply_nested_json_returns_400_instead_of_500(self) -> None:
        _, token, csrf = self._init_profile()
        nested = "[" * 1500 + "]" * 1500
        self.assertEqual(
            self.client.post(
                "/api/tokensig/feishu/callback/",
                data=nested,
                content_type="application/json",
            ).status_code,
            400,
        )
        self.assertEqual(
            self.client.post(
                "/api/tokensig/me/",
                data=nested,
                content_type="application/json",
                HTTP_X_CSRFTOKEN=csrf,
            ).status_code,
            400,
        )
        self.assertEqual(
            self.client.post(
                "/api/tokensig/report/",
                data=nested,
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {token}",
            ).status_code,
            400,
        )

    def test_lone_surrogates_in_strings_return_400_without_db_writes(self) -> None:
        _, token, csrf = self._init_profile()
        # Surrogate in redirectUrl -> 400
        res_url = self.client.post(
            "/api/tokensig/me/",
            data='{"redirectUrl":"https://www.wangjinghong.com/\\ud800"}',
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(res_url.status_code, 400)

        # Surrogate in deviceName -> 400, zero writes
        base_str = json.dumps(_sample_report_payload(device_id="surrogate-dev"))
        bad_name = base_str.replace('"MacBook Pro"', '"Mac\\ud800Pro"')
        self.assertEqual(
            self.client.post(
                "/api/tokensig/report/",
                data=bad_name,
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {token}",
            ).status_code,
            400,
        )
        # Surrogate in byTool key -> 400, zero writes
        bad_tool = base_str.replace('"Claude Code"', '"Claude\\ud800Code"')
        self.assertEqual(
            self.client.post(
                "/api/tokensig/report/",
                data=bad_tool,
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {token}",
            ).status_code,
            400,
        )
        self.assertEqual(TokenSigDevice.objects.count(), 0)

    def test_disallowed_http_methods_return_405_before_csrf_check(self) -> None:
        self._login_and_csrf()
        for path, method in (
            ("/api/tokensig/me/init/", "put"),
            ("/api/tokensig/me/rotate-token/", "delete"),
            ("/api/tokensig/me/devices/dev-1/delete/", "patch"),
            ("/api/tokensig/u/u_1234567890", "post"),
            ("/api/tokensig/u/u_1234567890/", "post"),
        ):
            res = getattr(self.client, method)(path)
            self.assertEqual(res.status_code, 405, f"{method.upper()} {path} -> {res.status_code}")
            self.assertTrue(res.get("Allow"))

    def test_kill_switch_marker_file_and_production_path_resolution(self) -> None:
        # Production release layout resolves default disable file to shared/.tokensig-disabled
        with tempfile.TemporaryDirectory() as tmp:
            release_server = Path(tmp) / "releases" / "20261208-abc" / "server"
            release_server.mkdir(parents=True)
            runtime = resolve_runtime_settings(
                {"DJANGO_DEBUG": "true"},
                base_dir=release_server,
            )
            self.assertEqual(
                runtime.tokensig_disable_file,
                Path(tmp) / "shared" / ".tokensig-disabled",
            )

        profile_data, token, _ = self._init_profile()
        public_id = profile_data["publicId"]
        TokenSigProfile.objects.filter(public_id=public_id).update(
            redirect_url="https://github.com/ceilf6/tokenSig"
        )

        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / ".tokensig-disabled"
            with override_settings(TOKENSIG_DISABLE_FILE=marker):
                # Before marker exists -> normal
                self.assertEqual(self.client.get("/api/tokensig/me/").status_code, 200)

                # Create marker in-process -> immediate 503 on APIs, 302 -> /tokensig on /u/, 200 on /api/me/
                marker.write_text("disabled\n", encoding="utf-8")
                self.assertEqual(self.client.get("/api/tokensig/me/").status_code, 503)
                self.assertEqual(
                    self.client.post(
                        "/api/tokensig/report/",
                        data=json.dumps(_sample_report_payload()),
                        content_type="application/json",
                        HTTP_AUTHORIZATION=f"Bearer {token}",
                    ).status_code,
                    503,
                )
                self.assertEqual(
                    self.client.post(
                        "/api/tokensig/feishu/callback/",
                        data=json.dumps({"type": "url_verification", "challenge": "c"}),
                        content_type="application/json",
                    ).status_code,
                    503,
                )
                for ks_path in (
                    f"/api/tokensig/u/{public_id}",
                    f"/api/tokensig/u/{public_id}/",
                ):
                    redir = self.client.get(ks_path)
                    self.assertEqual(redir.status_code, 302)
                    self.assertEqual(redir["Location"], "/workshop/tokensig")
                self.assertEqual(self.client.get("/api/me/").status_code, 200)

    def test_shanghai_window_aggregation_and_offline_zeroing(self) -> None:
        profile_data, _, _ = self._init_profile()
        profile = TokenSigProfile.objects.get(public_id=profile_data["publicId"])
        # Device reported on 12-07 with usage on 12-01, then went offline
        dev = TokenSigDevice.objects.create(
            profile=profile,
            device_id="offline-mac",
            today_date="2026-12-07",
            recent_days_json=json.dumps({"2026-12-01": 100}),
            month_key="2026-11",
            month_tokens=500,
            all_tokens=1_000,
            by_tool_json=json.dumps({"Claude Code": 1_000}),
            collected_at_ms=1000,
        )
        # On 2026-12-08, 7-day window is [12-02 .. 12-08] -> 12-01 is strictly excluded
        totals = aggregate_profile_devices([dev], today=date(2026, 12, 8))
        self.assertEqual(totals["today"], 0)
        self.assertEqual(totals["week"], 0)
        self.assertEqual(totals["month"], 0)
        self.assertEqual(totals["all"], 1_000)

        # On 2026-12-07, 12-01 is within [12-01 .. 12-07] -> included in 7-day window
        totals_on_7 = aggregate_profile_devices([dev], today=date(2026, 12, 7))
        self.assertEqual(totals_on_7["week"], 100)

        # Format & placeholder rendering parity
        self.assertEqual(format_tokens(2_521_000_000, "en"), "2.52B")
        self.assertEqual(format_tokens(2_521_000_000, "zh"), "25.21亿")
        rendered = render_preview_text(
            "All { all } · Tools {tools} · {updated}",
            "en",
            totals,
            now=timezone.make_aware(datetime(2026, 12, 8, 9, 5)),
        )
        self.assertEqual(rendered, "All 1K · Tools Claude Code 1K · 09:05")

        # Extra redirect host allowlist
        with override_settings(TOKENSIG_EXTRA_REDIRECT_HOSTS=("docs.internal.example",)):
            ok_url, err = validate_redirect_url("https://docs.internal.example/guide")
            self.assertIsNone(err)
            self.assertEqual(ok_url, "https://docs.internal.example/guide")


_CONCURRENT_20TH_SLOT_SCRIPT = '''
import json, threading, time, django
django.setup()
from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.db import connections
from django.test import Client
from django.utils import timezone
from accounts.tests.helpers import gen_test_credential
from tokensig.models import DEFAULT_REDIRECT_URL, TokenSigDevice, TokenSigProfile

User = get_user_model()
user = User.objects.create_user("u_race", "race@example.com", gen_test_credential(), display_name="race")
EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)

client = Client(HTTP_HOST="127.0.0.1")
client.force_login(user)
csrf = client.get("/api/me/").json()["csrfToken"]
init = client.post("/api/tokensig/me/init/", data="{}", content_type="application/json", HTTP_X_CSRFTOKEN=csrf)
assert init.status_code == 201, init.content
token = init.json()["writeToken"]
profile = TokenSigProfile.objects.get(user=user)
for i in range(19):
    TokenSigDevice.objects.create(profile=profile, device_id=f"seed-{i:02d}", all_tokens=10, collected_at_ms=100)
connections.close_all()

today = timezone.localdate().isoformat()
month = today[:7]
barrier, statuses, errors, lock = threading.Barrier(2), [], [], threading.Lock()

def worker(dev_id):
    try:
        c = Client(HTTP_HOST="127.0.0.1")
        payload = {
            "deviceId": dev_id,
            "deviceName": dev_id,
            "dayTz": "Asia/Shanghai",
            "todayDate": today,
            "recentDays": {today: 100},
            "monthKey": month,
            "monthTokens": 100,
            "allTokens": 100,
            "byTool": {"Claude Code": 100},
            "collectedAtMs": int(time.time() * 1000) - 1000,
        }
        barrier.wait(timeout=10)
        res = c.post(
            "/api/tokensig/report/",
            data=json.dumps(payload),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        with lock:
            statuses.append(res.status_code)
    except BaseException as exc:
        with lock:
            errors.append(repr(exc))
    finally:
        connections.close_all()

threads = [threading.Thread(target=worker, args=(name,)) for name in ("contender-a", "contender-b")]
for t in threads:
    t.start()
for t in threads:
    t.join(timeout=15)

count = TokenSigDevice.objects.filter(profile=profile).count()
connections.close_all()
print(json.dumps({"statuses": sorted(statuses), "errors": errors, "count": count}))
'''


class TokenSigConcurrencyTests(TestCase):
    def test_concurrent_20th_device_slot_race(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            env = os.environ.copy()
            env.update(
                {
                    "DJANGO_DEBUG": "true",
                    "DJANGO_SETTINGS_MODULE": "config.settings",
                    "SQLITE_PATH": str(Path(tmp) / "race.sqlite3"),
                    "DJANGO_CACHE_PATH": str(Path(tmp) / "cache"),
                    "EMAIL_FILE_PATH": str(Path(tmp) / "mail"),
                    "PYTHONPATH": str(SERVER_DIR),
                }
            )
            subprocess.run(
                [sys.executable, str(SERVER_DIR / "manage.py"), "migrate", "--noinput"],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            proc = subprocess.run(
                [sys.executable, "-c", _CONCURRENT_20TH_SLOT_SCRIPT],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            result = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertEqual(result["errors"], [])
            self.assertEqual(result["statuses"], [200, 409])
            self.assertEqual(result["count"], 20)

    def test_concurrent_delete_and_report_preserves_archived_totals(self) -> None:
        script = '''
import json, threading, time, django
django.setup()
from allauth.account.models import EmailAddress
from django.contrib.auth import get_user_model
from django.db import connections
from django.test import Client
from django.utils import timezone
from accounts.tests.helpers import gen_test_credential
from tokensig.models import TokenSigDevice, TokenSigProfile
from tokensig.services import aggregate_profile_devices, parse_archived_devices

User = get_user_model()
user = User.objects.create_user("u_arc", "arc@example.com", gen_test_credential(), display_name="arc")
EmailAddress.objects.create(user=user, email=user.email, verified=True, primary=True)

client = Client(HTTP_HOST="127.0.0.1")
client.force_login(user)
csrf = client.get("/api/me/").json()["csrfToken"]
init = client.post("/api/tokensig/me/init/", data="{}", content_type="application/json", HTTP_X_CSRFTOKEN=csrf)
assert init.status_code == 201, init.content
token = init.json()["writeToken"]
profile = TokenSigProfile.objects.get(user=user)
today = timezone.localdate().isoformat()
month = today[:7]

# Seed two active devices to delete concurrently and one pre-archived device to re-sync concurrently
TokenSigDevice.objects.create(
    profile=profile, device_id="del-a", today_date=today,
    recent_days_json=json.dumps({today: 100}), month_key=month,
    month_tokens=100, all_tokens=1_000, by_tool_json=json.dumps({"Claude Code": 1_000}),
    collected_at_ms=100,
)
TokenSigDevice.objects.create(
    profile=profile, device_id="del-b", today_date=today,
    recent_days_json=json.dumps({today: 200}), month_key=month,
    month_tokens=200, all_tokens=2_000, by_tool_json=json.dumps({"Codex CLI": 2_000}),
    collected_at_ms=100,
)
profile.archived_devices_json = json.dumps({
    "resync-c": {
        "todayDate": today, "allTokens": 3_000, "monthKey": month,
        "monthTokens": 300, "recentDays": {today: 300},
        "byTool": {"Gemini CLI": 3_000}, "collectedAtMs": 100, "archivedAtMs": 100,
    }
})
profile.save(update_fields=["archived_devices_json"])
connections.close_all()

barrier, statuses, errors, lock = threading.Barrier(3), {}, [], threading.Lock()

def delete_worker(dev_id):
    try:
        c = Client(HTTP_HOST="127.0.0.1", enforce_csrf_checks=True)
        c.force_login(user)
        c_csrf = c.get("/api/me/").json()["csrfToken"]
        barrier.wait(timeout=10)
        res = c.post(
            f"/api/tokensig/me/devices/{dev_id}/delete/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=c_csrf,
        )
        with lock:
            statuses[dev_id] = res.status_code
    except BaseException as exc:
        with lock:
            errors.append(repr(exc))
    finally:
        connections.close_all()

def report_worker():
    try:
        c = Client(HTTP_HOST="127.0.0.1")
        payload = {
            "deviceId": "resync-c",
            "deviceName": "Resync C",
            "dayTz": "Asia/Shanghai",
            "todayDate": today,
            "recentDays": {today: 400},
            "monthKey": month,
            "monthTokens": 400,
            "allTokens": 4_000,
            "byTool": {"Gemini CLI": 4_000},
            "collectedAtMs": int(time.time() * 1000) - 1000,
        }
        barrier.wait(timeout=10)
        res = c.post(
            "/api/tokensig/report/",
            data=json.dumps(payload),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {token}",
        )
        with lock:
            statuses["resync-c"] = res.status_code
    except BaseException as exc:
        with lock:
            errors.append(repr(exc))
    finally:
        connections.close_all()

threads = [
    threading.Thread(target=delete_worker, args=("del-a",)),
    threading.Thread(target=delete_worker, args=("del-b",)),
    threading.Thread(target=report_worker),
]
for t in threads:
    t.start()
for t in threads:
    t.join(timeout=15)

profile.refresh_from_db()
active_devs = list(profile.devices.all())
totals = aggregate_profile_devices(active_devs, profile=profile)
archived_keys = sorted(parse_archived_devices(profile.archived_devices_json).keys())
connections.close_all()
print(json.dumps({
    "statuses": statuses,
    "errors": errors,
    "archived_keys": archived_keys,
    "active_ids": [d.device_id for d in active_devs],
    "total_all": totals["all"],
    "total_month": totals["month"],
    "total_today": totals["today"],
}))
'''
        with tempfile.TemporaryDirectory() as tmp:
            env = os.environ.copy()
            env.update(
                {
                    "DJANGO_DEBUG": "true",
                    "DJANGO_SETTINGS_MODULE": "config.settings",
                    "SQLITE_PATH": str(Path(tmp) / "archive-race.sqlite3"),
                    "DJANGO_CACHE_PATH": str(Path(tmp) / "cache"),
                    "EMAIL_FILE_PATH": str(Path(tmp) / "mail"),
                    "PYTHONPATH": str(SERVER_DIR),
                }
            )
            subprocess.run(
                [sys.executable, str(SERVER_DIR / "manage.py"), "migrate", "--noinput"],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            proc = subprocess.run(
                [sys.executable, "-c", script],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            result = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertEqual(result["errors"], [])
            self.assertEqual(
                result["statuses"], {"del-a": 200, "del-b": 200, "resync-c": 200}
            )
            self.assertEqual(result["archived_keys"], ["del-a", "del-b"])
            self.assertEqual(result["active_ids"], ["resync-c"])
            self.assertEqual(result["total_all"], 7_000)
            self.assertEqual(result["total_month"], 700)
            self.assertEqual(result["total_today"], 700)


class TokenSigAppScopedIconMapTests(TestCase):
    def test_callback_maps_preset_icons_per_app_id_and_omits_for_unmapped_apps(self) -> None:
        user = _create_user("iconmap@example.com")
        profile = TokenSigProfile.objects.create(
            user=user,
            public_id="u_0123456789",
            write_token_hash=hash_write_token("ts_live_iconmap_secret"),
            write_token_prefix="ts_live_icon…",
            template="总计 {all}",
            icon_key="img_v3_02e1_cf42a888-b257-4f5a-9ad7-22317623e75g",
        )
        with tempfile.TemporaryDirectory() as tmp:
            map_file = Path(tmp) / "tokensig-icon-map.json"
            map_file.write_text(
                json.dumps(
                    {
                        "cli_mapped_app_01": {
                            "img_v3_02e1_cf42a888-b257-4f5a-9ad7-22317623e75g": (
                                "img_v3_9999_owned-by-mapped-app-01"
                            )
                        }
                    }
                ),
                encoding="utf-8",
            )
            with override_settings(TOKENSIG_ICON_MAP_FILE=map_file):
                # 1) Mapped app receives its own uploaded image_key
                res_mapped = self.client.post(
                    "/api/tokensig/feishu/callback/",
                    data=json.dumps(
                        {
                            "schema": "2.0",
                            "header": {
                                "event_type": "url.preview.get",
                                "app_id": "cli_mapped_app_01",
                            },
                            "event": {
                                "context": {
                                    "url": f"https://www.wangjinghong.com/api/tokensig/u/{profile.public_id}/"
                                }
                            },
                        }
                    ),
                    content_type="application/json",
                )
                self.assertEqual(res_mapped.status_code, 200)
                self.assertEqual(
                    res_mapped.json()["inline"].get("image_key"),
                    "img_v3_9999_owned-by-mapped-app-01",
                )

                # 2) Unmapped external tenant app omits foreign preset key instead of failing preview
                res_other = self.client.post(
                    "/api/tokensig/feishu/callback/",
                    data=json.dumps(
                        {
                            "schema": "2.0",
                            "header": {
                                "event_type": "url.preview.get",
                                "app_id": "cli_external_tenant_99",
                            },
                            "event": {
                                "context": {
                                    "url": f"https://www.wangjinghong.com/api/tokensig/u/{profile.public_id}/"
                                }
                            },
                        }
                    ),
                    content_type="application/json",
                )
                self.assertEqual(res_other.status_code, 200)
                self.assertNotIn("image_key", res_other.json()["inline"])
                self.assertIn("总计", res_other.json()["inline"]["title"])

                # 3) Custom user-supplied image_key (non-preset) passes through directly
                profile.icon_key = "img_v3_custom_tenant_key_123456"
                profile.save(update_fields=["icon_key"])
                res_custom = self.client.post(
                    "/api/tokensig/feishu/callback/",
                    data=json.dumps(
                        {
                            "schema": "2.0",
                            "header": {
                                "event_type": "url.preview.get",
                                "app_id": "cli_external_tenant_99",
                            },
                            "event": {
                                "context": {
                                    "url": f"https://www.wangjinghong.com/api/tokensig/u/{profile.public_id}/"
                                }
                            },
                        }
                    ),
                    content_type="application/json",
                )
                self.assertEqual(res_custom.status_code, 200)
                self.assertEqual(
                    res_custom.json()["inline"].get("image_key"),
                    "img_v3_custom_tenant_key_123456",
                )


class TokenSigChatCardAndCrawlerTests(TestCase):
    REAL_LARK_CRAWLER_UA = (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_6) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/91.0.4450.0 Safari/537.36 LarkUrl"
    )
    REAL_FEISHU_HUMAN_UA = (
        "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 "
        "(KHTML, like Gecko) Version/27.2.1 Mobile/15E148 Safari/604.1 Lark/8.9.14 "
        "LarkLocale/zh_CN ChannelName/Feishu appid/1378; appname/Feishu;"
    )

    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.user = _create_user("chatcard@example.com", verified=True)
        self.client = Client(enforce_csrf_checks=True)
        self.profile = TokenSigProfile.objects.create(
            user=self.user,
            public_id="u_cc11223344",
            write_token_hash=hash_write_token("ts_live_chat_card_secret"),
            write_token_prefix="ts_live_chat…",
            template="总计 {all} · 今日 {today}",
            unit="en",
            redirect_url="https://github.com/ceilf6/tokenSig",
        )
        today = timezone.localdate().isoformat()
        month_key = today[:7]
        TokenSigDevice.objects.create(
            profile=self.profile,
            device_id="mac-main",
            device_name="MacBook Pro",
            today_date=today,
            recent_days_json=json.dumps({today: 450_000}),
            month_key=month_key,
            month_tokens=1_650_000,
            all_tokens=2_521_000_000,
            by_tool_json=json.dumps(
                {
                    "Claude Code": 1_800_000_000,
                    "Codex CLI": 500_000_000,
                    "Gemini CLI": 150_000_000,
                    "OpenCode": 71_000_000,
                }
            ),
            collected_at_ms=int(time.time() * 1000) - 5_000,
        )

    def test_format_tools_summary_and_render_preview_text_parity(self) -> None:
        by_tool = {
            "Claude Code": 1_800_000_000,
            "Codex CLI": 500_000_000,
            "Gemini CLI": 150_000_000,
            "OpenCode": 71_000_000,
            "ZeroTool": 0,
        }
        # limit=None keeps all 4 positive tools (ignoring 0) and strips " CLI"
        self.assertEqual(
            format_tools_summary(by_tool, "en", limit=None),
            "Claude Code 1.8B / Codex 500M / Gemini 150M / OpenCode 71M",
        )
        # limit=3 caps at top 3 positive tools
        self.assertEqual(
            format_tools_summary(by_tool, "zh", limit=3),
            "Claude Code 18亿 / Codex 5亿 / Gemini 1.5亿",
        )
        self.assertEqual(format_tools_summary({}, "en", limit=3), "")
        self.assertEqual(format_tools_summary(None, "en", limit=3), "")

        # render_preview_text preserves all 4 positive tools without truncation
        rendered_full = render_preview_text(
            "Tools: {tools}",
            "en",
            {"all": 0, "today": 0, "week": 0, "month": 0, "byTool": by_tool},
        )
        self.assertEqual(
            rendered_full,
            "Tools: Claude Code 1.8B / Codex 500M / Gemini 150M / OpenCode 71M",
        )
        # Empty / missing / None byTool still falls back to "0"
        for empty_totals in (
            {"all": 0, "byTool": {}},
            {"all": 0},
            {"all": 0, "byTool": None},
        ):
            self.assertEqual(
                render_preview_text("Tools: {tools}", "en", empty_totals),
                "Tools: 0",
            )

    def test_build_feishu_inline_payload_preserves_now_and_syncs_card_title(self) -> None:
        self.profile.template = "总计 {all} · 更新 {updated}"
        self.profile.save(update_fields=["template"])
        fixed_now = timezone.make_aware(datetime(2026, 12, 9, 9, 5))
        payload = build_feishu_inline_payload(
            self.profile,
            list(self.profile.devices.all()),
            host="im_message",
            now=fixed_now,
        )
        self.assertEqual(payload["inline"]["title"], "总计 2.52B · 更新 09:05")
        self.assertEqual(payload["card"]["type"], "raw")
        self.assertEqual(
            payload["card"]["data"]["header"]["title"]["content"],
            payload["inline"]["title"],
        )

    def test_render_preview_text_date_placeholders_and_boundaries(self) -> None:
        from zoneinfo import ZoneInfo

        totals = {"all": 1_000, "today": 0, "week": 0, "month": 0, "byTool": {}}
        shanghai = ZoneInfo("Asia/Shanghai")
        utc = ZoneInfo("UTC")

        # Same day, elapsed past day, and future countdown on 2026-12-18 Asia/Shanghai
        now_dec18 = datetime(2026, 12, 18, 10, 30, tzinfo=shanghai)
        self.assertEqual(
            render_preview_text(
                "第 {day:2026-12-02} 天 · 已过 {days:2026-12-02} 天 · 当天 {day:2026-12-18}/{days:2026-12-18} · 倒计时 {until:2026-12-25}",
                "en",
                totals,
                now=now_dec18,
            ),
            "第 17 天 · 已过 16 天 · 当天 1/0 · 倒计时 7",
        )

        # Future start clamps day/days to 0; past/same-day target clamps until to 0
        self.assertEqual(
            render_preview_text(
                "{day:2026-12-19} {days:2026-12-19} {until:2026-12-18} {until:2026-12-01}",
                "en",
                totals,
                now=now_dec18,
            ),
            "0 0 0 0",
        )

        # Leap year crossing (2024 is leap, 1900 is not)
        now_mar1 = datetime(2024, 3, 1, 0, 0, tzinfo=shanghai)
        self.assertEqual(
            render_preview_text(
                "{day:2024-02-28} {days:2024-02-28} {day:2024-02-29}",
                "en",
                totals,
                now=now_mar1,
            ),
            "3 2 2",
        )

        # Shanghai midnight rollover must use Asia/Shanghai even if Django TIME_ZONE is UTC
        before_midnight_utc = datetime(2026, 12, 17, 15, 59, 59, tzinfo=utc)
        at_midnight_utc = datetime(2026, 12, 17, 16, 0, 0, tzinfo=utc)
        with override_settings(TIME_ZONE="UTC"):
            self.assertEqual(
                render_preview_text("第 {day:2026-12-02} 天 ({updated})", "en", totals, now=before_midnight_utc),
                "第 16 天 (23:59)",
            )
            self.assertEqual(
                render_preview_text("第 {day:2026-12-02} 天 ({updated})", "en", totals, now=at_midnight_utc),
                "第 17 天 (00:00)",
            )

        # Case-insensitivity & spaces around key/colon/date
        self.assertEqual(
            render_preview_text("{ DAY : 2026-12-02 } / { Until: 2026-12-20 }", "en", totals, now=now_dec18),
            "17 / 2",
        )

        # Invalid dates, out-of-range years, missing date arg, or colon on non-date keys stay untouched
        untouched = (
            "{day:2026-02-30} {day:1900-02-29} {day:1899-12-31} {day:2101-01-01} "
            "{day} {days} {until} {all:2026-12-02} {unknown:2026-12-02}"
        )
        self.assertEqual(
            render_preview_text(untouched, "en", totals, now=now_dec18),
            untouched,
        )

        # End-to-end Feishu im_message card header + inline title reuse render_preview_text
        self.profile.template = "tokens: {all} · 第 {day:2026-12-02} 天"
        self.profile.save(update_fields=["template"])
        payload = build_feishu_inline_payload(
            self.profile,
            list(self.profile.devices.all()),
            host="im_message",
            now=now_dec18,
        )
        self.assertEqual(payload["inline"]["title"], "tokens: 2.52B · 第 17 天")
        self.assertEqual(
            payload["card"]["data"]["header"]["title"]["content"],
            "tokens: 2.52B · 第 17 天",
        )

    def test_im_message_callback_attaches_raw_card_while_other_hosts_stay_inline_only(self) -> None:
        # 1) im_message host -> inline + raw card with exactly 2 read-only SELECT queries
        cb_body = json.dumps(
            {
                "schema": "2.0",
                "header": {"event_type": "url.preview.get"},
                "event": {
                    "host": "im_message",
                    "context": {
                        "url": f"https://www.wangjinghong.com/api/tokensig/u/{self.profile.public_id}"
                    },
                },
            }
        )
        with self.assertNumQueries(2) as ctx:
            res = self.client.post(
                "/api/tokensig/feishu/callback/",
                data=cb_body,
                content_type="application/json",
            )
        self.assertEqual(res.status_code, 200)
        for q in ctx.captured_queries:
            self.assertTrue(q["sql"].lstrip().upper().startswith("SELECT"), q["sql"])
        data = res.json()
        self.assertIn("2.52B", data["inline"]["title"])
        card = data["card"]
        self.assertEqual(card["type"], "raw")
        card_data = card["data"]
        # Strict Card JSON 2.0 contract: schema=2.0, body.elements, no 1.0 top-level elements/wide_screen_mode
        self.assertEqual(card_data["schema"], "2.0")
        self.assertNotIn("elements", card_data)
        self.assertNotIn("wide_screen_mode", card_data.get("config", {}))
        self.assertEqual(card_data["header"]["title"]["tag"], "plain_text")
        self.assertEqual(card_data["header"]["title"]["content"], data["inline"]["title"])
        body_elements = card_data["body"]["elements"]
        self.assertEqual(len(body_elements), 4)
        row_1, row_2, summary_div, action_btn = body_elements
        self.assertEqual(row_1["tag"], "column_set")
        self.assertEqual(row_2["tag"], "column_set")
        self.assertIn("2.52B", row_1["columns"][0]["elements"][0]["content"])
        self.assertIn("1.65M", row_1["columns"][1]["elements"][0]["content"])
        self.assertIn("450K", row_2["columns"][0]["elements"][0]["content"])
        self.assertIn("450K", row_2["columns"][1]["elements"][0]["content"])
        self.assertEqual(summary_div["tag"], "div")
        self.assertEqual(summary_div["text"]["tag"], "plain_text")
        self.assertIn("设备数：1 台", summary_div["text"]["content"])
        self.assertIn("Claude Code 1.8B / Codex 500M / Gemini 150M", summary_div["text"]["content"])
        self.assertNotIn("OpenCode", summary_div["text"]["content"])
        self.assertEqual(action_btn["tag"], "button")
        self.assertEqual(action_btn["behaviors"][0]["type"], "open_url")
        self.assertEqual(
            action_btn["behaviors"][0]["default_url"],
            "https://github.com/ceilf6/tokenSig",
        )

        # 2) Missing host, personal_signature, or non-string host -> pure inline without card
        for host_event in (
            {"context": {"url": f"https://www.wangjinghong.com/api/tokensig/u/{self.profile.public_id}"}},
            {
                "host": "personal_signature",
                "context": {"url": f"https://www.wangjinghong.com/api/tokensig/u/{self.profile.public_id}"},
            },
            {
                "host": 12345,
                "context": {"url": f"https://www.wangjinghong.com/api/tokensig/u/{self.profile.public_id}"},
            },
        ):
            r_inline = self.client.post(
                "/api/tokensig/feishu/callback/",
                data=json.dumps(
                    {
                        "schema": "2.0",
                        "header": {"event_type": "url.preview.get"},
                        "event": host_event,
                    }
                ),
                content_type="application/json",
            )
            self.assertEqual(r_inline.status_code, 200)
            self.assertNotIn("card", r_inline.json())
            self.assertIn("2.52B", r_inline.json()["inline"]["title"])

        # 3) Markdown characters in byTool stay in plain_text note; invalid redirect_url falls back to default
        TokenSigDevice.objects.filter(profile=self.profile).update(
            by_tool_json=json.dumps({"[evil](https://evil.example)": 1000})
        )
        TokenSigProfile.objects.filter(pk=self.profile.pk).update(
            unit="zh",
            redirect_url="https://evil.example.com/phish",
        )
        res_safe = self.client.post(
            "/api/tokensig/feishu/callback/",
            data=cb_body,
            content_type="application/json",
        )
        self.assertEqual(res_safe.status_code, 200)
        safe_card = res_safe.json()["card"]["data"]
        self.assertEqual(safe_card["schema"], "2.0")
        safe_elements = safe_card["body"]["elements"]
        self.assertIn("25.21亿", safe_elements[0]["columns"][0]["elements"][0]["content"])
        self.assertEqual(safe_elements[2]["tag"], "div")
        self.assertEqual(safe_elements[2]["text"]["tag"], "plain_text")
        self.assertIn("[evil](https://evil.example)", safe_elements[2]["text"]["content"])
        self.assertEqual(
            safe_elements[3]["behaviors"][0]["default_url"],
            DEFAULT_REDIRECT_URL,
        )

        # 4) Fallback branches (suspended / unknown URL) stay pure inline even when host == im_message
        TokenSigProfile.objects.filter(pk=self.profile.pk).update(is_suspended=True)
        for bad_url in (
            f"https://www.wangjinghong.com/api/tokensig/u/{self.profile.public_id}",
            "https://www.wangjinghong.com/api/tokensig/u/u_0000000000",
        ):
            r_fb = self.client.post(
                "/api/tokensig/feishu/callback/",
                data=json.dumps(
                    {
                        "schema": "2.0",
                        "header": {"event_type": "url.preview.get"},
                        "event": {"host": "im_message", "context": {"url": bad_url}},
                    }
                ),
                content_type="application/json",
            )
            self.assertEqual(r_fb.status_code, 200)
            self.assertEqual(r_fb.json(), {"inline": {"title": FALLBACK_PREVIEW_TITLE}})

    def test_lark_url_crawler_gets_escaped_og_html_while_human_clicks_redirect_302(self) -> None:
        # Inject HTML metacharacters into both template and byTool to verify strict escaping
        self.profile.template = 'AI <script>"\'& {all}'
        self.profile.save(update_fields=["template"])
        TokenSigDevice.objects.filter(profile=self.profile).update(
            by_tool_json=json.dumps({'<img src="x">&\'': 1_800_000_000})
        )
        totals = aggregate_profile_devices(list(self.profile.devices.all()))
        expected_title = render_preview_text(self.profile.template, self.profile.unit, totals)
        expected_desc = build_lark_crawler_description(totals, self.profile.unit)
        escaped_title = html.escape(expected_title, quote=True)
        escaped_desc = html.escape(expected_desc, quote=True)

        for path in (
            f"/api/tokensig/u/{self.profile.public_id}",
            f"/api/tokensig/u/{self.profile.public_id}/",
        ):
            # GET with real LarkUrl crawler UA -> 200 text/html with escaped title & OG meta
            res_get = self.client.get(path, HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA)
            self.assertEqual(res_get.status_code, 200)
            self.assertEqual(res_get["Content-Type"], "text/html; charset=utf-8")
            self.assertIn("no-store", res_get.get("Cache-Control", ""))
            vary_tokens = {v.strip().lower() for v in res_get.get("Vary", "").split(",") if v.strip()}
            self.assertIn("user-agent", vary_tokens)
            self.assertIn("cookie", vary_tokens)
            body = res_get.content.decode("utf-8")
            self.assertIn('<meta name="robots" content="noindex, nofollow">', body)
            self.assertIn(f"<title>{escaped_title}</title>", body)
            self.assertIn(f'<meta property="og:title" content="{escaped_title}">', body)
            self.assertIn(f'<meta property="og:description" content="{escaped_desc}">', body)
            self.assertIn('<link rel="icon" href="/favicon.ico" sizes="32x32">', body)
            self.assertIn(
                '<link rel="icon" id="favicon" type="image/svg+xml" sizes="any" href="/favicon-shore.svg">',
                body,
            )
            self.assertNotIn("<script>", body)
            self.assertNotIn('<img src="x">', body)

            # Theme cookie forwarding on both active profile and nonexistent fallback crawler HTML
            for cookie_val, expected_theme in (
                ("shore", "shore"),
                ("forest", "forest"),
                ("midnight", "midnight"),
                ("__proto__", "shore"),
            ):
                self.client.cookies["wjh_theme"] = cookie_val
                for probe_path in (path, "/api/tokensig/u/nonexistent_probe_id/"):
                    themed_res = self.client.get(probe_path, HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA)
                    self.assertEqual(themed_res.status_code, 200)
                    themed_body = themed_res.content.decode("utf-8")
                    self.assertIn('<link rel="icon" href="/favicon.ico" sizes="32x32">', themed_body)
                    self.assertIn(
                        f'<link rel="icon" id="favicon" type="image/svg+xml" sizes="any" href="/favicon-{expected_theme}.svg">',
                        themed_body,
                    )
            self.client.cookies.pop("wjh_theme", None)

            # HEAD with real LarkUrl crawler UA -> 200 text/html, headers intact, empty body
            res_head = self.client.head(path, HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA)
            self.assertEqual(res_head.status_code, 200)
            self.assertEqual(res_head["Content-Type"], "text/html; charset=utf-8")
            self.assertIn("no-store", res_head.get("Cache-Control", ""))
            head_vary = {v.strip().lower() for v in res_head.get("Vary", "").split(",") if v.strip()}
            self.assertIn("user-agent", head_vary)
            self.assertIn("cookie", head_vary)
            self.assertEqual(res_head.content, b"")

            # Real Feishu in-app human click UA & standard browser UA -> direct 302 redirect
            for human_ua in (self.REAL_FEISHU_HUMAN_UA, "Mozilla/5.0 Chrome/131.0.0.0"):
                res_302 = self.client.get(path, HTTP_USER_AGENT=human_ua)
                self.assertEqual(res_302.status_code, 302)
                self.assertEqual(res_302["Location"], "https://github.com/ceilf6/tokenSig")
                self.assertIn("no-store", res_302.get("Cache-Control", ""))
                vary_302 = {v.strip().lower() for v in res_302.get("Vary", "").split(",") if v.strip()}
                self.assertIn("user-agent", vary_302)

    def test_lark_crawler_enforces_sql_limit_20_when_more_than_20_devices_exist(self) -> None:
        TokenSigDevice.objects.filter(profile=self.profile).delete()
        base_dt = timezone.now()
        # 2 older devices totaling 9_000_000 (excluded by LIMIT 20)
        for i in range(2):
            dev = TokenSigDevice.objects.create(
                profile=self.profile,
                device_id=f"old-{i:02d}",
                all_tokens=4_500_000,
                collected_at_ms=100,
            )
            TokenSigDevice.objects.filter(pk=dev.pk).update(
                updated_at=base_dt - timedelta(days=10 + i)
            )
        # 20 newer devices totaling 2_000_000 (included by LIMIT 20)
        for i in range(20):
            dev = TokenSigDevice.objects.create(
                profile=self.profile,
                device_id=f"new-{i:02d}",
                all_tokens=100_000,
                collected_at_ms=200,
            )
            TokenSigDevice.objects.filter(pk=dev.pk).update(
                updated_at=base_dt - timedelta(minutes=i)
            )

        with self.assertNumQueries(2) as ctx:
            res = self.client.get(
                f"/api/tokensig/u/{self.profile.public_id}",
                HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA,
            )
        self.assertEqual(res.status_code, 200)
        device_sql = ctx.captured_queries[1]["sql"].upper()
        self.assertIn("LIMIT 20", device_sql)
        body = res.content.decode("utf-8")
        self.assertIn("累计 2M", body)
        self.assertNotIn("累计 11M", body)

    def test_lark_crawler_degrades_safely_on_kill_switch_suspended_orphan_and_unknown(self) -> None:
        # 1) Unknown public_id -> 200 fallback HTML without leaking user data
        res_unknown = self.client.get(
            "/api/tokensig/u/u_0000000000",
            HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA,
        )
        self.assertEqual(res_unknown.status_code, 200)
        unknown_body = res_unknown.content.decode("utf-8")
        self.assertIn(FALLBACK_PREVIEW_TITLE, unknown_body)
        self.assertIn(FALLBACK_CRAWLER_DESCRIPTION, unknown_body)

        # 2) Kill-switch active -> LarkUrl gets 200 fallback HTML; normal UA keeps 302 -> /tokensig
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / ".tokensig-disabled"
            marker.write_text("disabled\n", encoding="utf-8")
            with override_settings(TOKENSIG_DISABLE_FILE=marker):
                res_ks_bot = self.client.get(
                    f"/api/tokensig/u/{self.profile.public_id}",
                    HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA,
                )
                self.assertEqual(res_ks_bot.status_code, 200)
                ks_body = res_ks_bot.content.decode("utf-8")
                self.assertIn(FALLBACK_PREVIEW_TITLE, ks_body)
                self.assertNotIn("2.52B", ks_body)
                self.assertNotIn("github.com", ks_body)

                res_ks_human = self.client.get(
                    f"/api/tokensig/u/{self.profile.public_id}",
                    HTTP_USER_AGENT="Mozilla/5.0 Chrome/131.0.0.0",
                )
                self.assertEqual(res_ks_human.status_code, 302)
                self.assertEqual(res_ks_human["Location"], "/workshop/tokensig")

        # 3) Suspended profile -> 200 fallback HTML
        TokenSigProfile.objects.filter(pk=self.profile.pk).update(is_suspended=True)
        res_susp = self.client.get(
            f"/api/tokensig/u/{self.profile.public_id}",
            HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA,
        )
        self.assertEqual(res_susp.status_code, 200)
        self.assertIn(FALLBACK_PREVIEW_TITLE, res_susp.content.decode("utf-8"))
        self.assertNotIn("2.52B", res_susp.content.decode("utf-8"))

        # 4) Orphan profile -> 200 fallback HTML
        TokenSigProfile.objects.filter(pk=self.profile.pk).update(is_suspended=False)
        with connection.cursor() as cursor:
            cursor.execute("DELETE FROM account_emailaddress WHERE user_id = %s", [self.user.pk])
            cursor.execute("DELETE FROM accounts_user WHERE id = %s", [self.user.pk])
        res_orphan = self.client.get(
            f"/api/tokensig/u/{self.profile.public_id}",
            HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA,
        )
        self.assertEqual(res_orphan.status_code, 200)
        self.assertIn(FALLBACK_PREVIEW_TITLE, res_orphan.content.decode("utf-8"))
        self.assertNotIn("2.52B", res_orphan.content.decode("utf-8"))


class TokenSigMonotonicTotalsTests(TestCase):
    REAL_LARK_CRAWLER_UA = TokenSigChatCardAndCrawlerTests.REAL_LARK_CRAWLER_UA

    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.user = _create_user("monotonic@example.com", verified=True)
        self.client = Client(enforce_csrf_checks=True)
        self.client.force_login(self.user)
        self.csrf = self.client.get("/api/me/").json()["csrfToken"]
        init_res = self.client.post(
            "/api/tokensig/me/init/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=self.csrf,
        )
        self.assertEqual(init_res.status_code, 201)
        body = init_res.json()
        self.profile_data = body["profile"]
        self.public_id = self.profile_data["publicId"]
        self.write_token = body["writeToken"]
        self.profile = TokenSigProfile.objects.get(public_id=self.public_id)

    def _post_report(self, payload: dict[str, object]):
        return self.client.post(
            "/api/tokensig/report/",
            data=json.dumps(payload),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.write_token}",
        )

    def _delete_device(self, device_id: str):
        return self.client.post(
            f"/api/tokensig/me/devices/{device_id}/delete/",
            data="{}",
            content_type="application/json",
            HTTP_X_CSRFTOKEN=self.csrf,
        )

    def test_merge_device_fields_monotonic_returns_exact_9_model_fields_and_max_collected_at_ms(
        self,
    ) -> None:
        today = date(2026, 12, 9)
        prev = {
            "today_date": "2026-12-09",
            "recent_days": {"2026-12-09": 500, "2026-12-08": 300},
            "month_key": "2026-12",
            "month_tokens": 1_000,
            "all_tokens": 5_000,
            "by_tool": {"Claude Code": 4_000, "Codex CLI": 1_000},
            "collected_at_ms": 2_000_000,
        }
        incoming_cleaned = {
            "device_id": "laptop-01",
            "device_name": "Laptop Renamed",
            "today_date": "2026-12-08",
            "recent_days_json": json.dumps({"2026-12-09": 200, "2026-12-07": 400}),
            "month_key": "2026-12",
            "month_tokens": 700,
            "all_tokens": 3_000,
            "by_tool_json": json.dumps({"Claude Code": 2_000, "Gemini CLI": 600}),
            "collected_at_ms": 1_500_000,
        }
        merged = merge_device_fields_monotonic(prev, incoming_cleaned, today=today)
        expected_keys = {
            f.name
            for f in TokenSigDevice._meta.concrete_fields
            if f.name not in {"id", "profile", "updated_at"}
        }
        self.assertEqual(set(merged.keys()), expected_keys)
        self.assertEqual(len(merged), 9)
        self.assertEqual(merged["device_id"], "laptop-01")
        self.assertEqual(merged["device_name"], "Laptop Renamed")
        self.assertEqual(merged["today_date"], "2026-12-09")
        self.assertEqual(merged["month_key"], "2026-12")
        self.assertEqual(merged["month_tokens"], 1_000)
        self.assertEqual(merged["all_tokens"], 5_000)
        self.assertEqual(merged["collected_at_ms"], 2_000_000)
        self.assertEqual(
            json.loads(merged["recent_days_json"]),
            {"2026-12-07": 400, "2026-12-08": 300, "2026-12-09": 500},
        )
        self.assertEqual(
            json.loads(merged["by_tool_json"]),
            {"Claude Code": 4_000, "Codex CLI": 1_000, "Gemini CLI": 600},
        )

    def test_future_date_and_mismatched_month_rejected_without_poisoning(self) -> None:
        today = timezone.localdate()
        today_iso = today.isoformat()
        month_key = today.strftime("%Y-%m")
        future_iso = (today + timedelta(days=5)).isoformat()
        past_iso = (today - timedelta(days=20)).isoformat()
        base_ts = int(time.time() * 1000) - 60_000

        bad_payloads = [
            _sample_report_payload(
                today_date="2099-01-01",
                month_key="2099-01",
                recent_days={"2099-01-01": 999},
                collected_at_ms=base_ts,
            ),
            _sample_report_payload(
                today_date=past_iso,
                month_key=past_iso[:7],
                recent_days={past_iso: 999},
                collected_at_ms=base_ts + 1,
            ),
            _sample_report_payload(
                today_date=today_iso,
                month_key="2099-01",
                recent_days={today_iso: 999},
                collected_at_ms=base_ts + 2,
            ),
            _sample_report_payload(
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 100, future_iso: 999},
                collected_at_ms=base_ts + 3,
            ),
        ]
        for bad in bad_payloads:
            res = self._post_report(bad)
            self.assertEqual(res.status_code, 400, res.content)
            self.assertEqual(res.json()["error"], "invalid_payload")
        self.assertEqual(TokenSigDevice.objects.filter(profile=self.profile).count(), 0)

        # Subsequent legitimate report succeeds cleanly with normal today/week/month totals
        cache.clear()
        ok_res = self._post_report(
            _sample_report_payload(
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 320_000},
                month_tokens=800_000,
                all_tokens=1_500_000,
                collected_at_ms=base_ts + 10,
            )
        )
        self.assertEqual(ok_res.status_code, 200)
        me_totals = self.client.get("/api/tokensig/me/").json()["profile"]["totals"]
        self.assertEqual(me_totals["today"], 320_000)
        self.assertEqual(me_totals["week"], 320_000)
        self.assertEqual(me_totals["month"], 800_000)
        self.assertEqual(me_totals["all"], 1_500_000)

    def test_smaller_report_retains_high_water_mark_and_unions_tools_and_days_with_other_overflow(
        self,
    ) -> None:
        today = timezone.localdate()
        today_iso = today.isoformat()
        month_key = today.strftime("%Y-%m")
        base_ts = int(time.time() * 1000) - 60_000

        # Report 1: high values + 7 days + 20 tools
        days_1 = {(today - timedelta(days=i)).isoformat(): (i + 1) * 100 for i in range(7)}
        tools_1 = {f"Tool-{i:02d}": 1_000 + i * 10 for i in range(20)}
        r1 = self._post_report(
            _sample_report_payload(
                device_id="dev-mono",
                today_date=today_iso,
                month_key=month_key,
                recent_days=days_1,
                month_tokens=500_000,
                all_tokens=2_000_000,
                by_tool=tools_1,
                collected_at_ms=base_ts,
            )
        )
        self.assertEqual(r1.status_code, 200)

        # Report 2: log cleared -> smaller totals, older days union, 20 different tools (total 40 > 20)
        cache.clear()
        days_2 = {
            today_iso: 50,
            (today - timedelta(days=7)).isoformat(): 900,
            (today - timedelta(days=8)).isoformat(): 950,
        }
        tools_2 = {f"Tool-{i:02d}": 2_000 + i for i in range(20, 40)}
        tools_2["Tool-00"] = 0
        # Keep <= 20 keys per single report
        tools_2 = dict(list(tools_2.items())[:20])
        r2 = self._post_report(
            _sample_report_payload(
                device_id="dev-mono",
                today_date=today_iso,
                month_key=month_key,
                recent_days=days_2,
                month_tokens=100_000,
                all_tokens=400_000,
                by_tool=tools_2,
                collected_at_ms=base_ts + 5_000,
            )
        )
        self.assertEqual(r2.status_code, 200)

        dev = TokenSigDevice.objects.get(profile=self.profile, device_id="dev-mono")
        self.assertEqual(dev.all_tokens, 2_000_000)
        self.assertEqual(dev.month_tokens, 500_000)
        stored_days = json.loads(dev.recent_days_json)
        self.assertEqual(stored_days[today_iso], 100)
        self.assertEqual(len(stored_days), 9)
        for day_k, day_v in days_1.items():
            self.assertEqual(stored_days[day_k], day_v)
        stored_tools = json.loads(dev.by_tool_json)
        self.assertEqual(len(stored_tools), 40)
        self.assertEqual(stored_tools["Tool-00"], 1_000)

        # Report 3: push 20 more unique tools -> 60 total > 50, top 50 retained without synthetic bucket
        cache.clear()
        tools_3 = {f"Tool-{i:02d}": 500 + i for i in range(40, 60)}
        r3 = self._post_report(
            _sample_report_payload(
                device_id="dev-mono",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 150},
                month_tokens=600_000,
                all_tokens=2_500_000,
                by_tool=tools_3,
                collected_at_ms=base_ts + 10_000,
            )
        )
        self.assertEqual(r3.status_code, 200)
        dev.refresh_from_db()
        final_tools = json.loads(dev.by_tool_json)
        self.assertEqual(len(final_tools), MAX_MERGED_BY_TOOL_ENTRIES)
        self.assertNotIn("Other", final_tools)
        trimmed_sum = sum(final_tools.values())

        # Report 4: re-reporting the trimmed lower-ranked tools must NEVER double-count or inflate sum(byTool)
        cache.clear()
        r4 = self._post_report(
            _sample_report_payload(
                device_id="dev-mono",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 150},
                month_tokens=600_000,
                all_tokens=2_500_000,
                by_tool=tools_3,
                collected_at_ms=base_ts + 15_000,
            )
        )
        self.assertEqual(r4.status_code, 200)
        dev.refresh_from_db()
        tools_after_re_report = json.loads(dev.by_tool_json)
        self.assertEqual(tools_after_re_report, final_tools)
        self.assertEqual(sum(tools_after_re_report.values()), trimmed_sum)
        self.assertEqual(dev.all_tokens, 2_500_000)

    def test_month_rollover_stale_month_guard_and_offline_calendar_window(self) -> None:
        prev_nov = {
            "today_date": "2026-11-30",
            "recent_days": {"2026-11-30": 400},
            "month_key": "2026-11",
            "month_tokens": 9_000,
            "all_tokens": 50_000,
            "by_tool": {"Claude Code": 50_000},
            "collected_at_ms": 1_000,
        }
        # Advance to new month 2026-12
        dec_incoming = {
            "device_id": "dev-cal",
            "device_name": "Cal",
            "today_date": "2026-12-01",
            "recent_days_json": json.dumps({"2026-12-01": 250}),
            "month_key": "2026-12",
            "month_tokens": 250,
            "all_tokens": 50_250,
            "by_tool_json": json.dumps({"Claude Code": 50_250}),
            "collected_at_ms": 2_000,
        }
        merged_dec = merge_device_fields_monotonic(
            prev_nov, dec_incoming, today=date(2026, 12, 1)
        )
        self.assertEqual(merged_dec["month_key"], "2026-12")
        self.assertEqual(merged_dec["month_tokens"], 250)
        self.assertEqual(merged_dec["all_tokens"], 50_250)

        # Late/stale November report does NOT roll month_key back from 2026-12 to 2026-11
        dev_dec = TokenSigDevice.objects.create(profile=self.profile, **merged_dec)
        stale_nov_incoming = {
            "device_id": "dev-cal",
            "device_name": "Cal",
            "today_date": "2026-11-30",
            "recent_days_json": json.dumps({"2026-11-30": 600}),
            "month_key": "2026-11",
            "month_tokens": 9_999,
            "all_tokens": 49_000,
            "by_tool_json": json.dumps({"Claude Code": 49_000}),
            "collected_at_ms": 3_000,
        }
        after_stale = merge_device_fields_monotonic(
            {
                "today_date": dev_dec.today_date,
                "recent_days": json.loads(dev_dec.recent_days_json),
                "month_key": dev_dec.month_key,
                "month_tokens": dev_dec.month_tokens,
                "all_tokens": dev_dec.all_tokens,
                "by_tool": json.loads(dev_dec.by_tool_json),
                "collected_at_ms": dev_dec.collected_at_ms,
            },
            stale_nov_incoming,
            today=date(2026, 12, 2),
        )
        self.assertEqual(after_stale["month_key"], "2026-12")
        self.assertEqual(after_stale["month_tokens"], 250)
        self.assertEqual(after_stale["all_tokens"], 50_250)

        # Cross-month +1d fast-clock protection: on 2026-12-31, a client reporting 2027-01-01 / 2027-01
        # must NOT advance month_key and drop December totals, and subsequent 2026-12 reports still merge.
        cache.clear()
        dec_ts = int(time.time() * 1000) - 20_000
        with mock.patch("django.utils.timezone.localdate", return_value=date(2026, 12, 31)):
            r_dec_1 = self._post_report(
                _sample_report_payload(
                    device_id="dev-nye",
                    today_date="2026-12-31",
                    month_key="2026-12",
                    recent_days={"2026-12-31": 100_000},
                    month_tokens=2_000_000,
                    all_tokens=10_000_000,
                    collected_at_ms=dec_ts,
                )
            )
            self.assertEqual(r_dec_1.status_code, 200)

            cache.clear()
            r_fast_jan = self._post_report(
                _sample_report_payload(
                    device_id="dev-nye",
                    today_date="2027-01-01",
                    month_key="2027-01",
                    recent_days={"2027-01-01": 5_000},
                    month_tokens=5_000,
                    all_tokens=10_005_000,
                    collected_at_ms=dec_ts + 1_000,
                )
            )
            self.assertEqual(r_fast_jan.status_code, 400)
            self.assertEqual(r_fast_jan.json()["error"], "invalid_payload")

            # Subsequent valid 2026-12-31 report still merges cleanly into 2026-12 without loss
            cache.clear()
            r_dec_2 = self._post_report(
                _sample_report_payload(
                    device_id="dev-nye",
                    today_date="2026-12-31",
                    month_key="2026-12",
                    recent_days={"2026-12-31": 150_000},
                    month_tokens=2_050_000,
                    all_tokens=10_050_000,
                    collected_at_ms=dec_ts + 2_000,
                )
            )
            self.assertEqual(r_dec_2.status_code, 200)
            nye_dev = TokenSigDevice.objects.get(profile=self.profile, device_id="dev-nye")
            self.assertEqual(nye_dev.month_key, "2026-12")
            self.assertEqual(nye_dev.month_tokens, 2_050_000)

        # Offline device weeks later: all & byTool remain intact while today/week/month roll naturally
        later_totals = aggregate_profile_devices(
            [dev_dec], profile=self.profile, today=date(2027, 1, 15)
        )
        self.assertEqual(later_totals["all"], 50_250)
        self.assertEqual(later_totals["byTool"], {"Claude Code": 50_250})
        self.assertEqual(later_totals["today"], 0)
        self.assertEqual(later_totals["week"], 0)
        self.assertEqual(later_totals["month"], 0)

    def test_delete_device_archives_totals_across_me_callback_and_lark_crawler(self) -> None:
        today = timezone.localdate()
        today_iso = today.isoformat()
        month_key = today.strftime("%Y-%m")
        base_ts = int(time.time() * 1000) - 30_000

        r1 = self._post_report(
            _sample_report_payload(
                device_id="retired-mac",
                device_name="Retired Mac",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 300_000},
                month_tokens=1_200_000,
                all_tokens=5_000_000,
                by_tool={"Claude Code": 3_500_000, "Codex CLI": 1_500_000},
                collected_at_ms=base_ts,
            )
        )
        self.assertEqual(r1.status_code, 200)

        me_before = self.client.get("/api/tokensig/me/").json()
        totals_before = me_before["profile"]["totals"]
        self.assertEqual(totals_before["all"], 5_000_000)
        self.assertEqual(totals_before["deviceCount"], 1)

        del_res = self._delete_device("retired-mac")
        self.assertEqual(del_res.status_code, 200)
        del_body = del_res.json()
        self.assertTrue(del_body["ok"])
        self.assertEqual(del_body["deletedDeviceId"], "retired-mac")
        self.assertEqual(del_body["devices"], [])
        self.assertEqual(del_body["profile"]["deviceCount"], 0)
        self.assertEqual(del_body["profile"]["totals"]["deviceCount"], 0)
        for key in ("all", "month", "week", "today", "byTool"):
            self.assertEqual(del_body["profile"]["totals"][key], totals_before[key])

        # Feishu callback (im_message & signature) still sees archived totals
        cb_res = self.client.post(
            "/api/tokensig/feishu/callback/",
            data=json.dumps(
                {
                    "schema": "2.0",
                    "header": {"event_type": "url.preview.get"},
                    "event": {
                        "host": "im_message",
                        "context": {
                            "url": f"https://www.wangjinghong.com/api/tokensig/u/{self.public_id}"
                        },
                    },
                }
            ),
            content_type="application/json",
        )
        self.assertEqual(cb_res.status_code, 200)
        cb_body = cb_res.json()
        self.assertIn("5M", cb_body["inline"]["title"])
        self.assertIn("300K", cb_body["inline"]["title"])
        self.assertIn("5M", json.dumps(cb_body["card"], ensure_ascii=False))

        # LarkUrl crawler OG HTML still sees archived totals
        og_res = self.client.get(
            f"/api/tokensig/u/{self.public_id}",
            HTTP_USER_AGENT=self.REAL_LARK_CRAWLER_UA,
        )
        self.assertEqual(og_res.status_code, 200)
        og_html = og_res.content.decode("utf-8")
        self.assertIn("5M", og_html)
        self.assertIn("累计 5M", og_html)
        self.assertIn("今日 300K", og_html)

        # Adding a brand-new device accumulates on top of archived history
        cache.clear()
        r2 = self._post_report(
            _sample_report_payload(
                device_id="new-linux",
                device_name="New Linux",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 100_000},
                month_tokens=400_000,
                all_tokens=1_000_000,
                by_tool={"Claude Code": 1_000_000},
                collected_at_ms=base_ts + 5_000,
            )
        )
        self.assertEqual(r2.status_code, 200)
        self.assertIn("6M", r2.json()["previewText"])
        me_after = self.client.get("/api/tokensig/me/").json()
        self.assertEqual(me_after["profile"]["deviceCount"], 1)
        self.assertEqual(me_after["profile"]["totals"]["all"], 6_000_000)
        self.assertEqual(me_after["profile"]["totals"]["month"], 1_600_000)
        self.assertEqual(me_after["profile"]["totals"]["today"], 400_000)
        self.assertEqual(
            me_after["profile"]["totals"]["byTool"],
            {"Claude Code": 4_500_000, "Codex CLI": 1_500_000},
        )

    def test_delete_and_same_device_resync_prevents_double_counting_and_preserves_stale_guard(
        self,
    ) -> None:
        today = timezone.localdate()
        today_iso = today.isoformat()
        month_key = today.strftime("%Y-%m")
        t1 = int(time.time() * 1000) - 50_000
        t2 = t1 + 10_000
        t3 = t2 + 10_000

        # 1) Initial report for laptop-01: 1M at T2
        r_init = self._post_report(
            _sample_report_payload(
                device_id="laptop-01",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 200_000},
                month_tokens=500_000,
                all_tokens=1_000_000,
                by_tool={"Claude Code": 1_000_000},
                collected_at_ms=t2,
            )
        )
        self.assertEqual(r_init.status_code, 200)

        # 2) Delete laptop-01 -> archived under "laptop-01", total stays 1M
        self.assertEqual(self._delete_device("laptop-01").status_code, 200)
        self.profile.refresh_from_db()
        self.assertIn("laptop-01", parse_archived_devices(self.profile.archived_devices_json))

        # 3) Case A: laptop-01 re-reports smaller 800k (cleared local logs) with T3 -> popped & merged -> stays 1M (NO 1.8M double count!)
        cache.clear()
        r_smaller = self._post_report(
            _sample_report_payload(
                device_id="laptop-01",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 100_000},
                month_tokens=300_000,
                all_tokens=800_000,
                by_tool={"Claude Code": 800_000},
                collected_at_ms=t3,
            )
        )
        self.assertEqual(r_smaller.status_code, 200)
        self.profile.refresh_from_db()
        self.assertNotIn("laptop-01", parse_archived_devices(self.profile.archived_devices_json))
        me_a = self.client.get("/api/tokensig/me/").json()
        self.assertEqual(me_a["profile"]["deviceCount"], 1)
        self.assertEqual(me_a["profile"]["totals"]["all"], 1_000_000)

        # 4) Delete again, then Case B: laptop-01 re-reports larger 1.2M -> popped & merged -> 1.2M (NO 2.2M!)
        self.assertEqual(self._delete_device("laptop-01").status_code, 200)
        cache.clear()
        r_larger = self._post_report(
            _sample_report_payload(
                device_id="laptop-01",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 250_000},
                month_tokens=600_000,
                all_tokens=1_200_000,
                by_tool={"Claude Code": 1_200_000},
                collected_at_ms=t3 + 5_000,
            )
        )
        self.assertEqual(r_larger.status_code, 200)
        me_b = self.client.get("/api/tokensig/me/").json()
        self.assertEqual(me_b["profile"]["totals"]["all"], 1_200_000)

        # 5) Delete again, then Case C: stale replay with T1 < T3+5000 -> restores row preserving collected_at_ms >= T3+5000
        self.assertEqual(self._delete_device("laptop-01").status_code, 200)
        cache.clear()
        r_stale_after_del = self._post_report(
            _sample_report_payload(
                device_id="laptop-01",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 50_000},
                month_tokens=100_000,
                all_tokens=600_000,
                by_tool={"Claude Code": 600_000},
                collected_at_ms=t1,
            )
        )
        self.assertEqual(r_stale_after_del.status_code, 200)
        restored = TokenSigDevice.objects.get(profile=self.profile, device_id="laptop-01")
        self.assertEqual(restored.all_tokens, 1_200_000)
        self.assertEqual(restored.collected_at_ms, t3 + 5_000)

        # Follow-up stale replay at T2 (< T3+5000) is ignored!
        cache.clear()
        r_ignored = self._post_report(
            _sample_report_payload(
                device_id="laptop-01",
                today_date=today_iso,
                month_key=month_key,
                recent_days={today_iso: 50_000},
                month_tokens=100_000,
                all_tokens=700_000,
                by_tool={"Claude Code": 700_000},
                collected_at_ms=t2,
            )
        )
        self.assertEqual(r_ignored.status_code, 200)
        self.assertTrue(r_ignored.json()["ignored"])

    def test_archived_devices_cap_rejects_excess_without_eviction_or_double_counting(
        self,
    ) -> None:
        today = date(2026, 12, 9)
        today_iso = today.isoformat()
        yesterday_iso = (today - timedelta(days=1)).isoformat()
        for i in range(MAX_ARCHIVED_DEVICES):
            dev = TokenSigDevice.objects.create(
                profile=self.profile,
                device_id=f"old-dev-{i:03d}",
                today_date=today_iso,
                recent_days_json=json.dumps({today_iso: 100, yesterday_iso: 50}),
                month_key="2026-12",
                month_tokens=1_000,
                all_tokens=10_000,
                by_tool_json=json.dumps({"Claude Code": 10_000}),
                collected_at_ms=10_000 + i,
            )
            archive_device_into_profile(
                self.profile, dev, today=today, now_ms=1_000_000 + i
            )
            dev.delete()

        self.profile.refresh_from_db()
        archived = parse_archived_devices(self.profile.archived_devices_json)
        self.assertEqual(len(archived), MAX_ARCHIVED_DEVICES)

        # ALL totals (including today & week) remain 100% strictly monotonic across all 200 archived devices
        totals = aggregate_profile_devices([], profile=self.profile, today=today)
        self.assertEqual(totals["all"], MAX_ARCHIVED_DEVICES * 10_000)
        self.assertEqual(totals["month"], MAX_ARCHIVED_DEVICES * 1_000)
        self.assertEqual(totals["today"], MAX_ARCHIVED_DEVICES * 100)
        self.assertEqual(totals["week"], MAX_ARCHIVED_DEVICES * 150)
        self.assertEqual(totals["byTool"]["Claude Code"], MAX_ARCHIVED_DEVICES * 10_000)

        # Attempting to delete a 201st distinct device returns 409 archive_limit_reached & preserves active row
        extra_dev = TokenSigDevice.objects.create(
            profile=self.profile,
            device_id="extra-dev-201",
            today_date=today_iso,
            recent_days_json=json.dumps({today_iso: 100}),
            month_key="2026-12",
            month_tokens=1_000,
            all_tokens=10_000,
            by_tool_json=json.dumps({"Claude Code": 10_000}),
            collected_at_ms=50_000,
        )
        res_409 = self._delete_device("extra-dev-201")
        self.assertEqual(res_409.status_code, 409)
        self.assertEqual(res_409.json()["error"], "archive_limit_reached")
        self.assertTrue(TokenSigDevice.objects.filter(pk=extra_dev.pk).exists())
        extra_dev.delete()

        # Re-reporting the oldest archived device (old-dev-000) pops its named archive -> zero double-counting
        cache.clear()
        with mock.patch("django.utils.timezone.localdate", return_value=today):
            res_resync = self._post_report(
                _sample_report_payload(
                    device_id="old-dev-000",
                    today_date=today_iso,
                    month_key="2026-12",
                    recent_days={today_iso: 100, yesterday_iso: 50},
                    month_tokens=1_000,
                    all_tokens=10_000,
                    by_tool={"Claude Code": 10_000},
                    collected_at_ms=int(time.time() * 1000) - 5_000,
                )
            )
            self.assertEqual(res_resync.status_code, 200)
            self.profile.refresh_from_db()
            totals_after = aggregate_profile_devices(
                list(self.profile.devices.all()), profile=self.profile, today=today
            )
            self.assertEqual(totals_after["all"], MAX_ARCHIVED_DEVICES * 10_000)
            self.assertEqual(totals_after["month"], MAX_ARCHIVED_DEVICES * 1_000)
            self.assertEqual(totals_after["today"], MAX_ARCHIVED_DEVICES * 100)
            self.assertEqual(totals_after["week"], MAX_ARCHIVED_DEVICES * 150)
            self.assertEqual(
                totals_after["byTool"]["Claude Code"], MAX_ARCHIVED_DEVICES * 10_000
            )

        # Delete endpoint rate limiting enforces 429 + Retry-After
        cache.clear()
        with override_settings(TOKENSIG_DELETE_DEVICE_RATE_LIMITS=((2, 60),)):
            self.assertEqual(self._delete_device("missing-1").status_code, 404)
            self.assertEqual(self._delete_device("missing-2").status_code, 404)
            limited = self._delete_device("missing-3")
            self.assertEqual(limited.status_code, 429)
            self.assertEqual(limited.json()["error"], "rate_limited")
            self.assertTrue(limited.get("Retry-After"))

    def test_delete_device_transaction_rollback_on_delete_failure_and_int64_clamp(self) -> None:
        today = timezone.localdate()
        today_iso = today.isoformat()
        TokenSigDevice.objects.create(
            profile=self.profile,
            device_id="atomic-dev",
            today_date=today_iso,
            recent_days_json=json.dumps({today_iso: 123}),
            month_key=today.strftime("%Y-%m"),
            month_tokens=456,
            all_tokens=789,
            by_tool_json=json.dumps({"Claude Code": 789}),
            collected_at_ms=1_000,
        )
        with mock.patch.object(TokenSigDevice, "delete", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                self._delete_device("atomic-dev")

        self.profile.refresh_from_db()
        self.assertEqual(parse_archived_devices(self.profile.archived_devices_json), {})
        self.assertTrue(
            TokenSigDevice.objects.filter(profile=self.profile, device_id="atomic-dev").exists()
        )

        # int64 clamp when active + archived exceed MAX_SQLITE_INT64
        self.profile.archived_devices_json = json.dumps(
            {
                "huge-archived": {
                    "todayDate": today_iso,
                    "allTokens": MAX_SQLITE_INT64 - 10,
                    "monthKey": today.strftime("%Y-%m"),
                    "monthTokens": MAX_SQLITE_INT64 - 10,
                    "recentDays": {today_iso: MAX_SQLITE_INT64 - 10},
                    "byTool": {"Claude Code": MAX_SQLITE_INT64 - 10},
                    "collectedAtMs": 1_000,
                    "archivedAtMs": 1_000,
                }
            }
        )
        self.profile.save(update_fields=["archived_devices_json"])
        huge_active = TokenSigDevice.objects.create(
            profile=self.profile,
            device_id="huge-active",
            today_date=today_iso,
            recent_days_json=json.dumps({today_iso: 500}),
            month_key=today.strftime("%Y-%m"),
            month_tokens=500,
            all_tokens=500,
            by_tool_json=json.dumps({"Claude Code": 500}),
            collected_at_ms=2_000,
        )
        totals = aggregate_profile_devices([huge_active], profile=self.profile, today=today)
        self.assertEqual(totals["all"], MAX_SQLITE_INT64)
        self.assertEqual(totals["month"], MAX_SQLITE_INT64)
        self.assertEqual(totals["today"], MAX_SQLITE_INT64)
        self.assertEqual(totals["week"], MAX_SQLITE_INT64)
        self.assertEqual(totals["byTool"]["Claude Code"], MAX_SQLITE_INT64)

    def test_admin_permissions_and_0002_migration_schema_default_and_constraints(self) -> None:
        from tokensig.admin import TokenSigDeviceAdmin, TokenSigDeviceInline, TokenSigProfileAdmin

        profile_admin = admin.site._registry[TokenSigProfile]
        device_admin = admin.site._registry[TokenSigDevice]
        self.assertIsInstance(profile_admin, TokenSigProfileAdmin)
        self.assertIsInstance(device_admin, TokenSigDeviceAdmin)
        self.assertIn("archived_devices_json", profile_admin.readonly_fields)
        self.assertFalse(TokenSigDeviceInline.can_delete)

        req = RequestFactory().get("/admin/")
        req.user = self.user
        self.assertFalse(device_admin.has_delete_permission(req))

        # Verify PRAGMA table_info has exact dflt_value "'{}'" and zero extra CHECK/FK constraints
        with connection.cursor() as cursor:
            cursor.execute("PRAGMA table_info(tokensig_tokensigprofile)")
            cols = {row[1]: row for row in cursor.fetchall()}
            self.assertIn("archived_devices_json", cols)
            self.assertEqual(cols["archived_devices_json"][4], "'{}'")

            cursor.execute("PRAGMA foreign_key_list(tokensig_tokensigprofile)")
            self.assertEqual(cursor.fetchall(), [])

            cursor.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='tokensig_tokensigprofile'"
            )
            table_sql = cursor.fetchone()[0]
            self.assertNotIn("CHECK", table_sql.upper())

    def test_exact_preset_set_cross_app_target_isolation_fail_closed_and_chat_card_icon(self) -> None:
        from unittest import mock
        import tokensig.services as ts_services
        from tokensig.services import build_feishu_inline_payload, resolve_feishu_image_key

        old_preset_cache = getattr(ts_services, "_BUNDLED_PRESET_CACHE", None)
        old_map_cache = getattr(ts_services, "_ICON_MAP_CACHE", None)
        try:
            with tempfile.TemporaryDirectory() as td:
                root = Path(td)
                preset_file = root / "preset_keys.json"
                preset_file.write_text(
                    json.dumps(["img_v3_02e1_preset_a", "img_v3_02h9_preset_b"]),
                    encoding="utf-8",
                )
                map_file = root / "icon_map.json"
                map_file.write_text(
                    json.dumps(
                        {
                            "_preset_keys": ["img_v3_02zz_dynamic_extra"],
                            "cli_app_a": {
                                "img_v3_02e1_preset_a": "img_v3_02187_app_a_owned",
                            },
                            "cli_app_b": {},
                        }
                    ),
                    encoding="utf-8",
                )
                ts_services._BUNDLED_PRESET_CACHE = None
                ts_services._ICON_MAP_CACHE = None

                with (
                    override_settings(TOKENSIG_ICON_MAP_FILE=map_file),
                    mock.patch.object(ts_services, "_get_preset_icon_keys_path", return_value=preset_file),
                ):
                    # 1) Mapped preset key & own mapped target value work for cli_app_a
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                        "img_v3_02187_app_a_owned",
                    )
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_a"),
                        "img_v3_02187_app_a_owned",
                    )
                    # 2) Unmapped preset keys (bundled or _preset_keys) blocked across apps
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02h9_preset_b", app_id="cli_app_a"),
                        "",
                    )
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02zz_dynamic_extra", app_id="cli_app_a"),
                        "",
                    )
                    # 3) Other app's exclusive target value pasted as iconKey MUST NOT leak to cli_app_b
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                        "",
                    )
                    # 4) Non-preset tenant-owned key sharing 02h9 prefix passes through unharmed
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02h9_tenant_own_custom_01", app_id="cli_app_b"),
                        "img_v3_02h9_tenant_own_custom_01",
                    )

                    # 5) Chat card (im_message) includes header.icon when resolved, omits when unmapped
                    self.profile.icon_key = "img_v3_02e1_preset_a"
                    self.profile.save(update_fields=["icon_key"])
                    mapped_chat = build_feishu_inline_payload(
                        self.profile, [], app_id="cli_app_a", host="im_message"
                    )
                    self.assertEqual(mapped_chat["inline"]["image_key"], "img_v3_02187_app_a_owned")
                    self.assertEqual(
                        mapped_chat["card"]["data"]["header"]["icon"],
                        {"tag": "custom_icon", "img_key": "img_v3_02187_app_a_owned"},
                    )
                    self.assertEqual(len(mapped_chat["card"]["data"]["body"]["elements"]), 4)

                    unmapped_chat = build_feishu_inline_payload(
                        self.profile, [], app_id="cli_app_b", host="im_message"
                    )
                    self.assertNotIn("image_key", unmapped_chat["inline"])
                    self.assertNotIn("icon", unmapped_chat["card"]["data"]["header"])

                    # 6) Transient corruption after valid load retains last-known-good set
                    preset_file.write_text("{corrupt-json", encoding="utf-8")
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02h9_preset_b", app_id="cli_app_b"),
                        "",
                    )
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02h9_tenant_own_custom_01", app_id="cli_app_b"),
                        "img_v3_02h9_tenant_own_custom_01",
                    )

                    # 7) Cold start with missing/corrupt preset_keys.json fails closed (never caches empty set)
                    ts_services._BUNDLED_PRESET_CACHE = None
                    missing_file = root / "missing_presets.json"
                    with mock.patch.object(ts_services, "_get_preset_icon_keys_path", return_value=missing_file):
                        # Explicit mapping for cli_app_a still works
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                            "img_v3_02187_app_a_owned",
                        )
                        # Unverified keys fail closed during cold-start outage
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02e1_unmapped_legacy", app_id="cli_app_b"),
                            "",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02h9_unverified_key", app_id="cli_app_b"),
                            "",
                        )
                        # Once file appears, auto-recovers without process restart!
                        missing_file.write_text(json.dumps(["img_v3_02h9_preset_b"]), encoding="utf-8")
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02h9_preset_b", app_id="cli_app_b"),
                            "",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02h9_tenant_own_custom_01", app_id="cli_app_b"),
                            "img_v3_02h9_tenant_own_custom_01",
                        )

                    # 8) TOKENSIG_ICON_MAP_FILE transient corruption/deletion retains last-known-good
                    #    isolation (cli_app_a target key & _preset_keys stay blocked for cli_app_b!)
                    preset_file.write_text(
                        json.dumps(["img_v3_02e1_preset_a", "img_v3_02h9_preset_b"]),
                        encoding="utf-8",
                    )
                    map_file.write_text("{corrupt-map-json", encoding="utf-8")
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                        "",
                    )
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02zz_dynamic_extra", app_id="cli_app_b"),
                        "",
                    )
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                        "img_v3_02187_app_a_owned",
                    )

                    # 9) Cold-start corrupt or missing configured TOKENSIG_ICON_MAP_FILE fails closed,
                    #    never leaking other apps' target keys, and auto-recovers once repaired!
                    ts_services._ICON_MAP_CACHE = None
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                        "",
                    )
                    self.assertEqual(
                        resolve_feishu_image_key("img_v3_02h9_tenant_own_custom_01", app_id="cli_app_b"),
                        "",
                    )
                    missing_map = root / "missing_icon_map.json"
                    with override_settings(TOKENSIG_ICON_MAP_FILE=missing_map):
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                            "",
                        )
                        missing_map.write_text(
                            json.dumps(
                                {
                                    "cli_app_a": {
                                        "img_v3_02e1_preset_a": "img_v3_02187_app_a_owned",
                                    }
                                }
                            ),
                            encoding="utf-8",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                            "",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                            "img_v3_02187_app_a_owned",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02h9_tenant_own_custom_01", app_id="cli_app_b"),
                            "img_v3_02h9_tenant_own_custom_01",
                        )

                    # 10) Production release-layout default path (`<app>/releases/<id>/server` -> `<app>/shared/tokensig-icon-map.json`)
                    #     without explicit env var MUST ALSO fail closed when missing on cold start!
                    from config.env import resolve_runtime_settings

                    fake_app_root = root / "prod_app"
                    fake_base_dir = fake_app_root / "releases" / "20261219T000000Z" / "server"
                    fake_base_dir.mkdir(parents=True)
                    rt = resolve_runtime_settings({"DJANGO_DEBUG": "true"}, base_dir=fake_base_dir)
                    self.assertEqual(
                        rt.tokensig_icon_map_file,
                        fake_app_root / "shared" / "tokensig-icon-map.json",
                    )
                    ts_services._ICON_MAP_CACHE = None
                    with override_settings(
                        BASE_DIR=fake_base_dir,
                        TOKENSIG_ICON_MAP_FILE=rt.tokensig_icon_map_file,
                    ):
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                            "",
                        )

                    # 11) Single malformed value in one entry logs error and skips that entry
                    #     without taking down valid sibling entries or leaking valid keys across apps
                    partial_bad_map = root / "partial_bad_map.json"
                    partial_bad_map.write_text(
                        json.dumps(
                            {
                                "cli_app_a": {
                                    "img_v3_02e1_preset_a": "img_v3_02187_app_a_owned",
                                    "img_v3_0299_orphan_src": "not_a_valid_key",
                                }
                            }
                        ),
                        encoding="utf-8",
                    )
                    ts_services._ICON_MAP_CACHE = None
                    with override_settings(TOKENSIG_ICON_MAP_FILE=partial_bad_map):
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                            "img_v3_02187_app_a_owned",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_0299_orphan_src", app_id="cli_app_b"),
                            "",
                        )

                    # 12) Joint regression with sync_tokensig_icons._build_authoritative_icon_map:
                    #     syncing another app preserves partial_bad_map entries verbatim so cross-app isolation never weakens!
                    import sys

                    scripts_dir = str(Path(__file__).resolve().parents[3] / "scripts")
                    if scripts_dir not in sys.path:
                        sys.path.insert(0, scripts_dir)
                    import sync_tokensig_icons as sti

                    synced_map = sti._build_authoritative_icon_map(
                        json.loads(partial_bad_map.read_text(encoding="utf-8")),
                        target_app_id="cli_app_b",
                        pending_uploaded={"img_v3_02h9_preset_b": "img_v3_02187_app_b_owned"},
                    )
                    partial_bad_map.write_text(json.dumps(synced_map), encoding="utf-8")
                    ts_services._ICON_MAP_CACHE = None
                    with override_settings(TOKENSIG_ICON_MAP_FILE=partial_bad_map):
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_0299_orphan_src", app_id="cli_app_b"),
                            "",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02h9_preset_b", app_id="cli_app_b"),
                            "img_v3_02187_app_b_owned",
                        )

                    # 13) Interleaved stat() -> atomic candidate replace -> read -> cp -p rollback (preserving mtime_ns & size):
                    #     fd-bound os.fstat + st_ino cache key MUST invalidate withdrawn candidate after rollback!
                    import os
                    import shutil
                    from unittest import mock

                    race_map = root / "race_icon_map.json"
                    old_bytes = (
                        json.dumps({"cli_app_a": {"img_v3_02e1_preset_a": "img_v3_02187_old_target_01"}}) + "\n"
                    ).encode("utf-8")
                    cand_bytes = (
                        json.dumps({"cli_app_a": {"img_v3_02e1_preset_a": "img_v3_02187_cnd_target_02"}}) + "\n"
                    ).encode("utf-8")
                    self.assertEqual(len(old_bytes), len(cand_bytes))
                    race_map.write_bytes(old_bytes)
                    fixed_ns = 1_766_000_000_123_456_789
                    os.utime(race_map, ns=(fixed_ns, fixed_ns))

                    # Create cp -p style backup preserving exact mtime_ns & byte size on a distinct inode
                    race_bak = root / "race_icon_map.json.bak"
                    shutil.copy2(race_map, race_bak)
                    os.utime(race_bak, ns=(fixed_ns, fixed_ns))

                    race_cand = root / "race_icon_map.json.tmp"
                    race_cand.write_bytes(cand_bytes)
                    os.utime(race_cand, ns=(fixed_ns, fixed_ns))

                    orig_path_open = Path.open
                    swapped_once = {"done": False}

                    def interleaved_open(self_path: Path, *args, **kwargs):
                        if self_path == race_map and not swapped_once["done"]:
                            swapped_once["done"] = True
                            # Atomic swap happens AFTER path.stat() saw old inode, right before open()!
                            os.replace(race_cand, race_map)
                        return orig_path_open(self_path, *args, **kwargs)

                    ts_services._ICON_MAP_CACHE = None
                    with override_settings(TOKENSIG_ICON_MAP_FILE=race_map):
                        with mock.patch.object(Path, "open", autospec=True, side_effect=interleaved_open):
                            first_val = resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a")
                        self.assertTrue(swapped_once["done"])
                        self.assertEqual(first_val, "img_v3_02187_cnd_target_02")

                        # Roll back to cp -p backup (identical mtime_ns & size as both old and candidate, distinct inode!)
                        os.replace(race_bak, race_map)
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                            "img_v3_02187_old_target_01",
                        )

                    # 14) Unexpectedly cleared `{}` map after populated history MUST NOT discard valid cache on hot reload
                    #     AND MUST fail closed (`""`) on cold start when `.tokensig-icon-map.populated` marker exists!
                    clear_dir = root / "unexpected_clear"
                    clear_dir.mkdir()
                    clear_map = clear_dir / "tokensig-icon-map.json"
                    clear_marker = clear_dir / ".tokensig-icon-map.populated"
                    populated_text = json.dumps(
                        {
                            "_preset_keys": ["img_v3_02zz_dynamic_extra"],
                            "cli_app_a": {"img_v3_02e1_preset_a": "img_v3_02187_app_a_owned"},
                        }
                    )
                    clear_map.write_text(populated_text, encoding="utf-8")
                    clear_marker.write_text("1\n", encoding="utf-8")

                    ts_services._ICON_MAP_CACHE = None
                    with override_settings(TOKENSIG_ICON_MAP_FILE=clear_map):
                        # Initial load isolates cli_app_a's target key from cli_app_b
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                            "",
                        )
                        # Hot reload after accidental overwrite with `{}` OR truncated `_preset_keys`-only map (`r10-seat03-R1`):
                        # retains last-known-good isolation & mapping!
                        for truncated_body in ("{}\n", '{"_preset_keys":["img_v3_02zz_dynamic_extra"]}\n'):
                            clear_map.write_text(truncated_body, encoding="utf-8")
                            self.assertEqual(
                                resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                                "",
                            )
                            self.assertEqual(
                                resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                                "img_v3_02187_app_a_owned",
                            )
                        # Cold start with `{}` OR truncated `_preset_keys`-only map + `.populated` marker:
                        # fails closed (blocks pass-through of foreign target key!)
                        for truncated_body in ("{}\n", '{"_preset_keys":["img_v3_02zz_dynamic_extra"]}\n'):
                            clear_map.write_text(truncated_body, encoding="utf-8")
                            ts_services._ICON_MAP_CACHE = None
                            self.assertEqual(
                                resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                                "",
                            )
                        # Restoring original map recovers immediately
                        clear_map.write_text(populated_text, encoding="utf-8")
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02187_app_a_owned", app_id="cli_app_b"),
                            "",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                            "img_v3_02187_app_a_owned",
                        )
                        # Explicit operator reset per README (remove `.populated` + `.bak-*` and atomically write `{}`)
                        # MUST take effect immediately in running workers without requiring process restart (`r09-seat03-R3`)!
                        clear_marker.unlink()
                        reset_tmp = clear_dir / "tokensig-icon-map.json.reset"
                        reset_tmp.write_text("{}\n", encoding="utf-8")
                        os.replace(reset_tmp, clear_map)
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02e1_preset_a", app_id="cli_app_a"),
                            "",
                        )
                        self.assertEqual(
                            resolve_feishu_image_key("img_v3_02h9_tenant_own_custom_01", app_id="cli_app_b"),
                            "img_v3_02h9_tenant_own_custom_01",
                        )
        finally:
            ts_services._BUNDLED_PRESET_CACHE = old_preset_cache
            ts_services._ICON_MAP_CACHE = old_map_cache
