"""HTTP views for `/api/creation/*` visitor endpoints and machine sync endpoints."""

from __future__ import annotations

import json
import re
from typing import Any

from django.core.exceptions import ValidationError
from django.db import transaction
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt

from comments.ratelimit import get_client_ip
from config.http import json_no_store
from creation.inputs import (
    MAX_INPUT_BODY_BYTES,
    cancel_session_input_in_tx,
    claim_next_session_input,
    enqueue_session_input_in_tx,
    heartbeat_session_input,
    list_session_inputs_readonly,
)
from creation.models import (
    PASSCODE_SCOPE_READ,
    PASSCODE_SCOPE_WRITE,
    CreationSyncToken,
    SyncedSession,
    SyncedSessionAccess,
    SyncedSessionAccessScope,
    SyncedSessionInputPolicy,
    SyncedSessionPasscode,
    SyncedSessionStep,
    SyncedSessionTombstone,
    validate_session_slug,
)
from creation.ratelimit import (
    consume_session_input_rate_limit,
    consume_sync_input_ip_rate_limit,
    consume_sync_input_token_rate_limit,
    consume_sync_ip_rate_limit,
    consume_sync_token_rate_limit,
    consume_unlock_rate_limit,
)
from creation.reports import (
    decode_report_request_body,
    get_report_meta_in_transaction,
    read_active_report_row_for_unlocked_session,
    serialize_report_row,
    upsert_session_report_in_transaction,
)
from creation.services import (
    GENERATION_HEX_RE,
    MAX_SYNC_BODY_BYTES,
    MAX_UNLOCK_BODY_BYTES,
    UNLOCK_COOKIE_NAME,
    SessionAccessDecision,
    SyncRejectError,
    apply_step_view_mode_filter,
    parse_step_view_mode,
    build_unlocked_initial_payload,
    can_view_all_creation_sessions,
    delete_unlock_cookie,
    hash_sync_token,
    ingest_sync_batch,
    is_creation_disabled,
    is_creation_input_disabled,
    load_unlock_cookie_map,
    resolve_session_access_decision,
    serialize_public_session_card,
    serialize_step,
    serialize_unlocked_session,
    validate_source_identity,
    verify_session_passcode_with_scope,
    write_unlock_cookie,
)

DECIMAL_UINT_RE = re.compile(r"^\d+$")
OPEN_AFTER_INT_RE = re.compile(r"^-?\d+$")


def _service_unavailable_response() -> JsonResponse:
    return json_no_store(
        {
            "error": "service_unavailable",
            "message": "研究创作实时同步服务维护中，请稍后再试。",
        },
        status=503,
    )


def _method_not_allowed_response(allowed: str) -> JsonResponse:
    res = json_no_store(
        {"error": "method_not_allowed", "message": "不支持的请求方法。"},
        status=405,
    )
    res["Allow"] = allowed
    return res


def _reject_json_constant(constant: str) -> Any:
    raise ValueError(f"Unsupported JSON constant: {constant}")


def _is_json_content_type(request: HttpRequest) -> bool:
    raw_ct = (request.META.get("CONTENT_TYPE") or "").split(";", 1)[0].strip().lower()
    return raw_ct == "application/json"


def _parse_strict_json_object(raw_body: bytes) -> dict[str, Any] | None:
    try:
        decoded = raw_body.decode("utf-8")
        parsed = json.loads(decoded, parse_constant=_reject_json_constant)
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(parsed, dict):
        return None
    return parsed


def get_visible_session_or_404(
    request: HttpRequest, slug: str
) -> tuple[SyncedSession | None, JsonResponse | None]:
    """Validate slug and check publication visibility (404 for invalid/unpublished to non-owners)."""
    try:
        validate_session_slug(slug)
    except ValidationError:
        return None, json_no_store(
            {"error": "not_found", "message": "请求的研究会话不存在或尚未公开。"},
            status=404,
        )

    session = SyncedSession.objects.filter(slug=slug).first()
    if session is None:
        return None, json_no_store(
            {"error": "not_found", "message": "请求的研究会话不存在或尚未公开。"},
            status=404,
        )
    if not session.is_published and not can_view_all_creation_sessions(
        getattr(request, "user", None)
    ):
        return None, json_no_store(
            {"error": "not_found", "message": "请求的研究会话不存在或尚未公开。"},
            status=404,
        )
    return session, None


