"""Tests for zero-trust Pillow image sanitization, O_NOFOLLOW storage, backup-aware GC, and 0003 migration."""

from __future__ import annotations

from datetime import timedelta
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

from django.conf import settings
from django.db import connection, transaction
from django.test import TestCase, TransactionTestCase, override_settings
from django.utils import timezone
from PIL import Image

from comments.image_storage import (
    CommentImageValidationError,
    MAX_COMMENT_IMAGE_BYTES,
    STAGED_IMAGE_TTL_SECONDS,
    comment_image_file_exists,
    comment_image_upload_shared_lock,
    delete_comment_image_file,
    open_comment_image_fd,
    sanitize_and_store_comment_image,
)
from comments.models import (
    IMAGE_ONLY_BODY_PLACEHOLDER,
    Comment,
    CommentImage,
    cleanup_orphan_comment_images,
    reconcile_comment_images_storage,
)
from config.env import SERVER_DIR

SLUG_A = "harness-cold-start"


def _make_png_bytes(
    size: tuple[int, int] = (64, 48),
    color: tuple[int, int, int, int] = (32, 120, 210, 180),
) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGBA", size, color)
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_jpeg_with_exif_orientation_and_gps(
    raw_size: tuple[int, int] = (120, 60),
) -> bytes:
    img = Image.new("RGB", raw_size, (220, 90, 40))
    exif = Image.Exif()
    # 0x0112 = Orientation; 6 = Rotate 90 CW -> displayed dimensions become (60, 120)
    exif[0x0112] = 6
    # 0x010E = ImageDescription (simulating sensitive camera metadata)
    exif[0x010E] = "SecretCameraSerial-GPS-31.2304-121.4737"
    buf = io.BytesIO()
    img.save(buf, format="JPEG", exif=exif.tobytes(), icc_profile=b"FAKE_ICC_PROFILE")
    return buf.getvalue()


def _make_animated_webp_bytes() -> bytes:
    f1 = Image.new("RGB", (16, 16), (255, 0, 0))
    f2 = Image.new("RGB", (16, 16), (0, 255, 0))
    buf = io.BytesIO()
    f1.save(buf, format="WEBP", save_all=True, append_images=[f2], duration=100)
    return buf.getvalue()


_MIGRATION_0003_SEQ_SCRIPT = r"""
import json, os, sqlite3, django
django.setup()
from django.core.management import call_command
from django.db import connections

DB_PATH = os.environ["SQLITE_PATH"]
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

def insert_raw_0002(body):
    conn = sqlite3.connect(DB_PATH)
    try:
        cur = conn.execute(
            'INSERT INTO "comments_comment" '
            '("note_slug", "body", "created_at", "author_id", "parent_id", "reply_to_id") '
            "VALUES ('harness-cold-start', ?, '2026-01-01 00:00:00', NULL, NULL, NULL)",
            (body,),
        )
        conn.commit()
        return cur.lastrowid
    finally:
        conn.close()

def migrate(*args):
    call_command("migrate", *args, verbosity=0, interactive=False)

report = {}
migrate()
migrate("comments", "0002")
ids = [insert_raw_0002(f"b-{i}") for i in range(3)]
max_id = max(ids)
sql('DELETE FROM "comments_comment" WHERE "id" = ?', (max_id,))
report["seq_before_0003"] = seq()

migrate("comments", "0003")
report["seq_after_0003"] = seq()
report["new_id_after_0003"] = insert_raw_0002("after-0003")

report["seq_before_rev"] = seq()
migrate("comments", "0002")
report["seq_after_rev"] = seq()
report["new_id_after_rev"] = insert_raw_0002("after-rev")

sql('DELETE FROM "comments_comment"')
report["seq_empty_before_0003"] = seq()
migrate("comments", "0003")
report["seq_empty_after_0003"] = seq()
report["new_id_empty_after_0003"] = insert_raw_0002("empty-after-0003")

connections.close_all()
print(json.dumps(report))
"""


