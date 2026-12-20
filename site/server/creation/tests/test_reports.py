"""Comprehensive tests for protected study reports (`SyncedSessionReport`, `/report/`, `/report/meta/`)."""

from __future__ import annotations

import copy
import gzip
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Any

from allauth.account.models import EmailAddress
from django.contrib.auth.models import Permission
from django.core.cache import cache
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import Client, TestCase, override_settings
from django.utils import timezone

from accounts.models import User
from accounts.tests.helpers import gen_test_credential
from config.env import SERVER_DIR
from creation.admin import SyncedSessionAdmin, SyncedSessionAdminForm
from creation.models import (
    CreationSyncToken,
    SyncedSession,
    SyncedSessionAccess,
    SyncedSessionReport,
)
from creation.reports import (
    MAX_JS_SAFE_INTEGER,
    MAX_REPORT_WIRE_BYTES,
    decode_report_request_body,
    validate_and_normalize_report_payload,
)
from creation.services import (
    UNLOCK_COOKIE_NAME,
    SyncRejectError,
    generate_passcode,
    generate_sync_token,
    set_session_passcode,
)

SHARED_FIXTURE_PATH = (
    SERVER_DIR.parent / "src" / "test" / "fixtures" / "syntheticStudyReport.json"
)


def load_synthetic_report() -> dict[str, Any]:
    return json.loads(SHARED_FIXTURE_PATH.read_text(encoding="utf-8"))


_SNAPSHOT_CONSISTENCY_SCRIPT = r"""
import json, os, threading, django
django.setup()

from django.db import connections
from django.test import Client
from creation.models import CreationSyncToken, SyncedSession
from creation.reports import upsert_session_report_in_transaction
from creation.services import generate_passcode, generate_sync_token, set_session_passcode

FIXTURE_PATH = os.environ["CEILF6_REPORT_FIXTURE"]
with open(FIXTURE_PATH, encoding="utf-8") as fh:
    base_report = json.load(fh)

passcode_v1 = generate_passcode()
passcode_v2 = generate_passcode()
raw_tok, tok_hash, tok_prefix = generate_sync_token()
CreationSyncToken.objects.create(name="t", token_hash=tok_hash, token_prefix=tok_prefix, is_active=True)

sess = SyncedSession.objects.create(
    slug="harness-study",
    title="Synthetic Study",
    source_tool="agy",
    source_session_id="sess-cons-1",
    is_published=True,
    is_listed=True,
    requires_passcode=True,
)
set_session_passcode(sess, raw_passcode=passcode_v1)

rev1_report = dict(base_report)
rev1_report["generatedAt"] = "2026-01-15T10:00:00Z"
upsert_session_report_in_transaction(
    slug="harness-study",
    envelope={
        "sourceTool": "agy",
        "sourceSessionId": "sess-cons-1",
        "expectedGeneration": sess.generation,
        "expectedDeleteEpoch": 0,
        "reportRevision": 1,
        "report": rev1_report,
    },
)
gen_hex = sess.generation
connections.close_all()

reader_client = Client(enforce_csrf_checks=False, HTTP_HOST="127.0.0.1")
unlock_res = reader_client.post(
    "/api/creation/sessions/harness-study/unlock/",
    data=json.dumps({"passcode": passcode_v1}),
    content_type="application/json",
)
assert unlock_res.status_code == 200
connections.close_all()

reader_paused = threading.Event()
release_reader = threading.Event()
writer_go = threading.Event()
writer_began = threading.Event()
state = {
    "paused_sql": None,
    "reader_status": None,
    "reader_payload": None,
    "reader_error": None,
    "writer_began": False,
    "writer_begin_returned": False,
    "writer_done": False,
    "writer_error": None,
}

def reader_wrapper(execute, sql, params, many, context):
    if '"creation_syncedsessionreport"' in sql:
        state["paused_sql"] = sql
        reader_paused.set()
        release_reader.wait(timeout=30)
    return execute(sql, params, many, context)

def writer_wrapper(execute, sql, params, many, context):
    if sql.strip().upper().startswith("BEGIN"):
        state["writer_began"] = True
        writer_began.set()
        res = execute(sql, params, many, context)
        state["writer_begin_returned"] = True
        return res
    return execute(sql, params, many, context)

def run_reader():
    try:
        conn = connections["default"]
        with conn.execute_wrapper(reader_wrapper):
            res = reader_client.get("/api/creation/sessions/harness-study/report/")
        state["reader_status"] = res.status_code
        state["reader_payload"] = res.json()
    except BaseException as exc:
        state["reader_error"] = repr(exc)
    finally:
        connections.close_all()

def run_writer():
    try:
        writer_go.wait(timeout=30)
        conn = connections["default"]
        with conn.execute_wrapper(writer_wrapper):
            s_obj = SyncedSession.objects.get(slug="harness-study")
            set_session_passcode(s_obj, raw_passcode=passcode_v2)
            rev2_report = dict(base_report)
            rev2_report["generatedAt"] = "2026-01-16T10:00:00Z"
            upsert_session_report_in_transaction(
                slug="harness-study",
                envelope={
                    "sourceTool": "agy",
                    "sourceSessionId": "sess-cons-1",
                    "expectedGeneration": gen_hex,
                    "expectedDeleteEpoch": 0,
                    "reportRevision": 2,
                    "report": rev2_report,
                },
            )
    except BaseException as exc:
        state["writer_error"] = repr(exc)
    finally:
        state["writer_done"] = True
        connections.close_all()

rt = threading.Thread(target=run_reader)
wt = threading.Thread(target=run_writer)
rt.start()
wt.start()
paused = reader_paused.wait(timeout=30)
writer_go.set()
began = writer_began.wait(timeout=30)
wt.join(timeout=1.0)
state["reader_paused"] = paused
state["writer_began_event"] = began
state["writer_blocked"] = wt.is_alive()
state["writer_begin_returned_at_check"] = state["writer_begin_returned"]
state["writer_done_at_check"] = state["writer_done"]
release_reader.set()
rt.join(timeout=30)
wt.join(timeout=30)

after_res = reader_client.get("/api/creation/sessions/harness-study/report/")
state["after_status"] = after_res.status_code
state["after_payload"] = after_res.json()
connections.close_all()
print(json.dumps(state))
"""