def sessions_list_view(request: HttpRequest) -> HttpResponse:
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "GET":
        return _method_not_allowed_response("GET")

    qs = SyncedSession.objects.all()
    if not can_view_all_creation_sessions(getattr(request, "user", None)):
        qs = qs.filter(is_published=True, is_listed=True)

    now = timezone.now()
    cards = [
        serialize_public_session_card(session, request=request, now=now)
        for session in qs
    ]
    return json_no_store({"sessions": cards}, status=200)


def session_detail_view(request: HttpRequest, slug: str) -> HttpResponse:
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "GET":
        return _method_not_allowed_response("GET")

    session, err_res = get_visible_session_or_404(request, slug)
    if err_res is not None or session is None:
        return err_res  # type: ignore[return-value]

    try:
        view_mode = parse_step_view_mode(request.GET.get("mode"))
    except ValueError:
        return json_no_store(
            {"error": "invalid_mode", "message": "视图模式 mode 仅支持 dialogue 或 full。"},
            status=400,
        )

    decision = resolve_session_access_decision(request, session)
    if not decision.unlocked:
        return json_no_store(
            {
                "session": serialize_public_session_card(
                    session,
                    request=request,
                    access_override=(False, None),
                )
            },
            status=200,
        )

    payload = build_unlocked_initial_payload(
        session,
        request=request,
        unlock_method=decision.unlock_method,
        access_decision=decision,
        view_mode=view_mode,
    )
    return json_no_store(payload, status=200)


def session_steps_view(request: HttpRequest, slug: str) -> HttpResponse:
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "GET":
        return _method_not_allowed_response("GET")

    session, err_res = get_visible_session_or_404(request, slug)
    if err_res is not None or session is None:
        return err_res  # type: ignore[return-value]

    decision = resolve_session_access_decision(request, session)
    if not decision.unlocked:
        return json_no_store(
            {
                "error": "passcode_required",
                "message": "该研究会话受授权码保护，请先解锁后查看。",
            },
            status=403,
        )

    try:
        view_mode = parse_step_view_mode(request.GET.get("mode"))
    except ValueError:
        return json_no_store(
            {"error": "invalid_mode", "message": "视图模式 mode 仅支持 dialogue 或 full。"},
            status=400,
        )

    raw_gen = (request.GET.get("generation") or "").strip()
    if not GENERATION_HEX_RE.fullmatch(raw_gen):
        return json_no_store(
            {
                "error": "invalid_cursor",
                "message": "缺少或非法的会话代次 generation。",
            },
            status=400,
        )

    raw_limit = request.GET.get("limit")
    if raw_limit is None or raw_limit == "":
        limit = 80
    elif not DECIMAL_UINT_RE.fullmatch(raw_limit):
        return json_no_store(
            {"error": "invalid_limit", "message": "分页大小 limit 须为 1..120 的整数。"},
            status=400,
        )
    else:
        limit = int(raw_limit)
        if not (1 <= limit <= 120):
            return json_no_store(
                {"error": "invalid_limit", "message": "分页大小 limit 须为 1..120 的整数。"},
                status=400,
            )

    has_since = "since_revision" in request.GET
    has_before = "before" in request.GET
    if has_since == has_before:
        return json_no_store(
            {
                "error": "invalid_cursor",
                "message": "必须且只能提供 since_revision 或 before 游标之一。",
            },
            status=400,
        )

    since_rev: int | None = None
    before_idx: int | None = None
    if has_since:
        raw_since = request.GET.get("since_revision", "")
        if not DECIMAL_UINT_RE.fullmatch(raw_since):
            return json_no_store(
                {"error": "invalid_cursor", "message": "since_revision 须为非负整数。"},
                status=400,
            )
        since_rev = int(raw_since)
    else:
        raw_before = request.GET.get("before", "")
        if not DECIMAL_UINT_RE.fullmatch(raw_before):
            return json_no_store(
                {"error": "invalid_cursor", "message": "before 须为非负整数。"},
                status=400,
            )
        before_idx = int(raw_before)

    session_pk = session.pk
    gen = session.generation
    snap_rev = session.current_revision
    serialized_session = serialize_unlocked_session(
        session,
        request=request,
        unlock_method=decision.unlock_method,
        access_decision=decision,
    )

    if raw_gen != gen or (since_rev is not None and since_rev > snap_rev):
        return json_no_store(
            {
                "resyncRequired": True,
                "session": serialized_session,
                "steps": [],
                "pagination": {
                    "generation": gen,
                    "currentRevision": snap_rev,
                    "nextRevision": snap_rev,
                    "hasMoreRevisions": False,
                    "hasMoreHistory": False,
                    "nextBeforeStepIndex": None,
                },
            },
            status=200,
        )

    if since_rev is not None:
        if since_rev == snap_rev:
            return json_no_store(
                {
                    "resyncRequired": False,
                    "session": serialized_session,
                    "steps": [],
                    "pagination": {
                        "generation": gen,
                        "currentRevision": snap_rev,
                        "viewMode": view_mode,
                        "nextRevision": snap_rev,
                        "hasMoreRevisions": False,
                    },
                },
                status=200,
            )

        rows = list(
            apply_step_view_mode_filter(
                SyncedSessionStep.objects.filter(
                    session_id=session_pk,
                    revision__gt=since_rev,
                    revision__lte=snap_rev,
                ),
                view_mode,
            ).order_by("revision")[: limit + 1]
        )
        has_more = len(rows) > limit
        page_rows = rows[:limit]
        next_revision = page_rows[-1].revision if (has_more and page_rows) else snap_rev
        return json_no_store(
            {
                "resyncRequired": False,
                "session": serialized_session,
                "steps": [serialize_step(row) for row in page_rows],
                "pagination": {
                    "generation": gen,
                    "currentRevision": snap_rev,
                    "viewMode": view_mode,
                    "nextRevision": next_revision,
                    "hasMoreRevisions": has_more,
                },
            },
            status=200,
        )

    assert before_idx is not None
    rows = list(
        apply_step_view_mode_filter(
            SyncedSessionStep.objects.filter(
                session_id=session_pk,
                step_index__lt=before_idx,
            ),
            view_mode,
        ).order_by("-step_index")[: limit + 1]
    )
    has_more_history = len(rows) > limit
    asc_rows = list(reversed(rows[:limit]))
    next_before_step_index = (
        asc_rows[0].step_index if (has_more_history and asc_rows) else None
    )
    return json_no_store(
        {
            "resyncRequired": False,
            "steps": [serialize_step(row) for row in asc_rows],
            "pagination": {
                "generation": gen,
                "currentRevision": snap_rev,
                "viewMode": view_mode,
                "hasMoreHistory": has_more_history,
                "nextBeforeStepIndex": next_before_step_index,
            },
        },
        status=200,
    )