class ImageSanitizationAndConfinementTests(TestCase):
    def setUp(self) -> None:
        super().setUp()
        self._tmp = tempfile.TemporaryDirectory(prefix="cimg-unit-")
        self.addCleanup(self._tmp.cleanup)
        self.root_dir = Path(self._tmp.name) / "comment-images"
        self.backups_dir = Path(self._tmp.name) / "backups"
        self.root_dir.mkdir(parents=True, exist_ok=True)
        self.backups_dir.mkdir(parents=True, exist_ok=True)

    def test_jpeg_exif_orientation_metadata_stripping_alpha_png_and_resize(self) -> None:
        raw_jpeg = _make_jpeg_with_exif_orientation_and_gps((120, 60))
        stored = sanitize_and_store_comment_image(raw_jpeg, root_dir=self.root_dir)
        self.assertTrue(stored.storage_key.endswith(".webp"))
        self.assertEqual((stored.width, stored.height), (60, 120))
        out_path = self.root_dir / stored.storage_key
        self.assertTrue(out_path.is_file())
        self.assertEqual(stored.size_bytes, out_path.stat().st_size)

        with Image.open(out_path) as decoded:
            self.assertEqual(decoded.format, "WEBP")
            self.assertEqual(decoded.size, (60, 120))
            self.assertIsNone(decoded.info.get("exif"))
            self.assertIsNone(decoded.info.get("icc_profile"))
            self.assertIsNone(decoded.info.get("xmp"))
        self.assertNotIn(b"SecretCameraSerial", out_path.read_bytes())
        self.assertNotIn(b"FAKE_ICC_PROFILE", out_path.read_bytes())

        # Transparent PNG keeps RGBA alpha channel & downscales >2048px proportionally
        huge_png = _make_png_bytes(size=(3000, 1500), color=(10, 20, 30, 64))
        resized = sanitize_and_store_comment_image(huge_png, root_dir=self.root_dir)
        self.assertEqual((resized.width, resized.height), (2048, 1024))
        with Image.open(self.root_dir / resized.storage_key) as dec_rgba:
            self.assertEqual(dec_rgba.mode, "RGBA")
            self.assertEqual(dec_rgba.getpixel((10, 10))[3], 64)

    def test_rejects_svg_html_empty_oversize_animated_and_pixel_bombs(self) -> None:
        svg_payload = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
        for bad_bytes, exp_code in (
            (b"", "invalid_image"),
            (svg_payload, "invalid_image"),
            (b"<html><body>not an image</body></html>", "invalid_image"),
            (b"x" * (MAX_COMMENT_IMAGE_BYTES + 1), "image_too_large"),
        ):
            with self.subTest(code=exp_code, size=len(bad_bytes)):
                with self.assertRaises(CommentImageValidationError) as ctx:
                    sanitize_and_store_comment_image(bad_bytes, root_dir=self.root_dir)
                self.assertEqual(ctx.exception.code, exp_code)

        anim = _make_animated_webp_bytes()
        with self.assertRaises(CommentImageValidationError) as anim_ctx:
            sanitize_and_store_comment_image(anim, root_dir=self.root_dir)
        self.assertEqual(anim_ctx.exception.code, "invalid_image")
        self.assertIn("动图", anim_ctx.exception.message)

        over_dim_buf = io.BytesIO()
        Image.new("RGB", (8200, 10), (0, 0, 0)).save(over_dim_buf, format="PNG")
        with self.assertRaises(CommentImageValidationError) as dim_ctx:
            sanitize_and_store_comment_image(
                over_dim_buf.getvalue(), root_dir=self.root_dir
            )
        self.assertEqual(dim_ctx.exception.code, "invalid_image")

    def test_o_nofollow_rejects_traversal_bad_names_and_symlinks(self) -> None:
        stored = sanitize_and_store_comment_image(
            _make_png_bytes(), root_dir=self.root_dir
        )
        self.assertTrue(
            comment_image_file_exists(stored.storage_key, root_dir=self.root_dir)
        )
        fd, st = open_comment_image_fd(stored.storage_key, root_dir=self.root_dir)
        os.close(fd)
        self.assertEqual(st.st_size, stored.size_bytes)

        for unsafe_key in (
            "../secret.webp",
            "../../etc/passwd",
            "UPPERCASE0123456789ABCDEF0123456.webp",
            "0123456789abcdef0123456789abcdef.svg",
            "short.webp",
        ):
            self.assertFalse(
                comment_image_file_exists(unsafe_key, root_dir=self.root_dir)
            )
            with self.assertRaises(FileNotFoundError):
                open_comment_image_fd(unsafe_key, root_dir=self.root_dir)
            self.assertFalse(
                delete_comment_image_file(unsafe_key, root_dir=self.root_dir)
            )

        # Replace stored file with a symlink pointing outside root_dir: O_NOFOLLOW MUST reject!
        outside = Path(self._tmp.name) / "outside-sentinel.webp"
        outside.write_bytes(b"keep-outside")
        real_path = self.root_dir / stored.storage_key
        real_path.unlink()
        os.symlink(str(outside), str(real_path))

        self.assertFalse(
            comment_image_file_exists(stored.storage_key, root_dir=self.root_dir)
        )
        with self.assertRaises(FileNotFoundError):
            open_comment_image_fd(stored.storage_key, root_dir=self.root_dir)
        self.assertFalse(
            delete_comment_image_file(stored.storage_key, root_dir=self.root_dir)
        )
        self.assertTrue(outside.is_file())


