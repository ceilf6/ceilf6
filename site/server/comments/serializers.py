"""JSON serialization helpers for public comment payloads (zero email/username leak)."""

from __future__ import annotations

from collections.abc import Collection, Mapping
from datetime import UTC, datetime
from typing import Any

from django.utils import timezone

from accounts.avatar import resolve_avatar_color
from comments.models import GUEST_DISPLAY_NAME, Comment, CommentImage
from comments.permissions import can_delete_comment


def format_utc_iso(dt: datetime) -> str:
    """Format datetime as UTC ISO-8601 timestamp ending with `Z`."""
    if timezone.is_naive(dt):
        utc_dt = dt.replace(tzinfo=UTC)
    else:
        utc_dt = dt.astimezone(UTC)
    return utc_dt.isoformat().replace("+00:00", "Z")


def serialize_comment_author(comment: Comment) -> dict[str, Any]:
    """Serialize comment author while never exposing email or internal opaque username."""
    if comment.author_id is None:
        return {
            "kind": "guest",
            "id": None,
            "displayName": GUEST_DISPLAY_NAME,
            "avatarColor": None,
        }

    author = comment.author
    assert author is not None
    return {
        "kind": "member",
        "id": author.pk,
        "displayName": author.public_display_name,
        "avatarColor": resolve_avatar_color(
            author.pk, getattr(author, "avatar_color", "")
        ),
    }


def serialize_reply_target(comment: Comment) -> dict[str, Any] | None:
    """Serialize the replied-to comment as `{id, author}` (never email/username).

    Callers must load `reply_to__author` (select_related) so the target never
    triggers a per-row lazy query.
    """
    if comment.reply_to_id is None:
        return None

    reply_to = comment.reply_to
    if reply_to is None:
        return None
    return {
        "id": reply_to.pk,
        "author": serialize_comment_author(reply_to),
    }


def serialize_comment_image(image: CommentImage) -> dict[str, Any]:
    """Serialize a bound comment image without exposing internal `upload_token`."""
    return {
        "id": image.public_id,
        "url": f"/api/comments/images/{image.storage_key}",
        "width": image.width,
        "height": image.height,
    }


def load_images_by_comment_ids(
    comment_ids: Collection[int],
) -> dict[int, list[dict[str, Any]]]:
    """Batch-load serialized image attachments for the given comment IDs in one query."""
    if not comment_ids:
        return {}

    grouped: dict[int, list[dict[str, Any]]] = {}
    rows = (
        CommentImage.objects.filter(comment_id__in=comment_ids)
        .only(
            "comment_id",
            "public_id",
            "storage_key",
            "width",
            "height",
            "sort_order",
            "id",
        )
        .order_by("sort_order", "id")
    )
    for row in rows:
        if row.comment_id is None:
            continue
        grouped.setdefault(row.comment_id, []).append(serialize_comment_image(row))
    return grouped


def serialize_comment(
    comment: Comment,
    *,
    viewer: Any,
    images_by_comment_id: Mapping[int, list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Serialize the base comment shape shared by root comments and replies."""
    images: list[dict[str, Any]] = []
    if images_by_comment_id is not None and comment.pk is not None:
        images = list(images_by_comment_id.get(comment.pk, []))

    return {
        "id": comment.pk,
        "body": comment.body,
        "bodyIsPlaceholder": bool(getattr(comment, "body_is_placeholder", False)),
        "images": images,
        "createdAt": format_utc_iso(comment.created_at),
        "canDelete": can_delete_comment(viewer, comment),
        "author": serialize_comment_author(comment),
        "parentId": comment.parent_id,
        "replyTo": serialize_reply_target(comment),
    }


def serialize_root_comment(
    comment: Comment,
    *,
    viewer: Any,
    reply_count: int,
    latest_reply: Comment | None,
    images_by_comment_id: Mapping[int, list[dict[str, Any]]] | None = None,
) -> dict[str, Any]:
    """Serialize a root comment: the base shape plus its reply summary.

    `latestReply` is serialized with the base shape only (single level).
    """
    payload = serialize_comment(
        comment, viewer=viewer, images_by_comment_id=images_by_comment_id
    )
    payload["replyCount"] = reply_count
    payload["latestReply"] = (
        serialize_comment(
            latest_reply,
            viewer=viewer,
            images_by_comment_id=images_by_comment_id,
        )
        if latest_reply is not None
        else None
    )
    return payload
