"""Cursor-paginated read, create, and delete endpoints for note comments."""

from __future__ import annotations

import contextlib
from datetime import timedelta
import json
import os
import secrets
import unicodedata
from typing import Any

from allauth.account.models import EmailAddress
from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.exceptions import (
    RequestDataTooBig,
    TooManyFieldsSent,
    TooManyFilesSent,
    ValidationError,
)
from django.db import IntegrityError, transaction
from django.db.models import Count, Exists, OuterRef, Q, Subquery
from django.http import (
    FileResponse,
    HttpRequest,
    HttpResponse,
    JsonResponse,
    RawPostDataException,
)
from django.http.multipartparser import MultiPartParserError
from django.utils import timezone
from django.utils.http import parse_etags
from django.views.decorators.csrf import csrf_exempt, csrf_protect

from comments.capabilities import (
    is_comment_images_enabled,
    is_guest_comment_images_allowed,
)
from comments.image_storage import (
    MAX_COMMENT_IMAGE_BYTES,
    MAX_IMAGES_PER_COMMENT,
    MAX_IMAGE_UPLOAD_REQUEST_BYTES,
    MAX_PENDING_IMAGES_PER_MEMBER,
    SAFE_IMAGE_TOKEN_RE,
    SAFE_STORAGE_KEY_RE,
    STAGED_IMAGE_TTL_SECONDS,
    CommentImageValidationError,
    comment_image_file_exists,
    comment_image_upload_shared_lock,
    delete_comment_image_file,
    open_comment_image_fd,
    sanitize_and_store_comment_image,
)
from comments.models import (
    IMAGE_ONLY_BODY_PLACEHOLDER,
    MAX_COMMENT_BODY_LENGTH,
    Comment,
    CommentImage,
    cleanup_orphan_comment_images,
)
from comments.permissions import can_delete_comment
from comments.ratelimit import (
    consume_comment_image_rate_limit,
    consume_comment_rate_limit,
)
from comments.serializers import (
    load_images_by_comment_ids,
    serialize_comment,
    serialize_comment_image,
    serialize_root_comment,
)
from comments.slugs import get_valid_note_slugs
from config.http import empty_no_store, json_no_store

ALLOWED_COMMENTS_METHODS = ("GET", "HEAD", "POST")
ALLOWED_REPLIES_METHODS = ("GET", "HEAD")
ALLOWED_IMAGE_READ_METHODS = ("GET", "HEAD")
ALLOWED_IMAGE_UPLOAD_FORM_KEYS = frozenset({"slug", "expectedAuthorKind"})
COMMENT_IMAGE_PRIVATE_CACHE_CONTROL = "private, max-age=3600"
COMMENT_IMAGE_CSP = "default-src 'none'; sandbox"
PAGE_SIZE = 20
REPLY_PAGE_SIZE = 20
MAX_SQLITE_INT64 = (1 << 63) - 1
MAX_SQLITE_INT64_DIGITS = 19
MAX_COMMENT_REQUEST_BYTES = 16_384
ALLOWED_CREATE_KEYS = frozenset(
    {
        "body",
        "expectedAuthorKind",
        "website",
        "parentId",
        "replyToId",
        "imageTokens",
    }
)
ALLOWED_DELETE_KEYS = frozenset({"expectedReplyCount"})
REQUIRED_CREATE_KEYS = frozenset({"body", "expectedAuthorKind"})
VALID_AUTHOR_KINDS = frozenset({"guest", "member"})
FORBIDDEN_BODY_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Zl", "Zp"})
ALLOWED_EMOJI_JOINERS = frozenset({"\u200d", "\ufe0e", "\ufe0f"})
_AUTHOR_ONLY_FIELDS: tuple[str, ...] = (
    ("author__id", "author__display_name", "author__avatar_color")
    if any(f.name == "avatar_color" for f in get_user_model()._meta.local_fields)
    else ("author__id", "author__display_name")
)
_REPLY_TO_AUTHOR_ONLY_FIELDS: tuple[str, ...] = (
    (
        "reply_to__author__id",
        "reply_to__author__display_name",
        "reply_to__author__avatar_color",
    )
    if any(f.name == "avatar_color" for f in get_user_model()._meta.local_fields)
    else ("reply_to__author__id", "reply_to__author__display_name")
)
# Any query using .only() must carry every field the serializers touch, so
# rendering a page never falls back to a per-row lazy query.
_COMMENT_ONLY_FIELDS: tuple[str, ...] = (
    "id",
    "note_slug",
    "author_id",
    "body",
    "body_is_placeholder",
    "created_at",
    "parent_id",
    "reply_to_id",
    *_AUTHOR_ONLY_FIELDS,
    *_REPLY_TO_AUTHOR_ONLY_FIELDS,
)


def _parse_positive_cursor(request: HttpRequest, key: str) -> tuple[int | None, bool]:
    """Return `(cursor_id, is_valid)` parsed from `?<key>=<id>`.

    The cursor must be a single ASCII decimal integer inside the SQLite int64
    range; leading zeros are stripped (the `before` cursor is equally strict).
    """
    if key not in request.GET:
        return None, True

    raw_values = request.GET.getlist(key)
    if len(raw_values) != 1:
        return None, False

    raw = raw_values[0]
    if not raw or not raw.isascii() or not raw.isdigit():
        return None, False

    # Strip leading zeros and cap at 19 digits before int() so 4301+ digit inputs
    # never trigger Python's int_max_str_digits ValueError (500).
    normalized = raw.lstrip("0")
    if not normalized or len(normalized) > MAX_SQLITE_INT64_DIGITS:
        return None, False

    value = int(normalized)
    # A cursor is a positive integer: 0 and anything above int64 are invalid.
    # The normalization above already drops a bare "0"; the explicit lower
    # bound keeps the "positive integer" contract visible at this point.
    if value < 1 or value > MAX_SQLITE_INT64:
        return None, False
    return value, True


