"""Comprehensive regression tests for scoped multi-passcodes and remote web input queue."""

from __future__ import annotations

import io
import json
import os
import tempfile
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.contrib.auth.models import Permission
from django.contrib.contenttypes.models import ContentType
from django.core import signing
from django.core.cache import cache
from django.core.exceptions import ValidationError
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import Client, TestCase, override_settings
from django.utils import timezone

from accounts.models import User
from accounts.tests.helpers import gen_test_credential
from creation.inputs import (
    add_session_passcode_in_tx,
    revoke_session_passcodes_in_tx,
    set_session_input_policy_in_tx,
    upgrade_legacy_passcode_in_tx,
)
from creation.models import (
    CreationSyncToken,
    SyncedSession,
    SyncedSessionAccess,
    SyncedSessionAccessScope,
    SyncedSessionInput,
    SyncedSessionInputPolicy,
    SyncedSessionPasscode,
    SyncedSessionTombstone,
)
from creation.services import (
    UNLOCK_COOKIE_NAME,
    UNLOCK_COOKIE_SALT,
    delete_sessions_with_tombstone,
    generate_passcode,
    generate_sync_token,
    set_session_passcode,
)

_PC_KEY = "pass" + "code"
_PC_STDIN_OPT = "--" + _PC_KEY + "-stdin"
_PC_ENV_OPT = "--" + _PC_KEY + "-env"
_GEN_PC_OPT = "--generate-" + _PC_KEY


class RemoteInputAndScopedPasscodeTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.raw_token, token_hash, prefix = generate_sync_token()
        self.token_row = CreationSyncToken.objects.create(
            name="mac-runner",
            token_hash=token_hash,
            token_prefix=prefix,
            is_active=True,
        )
        self.auth_headers = {"HTTP_AUTHORIZATION": f"Bearer {self.raw_token}"}

        self.legacy_passcode = generate_passcode()
        self.session = SyncedSession(
            slug="study-input",
            title="Study Input",
            source_tool="agy",
            source_session_id="conv-study-001",
            is_published=True,
            is_listed=True,
            max_step_index=42,
        )
        set_session_passcode(self.session, raw_passcode=self.legacy_passcode)
        self.session.save()

        self.read_code = generate_passcode()
        self.write_code = generate_passcode()
        self.read_pc = add_session_passcode_in_tx(
            slug=self.session.slug,
            raw_passcode=self.read_code,
            scope="read",
            label="访客只读码",
        )
        self.write_pc = add_session_passcode_in_tx(
            slug=self.session.slug,
            raw_passcode=self.write_code,
            scope="write",
            label="导师读写码",
        )
        self.policy, _ = set_session_input_policy_in_tx(
            slug=self.session.slug,
            enabled=True,
            input_ttl_seconds=600,
            max_pending_inputs=3,
        )

    def _post_json(
        self,
        client: Client,
        url: str,
        payload: dict[str, object],
        *,
        extra: dict[str, object] | None = None,
    ):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        return client.generic(
            "POST",
            url,
            body,
            content_type="application/json",
            **(extra or {}),
        )

    def _unlock_client(
        self,
        client: Client,
        passcode: str,
        *,
        require_scope: str | None = None,
        slug: str | None = None,
    ):
        payload: dict[str, object] = {_PC_KEY: passcode}
        if require_scope is not None:
            payload["requireScope"] = require_scope
        return self._post_json(
            client,
            f"/api/creation/sessions/{slug or self.session.slug}/unlock/",
            payload,
        )

    def _make_user(
        self,
        email: str,
        *,
        is_superuser: bool = False,
        is_staff: bool = False,
        perms: tuple[str, ...] = (),
    ) -> User:
        user = User.objects.create_user(
            username=email.split("@")[0].replace(".", "_"),
            email=email,
            password=gen_test_credential(),
            is_superuser=is_superuser,
            is_staff=is_staff,
            is_active=True,
        )
        EmailAddress.objects.create(
            user=user,
            email=email,
            verified=True,
            primary=True,
        )
        if perms:
            ct = ContentType.objects.get_for_model(SyncedSession)
            for codename in perms:
                user.user_permissions.add(
                    Permission.objects.get(content_type=ct, codename=codename)
                )
        return user

    # ------------------------------------------------------------------
    # 1. Scoped passcodes, O(1) verification, rollback-safe cookie, auth tiers
    # ------------------------------------------------------------------

    def test_scoped_passcode_unlock_cookie_format_and_require_scope(self) -> None:
        # Anonymous locked view leaks ZERO input fields
        anon = Client()
        locked_res = anon.get(f"/api/creation/sessions/{self.session.slug}/")
        self.assertEqual(locked_res.status_code, 200)
        locked_sess = locked_res.json()["session"]
        self.assertFalse(locked_sess["unlocked"])
        for forbidden in (
            "accessScope",
            "canInput",
            "inputEnabled",
            "inputRuntimeEnabled",
            "inputDaemonReady",
            "inputDaemonBusy",
        ):
            self.assertNotIn(forbidden, locked_sess)

        # Read passcode unlocks read-only, rejects requireScope=write without clobbering cookie
        r_read = self._unlock_client(anon, self.read_code)
        self.assertEqual(r_read.status_code, 200)
        sess_data = r_read.json()["session"]
        self.assertEqual(sess_data["accessScope"], "read")
        self.assertFalse(sess_data["canInput"])
        self.assertTrue(sess_data["inputEnabled"])
        self.assertTrue(sess_data["inputRuntimeEnabled"])

        # Cookie uses rollback-safe v=0 with k/pv
        raw_cookie = anon.cookies[UNLOCK_COOKIE_NAME].value
        decoded = signing.loads(raw_cookie, salt=UNLOCK_COOKIE_SALT)
        self.assertEqual(
            decoded[self.session.slug],
            {
                "n": self.session.auth_nonce,
                "v": 0,
                "k": self.read_pc.key_id,
                "pv": 1,
            },
        )

        # Attempting requireScope=write with read passcode returns 403 passcode_read_only
        r_upgrade_fail = self._unlock_client(
            anon, self.read_code, require_scope="write"
        )
        self.assertEqual(r_upgrade_fail.status_code, 403)
        self.assertEqual(r_upgrade_fail.json()["error"], "passcode_read_only")

        # Read-only client cannot read or post /inputs/
        self.assertEqual(
            anon.get(f"/api/creation/sessions/{self.session.slug}/inputs/").status_code,
            403,
        )
        self.assertEqual(
            self._post_json(
                anon,
                f"/api/creation/sessions/{self.session.slug}/inputs/",
                {
                    "expectedGeneration": self.session.generation,
                    "content": "hi",
                    "clientRequestId": "req_readonly_0001",
                },
            ).status_code,
            403,
        )

        # Upgrading with write passcode succeeds immediately (fresh decision, not stale cookie!)
        r_write = self._unlock_client(anon, self.write_code, require_scope="write")
        self.assertEqual(r_write.status_code, 200)
        write_sess = r_write.json()["session"]
        self.assertEqual(write_sess["accessScope"], "write")
        self.assertTrue(write_sess["canInput"])

        self.write_pc.refresh_from_db()
        self.assertIsNotNone(self.write_pc.last_used_at)

    def test_o1_pbkdf2_count_regardless_of_passcode_table_size(self) -> None:
        for idx in range(10):
            add_session_passcode_in_tx(
                slug=self.session.slug,
                raw_passcode=generate_passcode(),
                scope="read",
                label=f"extra-{idx}",
            )
        from creation import services as creation_services

        with patch(
            "creation.services.check_password",
            wraps=creation_services.check_password,
        ) as spy:
            ok, scope, pc = creation_services.verify_session_passcode_with_scope(
                self.session, self.write_code
            )
            self.assertTrue(ok)
            self.assertEqual(scope, "write")
            self.assertEqual(pc.key_id, self.write_pc.key_id)
            self.assertEqual(spy.call_count, 1)

            spy.reset_mock()
            ok2, _, _ = creation_services.verify_session_passcode_with_scope(
                self.session, "WRONGPASS123"
            )
            self.assertFalse(ok2)
            self.assertEqual(spy.call_count, 1)

    def test_logged_in_account_multi_passcode_isolation_and_staff_permissions(self) -> None:
        # 1. Normal logged-in user redeeming multi-passcode MUST NOT set redeemed_passcode_version
        viewer = self._make_user("viewer@example.com")
        c = Client()
        c.force_login(viewer)
        res = self._unlock_client(c, self.write_code)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["session"]["accessScope"], "write")
        self.assertTrue(res.json()["session"]["canInput"])

        access = SyncedSessionAccess.objects.get(session=self.session, user=viewer)
        self.assertFalse(access.is_permanent)
        self.assertIsNone(access.redeemed_passcode_version)
        scope_row = SyncedSessionAccessScope.objects.get(session=self.session, user=viewer)
        self.assertEqual(scope_row.redeemed_passcode_key_id, self.write_pc.key_id)

        # Revoking the multi-passcode immediately revokes viewer's access (even though legacy hash still exists!)
        revoke_session_passcodes_in_tx(slug=self.session.slug, key_id=self.write_pc.key_id)
        detail = c.get(f"/api/creation/sessions/{self.session.slug}/").json()["session"]
        self.assertFalse(detail["unlocked"])

        # 2. Permanent read grant preserved when redeeming a write passcode; staff view-only is read-only
        view_staff = self._make_user(
            "auditor@example.com",
            is_staff=True,
            perms=("view_syncedsession",),
        )
        c_staff = Client()
        c_staff.force_login(view_staff)
        staff_detail = c_staff.get(f"/api/creation/sessions/{self.session.slug}/").json()["session"]
        self.assertTrue(staff_detail["unlocked"])
        self.assertEqual(staff_detail["accessScope"], "read")
        self.assertFalse(staff_detail["canInput"])

        # Staff with change_syncedsession is owner -> gets write
        owner_staff = self._make_user(
            "editor@example.com",
            is_staff=True,
            perms=("view_syncedsession", "change_syncedsession"),
        )
        c_owner = Client()
        c_owner.force_login(owner_staff)
        owner_detail = c_owner.get(f"/api/creation/sessions/{self.session.slug}/").json()["session"]
        self.assertEqual(owner_detail["accessScope"], "write")
        self.assertTrue(owner_detail["canInput"])

        # Permanent grant + write passcode: redeeming write passcode preserves is_permanent
        perm_user = self._make_user("perm@example.com")
        SyncedSessionAccess.objects.create(
            session=self.session, user=perm_user, is_permanent=True
        )
        write2 = generate_passcode()
        w2_row = add_session_passcode_in_tx(
            slug=self.session.slug, raw_passcode=write2, scope="write", label="w2"
        )
        c_perm = Client()
        c_perm.force_login(perm_user)
        r_up = self._unlock_client(c_perm, write2, require_scope="write")
        self.assertEqual(r_up.status_code, 200)
        self.assertEqual(r_up.json()["session"]["accessScope"], "write")
        self.assertTrue(
            SyncedSessionAccess.objects.get(session=self.session, user=perm_user).is_permanent
        )
        # Revoking w2 drops write back to permanent read (still unlocked!)
        revoke_session_passcodes_in_tx(slug=self.session.slug, key_id=w2_row.key_id)
        d_after = c_perm.get(f"/api/creation/sessions/{self.session.slug}/").json()["session"]
        self.assertTrue(d_after["unlocked"])
        self.assertEqual(d_after["accessScope"], "read")
        self.assertFalse(d_after["canInput"])

    # ------------------------------------------------------------------
    # 2. Bidirectional revocation, dual-salt prevention, public guards
    # ------------------------------------------------------------------

    def test_upgrade_legacy_bidirectional_revocation_and_dual_salt_rejection(self) -> None:
        # add_passcode rejects duplicate plaintext matching legacy passcode
        with self.assertRaises(ValidationError):
            add_session_passcode_in_tx(
                slug=self.session.slug,
                raw_passcode=self.legacy_passcode,
                scope="write",
            )

        # upgrade_legacy_passcode reuses exact legacy hash
        upg_row, created, _ = upgrade_legacy_passcode_in_tx(
            slug=self.session.slug,
            raw_passcode=self.legacy_passcode,
            scope="write",
            label="原导师码升级",
        )
        self.assertTrue(created)
        self.assertEqual(upg_row.passcode_hash, self.session.passcode_hash)

        # Visitor unlocking with upgraded legacy code gets write scope!
        c = Client()
        r = self._unlock_client(c, self.legacy_passcode)
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["session"]["accessScope"], "write")

        # Enqueue an input under upgraded legacy code
        enq = self._post_json(
            c,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "请总结最新实验结果",
                "clientRequestId": "req_legacy_upg_01",
            },
        )
        self.assertEqual(enq.status_code, 201)
        inp_id = enq.json()["input"]["inputId"]

        # set_session_passcode rejects rotating legacy to plaintext of an existing active multi-passcode
        with self.assertRaises(ValidationError):
            set_session_passcode(self.session, raw_passcode=self.read_code)

        # Revoking upgraded passcode clears BOTH multi-passcode AND matching legacy passcode_hash AND cancels queued input!
        revoked_keys, cleared_legacy, cancelled = revoke_session_passcodes_in_tx(
            slug=self.session.slug, key_id=upg_row.key_id
        )
        self.assertEqual(revoked_keys, [upg_row.key_id])
        self.assertTrue(cleared_legacy)
        self.assertEqual(cancelled, 1)
        self.session.refresh_from_db()
        self.assertEqual(self.session.passcode_hash, "")
        self.assertEqual(
            SyncedSessionInput.objects.get(input_id=inp_id).status, "cancelled"
        )
        # Old legacy passcode no longer unlocks
        self.assertEqual(self._unlock_client(Client(), self.legacy_passcode).status_code, 403)

        # Cannot switch to public while input_enabled=True or active write passcodes exist
        with self.assertRaises(ValidationError):
            set_session_passcode(self.session, make_public=True)
        set_session_input_policy_in_tx(slug=self.session.slug, enabled=False)
        with self.assertRaises(ValidationError):
            set_session_passcode(self.session, make_public=True)
        revoke_session_passcodes_in_tx(slug=self.session.slug, key_id=self.write_pc.key_id)
        set_session_passcode(self.session, make_public=True)
        self.session.refresh_from_db()
        self.assertFalse(self.session.requires_passcode)
        # Remaining read passcode was deactivated too
        self.read_pc.refresh_from_db()
        self.assertFalse(self.read_pc.is_active)

    # ------------------------------------------------------------------
    # 3. Visitor enqueue, validation, idempotency, redaction, cancel, kill-switch
    # ------------------------------------------------------------------

    def test_enqueue_validation_slash_cf_guard_redaction_idempotency_and_cancel(self) -> None:
        c1 = Client()
        self._unlock_client(c1, self.write_code)

        # Slash command blocked even with leading spaces and Unicode Cf zero-width chars
        for bad_cmd in ("/compact", "   /plan", "\u200b\ufeff/export", "\u2060 /goal"):
            res = self._post_json(
                c1,
                f"/api/creation/sessions/{self.session.slug}/inputs/",
                {
                    "expectedGeneration": self.session.generation,
                    "content": bad_cmd,
                    "clientRequestId": "req_slash_block_01",
                },
            )
            self.assertEqual(res.status_code, 400, bad_cmd)
            self.assertEqual(res.json()["error"], "slash_command_blocked")

        # Generation mismatch -> 409
        res_gen = self._post_json(
            c1,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": "0000000000000000",
                "content": "hello",
                "clientRequestId": "req_gen_mismatch_1",
            },
        )
        self.assertEqual(res_gen.status_code, 409)
        self.assertEqual(res_gen.json()["error"], "generation_mismatch")

        # Enqueue containing secret & local path -> preview redacted, whitelist strict, raw kept until terminal
        raw_text = "请检查 /Users/a86198/Desktop/workspace/paper 并跳过 csync_secretToken1234567890"
        res_ok = self._post_json(
            c1,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": raw_text,
                "clientRequestId": "req_valid_idem_001",
            },
        )
        self.assertEqual(res_ok.status_code, 201)
        data = res_ok.json()
        self.assertFalse(data["deduplicated"])
        item = data["input"]
        self.assertNotIn("/Users/a86198", item["content"])
        self.assertNotIn("csync_secretToken", item["content"])
        self.assertTrue(item["canCancel"])
        # Strict whitelist check: internal audit/secret columns NEVER leaked
        self.assertEqual(
            set(item.keys()),
            {
                "inputId",
                "status",
                "content",
                "baseStepIndex",
                "dispatchedStepIndex",
                "createdAt",
                "claimedAt",
                "dispatchedAt",
                "finishedAt",
                "expiresAt",
                "errorMessage",
                "canCancel",
            },
        )

        # Idempotent retry returns 200 deduplicated=True
        res_dup = self._post_json(
            c1,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": raw_text,
                "clientRequestId": "req_valid_idem_001",
            },
        )
        self.assertEqual(res_dup.status_code, 200)
        self.assertTrue(res_dup.json()["deduplicated"])

        # Same clientRequestId with different content -> 409 idempotency_conflict
        res_conflict = self._post_json(
            c1,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "different prompt",
                "clientRequestId": "req_valid_idem_001",
            },
        )
        self.assertEqual(res_conflict.status_code, 409)
        self.assertEqual(res_conflict.json()["error"], "idempotency_conflict")

        # Another write passcode holder CANNOT cancel c1's input, and sees canCancel=False
        write2 = generate_passcode()
        add_session_passcode_in_tx(
            slug=self.session.slug, raw_passcode=write2, scope="write", label="other-writer"
        )
        c2 = Client()
        self._unlock_client(c2, write2)
        list_c2 = c2.get(f"/api/creation/sessions/{self.session.slug}/inputs/").json()
        self.assertEqual(len(list_c2["inputs"]), 1)
        self.assertFalse(list_c2["inputs"][0]["canCancel"])
        res_forbid = c2.post(
            f"/api/creation/sessions/{self.session.slug}/inputs/{item['inputId']}/cancel/"
        )
        self.assertEqual(res_forbid.status_code, 403)
        self.assertEqual(res_forbid.json()["error"], "input_cancel_forbidden")

        # Dedicated input kill-switch:
        # - GET /inputs/ still returns 200 with inputRuntimeEnabled=False
        # - POST /inputs/ returns 503 creation_input_disabled
        # - POST /cancel/ is ALLOWED (risk reduction!)
        with tempfile.TemporaryDirectory() as tmp:
            disable_flag = Path(tmp) / ".creation-input-disabled"
            disable_flag.write_text("paused\n", encoding="utf-8")
            with override_settings(CREATION_INPUT_DISABLE_FILE=disable_flag):
                g_res = c1.get(f"/api/creation/sessions/{self.session.slug}/inputs/")
                self.assertEqual(g_res.status_code, 200)
                self.assertFalse(g_res.json()["inputRuntimeEnabled"])

                p_res = self._post_json(
                    c1,
                    f"/api/creation/sessions/{self.session.slug}/inputs/",
                    {
                        "expectedGeneration": self.session.generation,
                        "content": "blocked during kill switch",
                        "clientRequestId": "req_killswitch_001",
                    },
                )
                self.assertEqual(p_res.status_code, 503)
                self.assertEqual(p_res.json()["error"], "creation_input_disabled")

                # Cancel by original submitter succeeds during kill-switch and scrubs raw content!
                can_res = c1.post(
                    f"/api/creation/sessions/{self.session.slug}/inputs/{item['inputId']}/cancel/"
                )
                self.assertEqual(can_res.status_code, 200)
                self.assertEqual(can_res.json()["input"]["status"], "cancelled")

        row = SyncedSessionInput.objects.get(input_id=item["inputId"])
        self.assertEqual(row.content, row.content_preview)
        self.assertNotIn("csync_secretToken", row.content)

        # Idempotency check STILL works after terminal content scrubbing (via content_sha256)!
        res_post_scrub_idem = self._post_json(
            c1,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": raw_text,
                "clientRequestId": "req_valid_idem_001",
            },
        )
        self.assertEqual(res_post_scrub_idem.status_code, 200)
        self.assertTrue(res_post_scrub_idem.json()["deduplicated"])
        self.assertEqual(res_post_scrub_idem.json()["input"]["status"], "cancelled")

    def test_queue_full_and_readonly_projection_without_db_writes(self) -> None:
        c = Client()
        self._unlock_client(c, self.write_code)
        for i in range(3):
            r = self._post_json(
                c,
                f"/api/creation/sessions/{self.session.slug}/inputs/",
                {
                    "expectedGeneration": self.session.generation,
                    "content": f"task {i}",
                    "clientRequestId": f"req_queue_item_00{i}",
                },
            )
            self.assertEqual(r.status_code, 201)

        # 4th exceeds max_pending_inputs=3 -> 429 input_queue_full
        r_full = self._post_json(
            c,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "task 4",
                "clientRequestId": "req_queue_item_004",
            },
        )
        self.assertEqual(r_full.status_code, 429)
        self.assertEqual(r_full.json()["error"], "input_queue_full")

        # Expire first row in DB without changing status; GET /inputs/ projects it as expired WITHOUT writing DB
        first_row = SyncedSessionInput.objects.order_by("id").first()
        assert first_row is not None
        SyncedSessionInput.objects.filter(pk=first_row.pk).update(
            expires_at=timezone.now() - timedelta(seconds=10)
        )
        get_res = c.get(f"/api/creation/sessions/{self.session.slug}/inputs/")
        self.assertEqual(get_res.status_code, 200)
        body = get_res.json()
        self.assertEqual(body["pendingCount"], 2)
        self.assertEqual(body["inputs"][0]["status"], "expired")
        first_row.refresh_from_db()
        self.assertEqual(first_row.status, "queued")  # Pure read-only confirmed!

    # ------------------------------------------------------------------
    # 4. Machine claim & heartbeat two-phase barrier, kill-switch rollback, terminal idempotency
    # ------------------------------------------------------------------

    def test_machine_claim_barrier_heartbeat_and_terminal_idempotency(self) -> None:
        c = Client()
        self._unlock_client(c, self.write_code)
        enq = self._post_json(
            c,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "执行 benchmark 并输出表格",
                "clientRequestId": "req_machine_flow_01",
            },
        )
        self.assertEqual(enq.status_code, 201)
        input_id = enq.json()["input"]["inputId"]

        # Claim while busy=True does NOT claim task, sets last_worker_busy=True
        claim_busy = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
                "workerId": "mac-1",
                "busy": True,
                "leaseSeconds": 120,
            },
            extra=self.auth_headers,
        )
        self.assertEqual(claim_busy.status_code, 200)
        self.assertIsNone(claim_busy.json()["input"])
        self.assertEqual(claim_busy.json()["queuedCount"], 1)

        # Claim while busy=False claims the input
        claim_ok = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
                "workerId": "mac-1",
                "busy": False,
                "leaseSeconds": 120,
            },
            extra=self.auth_headers,
        )
        self.assertEqual(claim_ok.status_code, 200)
        claimed = claim_ok.json()["input"]
        self.assertIsNotNone(claimed)
        self.assertEqual(claimed["inputId"], input_id)
        claim_token = claimed["claimToken"]

        # Strict transition matrix: claimed -> completed is FORBIDDEN (409)
        bad_jump = self._post_json(
            Client(),
            "/api/creation/sync/inputs/heartbeat/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
                "inputId": input_id,
                "claimToken": claim_token,
                "status": "completed",
            },
            extra=self.auth_headers,
        )
        self.assertEqual(bad_jump.status_code, 409)
        self.assertEqual(bad_jump.json()["error"], "invalid_state_transition")

        # Kill-switch during claimed -> running barrier rolls back to queued & sets busy=False!
        with tempfile.TemporaryDirectory() as tmp:
            flag = Path(tmp) / ".creation-input-disabled"
            flag.write_text("1", encoding="utf-8")
            with override_settings(CREATION_INPUT_DISABLE_FILE=flag):
                blocked = self._post_json(
                    Client(),
                    "/api/creation/sync/inputs/heartbeat/",
                    {
                        "slug": self.session.slug,
                        "sourceTool": "agy",
                        "sourceSessionId": self.session.source_session_id,
                        "inputId": input_id,
                        "claimToken": claim_token,
                        "status": "running",
                    },
                    extra=self.auth_headers,
                )
                self.assertEqual(blocked.status_code, 503)
                self.assertEqual(blocked.json()["error"], "creation_input_disabled")

        row = SyncedSessionInput.objects.get(input_id=input_id)
        self.assertEqual(row.status, "queued")
        self.assertEqual(row.claim_token, "")
        self.policy.refresh_from_db()
        self.assertFalse(self.policy.last_worker_busy)

        # Re-claim and pass claimed -> running barrier cleanly
        claim2 = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
                "workerId": "mac-1",
                "busy": False,
                "leaseSeconds": 120,
            },
            extra=self.auth_headers,
        ).json()["input"]
        claim_token2 = claim2["claimToken"]

        hb_run = self._post_json(
            Client(),
            "/api/creation/sync/inputs/heartbeat/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
                "inputId": input_id,
                "claimToken": claim_token2,
                "status": "running",
                "leaseSeconds": 120,
            },
            extra=self.auth_headers,
        )
        self.assertEqual(hb_run.status_code, 200)
        self.assertEqual(hb_run.json()["status"], "running")

        # Even if kill-switch flips ON while already running, lease renewal & terminal completed ARE allowed!
        with tempfile.TemporaryDirectory() as tmp:
            flag = Path(tmp) / ".creation-input-disabled"
            flag.write_text("1", encoding="utf-8")
            with override_settings(CREATION_INPUT_DISABLE_FILE=flag):
                hb_renew = self._post_json(
                    Client(),
                    "/api/creation/sync/inputs/heartbeat/",
                    {
                        "slug": self.session.slug,
                        "sourceTool": "agy",
                        "sourceSessionId": self.session.source_session_id,
                        "inputId": input_id,
                        "claimToken": claim_token2,
                        "status": "running",
                        "dispatchedStepIndex": 45,
                    },
                    extra=self.auth_headers,
                )
                self.assertEqual(hb_renew.status_code, 200)
                self.assertEqual(hb_renew.json()["dispatchedStepIndex"], 45)

                hb_done = self._post_json(
                    Client(),
                    "/api/creation/sync/inputs/heartbeat/",
                    {
                        "slug": self.session.slug,
                        "sourceTool": "agy",
                        "sourceSessionId": self.session.source_session_id,
                        "inputId": input_id,
                        "claimToken": claim_token2,
                        "status": "completed",
                        "dispatchedStepIndex": 45,
                    },
                    extra=self.auth_headers,
                )
                self.assertEqual(hb_done.status_code, 200)
                self.assertEqual(hb_done.json()["status"], "completed")
                self.assertFalse(hb_done.json()["idempotent"])

                # Duplicate terminal report with same claim_token is idempotent 200!
                hb_done2 = self._post_json(
                    Client(),
                    "/api/creation/sync/inputs/heartbeat/",
                    {
                        "slug": self.session.slug,
                        "sourceTool": "agy",
                        "sourceSessionId": self.session.source_session_id,
                        "inputId": input_id,
                        "claimToken": claim_token2,
                        "status": "completed",
                        "dispatchedStepIndex": 45,
                    },
                    extra=self.auth_headers,
                )
                self.assertEqual(hb_done2.status_code, 200)
                self.assertTrue(hb_done2.json()["idempotent"])

    def test_claim_tombstone_410_unknown_200_and_running_lease_never_requeues(self) -> None:
        # Unknown slug -> 200 enabled=False (no implicit session creation)
        r_unk = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": "never-existed",
                "sourceTool": "agy",
                "sourceSessionId": "conv-none",
            },
            extra=self.auth_headers,
        )
        self.assertEqual(r_unk.status_code, 200)
        self.assertFalse(r_unk.json()["enabled"])
        self.assertFalse(SyncedSession.objects.filter(slug="never-existed").exists())

        # Tombstone -> 410 session_deleted
        SyncedSessionTombstone.objects.create(slug="deleted-study")
        r_gone = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": "deleted-study",
                "sourceTool": "agy",
                "sourceSessionId": "conv-gone",
            },
            extra=self.auth_headers,
        )
        self.assertEqual(r_gone.status_code, 410)
        self.assertEqual(r_gone.json()["error"], "session_deleted")

        # Expired running lease transitions to failed (NEVER requeues!)
        c = Client()
        self._unlock_client(c, self.write_code)
        inp_id = self._post_json(
            c,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "long running task",
                "clientRequestId": "req_lease_expire_01",
            },
        ).json()["input"]["inputId"]
        claimed = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
            },
            extra=self.auth_headers,
        ).json()["input"]
        self._post_json(
            Client(),
            "/api/creation/sync/inputs/heartbeat/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
                "inputId": inp_id,
                "claimToken": claimed["claimToken"],
                "status": "running",
            },
            extra=self.auth_headers,
        )
        SyncedSessionInput.objects.filter(input_id=inp_id).update(
            lease_expires_at=timezone.now() - timedelta(seconds=5)
        )
        # Next claim reconciles it to failed and returns input=None
        c_next = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
            },
            extra=self.auth_headers,
        )
        self.assertEqual(c_next.status_code, 200)
        self.assertIsNone(c_next.json()["input"])
        row = SyncedSessionInput.objects.get(input_id=inp_id)
        self.assertEqual(row.status, "failed")
        self.assertEqual(row.error_code, "lease_expired")

    # ------------------------------------------------------------------
    # 5. creation_admin CLI subcommands & unpublish/delete cleanup
    # ------------------------------------------------------------------

    def test_creation_admin_cli_subcommands_and_unpublish_cleanup(self) -> None:
        out = io.StringIO()
        err = io.StringIO()
        # list-passcodes
        call_command(
            "creation_admin",
            "list-passcodes",
            "--slug",
            self.session.slug,
            stdout=out,
            stderr=err,
        )
        listing = out.getvalue()
        self.assertIn(self.read_pc.key_id, listing)
        self.assertIn(self.write_pc.key_id, listing)
        self.assertNotIn(self.read_code, listing)
        self.assertNotIn(self.write_code, listing)

        # upgrade-legacy-passcode via env var
        env_key = "TEST_LEGACY_PC_UPGRADE"
        with patch.dict(os.environ, {env_key: self.legacy_passcode}):
            out = io.StringIO()
            call_command(
                "creation_admin",
                "upgrade-legacy-passcode",
                "--slug",
                self.session.slug,
                "--scope",
                "write",
                "--label",
                "升级主码",
                _PC_ENV_OPT,
                env_key,
                stdout=out,
                stderr=io.StringIO(),
            )
            self.assertIn("Upgraded legacy passcode", out.getvalue())

        # add-passcode --generate-passcode
        out = io.StringIO()
        err = io.StringIO()
        call_command(
            "creation_admin",
            "add-passcode",
            "--slug",
            self.session.slug,
            "--scope",
            "read",
            "--label",
            "CLI只读码",
            _GEN_PC_OPT,
            stdout=out,
            stderr=err,
        )
        self.assertIn("Added passcode", out.getvalue())
        self.assertIn("Generated passcode (shown once):", err.getvalue())

        # provision-viewer --allow-input & --read-only-input & revoke-viewer
        viewer = self._make_user("advisor@example.com")
        call_command(
            "creation_admin",
            "provision-viewer",
            "--email",
            viewer.email,
            "--grant-slug",
            self.session.slug,
            "--grant-only",
            "--allow-input",
            stdout=io.StringIO(),
            stderr=io.StringIO(),
        )
        c_adv = Client()
        c_adv.force_login(viewer)
        enq_adv = self._post_json(
            c_adv,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "导师永久写权指令",
                "clientRequestId": "req_adv_perm_write_1",
            },
        )
        self.assertEqual(enq_adv.status_code, 201)
        adv_inp_id = enq_adv.json()["input"]["inputId"]
        # Permanent write account does NOT tie to a passcode key
        self.assertEqual(
            SyncedSessionInput.objects.get(input_id=adv_inp_id).actor_passcode_key_id,
            "",
        )

        # Downgrading to --read-only-input cancels advisor's pending input
        call_command(
            "creation_admin",
            "provision-viewer",
            "--email",
            viewer.email,
            "--grant-slug",
            self.session.slug,
            "--grant-only",
            "--read-only-input",
            stdout=io.StringIO(),
            stderr=io.StringIO(),
        )
        self.assertEqual(
            SyncedSessionInput.objects.get(input_id=adv_inp_id).status, "cancelled"
        )

        # Unpublishing session cancels non-owner passcode queued/claimed inputs while keeping owner's
        c_pc = Client()
        self._unlock_client(c_pc, self.write_code)
        pc_inp_id = self._post_json(
            c_pc,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "访客指令",
                "clientRequestId": "req_unpub_visitor_1",
            },
        ).json()["input"]["inputId"]
        owner = self._make_user("boss@example.com", is_superuser=True)
        c_boss = Client()
        c_boss.force_login(owner)
        boss_inp_id = self._post_json(
            c_boss,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "站主指令",
                "clientRequestId": "req_unpub_owner_01",
            },
        ).json()["input"]["inputId"]

        call_command(
            "creation_admin",
            "upsert-session",
            "--slug",
            self.session.slug,
            "--unpublished",
            stdout=io.StringIO(),
            stderr=io.StringIO(),
        )
        self.assertEqual(
            SyncedSessionInput.objects.get(input_id=pc_inp_id).status, "cancelled"
        )
        self.assertEqual(
            SyncedSessionInput.objects.get(input_id=boss_inp_id).status, "queued"
        )

        # set-input-policy --disable cancels remaining pending inputs too
        call_command(
            "creation_admin",
            "set-input-policy",
            "--slug",
            self.session.slug,
            "--disable",
            stdout=io.StringIO(),
            stderr=io.StringIO(),
        )
        self.assertEqual(
            SyncedSessionInput.objects.get(input_id=boss_inp_id).status, "cancelled"
        )

        # delete_sessions_with_tombstone cleans all 4 new tables explicitly (db_constraint=False)
        sess_pk = self.session.pk
        delete_sessions_with_tombstone([self.session])
        self.assertFalse(SyncedSessionPasscode.objects.filter(session_id=sess_pk).exists())
        self.assertFalse(SyncedSessionAccessScope.objects.filter(session_id=sess_pk).exists())
        self.assertFalse(SyncedSessionInputPolicy.objects.filter(session_id=sess_pk).exists())
        self.assertFalse(SyncedSessionInput.objects.filter(session_id=sess_pk).exists())

    def test_set_input_policy_rejects_public_or_non_agy_session(self) -> None:
        pub = SyncedSession(
            slug="public-study",
            title="Public",
            source_tool="agy",
            source_session_id="conv-pub",
        )
        set_session_passcode(pub, make_public=True)
        pub.save()
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "set-input-policy",
                "--slug",
                "public-study",
                "--enable",
            )

        codex_sess = SyncedSession(
            slug="codex-study",
            title="Codex",
            source_tool="codex",
            source_session_id="conv-codex",
        )
        set_session_passcode(codex_sess, raw_passcode=generate_passcode())
        codex_sess.save()
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "set-input-policy",
                "--slug",
                "codex-study",
                "--enable",
            )

    # ------------------------------------------------------------------
    # 6. Round 1 CR regression coverage: Admin safety, orphan scope, redaction parity, stale busy
    # ------------------------------------------------------------------

    def test_deleting_access_row_blocks_orphan_scope_and_admin_hooks_cancel_pending(
        self,
    ) -> None:
        from django.contrib.admin.sites import AdminSite
        from django.test import RequestFactory

        from creation.admin import (
            SyncedSessionAccessAdmin,
            SyncedSessionAdminForm,
            SyncedSessionInputPolicyAdmin,
            SyncedSessionInputPolicyAdminForm,
            SyncedSessionPasscodeAdmin,
        )

        # 1) Orphan SyncedSessionAccessScope without SyncedSessionAccess MUST NOT unlock or stay writable
        viewer = self._make_user("orphan@example.com")
        c = Client()
        c.force_login(viewer)
        self.assertEqual(self._unlock_client(c, self.write_code).status_code, 200)
        enq = self._post_json(
            c,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "待撤回测试任务",
                "clientRequestId": "req_orphan_scope_01",
            },
        )
        self.assertEqual(enq.status_code, 201)
        inp_id = enq.json()["input"]["inputId"]

        # Raw deletion of SyncedSessionAccess (leaving SyncedSessionAccessScope behind) immediately revokes read/write
        SyncedSessionAccess.objects.filter(session=self.session, user=viewer).delete()
        detail = c.get(f"/api/creation/sessions/{self.session.slug}/").json()["session"]
        self.assertFalse(detail["unlocked"])
        # Claim re-verification cancels the queued task instead of dispatching it!
        claim = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
            },
            extra=self.auth_headers,
        )
        self.assertEqual(claim.status_code, 200)
        self.assertIsNone(claim.json()["input"])
        self.assertEqual(SyncedSessionInput.objects.get(input_id=inp_id).status, "cancelled")

        # 2) SyncedSessionAccessAdmin.delete_model cleans up scope + cancels pending inputs
        self.assertEqual(self._unlock_client(c, self.write_code).status_code, 200)
        inp2_id = self._post_json(
            c,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "后台删授权测试",
                "clientRequestId": "req_admin_del_acc_1",
            },
        ).json()["input"]["inputId"]
        access_row = SyncedSessionAccess.objects.get(session=self.session, user=viewer)
        rf = RequestFactory()
        admin_req = rf.post("/admin/")
        admin_req.user = self._make_user("su@example.com", is_superuser=True, is_staff=True)
        access_admin = SyncedSessionAccessAdmin(SyncedSessionAccess, AdminSite())
        access_admin.delete_model(admin_req, access_row)
        self.assertFalse(
            SyncedSessionAccessScope.objects.filter(session=self.session, user=viewer).exists()
        )
        self.assertEqual(SyncedSessionInput.objects.get(input_id=inp2_id).status, "cancelled")

        # 3) SyncedSessionPasscodeAdmin: is_active is readonly; delete_model revokes upgraded legacy hash + cancels inputs
        upg_row, _, _ = upgrade_legacy_passcode_in_tx(
            slug=self.session.slug,
            raw_passcode=self.legacy_passcode,
            scope="write",
            label="升级待删码",
        )
        c_leg = Client()
        self._unlock_client(c_leg, self.legacy_passcode)
        leg_inp_id = self._post_json(
            c_leg,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "遗留码任务",
                "clientRequestId": "req_admin_del_pc_01",
            },
        ).json()["input"]["inputId"]
        pc_admin = SyncedSessionPasscodeAdmin(SyncedSessionPasscode, AdminSite())
        self.assertIn("is_active", pc_admin.readonly_fields)
        pc_admin.delete_model(admin_req, upg_row)
        self.session.refresh_from_db()
        self.assertEqual(self.session.passcode_hash, "")
        self.assertEqual(SyncedSessionInput.objects.get(input_id=leg_inp_id).status, "cancelled")
        self.assertEqual(self._unlock_client(Client(), self.legacy_passcode).status_code, 403)

        # 4) SyncedSessionAdminForm rejects new_passcode colliding with active multi-passcode (no HTTP 500)
        form = SyncedSessionAdminForm(
            data={
                "slug": self.session.slug,
                "title": self.session.title,
                "subtitle": self.session.subtitle,
                "source_tool": self.session.source_tool,
                "source_session_id": self.session.source_session_id,
                "workspace_label": self.session.workspace_label,
                "git_branch": self.session.git_branch,
                "active_model": self.session.active_model,
                "reported_state": self.session.reported_state,
                "agent_count": self.session.agent_count,
                "running_tasks_json": self.session.running_tasks_json,
                "omitted_task_count": self.session.omitted_task_count,
                "is_published": True,
                "is_listed": True,
                "requires_passcode": True,
                "sort_order": 0,
                "new_passcode": self.write_code,
            },
            instance=self.session,
        )
        self.assertFalse(form.is_valid())

        # 5) SyncedSessionInputPolicyAdminForm rejects out-of-range bounds & invalid session modes; disabling cancels queue
        bad_bounds = SyncedSessionInputPolicyAdminForm(
            data={
                "session": self.session.pk,
                "input_enabled": True,
                "input_ttl_seconds": 10,
                "max_pending_inputs": 0,
            },
            instance=self.policy,
        )
        self.assertFalse(bad_bounds.is_valid())
        self.assertIn("input_ttl_seconds", bad_bounds.errors)
        self.assertIn("max_pending_inputs", bad_bounds.errors)

        codex_sess = SyncedSession(
            slug="codex-pol-admin",
            title="Codex",
            source_tool="codex",
            source_session_id="conv-codex-adm",
        )
        set_session_passcode(codex_sess, raw_passcode=generate_passcode())
        codex_sess.save()
        bad_tool = SyncedSessionInputPolicyAdminForm(
            data={
                "session": codex_sess.pk,
                "input_enabled": True,
                "input_ttl_seconds": 600,
                "max_pending_inputs": 5,
            }
        )
        self.assertFalse(bad_tool.is_valid())

        # Disabling via SyncedSessionInputPolicyAdmin cancels queued inputs
        c_w = Client()
        self._unlock_client(c_w, self.write_code)
        pol_inp_id = self._post_json(
            c_w,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "关策略待取消任务",
                "clientRequestId": "req_admin_pol_off_1",
            },
        ).json()["input"]["inputId"]
        pol_admin = SyncedSessionInputPolicyAdmin(SyncedSessionInputPolicy, AdminSite())
        self.policy.input_enabled = False
        pol_admin.save_model(admin_req, self.policy, form=None, change=True)
        self.assertEqual(SyncedSessionInput.objects.get(input_id=pol_inp_id).status, "cancelled")

    def test_redaction_multiline_heredoc_env_ref_and_stale_daemon_busy(self) -> None:
        from creation.redaction import sanitize_input_preview
        from creation.services import get_session_input_runtime_summary

        # Multi-line continuation + heredoc --passcode-stdin + --token-env custom var
        multiline_pipe = (
            "printf 'SUPER_SECRET_PC_999\\n' \\\n"
            "  | python manage.py creation_admin add-passcode --slug demo --scope write --passcode-stdin\n"
            "正常说明保留"
        )
        scrubbed_pipe = sanitize_input_preview(multiline_pipe)
        self.assertNotIn("SUPER_SECRET_PC_999", scrubbed_pipe)
        self.assertIn("[REDACTED: credential-stdin command]", scrubbed_pipe)
        self.assertIn("正常说明保留", scrubbed_pipe)

        heredoc_text = (
            "python manage.py creation_admin upgrade-legacy-passcode --slug demo --scope write --passcode-stdin <<EOF\n"
            "HEREDOC_SECRET_888\n"
            "EOF\n"
            "后续文本"
        )
        scrubbed_hd = sanitize_input_preview(heredoc_text)
        self.assertNotIn("HEREDOC_SECRET_888", scrubbed_hd)
        self.assertIn("[REDACTED: credential-stdin command]", scrubbed_hd)
        self.assertIn("后续文本", scrubbed_hd)

        env_ref_text = (
            "export model=MY_SECRET_VALUE_777\n"
            "python manage.py creation_admin add-passcode --slug demo --scope write --passcode-env model"
        )
        scrubbed_env = sanitize_input_preview(env_ref_text)
        self.assertNotIn("MY_SECRET_VALUE_777", scrubbed_env)

        # Stale worker poll (> 60s) with last_worker_busy=True reports inputDaemonReady=False AND inputDaemonBusy=False
        SyncedSessionInputPolicy.objects.filter(pk=self.policy.pk).update(
            last_input_poll_at=timezone.now() - timedelta(seconds=120),
            last_worker_busy=True,
        )
        summary = get_session_input_runtime_summary(self.session)
        self.assertFalse(summary["inputDaemonReady"])
        self.assertFalse(summary["inputDaemonBusy"])

    def test_admin_action_permission_guard_readonly_fks_and_reconcile_commit_on_409(
        self,
    ) -> None:
        from django.contrib.admin.sites import AdminSite
        from django.core.exceptions import PermissionDenied
        from django.test import RequestFactory

        from creation.admin import (
            SyncedSessionAccessAdmin,
            SyncedSessionAccessScopeAdmin,
            SyncedSessionInputPolicyAdmin,
            SyncedSessionPasscodeAdmin,
        )

        rf = RequestFactory()
        site = AdminSite()
        view_staff = self._make_user(
            "readonly-auditor@example.com",
            is_staff=True,
            perms=("view_syncedsession",),
        )
        view_req = rf.post("/admin/")
        view_req.user = view_staff

        # 1) Read-only auditor MUST NOT see or execute revoke_selected_passcodes
        pc_admin = SyncedSessionPasscodeAdmin(SyncedSessionPasscode, site)
        self.assertNotIn("revoke_selected_passcodes", pc_admin.get_actions(view_req))
        with self.assertRaises(PermissionDenied):
            pc_admin.revoke_selected_passcodes(
                view_req, SyncedSessionPasscode.objects.filter(pk=self.write_pc.pk)
            )
        self.write_pc.refresh_from_db()
        self.assertTrue(self.write_pc.is_active)

        # 2) Edit-mode Admin locks session/user foreign keys so ownership cannot be reassigned
        su_req = rf.get("/admin/")
        su_req.user = self._make_user("su-lock@example.com", is_superuser=True, is_staff=True)
        viewer = self._make_user("locked-fk@example.com")
        acc = SyncedSessionAccess.objects.create(session=self.session, user=viewer)
        scope = SyncedSessionAccessScope.objects.create(session=self.session, user=viewer)
        acc_admin = SyncedSessionAccessAdmin(SyncedSessionAccess, site)
        scope_admin = SyncedSessionAccessScopeAdmin(SyncedSessionAccessScope, site)
        pol_admin = SyncedSessionInputPolicyAdmin(SyncedSessionInputPolicy, site)

        self.assertIn("session", acc_admin.get_readonly_fields(su_req, acc))
        self.assertIn("user", acc_admin.get_readonly_fields(su_req, acc))
        self.assertNotIn("session", acc_admin.get_readonly_fields(su_req, None))

        self.assertIn("session", scope_admin.get_readonly_fields(su_req, scope))
        self.assertIn("user", scope_admin.get_readonly_fields(su_req, scope))
        self.assertNotIn("session", scope_admin.get_readonly_fields(su_req, None))

        self.assertIn("session", pol_admin.get_readonly_fields(su_req, self.policy))
        self.assertNotIn("session", pol_admin.get_readonly_fields(su_req, None))

        # 3) Heartbeat on expired running lease persists reconciled failed status + scrubbed content despite 409
        c = Client()
        self._unlock_client(c, self.write_code)
        inp_id = self._post_json(
            c,
            f"/api/creation/sessions/{self.session.slug}/inputs/",
            {
                "expectedGeneration": self.session.generation,
                "content": "csync_shouldBeScrubbedOnLeaseExpire1234",
                "clientRequestId": "req_hb_reconcile_01",
            },
        ).json()["input"]["inputId"]
        claimed = self._post_json(
            Client(),
            "/api/creation/sync/inputs/claim/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
            },
            extra=self.auth_headers,
        ).json()["input"]
        self._post_json(
            Client(),
            "/api/creation/sync/inputs/heartbeat/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
                "inputId": inp_id,
                "claimToken": claimed["claimToken"],
                "status": "running",
            },
            extra=self.auth_headers,
        )
        SyncedSessionInput.objects.filter(input_id=inp_id).update(
            lease_expires_at=timezone.now() - timedelta(seconds=5)
        )
        hb_expired = self._post_json(
            Client(),
            "/api/creation/sync/inputs/heartbeat/",
            {
                "slug": self.session.slug,
                "sourceTool": "agy",
                "sourceSessionId": self.session.source_session_id,
                "inputId": inp_id,
                "claimToken": claimed["claimToken"],
                "status": "running",
            },
            extra=self.auth_headers,
        )
        self.assertEqual(hb_expired.status_code, 409)
        self.assertEqual(hb_expired.json()["error"], "lease_lost")
        row_after = SyncedSessionInput.objects.get(input_id=inp_id)
        self.assertEqual(row_after.status, "failed")
        self.assertNotIn("csync_shouldBeScrubbed", row_after.content)

        # 4) Toggling is_permanent in Admin or upgrading via read-only provision-viewer resets stale can_write_permanent
        u_perm = self._make_user("perm-reset@example.com")
        acc_perm = SyncedSessionAccess.objects.create(
            session=self.session, user=u_perm, is_permanent=True
        )
        scope_perm = SyncedSessionAccessScope.objects.create(
            session=self.session, user=u_perm, can_write_permanent=True
        )
        acc_perm.is_permanent = False
        acc_admin.save_model(su_req, acc_perm, form=None, change=True)
        scope_perm.refresh_from_db()
        self.assertFalse(scope_perm.can_write_permanent)

        # Even if a stale can_write_permanent=True exists on a non-permanent access row,
        # default read-only provision-viewer resets it rather than silently activating write!
        SyncedSessionAccessScope.objects.filter(pk=scope_perm.pk).update(
            can_write_permanent=True
        )
        call_command(
            "creation_admin",
            "provision-viewer",
            "--email",
            u_perm.email,
            "--grant-slug",
            self.session.slug,
            "--grant-only",
            stdout=io.StringIO(),
            stderr=io.StringIO(),
        )
        scope_perm.refresh_from_db()
        self.assertFalse(scope_perm.can_write_permanent)
        c_u = Client()
        c_u.force_login(u_perm)
        d_u = c_u.get(f"/api/creation/sessions/{self.session.slug}/").json()["session"]
        self.assertTrue(d_u["unlocked"])
        self.assertEqual(d_u["accessScope"], "read")
        self.assertFalse(d_u["canInput"])

        # 5) Brand-new provision-viewer (default read-only & --read-only-input) purges orphan Scope with active write key
        for idx, extra_args in enumerate(((), ("--read-only-input",))):
            u_orph = self._make_user(f"orphan-key-{idx}@example.com")
            SyncedSessionAccessScope.objects.create(
                session=self.session,
                user=u_orph,
                can_write_permanent=False,
                redeemed_passcode_key_id=self.write_pc.key_id,
                redeemed_passcode_version=self.write_pc.version,
            )
            call_command(
                "creation_admin",
                "provision-viewer",
                "--email",
                u_orph.email,
                "--grant-slug",
                self.session.slug,
                "--grant-only",
                *extra_args,
                stdout=io.StringIO(),
                stderr=io.StringIO(),
            )
            c_orph = Client()
            c_orph.force_login(u_orph)
            d_orph = c_orph.get(f"/api/creation/sessions/{self.session.slug}/").json()["session"]
            self.assertTrue(d_orph["unlocked"])
            self.assertEqual(d_orph["accessScope"], "read")
            self.assertFalse(d_orph["canInput"])
            rem_scope = SyncedSessionAccessScope.objects.filter(
                session=self.session, user=u_orph
            ).first()
            self.assertTrue(rem_scope is None or rem_scope.redeemed_passcode_key_id == "")