class CommentImageLifecycleAndMigrationTests(TransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self._tmp = tempfile.TemporaryDirectory(prefix="cimg-tx-")
        self.addCleanup(self._tmp.cleanup)
        self.root_dir = Path(self._tmp.name) / "comment-images"
        self.backups_dir = Path(self._tmp.name) / "backups"
        self.root_dir.mkdir(parents=True, exist_ok=True)
        self.backups_dir.mkdir(parents=True, exist_ok=True)

    def _create_stored_row(
        self,
        *,
        comment: Comment | None,
        token_hex: str,
        age_seconds: int = 0,
    ) -> CommentImage:
        meta = sanitize_and_store_comment_image(
            _make_png_bytes(), root_dir=self.root_dir
        )
        row = CommentImage.objects.create(
            comment=comment,
            note_slug=SLUG_A,
            uploader=None,
            upload_token=token_hex,
            public_id=meta.public_id,
            storage_key=meta.storage_key,
            width=meta.width,
            height=meta.height,
            size_bytes=meta.size_bytes,
            sort_order=0,
        )
        if age_seconds:
            CommentImage.objects.filter(pk=row.pk).update(
                created_at=timezone.now() - timedelta(seconds=age_seconds)
            )
            row.refresh_from_db()
        return row

    def test_active_delete_unlinks_on_commit_preserves_on_rollback_and_swallows_io_errors(
        self,
    ) -> None:
        with override_settings(
            COMMENT_IMAGES_ROOT=self.root_dir,
            SQLITE_BACKUPS_ROOT=self.backups_dir,
        ):
            root = Comment.objects.create(note_slug=SLUG_A, body="根评")
            reply = Comment.objects.create(
                note_slug=SLUG_A, body=IMAGE_ONLY_BODY_PLACEHOLDER, body_is_placeholder=True, parent=root
            )
            img_root = self._create_stored_row(comment=root, token_hex="a" * 32)
            img_reply = self._create_stored_row(comment=reply, token_hex="b" * 32)

            # Rollback inside atomic MUST NOT delete files on disk
            try:
                with transaction.atomic():
                    Comment.objects.filter(pk=root.pk).delete()
                    raise RuntimeError("abort-delete")
            except RuntimeError:
                pass
            self.assertTrue((self.root_dir / img_root.storage_key).is_file())
            self.assertTrue((self.root_dir / img_reply.storage_key).is_file())

            # Inject OSError on first unlink: MUST NOT raise out of commit AND sibling file MUST still unlink!
            real_unlink = os.unlink
            calls: list[str] = []

            def flaky_unlink(path_or_name, *args, **kwargs):
                calls.append(str(path_or_name))
                if str(path_or_name) == img_root.storage_key:
                    raise OSError("simulated EIO on first image")
                return real_unlink(path_or_name, *args, **kwargs)

            with patch("comments.image_storage.os.unlink", side_effect=flaky_unlink):
                Comment.objects.filter(pk=root.pk).delete()

            self.assertEqual(Comment.objects.count(), 0)
            self.assertEqual(CommentImage.objects.count(), 0)
            self.assertFalse((self.root_dir / img_reply.storage_key).exists())
            self.assertTrue((self.root_dir / img_root.storage_key).is_file())

    def test_backup_reference_protects_expired_staging_and_disk_reconcile_and_lock_prevents_race(
        self,
    ) -> None:
        with override_settings(
            COMMENT_IMAGES_ROOT=self.root_dir,
            SQLITE_BACKUPS_ROOT=self.backups_dir,
        ):
            # 1. Expired staging row whose storage_key is referenced in a retained SQLite backup snapshot B
            protected_staged = self._create_stored_row(
                comment=None,
                token_hex="c" * 32,
                age_seconds=STAGED_IMAGE_TTL_SECONDS + 120,
            )
            unprotected_staged = self._create_stored_row(
                comment=None,
                token_hex="d" * 32,
                age_seconds=STAGED_IMAGE_TTL_SECONDS + 120,
            )
            backup_db = self.backups_dir / "pre-rollback-20261217T000000_000000Z-v2.sqlite3"
            with sqlite3.connect(str(backup_db)) as bk_conn:
                bk_conn.execute(
                    "CREATE TABLE comments_commentimage (id INTEGER PRIMARY KEY, storage_key TEXT)"
                )
                bk_conn.execute(
                    "INSERT INTO comments_commentimage (storage_key) VALUES (?)",
                    (protected_staged.storage_key,),
                )
                bk_conn.commit()

            cleaned = cleanup_orphan_comment_images(batch_limit=20)
            self.assertEqual(cleaned, 2)
            self.assertEqual(CommentImage.objects.count(), 0)
            # Unprotected expired file is unlinked; backup-referenced file stays intact on disk!
            self.assertFalse((self.root_dir / unprotected_staged.storage_key).exists())
            self.assertTrue((self.root_dir / protected_staged.storage_key).is_file())

            # Default disk reconcile with grace=0 ALSO preserves backup-referenced file!
            stats_keep = reconcile_comment_images_storage(disk_grace_seconds=0)
            self.assertGreaterEqual(stats_keep["protected_by_backups"], 1)
            self.assertTrue((self.root_dir / protected_staged.storage_key).is_file())

            # 2. Shared upload lock LOCK_SH blocks disk reconcile LOCK_EX from deleting an in-flight upload!
            in_flight_ready = threading.Event()
            release_upload = threading.Event()
            reconcile_done = threading.Event()
            in_flight_meta_holder: list[str] = []

            def simulated_uploader() -> None:
                with comment_image_upload_shared_lock(root_dir=self.root_dir):
                    meta = sanitize_and_store_comment_image(
                        _make_png_bytes(), root_dir=self.root_dir
                    )
                    in_flight_meta_holder.append(meta.storage_key)
                    in_flight_ready.set()
                    release_upload.wait(timeout=5.0)
                    CommentImage.objects.create(
                        comment=None,
                        note_slug=SLUG_A,
                        uploader=None,
                        upload_token="e" * 32,
                        public_id=meta.public_id,
                        storage_key=meta.storage_key,
                        width=meta.width,
                        height=meta.height,
                        size_bytes=meta.size_bytes,
                        sort_order=0,
                    )

            t_up = threading.Thread(target=simulated_uploader)
            t_up.start()
            self.assertTrue(in_flight_ready.wait(timeout=5.0))

            def run_reconcile() -> None:
                reconcile_comment_images_storage(disk_grace_seconds=0)
                reconcile_done.set()

            t_rec = threading.Thread(target=run_reconcile)
            t_rec.start()
            # Reconcile must block on LOCK_EX while uploader holds LOCK_SH
            time.sleep(0.15)
            self.assertFalse(reconcile_done.is_set())
            release_upload.set()
            t_up.join(timeout=5.0)
            t_rec.join(timeout=5.0)
            self.assertTrue(reconcile_done.is_set())
            self.assertTrue((self.root_dir / in_flight_meta_holder[0]).is_file())

            # 3. Once backup snapshot ages out and is removed, reconcile reclaims unreferenced disk file
            backup_db.unlink()
            stats_reclaim = reconcile_comment_images_storage(disk_grace_seconds=0)
            self.assertEqual(stats_reclaim["disk_orphans_deleted"], 1)
            self.assertFalse((self.root_dir / protected_staged.storage_key).exists())

            # 4. Missing-file attached record detection and --prune-missing-records solidification
            pure_comment = Comment.objects.create(
                note_slug=SLUG_A,
                body=IMAGE_ONLY_BODY_PLACEHOLDER,
                body_is_placeholder=True,
            )
            missing_img = self._create_stored_row(
                comment=pure_comment, token_hex="f" * 32
            )
            (self.root_dir / missing_img.storage_key).unlink()
            rep_only = reconcile_comment_images_storage(
                disk_grace_seconds=0, prune_missing_records=False
            )
            self.assertEqual(rep_only["missing_attached_files"], 1)
            self.assertTrue(CommentImage.objects.filter(pk=missing_img.pk).exists())

            pruned = reconcile_comment_images_storage(
                disk_grace_seconds=0, prune_missing_records=True
            )
            self.assertEqual(pruned["missing_records_pruned"], 1)
            self.assertFalse(CommentImage.objects.filter(pk=missing_img.pk).exists())
            pure_comment.refresh_from_db()
            self.assertEqual(pure_comment.body, IMAGE_ONLY_BODY_PLACEHOLDER)
            self.assertFalse(pure_comment.body_is_placeholder)

    def test_0003_migration_preserves_sqlite_sequence_and_zero_fk_constraints(
        self,
    ) -> None:
        with connection.cursor() as cur:
            fks = cur.execute(
                'PRAGMA foreign_key_list("comments_commentimage")'
            ).fetchall()
        self.assertEqual(fks, [])

        with tempfile.TemporaryDirectory(prefix="cimg-mig-seq-") as tmp_dir:
            tmp_path = Path(tmp_dir)
            env = {
                **os.environ,
                "DJANGO_DOTENV_PATH": str(tmp_path / ".env.empty"),
                "DJANGO_DEBUG": "true",
                "DJANGO_ALLOWED_HOSTS": "127.0.0.1,localhost",
                "DJANGO_SETTINGS_MODULE": "config.settings",
                "SQLITE_PATH": str(tmp_path / "seq0003.sqlite3"),
                "DJANGO_CACHE_PATH": str(tmp_path / "cache"),
                "EMAIL_FILE_PATH": str(tmp_path / "mail"),
            }
            proc = subprocess.run(
                [sys.executable, "-c", _MIGRATION_0003_SEQ_SCRIPT],
                cwd=str(SERVER_DIR),
                env=env,
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            report = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertEqual(report["seq_before_0003"], 3)
            self.assertEqual(report["seq_after_0003"], 3)
            self.assertGreater(report["new_id_after_0003"], 3)
            self.assertEqual(report["seq_after_rev"], report["seq_before_rev"])
            self.assertGreater(report["new_id_after_rev"], report["seq_before_rev"])
            self.assertEqual(
                report["seq_empty_after_0003"], report["seq_empty_before_0003"]
            )
            self.assertGreater(
                report["new_id_empty_after_0003"], report["seq_empty_before_0003"]
            )