def _parse_before_cursor(request: HttpRequest) -> tuple[int | None, bool]:
    """Return `(before_id, is_valid)` parsed from `?before=<id>`."""
    return _parse_positive_cursor(request, "before")


def _parse_after_cursor(request: HttpRequest) -> tuple[int | None, bool]:
    """Return `(after_id, is_valid)` parsed from `?after=<id>`."""
    return _parse_positive_cursor(request, "after")


def _reject_json_constant(constant: str) -> None:
    raise ValueError(f"Unsupported JSON constant: {constant}")


class _OverlongJsonInt:
    """Sentinel for a JSON integer too long to fit the SQLite int64 range."""

    __slots__ = ()

    def __repr__(self) -> str:
        return "<overlong-json-int>"


_OVERLONG_JSON_INT = _OverlongJsonInt()


def _parse_bounded_json_int(raw: str) -> Any:
    """Parse a JSON integer without tripping Python's int_max_str_digits limit.

    Python refuses to convert very long decimal strings, which would turn an
    over-long reply target into a generic JSON parse error. Such integers
    become a sentinel instead, so the field validation below reports the
    documented reply-target error. Python's digit limit stays enabled.
    """
    if len(raw.lstrip("-")) > MAX_SQLITE_INT64_DIGITS:
        return _OVERLONG_JSON_INT
    return int(raw)


def _parse_create_payload(
    request: HttpRequest,
) -> tuple[dict[str, Any] | None, str | None]:
    raw_length = str(request.META.get("CONTENT_LENGTH", "") or "").strip()
    if raw_length:
        try:
            parsed_len = int(raw_length)
        except ValueError:
            return None, "请求体长度头无效。"
        if parsed_len < 0 or parsed_len > MAX_COMMENT_REQUEST_BYTES:
            return None, "请求体过大，请精简内容后重试。"

    if (request.content_type or "").lower() != "application/json":
        return None, "请求格式必须为 application/json。"

    try:
        raw_body = request.body
    except (RequestDataTooBig, RawPostDataException):
        return None, "请求体过大或无法读取，请精简内容后重试。"

    if len(raw_body) > MAX_COMMENT_REQUEST_BYTES:
        return None, "请求体过大，请精简内容后重试。"

    try:
        decoded = raw_body.decode("utf-8")
        payload = json.loads(
            decoded,
            parse_constant=_reject_json_constant,
            parse_int=_parse_bounded_json_int,
        )
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError, RecursionError):
        return None, "请求体 JSON 格式无效。"

    if not isinstance(payload, dict):
        return None, "请求体必须为 JSON 对象。"

    unknown_keys = set(payload.keys()) - ALLOWED_CREATE_KEYS
    if unknown_keys:
        return None, "请求包含未允许的字段。"

    if not REQUIRED_CREATE_KEYS.issubset(payload.keys()):
        return None, "请求缺少必填字段。"

    # The reply target is type-checked while parsing, before any database
    # lookup, so a malformed target never reaches the write transaction.
    for key in ("parentId", "replyToId"):
        if key not in payload:
            continue
        raw_target = payload[key]
        if isinstance(raw_target, bool) or not isinstance(raw_target, int):
            return None, "回复目标参数无效。"
        if raw_target < 1 or raw_target > MAX_SQLITE_INT64:
            return None, "回复目标参数无效。"

    if "replyToId" in payload and "parentId" not in payload:
        return None, "回复目标参数无效。"

    return payload, None


def _clean_comment_body(
    raw_body: Any, *, allow_empty: bool = False
) -> tuple[str, bool, str | None]:
    if not isinstance(raw_body, str):
        return "", False, "评论内容格式无效。"

    normalized = raw_body.replace("\r\n", "\n").replace("\r", "\n")
    for ch in normalized:
        if ch in ("\n", "\t") or ch in ALLOWED_EMOJI_JOINERS:
            continue
        if ch == "\x00" or unicodedata.category(ch) in FORBIDDEN_BODY_CATEGORIES:
            return "", False, "评论内容包含不支持的控制字符或不可见字符。"

    cleaned = normalized.strip()
    visible = "".join(
        ch
        for ch in cleaned
        if not ch.isspace() and ch not in ALLOWED_EMOJI_JOINERS
    )
    if len(cleaned) < 1 or not visible:
        if allow_empty:
            return "", True, None
        return "", False, "评论内容不能为空。"
    if len(cleaned) > MAX_COMMENT_BODY_LENGTH:
        return "", False, f"评论内容不能超过 {MAX_COMMENT_BODY_LENGTH} 个字符。"
    return cleaned, False, None


