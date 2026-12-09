"""Comprehensive tests for tokenSig API endpoints, security, aggregation, and kill-switch."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import date, datetime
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
from tokensig.models import TokenSigDevice, TokenSigProfile
from tokensig.services import (
    aggregate_profile_devices,
    build_signature_url,
    format_tokens,
    hash_write_token,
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
            self.assertEqual(redir_susp["Location"], "/tokensig")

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
            self.assertEqual(redir_orphan["Location"], "/tokensig")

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
                    self.assertEqual(redir["Location"], "/tokensig")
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
from tokensig.models import TokenSigDevice, TokenSigProfile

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
