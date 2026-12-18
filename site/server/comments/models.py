"""Comment model supporting both anonymous guests and verified members."""

from __future__ import annotations

from collections.abc import Collection
import contextlib
from datetime import timedelta
import os
from pathlib import Path
import stat
import time

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models, transaction
from django.db.models import Exists, F, OuterRef, Q, Value
from django.db.models.functions import Chr, Length, Replace, StrIndex, Trim
from django.db.models.lookups import Exact, GreaterThanOrEqual, LessThanOrEqual
from django.db.models.signals import post_delete
from django.dispatch import receiver
from django.utils import timezone

from comments.image_storage import (
    SAFE_STORAGE_KEY_RE,
    STAGED_IMAGE_TTL_SECONDS,
    UPLOAD_LOCK_FILENAME,
    collect_backup_referenced_storage_keys,
    comment_image_file_exists,
    comment_image_reconcile_exclusive_lock,
    delete_comment_image_file,
)

MAX_COMMENT_BODY_LENGTH = 1000
MAX_NOTE_SLUG_LENGTH = 120
GUEST_DISPLAY_NAME = "未登录用户"
IMAGE_ONLY_BODY_PLACEHOLDER = "[图片]"


def _trimmed_body_expression() -> Trim:
    """Fold ASCII CR/LF/TAB into spaces before SQLite TRIM as DB-level defense-in-depth.

    Note: SQLite's single-argument TRIM() only strips ASCII spaces (0x20), whereas
    Python's `str.strip()` in `Comment.clean_fields()` strips all Unicode whitespace
    (including full-width ideographic space `\u3000`). Both layers enforce non-blank text.
    """
    return Trim(
        Replace(
            Replace(
                Replace("body", Chr(13), Value(" ")),
                Chr(10),
                Value(" "),
            ),
            Chr(9),
            Value(" "),
        )
    )