def _parse_image_tokens(
    payload: dict[str, Any],
) -> tuple[list[str] | None, JsonResponse | None]:
    if "imageTokens" not in payload:
        return [], None

    raw_tokens = payload["imageTokens"]
    if (
        not isinstance(raw_tokens, list)
        or len(raw_tokens) > MAX_IMAGES_PER_COMMENT
    ):
        return (
            None,
            json_no_store(
                {
                    "code": "invalid_images",
                    "message": f"单条评论最多附带 {MAX_IMAGES_PER_COMMENT} 张有效图片。",
                    "invalidTokens": [],
                },
                status=400,
            ),
        )

    seen: set[str] = set()
    bad_tokens: list[str] = []
    cleaned_tokens: list[str] = []
    has_non_str = False
    for entry in raw_tokens:
        if not isinstance(entry, str):
            has_non_str = True
            continue
        if not SAFE_IMAGE_TOKEN_RE.fullmatch(entry) or entry in seen:
            if entry not in bad_tokens:
                bad_tokens.append(entry)
            continue
        seen.add(entry)
        cleaned_tokens.append(entry)

    if has_non_str or bad_tokens:
        return (
            None,
            json_no_store(
                {
                    "code": "invalid_images",
                    "message": "图片暂存凭据格式无效或包含重复项。",
                    "invalidTokens": bad_tokens,
                },
                status=400,
            ),
        )
    return cleaned_tokens, None


class _ImageBindConflictError(Exception):
    def __init__(self, token: str) -> None:
        super().__init__(token)
        self.token = token


def _rate_limited_response(retry_after: int) -> JsonResponse:
    response = json_no_store(
        {
            "code": "rate_limited",
            "message": "评论提交过于频繁，请稍后再试。",
        },
        status=429,
    )
    response["Retry-After"] = str(retry_after)
    return response


def _image_rate_limited_response(retry_after: int) -> JsonResponse:
    response = json_no_store(
        {
            "code": "rate_limited",
            "message": "图片上传过于频繁，请稍后再试。",
        },
        status=429,
    )
    response["Retry-After"] = str(retry_after)
    return response


def _comment_images_disabled_response() -> JsonResponse:
    return json_no_store(
        {
            "code": "comment_images_disabled",
            "message": "当前暂不支持发送评论图片。",
        },
        status=503,
    )


def _guest_comment_images_disabled_response() -> JsonResponse:
    return json_no_store(
        {
            "code": "guest_comment_images_disabled",
            "message": "当前已暂停未登录访客上传评论图片，请登录后操作。",
        },
        status=403,
    )


def _list_note_comments_view(request: HttpRequest, slug: str) -> JsonResponse:
    if slug not in get_valid_note_slugs():
        return json_no_store(
            {
                "code": "note_not_found",
                "message": "未找到对应的札记。",
            },
            status=404,
        )

    before_id, cursor_ok = _parse_before_cursor(request)
    if not cursor_ok:
        return json_no_store(
            {
                "code": "invalid_cursor",
                "message": "分页游标参数无效。",
            },
            status=400,
        )

    viewer = request.user
    # The root page and the latest replies are two queries; wrapping both in
    # one transaction makes them read the same snapshot (SQLite runs every
    # atomic() as BEGIN IMMEDIATE, so the write lock is taken up front).
    with transaction.atomic():
        queryset = (
            Comment.objects.filter(note_slug=slug, parent__isnull=True)
            .select_related("author", "reply_to__author")
            .annotate(
                reply_count=Count("replies"),
                latest_reply_id=Subquery(
                    Comment.objects.filter(parent_id=OuterRef("pk"))
                    .order_by("-pk")
                    .values("pk")[:1]
                ),
                has_images=Exists(
                    CommentImage.objects.filter(comment_id=OuterRef("pk"))
                ),
            )
            .only(*_COMMENT_ONLY_FIELDS)
            .order_by("-pk")
        )
        if before_id is not None:
            queryset = queryset.filter(pk__lt=before_id)

        fetched = list(queryset[: PAGE_SIZE + 1])
        has_more = len(fetched) > PAGE_SIZE
        page_rows = fetched[:PAGE_SIZE]
        next_before = page_rows[-1].pk if has_more and page_rows else None

        # The second query is skipped entirely when no root comment has a reply.
        latest_reply_ids = [
            row.latest_reply_id for row in page_rows if row.latest_reply_id is not None
        ]
        latest_rows: dict[int, Comment] = {}
        if latest_reply_ids:
            latest_rows = {
                row.pk: row
                for row in Comment.objects.filter(pk__in=latest_reply_ids)
                .select_related("author", "reply_to__author")
                .annotate(
                    has_images=Exists(
                        CommentImage.objects.filter(comment_id=OuterRef("pk"))
                    )
                )
                .only(*_COMMENT_ONLY_FIELDS)
            }

        image_owner_ids = [
            row.pk
            for row in (*page_rows, *latest_rows.values())
            if getattr(row, "has_images", False)
        ]
        images_by_comment_id = (
            load_images_by_comment_ids(image_owner_ids)
            if image_owner_ids
            else {}
        )

        items = [
            serialize_root_comment(
                row,
                viewer=viewer,
                reply_count=row.reply_count,
                latest_reply=latest_rows.get(row.latest_reply_id),
                images_by_comment_id=images_by_comment_id,
            )
            for row in page_rows
        ]

    return json_no_store(
        {
            "items": items,
            "nextBefore": next_before,
            "repliesEnabled": True,
            "imagesEnabled": is_comment_images_enabled(),
        },
        status=200,
    )


