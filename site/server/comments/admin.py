"""Admin registration for strictly read/delete-only Comment moderation."""

from __future__ import annotations

from django.contrib import admin
from django.db.models import Count, QuerySet
from django.http import HttpRequest
from django.utils.html import format_html_join

from comments.image_storage import SAFE_STORAGE_KEY_RE
from comments.models import GUEST_DISPLAY_NAME, Comment
from comments.permissions import can_delete_comment

BODY_PREVIEW_MAX_LENGTH = 60


def _is_active_comment_moderator(user: object) -> bool:
    return bool(
        getattr(user, "is_authenticated", False)
        and getattr(user, "is_active", False)
        and (
            getattr(user, "is_comment_admin", False)
            or getattr(user, "is_superuser", False)
        )
    )


@admin.register(Comment)
class CommentAdmin(admin.ModelAdmin):
    list_display = (
        "id",
        "note_slug",
        "author_display",
        "body_preview",
        "image_count_display",
        "created_at",
    )
    list_filter = ("note_slug", "created_at")
    list_select_related = ("author",)
    search_fields = ("note_slug", "body", "author__display_name", "author__email")
    readonly_fields = (
        "note_slug",
        "author",
        "body",
        "images_preview",
        "created_at",
        "parent",
        "reply_to",
    )

    def get_queryset(self, request: HttpRequest) -> QuerySet[Comment]:
        return super().get_queryset(request).annotate(_image_count=Count("images"))

    @admin.display(description="评论作者", ordering="author__display_name")
    def author_display(self, obj: Comment) -> str:
        if obj.author_id and obj.author:
            return obj.author.public_display_name
        return GUEST_DISPLAY_NAME

    @admin.display(description="正文摘要")
    def body_preview(self, obj: Comment) -> str:
        single_line = " ".join((obj.body or "").split())
        if len(single_line) <= BODY_PREVIEW_MAX_LENGTH:
            return single_line
        return f"{single_line[:BODY_PREVIEW_MAX_LENGTH]}…"

    @admin.display(description="图片数", ordering="_image_count")
    def image_count_display(self, obj: Comment) -> str:
        count = int(getattr(obj, "_image_count", 0) or 0)
        return f"{count} 张" if count > 0 else "—"

    @admin.display(description="评论配图")
    def images_preview(self, obj: Comment) -> str:
        if obj.pk is None:
            return "—"
        safe_urls = [
            f"/api/comments/images/{row.storage_key}"
            for row in obj.images.all().order_by("sort_order", "id")
            if SAFE_STORAGE_KEY_RE.fullmatch(row.storage_key)
        ]
        if not safe_urls:
            return "—"
        return format_html_join(
            " ",
            '<a href="{0}" target="_blank" rel="noopener noreferrer">'
            '<img src="{0}" alt="" style="max-height:96px;max-width:140px;'
            'border-radius:6px;vertical-align:middle;" /></a>',
            ((url,) for url in safe_urls),
        )

    def has_module_permission(self, request: HttpRequest) -> bool:
        if _is_active_comment_moderator(request.user):
            return True
        return super().has_module_permission(request)

    def has_view_permission(
        self, request: HttpRequest, obj: Comment | None = None
    ) -> bool:
        if _is_active_comment_moderator(request.user):
            return True
        return super().has_view_permission(request, obj)

    def has_delete_permission(
        self, request: HttpRequest, obj: Comment | None = None
    ) -> bool:
        if obj is not None:
            return can_delete_comment(request.user, obj)
        return _is_active_comment_moderator(request.user)

    def has_add_permission(self, request: HttpRequest) -> bool:
        del request
        return False

    def has_change_permission(
        self, request: HttpRequest, obj: Comment | None = None
    ) -> bool:
        del request, obj
        return False
