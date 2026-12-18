"""Tests for the two-level comment reply model, its migration and the root list filter."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from django.core.exceptions import ValidationError
from django.db import IntegrityError, connection, transaction
from django.test import Client, TestCase

from comments.models import Comment
from config.env import SERVER_DIR

SLUG_A = "harness-cold-start"
SLUG_B = "cc-source-analysis"

_INSERT_RAW_SQL = (
    'INSERT INTO "comments_comment" '
    '("note_slug", "body", "created_at", "author_id", "parent_id", "reply_to_id") '
    "VALUES (%s, %s, %s, NULL, %s, %s)"
)

_MIGRATION_SEQUENCE_SCRIPT = r"""
import json, os, sqlite3, django
django.setup()
from django.core.management import call_command
from django.db import connections
from django.db.migrations.loader import MigrationLoader

DB_PATH = os.environ["SQLITE_PATH"]

# The table name is read from the historical model on purpose: a wrong name
# would silently read a NULL sequence value and disable the whole protection.
loader = MigrationLoader(connections["default"], ignore_no_migrations=True)
historical = loader.project_state(("comments", "0001_initial"))
TABLE = historical.apps.get_model("comments", "Comment")._meta.db_table


def sql(query, params=()):
    conn = sqlite3.connect(DB_PATH)
    try:
        cur = conn.execute(query, params)
        rows = cur.fetchall()
        conn.commit()
        return rows
    finally:
        conn.close()


def seq():
    rows = sql("SELECT seq FROM sqlite_sequence WHERE name = ?", (TABLE,))
    return rows[0][0] if rows else None


def insert_raw(body):
    conn = sqlite3.connect(DB_PATH)
    try:
        cur = conn.execute(
            'INSERT INTO "comments_comment" '
            '("note_slug", "body", "created_at", "author_id") '
            "VALUES ('harness-cold-start', ?, '2026-01-01 00:00:00', NULL)",
            (body,),
        )
        conn.commit()
        return cur.lastrowid
    finally:
        conn.close()


def migrate(*args):
    call_command("migrate", *args, verbosity=0, interactive=False)


report = {"table": TABLE}

migrate()
migrate("comments", "0001")

ids = [insert_raw("body-%d" % i) for i in range(3)]
sql('DELETE FROM "comments_comment" WHERE "id" = ?', (3,))
report["inserted_ids"] = ids
report["rows_before_forward"] = sql(
    'SELECT "id", "body" FROM "comments_comment" ORDER BY "id"'
)
report["seq_before_forward"] = seq()

migrate("comments", "0002")
report["rows_after_forward"] = sql(
    'SELECT "id", "body" FROM "comments_comment" ORDER BY "id"'
)
report["seq_after_forward"] = seq()
report["new_id_after_forward"] = insert_raw("after-forward")

from allauth.account.models import EmailAddress
from django.test import Client
from accounts.models import User
from accounts.tests.helpers import gen_test_credential

guard = User.objects.create_user(
    "u_seq_guard", "seq-guard@example.com", gen_test_credential(), display_name="序号守门人"
)
EmailAddress.objects.create(user=guard, email=guard.email, verified=True, primary=True)
client = Client(enforce_csrf_checks=True, HTTP_HOST="127.0.0.1")
client.force_login(guard)
csrf = client.get("/api/me/").json()["csrfToken"]
old_id_res = client.post(
    "/api/comments/3/delete/", data=b"", content_type="", HTTP_X_CSRFTOKEN=csrf
)
report["delete_old_id_status"] = old_id_res.status_code
try:
    report["delete_old_id_code"] = old_id_res.json().get("code")
except ValueError:
    report["delete_old_id_code"] = None

report["seq_before_reverse"] = seq()
migrate("comments", "0001")
report["seq_after_reverse"] = seq()
report["new_id_after_reverse"] = insert_raw("after-reverse")

sql('DELETE FROM "comments_comment"')
report["seq_empty_before_forward"] = seq()
migrate("comments", "0002")
report["seq_empty_after_forward"] = seq()
report["new_id_empty_after_forward"] = insert_raw("empty-after-forward")
migrate("comments", "0001")
report["seq_empty_after_reverse"] = seq()
report["new_id_empty_after_reverse"] = insert_raw("empty-after-reverse")

connections.close_all()
print(json.dumps(report))
"""


_SEQUENCE_FAULT_SCRIPT = r"""
import json, os, sqlite3, django
django.setup()
from django.core.management import call_command
from django.db import DatabaseError, connections