@csrf_protect
def _create_note_comment_view(request: HttpRequest, slug: str) -> JsonResponse:
    if slug not in get_valid_note_slugs():
        return json_no_store(
            {
                "code": "note_not_found",
                "message": "未找到对应的札记。",
            },
            status=404,
        )

    payload, payload_error = _parse_create_payload(request)
    if payload is None:
        return json_no_store(
            {
                "code": "invalid_payload",
                "message": payload_error or "请求参数无效。",
            },
            status=400,
        )

    expected_kind = payload["expectedAuthorKind"]
    if not isinstance(expected_kind, str) or expected_kind not in VALID_AUTHOR_KINDS:
        return json_no_store(
            {
                "code": "invalid_payload",
                "message": "身份类型参数无效。",
            },
            status=400,
        )

    image_tokens, tokens_error = _parse_image_tokens(payload)
    if tokens_error is not None or image_tokens is None:
        assert tokens_error is not None
        return tokens_error

    if image_tokens and not is_comment_images_enabled():
        return _comment_images_disabled_response()

    user = request.user
    if user.is_authenticated and user.is_active:
        has_verified_email = bool(
            user.is_superuser
            or EmailAddress.objects.filter(user=user, verified=True).exists()
        )
        if not has_verified_email:
            return json_no_store(
                {
                    "code": "email_not_verified",
                    "message": "请先完成邮箱验证后再发表评论。",
                },
                status=403,
            )
        actual_kind = "member"
    else:
        actual_kind = "guest"

    if expected_kind != actual_kind:
        return json_no_store(
            {
                "code": "author_state_changed",
                "actualAuthorKind": actual_kind,
                "message": "当前登录状态已变化，请确认后再提交评论。",
            },
            status=409,
        )

    if actual_kind == "guest" and not settings.ALLOW_GUEST_COMMENTS:
        return json_no_store(
            {
                "code": "guest_comments_disabled",
                "message": "当前已暂停未登录访客发表评论，请登录后发言。",
            },
            status=403,
        )

    if actual_kind == "guest" and image_tokens and not is_guest_comment_images_allowed():
        return _guest_comment_images_disabled_response()

    rate_limit_user_id = user.pk if actual_kind == "member" else None
    if "website" in payload:
        raw_website = payload["website"]
        if not isinstance(raw_website, str):
            return json_no_store(
                {
                    "code": "invalid_payload",
                    "message": "校验字段格式无效。",
                },
                status=400,
            )
        if len(raw_website) > 0:
            allowed, retry_after = consume_comment_rate_limit(
                request, user_id=rate_limit_user_id
            )
            if not allowed:
                return _rate_limited_response(retry_after)
            return json_no_store(
                {
                    "code": "honeypot_triggered",
                    "message": "请求未通过安全校验。",
                },
                status=400,
            )

    cleaned_body, is_placeholder, body_error = _clean_comment_body(
        payload["body"], allow_empty=bool(image_tokens)
    )
    if body_error is not None:
        return json_no_store(
            {
                "code": "invalid_body",
                "message": body_error,
            },
            status=400,
        )

    parent_id = payload.get("parentId")
    reply_to_id = payload.get("replyToId")
    bound_image_payloads: list[dict[str, Any]] = []

    try:
        # The whole write (target lookup, image token validation, quota, insert,
        # and image binding) runs in one BEGIN IMMEDIATE transaction.
        with transaction.atomic():
            parent_row: Comment | None = None
            reply_to_row: Comment | None = None
            if parent_id is not None:
                parent_row = (
                    Comment.objects.filter(pk=parent_id)
                    .only("id", "note_slug", "parent_id")
                    .first()
                )
                if (
                    parent_row is None
                    or parent_row.parent_id is not None
                    or parent_row.note_slug != slug
                ):
                    return _comment_not_found_response()
                if reply_to_id is not None:
                    reply_to_row = (
                        Comment.objects.filter(pk=reply_to_id)
                        .select_related("author")
                        .only(
                            "id",
                            "parent_id",
                            "author_id",
                            *_AUTHOR_ONLY_FIELDS,
                        )
                        .first()
                    )
                    if reply_to_row is None or reply_to_row.parent_id != parent_id:
                        return _reply_target_not_found_response()

            ordered_images: list[CommentImage] = []
            if image_tokens:
                staged_by_token = {
                    img.upload_token: img
                    for img in CommentImage.objects.filter(
                        upload_token__in=image_tokens
                    )
                }
                cutoff = timezone.now() - timedelta(
                    seconds=STAGED_IMAGE_TTL_SECONDS
                )
                invalid_tokens: list[str] = []
                for tok in image_tokens:
                    img = staged_by_token.get(tok)
                    if (
                        img is None
                        or img.comment_id is not None
                        or img.note_slug != slug
                        or img.created_at < cutoff
                    ):
                        invalid_tokens.append(tok)
                        continue
                    if img.uploader_id is not None and (
                        actual_kind != "member" or img.uploader_id != user.pk
                    ):
                        invalid_tokens.append(tok)
                        continue
                    if not comment_image_file_exists(img.storage_key):
                        invalid_tokens.append(tok)
                        continue
                    ordered_images.append(img)

                if invalid_tokens:
                    return json_no_store(
                        {
                            "code": "invalid_images",
                            "message": "部分图片暂存已过期或无效，请重新上传后再试。",
                            "invalidTokens": invalid_tokens,
                        },
                        status=400,
                    )

            # Missing targets or invalid staged images must not consume text quota.
            allowed, retry_after = consume_comment_rate_limit(
                request, user_id=rate_limit_user_id
            )
            if not allowed:
                return _rate_limited_response(retry_after)

            author = user if actual_kind == "member" else None
            stored_body = (
                IMAGE_ONLY_BODY_PLACEHOLDER if is_placeholder else cleaned_body
            )
            comment = Comment(
                note_slug=slug,
                author=author,
                body=stored_body,
                body_is_placeholder=is_placeholder,
                parent=parent_row,
                reply_to=reply_to_row,
            )
            try:
                comment.full_clean()
            except ValidationError:
                return json_no_store(
                    {
                        "code": "invalid_body",
                        "message": "评论内容未通过校验。",
                    },
                    status=400,
                )
            comment.save()

            for idx, img in enumerate(ordered_images):
                updated = CommentImage.objects.filter(
                    pk=img.pk, comment__isnull=True
                ).update(comment_id=comment.pk, sort_order=idx)
                if updated != 1:
                    raise _ImageBindConflictError(img.upload_token)
                img.comment_id = comment.pk
                img.sort_order = idx
                bound_image_payloads.append(serialize_comment_image(img))
    except _ImageBindConflictError as exc:
        return json_no_store(
            {
                "code": "invalid_images",
                "message": "部分图片暂存已被使用或已过期，请重新上传后再试。",
                "invalidTokens": [exc.token],
            },
            status=400,
        )
    except IntegrityError:
        # The reply foreign keys are DEFERRABLE INITIALLY DEFERRED, so a
        # conflicting target only fails when the transaction commits.
        return _comment_not_found_response()

    images_map = (
        {comment.pk: bound_image_payloads}
        if bound_image_payloads and comment.pk is not None
        else None
    )
    if comment.parent_id is None:
        payload_out = serialize_root_comment(
            comment,
            viewer=user,
            reply_count=0,
            latest_reply=None,
            images_by_comment_id=images_map,
        )
    else:
        payload_out = serialize_comment(
            comment,
            viewer=user,
            images_by_comment_id=images_map,
        )

    return json_no_store(
        payload_out,
        status=201,
    )