def session_unlock_view(request: HttpRequest, slug: str) -> HttpResponse:
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed_response("POST")

    session, err_res = get_visible_session_or_404(request, slug)
    if err_res is not None or session is None:
        return err_res  # type: ignore[return-value]

    if len(request.body) > MAX_UNLOCK_BODY_BYTES:
        return json_no_store(
            {"error": "payload_too_large", "message": "解锁请求体过大。"},
            status=413,
        )
    if not _is_json_content_type(request):
        return json_no_store(
            {"error": "invalid_payload", "message": "请求须使用 application/json 格式。"},
            status=400,
        )
    body = _parse_strict_json_object(request.body)
    if body is None:
        return json_no_store(
            {"error": "invalid_payload", "message": "JSON 格式无效。"},
            status=400,
        )

    raw_mode = body.get("mode") if "mode" in body and body.get("mode") is not None else request.GET.get("mode")
    try:
        view_mode = parse_step_view_mode(raw_mode)
    except ValueError:
        return json_no_store(
            {"error": "invalid_mode", "message": "视图模式 mode 仅支持 dialogue 或 full。"},
            status=400,
        )

    raw_require_scope = body.get("requireScope")
    if raw_require_scope is None or raw_require_scope == "":
        require_scope = PASSCODE_SCOPE_READ
    elif isinstance(raw_require_scope, str) and raw_require_scope.strip().lower() in (
        PASSCODE_SCOPE_READ,
        PASSCODE_SCOPE_WRITE,
    ):
        require_scope = raw_require_scope.strip().lower()
    else:
        return json_no_store(
            {
                "error": "invalid_payload",
                "message": "requireScope 仅支持 read 或 write。",
            },
            status=400,
        )

    if not session.requires_passcode:
        if require_scope == PASSCODE_SCOPE_WRITE:
            return json_no_store(
                {
                    "error": "input_not_enabled",
                    "message": "公开只读会话不支持远程输入权限。",
                },
                status=403,
            )
        public_decision = SessionAccessDecision(
            unlocked=True,
            unlock_method="public",
            scope=PASSCODE_SCOPE_READ,
        )
        payload = build_unlocked_initial_payload(
            session,
            request=request,
            unlock_method="public",
            access_decision=public_decision,
            view_mode=view_mode,
        )
        return json_no_store(payload, status=200)

    raw_passcode = body.get("passcode")
    if not isinstance(raw_passcode, str):
        return json_no_store(
            {"error": "invalid_payload", "message": "请提供字符串类型的授权码 passcode。"},
            status=400,
        )
    cleaned_passcode = raw_passcode.strip()

    allowed, retry_after = consume_unlock_rate_limit(request, slug=session.slug)
    if not allowed:
        res = json_no_store(
            {
                "error": "rate_limited",
                "message": f"尝试过于频繁，请 {retry_after} 秒后再试。",
                "retryAfter": retry_after,
            },
            status=429,
        )
        res["Retry-After"] = str(retry_after)
        return res

    verified, matched_scope, matched_pc = verify_session_passcode_with_scope(
        session, cleaned_passcode
    )
    if not verified or matched_scope is None:
        return json_no_store(
            {"error": "invalid_passcode", "message": "授权码无效或已过期。"},
            status=403,
        )

    if require_scope == PASSCODE_SCOPE_WRITE and matched_scope != PASSCODE_SCOPE_WRITE:
        return json_no_store(
            {
                "error": "passcode_read_only",
                "message": "该授权码仅具备只读查看权限，无法开启网页远程输入。",
            },
            status=403,
        )

    user = getattr(request, "user", None)
    if user is not None and getattr(user, "is_authenticated", False):
        if not getattr(user, "is_active", False):
            return json_no_store(
                {"error": "account_inactive", "message": "当前登录账号已停用。"},
                status=403,
            )
        now = timezone.now()
        with transaction.atomic():
            if matched_pc is not None:
                updated_pc = SyncedSessionPasscode.objects.filter(
                    pk=matched_pc.pk,
                    session_id=session.pk,
                    is_active=True,
                    version=matched_pc.version,
                    scope=matched_scope,
                ).update(last_used_at=now)
                if updated_pc == 0:
                    return json_no_store(
                        {"error": "invalid_passcode", "message": "授权码无效或已过期。"},
                        status=403,
                    )
                # Multi-passcode redemption MUST NOT set SyncedSessionAccess.redeemed_passcode_version
                # so revoking the multi-passcode immediately revokes access while preserving is_permanent.
                SyncedSessionAccess.objects.update_or_create(
                    session=session,
                    user=user,
                    defaults={"redeemed_passcode_version": None},
                )
                SyncedSessionAccessScope.objects.update_or_create(
                    session=session,
                    user=user,
                    defaults={
                        "redeemed_passcode_key_id": matched_pc.key_id,
                        "redeemed_passcode_version": matched_pc.version,
                    },
                )
            else:
                SyncedSessionAccess.objects.update_or_create(
                    session=session,
                    user=user,
                    defaults={"redeemed_passcode_version": session.passcode_version},
                )
                SyncedSessionAccessScope.objects.filter(
                    session=session, user=user
                ).update(
                    redeemed_passcode_key_id="",
                    redeemed_passcode_version=None,
                )

        decision = resolve_session_access_decision(request, session)
        payload = build_unlocked_initial_payload(
            session,
            request=request,
            unlock_method=decision.unlock_method,
            access_decision=decision,
            view_mode=view_mode,
        )
        res = json_no_store(payload, status=200)
        if UNLOCK_COOKIE_NAME in request.COOKIES:
            delete_unlock_cookie(res)
        return res

    now = timezone.now()
    if matched_pc is not None:
        updated_pc = SyncedSessionPasscode.objects.filter(
            pk=matched_pc.pk,
            session_id=session.pk,
            is_active=True,
            version=matched_pc.version,
            scope=matched_scope,
        ).update(last_used_at=now)
        if updated_pc == 0:
            return json_no_store(
                {"error": "invalid_passcode", "message": "授权码无效或已过期。"},
                status=403,
            )

    cookie_entries = load_unlock_cookie_map(request)
    cookie_entries.pop(session.slug, None)
    if matched_pc is not None:
        cookie_entries[session.slug] = {
            "n": session.auth_nonce,
            "v": 0,
            "k": matched_pc.key_id,
            "pv": matched_pc.version,
        }
        fresh_decision = SessionAccessDecision(
            unlocked=True,
            unlock_method="cookie_passcode",
            scope=matched_scope,
            passcode_key_id=matched_pc.key_id,
            is_owner=False,
            has_permanent_write=False,
        )
    else:
        cookie_entries[session.slug] = {
            "n": session.auth_nonce,
            "v": session.passcode_version,
        }
        fresh_decision = SessionAccessDecision(
            unlocked=True,
            unlock_method="cookie_passcode",
            scope=PASSCODE_SCOPE_READ,
            passcode_key_id=None,
            is_owner=False,
            has_permanent_write=False,
        )
    payload = build_unlocked_initial_payload(
        session,
        request=request,
        unlock_method="cookie_passcode",
        access_decision=fresh_decision,
        view_mode=view_mode,
    )
    res = json_no_store(payload, status=200)
    write_unlock_cookie(res, request, cookie_entries)
    return res