DB_PATH = os.environ["SQLITE_PATH"]
TARGET = os.environ["CEILF6_FAULT_TARGET"]
TABLE = "comments_comment"


def sql(query, params=()):
    conn = sqlite3.connect(DB_PATH)
    try:
        cur = conn.execute(query, params)
        rows = cur.fetchall()
        conn.commit()
        return rows
    finally:
        conn.close()


def seq():
    rows = sql("SELECT seq FROM sqlite_sequence WHERE name = ?", (TABLE,))
    return rows[0][0] if rows else None


def insert_raw(body):
    conn = sqlite3.connect(DB_PATH)
    try:
        cur = conn.execute(
            'INSERT INTO "comments_comment" '
            '("note_slug", "body", "created_at", "author_id") '
            "VALUES ('harness-cold-start', ?, '2026-01-01 00:00:00', NULL)",
            (body,),
        )
        conn.commit()
        return cur.lastrowid
    finally:
        conn.close()


def migrate(*args):
    call_command("migrate", *args, verbosity=0, interactive=False)


migrate()
migrate("comments", "0001")
for idx in range(3):
    insert_raw("body-%d" % idx)
sql('DELETE FROM "comments_comment" WHERE "id" = ?', (3,))

report = {"target": TARGET, "seq_before": seq()}


def injector(execute, sql_text, params, many, context):
    upper = sql_text.strip().upper()
    if TARGET == "stash" and upper.startswith("SELECT SEQ FROM SQLITE_SEQUENCE"):
        raise DatabaseError("injected sqlite_sequence read failure")
    if TARGET == "restore" and upper.startswith("UPDATE SQLITE_SEQUENCE"):
        raise DatabaseError("injected sqlite_sequence write failure")
    return execute(sql_text, params, many, context)


with connections["default"].execute_wrapper(injector):
    try:
        migrate("comments", "0002")
    except Exception as exc:
        report["error"] = type(exc).__name__
        report["error_message"] = str(exc)
    else:
        report["error"] = None
        report["error_message"] = None