@csrf_exempt
def note_comments_view(request: HttpRequest, slug: str) -> JsonResponse:
    """Dispatch GET/HEAD comment list or CSRF-enforced POST comment creation."""
    if request.method not in ALLOWED_COMMENTS_METHODS:
        response = json_no_store(
            {
                "code": "method_not_allowed",
                "message": "Method not allowed.",
            },
            status=405,
        )
        response["Allow"] = ", ".join(ALLOWED_COMMENTS_METHODS)
        return response

    if request.method == "POST":
        return _create_note_comment_view(request, slug)
    return _list_note_comments_view(request, slug)


def _list_comment_replies_view(request: HttpRequest, comment_id: str) -> JsonResponse:
    """Return one page of the reply thread plus the authoritative root summary."""
    parsed_id = _parse_positive_comment_id(comment_id)
    if parsed_id is None:
        return _comment_not_found_response()

    after_id, cursor_ok = _parse_after_cursor(request)
    if not cursor_ok:
        return json_no_store(
            {
                "code": "invalid_cursor",
                "message": "分页游标参数无效。",
            },
            status=400,
        )

    viewer = request.user
    # The root summary and the reply page are two queries; one transaction
    # makes both read the same snapshot.
    with transaction.atomic():
        # A single query fetches the root row and the latest reply row at once.
        summary_rows = list(
            Comment.objects.filter(
                Q(pk=parsed_id)
                | Q(
                    pk=Subquery(
                        Comment.objects.filter(parent_id=parsed_id)
                        .order_by("-pk")
                        .values("pk")[:1]
                    )
                )
            )
            .select_related("author", "reply_to__author")
            .annotate(
                reply_count=Count("replies"),
                has_images=Exists(
                    CommentImage.objects.filter(comment_id=OuterRef("pk"))
                ),
            )
            .only(*_COMMENT_ONLY_FIELDS)
            .order_by("-pk")
        )
        root_row = next((row for row in summary_rows if row.pk == parsed_id), None)
        if (
            root_row is None
            or root_row.parent_id is not None
            or root_row.note_slug not in get_valid_note_slugs()
        ):
            # Unknown, non-root or unpublished-note targets are indistinguishable.
            return _comment_not_found_response()
        latest_reply = next(
            (row for row in summary_rows if row.pk != parsed_id), None
        )

        page_queryset = (
            Comment.objects.filter(parent_id=parsed_id)
            .select_related("author", "reply_to__author")
            .annotate(
                has_images=Exists(
                    CommentImage.objects.filter(comment_id=OuterRef("pk"))
                )
            )
            .only(*_COMMENT_ONLY_FIELDS)
            .order_by("pk")
        )
        if after_id is not None:
            page_queryset = page_queryset.filter(pk__gt=after_id)
        fetched = list(page_queryset[: REPLY_PAGE_SIZE + 1])
        has_more = len(fetched) > REPLY_PAGE_SIZE
        page_rows = fetched[:REPLY_PAGE_SIZE]
        next_after = page_rows[-1].pk if has_more and page_rows else None

        image_owner_ids = [
            row.pk
            for row in (*summary_rows, *page_rows)
            if getattr(row, "has_images", False)
        ]
        images_by_comment_id = (
            load_images_by_comment_ids(image_owner_ids)
            if image_owner_ids
            else {}
        )

        root_payload = serialize_root_comment(
            root_row,
            viewer=viewer,
            reply_count=root_row.reply_count,
            latest_reply=latest_reply,
            images_by_comment_id=images_by_comment_id,
        )
        items = [
            serialize_comment(
                row, viewer=viewer, images_by_comment_id=images_by_comment_id
            )
            for row in page_rows
        ]

    return json_no_store(
        {
            "root": root_payload,
            "items": items,
            "nextAfter": next_after,
        },
        status=200,
    )


