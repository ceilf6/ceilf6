"""Tests for the delete guard of reply threads (expectedReplyCount) and its conflicts."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

from allauth.account.models import EmailAddress
from django.db import connection
from django.test import Client, TestCase, TransactionTestCase

from accounts.models import User
from accounts.tests.helpers import gen_test_credential
from comments.models import Comment
from config.env import SERVER_DIR

SLUG_A = "harness-cold-start"

_CONCURRENT_REPLY_SCRIPT = r"""
import json, os, sqlite3, sys, threading, django
django.setup()
from allauth.account.models import EmailAddress
from django.db import IntegrityError, connections, transaction
from django.test import Client
from accounts.models import User
from accounts.tests.helpers import gen_test_credential
from comments.models import Comment

MODE = sys.argv[1]
EXPECTED_REPLY_COUNT = 2
SLUG = "harness-cold-start"

author = User.objects.create_user(
    "u_conc_reply_a", "conc-reply-a@example.com", gen_test_credential(), display_name="并发作者"
)
EmailAddress.objects.create(user=author, email=author.email, verified=True, primary=True)
root = Comment.objects.create(note_slug=SLUG, author=author, body="并发根评论")
root_id = root.pk
author_id = author.pk
for idx in range(EXPECTED_REPLY_COUNT):
    Comment.objects.create(
        note_slug=SLUG, author=author, body="既有回复 %d" % idx, parent_id=root_id
    )
connections.close_all()

errors = []


