"""Read-consistency tests for the two reply-aware read endpoints.

The endpoints read two queries per response, so they must read one snapshot.
Both tests follow the repository's existing "subprocess script + file-backed
SQLite" pattern (a shared in-memory database would raise SQLITE_LOCKED, which
`busy_timeout` does not cover).

The lock semantics are the real `BEGIN IMMEDIATE` ones: the reader holds the
SQLite write lock for the whole request, so a concurrent writer cannot commit
before the reader finished. The synchronization point is therefore "the write
connection has attempted to start its transaction", not "the write committed".
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

from django.test import TestCase

from config.env import SERVER_DIR

_CONSISTENCY_SCRIPT = r"""
import json, os, threading, django
django.setup()

from allauth.account.models import EmailAddress
from django.db import connections
from django.test import Client
from accounts.models import User
from accounts.tests.helpers import gen_test_credential
from comments.models import Comment

MODE = os.environ["CEILF6_CONSISTENCY_MODE"]
SLUG = "harness-cold-start"

owner = User.objects.create_user(
    "u_cons_owner",
    "cons-owner@example.com",
    gen_test_credential(),
    display_name="并发站主",
    is_comment_admin=True,
)
EmailAddress.objects.create(user=owner, email=owner.email, verified=True, primary=True)

root = Comment.objects.create(note_slug=SLUG, author=None, body="并发根评论")
root_id = root.pk
latest_reply_id = None
if MODE == "root_list":
    latest = Comment.objects.create(
        note_slug=SLUG, author=None, body="已有最新回复", parent_id=root_id
    )
    latest_reply_id = latest.pk
connections.close_all()

reader_client = Client(enforce_csrf_checks=False, HTTP_HOST="127.0.0.1")
writer_client = Client(enforce_csrf_checks=False, HTTP_HOST="127.0.0.1")
# The session row is written before the reader takes the write lock.
writer_client.force_login(owner)

reader_paused = threading.Event()
release_reader = threading.Event()
writer_go = threading.Event()
writer_began = threading.Event()
state = {
    "reader_queries": 0,
    "paused_sql": None,
    "reader_status": None,
    "reader_payload": None,
    "reader_error": None,
    "writer_began": False,
    "writer_begin_returned": False,
    "writer_done": False,
    "writer_status": None,
    "writer_body": None,
    "writer_error": None,
}


def reader_wrapper(execute, sql, params, many, context):
    # Pause right between the two business queries of the read endpoint.
    if '"comments_comment"' in sql:
        state["reader_queries"] += 1
        if state["reader_queries"] == 2:
            state["paused_sql"] = sql
            reader_paused.set()
            release_reader.wait(timeout=30)
    return execute(sql, params, many, context)


def writer_wrapper(execute, sql, params, many, context):
    # The synchronization point: the write connection attempts its transaction.
    if sql.strip().upper().startswith("BEGIN"):
        state["writer_began"] = True
        writer_began.set()
        result = execute(sql, params, many, context)
        state["writer_begin_returned"] = True
        return result
    return execute(sql, params, many, context)


def run_reader():
    try:
        conn = connections["default"]
        with conn.execute_wrapper(reader_wrapper):
            if MODE == "replies":
                res = reader_client.get(f"/api/comments/{root_id}/replies/")
            else:
                res = reader_client.get(f"/api/notes/{SLUG}/comments/")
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
            if MODE == "replies":
                res = writer_client.post(
                    f"/api/notes/{SLUG}/comments/",
                    data=json.dumps(
                        {
                            "body": "并发新回复",
                            "expectedAuthorKind": "member",
                            "parentId": root_id,
                        }
                    ),
                    content_type="application/json",
                )
            else:
                res = writer_client.post(
                    f"/api/comments/{latest_reply_id}/delete/",
                    data=b"",
                    content_type="",
                )
        state["writer_status"] = res.status_code
        state["writer_body"] = res.content.decode("utf-8")
    except BaseException as exc:
        state["writer_error"] = repr(exc)
    finally:
        state["writer_done"] = True
        connections.close_all()


reader_thread = threading.Thread(target=run_reader)
writer_thread = threading.Thread(target=run_writer)
reader_thread.start()
writer_thread.start()
paused = reader_paused.wait(timeout=30)
writer_go.set()
began = writer_began.wait(timeout=30)
# The reader holds the SQLite write lock, so the writer cannot commit yet.
writer_thread.join(timeout=1.0)
state["reader_paused"] = paused
state["writer_began_event"] = began
state["writer_blocked"] = writer_thread.is_alive()
state["writer_begin_returned_at_check"] = state["writer_begin_returned"]
state["writer_done_at_check"] = state["writer_done"]
release_reader.set()
reader_thread.join(timeout=30)
writer_thread.join(timeout=30)
state["writer_still_alive"] = writer_thread.is_alive()