report["applied"] = [
    row[0]
    for row in sql(
        "SELECT name FROM django_migrations WHERE app = 'comments' ORDER BY name"
    )
]
report["columns"] = [
    row[1] for row in sql('PRAGMA table_info("comments_comment")')
]
report["seq_after"] = seq()
report["rows"] = sql('SELECT "id" FROM "comments_comment" ORDER BY "id"')
connections.close_all()
print(json.dumps(report))
"""


class CommentReplyShapeConstraintTests(TestCase):
    """The merged CHECK constraint is the DB-level guard of the reply shape."""

    def test_merged_check_accepts_valid_shapes_and_blocks_invalid_ones(self) -> None:
        root = Comment.objects.create(note_slug=SLUG_A, author=None, body="根评论")
        sibling = Comment.objects.create(
            note_slug=SLUG_A, author=None, body="同楼回复", parent=root
        )

        reply_to_reply = Comment.objects.create(
            note_slug=SLUG_A, author=None, body="回复回复", parent=root, reply_to=sibling
        )
        self.assertEqual(reply_to_reply.parent_id, root.pk)
        self.assertEqual(reply_to_reply.reply_to_id, sibling.pk)

        invalid_rows = [
            ("根评论带被回复目标", None, root.pk),
            ("回复指向自己的父评论", root.pk, root.pk),
        ]
        for body, parent_id, reply_to_id in invalid_rows:
            with self.subTest(body=body):
                with self.assertRaises(IntegrityError):
                    with transaction.atomic():
                        with connection.cursor() as cursor:
                            cursor.execute(
                                _INSERT_RAW_SQL,
                                [SLUG_A, body, "2026-01-01 00:00:00", parent_id, reply_to_id],
                            )

    def test_valid_reply_passes_full_clean(self) -> None:
        root = Comment.objects.create(note_slug=SLUG_A, author=None, body="根评论")
        sibling = Comment.objects.create(
            note_slug=SLUG_A, author=None, body="同楼回复", parent=root
        )
        candidate = Comment(
            note_slug=SLUG_A,
            author=None,
            body="合法回复",
            parent=root,
            reply_to=sibling,
        )
        candidate.full_clean()
        candidate.save()
        self.assertEqual(Comment.objects.count(), 3)


class CommentCleanRuleTests(TestCase):
    """clean() enforces the four cross-row rules of the reply thread."""

    def setUp(self) -> None:
        super().setUp()
        self.root = Comment.objects.create(note_slug=SLUG_A, author=None, body="根评论")
        self.other_root = Comment.objects.create(
            note_slug=SLUG_B, author=None, body="另一札记的根评论"
        )
        self.reply = Comment.objects.create(
            note_slug=SLUG_A, author=None, body="同楼回复", parent=self.root
        )

    def _assert_clean_error(self, candidate: Comment, field: str) -> None:
        with self.assertRaises(ValidationError) as ctx:
            candidate.clean()
        self.assertIn(field, ctx.exception.message_dict)

    def test_reply_to_without_parent_is_rejected(self) -> None:
        self._assert_clean_error(
            Comment(note_slug=SLUG_A, author=None, body="非法", reply_to=self.reply),
            "reply_to",
        )

    def test_parent_must_be_a_root_comment(self) -> None:
        self._assert_clean_error(
            Comment(
                note_slug=SLUG_A,
                author=None,
                body="非法",
                parent=self.reply,
            ),
            "parent",
        )

    def test_parent_must_belong_to_the_same_note(self) -> None:
        self._assert_clean_error(
            Comment(
                note_slug=SLUG_A,
                author=None,
                body="非法",
                parent=self.other_root,
            ),
            "parent",
        )

    def test_reply_to_must_stay_in_the_same_thread(self) -> None:
        other_thread_reply = Comment.objects.create(
            note_slug=SLUG_A, author=None, body="另一条线程", parent=self.other_root
        )
        self._assert_clean_error(
            Comment(
                note_slug=SLUG_A,
                author=None,
                body="非法",
                parent=self.root,
                reply_to=other_thread_reply,
            ),
            "reply_to",
        )

    def test_reply_to_equal_to_parent_is_rejected(self) -> None:
        self._assert_clean_error(
            Comment(
                note_slug=SLUG_A,
                author=None,
                body="非法",
                parent=self.root,
                reply_to=self.root,
            ),
            "reply_to",
        )

    def test_self_reference_is_rejected(self) -> None:
        self_row = Comment.objects.create(note_slug=SLUG_A, author=None, body="自身引用")
        self_row.parent_id = self_row.pk
        self._assert_clean_error(self_row, "parent")

        # The reply_to self-reference is checked on a reply that already has a
        # valid parent, so only the self-reference rule can fire here.
        reply_row = Comment.objects.create(
            note_slug=SLUG_A, author=None, body="自身提及的回复", parent=self.root
        )
        reply_row.reply_to_id = reply_row.pk
        self._assert_clean_error(reply_row, "reply_to")

    def test_dangling_foreign_keys_raise_validation_error_not_does_not_exist(self) -> None:
        missing_pk = self.root.pk + 100000
        self._assert_clean_error(
            Comment(
                note_slug=SLUG_A,
                author=None,
                body="悬空父评论",
                parent_id=missing_pk,
            ),
            "parent",
        )
        self._assert_clean_error(
            Comment(
                note_slug=SLUG_A,
                author=None,
                body="悬空被回复评论",
                parent=self.root,
                reply_to_id=missing_pk,
            ),
            "reply_to",
        )

    def test_full_clean_reports_invalid_thread_shape(self) -> None:
        candidate = Comment(
            note_slug=SLUG_A,
            author=None,
            body="非法",
            parent=self.reply,
        )
        with self.assertRaises(ValidationError) as ctx:
            candidate.full_clean()
        self.assertIn("parent", ctx.exception.message_dict)


class CommentReplyRootListTests(TestCase):
    """Replies must never show up in the root comment list."""

    def test_replies_are_excluded_from_the_root_comment_list(self) -> None:
        root = Comment.objects.create(note_slug=SLUG_A, author=None, body="根评论")
        reply = Comment.objects.create(
            note_slug=SLUG_A, author=None, body="楼中楼回复", parent=root
        )
        res = Client().get(f"/api/notes/{SLUG_A}/comments/")
        self.assertEqual(res.status_code, 200)
        items = res.json()["items"]
        self.assertEqual([item["id"] for item in items], [root.pk])
        self.assertNotIn(reply.pk, [item["id"] for item in items])

    def test_root_list_shape_is_unchanged(self) -> None:
        empty_res = Client().get(f"/api/notes/{SLUG_B}/comments/")
        self.assertEqual(empty_res.status_code, 200)
        self.assertEqual(
            empty_res.json(),
            {
                "items": [],
                "nextBefore": None,
                "repliesEnabled": True,
                "imagesEnabled": True,
            },
        )


class CommentReplyMigrationTests(TestCase):
    """The migration must keep the AUTOINCREMENT high-water mark intact."""

    def test_sequence_protection_failure_aborts_the_migration(self) -> None:
        """A broken sequence read/write must abort the migration, not pass silently."""
        for target in ("stash", "restore"):
            with self.subTest(target=target):
                report = self._run_sequence_fault(target)
                self.assertIsNotNone(report["error"], msg=report)
                self.assertIn("injected", report["error_message"])
                self.assertNotIn("0002_comment_replies", report["applied"])
                self.assertNotIn("parent_id", report["columns"])
                self.assertNotIn("reply_to_id", report["columns"])
                self.assertEqual(report["seq_before"], 3)
                self.assertEqual(report["seq_after"], 3)
                self.assertEqual(report["rows"], [[1], [2]])

    def _run_sequence_fault(self, target: str) -> dict:
        with tempfile.TemporaryDirectory(prefix="ceilf6-comment-fault-") as tmp_dir:
            tmp_path = Path(tmp_dir)
            env = {
                **os.environ,
                "DJANGO_DOTENV_PATH": str(tmp_path / ".env.empty"),
                "DJANGO_DEBUG": "true",
                "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost",
                "DJANGO_SETTINGS_MODULE": "config.settings",
                "SQLITE_PATH": str(tmp_path / "comment_fault.sqlite3"),
                "DJANGO_CACHE_PATH": str(tmp_path / "cache"),
                "EMAIL_FILE_PATH": str(tmp_path / "mail"),
                "CEILF6_FAULT_TARGET": target,
            }
            proc = subprocess.run(
                [sys.executable, "-c", _SEQUENCE_FAULT_SCRIPT],
                cwd=str(SERVER_DIR),
                env=env,
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            return json.loads(proc.stdout.strip().splitlines()[-1])

    def test_primary_key_sequence_survives_forward_and_reverse_migrations(self) -> None:
        with tempfile.TemporaryDirectory(prefix="ceilf6-comment-seq-") as tmp_dir:
            tmp_path = Path(tmp_dir)
            env = {
                **os.environ,
                "DJANGO_DOTENV_PATH": str(tmp_path / ".env.empty"),
                "DJANGO_DEBUG": "true",
                "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost",
                "DJANGO_SETTINGS_MODULE": "config.settings",
                "SQLITE_PATH": str(tmp_path / "comment_seq.sqlite3"),
                "DJANGO_CACHE_PATH": str(tmp_path / "cache"),
                "EMAIL_FILE_PATH": str(tmp_path / "mail"),
            }
            proc = subprocess.run(
                [sys.executable, "-c", _MIGRATION_SEQUENCE_SCRIPT],
                cwd=str(SERVER_DIR),
                env=env,
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            report = json.loads(proc.stdout.strip().splitlines()[-1])

            # The table name must come from the historical model.
            self.assertEqual(report["table"], "comments_comment")

            # Before the forward migration the deleted maximum id is still the
            # sequence high-water mark; a wrong table name would read None.
            self.assertIsNotNone(report["seq_before_forward"])
            self.assertEqual(report["seq_before_forward"], 3)

            # Forward migration keeps the rows and the sequence untouched.
            self.assertEqual(report["rows_after_forward"], report["rows_before_forward"])
            self.assertEqual(report["rows_after_forward"], [[1, "body-0"], [2, "body-1"]])
            self.assertEqual(report["seq_after_forward"], 3)
            self.assertGreater(report["new_id_after_forward"], 3)

            # The deleted id must not be reused and must not be deletable.
            self.assertEqual(report["delete_old_id_status"], 404)
            self.assertEqual(report["delete_old_id_code"], "comment_not_found")

            # Reverse migration keeps the high-water mark as well.
            self.assertEqual(report["seq_after_reverse"], report["seq_before_reverse"])
            self.assertGreater(report["new_id_after_reverse"], report["seq_before_reverse"])

            # Same guarantee when the table holds no row at all.
            self.assertIsNotNone(report["seq_empty_before_forward"])
            self.assertEqual(report["seq_empty_after_forward"], report["seq_empty_before_forward"])
            self.assertGreater(
                report["new_id_empty_after_forward"], report["seq_empty_before_forward"]
            )
            self.assertGreaterEqual(
                report["seq_empty_after_reverse"], report["seq_empty_before_forward"]
            )
            self.assertGreater(
                report["new_id_empty_after_reverse"], report["seq_empty_after_reverse"]
            )