def delete_thread():
    try:
        client = Client(enforce_csrf_checks=True, HTTP_HOST="127.0.0.1")
        user = User.objects.get(pk=author_id)
        client.force_login(user)
        csrf = client.get("/api/me/").json()["csrfToken"]
        res = client.post(
            "/api/comments/%d/delete/" % root_id,
            data=json.dumps({"expectedReplyCount": EXPECTED_REPLY_COUNT}),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        return {"status": res.status_code, "body": res.content.decode("utf-8")}
    except BaseException as exc:
        errors.append("delete:" + repr(exc))
        return {"status": 599, "body": ""}
    finally:
        connections.close_all()


def publish_thread():
    # S1 has no public reply endpoint yet, so the reply row is written the way
    # the future endpoint would write it: inside a transaction, with the
    # deferred foreign key checked when the transaction commits.
    try:
        with transaction.atomic():
            row = Comment.objects.create(
                note_slug=SLUG, author_id=author_id, body="并发新回复", parent_id=root_id
            )
            new_id = row.pk
        return {"status": 201, "body": json.dumps({"id": new_id})}
    except IntegrityError:
        return {"status": 404, "body": json.dumps({"code": "comment_not_found"})}
    except BaseException as exc:
        errors.append("publish:" + repr(exc))
        return {"status": 599, "body": ""}
    finally:
        connections.close_all()


results = {}
if MODE == "delete_first":
    gate = threading.Event()

    def run_delete():
        results["delete"] = delete_thread()
        gate.set()

    def run_publish():
        gate.wait(timeout=20)
        results["publish"] = publish_thread()
elif MODE == "publish_first":
    gate = threading.Event()

    def run_publish():
        results["publish"] = publish_thread()
        gate.set()

    def run_delete():
        gate.wait(timeout=20)
        results["delete"] = delete_thread()
else:
    barrier = threading.Barrier(2)

    def run_delete():
        barrier.wait(timeout=20)
        results["delete"] = delete_thread()

    def run_publish():
        barrier.wait(timeout=20)
        results["publish"] = publish_thread()


threads = [threading.Thread(target=run_delete), threading.Thread(target=run_publish)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join(timeout=40)

remaining_root = Comment.objects.filter(pk=root_id).count()
remaining_replies = Comment.objects.filter(parent_id=root_id).count()
connections.close_all()

conn = sqlite3.connect(os.environ["SQLITE_PATH"])
try:
    fk_check = conn.execute("PRAGMA foreign_key_check").fetchall()
finally:
    conn.close()

print(
    json.dumps(
        {
            "results": results,
            "remaining_root": remaining_root,
            "remaining_replies": remaining_replies,
            "fk_check": fk_check,
            "errors": errors,
        }
    )
)
"""


class DeleteReplyGuardTests(TestCase):
    """The delete endpoint protects reply threads with expectedReplyCount."""

    def setUp(self) -> None:
        super().setUp()
        self.author = User.objects.create_user(
            "u_del_guard", "del-guard@example.com", gen_test_credential(), display_name="删评作者"
        )
        EmailAddress.objects.create(
            user=self.author, email=self.author.email, verified=True, primary=True
        )
        self.client = Client(enforce_csrf_checks=True)
        self.client.force_login(self.author)
        self.csrf = self.client.get("/api/me/").json()["csrfToken"]

    def _delete(
        self,
        comment_id: int | str,
        *,
        payload: Any = None,
        content_type: str = "application/json",
        raw: bytes | None = None,
    ) -> Any:
        if raw is not None:
            data = raw
        elif payload is None:
            data = b""
        else:
            data = json.dumps(payload)
        return self.client.post(
            f"/api/comments/{comment_id}/delete/",
            data=data,
            content_type=content_type,
            HTTP_X_CSRFTOKEN=self.csrf,
        )

    def _make_thread(self, reply_count: int) -> tuple[Comment, list[Comment]]:
        root = Comment.objects.create(note_slug=SLUG_A, author=self.author, body="带回复的根评论")
        replies = [
            Comment.objects.create(
                note_slug=SLUG_A, author=self.author, body=f"第 {idx} 条回复", parent=root
            )
            for idx in range(reply_count)
        ]
        return root, replies

    def test_root_without_replies_is_deleted_even_with_a_stale_count(self) -> None:
        root = Comment.objects.create(note_slug=SLUG_A, author=self.author, body="无回复根评论")
        res = self._delete(root.pk, payload={"expectedReplyCount": 7})
        self.assertEqual((res.status_code, res.content), (204, b""))
        self.assertFalse(Comment.objects.filter(pk=root.pk).exists())

    def test_root_with_replies_requires_the_confirmed_reply_count(self) -> None:
        root, replies = self._make_thread(2)

        missing = self._delete(root.pk)
        self.assertEqual(missing.status_code, 409)
        self.assertEqual(
            missing.json(),
            {
                "code": "reply_count_changed",
                "message": "该评论下已有 2 条回复，请刷新后重新确认删除。",
                "replyCount": 2,
            },
        )
        self.assertTrue(Comment.objects.filter(pk=root.pk).exists())
        self.assertEqual(Comment.objects.filter(parent_id=root.pk).count(), 2)

        stale = self._delete(root.pk, payload={"expectedReplyCount": 1})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json()["code"], "reply_count_changed")
        self.assertEqual(stale.json()["replyCount"], 2)
        self.assertTrue(Comment.objects.filter(pk=root.pk).exists())

        confirmed = self._delete(root.pk, payload={"expectedReplyCount": 2})
        self.assertEqual((confirmed.status_code, confirmed.content), (204, b""))
        self.assertFalse(Comment.objects.filter(pk=root.pk).exists())
        self.assertEqual(Comment.objects.filter(parent_id=root.pk).count(), 0)
        self.assertEqual(Comment.objects.filter(pk__in=[r.pk for r in replies]).count(), 0)

    def test_empty_body_and_empty_object_are_accepted_for_a_root_without_replies(self) -> None:
        root = Comment.objects.create(note_slug=SLUG_A, author=self.author, body="空体根评论")
        res = self._delete(root.pk, raw=b"")
        self.assertEqual(res.status_code, 204)

        root2 = Comment.objects.create(note_slug=SLUG_A, author=self.author, body="空对象根评论")
        res2 = self._delete(root2.pk, payload={})
        self.assertEqual(res2.status_code, 204)

    def test_deleting_a_reply_only_needs_a_zero_or_absent_count(self) -> None:
        root, replies = self._make_thread(1)
        reply = replies[0]

        ok_absent = self._delete(reply.pk)
        self.assertEqual(ok_absent.status_code, 204)
        self.assertFalse(Comment.objects.filter(pk=reply.pk).exists())
        self.assertTrue(Comment.objects.filter(pk=root.pk).exists())

        root2, replies2 = self._make_thread(1)
        ok_zero = self._delete(replies2[0].pk, payload={"expectedReplyCount": 0})
        self.assertEqual(ok_zero.status_code, 204)
        self.assertTrue(Comment.objects.filter(pk=root2.pk).exists())

    def test_deleting_a_reply_with_a_non_zero_count_is_rejected(self) -> None:
        root, replies = self._make_thread(1)
        res = self._delete(replies[0].pk, payload={"expectedReplyCount": 3})
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json()["code"], "invalid_payload")
        self.assertTrue(Comment.objects.filter(pk=replies[0].pk).exists())

    def test_invalid_expected_reply_count_payloads_are_rejected(self) -> None:
        root = Comment.objects.create(note_slug=SLUG_A, author=self.author, body="载荷根评论")
        bad_payloads = [
            {"expectedReplyCount": "2"},
            {"expectedReplyCount": 2.5},
            {"expectedReplyCount": -1},
            {"expectedReplyCount": True},
            {"expectedReplyCount": None},
            {"expectedReplyCount": 1, "force": True},
            {"force": True},
        ]
        for payload in bad_payloads:
            with self.subTest(payload=payload):
                res = self._delete(root.pk, payload=payload)
                self.assertEqual(res.status_code, 400)
                self.assertEqual(res.json()["code"], "invalid_payload")
                self.assertTrue(Comment.objects.filter(pk=root.pk).exists())

    def test_non_json_content_type_with_a_body_is_rejected(self) -> None:
        root = Comment.objects.create(note_slug=SLUG_A, author=self.author, body="类型根评论")
        res = self._delete(
            root.pk,
            raw=json.dumps({"expectedReplyCount": 0}).encode("utf-8"),
            content_type="text/plain",
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json()["code"], "invalid_payload")
        self.assertTrue(Comment.objects.filter(pk=root.pk).exists())


class DeleteCommitConflictTests(TransactionTestCase):
    """A foreign key conflict raised at COMMIT maps to 409 delete_conflict."""

    def test_commit_time_foreign_key_conflict_maps_to_409_delete_conflict(self) -> None:
        author = User.objects.create_user(
            "u_del_conflict", "del-conflict@example.com", gen_test_credential(), display_name="冲突作者"
        )
        EmailAddress.objects.create(
            user=author, email=author.email, verified=True, primary=True
        )
        root = Comment.objects.create(note_slug=SLUG_A, author=author, body="将被删除的根评论")

        client = Client(enforce_csrf_checks=True)
        client.force_login(author)
        csrf = client.get("/api/me/").json()["csrfToken"]

        injected: list[str] = []

        def inject_conflicting_reply(execute, sql, params, many, context):
            execute(sql, params, many, context)
            if (
                not injected
                and sql.lstrip().upper().startswith("DELETE FROM")
                and "comments_comment" in sql
            ):
                injected.append(sql)
                # The reply is inserted after the root row is gone; the
                # deferred foreign key only fails when the transaction commits.
                context["cursor"].cursor.execute(
                    'INSERT INTO "comments_comment" '
                    '("note_slug", "body", "created_at", "author_id", "parent_id") '
                    "VALUES (?, ?, ?, NULL, ?)",
                    (SLUG_A, "提交期插入的回复", "2026-01-01 00:00:00", root.pk),
                )

        with connection.execute_wrapper(inject_conflicting_reply):
            res = client.post(
                f"/api/comments/{root.pk}/delete/",
                data=b"",
                content_type="",
                HTTP_X_CSRFTOKEN=csrf,
            )

        self.assertEqual(len(injected), 1)
        self.assertEqual(res.status_code, 409)
        self.assertEqual(
            res.json(),
            {
                "code": "delete_conflict",
                "message": "评论状态已变化，请刷新后重试。",
            },
        )
        self.assertTrue(Comment.objects.filter(pk=root.pk).exists())
        self.assertEqual(Comment.objects.filter(parent_id=root.pk).count(), 0)


class ConcurrentReplyDeleteTests(TestCase):
    """Concurrent reply publish and thread delete keep the thread consistent."""

    def _run(self, mode: str) -> dict[str, Any]:
        with tempfile.TemporaryDirectory(prefix="ceilf6-conc-reply-") as tmp_dir:
            tmp_path = Path(tmp_dir)
            env = {
                **os.environ,
                "DJANGO_DOTENV_PATH": str(tmp_path / ".env.empty"),
                "DJANGO_DEBUG": "true",
                "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost",
                "ALLOW_GUEST_COMMENTS": "true",
                "DJANGO_SETTINGS_MODULE": "config.settings",
                "SQLITE_PATH": str(tmp_path / "concurrent_reply.sqlite3"),
                "DJANGO_CACHE_PATH": str(tmp_path / "cache"),
                "EMAIL_FILE_PATH": str(tmp_path / "mail"),
            }
            migrate_proc = subprocess.run(
                [sys.executable, str(SERVER_DIR / "manage.py"), "migrate", "--noinput"],
                cwd=str(SERVER_DIR),
                env=env,
                capture_output=True,
                text=True,
                timeout=120,
                check=False,
            )
            self.assertEqual(migrate_proc.returncode, 0, msg=migrate_proc.stderr)

            proc = subprocess.run(
                [sys.executable, "-c", _CONCURRENT_REPLY_SCRIPT, mode],
                cwd=str(SERVER_DIR),
                env=env,
                capture_output=True,
                text=True,
                timeout=120,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(payload["errors"], [])
        return payload

    def _assert_outcome(self, payload: dict[str, Any]) -> str:
        delete = payload["results"]["delete"]
        publish = payload["results"]["publish"]
        self.assertLess(delete["status"], 500)
        self.assertLess(publish["status"], 500)
        self.assertEqual(payload["fk_check"], [])

        if delete["status"] == 204:
            # Order A: the delete committed first, the reply could not land.
            self.assertEqual(publish["status"], 404)
            self.assertEqual(payload["remaining_root"], 0)
            self.assertEqual(payload["remaining_replies"], 0)
            return "A"

        self.assertEqual(delete["status"], 409)
        body = json.loads(delete["body"])
        self.assertEqual(body["code"], "reply_count_changed")
        self.assertEqual(body["replyCount"], 3)
        self.assertEqual(publish["status"], 201)
        self.assertEqual(payload["remaining_root"], 1)
        self.assertEqual(payload["remaining_replies"], 3)
        return "B"

    def test_delete_committed_first_keeps_the_thread_consistent(self) -> None:
        payload = self._run("delete_first")
        self.assertEqual(self._assert_outcome(payload), "A")

    def test_reply_committed_first_blocks_the_stale_delete(self) -> None:
        payload = self._run("publish_first")
        self.assertEqual(self._assert_outcome(payload), "B")

    def test_concurrent_publish_and_delete_end_in_one_of_both_outcomes(self) -> None:
        payload = self._run("concurrent")
        self.assertIn(self._assert_outcome(payload), {"A", "B"})
