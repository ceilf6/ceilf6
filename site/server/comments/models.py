"""Comment model supporting both anonymous guests and verified members."""

from __future__ import annotations

from collections.abc import Collection

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models
from django.db.models import F, Q, Value
from django.db.models.functions import Chr, Length, Replace, StrIndex, Trim
from django.db.models.lookups import Exact, GreaterThanOrEqual, LessThanOrEqual

MAX_COMMENT_BODY_LENGTH = 1000
MAX_NOTE_SLUG_LENGTH = 120
GUEST_DISPLAY_NAME = "未登录用户"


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