verify_client = Client(enforce_csrf_checks=False, HTTP_HOST="127.0.0.1")
if MODE == "replies":
    verify = verify_client.get(f"/api/comments/{root_id}/replies/")
else:
    verify = verify_client.get(f"/api/notes/{SLUG}/comments/")
state["verify_status"] = verify.status_code
state["verify_payload"] = verify.json()
connections.close_all()
print(json.dumps(state))
"""


class ReadConsistencyTests(TestCase):
    """The two read endpoints must answer from a single database snapshot."""

    def _run(self, mode: str) -> dict[str, Any]:
        with tempfile.TemporaryDirectory(prefix="ceilf6-consistency-") as tmp_dir:
            tmp_path = Path(tmp_dir)
            env = {
                **os.environ,
                "DJANGO_DOTENV_PATH": str(tmp_path / ".env.empty"),
                "DJANGO_DEBUG": "true",
                "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost",
                "ALLOW_GUEST_COMMENTS": "true",
                "DJANGO_SETTINGS_MODULE": "config.settings",
                "SQLITE_PATH": str(tmp_path / "consistency.sqlite3"),
                "DJANGO_CACHE_PATH": str(tmp_path / "cache"),
                "EMAIL_FILE_PATH": str(tmp_path / "mail"),
                "CEILF6_CONSISTENCY_MODE": mode,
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
            migrate_proc = run_py([str(SERVER_DIR / "manage.py"), "migrate", "--noinput"])
            self.assertEqual(migrate_proc.returncode, 0, msg=migrate_proc.stderr)

            proc = run_py(["-c", _CONSISTENCY_SCRIPT])
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            return json.loads(proc.stdout.strip().splitlines()[-1])

    def _assert_common_preconditions(self, report: dict[str, Any]) -> None:
        self.assertIsNone(report["reader_error"], msg=report)
        self.assertIsNone(report["writer_error"], msg=report)
        # The reader really paused between its two business queries.
        self.assertTrue(report["reader_paused"], msg=report)
        self.assertEqual(report["reader_queries"], 2, msg=report)
        self.assertIsNotNone(report["paused_sql"], msg=report)
        # The paused statement is the page query, not the aggregate summary one.
        self.assertNotIn("GROUP BY", report["paused_sql"], msg=report)
        # The writer reached its transaction and was blocked by the write lock.
        self.assertTrue(report["writer_began_event"], msg=report)
        self.assertFalse(report["writer_begin_returned_at_check"], msg=report)
        self.assertFalse(report["writer_done_at_check"], msg=report)
        self.assertTrue(report["writer_blocked"], msg=report)

    def test_reply_list_reads_one_snapshot_while_a_reply_is_published(self) -> None:
        report = self._run("replies")
        self._assert_common_preconditions(report)

        # The response reflects the state before the writer could commit.
        self.assertEqual(report["reader_status"], 200, msg=report)
        payload = report["reader_payload"]
        self.assertEqual(payload["root"]["replyCount"], 0, msg=report)
        self.assertIsNone(payload["root"]["latestReply"], msg=report)
        self.assertEqual(payload["items"], [], msg=report)

        # The writer commits successfully once the reader released the lock.
        self.assertEqual(report["writer_status"], 201, msg=report)
        self.assertFalse(report["writer_still_alive"], msg=report)

        # The next read shows the new state.
        self.assertEqual(report["verify_status"], 200, msg=report)
        verify = report["verify_payload"]
        self.assertEqual(verify["root"]["replyCount"], 1, msg=report)
        self.assertEqual(len(verify["items"]), 1, msg=report)
        self.assertIsNotNone(verify["root"]["latestReply"], msg=report)

    def test_root_list_reads_one_snapshot_while_the_latest_reply_is_deleted(self) -> None:
        report = self._run("root_list")
        self._assert_common_preconditions(report)

        # The response reflects the state before the deletion could commit.
        self.assertEqual(report["reader_status"], 200, msg=report)
        item = report["reader_payload"]["items"][0]
        self.assertEqual(item["replyCount"], 1, msg=report)
        self.assertIsNotNone(item["latestReply"], msg=report)

        # The writer commits successfully once the reader released the lock.
        self.assertEqual(report["writer_status"], 204, msg=report)
        self.assertFalse(report["writer_still_alive"], msg=report)

        # The next read shows the deletion.
        self.assertEqual(report["verify_status"], 200, msg=report)
        verified_item = report["verify_payload"]["items"][0]
        self.assertEqual(verified_item["replyCount"], 0, msg=report)
        self.assertIsNone(verified_item["latestReply"], msg=report)
