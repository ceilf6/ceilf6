"""JSON serialization helpers for public comment payloads (zero email/username leak)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from django.utils import timezone

from accounts.avatar import resolve_avatar_color
from comments.models import GUEST_DISPLAY_NAME, Comment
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


def serialize_comment(comment: Comment, *, viewer: Any) -> dict[str, Any]:
    """Serialize the base comment shape shared by root comments and replies."""
    return {
        "id": comment.pk,
        "body": comment.body,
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
) -> dict[str, Any]:
    """Serialize a root comment: the base shape plus its reply summary.

    `latestReply` is serialized with the base shape only (single level).
    """
    payload = serialize_comment(comment, viewer=viewer)
    payload["replyCount"] = reply_count
    payload["latestReply"] = (
        serialize_comment(latest_reply, viewer=viewer)
        if latest_reply is not None
        else None
    )
    return payload