class Comment(models.Model):
    """Public comment bound to a static note slug."""

    note_slug = models.SlugField(
        "札记标识",
        max_length=MAX_NOTE_SLUG_LENGTH,
        db_index=False,
    )
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        verbose_name="评论作者",
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="comments",
    )
    body = models.TextField(
        "评论正文",
        max_length=MAX_COMMENT_BODY_LENGTH,
    )
    body_is_placeholder = models.BooleanField(
        "正文是否为纯图占位",
        default=False,
        db_default=False,
    )
    created_at = models.DateTimeField(
        "创建时间",
        auto_now_add=True,
    )
    parent = models.ForeignKey(
        "self",
        verbose_name="所属主评论",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="replies",
        # 由下方 (parent, id) 复合索引覆盖，避免重复单列索引
        db_index=False,
    )
    reply_to = models.ForeignKey(
        "self",
        verbose_name="被回复的评论",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="reply_mentions",
        # 保留默认单列索引：SET NULL 级联时按 reply_to_id 定位被提及行
    )

    class Meta:
        verbose_name = "评论"
        verbose_name_plural = "评论"
        ordering = ("-id",)
        indexes = [
            models.Index(
                fields=["note_slug", "-id"],
                name="comments_note_slug_id_desc_idx",
            ),
            models.Index(
                fields=["parent", "id"],
                name="comments_parent_id_id_idx",
            ),
        ]
        constraints = [
            models.CheckConstraint(
                condition=(
                    ~Q(note_slug="")
                    & Exact(StrIndex("note_slug", Chr(0)), 0)
                    & Exact(StrIndex("body", Chr(0)), 0)
                    & GreaterThanOrEqual(Length(_trimmed_body_expression()), 1)
                    & LessThanOrEqual(Length("body"), MAX_COMMENT_BODY_LENGTH)
                ),
                name="comments_body_non_blank_and_max_length",
            ),
            # 两条结构规则合并成一条 CHECK：拆开会各自触发一次 SQLite 表重建。
            # 允许的形状只有两种——根评论（parent 与 reply_to 皆空）或回复
            # （parent 非空，且 reply_to 为空或与 parent 不是同一条评论）。
            models.CheckConstraint(
                condition=(
                    (Q(parent__isnull=True) & Q(reply_to__isnull=True))
                    | (
                        Q(parent__isnull=False)
                        & (Q(reply_to__isnull=True) | ~Q(reply_to=F("parent")))
                    )
                ),
                name="comments_reply_thread_shape",
            ),
        ]

    def clean_fields(self, exclude: Collection[str] | None = None) -> None:
        excluded = set(exclude or ())
        errors: dict[str, list[ValidationError | str]] = {}
        try:
            super().clean_fields(exclude=excluded)
        except ValidationError as exc:
            errors = exc.update_error_dict(errors)

        if "note_slug" not in excluded:
            raw_slug = self.note_slug if isinstance(self.note_slug, str) else ""
            if "note_slug" not in errors and (
                not raw_slug or not raw_slug.strip() or "\x00" in raw_slug
            ):
                errors.setdefault("note_slug", []).append(
                    "札记标识不能为空或包含非法控制字符。"
                )

        # Python str.strip() rejects all Unicode whitespace (including \u3000),
        # complementing SQLite's ASCII whitespace CheckConstraint at the DB layer.
        if "body" not in excluded:
            raw_body = self.body if isinstance(self.body, str) else ""
            if "\x00" in raw_body:
                errors.setdefault("body", []).append(
                    "评论正文不能包含空字符。"
                )
            elif len(raw_body.strip()) < 1:
                errors.setdefault("body", []).append(
                    "评论正文不能为空或仅包含空白字符。"
                )
            elif (
                "body" not in errors
                and len(raw_body) > MAX_COMMENT_BODY_LENGTH
            ):
                errors.setdefault("body", []).append(
                    f"评论正文长度不能超过 {MAX_COMMENT_BODY_LENGTH} 个字符。"
                )

        if errors:
            raise ValidationError(errors)

    def clean(self) -> None:
        """Enforce the cross-row rules of the two-level reply thread.

        The DB-level CHECK constraint only enforces the row shape; the rules
        below need other rows, so they are enforced here. Every lookup uses a
        safe query (filter(...).first()) instead of attribute access so a
        dangling foreign key raises ValidationError instead of DoesNotExist.
        """
        super().clean()
        errors: dict[str, list[ValidationError | str]] = {}

        if self.reply_to_id is not None and self.parent_id is None:
            errors.setdefault("reply_to", []).append(
                "回复必须归属于某条根评论，不能只指定被回复的评论。"
            )

        if self.parent_id is not None:
            parent_row = (
                Comment.objects.filter(pk=self.parent_id)
                .only("id", "parent_id", "note_slug")
                .first()
            )
            if parent_row is None:
                errors.setdefault("parent", []).append("所属主评论不存在。")
            else:
                if parent_row.parent_id is not None:
                    errors.setdefault("parent", []).append(
                        "所属主评论必须是根评论，不能是另一条回复。"
                    )
                if parent_row.note_slug != self.note_slug:
                    errors.setdefault("parent", []).append(
                        "所属主评论必须与当前评论属于同一札记。"
                    )

        if self.reply_to_id is not None:
            reply_row = (
                Comment.objects.filter(pk=self.reply_to_id).only("id", "parent_id").first()
            )
            if reply_row is None:
                errors.setdefault("reply_to", []).append("被回复的评论不存在。")
            elif reply_row.parent_id != self.parent_id:
                errors.setdefault("reply_to", []).append(
                    "被回复的评论必须与当前评论属于同一条回复线程。"
                )

        if self.pk is not None:
            if self.parent_id == self.pk:
                errors.setdefault("parent", []).append("评论不能以自身作为所属主评论。")
            if self.reply_to_id == self.pk:
                errors.setdefault("reply_to", []).append("评论不能以自身作为被回复的评论。")

        if errors:
            raise ValidationError(errors)

    def __str__(self) -> str:
        ident = self.pk if self.pk is not None else "new"
        return f"Comment #{ident} ({self.note_slug})"