class StudyReportSchemaAndDecoderTests(TestCase):
    def test_shared_synthetic_fixture_passes_validation(self) -> None:
        raw = load_synthetic_report()
        normalized = validate_and_normalize_report_payload(raw)
        self.assertEqual(normalized["schemaVersion"], 1)
        self.assertEqual(normalized["computeUnit"], "ComputeUnits")
        self.assertEqual(len(normalized["cells"]), 8)

    def test_schema_rejects_boundary_violations(self) -> None:
        base = load_synthetic_report()

        # 1. Unknown top-level key
        bad_extra = copy.deepcopy(base)
        bad_extra["extraKey"] = 1
        with self.assertRaises(SyncRejectError) as ctx:
            validate_and_normalize_report_payload(bad_extra)
        self.assertEqual(ctx.exception.code, "invalid_report_schema")

        # 2. Non-positive compute (breaks log10 axis)
        bad_comp = copy.deepcopy(base)
        bad_comp["cells"][0]["compute"] = 0
        with self.assertRaises(SyncRejectError):
            validate_and_normalize_report_payload(bad_comp)

        # 3. Illegal control character
        bad_ctrl = copy.deepcopy(base)
        bad_ctrl["overview"]["title"] = "Bad\x00Title"
        with self.assertRaises(SyncRejectError):
            validate_and_normalize_report_payload(bad_ctrl)

        # 4. Invalid calendar date (2026-02-30)
        bad_date = copy.deepcopy(base)
        bad_date["milestones"][0]["date"] = "2026-02-30"
        with self.assertRaises(SyncRejectError):
            validate_and_normalize_report_payload(bad_date)

        # 5. Zone order inversion (fromScaleId > toScaleId)
        bad_zone = copy.deepcopy(base)
        bad_zone["zones"][0]["fromScaleId"] = "Scale-S3"
        bad_zone["zones"][0]["toScaleId"] = "Scale-S1"
        with self.assertRaises(SyncRejectError):
            validate_and_normalize_report_payload(bad_zone)

        # 6. Mismatched comparisonGroups row width
        bad_cg = copy.deepcopy(base)
        bad_cg["comparisonGroups"][0]["rows"][0]["cells"] = ["only-one"]
        with self.assertRaises(SyncRejectError):
            validate_and_normalize_report_payload(bad_cg)

    def test_wire_decoder_enforces_size_gzip_bomb_and_encoding_guards(self) -> None:
        # Oversized wire body (> 60 KiB)
        with self.assertRaises(SyncRejectError) as ctx1:
            decode_report_request_body(b"{" + b" " * MAX_REPORT_WIRE_BYTES + b"}")
        self.assertEqual(ctx1.exception.status, 413)

        # Gzip bomb: < 5 KiB wire decompressing to > 300 KiB
        bomb_json = ('{"a":"' + ("x" * 300_000) + '"}').encode("utf-8")
        compressed_bomb = gzip.compress(bomb_json, compresslevel=9)
        self.assertLess(len(compressed_bomb), MAX_REPORT_WIRE_BYTES)
        with self.assertRaises(SyncRejectError) as ctx2:
            decode_report_request_body(compressed_bomb, "gzip")
        self.assertEqual(ctx2.exception.status, 413)

        # Corrupt gzip
        with self.assertRaises(SyncRejectError) as ctx3:
            decode_report_request_body(b"\x1f\x8b\x08\x00corrupt", "gzip")
        self.assertEqual(ctx3.exception.status, 400)

        # Unsupported encoding
        with self.assertRaises(SyncRejectError) as ctx4:
            decode_report_request_body(b"{}", "br")
        self.assertEqual(ctx4.exception.status, 415)

        # NaN constant rejected
        with self.assertRaises(SyncRejectError) as ctx5:
            decode_report_request_body(b'{"x": NaN}')
        self.assertEqual(ctx5.exception.status, 400)


class StudyReportEndpointsAndLifecycleTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.raw_token, token_hash, prefix = generate_sync_token()
        self.sync_token = CreationSyncToken.objects.create(
            name="report-ci-token",
            token_hash=token_hash,
            token_prefix=prefix,
            is_active=True,
        )
        self.passcode = generate_passcode()
        self.session = SyncedSession.objects.create(
            slug="harness-study",
            title="Synthetic Study Session",
            subtitle="",
            source_tool="agy",
            source_session_id="00000000-0000-0000-0000-000000000010",
            is_published=True,
            is_listed=True,
            requires_passcode=True,
            last_heartbeat_at=timezone.now(),
        )
        set_session_passcode(self.session, raw_passcode=self.passcode)
        self.report_fixture = load_synthetic_report()

    def _make_verified_user(
        self,
        username: str,
        email: str,
        *,
        is_superuser: bool = False,
    ) -> User:
        user = User.objects.create_user(
            username,
            email,
            gen_test_credential(),
            display_name=username,
            is_superuser=is_superuser,
            is_staff=is_superuser,
        )
        EmailAddress.objects.create(
            user=user, email=user.email, verified=True, primary=True
        )
        return user

    def _make_envelope(
        self,
        *,
        revision: int = 1,
        generation: str | None = None,
        delete_epoch: int = 0,
        source_tool: str = "agy",
        source_id: str = "00000000-0000-0000-0000-000000000010",
    ) -> dict[str, Any]:
        return {
            "sourceTool": source_tool,
            "sourceSessionId": source_id,
            "expectedGeneration": (
                generation if generation is not None else self.session.generation
            ),
            "expectedDeleteEpoch": delete_epoch,
            "reportRevision": revision,
            "report": self.report_fixture,
        }

    def test_csrf_enforced_bearer_upload_and_cookie_auth_rejection(self) -> None:
        csrf_client = Client(enforce_csrf_checks=True)

        # 1. Source-bound meta query works with Bearer and no CSRF token
        meta_res = csrf_client.get(
            "/api/creation/sessions/harness-study/report/meta/"
            "?source_tool=agy&source_session_id=00000000-0000-0000-0000-000000000010",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(meta_res.status_code, 200)
        meta = meta_res.json()
        self.assertEqual(meta["generation"], self.session.generation)
        self.assertEqual(meta["reportRevision"], 0)
        self.assertEqual(meta["deleteEpoch"], 0)
        self.assertNotIn("sourceSessionId", meta)

        # Mismatched source rejected with 409 source_mismatch without disclosing sourceSessionId
        bad_meta = csrf_client.get(
            "/api/creation/sessions/harness-study/report/meta/"
            "?source_tool=agy&source_session_id=wrong-source",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(bad_meta.status_code, 409)
        self.assertEqual(bad_meta.json()["error"], "source_mismatch")

        # 2. Gzip Bearer POST succeeds without CSRF headers/cookies
        gz_body = gzip.compress(
            json.dumps(self._make_envelope(revision=1)).encode("utf-8")
        )
        post_res = csrf_client.post(
            "/api/creation/sessions/harness-study/report/",
            data=gz_body,
            content_type="application/json",
            HTTP_CONTENT_ENCODING="gzip",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(post_res.status_code, 200, msg=post_res.content)
        self.assertEqual(post_res.json()["reportRevision"], 1)

        # 3. Superuser session cookie + CSRF token WITHOUT Bearer token MUST fail with 401
        owner = self._make_verified_user("owner1", "owner1@example.com", is_superuser=True)
        csrf_client.force_login(owner)
        me_res = csrf_client.get("/api/me/")
        csrf_tok = me_res.json().get("csrfToken", "")
        cookie_post = csrf_client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(self._make_envelope(revision=2)),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf_tok,
        )
        self.assertEqual(cookie_post.status_code, 401)

        # 4. Visitor unlock endpoint STILL enforces CSRF when token missing
        anon_csrf = Client(enforce_csrf_checks=True)
        unlock_no_csrf = anon_csrf.post(
            "/api/creation/sessions/harness-study/unlock/",
            data=json.dumps({"passcode": self.passcode}),
            content_type="application/json",
        )
        self.assertEqual(unlock_no_csrf.status_code, 403)

    def test_visitor_access_matrix_and_dual_endpoint_passcode_sharing(self) -> None:
        # Upload report rev=1
        self.client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(self._make_envelope(revision=1)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )

        # 1. Anonymous locked: 200, no-store, unlocked=False, report=None, reportMeta=None
        anon_res = self.client.get("/api/creation/sessions/harness-study/report/")
        self.assertEqual(anon_res.status_code, 200)
        self.assertIn("no-store", anon_res["Cache-Control"])
        anon_data = anon_res.json()
        self.assertFalse(anon_data["session"]["unlocked"])
        self.assertIsNone(anon_data["report"])
        self.assertIsNone(anon_data["reportMeta"])
        self.assertNotIn("generation", anon_data["session"])

        # 2. Unlocking via /unlock/ sets cookie that unlocks BOTH /sessions/<slug>/ AND /report/
        unlock_res = self.client.post(
            "/api/creation/sessions/harness-study/unlock/",
            data=json.dumps({"passcode": self.passcode}),
            content_type="application/json",
        )
        self.assertEqual(unlock_res.status_code, 200)
        unlocked_rep = self.client.get("/api/creation/sessions/harness-study/report/")
        self.assertEqual(unlocked_rep.status_code, 200)
        rep_json = unlocked_rep.json()
        self.assertTrue(rep_json["session"]["unlocked"])
        self.assertEqual(rep_json["session"]["unlockMethod"], "cookie_passcode")
        self.assertEqual(rep_json["report"]["schemaVersion"], 1)
        self.assertEqual(rep_json["reportMeta"]["reportRevision"], 1)
        self.assertEqual(rep_json["reportMeta"]["generation"], self.session.generation)

        # 3. Logged-in ungranted user carrying residual anonymous unlock cookie gets locked & cookie cleared
        ungranted = self._make_verified_user("ungranted", "ungranted@example.com")
        ungranted_client = Client()
        ungranted_client.cookies[UNLOCK_COOKIE_NAME] = self.client.cookies[
            UNLOCK_COOKIE_NAME
        ].value
        ungranted_client.force_login(ungranted)
        ug_res = ungranted_client.get("/api/creation/sessions/harness-study/report/")
        self.assertEqual(ug_res.status_code, 200)
        self.assertFalse(ug_res.json()["session"]["unlocked"])
        self.assertIsNone(ug_res.json()["report"])
        self.assertEqual(ug_res.cookies[UNLOCK_COOKIE_NAME]["max-age"], 0)

        # 4. Redeeming passcode while logged in (`account_passcode`) grants report access
        redeem_res = ungranted_client.post(
            "/api/creation/sessions/harness-study/unlock/",
            data=json.dumps({"passcode": self.passcode}),
            content_type="application/json",
        )
        self.assertEqual(redeem_res.status_code, 200)
        acct_res = ungranted_client.get("/api/creation/sessions/harness-study/report/")
        self.assertTrue(acct_res.json()["session"]["unlocked"])
        self.assertEqual(acct_res.json()["session"]["unlockMethod"], "account_passcode")
        self.assertIsNotNone(acct_res.json()["report"])

        # 5. Passcode rotation immediately re-locks cookie_passcode AND account_passcode
        new_passcode = generate_passcode()
        set_session_passcode(self.session, raw_passcode=new_passcode)
        self.assertFalse(
            self.client.get("/api/creation/sessions/harness-study/report/").json()[
                "session"
            ]["unlocked"]
        )
        self.assertFalse(
            ungranted_client.get("/api/creation/sessions/harness-study/report/").json()[
                "session"
            ]["unlocked"]
        )

        # 6. Grant-only protected session (`passcode_hash=""`) serves report to permanent_grant & view perm
        SyncedSession.objects.filter(pk=self.session.pk).update(passcode_hash="")
        granted_user = self._make_verified_user("granted", "granted@example.com")
        SyncedSessionAccess.objects.create(
            session=self.session, user=granted_user, is_permanent=True
        )
        grant_client = Client()
        grant_client.force_login(granted_user)
        gr_res = grant_client.get("/api/creation/sessions/harness-study/report/")
        self.assertTrue(gr_res.json()["session"]["unlocked"])
        self.assertEqual(gr_res.json()["session"]["unlockMethod"], "permanent_grant")
        self.assertIsNotNone(gr_res.json()["report"])

        perm_user = self._make_verified_user("permviewer", "perm@example.com")
        view_perm = Permission.objects.get(codename="view_syncedsession")
        perm_user.user_permissions.add(view_perm)
        perm_client = Client()
        perm_client.force_login(perm_user)
        pm_res = perm_client.get("/api/creation/sessions/harness-study/report/")
        self.assertTrue(pm_res.json()["session"]["unlocked"])
        self.assertEqual(pm_res.json()["session"]["unlockMethod"], "owner")
        self.assertIsNotNone(pm_res.json()["report"])

        # 7. Unpublishing (`is_published=False`) returns 404 to permanent_grant, 200 to owner/view_perm
        SyncedSession.objects.filter(pk=self.session.pk).update(is_published=False)
        self.assertEqual(
            grant_client.get("/api/creation/sessions/harness-study/report/").status_code,
            404,
        )
        self.assertEqual(
            perm_client.get("/api/creation/sessions/harness-study/report/").status_code,
            200,
        )

        # 8. Raw SQL bypass to requires_passcode=False keeps session.unlocked=True parity but suppresses report
        SyncedSession.objects.filter(pk=self.session.pk).update(
            is_published=True, requires_passcode=False
        )
        pub_res = Client().get("/api/creation/sessions/harness-study/report/").json()
        self.assertTrue(pub_res["session"]["unlocked"])
        self.assertIsNone(pub_res["report"])
        self.assertIsNone(pub_res["reportMeta"])

    def test_delete_epoch_cas_public_toggle_tombstone_and_replace_session_guards(
        self,
    ) -> None:
        # 1. Upload rev=10
        r10 = self.client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(self._make_envelope(revision=10, delete_epoch=0)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(r10.status_code, 200)

        # 2. Active report blocks CLI `--public` AND Django Admin (`clear_passcode` or unchecking `requires_passcode`)
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "upsert-session",
                "--slug",
                "harness-study",
                "--public",
                stdout=StringIO(),
            )
        admin_form_uncheck = SyncedSessionAdminForm(
            data={
                "slug": "harness-study",
                "title": "Synthetic Study Session",
                "source_tool": "agy",
                "source_session_id": "00000000-0000-0000-0000-000000000010",
                "reported_state": "idle",
                "agent_count": 0,
                "running_tasks_json": "[]",
                "omitted_task_count": 0,
                "sort_order": 0,
                "is_published": True,
                "is_listed": True,
                "requires_passcode": False,
            },
            instance=self.session,
        )
        self.assertFalse(admin_form_uncheck.is_valid())

        # 3. `delete-report` increments delete_epoch (0 -> 1) and preserves revision floor (10)
        call_command(
            "creation_admin",
            "delete-report",
            "--slug",
            "harness-study",
            stdout=StringIO(),
        )

        # Pre-withdrawal prepared rev=11 (expectedDeleteEpoch=0) MUST fail with 409 report_withdrawn_conflict!
        stale_epoch_r11 = self.client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(self._make_envelope(revision=11, delete_epoch=0)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(stale_epoch_r11.status_code, 409)
        self.assertEqual(stale_epoch_r11.json()["error"], "report_withdrawn_conflict")
        self.assertEqual(stale_epoch_r11.json()["currentDeleteEpoch"], 1)

        # 4. Toggle `--public` -> `--generate-passcode`: tombstone survives! Replay rev=10 (even with epoch=1) MUST fail 409!
        call_command(
            "creation_admin",
            "upsert-session",
            "--slug",
            "harness-study",
            "--public",
            stdout=StringIO(),
        )
        # Public session rejects upload with 409 public_session_report_forbidden
        pub_post = self.client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(self._make_envelope(revision=11, delete_epoch=1)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(pub_post.status_code, 409)
        self.assertEqual(pub_post.json()["error"], "public_session_report_forbidden")

        call_command(
            "creation_admin",
            "upsert-session",
            "--slug",
            "harness-study",
            "--generate-passcode",
            stdout=StringIO(),
            stderr=StringIO(),
        )
        replay_r10 = self.client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(self._make_envelope(revision=10, delete_epoch=1)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(replay_r10.status_code, 409)
        self.assertEqual(replay_r10.json()["error"], "stale_report_revision")

        # Fresh rev=11 with expectedDeleteEpoch=1 succeeds!
        fresh_r11 = self.client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(self._make_envelope(revision=11, delete_epoch=1)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(fresh_r11.status_code, 200)

        # 5. Same-source `replace-session` creates new generation; old generation rejected on both HTTP and CLI
        old_gen = self.session.generation
        call_command(
            "creation_admin",
            "replace-session",
            "--slug",
            "harness-study",
            "--source-tool",
            "agy",
            "--source-id",
            "00000000-0000-0000-0000-000000000010",
            "--generate-passcode",
            "--confirm-replace",
            stdout=StringIO(),
            stderr=StringIO(),
        )
        replaced = SyncedSession.objects.get(slug="harness-study")
        self.assertNotEqual(replaced.generation, old_gen)

        old_gen_http = self.client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(
                self._make_envelope(revision=1, generation=old_gen, delete_epoch=0)
            ),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(old_gen_http.status_code, 409)
        self.assertEqual(old_gen_http.json()["error"], "generation_mismatch")

        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "upsert-report",
                "--slug",
                "harness-study",
                "--file",
                str(SHARED_FIXTURE_PATH),
                "--source-tool",
                "agy",
                "--source-id",
                "00000000-0000-0000-0000-000000000010",
                "--expected-generation",
                old_gen,
                "--revision",
                "1",
                stdout=StringIO(),
            )

        # Correct new generation via CLI succeeds!
        call_command(
            "creation_admin",
            "upsert-report",
            "--slug",
            "harness-study",
            "--file",
            str(SHARED_FIXTURE_PATH),
            "--source-tool",
            "agy",
            "--source-id",
            "00000000-0000-0000-0000-000000000010",
            "--expected-generation",
            replaced.generation,
            "--revision",
            "1",
            stdout=StringIO(),
        )
        self.assertTrue(
            SyncedSessionReport.objects.filter(
                session_id=replaced.pk, is_deleted=False, report_revision=1
            ).exists()
        )

    @override_settings(CREATION_ENABLED=False)
    def test_kill_switch_blocks_report_and_meta_endpoints(self) -> None:
        self.assertEqual(
            self.client.get("/api/creation/sessions/harness-study/report/").status_code,
            503,
        )
        self.assertEqual(
            self.client.get(
                "/api/creation/sessions/harness-study/report/meta/"
            ).status_code,
            503,
        )

    def test_method_not_allowed_and_js_safe_integer_revision_bounds(self) -> None:
        put_res = self.client.put("/api/creation/sessions/harness-study/report/")
        self.assertEqual(put_res.status_code, 405)
        self.assertEqual(put_res["Allow"], "GET, POST")

        over_safe = self.client.post(
            "/api/creation/sessions/harness-study/report/",
            data=json.dumps(self._make_envelope(revision=MAX_JS_SAFE_INTEGER + 1)),
            content_type="application/json",
            HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
        )
        self.assertEqual(over_safe.status_code, 400)
        self.assertEqual(over_safe.json()["error"], "invalid_report_revision")

    def test_file_backed_sqlite_snapshot_consistency_during_passcode_rotation_and_report_update(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="ceilf6-rep-cons-") as tmp_dir:
            tmp_path = Path(tmp_dir)
            env = {
                **os.environ,
                "DJANGO_DOTENV_PATH": str(tmp_path / ".env.empty"),
                "DJANGO_DEBUG": "true",
                "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost",
                "DJANGO_SETTINGS_MODULE": "config.settings",
                "SQLITE_PATH": str(tmp_path / "rep-consistency.sqlite3"),
                "DJANGO_CACHE_PATH": str(tmp_path / "cache"),
                "EMAIL_FILE_PATH": str(tmp_path / "mail"),
                "CEILF6_REPORT_FIXTURE": str(SHARED_FIXTURE_PATH),
            }
            run_py = lambda args: subprocess.run(
                [sys.executable, *args],
                cwd=str(SERVER_DIR),
                env=env,
                capture_output=True,
                text=True,
                timeout=180,
                check=False,
            )
            mig = run_py([str(SERVER_DIR / "manage.py"), "migrate", "--noinput"])
            self.assertEqual(mig.returncode, 0, msg=mig.stderr)

            proc = run_py(["-c", _SNAPSHOT_CONSISTENCY_SCRIPT])
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            out = json.loads(proc.stdout.strip().splitlines()[-1])

            self.assertIsNone(out["reader_error"], msg=out)
            self.assertIsNone(out["writer_error"], msg=out)
            self.assertTrue(out["reader_paused"], msg=out)
            self.assertTrue(out["writer_began_event"], msg=out)
            self.assertFalse(out["writer_begin_returned_at_check"], msg=out)
            self.assertTrue(out["writer_blocked"], msg=out)

            # In-flight reader with v1 cookie sees consistent v1 snapshot (revision=1), NEVER rev=2!
            self.assertEqual(out["reader_status"], 200, msg=out)
            self.assertEqual(
                out["reader_payload"]["reportMeta"]["reportRevision"], 1, msg=out
            )
            # Subsequent read with old v1 cookie after rotation + rev=2 commit is immediately locked!
            self.assertEqual(out["after_status"], 200, msg=out)
            self.assertFalse(out["after_payload"]["session"]["unlocked"], msg=out)
            self.assertIsNone(out["after_payload"]["report"], msg=out)

    def test_admin_passcode_conflict_rejection_and_unicode_codepoint_bounds(
        self,
    ) -> None:
        # 1. Unicode 160-code-point title (159 Hanzi + 1 emoji = 160 code points, 161 UTF-16 units) passes backend
        rep_unicode = copy.deepcopy(self.report_fixture)
        rep_unicode["overview"]["title"] = ("测" * 159) + "📊"
        normalized = validate_and_normalize_report_payload(rep_unicode)
        self.assertEqual(len(normalized["overview"]["title"]), 160)

        rep_too_long = copy.deepcopy(self.report_fixture)
        rep_too_long["overview"]["title"] = ("测" * 160) + "📊"
        with self.assertRaises(SyncRejectError):
            validate_and_normalize_report_payload(rep_too_long)

        # 2. Protected session WITHOUT active report: filling `new_passcode` while unchecking `requires_passcode`
        #    MUST fail Admin form & HTTP POST save without turning public or altering `passcode_version`/`passcode_hash`!
        admin_user = self._make_verified_user(
            "admin_guard",
            "admin_guard@example.com",
            is_superuser=True,
        )
        self.client.force_login(admin_user)
        orig_hash = self.session.passcode_hash
        orig_version = self.session.passcode_version
        self.assertTrue(self.session.requires_passcode)

        change_url = f"/admin/creation/syncedsession/{self.session.pk}/change/"
        res_conflict = self.client.post(
            change_url,
            data={
                "title": "Synthetic Study Session",
                "subtitle": "",
                "workspace_label": "",
                "git_branch": "main",
                "active_model": "",
                "reported_state": "idle",
                "agent_count": "0",
                "running_tasks_json": "[]",
                "omitted_task_count": "0",
                "sort_order": "0",
                "is_published": "on",
                "is_listed": "on",
                # `requires_passcode` omitted -> False in HTML checkbox submission!
                "new_passcode": generate_passcode(),
                "_save": "Save",
            },
        )
        self.assertEqual(res_conflict.status_code, 200)  # Re-renders form with error, no 302 redirect!
        self.session.refresh_from_db()
        self.assertTrue(self.session.requires_passcode)
        self.assertEqual(self.session.passcode_version, orig_version)
        self.assertEqual(self.session.passcode_hash, orig_hash)

        # 3. Public session toggled to `requires_passcode=True` without `new_passcode` MUST also be rejected
        pub_sess = SyncedSession.objects.create(
            slug="pub-guard-demo",
            title="Public Session",
            subtitle="",
            source_tool="agy",
            source_session_id="00000000-0000-0000-0000-000000000099",
            is_published=True,
            is_listed=True,
            requires_passcode=False,
            passcode_hash="",
        )
        pub_form = SyncedSessionAdminForm(
            data={
                "slug": "pub-guard-demo",
                "title": "Public Session",
                "source_tool": "agy",
                "source_session_id": "00000000-0000-0000-0000-000000000099",
                "reported_state": "idle",
                "agent_count": 0,
                "running_tasks_json": "[]",
                "omitted_task_count": 0,
                "sort_order": 0,
                "is_published": True,
                "is_listed": True,
                "requires_passcode": True,
            },
            instance=pub_sess,
        )
        self.assertFalse(pub_form.is_valid())

        # 4. Grant-only protected session (`requires_passcode=True, passcode_hash=""`, as auto-created by sync daemon)
        #    MUST be editable in Admin (e.g., updating title/is_published) without requiring a new passcode!
        grant_only = SyncedSession.objects.create(
            slug="grant-only-demo",
            title="Auto Created Daemon Session",
            subtitle="",
            source_tool="agy",
            source_session_id="00000000-0000-0000-0000-000000000088",
            is_published=False,
            is_listed=False,
            requires_passcode=True,
            passcode_hash="",
        )
        orig_grant_ver = grant_only.passcode_version
        res_grant_edit = self.client.post(
            f"/admin/creation/syncedsession/{grant_only.pk}/change/",
            data={
                "title": "Published Grant-Only Session",
                "subtitle": "仅授权账号可读",
                "workspace_label": "",
                "git_branch": "main",
                "active_model": "",
                "reported_state": "idle",
                "agent_count": "0",
                "running_tasks_json": "[]",
                "omitted_task_count": "0",
                "sort_order": "2",
                "is_published": "on",
                "is_listed": "on",
                "requires_passcode": "on",
                "new_passcode": "",
                "_save": "Save",
            },
        )
        self.assertEqual(res_grant_edit.status_code, 302)
        grant_only.refresh_from_db()
        self.assertEqual(grant_only.title, "Published Grant-Only Session")
        self.assertTrue(grant_only.is_published)
        self.assertTrue(grant_only.requires_passcode)
        self.assertEqual(grant_only.passcode_hash, "")
        self.assertEqual(grant_only.passcode_version, orig_grant_ver)

        # 5. Huge integers (`10**309`) in compute / values / stdDevs / scores / minDomain return 400 invalid_report_schema (no 500 OverflowError!)
        huge = 10**309
        for mutator in (
            lambda r: r["cells"][0].__setitem__("compute", huge),
            lambda r: r["cells"][0]["values"].__setitem__("Metric-M1", huge),
            lambda r: r["cells"][0]["stdDevs"].__setitem__("Metric-M1", huge),
            lambda r: r["qualityAudit"]["rows"][0]["scores"].__setitem__("dim_a", huge),
            lambda r: r["metrics"][0].__setitem__("maxDomain", huge),
        ):
            bad_rep = copy.deepcopy(self.report_fixture)
            mutator(bad_rep)
            env = self._make_envelope(revision=1)
            env["report"] = bad_rep
            res_huge = self.client.post(
                "/api/creation/sessions/harness-study/report/",
                data=json.dumps(env),
                content_type="application/json",
                HTTP_AUTHORIZATION=f"Bearer {self.raw_token}",
            )
            self.assertEqual(res_huge.status_code, 400)
            self.assertEqual(res_huge.json()["error"], "invalid_report_schema")