@csrf_exempt
def comment_replies_view(request: HttpRequest, comment_id: str) -> HttpResponse:
    """Dispatch the read-only GET/HEAD reply listing; other methods get 405."""
    if request.method not in ALLOWED_REPLIES_METHODS:
        response = json_no_store(
            {
                "code": "method_not_allowed",
                "message": "Method not allowed.",
            },
            status=405,
        )
        response["Allow"] = ", ".join(ALLOWED_REPLIES_METHODS)
        return response

    return _list_comment_replies_view(request, comment_id)


def _parse_positive_comment_id(raw_id: str) -> int | None:
    """Parse canonical positive SQLite int64 comment ID (rejecting leading zeros)."""
    if (
        not raw_id
        or not raw_id.isascii()
        or not raw_id.isdigit()
        or raw_id.startswith("0")
        or len(raw_id) > MAX_SQLITE_INT64_DIGITS
    ):
        return None

    value = int(raw_id)
    if value < 1 or value > MAX_SQLITE_INT64:
        return None
    return value


def _parse_delete_payload(request: HttpRequest) -> tuple[int | None, str | None]:
    """Return (expected_reply_count, error) parsed from the delete request body.

    The body may be empty, "{}" or {"expectedReplyCount": <non-negative int>}.
    Anything else (unknown fields, wrong types, negative counts) is a 400.
    """
    raw_length = str(request.META.get("CONTENT_LENGTH", "") or "").strip()
    if raw_length:
        try:
            parsed_len = int(raw_length)
        except ValueError:
            return None, "请求体长度头无效。"
        if parsed_len < 0 or parsed_len > MAX_COMMENT_REQUEST_BYTES:
            return None, "请求体过大，请精简内容后重试。"

    try:
        raw_body = request.body
    except (RequestDataTooBig, RawPostDataException):
        return None, "请求体过大或无法读取，请精简内容后重试。"

    if len(raw_body) > MAX_COMMENT_REQUEST_BYTES:
        return None, "请求体过大，请精简内容后重试。"

    if len(raw_body) == 0:
        return None, None

    if (request.content_type or "").lower() != "application/json":
        return None, "请求格式必须为 application/json。"

    try:
        decoded = raw_body.decode("utf-8")
        payload = json.loads(decoded, parse_constant=_reject_json_constant)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError, RecursionError):
        return None, "请求体 JSON 格式无效。"

    if not isinstance(payload, dict):
        return None, "请求体必须为 JSON 对象。"

    unknown_keys = set(payload.keys()) - ALLOWED_DELETE_KEYS
    if unknown_keys:
        return None, "请求包含未允许的字段。"

    if not payload:
        return None, None

    raw_count = payload["expectedReplyCount"]
    if isinstance(raw_count, bool) or not isinstance(raw_count, int) or raw_count < 0:
        return None, "回复数确认参数无效。"
    return raw_count, None


def _comment_not_found_response() -> JsonResponse:
    return json_no_store(
        {"code": "comment_not_found", "message": "未找到对应的评论。"},
        status=404,
    )


def _reply_target_not_found_response() -> JsonResponse:
    return json_no_store(
        {"code": "reply_target_not_found", "message": "未找到被回复的评论。"},
        status=404,
    )


@csrf_protect
def _delete_comment_post_view(
    request: HttpRequest, comment_id: str
) -> HttpResponse:
    expected_reply_count, payload_error = _parse_delete_payload(request)
    if payload_error is not None:
        return json_no_store(
            {"code": "invalid_payload", "message": payload_error},
            status=400,
        )

    user = request.user
    if not user.is_authenticated or not user.is_active:
        return json_no_store(
            {
                "code": "authentication_required",
                "message": "请先登录后再删除评论。",
            },
            status=401,
        )

    has_verified_email = bool(
        user.is_superuser
        or EmailAddress.objects.filter(user=user, verified=True).exists()
    )
    if not has_verified_email:
        return json_no_store(
            {
                "code": "email_not_verified",
                "message": "请先完成邮箱验证后再操作评论。",
            },
            status=403,
        )

    parsed_id = _parse_positive_comment_id(comment_id)
    if parsed_id is None:
        return _comment_not_found_response()

    try:
        with transaction.atomic():
            comment = (
                Comment.objects.only("id", "author_id", "parent_id")
                .filter(pk=parsed_id)
                .first()
            )
            if comment is None:
                return _comment_not_found_response()

            if not can_delete_comment(user, comment):
                return json_no_store(
                    {"code": "permission_denied", "message": "无权删除该条评论。"},
                    status=403,
                )

            if comment.parent_id is None:
                reply_count = Comment.objects.filter(parent_id=comment.pk).count()
                if reply_count > 0 and expected_reply_count != reply_count:
                    return json_no_store(
                        {
                            "code": "reply_count_changed",
                            "message": (
                                f"该评论下已有 {reply_count} 条回复，"
                                "请刷新后重新确认删除。"
                            ),
                            "replyCount": reply_count,
                        },
                        status=409,
                    )
            elif expected_reply_count not in (None, 0):
                return json_no_store(
                    {"code": "invalid_payload", "message": "回复数确认参数无效。"},
                    status=400,
                )

            deleted_count, _ = Comment.objects.filter(pk=comment.pk).delete()
            if deleted_count == 0:
                return _comment_not_found_response()
    except IntegrityError:
        # The reply foreign keys are DEFERRABLE INITIALLY DEFERRED, so a
        # conflicting reply only fails when the transaction commits.
        return json_no_store(
            {
                "code": "delete_conflict",
                "message": "评论状态已变化，请刷新后重试。",
            },
            status=409,
        )

    return empty_no_store(status=204)