def _authenticate_sync_request(
    request: HttpRequest,
) -> tuple[str | None, JsonResponse | None]:
    """Enforce kill-switch, per-IP rate limit, Bearer csync_... lookup, and per-token rate limit."""
    if is_creation_disabled():
        return None, _service_unavailable_response()

    ip_ok, ip_retry = consume_sync_ip_rate_limit(request)
    if not ip_ok:
        res = json_no_store(
            {
                "error": "rate_limited",
                "message": f"同步请求过于频繁，请 {ip_retry} 秒后重试。",
                "retryAfter": ip_retry,
            },
            status=429,
        )
        res["Retry-After"] = str(ip_retry)
        return None, res

    auth_header = (request.META.get("HTTP_AUTHORIZATION") or "").strip()
    if not auth_header.startswith("Bearer "):
        return None, json_no_store(
            {"error": "unauthorized", "message": "缺少 Bearer 同步令牌。"},
            status=401,
        )
    raw_token = auth_header[len("Bearer ") :].strip()
    if not raw_token.startswith("csync_") or len(raw_token) > 256:
        return None, json_no_store(
            {"error": "unauthorized", "message": "同步令牌格式无效。"},
            status=401,
        )

    digest = hash_sync_token(raw_token)
    if not CreationSyncToken.objects.filter(token_hash=digest, is_active=True).exists():
        return None, json_no_store(
            {"error": "unauthorized", "message": "同步令牌无效或已停用。"},
            status=401,
        )

    tok_ok, tok_retry = consume_sync_token_rate_limit(digest)
    if not tok_ok:
        res = json_no_store(
            {
                "error": "rate_limited",
                "message": f"令牌同步频率超限，请 {tok_retry} 秒后重试。",
                "retryAfter": tok_retry,
            },
            status=429,
        )
        res["Retry-After"] = str(tok_retry)
        return None, res

    return digest, None