class CommentImage(models.Model):
    """Sanitized WebP image attachment bound (or staged for binding) to a Comment."""

    comment = models.ForeignKey(
        Comment,
        verbose_name="所属评论",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="images",
        # Omit SQLite-level FK so sqlite_ops.py allows pure-code rollback without --restore-db.
        db_constraint=False,
        db_index=False,
    )
    note_slug = models.SlugField(
        "札记标识",
        max_length=MAX_NOTE_SLUG_LENGTH,
        db_index=False,
    )
    uploader = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        verbose_name="上传者",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
        db_constraint=False,
    )
    upload_token = models.CharField(
        "暂存绑定凭据",
        max_length=32,
        unique=True,
    )
    public_id = models.CharField(
        "公开标识",
        max_length=32,
        unique=True,
    )
    storage_key = models.CharField(
        "存储文件名",
        max_length=40,
        unique=True,
    )
    width = models.IntegerField("宽度(px)")
    height = models.IntegerField("高度(px)")
    size_bytes = models.IntegerField("字节大小")
    sort_order = models.IntegerField("排序序号", default=0)
    created_at = models.DateTimeField("创建时间", auto_now_add=True)

    class Meta:
        verbose_name = "评论图片"
        verbose_name_plural = "评论图片"
        ordering = ("sort_order", "id")
        indexes = [
            models.Index(
                fields=["comment", "sort_order", "id"],
                name="cimg_comment_order_id_idx",
            ),
            models.Index(
                fields=["comment", "created_at"],
                name="cimg_comment_created_idx",
            ),
        ]

    def __str__(self) -> str:
        ident = self.pk if self.pk is not None else "new"
        return f"CommentImage #{ident} ({self.storage_key})"


def _unlink_if_unreferenced_by_live_or_backups(storage_key: str) -> None:
    if CommentImage.objects.filter(storage_key=storage_key).exists():
        return
    if storage_key in collect_backup_referenced_storage_keys():
        return
    delete_comment_image_file(storage_key)


@receiver(post_delete, sender=CommentImage)
def _on_comment_image_deleted(sender: type[CommentImage], instance: CommentImage, **kwargs: object) -> None:
    del sender, kwargs
    storage_key = instance.storage_key
    if not storage_key or getattr(instance, "_skip_file_unlink", False):
        return
    # Active moderation/user deletion of an attached comment image removes the file immediately on commit;
    # automatic unattached staging eviction/expiry preserves files still referenced in retained SQLite backups.
    is_active_comment_delete = (
        instance.comment_id is not None
        and not getattr(instance, "_check_backups_before_unlink", False)
    )
    if is_active_comment_delete:
        transaction.on_commit(
            lambda key=storage_key: delete_comment_image_file(key),
            robust=True,
        )
    else:
        transaction.on_commit(
            lambda key=storage_key: _unlink_if_unreferenced_by_live_or_backups(key),
            robust=True,
        )


def cleanup_orphan_comment_images(*, batch_limit: int = 20) -> int:
    """Opportunistically clean expired unattached rows and dangling `comment_id` rows."""
    if batch_limit < 1:
        return 0
    cutoff = timezone.now() - timedelta(seconds=STAGED_IMAGE_TTL_SECONDS)
    expired_or_dangling = list(
        CommentImage.objects.annotate(
            comment_alive=Exists(Comment.objects.filter(pk=OuterRef("comment_id")))
        )
        .filter(
            Q(comment__isnull=True, created_at__lt=cutoff)
            | Q(comment__isnull=False, comment_alive=False)
        )
        .order_by("created_at", "id")[:batch_limit]
    )
    if not expired_or_dangling:
        return 0
    for row in expired_or_dangling:
        row._check_backups_before_unlink = True  # type: ignore[attr-defined]
        row.delete()
    return len(expired_or_dangling)