@csrf_exempt
def delete_comment_view(
    request: HttpRequest, comment_id: str
) -> HttpResponse:
    """Dispatch CSRF-enforced POST comment deletion; reject non-POST with 405 JSON."""
    if request.method != "POST":
        response = json_no_store(
            {"code": "method_not_allowed", "message": "Method not allowed."},
            status=405,
        )
        response["Allow"] = "POST"
        return response

    return _delete_comment_post_view(request, comment_id)


def _image_too_large_response() -> JsonResponse:
    return json_no_store(
        {
            "code": "image_too_large",
            "message": "单张图片不能超过 5 MB。",
        },
        status=413,
    )


def _image_not_found_response() -> JsonResponse:
    return json_no_store(
        {
            "code": "image_not_found",
            "message": "未找到对应的评论图片。",
        },
        status=404,
    )


@csrf_protect
def _upload_comment_image_post_view(request: HttpRequest) -> JsonResponse:
    if not is_comment_images_enabled():
        return _comment_images_disabled_response()

    raw_length = str(request.META.get("CONTENT_LENGTH", "") or "").strip()
    try:
        parsed_len = int(raw_length)
    except ValueError:
        parsed_len = -1
    if parsed_len < 1 or parsed_len > MAX_IMAGE_UPLOAD_REQUEST_BYTES:
        return _image_too_large_response()

    if (request.content_type or "").lower() != "multipart/form-data":
        return json_no_store(
            {
                "code": "invalid_payload",
                "message": "请求格式必须为 multipart/form-data。",
            },
            status=400,
        )

    try:
        post_data = request.POST
        files_data = request.FILES
    except RequestDataTooBig:
        return _image_too_large_response()
    except (
        MultiPartParserError,
        TooManyFieldsSent,
        TooManyFilesSent,
        RawPostDataException,
    ):
        return json_no_store(
            {
                "code": "invalid_payload",
                "message": "图片上传表单格式无效。",
            },
            status=400,
        )

    if (
        set(post_data.keys()) != ALLOWED_IMAGE_UPLOAD_FORM_KEYS
        or len(post_data.getlist("slug")) != 1
        or len(post_data.getlist("expectedAuthorKind")) != 1
        or set(files_data.keys()) != {"image"}
        or len(files_data.getlist("image")) != 1
    ):
        return json_no_store(
            {
                "code": "invalid_payload",
                "message": "图片上传参数不合法。",
            },
            status=400,
        )

    slug = post_data["slug"]
    if slug not in get_valid_note_slugs():
        return json_no_store(
            {
                "code": "note_not_found",
                "message": "未找到对应的札记。",
            },
            status=404,
        )

    expected_kind = post_data["expectedAuthorKind"]
    if expected_kind not in VALID_AUTHOR_KINDS:
        return json_no_store(
            {
                "code": "invalid_payload",
                "message": "身份类型参数无效。",
            },
            status=400,
        )

    user = request.user
    if user.is_authenticated and user.is_active:
        has_verified_email = bool(
            user.is_superuser
            or EmailAddress.objects.filter(user=user, verified=True).exists()
        )
        if not has_verified_email:
            return json_no_store(
                {
                    "code": "email_not_verified",
                    "message": "请先完成邮箱验证后再上传评论图片。",
                },
                status=403,
            )
        actual_kind = "member"
    else:
        actual_kind = "guest"

    if expected_kind != actual_kind:
        return json_no_store(
            {
                "code": "author_state_changed",
                "actualAuthorKind": actual_kind,
                "message": "当前登录状态已变化，请确认后再上传图片。",
            },
            status=409,
        )

    if actual_kind == "guest":
        if not settings.ALLOW_GUEST_COMMENTS:
            return json_no_store(
                {
                    "code": "guest_comments_disabled",
                    "message": "当前已暂停未登录访客发表评论，请登录后发言。",
                },
                status=403,
            )
        if not is_guest_comment_images_allowed():
            return _guest_comment_images_disabled_response()

    rate_limit_user_id = user.pk if actual_kind == "member" else None
    allowed, retry_after = consume_comment_image_rate_limit(
        request, user_id=rate_limit_user_id
    )
    if not allowed:
        return _image_rate_limited_response(retry_after)

    uploaded_file = files_data["image"]
    if (
        getattr(uploaded_file, "size", None) is not None
        and int(uploaded_file.size) > MAX_COMMENT_IMAGE_BYTES
    ):
        return _image_too_large_response()

    raw_bytes = uploaded_file.read(MAX_COMMENT_IMAGE_BYTES + 1)
    if len(raw_bytes) > MAX_COMMENT_IMAGE_BYTES:
        return _image_too_large_response()

    upload_token = secrets.token_hex(16)
    with comment_image_upload_shared_lock():
        try:
            stored = sanitize_and_store_comment_image(raw_bytes)
        except CommentImageValidationError as exc:
            return json_no_store(
                {"code": exc.code, "message": exc.message},
                status=exc.status,
            )

        db_committed = False

        def _mark_committed() -> None:
            nonlocal db_committed
            db_committed = True

        try:
            with transaction.atomic():
                transaction.on_commit(_mark_committed)
                if actual_kind == "member":
                    cutoff = timezone.now() - timedelta(
                        seconds=STAGED_IMAGE_TTL_SECONDS
                    )
                    for expired_row in list(
                        CommentImage.objects.filter(
                            uploader_id=user.pk,
                            comment__isnull=True,
                            created_at__lt=cutoff,
                        )
                    ):
                        expired_row._check_backups_before_unlink = True  # type: ignore[attr-defined]
                        expired_row.delete()

                    pending_rows = list(
                        CommentImage.objects.filter(
                            uploader_id=user.pk,
                            comment__isnull=True,
                        ).order_by("created_at", "id")
                    )
                    overflow = (
                        len(pending_rows) - MAX_PENDING_IMAGES_PER_MEMBER + 1
                    )
                    if overflow > 0:
                        for old_row in pending_rows[:overflow]:
                            old_row._check_backups_before_unlink = True  # type: ignore[attr-defined]
                            old_row.delete()

                CommentImage.objects.create(
                    comment=None,
                    note_slug=slug,
                    uploader=user if actual_kind == "member" else None,
                    upload_token=upload_token,
                    public_id=stored.public_id,
                    storage_key=stored.storage_key,
                    width=stored.width,
                    height=stored.height,
                    size_bytes=stored.size_bytes,
                    sort_order=0,
                )
        except BaseException:
            if not db_committed:
                delete_comment_image_file(stored.storage_key)
            raise

    with contextlib.suppress(Exception):
        cleanup_orphan_comment_images(batch_limit=20)

    return json_no_store(
        {
            "uploadToken": upload_token,
            "width": stored.width,
            "height": stored.height,
            "sizeBytes": stored.size_bytes,
        },
        status=201,
    )