@csrf_exempt
def sync_cursor_view(request: HttpRequest) -> HttpResponse:
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "GET":
        return _method_not_allowed_response("GET")

    _, auth_err = _authenticate_sync_request(request)
    if auth_err is not None:
        return auth_err

    raw_slug = request.GET.get("slug", "")
    try:
        slug = validate_session_slug(raw_slug)
    except ValidationError as exc:
        return json_no_store(
            {"error": "invalid_slug", "message": exc.messages[0]},
            status=400,
        )

    try:
        source_tool, source_session_id = validate_source_identity(
            request.GET.get("source_tool"),
            request.GET.get("source_session_id"),
        )
    except ValueError:
        return json_no_store(
            {
                "error": "invalid_session_meta",
                "message": "缺少或非法的 source_tool / source_session_id。",
            },
            status=400,
        )

    raw_open_after = request.GET.get("open_after")
    if raw_open_after is None or raw_open_after == "":
        open_after = -1
    elif not OPEN_AFTER_INT_RE.fullmatch(raw_open_after):
        return json_no_store(
            {"error": "invalid_cursor", "message": "open_after 须为 >= -1 的十进制整数。"},
            status=400,
        )
    else:
        open_after = int(raw_open_after)
        if open_after < -1:
            return json_no_store(
                {"error": "invalid_cursor", "message": "open_after 须为 >= -1 的十进制整数。"},
                status=400,
            )

    session = SyncedSession.objects.filter(slug=slug).first()
    if session is not None:
        if (session.source_tool, session.source_session_id) != (
            source_tool,
            source_session_id,
        ):
            return json_no_store(
                {
                    "error": "source_mismatch",
                    "message": "该 slug 已绑定其他来源会话。",
                },
                status=409,
            )
        rows = list(
            SyncedSessionStep.objects.filter(
                session_id=session.pk,
                status="running",
                step_index__gt=open_after,
            ).order_by("step_index")[:201]
        )
        open_indices = [row.step_index for row in rows[:200]]
        has_more_open = len(rows) > 200
        next_open_after = open_indices[-1] if has_more_open else None
        return json_no_store(
            {
                "exists": True,
                "slug": slug,
                "ackStepIndex": session.ack_step_index,
                "maxSourceUpdatedNs": session.max_source_updated_ns,
                "runtimeUpdatedNs": session.runtime_updated_ns,
                "openStepIndices": open_indices,
                "hasMoreOpen": has_more_open,
                "nextOpenAfter": next_open_after,
                "currentRevision": session.current_revision,
            },
            status=200,
        )

    if SyncedSessionTombstone.objects.filter(slug=slug).exists():
        return json_no_store(
            {"error": "session_deleted", "message": "该会话已被站主删除。"},
            status=410,
        )

    return json_no_store(
        {
            "exists": False,
            "slug": slug,
            "ackStepIndex": -1,
            "maxSourceUpdatedNs": 0,
            "runtimeUpdatedNs": 0,
            "openStepIndices": [],
            "hasMoreOpen": False,
            "nextOpenAfter": None,
            "currentRevision": 0,
        },
        status=200,
    )


