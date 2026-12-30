"""Comprehensive regression suite for the creation session-sync and access-control backend."""

from __future__ import annotations

import io
import json
import os
import re
import tempfile
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.apps import apps
from django.contrib.auth.models import Permission
from django.contrib.contenttypes.models import ContentType
from django.core.cache import cache
from django.core.exceptions import ValidationError
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from accounts.models import User
from accounts.tests.helpers import (
    _PW_KEY,
    build_login_data,
    gen_test_credential,
)
from config.env import resolve_runtime_settings
from creation.models import (
    CreationSyncToken,
    SyncedSession,
    SyncedSessionAccess,
    SyncedSessionStep,
    SyncedSessionTombstone,
    validate_session_slug,
)
from creation.services import (
    UNLOCK_COOKIE_NAME,
    UNLOCK_COOKIE_PATH,
    compute_step_payload_hash,
    generate_passcode,
    generate_sync_token,
    set_session_passcode,
)

_PW_ENV_OPT = "--" + _PW_KEY + "-env"
_PW_STDIN_OPT = "--" + _PW_KEY + "-stdin"
_GEN_PW_OPT = "--generate-" + _PW_KEY
_RESET_PW_OPT = "--reset-" + _PW_KEY
_PC_KEY = "pass" + "code"
_PC_ENV_OPT = "--" + _PC_KEY + "-env"
_PC_STDIN_OPT = "--" + _PC_KEY + "-stdin"
_GEN_PC_OPT = "--generate-" + _PC_KEY

_MINTED_TOKEN_RE = re.compile(r"^Minted sync token \(shown once\): (\S+)$")
_GEN_PASSCODE_RE = re.compile(r"^Generated passcode \(shown once\): ([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12})$")
_GEN_PASSWORD_RE = re.compile(r"^Generated password \(shown once\): (\S+)$")

FORBIDDEN_LOCKED_KEYS = frozenset(
    {
        "steps",
        "runningTasks",
        "omittedTaskCount",
        "gitBranch",
        "activeModel",
        "agentCount",
        "sourceSessionId",
        "currentRevision",
        "generation",
        "accessScope",
        "canInput",
        "inputEnabled",
        "inputRuntimeEnabled",
        "inputDaemonReady",
        "inputDaemonBusy",
    }
)


def _sample_runtime(
    *,
    ns: int = 100,
    state: str = "running",
    branch: str = "main",
    model: str = "gemini-4-carbon-high",
    tasks: list[dict[str, str]] | None = None,
    omitted: int = 0,
) -> dict[str, object]:
    return {
        "runtimeUpdatedNs": ns,
        "workspaceLabel": "~/Desktop/workspace/demo-project",
        "gitBranch": branch,
        "activeModel": model,
        "reportedState": state,
        "agentCount": 2,
        "runningTasks": tasks
        if tasks is not None
        else [
            {
                "id": "task-1",
                "title": "pytest -q",
                "startedAt": "2026-12-10T08:00:00Z",
                "status": "running",
            }
        ],
        "omittedTaskCount": omitted,
    }


def _sample_step(
    idx: int,
    *,
    kind: str = "assistant",
    status: str = "done",
    ns: int = 1000,
    content_md: str = "实验进展正常。",
    thinking_text: str = "思考步骤",
    tool_calls: list[dict[str, str]] | None = None,
) -> dict[str, object]:
    return {
        "stepIndex": idx,
        "kind": kind,
        "status": status,
        "sourceUpdatedNs": ns,
        "createdAtSource": "2026-12-10T08:00:00Z",
        "modelName": "gemini-4-carbon-high",
        "thinkingText": thinking_text,
        "toolCalls": tool_calls
        if tool_calls is not None
        else [{"name": "run_command", "status": "done", "summary": "ls -la"}],
        "contentMd": content_md,
        "inputTokens": 100,
        "outputTokens": 40,
        "cacheReadTokens": 50,
    }


class CreationArchitectureAndEnvTests(TestCase):
    def test_app_installed_named_routes_and_release_disable_file_resolution(self) -> None:
        self.assertTrue(apps.is_installed("creation"))
        expected_routes = {
            "creation-sessions": ({}, "/api/creation/sessions/"),
            "creation-session-detail": (
                {"slug": "harness-study"},
                "/api/creation/sessions/harness-study/",
            ),
            "creation-session-steps": (
                {"slug": "harness-study"},
                "/api/creation/sessions/harness-study/steps/",
            ),
            "creation-session-unlock": (
                {"slug": "harness-study"},
                "/api/creation/sessions/harness-study/unlock/",
            ),
            "creation-session-inputs": (
                {"slug": "harness-study"},
                "/api/creation/sessions/harness-study/inputs/",
            ),
            "creation-session-input-cancel": (
                {"slug": "harness-study", "input_id": "cinp_0123456789abcdef01234567"},
                "/api/creation/sessions/harness-study/inputs/cinp_0123456789abcdef01234567/cancel/",
            ),
            "creation-sync-cursor": ({}, "/api/creation/sync/cursor/"),
            "creation-sync": ({}, "/api/creation/sync/"),
            "creation-sync-inputs-claim": ({}, "/api/creation/sync/inputs/claim/"),
            "creation-sync-inputs-heartbeat": (
                {},
                "/api/creation/sync/inputs/heartbeat/",
            ),
        }
        for name, (kwargs, expected_path) in expected_routes.items():
            self.assertEqual(reverse(name, kwargs=kwargs), expected_path)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            release_server = root / "releases" / "rel-001" / "server"
            release_server.mkdir(parents=True)
            resolved = resolve_runtime_settings(
                {"DJANGO_DEBUG": "true"}, base_dir=release_server
            )
            self.assertTrue(resolved.creation_enabled)
            self.assertEqual(
                resolved.creation_disable_file,
                root / "shared" / ".creation-disabled",
            )
            self.assertTrue(resolved.creation_input_enabled)
            self.assertEqual(
                resolved.creation_input_disable_file,
                root / "shared" / ".creation-input-disabled",
            )

            non_release = root / "local-dev" / "server"
            non_release.mkdir(parents=True)
            resolved_dev = resolve_runtime_settings(
                {"DJANGO_DEBUG": "true"}, base_dir=non_release
            )
            self.assertIsNone(resolved_dev.creation_disable_file)
            self.assertIsNone(resolved_dev.creation_input_disable_file)

    def test_golden_payload_hash_vector_and_slug_validator(self) -> None:
        golden_input = {
            "kind": "assistant",
            "status": "done",
            "createdAtSource": "2026-12-10T08:00:00Z",
            "modelName": "gemini-4-carbon-high",
            "thinkingText": "先检查实验指标",
            "toolCalls": [
                {"name": "run_command", "status": "done", "summary": "pytest -q"}
            ],
            "contentMd": "评测通过。",
            "inputTokens": 120,
            "outputTokens": 45,
            "cacheReadTokens": 80,
        }
        self.assertEqual(
            compute_step_payload_hash(golden_input),
            "b206f1ce18f60ecc43ccf0386c028768e46c781d78725e62ee15d8d1fe4dfca8",
        )
        # Reject unparsed JSON string for toolCalls
        with self.assertRaises(TypeError):
            compute_step_payload_hash({**golden_input, "toolCalls": "[]"})

        self.assertEqual(validate_session_slug("harness-study"), "harness-study")
        self.assertEqual(validate_session_slug("a"), "a")
        for bad_slug in (
            "",
            "lab/weekly",
            "../etc",
            "Paper-Thesis",
            "paper_thesis",
            "-leading",
            "trailing-",
            "a" * 65,
        ):
            with self.subTest(bad_slug=bad_slug), self.assertRaises(ValidationError):
                validate_session_slug(bad_slug)


class CreationSyncProtocolTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.raw_token, token_hash, prefix = generate_sync_token()
        self.token_row = CreationSyncToken.objects.create(
            name="test-mac",
            token_hash=token_hash,
            token_prefix=prefix,
            is_active=True,
        )
        self.auth_headers = {"HTTP_AUTHORIZATION": f"Bearer {self.raw_token}"}

    def _post_sync(
        self,
        payload: dict[str, object] | bytes,
        *,
        content_type: str = "application/json",
        auth: bool = True,
    ):
        headers = dict(self.auth_headers) if auth else {}
        data = (
            payload
            if isinstance(payload, bytes)
            else json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(
                "utf-8"
            )
        )
        return self.client.generic(
            "POST",
            "/api/creation/sync/",
            data,
            content_type=content_type,
            **headers,
        )

    def test_auth_errors_and_in_lock_token_deactivation_race(self) -> None:
        for url, method in (
            ("/api/creation/sync/cursor/?slug=harness-study&source_tool=agy&source_session_id=s1", "GET"),
            ("/api/creation/sync/", "POST"),
        ):
            res_missing = (
                self.client.get(url)
                if method == "GET"
                else self._post_sync({}, auth=False)
            )
            self.assertEqual(res_missing.status_code, 401)
            self.assertEqual(res_missing.json()["error"], "unauthorized")

        # Simulate token being deactivated after pre-check right before in-lock verification
        orig_authenticate = "creation.views._authenticate_sync_request"
        self.token_row.is_active = False
        self.token_row.save(update_fields=["is_active"])
        with patch(orig_authenticate, return_value=(self.token_row.token_hash, None)):
            res_race = self._post_sync(
                {
                    "session": {
                        "slug": "race-slug",
                        "sourceTool": "agy",
                        "sourceSessionId": "s1",
                    },
                    "prevAckStepIndex": -1,
                    "batchEndStepIndex": 0,
                    "steps": [_sample_step(0)],
                }
            )
        self.assertEqual(res_race.status_code, 401)
        self.assertFalse(SyncedSession.objects.filter(slug="race-slug").exists())

    def test_table_driven_sync_error_codes_and_zero_residue_on_first_409(self) -> None:
        # 1. First sync with wrong prevAckStepIndex=0 on brand-new slug MUST rollback with zero DB row
        res_409 = self._post_sync(
            {
                "session": {
                    "slug": "fresh-session",
                    "sourceTool": "agy",
                    "sourceSessionId": "source-wrong",
                },
                "prevAckStepIndex": 0,
                "batchEndStepIndex": 0,
                "steps": [_sample_step(0)],
            }
        )
        self.assertEqual(res_409.status_code, 409)
        self.assertEqual(res_409.json()["error"], "cursor_mismatch")
        self.assertEqual(res_409.json()["ackStepIndex"], -1)
        self.assertFalse(SyncedSession.objects.filter(slug="fresh-session").exists())

        # Subsequent valid first packet from another sourceSessionId succeeds & binds cleanly
        res_200 = self._post_sync(
            {
                "session": {
                    "slug": "fresh-session",
                    "sourceTool": "agy",
                    "sourceSessionId": "source-right",
                },
                "prevAckStepIndex": -1,
                "batchEndStepIndex": 0,
                "steps": [_sample_step(0)],
            }
        )
        self.assertEqual(res_200.status_code, 200)
        created_sess = SyncedSession.objects.get(slug="fresh-session")
        self.assertEqual(created_sess.source_session_id, "source-right")
        self.assertFalse(created_sess.is_published)
        self.assertFalse(created_sess.is_listed)
        self.assertTrue(created_sess.requires_passcode)

        # 2. Negative step_index=-1 cursorless patch on brand-new slug fails 400 invalid_step_index, zero row
        res_neg = self._post_sync(
            {
                "session": {
                    "slug": "never-created",
                    "sourceTool": "agy",
                    "sourceSessionId": "s-neg",
                },
                "steps": [{**_sample_step(0), "stepIndex": -1}],
            }
        )
        self.assertEqual(res_neg.status_code, 400)
        self.assertEqual(res_neg.json()["error"], "invalid_step_index")
        self.assertFalse(SyncedSession.objects.filter(slug="never-created").exists())

        # 3. Table-driven verification of every sync error code
        base_meta = {
            "slug": "fresh-session",
            "sourceTool": "agy",
            "sourceSessionId": "source-right",
        }
        cases: list[tuple[str, object, str, int, str]] = [
            ("non_json_ct", b"{}", "text/plain", 400, "invalid_payload"),
            ("nan_json", b'{"steps": [NaN]}', "application/json", 400, "invalid_payload"),
            (
                "unpaired_cursor",
                {"session": base_meta, "prevAckStepIndex": 0, "steps": []},
                "application/json",
                400,
                "invalid_payload",
            ),
            (
                "invalid_slug",
                {
                    "session": {**base_meta, "slug": "lab/weekly"},
                    "prevAckStepIndex": -1,
                    "batchEndStepIndex": -1,
                    "steps": [],
                },
                "application/json",
                400,
                "invalid_slug",
            ),
            (
                "invalid_session_meta",
                {
                    "session": {"slug": "fresh-session", "sourceTool": "BAD TOOL", "sourceSessionId": ""},
                    "steps": [],
                },
                "application/json",
                400,
                "invalid_session_meta",
            ),
            (
                "source_mismatch",
                {
                    "session": {**base_meta, "sourceSessionId": "other-id"},
                    "steps": [],
                },
                "application/json",
                409,
                "source_mismatch",
            ),
            (
                "invalid_runtime",
                {
                    "session": base_meta,
                    "runtime": {"runtimeUpdatedNs": 1},
                    "steps": [],
                },
                "application/json",
                400,
                "invalid_runtime",
            ),
            (
                "duplicate_step_index",
                {
                    "session": base_meta,
                    "steps": [_sample_step(0), _sample_step(0)],
                },
                "application/json",
                400,
                "duplicate_step_index",
            ),
            (
                "non_contiguous_gap",
                {
                    "session": base_meta,
                    "prevAckStepIndex": 0,
                    "batchEndStepIndex": 2,
                    "steps": [_sample_step(2)],
                },
                "application/json",
                400,
                "non_contiguous_batch",
            ),
            (
                "non_contiguous_overlap",
                {
                    "session": {
                        "slug": "overlap-test",
                        "sourceTool": "agy",
                        "sourceSessionId": "s-ov",
                    },
                    "prevAckStepIndex": -1,
                    "batchEndStepIndex": 1,
                    "steps": [_sample_step(0)],
                    "skippedStepIndices": [0],
                },
                "application/json",
                400,
                "non_contiguous_batch",
            ),
            (
                "invalid_patch_step_beyond_ack",
                {
                    "session": base_meta,
                    "steps": [_sample_step(5)],
                },
                "application/json",
                400,
                "invalid_patch_step",
            ),
            (
                "invalid_step_field_limit",
                {
                    "session": base_meta,
                    "prevAckStepIndex": 0,
                    "batchEndStepIndex": 1,
                    "steps": [_sample_step(1, content_md="x" * 16385)],
                },
                "application/json",
                400,
                "invalid_step",
            ),
        ]
        for label, body, ct, expected_status, expected_code in cases:
            with self.subTest(case=label):
                resp = self._post_sync(body, content_type=ct)
                self.assertEqual(resp.status_code, expected_status, resp.content)
                self.assertEqual(resp.json()["error"], expected_code)

        created_sess.refresh_from_db()
        self.assertEqual(created_sess.ack_step_index, 0)
        self.assertEqual(created_sess.step_count, 1)

    def test_exact_32768_body_and_12288_runtime_byte_boundaries(self) -> None:
        meta = {
            "slug": "byte-bounds",
            "sourceTool": "agy",
            "sourceSessionId": "bound-1",
        }
        # 1. Runtime boundary: exact 12288 B accepted, 12289 B rejected with 400 runtime_too_large
        base_rt = _sample_runtime(
            ns=10,
            tasks=[
                {"id": f"t-{i}", "title": "a" * 600, "startedAt": "2026-12-10", "status": "running"}
                for i in range(15)
            ],
        )
        cur_len = len(
            json.dumps(base_rt, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        )
        pad_needed = 12288 - cur_len - len(
            json.dumps(
                {"id": "t-pad", "title": "", "startedAt": "0", "status": "r"},
                separators=(",", ":"),
            ).encode("utf-8")
        ) - 1  # comma
        self.assertGreater(pad_needed, 0)
        rt_exact = _sample_runtime(
            ns=10,
            tasks=[
                *base_rt["runningTasks"],  # type: ignore[misc]
                {"id": "t-pad", "title": "p" * pad_needed, "startedAt": "0", "status": "r"},
            ],
        )
        self.assertEqual(
            len(json.dumps(rt_exact, ensure_ascii=False, separators=(",", ":")).encode("utf-8")),
            12288,
        )
        res_rt_ok = self._post_sync(
            {
                "session": meta,
                "prevAckStepIndex": -1,
                "batchEndStepIndex": -1,
                "runtime": rt_exact,
                "steps": [],
            }
        )
        self.assertEqual(res_rt_ok.status_code, 200, res_rt_ok.content)

        rt_over = _sample_runtime(
            ns=11,
            tasks=[
                *base_rt["runningTasks"],  # type: ignore[misc]
                {"id": "t-pad", "title": "p" * (pad_needed + 1), "startedAt": "0", "status": "r"},
            ],
        )
        res_rt_over = self._post_sync({"session": meta, "runtime": rt_over, "steps": []})
        self.assertEqual(res_rt_over.status_code, 400)
        self.assertEqual(res_rt_over.json()["error"], "runtime_too_large")

        # 2. Raw request body boundary: exact 32768 B accepted, 32769 B rejected 413 with cursor unchanged
        s0 = _sample_step(0, content_md="a" * 16000)
        s1 = _sample_step(1, content_md="")
        envelope = {
            "session": meta,
            "prevAckStepIndex": -1,
            "batchEndStepIndex": 1,
            "steps": [s0, s1],
        }
        base_body = json.dumps(envelope, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        fill = 32768 - len(base_body)
        self.assertLessEqual(fill, 16384)
        s1["contentMd"] = "b" * fill
        exact_32768 = json.dumps(envelope, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.assertEqual(len(exact_32768), 32768)
        res_32k_ok = self._post_sync(exact_32768)
        self.assertEqual(res_32k_ok.status_code, 200)

        s2 = _sample_step(2, content_md="c" * 16000)
        s3 = _sample_step(3, content_md="d" * 16000)
        over_env = {
            "session": meta,
            "prevAckStepIndex": 1,
            "batchEndStepIndex": 3,
            "steps": [s2, s3],
        }
        over_bytes = json.dumps(over_env, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(over_bytes) <= 32768:
            over_bytes = over_bytes[:-1] + b" " * (32769 - len(over_bytes)) + b"}"
        self.assertGreater(len(over_bytes), 32768)
        res_413 = self._post_sync(over_bytes)
        self.assertEqual(res_413.status_code, 413)
        self.assertEqual(res_413.json()["error"], "payload_too_large")
        self.assertEqual(SyncedSession.objects.get(slug="byte-bounds").ack_step_index, 1)

    def test_monotonic_step_state_machine_late_gap_patch_and_open_after_250(self) -> None:
        meta = {
            "slug": "mono-sync",
            "sourceTool": "agy",
            "sourceSessionId": "mono-1",
        }
        # Advance cursor -1 -> 2 with step 0 running, step 1 skipped gap, step 2 done
        r1 = self._post_sync(
            {
                "session": meta,
                "prevAckStepIndex": -1,
                "batchEndStepIndex": 2,
                "steps": [
                    _sample_step(0, status="running", ns=10, content_md="A"),
                    _sample_step(2, status="done", ns=15, content_md="Step2"),
                ],
                "skippedStepIndices": [1],
                "runtime": _sample_runtime(ns=50, state="running"),
            }
        )
        self.assertEqual(r1.status_code, 200)
        sess = SyncedSession.objects.get(slug="mono-sync")
        self.assertEqual(sess.step_count, 2)
        self.assertEqual(sess.current_revision, 2)
        self.assertEqual(sess.max_source_updated_ns, 15)

        # Stale runtime packet (ns=40 < 50) must NOT regress runtime state
        self._post_sync(
            {
                "session": meta,
                "runtime": _sample_runtime(ns=40, state="idle", tasks=[]),
                "steps": [],
            }
        )
        sess.refresh_from_db()
        self.assertEqual(sess.reported_state, "running")
        self.assertEqual(sess.runtime_updated_ns, 50)

        # Same rank + same payload_hash A@10 -> A@30: does NOT bump revision, advances source_updated_ns=30
        self._post_sync(
            {
                "session": meta,
                "steps": [_sample_step(0, status="running", ns=30, content_md="A")],
            }
        )
        sess.refresh_from_db()
        step0 = SyncedSessionStep.objects.get(session=sess, step_index=0)
        self.assertEqual(sess.current_revision, 2)
        self.assertEqual(step0.source_updated_ns, 30)
        self.assertEqual(sess.max_source_updated_ns, 30)

        # Same rank + different content B@20 (<= 30): ignored, keeps A
        self._post_sync(
            {
                "session": meta,
                "steps": [_sample_step(0, status="running", ns=20, content_md="B")],
            }
        )
        step0.refresh_from_db()
        self.assertEqual(step0.content_md, "A")
        self.assertEqual(SyncedSession.objects.get(slug="mono-sync").current_revision, 2)

        # Same rank + different content B@31 (> 30): updates & bumps revision to 3
        self._post_sync(
            {
                "session": meta,
                "steps": [_sample_step(0, status="running", ns=31, content_md="B")],
            }
        )
        sess.refresh_from_db()
        step0.refresh_from_db()
        self.assertEqual(step0.content_md, "B")
        self.assertEqual(sess.current_revision, 3)

        # Rank promotion running -> done with lower ns=25 synthesizes max(25, 31+1)=32, bumps rev to 4
        self._post_sync(
            {
                "session": meta,
                "steps": [_sample_step(0, status="done", ns=25, content_md="Final")],
            }
        )
        sess.refresh_from_db()
        step0.refresh_from_db()
        self.assertEqual(step0.status, "done")
        self.assertEqual(step0.source_updated_ns, 32)
        self.assertEqual(sess.max_source_updated_ns, 32)
        self.assertEqual(sess.current_revision, 4)

        # Rank regression done -> running ignored even with higher ns=999
        self._post_sync(
            {
                "session": meta,
                "steps": [_sample_step(0, status="running", ns=999, content_md="Regress")],
            }
        )
        step0.refresh_from_db()
        self.assertEqual(step0.status, "done")
        self.assertEqual(step0.content_md, "Final")

        # Late gap fill for skipped index 1 increments stepCount from 2 -> 3
        self._post_sync(
            {
                "session": meta,
                "steps": [_sample_step(1, status="done", ns=40, content_md="LateGap1")],
            }
        )
        sess.refresh_from_db()
        self.assertEqual(sess.step_count, 3)

        # Pure skip sub-interval advance (0 steps, 1500 skipped indices) succeeds cleanly
        r_skip = self._post_sync(
            {
                "session": meta,
                "prevAckStepIndex": 2,
                "batchEndStepIndex": 1502,
                "steps": [],
                "skippedStepIndices": list(range(3, 1503)),
            }
        )
        self.assertEqual(r_skip.status_code, 200)

        # Insert 250 running steps across 5 batches and verify open_after two-page cursor retrieval
        open_meta = {
            "slug": "many-open",
            "sourceTool": "agy",
            "sourceSessionId": "open-250",
        }
        prev = -1
        for start in range(0, 250, 50):
            end = start + 49
            resp = self._post_sync(
                {
                    "session": open_meta,
                    "prevAckStepIndex": prev,
                    "batchEndStepIndex": end,
                    "steps": [
                        _sample_step(i, status="running", ns=100 + i)
                        for i in range(start, end + 1)
                    ],
                }
            )
            self.assertEqual(resp.status_code, 200)
            prev = end

        p1 = self.client.get(
            "/api/creation/sync/cursor/",
            data={
                "slug": "many-open",
                "source_tool": "agy",
                "source_session_id": "open-250",
                "open_after": "-1",
            },
            **self.auth_headers,
        ).json()
        self.assertEqual(p1["openStepIndices"], list(range(0, 200)))
        self.assertTrue(p1["hasMoreOpen"])
        self.assertEqual(p1["nextOpenAfter"], 199)

        p2 = self.client.get(
            "/api/creation/sync/cursor/",
            data={
                "slug": "many-open",
                "source_tool": "agy",
                "source_session_id": "open-250",
                "open_after": str(p1["nextOpenAfter"]),
            },
            **self.auth_headers,
        ).json()
        self.assertEqual(p2["openStepIndices"], list(range(200, 250)))
        self.assertFalse(p2["hasMoreOpen"])
        self.assertIsNone(p2["nextOpenAfter"])


class CreationAccessControlKillSwitchAndCliTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.passcode = generate_passcode()
        self.protected = SyncedSession.objects.create(
            slug="harness-study",
            title="Agent harness 研究",
            subtitle="实时实验记录",
            source_tool="agy",
            source_session_id="00000000-0000-0000-0000-000000000001",
            workspace_label="~/Desktop/workspace/demo-project",
            git_branch="main",
            active_model="gemini-4-carbon-high",
            reported_state="running",
            agent_count=4,
            running_tasks_json=json.dumps(
                [{"id": "t1", "title": "eval.py", "startedAt": "08:00", "status": "running"}]
            ),
            omitted_task_count=3,
            is_published=True,
            is_listed=True,
            requires_passcode=True,
            last_heartbeat_at=timezone.now(),
        )
        set_session_passcode(self.protected, raw_passcode=self.passcode)
        # Reset initial version to 1 for clean rotation assertions
        SyncedSession.objects.filter(pk=self.protected.pk).update(passcode_version=1)
        self.protected.refresh_from_db()

    def test_kill_switch_middleware_preempts_csrf_and_recovers_dynamically(self) -> None:
        csrf_client = Client(enforce_csrf_checks=True)
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / ".creation-disabled"
            marker.write_text("1", encoding="utf-8")
            with override_settings(CREATION_DISABLE_FILE=marker):
                for method, path in (
                    ("GET", "/api/creation/sessions/"),
                    ("GET", "/api/creation/sessions/harness-study/"),
                    ("GET", f"/api/creation/sessions/harness-study/steps/?since_revision=0&generation={self.protected.generation}"),
                    ("POST", "/api/creation/sessions/harness-study/unlock/"),
                    ("GET", "/api/creation/sync/cursor/"),
                    ("POST", "/api/creation/sync/"),
                ):
                    with self.subTest(method=method, path=path):
                        resp = (
                            csrf_client.get(path)
                            if method == "GET"
                            else csrf_client.post(
                                path,
                                data=b"{}",
                                content_type="application/json",
                            )
                        )
                        self.assertEqual(resp.status_code, 503)
                        self.assertEqual(resp.json()["error"], "service_unavailable")

                # Dynamic recovery inside same process when marker file is deleted
                marker.unlink()
                res_list = csrf_client.get("/api/creation/sessions/")
                self.assertEqual(res_list.status_code, 200)
                # Without CSRF token, POST /unlock/ now reaches CsrfViewMiddleware -> 403 csrf_failed
                res_csrf = csrf_client.post(
                    "/api/creation/sessions/harness-study/unlock/",
                    data=b"{}",
                    content_type="application/json",
                )
                self.assertEqual(res_csrf.status_code, 403)
                self.assertEqual(res_csrf.json()["code"], "csrf_failed")

    def test_effective_status_179_180_181_boundary_and_4_session_visibility_matrix(self) -> None:
        now = timezone.now()
        for secs, expected in ((179, "running"), (180, "running"), (181, "offline")):
            self.protected.last_heartbeat_at = now - timedelta(seconds=secs)
            self.protected.save(update_fields=["last_heartbeat_at"])
            with patch("django.utils.timezone.now", return_value=now):
                card = self.client.get("/api/creation/sessions/harness-study/").json()["session"]
                self.assertEqual(card["effectiveStatus"], expected)
                for forbidden in FORBIDDEN_LOCKED_KEYS:
                    self.assertNotIn(forbidden, card)

        # Resume heartbeat -> back to running
        self.protected.last_heartbeat_at = now
        self.protected.save(update_fields=["last_heartbeat_at"])

        # Add remaining 3 matrix sessions: public+listed, public+unlisted, unpublished
        s_pub_listed = SyncedSession.objects.create(
            slug="public-listed",
            title="公开列出",
            source_tool="agy",
            source_session_id="s-pub-1",
            is_published=True,
            is_listed=True,
            requires_passcode=False,
        )
        SyncedSession.objects.create(
            slug="public-unlisted",
            title="公开未列出",
            source_tool="agy",
            source_session_id="s-pub-2",
            is_published=True,
            is_listed=False,
            requires_passcode=False,
        )
        SyncedSession.objects.create(
            slug="draft-secret",
            title="未发布草稿",
            source_tool="agy",
            source_session_id="s-draft",
            is_published=False,
            is_listed=True,
            requires_passcode=False,
        )
        del s_pub_listed

        anon_list = self.client.get("/api/creation/sessions/").json()["sessions"]
        self.assertEqual({c["slug"] for c in anon_list}, {"harness-study", "public-listed"})
        self.assertNotIn("isPublished", anon_list[0])
        # Direct link to public-unlisted works (200), draft-secret returns 404
        self.assertEqual(self.client.get("/api/creation/sessions/public-unlisted/").status_code, 200)
        self.assertEqual(self.client.get("/api/creation/sessions/draft-secret/").status_code, 404)

        # Comment admin (is_staff=True, is_comment_admin=True) MUST NOT bypass creation visibility or Admin!
        comment_admin = User.objects.create_user(
            "u_cadmin",
            "cadmin@example.com",
            gen_test_credential(),
            display_name="评论管理员",
            is_staff=True,
            is_comment_admin=True,
        )
        c_staff = Client()
        c_staff.force_login(comment_admin)
        self.assertEqual(
            {c["slug"] for c in c_staff.get("/api/creation/sessions/").json()["sessions"]},
            {"harness-study", "public-listed"},
        )
        self.assertEqual(c_staff.get("/api/creation/sessions/draft-secret/").status_code, 404)
        self.assertEqual(
            c_staff.get(reverse("admin:creation_syncedsession_changelist")).status_code,
            403,
        )

        # Privileged viewer with `creation.view_syncedsession` sees all 4 + isPublished/isListed, read-only in Admin
        auditor = User.objects.create_user(
            "u_auditor",
            "auditor@example.com",
            gen_test_credential(),
            display_name="审计查看员",
            is_staff=True,
        )
        ct = ContentType.objects.get_for_model(SyncedSession)
        view_perm = Permission.objects.get(content_type=ct, codename="view_syncedsession")
        auditor.user_permissions.add(view_perm)
        c_owner = Client()
        c_owner.force_login(auditor)
        owner_list = c_owner.get("/api/creation/sessions/").json()["sessions"]
        self.assertEqual(len(owner_list), 4)
        self.assertIn("isPublished", owner_list[0])
        self.assertIn("isListed", owner_list[0])
        self.assertEqual(
            c_owner.get(reverse("admin:creation_syncedsession_changelist")).status_code,
            200,
        )
        self.assertEqual(
            c_owner.get(reverse("admin:creation_syncedsession_add")).status_code,
            403,
        )

    def test_three_identity_unlock_cookie_isolation_rotation_and_200_step_pagination(self) -> None:
        # Seed 200 steps (0..199)
        for i in range(200):
            SyncedSessionStep.objects.create(
                session=self.protected,
                step_index=i,
                revision=i + 1,
                source_updated_ns=1000 + i,
                payload_hash=f"h-{i}",
                kind="assistant",
                status="done",
                content_md=f"Step {i}",
            )
        self.protected.step_count = 200
        self.protected.max_step_index = 199
        self.protected.ack_step_index = 199
        self.protected.current_revision = 200
        self.protected.save()

        # 1. Anonymous passcode unlock sets HttpOnly cookie scoped to /api/creation/
        anon_client = Client()
        bad_unlock = anon_client.post(
            "/api/creation/sessions/harness-study/unlock/",
            data=json.dumps({"passcode": "WRONG-CODE"}),
            content_type="application/json",
        )
        self.assertEqual(bad_unlock.status_code, 403)
        self.assertEqual(bad_unlock.json()["error"], "invalid_passcode")

        ok_unlock = anon_client.post(
            "/api/creation/sessions/harness-study/unlock/",
            data=json.dumps({"passcode": self.passcode}),
            content_type="application/json",
        )
        self.assertEqual(ok_unlock.status_code, 200)
        cookie_morsel = ok_unlock.cookies[UNLOCK_COOKIE_NAME]
        self.assertEqual(cookie_morsel["path"], UNLOCK_COOKIE_PATH)
        self.assertTrue(cookie_morsel["httponly"])
        body = ok_unlock.json()
        self.assertEqual(body["session"]["unlockMethod"], "cookie_passcode")
        self.assertEqual([s["stepIndex"] for s in body["steps"]], list(range(120, 200)))
        self.assertTrue(body["pagination"]["hasMoreHistory"])
        self.assertEqual(body["pagination"]["nextBeforeStepIndex"], 120)

        # Missing generation on /steps/ returns 400 invalid_cursor
        self.assertEqual(
            anon_client.get("/api/creation/sessions/harness-study/steps/?before=120").status_code,
            400,
        )

        # Concurrently bump step 50's revision above 200 and verify ?before=120 STILL includes step 50!
        SyncedSessionStep.objects.filter(
            session=self.protected, step_index=50
        ).update(revision=201, content_md="Step 50 updated")
        self.protected.current_revision = 201
        self.protected.save(update_fields=["current_revision"])

        gen = self.protected.generation
        page2 = anon_client.get(
            f"/api/creation/sessions/harness-study/steps/?before=120&generation={gen}"
        ).json()
        self.assertEqual([s["stepIndex"] for s in page2["steps"]], list(range(40, 120)))
        step50_item = next(s for s in page2["steps"] if s["stepIndex"] == 50)
        self.assertEqual(step50_item["contentMd"], "Step 50 updated")
        self.assertTrue(page2["pagination"]["hasMoreHistory"])
        self.assertEqual(page2["pagination"]["nextBeforeStepIndex"], 40)

        page3 = anon_client.get(
            f"/api/creation/sessions/harness-study/steps/?before=40&generation={gen}"
        ).json()
        self.assertEqual([s["stepIndex"] for s in page3["steps"]], list(range(0, 40)))
        self.assertFalse(page3["pagination"]["hasMoreHistory"])
        self.assertIsNone(page3["pagination"]["nextBeforeStepIndex"])

        # 2. Browser simulation: logging in on /accounts/login/ (outside /api/creation/) clears cookie,
        #    and even if stale cookie is forced onto `/api/creation/*`, logged-in user ignores it & middleware deletes it!
        member_pw = gen_test_credential()
        member = User.objects.create_user(
            "u_member",
            "member@example.com",
            member_pw,
            display_name="普通读者",
        )
        EmailAddress.objects.create(
            user=member, email="member@example.com", verified=True, primary=True
        )
        saved_unlock_val = anon_client.cookies[UNLOCK_COOKIE_NAME].value
        # Pop Path=/api/creation/ cookie before hitting /accounts/login/ (simulating browser path scoping)
        anon_client.cookies.pop(UNLOCK_COOKIE_NAME, None)
        login_res = anon_client.post(
            "/accounts/login/",
            data=build_login_data("member@example.com", member_pw),
        )
        self.assertEqual(login_res.status_code, 302)
        self.assertIn(UNLOCK_COOKIE_NAME, login_res.cookies)
        self.assertEqual(login_res.cookies[UNLOCK_COOKIE_NAME]["max-age"], 0)
        self.assertEqual(login_res.cookies[UNLOCK_COOKIE_NAME]["path"], UNLOCK_COOKIE_PATH)

        # Re-inject stale unlock cookie onto logged-in client -> locked + Set-Cookie deletion!
        anon_client.cookies[UNLOCK_COOKIE_NAME] = saved_unlock_val
        authed_probe = anon_client.get("/api/creation/sessions/harness-study/")
        self.assertEqual(authed_probe.status_code, 200)
        self.assertFalse(authed_probe.json()["session"]["unlocked"])
        self.assertEqual(authed_probe.cookies[UNLOCK_COOKIE_NAME]["max-age"], 0)
        self.assertEqual(authed_probe.cookies[UNLOCK_COOKIE_NAME]["path"], UNLOCK_COOKIE_PATH)

        # Account passcode unlock writes DB grant without setting anonymous unlock cookie
        anon_client.cookies.pop(UNLOCK_COOKIE_NAME, None)
        acc_unlock = anon_client.post(
            "/api/creation/sessions/harness-study/unlock/",
            data=json.dumps({"passcode": self.passcode}),
            content_type="application/json",
        )
        self.assertEqual(acc_unlock.status_code, 200)
        self.assertEqual(acc_unlock.json()["session"]["unlockMethod"], "account_passcode")
        self.assertNotIn(UNLOCK_COOKIE_NAME, acc_unlock.cookies)

        # 3. Provision permanent advisor viewer and test in-place passcode rotation across all 3 identities
        advisor_err = io.StringIO()
        advisor_out = io.StringIO()
        call_command(
            "creation_admin",
            "provision-viewer",
            "--email",
            "reviewer@example.org",
            "--display-name",
            "特邀协作者",
            "--grant-slug",
            "harness-study",
            _GEN_PW_OPT,
            stdout=advisor_out,
            stderr=advisor_err,
        )
        m_pw = _GEN_PASSWORD_RE.match(advisor_err.getvalue().strip())
        self.assertIsNotNone(m_pw)
        advisor_pw = m_pw.group(1)  # type: ignore[union-attr]
        self.assertNotIn(advisor_pw, advisor_out.getvalue())

        advisor_client = Client()
        self.assertEqual(
            advisor_client.post(
                "/accounts/login/",
                data=build_login_data("reviewer@example.org", advisor_pw),
            ).status_code,
            302,
        )
        self.assertEqual(
            advisor_client.get("/api/creation/sessions/harness-study/").json()["session"]["unlockMethod"],
            "permanent_grant",
        )

        # Fresh anonymous cookie client before rotation
        cookie_only_client = Client()
        cookie_only_client.post(
            "/api/creation/sessions/harness-study/unlock/",
            data=json.dumps({"passcode": self.passcode}),
            content_type="application/json",
        )
        self.assertTrue(
            cookie_only_client.get("/api/creation/sessions/harness-study/").json()["session"]["unlocked"]
        )

        # Rotate passcode in place via CLI upsert-session --generate-passcode
        rot_out = io.StringIO()
        rot_err = io.StringIO()
        call_command(
            "creation_admin",
            "upsert-session",
            "--slug",
            "harness-study",
            _GEN_PC_OPT,
            stdout=rot_out,
            stderr=rot_err,
        )
        m_pc = _GEN_PASSCODE_RE.match(rot_err.getvalue().strip())
        self.assertIsNotNone(m_pc)
        new_pc = m_pc.group(1)  # type: ignore[union-attr]
        self.assertNotIn(new_pc, rot_out.getvalue())

        # Old anonymous cookie & old account_passcode immediately re-locked; permanent advisor remains unlocked!
        self.assertFalse(
            cookie_only_client.get("/api/creation/sessions/harness-study/").json()["session"]["unlocked"]
        )
        self.assertFalse(
            anon_client.get("/api/creation/sessions/harness-study/").json()["session"]["unlocked"]
        )
        self.assertTrue(
            advisor_client.get("/api/creation/sessions/harness-study/").json()["session"]["unlocked"]
        )

        # Revoke advisor -> deletes grant, rotates passcode again, and invalidates advisor login session!
        rev_err = io.StringIO()
        call_command(
            "creation_admin",
            "revoke-viewer",
            "--email",
            "reviewer@example.org",
            "--slug",
            "harness-study",
            stdout=io.StringIO(),
            stderr=rev_err,
        )
        self.assertIsNotNone(_GEN_PASSCODE_RE.match(rev_err.getvalue().strip()))
        self.assertIsNone(advisor_client.get("/api/me/").json()["user"])
        self.assertFalse(
            advisor_client.get("/api/creation/sessions/harness-study/").json()["session"]["unlocked"]
        )

    def test_cli_upsert_replace_tombstone_and_provision_viewer_full_matrix(self) -> None:
        # 1. mint-token stderr format
        mint_out = io.StringIO()
        mint_err = io.StringIO()
        call_command(
            "creation_admin",
            "mint-token",
            "--name",
            "laptop",
            stdout=mint_out,
            stderr=mint_err,
        )
        m_tok = _MINTED_TOKEN_RE.match(mint_err.getvalue().strip())
        self.assertIsNotNone(m_tok)
        raw_tok = m_tok.group(1)  # type: ignore[union-attr]
        self.assertNotIn(raw_tok, mint_out.getvalue())

        # 2. upsert-session new without access mode fails with zero DB write
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "upsert-session",
                "--slug",
                "missing-access",
                "--source-tool",
                "agy",
                "--source-id",
                "id-1",
            )
        self.assertFalse(SyncedSession.objects.filter(slug="missing-access").exists())

        # 3. upsert-session source mismatch on existing harness-study aborts before mutating title/published/passcode
        orig_ver = self.protected.passcode_version
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "upsert-session",
                "--slug",
                "harness-study",
                "--source-id",
                "wrong-source-id",
                "--title",
                "试图篡改标题",
                "--unpublished",
            )
        self.protected.refresh_from_db()
        self.assertEqual(self.protected.title, "Agent harness 研究")
        self.assertTrue(self.protected.is_published)
        self.assertEqual(self.protected.passcode_version, orig_ver)

        # Updating title/unlisted without access option preserves passcode_version
        call_command(
            "creation_admin",
            "upsert-session",
            "--slug",
            "harness-study",
            "--title",
            "新标题不换码",
            "--unlisted",
            stdout=io.StringIO(),
        )
        self.protected.refresh_from_db()
        self.assertEqual(self.protected.title, "新标题不换码")
        self.assertFalse(self.protected.is_listed)
        self.assertEqual(self.protected.passcode_version, orig_ver)

        # 4. replace-session inherits is_listed=False and produces new generation -> old generation gets resyncRequired
        old_gen = self.protected.generation
        call_command(
            "creation_admin",
            "replace-session",
            "--slug",
            "harness-study",
            "--source-tool",
            "agy",
            "--source-id",
            "brand-new-source",
            "--public",
            "--confirm-replace",
            stdout=io.StringIO(),
        )
        replaced = SyncedSession.objects.get(slug="harness-study")
        self.assertFalse(replaced.is_listed)
        self.assertNotEqual(replaced.generation, old_gen)
        SyncedSessionStep.objects.create(
            session=replaced,
            step_index=0,
            revision=5,
            source_updated_ns=1,
            payload_hash="h",
            kind="user",
            status="done",
            content_md="hi",
        )
        replaced.current_revision = 5
        replaced.save(update_fields=["current_revision"])
        # Even though new current_revision (5) > since_revision (2), stale generation triggers resyncRequired!
        poll_res = self.client.get(
            f"/api/creation/sessions/harness-study/steps/?since_revision=2&generation={old_gen}"
        ).json()
        self.assertTrue(poll_res["resyncRequired"])
        self.assertEqual(poll_res["pagination"]["generation"], replaced.generation)

        # 5. delete-session writes tombstone (410 Gone to daemon); upsert-session clears tombstone
        call_command(
            "creation_admin",
            "delete-session",
            "--slug",
            "harness-study",
            stdout=io.StringIO(),
        )
        self.assertTrue(SyncedSessionTombstone.objects.filter(slug="harness-study").exists())
        cursor_410 = self.client.get(
            "/api/creation/sync/cursor/?slug=harness-study&source_tool=agy&source_session_id=brand-new-source",
            HTTP_AUTHORIZATION=f"Bearer {raw_tok}",
        )
        self.assertEqual(cursor_410.status_code, 410)

        call_command(
            "creation_admin",
            "upsert-session",
            "--slug",
            "harness-study",
            "--source-tool",
            "agy",
            "--source-id",
            "recreated-id",
            "--display-name" if False else "--title",
            "重建会话",
            "--public",
            "--published",
            stdout=io.StringIO(),
        )
        self.assertFalse(SyncedSessionTombstone.objects.filter(slug="harness-study").exists())

        # 6. provision-viewer full 5-branch matrix & non-existent slug atomic rollback
        SyncedSession.objects.create(
            slug="second-session",
            title="第二会话",
            source_tool="agy",
            source_session_id="sec-1",
            is_published=True,
            requires_passcode=True,
        )

        # Missing --display-name on brand-new user fails with zero DB write
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "provision-viewer",
                "--email",
                "newviewer@example.com",
                "--grant-slug",
                "harness-study",
                _GEN_PW_OPT,
            )
        self.assertFalse(User.objects.filter(email="newviewer@example.com").exists())

        # Create active verified user & log them in; test missing grant-slug rollback leaves session intact!
        v_pw = gen_test_credential()
        with patch.dict(os.environ, {"TEST_VIEWER_CRED": v_pw}):
            call_command(
                "creation_admin",
                "provision-viewer",
                "--email",
                "viewer1@example.com",
                "--display-name",
                "导师甲",
                "--grant-slug",
                "harness-study",
                _PW_ENV_OPT,
                "TEST_VIEWER_CRED",
                stdout=io.StringIO(),
            )
        v_client = Client()
        self.assertEqual(
            v_client.post(
                "/accounts/login/",
                data=build_login_data("viewer1@example.com", v_pw),
            ).status_code,
            302,
        )
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "provision-viewer",
                "--email",
                "viewer1@example.com",
                "--grant-slug",
                "nonexistent-slug",
                _GEN_PW_OPT,
                _RESET_PW_OPT,
            )
        # Login session MUST NOT be invalidated when transaction rolled back!
        self.assertIsNotNone(v_client.get("/api/me/").json()["user"])

        # --grant-only on existing verified user preserves display_name & active session while adding second-session
        call_command(
            "creation_admin",
            "provision-viewer",
            "--email",
            "viewer1@example.com",
            "--grant-slug",
            "second-session",
            "--grant-only",
            stdout=io.StringIO(),
        )
        v1_user = User.objects.get(email="viewer1@example.com")
        self.assertEqual(v1_user.display_name, "导师甲")
        self.assertIsNotNone(v_client.get("/api/me/").json()["user"])
        self.assertEqual(
            SyncedSessionAccess.objects.filter(user=v1_user, is_permanent=True).count(),
            2,
        )

        # --grant-only on inactive user fails unless --reactivate is passed
        v1_user.is_active = False
        v1_user.save(update_fields=["is_active"])
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "provision-viewer",
                "--email",
                "viewer1@example.com",
                "--grant-slug",
                "harness-study",
                "--grant-only",
            )
        call_command(
            "creation_admin",
            "provision-viewer",
            "--email",
            "viewer1@example.com",
            "--grant-slug",
            "harness-study",
            "--grant-only",
            "--reactivate",
            stdout=io.StringIO(),
        )
        v1_user.refresh_from_db()
        self.assertTrue(v1_user.is_active)

        # Unverified squatter email: --grant-only rejects; --generate-password requires --reset-password;
        # --generate-password --reset-password claims, verifies, and purges sessions after commit!
        squatter = User.objects.create_user(
            "u_squat",
            "squat@example.com",
            gen_test_credential(),
            display_name="抢注者",
        )
        EmailAddress.objects.create(
            user=squatter, email="squat@example.com", verified=False, primary=True
        )
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "provision-viewer",
                "--email",
                "squat@example.com",
                "--grant-slug",
                "harness-study",
                "--grant-only",
            )
        with self.assertRaises(CommandError):
            call_command(
                "creation_admin",
                "provision-viewer",
                "--email",
                "squat@example.com",
                "--grant-slug",
                "harness-study",
                _GEN_PW_OPT,
            )
        call_command(
            "creation_admin",
            "provision-viewer",
            "--email",
            "squat@example.com",
            "--display-name",
            "正式导师",
            "--grant-slug",
            "harness-study",
            _GEN_PW_OPT,
            _RESET_PW_OPT,
            stdout=io.StringIO(),
            stderr=io.StringIO(),
        )
        self.assertTrue(
            EmailAddress.objects.get(user=squatter, email="squat@example.com").verified
        )

        # Existing verified user + --password-stdin rotates directly without --reset-password and purges active session
        new_stdin_pw = gen_test_credential()
        # Re-login v_client first
        v_client.force_login(v1_user)
        self.assertIsNotNone(v_client.get("/api/me/").json()["user"])
        with patch("sys.stdin", io.StringIO(f"{new_stdin_pw}\n")):
            call_command(
                "creation_admin",
                "provision-viewer",
                "--email",
                "viewer1@example.com",
                "--grant-slug",
                "harness-study",
                _PW_STDIN_OPT,
                stdout=io.StringIO(),
            )
        v1_user.refresh_from_db()
        self.assertEqual(v1_user.display_name, "导师甲")
        self.assertTrue(v1_user.check_password(new_stdin_pw))
        self.assertIsNone(v_client.get("/api/me/").json()["user"])

    def test_dialogue_and_full_view_mode_filtering_pagination_and_validation(self) -> None:
        raw_passcode = gen_test_credential()
        sess = SyncedSession(
            slug="dialogue-lab",
            title="对话精简视图验证",
            source_tool="agy",
            source_session_id="conv-dialogue-lab",
            is_published=True,
            is_listed=True,
        )
        set_session_passcode(sess, raw_passcode=raw_passcode)
        sess.save()

        # Seed 130 total steps: 85 real dialogue steps (kind user/assistant + non-whitespace content_md)
        # interleaved with 45 ReAct noise steps (assistant empty/whitespace-only, tool outputs, system events).
        dialogue_indices: list[int] = []
        bulk_rows: list[SyncedSessionStep] = []
        rev = 0
        for idx in range(130):
            rev += 1
            mod = idx % 6
            if mod == 0:
                kind, content = "user", f"导师提问 #{idx}"
                dialogue_indices.append(idx)
            elif mod in (1, 2, 4):
                kind, content = "assistant", f"模型阶段结论 #{idx}"
                dialogue_indices.append(idx)
            elif mod == 3:
                # ReAct tool-only assistant step with whitespace-only content_md -> must be excluded in dialogue mode!
                kind, content = "assistant", " \t\r\n "
            elif mod == 5 and idx % 12 == 5:
                kind, content = "tool", f"工具输出噪音 #{idx}"
            else:
                kind, content = "system", f"后台唤醒事件 #{idx}"
            bulk_rows.append(
                SyncedSessionStep(
                    session=sess,
                    step_index=idx,
                    revision=rev,
                    source_updated_ns=1000 + idx,
                    payload_hash=f"{idx:064x}",
                    kind=kind,
                    status="done",
                    thinking_text="内部推理文本",
                    tool_calls_json='[{"name":"run_command","status":"done","summary":"pytest"}]',
                    content_md=content,
                )
            )
        SyncedSessionStep.objects.bulk_create(bulk_rows)
        sess.step_count = 130
        sess.max_step_index = 129
        sess.current_revision = rev
        sess.save()

        self.assertGreater(len(dialogue_indices), 80)

        anon = Client()
        # 1) Locked session with ?mode=dialogue exposes zero protected fields (no dialogueCount leak)
        locked_res = anon.get("/api/creation/sessions/dialogue-lab/?mode=dialogue")
        self.assertEqual(locked_res.status_code, 200)
        locked_body = locked_res.json()
        self.assertFalse(locked_body["session"]["unlocked"])
        self.assertNotIn("dialogueCount", locked_body["session"])
        self.assertNotIn("steps", locked_body)

        # Locked /steps/ checks passcode_required (403) before mode validation
        self.assertEqual(
            anon.get("/api/creation/sessions/dialogue-lab/steps/?mode=bogus&since_revision=0&generation=" + sess.generation).status_code,
            403,
        )
        # Invalid mode on detail or unlock returns 400 invalid_mode
        bad_det = anon.get("/api/creation/sessions/dialogue-lab/?mode=bogus")
        self.assertEqual(bad_det.status_code, 400)
        self.assertEqual(bad_det.json()["error"], "invalid_mode")

        bad_unlock = anon.post(
            "/api/creation/sessions/dialogue-lab/unlock/",
            data=json.dumps({"passcode": raw_passcode, "mode": "bogus"}),
            content_type="application/json",
        )
        self.assertEqual(bad_unlock.status_code, 400)
        self.assertEqual(bad_unlock.json()["error"], "invalid_mode")

        # 2) Unlock directly in dialogue mode -> receives latest 80 dialogue steps & dialogueCount
        unlock_res = anon.post(
            "/api/creation/sessions/dialogue-lab/unlock/?mode=dialogue",
            data=json.dumps({"passcode": raw_passcode}),
            content_type="application/json",
        )
        self.assertEqual(unlock_res.status_code, 200)
        u_body = unlock_res.json()
        self.assertEqual(u_body["session"]["stepCount"], 130)
        self.assertEqual(u_body["session"]["dialogueCount"], len(dialogue_indices))
        self.assertEqual(u_body["pagination"]["viewMode"], "dialogue")
        self.assertTrue(u_body["pagination"]["hasMoreHistory"])
        page1_indices = [s["stepIndex"] for s in u_body["steps"]]
        self.assertEqual(page1_indices, dialogue_indices[-80:])

        # 3) Paginate ?before= in dialogue mode -> fetches remaining early dialogue steps cleanly to index 0
        before_cursor = u_body["pagination"]["nextBeforeStepIndex"]
        self.assertEqual(before_cursor, dialogue_indices[-80])
        page2_res = anon.get(
            f"/api/creation/sessions/dialogue-lab/steps/?before={before_cursor}&generation={sess.generation}&mode=dialogue"
        )
        self.assertEqual(page2_res.status_code, 200)
        p2_body = page2_res.json()
        self.assertFalse(p2_body["pagination"]["hasMoreHistory"])
        self.assertIsNone(p2_body["pagination"]["nextBeforeStepIndex"])
        self.assertEqual(
            [s["stepIndex"] for s in p2_body["steps"]] + page1_indices,
            dialogue_indices,
        )

        # 4) Default omitted mode remains backward-compatible 'full' (returns latest 80 raw steps 50..129)
        full_det = anon.get("/api/creation/sessions/dialogue-lab/").json()
        self.assertEqual(full_det["pagination"]["viewMode"], "full")
        self.assertEqual([s["stepIndex"] for s in full_det["steps"]], list(range(50, 130)))

        # 5) Incremental ?since_revision= in dialogue mode ignores pure tool revisions and advances nextRevision
        SyncedSessionStep.objects.create(
            session=sess,
            step_index=130,
            revision=131,
            source_updated_ns=2000,
            payload_hash=f"{130:064x}",
            kind="tool",
            status="done",
            content_md="纯工具输出不应出现在纯对话增量流",
        )
        sess.step_count = 131
        sess.max_step_index = 130
        sess.current_revision = 131
        sess.save()

        poll_tool_only = anon.get(
            f"/api/creation/sessions/dialogue-lab/steps/?since_revision=130&generation={sess.generation}&mode=dialogue"
        ).json()
        self.assertEqual(poll_tool_only["steps"], [])
        self.assertEqual(poll_tool_only["pagination"]["nextRevision"], 131)

        SyncedSessionStep.objects.create(
            session=sess,
            step_index=131,
            revision=132,
            source_updated_ns=2001,
            payload_hash=f"{131:064x}",
            kind="assistant",
            status="done",
            content_md="新增正式汇报结论 #131",
        )
        sess.step_count = 132
        sess.max_step_index = 131
        sess.current_revision = 132
        sess.save()

        poll_diag = anon.get(
            f"/api/creation/sessions/dialogue-lab/steps/?since_revision=131&generation={sess.generation}&mode=dialogue"
        ).json()
        self.assertEqual([s["stepIndex"] for s in poll_diag["steps"]], [131])
        self.assertEqual(poll_diag["session"]["dialogueCount"], len(dialogue_indices) + 1)



    def test_upsert_session_rename_to_and_clear_workspace_label(self) -> None:
        session = SyncedSession.objects.create(
            slug="old-study",
            title="Old Title",
            subtitle="Old Subtitle",
            workspace_label="~/Desktop/workspace/old",
            source_tool="agy",
            source_session_id="conv-rename-1",
            is_published=True,
            is_listed=True,
        )
        set_session_passcode(session, raw_passcode="RENAMETEST12")
        session.save()
        SyncedSessionStep.objects.create(
            session=session,
            step_index=0,
            revision=1,
            source_updated_ns=100,
            payload_hash="a" * 64,
            kind="user",
            status="done",
            content_md="首问记录",
        )

        out = io.StringIO()
        call_command(
            "creation_admin",
            "upsert-session",
            "--slug",
            "old-study",
            "--rename-to",
            "harness-study-renamed",
            "--title",
            "Agent harness 研究",
            "--subtitle",
            "",
            "--workspace-label",
            "",
            stdout=out,
        )
        self.assertFalse(SyncedSession.objects.filter(slug="old-study").exists())
        renamed = SyncedSession.objects.get(slug="harness-study-renamed")
        self.assertEqual(renamed.pk, session.pk)
        self.assertEqual(renamed.title, "Agent harness 研究")
        self.assertEqual(renamed.subtitle, "")
        self.assertEqual(renamed.workspace_label, "")
        self.assertEqual(renamed.steps.count(), 1)