def reconcile_comment_images_storage(
    *,
    disk_grace_seconds: int = 900,
    prune_missing_records: bool = False,
    ignore_backups: bool = False,
    backups_dir: Path | None = None,
    root_dir: Path | None = None,
) -> dict[str, int]:
    """Three-way reconciliation across active SQLite DB, retained SQLite backups, and COMMENT_IMAGES_ROOT."""
    target_root = Path(
        root_dir if root_dir is not None else settings.COMMENT_IMAGES_ROOT
    )
    stats = {
        "expired_or_dangling_rows_deleted": 0,
        "missing_staged_rows_deleted": 0,
        "missing_attached_files": 0,
        "missing_records_pruned": 0,
        "disk_orphans_deleted": 0,
        "protected_by_backups": 0,
    }

    while True:
        removed = cleanup_orphan_comment_images(batch_limit=100)
        stats["expired_or_dangling_rows_deleted"] += removed
        if removed < 100:
            break

    for staged in list(CommentImage.objects.filter(comment__isnull=True)):
        if not comment_image_file_exists(staged.storage_key, root_dir=target_root):
            staged._skip_file_unlink = True  # type: ignore[attr-defined]
            staged.delete()
            stats["missing_staged_rows_deleted"] += 1

    affected_comment_ids: set[int] = set()
    for attached in list(CommentImage.objects.filter(comment__isnull=False)):
        if not comment_image_file_exists(attached.storage_key, root_dir=target_root):
            stats["missing_attached_files"] += 1
            if prune_missing_records:
                if attached.comment_id is not None:
                    affected_comment_ids.add(attached.comment_id)
                attached._skip_file_unlink = True  # type: ignore[attr-defined]
                attached.delete()
                stats["missing_records_pruned"] += 1

    if affected_comment_ids:
        for cid in affected_comment_ids:
            if not CommentImage.objects.filter(comment_id=cid).exists():
                Comment.objects.filter(
                    pk=cid, body_is_placeholder=True
                ).update(body_is_placeholder=False)

    if not target_root.exists() or target_root.is_symlink():
        return stats

    with comment_image_reconcile_exclusive_lock(root_dir=target_root):
        backup_keys = (
            set()
            if ignore_backups
            else collect_backup_referenced_storage_keys(backups_dir=backups_dir)
        )
        now_ts = time.time()
        dir_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
        dir_fd = os.open(str(target_root), dir_flags)
        try:
            scan_fd = os.dup(dir_fd)
            candidates: list[str] = []
            try:
                with os.scandir(scan_fd) as it:
                    for entry in it:
                        name = entry.name
                        if name == UPLOAD_LOCK_FILENAME:
                            continue
                        is_webp = bool(SAFE_STORAGE_KEY_RE.fullmatch(name))
                        is_tmp = name.startswith(".tmp.")
                        if not (is_webp or is_tmp):
                            continue
                        if entry.is_symlink():
                            continue
                        try:
                            st = entry.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        if not stat.S_ISREG(st.st_mode):
                            continue
                        if disk_grace_seconds > 0 and (now_ts - st.st_mtime) < disk_grace_seconds:
                            continue
                        candidates.append(name)
            finally:
                with contextlib.suppress(OSError):
                    os.close(scan_fd)

            for name in candidates:
                if SAFE_STORAGE_KEY_RE.fullmatch(name):
                    if CommentImage.objects.filter(storage_key=name).exists():
                        continue
                    if name in backup_keys:
                        stats["protected_by_backups"] += 1
                        continue
                with contextlib.suppress(OSError):
                    os.unlink(name, dir_fd=dir_fd)
                    stats["disk_orphans_deleted"] += 1
        finally:
            with contextlib.suppress(OSError):
                os.close(dir_fd)

    return stats