@csrf_exempt
def sync_ingest_view(request: HttpRequest) -> HttpResponse:
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed_response("POST")

    token_digest, auth_err = _authenticate_sync_request(request)
    if auth_err is not None or token_digest is None:
        return auth_err  # type: ignore[return-value]

    if len(request.body) > MAX_SYNC_BODY_BYTES:
        return json_no_store(
            {
                "error": "payload_too_large",
                "message": f"单次同步请求体不得超过 {MAX_SYNC_BODY_BYTES} 字节。",
            },
            status=413,
        )
    if not _is_json_content_type(request):
        return json_no_store(
            {
                "error": "invalid_payload",
                "message": "同步请求须使用 application/json 格式。",
            },
            status=400,
        )
    envelope = _parse_strict_json_object(request.body)
    if envelope is None:
        return json_no_store(
            {"error": "invalid_payload", "message": "同步请求 JSON 语法或顶层结构无效。"},
            status=400,
        )

    try:
        result = ingest_sync_batch(token_hash=token_digest, envelope=envelope)
    except SyncRejectError as exc:
        return json_no_store(exc.to_payload(), status=exc.status)

    return json_no_store(result, status=200)


@csrf_exempt
def session_report_meta_view(request: HttpRequest, slug: str) -> HttpResponse:
    """Source-bound Bearer metadata pre-flight query for study report publishers."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "GET":
        return _method_not_allowed_response("GET")

    _, auth_err = _authenticate_sync_request(request)
    if auth_err is not None:
        return auth_err

    try:
        payload = get_report_meta_in_transaction(
            slug=slug,
            raw_source_tool=request.GET.get("source_tool"),
            raw_source_session_id=request.GET.get("source_session_id"),
        )
    except SyncRejectError as exc:
        return json_no_store(exc.to_payload(), status=exc.status)

    return json_no_store(payload, status=200)


@csrf_exempt
def session_report_view(request: HttpRequest, slug: str) -> HttpResponse:
    """Visitor GET (sharing session unlock state) and machine Bearer POST for study reports."""
    if is_creation_disabled():
        return _service_unavailable_response()

    if request.method == "GET":
        # Default SQLite runs BEGIN IMMEDIATE on atomic(), serializing concurrent
        # passcode rotations / report uploads so visibility, access, and report row
        # come from one consistent DB snapshot; JSON parsing runs outside the lock.
        with transaction.atomic():
            session, err_res = get_visible_session_or_404(request, slug)
            if err_res is not None or session is None:
                return err_res  # type: ignore[return-value]

            decision = resolve_session_access_decision(request, session)
            if not decision.unlocked:
                locked_card = serialize_public_session_card(
                    session,
                    request=request,
                    access_override=(False, None),
                )
                return json_no_store(
                    {
                        "session": locked_card,
                        "report": None,
                        "reportMeta": None,
                    },
                    status=200,
                )

            unlocked_session = serialize_unlocked_session(
                session,
                request=request,
                unlock_method=decision.unlock_method,
                access_decision=decision,
            )
            report_row = read_active_report_row_for_unlocked_session(session)

        report_payload, report_meta = serialize_report_row(session, report_row)
        return json_no_store(
            {
                "session": unlocked_session,
                "report": report_payload,
                "reportMeta": report_meta,
            },
            status=200,
        )

    if request.method == "POST":
        digest, auth_err = _authenticate_sync_request(request)
        if auth_err is not None or digest is None:
            return auth_err  # type: ignore[return-value]

        if not _is_json_content_type(request):
            return json_no_store(
                {
                    "error": "invalid_payload",
                    "message": "报告上传请求须使用 application/json 格式。",
                },
                status=400,
            )

        try:
            envelope = decode_report_request_body(
                request.body,
                request.META.get("HTTP_CONTENT_ENCODING"),
            )
            result = upsert_session_report_in_transaction(
                slug=slug,
                envelope=envelope,
                token_hash=digest,
            )
        except SyncRejectError as exc:
            return json_no_store(exc.to_payload(), status=exc.status)

        return json_no_store(result, status=200)

    return _method_not_allowed_response("GET, POST")


def _authenticate_sync_input_request(
    request: HttpRequest,
) -> tuple[str | None, JsonResponse | None]:
    """Authenticate machine remote-input worker using isolated rate-limit buckets."""
    if is_creation_disabled():
        return None, _service_unavailable_response()

    ip_ok, ip_retry = consume_sync_input_ip_rate_limit(request)
    if not ip_ok:
        res = json_no_store(
            {
                "error": "rate_limited",
                "message": f"远程输入通道请求过于频繁，请 {ip_retry} 秒后重试。",
                "retryAfter": ip_retry,
            },
            status=429,
        )
        res["Retry-After"] = str(ip_retry)
        return None, res

    auth_header = (request.META.get("HTTP_AUTHORIZATION") or "").strip()
    if not auth_header.startswith("Bearer "):
        return None, json_no_store(
            {"error": "unauthorized", "message": "缺少 Bearer 同步令牌。"},
            status=401,
        )
    raw_token = auth_header[len("Bearer ") :].strip()
    if not raw_token.startswith("csync_") or len(raw_token) > 256:
        return None, json_no_store(
            {"error": "unauthorized", "message": "同步令牌格式无效。"},
            status=401,
        )

    digest = hash_sync_token(raw_token)
    if not CreationSyncToken.objects.filter(token_hash=digest, is_active=True).exists():
        return None, json_no_store(
            {"error": "unauthorized", "message": "同步令牌无效或已停用。"},
            status=401,
        )

    tok_ok, tok_retry = consume_sync_input_token_rate_limit(digest)
    if not tok_ok:
        res = json_no_store(
            {
                "error": "rate_limited",
                "message": f"远程输入令牌频率超限，请 {tok_retry} 秒后重试。",
                "retryAfter": tok_retry,
            },
            status=429,
        )
        res["Retry-After"] = str(tok_retry)
        return None, res

    return digest, None


def session_inputs_view(request: HttpRequest, slug: str) -> HttpResponse:
    """Visitor GET (pure read-only queue list) and POST (enqueue remote input)."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method not in ("GET", "POST"):
        return _method_not_allowed_response("GET, POST")

    session, err_res = get_visible_session_or_404(request, slug)
    if err_res is not None or session is None:
        return err_res  # type: ignore[return-value]

    decision = resolve_session_access_decision(request, session)
    if not decision.unlocked:
        return json_no_store(
            {
                "error": "passcode_required",
                "message": "该研究会话受授权码保护，请先解锁后操作。",
            },
            status=403,
        )
    if decision.scope != PASSCODE_SCOPE_WRITE:
        return json_no_store(
            {
                "error": "input_permission_required",
                "message": "当前凭据仅具备只读查看权限，无法访问网页远程输入通道。",
            },
            status=403,
        )
    if not session.requires_passcode or session.source_tool != "agy":
        return json_no_store(
            {
                "error": "input_not_enabled",
                "message": "该会话不支持网页端远程输入。",
            },
            status=403,
        )

    policy = SyncedSessionInputPolicy.objects.filter(session_id=session.pk).first()
    if policy is None or not policy.input_enabled:
        return json_no_store(
            {
                "error": "input_not_enabled",
                "message": "该会话尚未开启网页端远程输入。",
            },
            status=403,
        )

    if request.method == "GET":
        payload = list_session_inputs_readonly(
            session,
            decision=decision,
            request_user=getattr(request, "user", None),
        )
        return json_no_store(payload, status=200)

    if is_creation_input_disabled():
        return json_no_store(
            {
                "error": "creation_input_disabled",
                "message": "网页远程输入通道当前维护暂停中，请稍后再试。",
            },
            status=503,
        )

    if len(request.body) > MAX_INPUT_BODY_BYTES:
        return json_no_store(
            {"error": "payload_too_large", "message": "输入请求体过大。"},
            status=413,
        )
    if not _is_json_content_type(request):
        return json_no_store(
            {"error": "invalid_payload", "message": "请求须使用 application/json 格式。"},
            status=400,
        )
    body = _parse_strict_json_object(request.body)
    if body is None:
        return json_no_store(
            {"error": "invalid_payload", "message": "JSON 格式无效。"},
            status=400,
        )

    user = getattr(request, "user", None)
    if user is not None and getattr(user, "is_authenticated", False):
        actor_key = f"user:{user.pk}"
    elif decision.passcode_key_id:
        actor_key = f"pc:{decision.passcode_key_id}"
    else:
        actor_key = "anon"

    allowed, retry_after = consume_session_input_rate_limit(
        request, slug=session.slug, actor_key=actor_key
    )
    if not allowed:
        res = json_no_store(
            {
                "error": "rate_limited",
                "message": f"发送过于频繁，请 {retry_after} 秒后再试。",
                "retryAfter": retry_after,
            },
            status=429,
        )
        res["Retry-After"] = str(retry_after)
        return res

    try:
        payload, status_code = enqueue_session_input_in_tx(
            session_pk=session.pk,
            expected_generation=body.get("expectedGeneration"),
            raw_content=body.get("content"),
            raw_client_request_id=body.get("clientRequestId"),
            decision=decision,
            request_user=user,
            client_ip=get_client_ip(request),
            reverify_access_fn=lambda s: resolve_session_access_decision(request, s),
        )
    except SyncRejectError as exc:
        return json_no_store(exc.to_payload(), status=exc.status)

    return json_no_store(payload, status=status_code)


