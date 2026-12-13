"""Custom User model decoupling public nickname from private login email."""

from __future__ import annotations

import unicodedata
from typing import Any

from django.contrib.auth.models import AbstractUser
from django.core.exceptions import ValidationError
from django.db import models
from django.db.models.functions import Lower
from django.db.models.signals import post_delete
from django.dispatch import receiver

from accounts.avatar import AVATAR_CHOICES

MAX_DISPLAY_NAME_LENGTH = 64
FORBIDDEN_UNICODE_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Zl", "Zp"})
FORBIDDEN_LINK_SUBSTRINGS = ("://", "http:", "https:", "www.")


def normalize_display_name(raw: str | None) -> str:
    """Normalize public nickname with NFKC and trim surrounding whitespace."""
    return unicodedata.normalize("NFKC", raw or "").strip()


def validate_safe_display_name(value: str) -> None:
    """Reject overlong NFKC expansions, control/zero-width chars, and URLs."""
    normalized = normalize_display_name(value)
    if len(normalized) > MAX_DISPLAY_NAME_LENGTH:
        raise ValidationError(
            f"公开昵称长度不能超过 {MAX_DISPLAY_NAME_LENGTH} 个字符。"
        )
    for ch in normalized:
        if (
            ch in {"\r", "\n"}
            or unicodedata.category(ch) in FORBIDDEN_UNICODE_CATEGORIES
        ):
            raise ValidationError(
                "公开昵称不能包含换行符、控制字符或不可见格式字符。"
            )
    lowered = normalized.lower()
    if any(token in lowered for token in FORBIDDEN_LINK_SUBSTRINGS):
        raise ValidationError("公开昵称不能包含链接或网址。")


class PrivateTag(models.Model):
    name = models.CharField("名称", max_length=32, unique=True)

    class Meta:
        ordering = ("name",)
        verbose_name = verbose_name_plural = "私有标签"
        default_permissions = ()

    def __str__(self) -> str:
        return self.name


class User(AbstractUser):
    """Site user with public nickname isolated from private login email."""

    display_name = models.CharField(
        "公开昵称",
        max_length=MAX_DISPLAY_NAME_LENGTH,
        blank=True,
        default="",
        validators=[validate_safe_display_name],
        help_text="对外展示的公开昵称，与私有登录邮箱分离。",
    )
    # As for TokenSigProfile.user, older releases must still be able to
    # write accounts_user after a code-only rollback (SQLite schema gate).
    private_tags = models.ManyToManyField(
        PrivateTag, related_name="+", blank=True, editable=False, db_constraint=False
    )
    is_comment_admin = models.BooleanField(
        "站主评论管理权限",
        default=False,
        help_text="标记该账号具备站主评论治理权限（由 grant_comment_admin 命令显式授予或撤销）。",
    )
    avatar_color = models.CharField(
        "头像底色",
        max_length=16,
        blank=True,
        default="",
        db_default="",
        choices=AVATAR_CHOICES,
        help_text="预设头像底色键名，空字符串表示按账号 ID 自动分配。",
    )

    class Meta(AbstractUser.Meta):
        verbose_name = "用户"
        verbose_name_plural = "用户"
        constraints = [
            models.UniqueConstraint(
                Lower("email"),
                condition=~models.Q(email=""),
                name="accounts_user_unique_non_empty_email_ci",
            ),
        ]

    def _normalize_identity_fields(self) -> None:
        self.email = (self.email or "").strip().lower()
        self.display_name = normalize_display_name(self.display_name)

    def clean(self) -> None:
        self._normalize_identity_fields()
        super().clean()

    def save(self, *args: Any, **kwargs: Any) -> None:
        self._normalize_identity_fields()
        super().save(*args, **kwargs)

    @property
    def public_display_name(self) -> str:
        """Return NFKC-normalized public nickname without exposing email or opaque username."""
        cleaned = normalize_display_name(self.display_name)
        if cleaned:
            return cleaned
        if self.pk is not None:
            return f"用户 #{self.pk}"
        return "用户"

    def __str__(self) -> str:
        """Return internal label for Django Admin and CLI output (never exposing email)."""
        cleaned_display_name = normalize_display_name(self.display_name)
        if cleaned_display_name:
            return cleaned_display_name
        username = (self.get_username() or "").strip()
        if username and "@" not in username:
            return username
        if self.pk is not None:
            return f"user-{self.pk}"
        return "user"


def delete_unused_tags(using: str) -> None:
    links = User.private_tags.through.objects.using(using)
    # A pre-tag release may have deleted users during a code-only rollback.
    links.exclude(user_id__in=User.objects.using(using).values("pk")).delete()
    PrivateTag.objects.using(using).exclude(pk__in=links.values("privatetag_id")).delete()


@receiver(post_delete, sender=User)
def _cleanup_tags_after_user_deletion(sender, using: str, **kwargs: Any) -> None:
    # Cascades remove through rows without firing m2m_changed.
    delete_unused_tags(using)