@csrf_exempt
def comment_images_upload_view(request: HttpRequest) -> JsonResponse:
    """Dispatch CSRF-enforced POST comment image uploads; reject non-POST with 405."""
    if request.method != "POST":
        response = json_no_store(
            {"code": "method_not_allowed", "message": "Method not allowed."},
            status=405,
        )
        response["Allow"] = "POST"
        return response

    raw_length = str(request.META.get("CONTENT_LENGTH", "") or "").strip()
    if raw_length:
        try:
            if int(raw_length) > MAX_IMAGE_UPLOAD_REQUEST_BYTES:
                return _image_too_large_response()
        except ValueError:
            return _image_too_large_response()

    return _upload_comment_image_post_view(request)


@csrf_exempt
def comment_image_file_view(request: HttpRequest, filename: str) -> HttpResponse:
    """Serve sanitized WebP files strictly for attached, live comments."""
    if request.method not in ALLOWED_IMAGE_READ_METHODS:
        response = json_no_store(
            {"code": "method_not_allowed", "message": "Method not allowed."},
            status=405,
        )
        response["Allow"] = ", ".join(ALLOWED_IMAGE_READ_METHODS)
        return response

    if not SAFE_STORAGE_KEY_RE.fullmatch(filename):
        return _image_not_found_response()

    img_row = (
        CommentImage.objects.annotate(
            parent_comment_exists=Exists(
                Comment.objects.filter(
                    pk=OuterRef("comment_id"),
                    note_slug=OuterRef("note_slug"),
                )
            )
        )
        .filter(storage_key=filename, comment_id__isnull=False)
        .only("id", "comment_id", "note_slug", "storage_key")
        .first()
    )
    if (
        img_row is None
        or not img_row.parent_comment_exists
        or img_row.note_slug not in get_valid_note_slugs()
    ):
        return _image_not_found_response()

    try:
        fd, st = open_comment_image_fd(filename)
    except FileNotFoundError:
        return _image_not_found_response()

    etag = f'"{filename}-{st.st_size}"'
    raw_inm = str(request.META.get("HTTP_IF_NONE_MATCH", "") or "").strip()
    inm_etags = parse_etags(raw_inm) if raw_inm else []
    if "*" in inm_etags or etag in inm_etags:
        with contextlib.suppress(OSError):
            os.close(fd)
        not_mod = HttpResponse(status=304)
        not_mod["ETag"] = etag
        not_mod["Cache-Control"] = COMMENT_IMAGE_PRIVATE_CACHE_CONTROL
        not_mod["X-Content-Type-Options"] = "nosniff"
        not_mod["Content-Security-Policy"] = COMMENT_IMAGE_CSP
        not_mod._preserve_private_cache_control = True  # type: ignore[attr-defined]
        return not_mod

    if request.method == "HEAD":
        with contextlib.suppress(OSError):
            os.close(fd)
        head_resp = HttpResponse(status=200, content_type="image/webp")
        head_resp["Content-Length"] = str(st.st_size)
        head_resp["ETag"] = etag
        head_resp["Cache-Control"] = COMMENT_IMAGE_PRIVATE_CACHE_CONTROL
        head_resp["X-Content-Type-Options"] = "nosniff"
        head_resp["Content-Security-Policy"] = COMMENT_IMAGE_CSP
        head_resp["Content-Disposition"] = "inline"
        head_resp._preserve_private_cache_control = True  # type: ignore[attr-defined]
        return head_resp

    try:
        file_obj = os.fdopen(fd, "rb")
    except BaseException:
        with contextlib.suppress(OSError):
            os.close(fd)
        raise

    try:
        resp = FileResponse(file_obj, content_type="image/webp")
    except BaseException:
        file_obj.close()
        raise

    resp["Content-Length"] = str(st.st_size)
    resp["ETag"] = etag
    resp["Cache-Control"] = COMMENT_IMAGE_PRIVATE_CACHE_CONTROL
    resp["X-Content-Type-Options"] = "nosniff"
    resp["Content-Security-Policy"] = COMMENT_IMAGE_CSP
    resp["Content-Disposition"] = "inline"
    resp._preserve_private_cache_control = True  # type: ignore[attr-defined]
    return resp