def session_input_cancel_view(
    request: HttpRequest, slug: str, input_id: str
) -> HttpResponse:
    """Cancel a queued remote input (permitted during `.creation-input-disabled` for risk reduction)."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed_response("POST")

    session, err_res = get_visible_session_or_404(request, slug)
    if err_res is not None or session is None:
        return err_res  # type: ignore[return-value]

    decision = resolve_session_access_decision(request, session)
    if not decision.unlocked:
        return json_no_store(
            {
                "error": "passcode_required",
                "message": "该研究会话受授权码保护，请先解锁后操作。",
            },
            status=403,
        )
    if decision.scope != PASSCODE_SCOPE_WRITE:
        return json_no_store(
            {
                "error": "input_permission_required",
                "message": "当前凭据无权撤回远程指令。",
            },
            status=403,
        )

    try:
        payload = cancel_session_input_in_tx(
            session_pk=session.pk,
            input_id=input_id,
            request_user=getattr(request, "user", None),
            reverify_access_fn=lambda s: resolve_session_access_decision(request, s),
        )
    except SyncRejectError as exc:
        return json_no_store(exc.to_payload(), status=exc.status)

    return json_no_store(payload, status=200)


@csrf_exempt
def sync_inputs_claim_view(request: HttpRequest) -> HttpResponse:
    """Machine endpoint: claim earliest valid queued input for a target session."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed_response("POST")

    token_digest, auth_err = _authenticate_sync_input_request(request)
    if auth_err is not None or token_digest is None:
        return auth_err  # type: ignore[return-value]

    if is_creation_input_disabled():
        return json_no_store(
            {
                "error": "creation_input_disabled",
                "message": "网页远程输入通道已暂停。",
            },
            status=503,
        )

    if len(request.body) > MAX_INPUT_BODY_BYTES:
        return json_no_store(
            {"error": "payload_too_large", "message": "请求体过大。"},
            status=413,
        )
    if not _is_json_content_type(request):
        return json_no_store(
            {"error": "invalid_payload", "message": "请求须使用 application/json 格式。"},
            status=400,
        )
    envelope = _parse_strict_json_object(request.body)
    if envelope is None:
        return json_no_store(
            {"error": "invalid_payload", "message": "JSON 格式无效。"},
            status=400,
        )

    try:
        result = claim_next_session_input(token_hash=token_digest, envelope=envelope)
    except SyncRejectError as exc:
        return json_no_store(exc.to_payload(), status=exc.status)

    return json_no_store(result, status=200)


@csrf_exempt
def sync_inputs_heartbeat_view(request: HttpRequest) -> HttpResponse:
    """Machine endpoint: two-phase launch barrier, lease renewal, and terminal reports."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed_response("POST")

    token_digest, auth_err = _authenticate_sync_input_request(request)
    if auth_err is not None or token_digest is None:
        return auth_err  # type: ignore[return-value]

    if len(request.body) > MAX_INPUT_BODY_BYTES:
        return json_no_store(
            {"error": "payload_too_large", "message": "请求体过大。"},
            status=413,
        )
    if not _is_json_content_type(request):
        return json_no_store(
            {"error": "invalid_payload", "message": "请求须使用 application/json 格式。"},
            status=400,
        )
    envelope = _parse_strict_json_object(request.body)
    if envelope is None:
        return json_no_store(
            {"error": "invalid_payload", "message": "JSON 格式无效。"},
            status=400,
        )

    try:
        result = heartbeat_session_input(token_hash=token_digest, envelope=envelope)
    except SyncRejectError as exc:
        return json_no_store(exc.to_payload(), status=exc.status)

    return json_no_store(result, status=200)
