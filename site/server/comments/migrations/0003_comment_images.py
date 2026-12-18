# Hand-enhanced: preserves comments_comment AUTOINCREMENT sqlite_sequence across
# SQLite table rebuilds and declares db_constraint=False on CommentImage foreign
# keys so sqlite_ops.py allows zero-loss code-only rollback without --restore-db.

import django.db.models.deletion
from django.conf import settings
from django.db import migrations, models

_STASH_TABLE = "temp.comments_seq_stash_0003"


def _comment_db_table(apps):
    return apps.get_model("comments", "Comment")._meta.db_table


def _stash_comment_id_sequence(apps, schema_editor):
    db_table = _comment_db_table(apps)
    if schema_editor.connection.vendor != "sqlite":
        return
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(f"DROP TABLE IF EXISTS {_STASH_TABLE}")
        cursor.execute(f"CREATE TEMP TABLE {_STASH_TABLE} (seq INTEGER)")
        try:
            cursor.execute(
                "SELECT seq FROM sqlite_sequence WHERE name = %s",
                [db_table],
            )
            row = cursor.fetchone()
            cursor.execute(
                f"INSERT INTO {_STASH_TABLE} (seq) VALUES (%s)",
                [row[0] if row else None],
            )
        except Exception:
            cursor.execute(f"DROP TABLE IF EXISTS {_STASH_TABLE}")
            raise


def _restore_comment_id_sequence(apps, schema_editor):
    db_table = _comment_db_table(apps)
    if schema_editor.connection.vendor != "sqlite":
        return
    with schema_editor.connection.cursor() as cursor:
        try:
            cursor.execute(f"SELECT seq FROM {_STASH_TABLE}")
            row = cursor.fetchone()
            stashed = row[0] if row else None
            if stashed is not None:
                cursor.execute(
                    "UPDATE sqlite_sequence SET seq = MAX(seq, %s) WHERE name = %s",
                    [stashed, db_table],
                )
                cursor.execute(
                    "SELECT seq FROM sqlite_sequence WHERE name = %s",
                    [db_table],
                )
                if cursor.fetchone() is None:
                    cursor.execute(
                        "INSERT INTO sqlite_sequence (name, seq) VALUES (%s, %s)",
                        [db_table, stashed],
                    )
        finally:
            cursor.execute(f"DROP TABLE IF EXISTS {_STASH_TABLE}")


class Migration(migrations.Migration):

    dependencies = [
        ("comments", "0002_comment_replies"),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.RunPython(
            _stash_comment_id_sequence,
            _restore_comment_id_sequence,
        ),
        migrations.AddField(
            model_name="comment",
            name="body_is_placeholder",
            field=models.BooleanField(
                db_default=False,
                default=False,
                verbose_name="正文是否为纯图占位",
            ),
        ),
        migrations.CreateModel(
            name="CommentImage",
            fields=[
                (
                    "id",
                    models.BigAutoField(
                        auto_created=True,
                        primary_key=True,
                        serialize=False,
                        verbose_name="ID",
                    ),
                ),
                (
                    "note_slug",
                    models.SlugField(
                        db_index=False, max_length=120, verbose_name="札记标识"
                    ),
                ),
                (
                    "upload_token",
                    models.CharField(
                        max_length=32, unique=True, verbose_name="暂存绑定凭据"
                    ),
                ),
                (
                    "public_id",
                    models.CharField(
                        max_length=32, unique=True, verbose_name="公开标识"
                    ),
                ),
                (
                    "storage_key",
                    models.CharField(
                        max_length=40, unique=True, verbose_name="存储文件名"
                    ),
                ),
                ("width", models.IntegerField(verbose_name="宽度(px)")),
                ("height", models.IntegerField(verbose_name="高度(px)")),
                ("size_bytes", models.IntegerField(verbose_name="字节大小")),
                ("sort_order", models.IntegerField(default=0, verbose_name="排序序号")),
                (
                    "created_at",
                    models.DateTimeField(auto_now_add=True, verbose_name="创建时间"),
                ),
                (
                    "comment",
                    models.ForeignKey(
                        blank=True,
                        db_constraint=False,
                        db_index=False,
                        null=True,
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="images",
                        to="comments.comment",
                        verbose_name="所属评论",
                    ),
                ),
                (
                    "uploader",
                    models.ForeignKey(
                        blank=True,
                        db_constraint=False,
                        null=True,
                        on_delete=django.db.models.deletion.SET_NULL,
                        related_name="+",
                        to=settings.AUTH_USER_MODEL,
                        verbose_name="上传者",
                    ),
                ),
            ],
            options={
                "verbose_name": "评论图片",
                "verbose_name_plural": "评论图片",
                "ordering": ("sort_order", "id"),
                "indexes": [
                    models.Index(
                        fields=["comment", "sort_order", "id"],
                        name="cimg_comment_order_id_idx",
                    ),
                    models.Index(
                        fields=["comment", "created_at"],
                        name="cimg_comment_created_idx",
                    ),
                ],
            },
        ),
        migrations.RunPython(
            _restore_comment_id_sequence,
            _stash_comment_id_sequence,
        ),
    ]
