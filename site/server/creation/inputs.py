"""Domain services for scoped session passcodes and remote web input queues."""

from __future__ import annotations

from datetime import datetime, timedelta
import hashlib
import hmac
import re
import secrets
from typing import Any, Literal
import unicodedata

from django.conf import settings
from django.contrib.auth.hashers import make_password
from django.core.exceptions import ValidationError
from django.db import models, transaction
from django.utils import timezone

from accounts.models import User
from creation.models import (
    INPUT_ACTOR_ACCOUNT,
    INPUT_ACTOR_OWNER,
    INPUT_ACTOR_PASSCODE,
    INPUT_STATUS_CANCELLED,
    INPUT_STATUS_CLAIMED,
    INPUT_STATUS_COMPLETED,
    INPUT_STATUS_EXPIRED,
    INPUT_STATUS_FAILED,
    INPUT_STATUS_QUEUED,
    INPUT_STATUS_RUNNING,
    PASSCODE_SCOPE_READ,
    PASSCODE_SCOPE_WRITE,
    CreationSyncToken,
    SyncedSession,
    SyncedSessionAccess,
    SyncedSessionAccessScope,
    SyncedSessionInput,
    SyncedSessionInputPolicy,
    SyncedSessionPasscode,
    SyncedSessionTombstone,
    validate_session_slug,
)
from creation.redaction import sanitize_input_preview
from creation.services import (
    GENERATION_HEX_RE,
    INPUT_DAEMON_READY_SECONDS,
    MAX_PASSCODES_PER_SESSION,
    MAX_STEP_INDEX,
    PASSCODE_KEY_ID_RE,
    SessionAccessDecision,
    SyncRejectError,
    can_view_all_creation_sessions,
    compute_passcode_lookup_hmac,
    get_session_input_runtime_summary,
    has_illegal_text_control_chars,
    is_creation_input_disabled,
    is_creation_session_owner,
    is_strict_int,
    validate_source_identity,
    verify_session_passcode,
)

MAX_INPUT_BODY_BYTES = 20_480
MAX_INPUT_CONTENT_BYTES = 10_000
MIN_INPUT_TTL_SECONDS = 60
MAX_INPUT_TTL_SECONDS = 3600
DEFAULT_INPUT_TTL_SECONDS = 600
MIN_MAX_PENDING_INPUTS = 1
MAX_MAX_PENDING_INPUTS = 20
DEFAULT_MAX_PENDING_INPUTS = 5
MIN_LEASE_SECONDS = 30
MAX_LEASE_SECONDS = 600
DEFAULT_LEASE_SECONDS = 120
CLAIM_POLL_WRITE_THROTTLE_SECONDS = 10.0
MAX_RECENT_TERMINAL_INPUTS = 20

CLIENT_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{12,64}$")
INPUT_ID_RE = re.compile(r"^cinp_[0-9a-f]{24}$")
WORKER_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
ERROR_CODE_RE = re.compile(r"^[a-z0-9_.-]{0,48}$")

ACTIVE_INPUT_STATUSES = (
    INPUT_STATUS_QUEUED,
    INPUT_STATUS_CLAIMED,
    INPUT_STATUS_RUNNING,
)
TERMINAL_INPUT_STATUSES = (
    INPUT_STATUS_COMPLETED,
    INPUT_STATUS_FAILED,
    INPUT_STATUS_CANCELLED,
    INPUT_STATUS_EXPIRED,
)


def _format_dt(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.isoformat()


def compute_content_sha256(normalized_content: str) -> str:
    return hashlib.sha256(normalized_content.encode("utf-8")).hexdigest()


def hash_client_ip(client_ip: str) -> str:
    key = f"{settings.SECRET_KEY}:creation.input.ip.v1".encode("utf-8")
    return hmac.new(key, (client_ip or "").encode("utf-8"), hashlib.sha256).hexdigest()[:32]


def strip_leading_whitespace_and_cf(text: str) -> str:
    """Strip leading whitespace and Unicode `Cf` format/zero-width characters."""
    idx = 0
    n = len(text)
    while idx < n:
        ch = text[idx]
        if ch.isspace() or unicodedata.category(ch) == "Cf":
            idx += 1
            continue
        break
    return text[idx:]


def is_blocked_slash_command(content: str) -> bool:
    """Fail-closed slash-command check on first line after stripping whitespace & Unicode Cf."""
    stripped = strip_leading_whitespace_and_cf(content)
    return stripped.startswith("/")


def validate_remote_input_content(raw_content: object) -> str:
    """Validate and normalize remote web input text (1..10000 UTF-8 bytes, fail-closed slash guard)."""
    if not isinstance(raw_content, str):
        raise SyncRejectError(400, "invalid_input", "输入内容必须为字符串。")
    normalized = raw_content.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        raise SyncRejectError(400, "invalid_input", "请输入要发送给中枢会话的指令内容。")
    if has_illegal_text_control_chars(normalized, allow_newlines=True):
        raise SyncRejectError(400, "invalid_input", "输入内容包含非法控制字符。")
    if len(normalized.encode("utf-8")) > MAX_INPUT_CONTENT_BYTES:
        raise SyncRejectError(
            400,
            "input_too_large",
            f"单条指令不得超过 {MAX_INPUT_CONTENT_BYTES} UTF-8 字节。",
        )
    if is_blocked_slash_command(normalized):
        raise SyncRejectError(
            400,
            "slash_command_blocked",
            "出于安全保护，网页端禁止发送以 `/` 开头的斜杠控制命令。",
        )
    return normalized


def reconcile_session_inputs_in_tx(
    session: SyncedSession, now: datetime
) -> int:
    """Atomically converge expired queued rows, stale generations, and timed-out claimed/running leases."""
    changed = 0

    # 1. Expired or stale-generation queued rows -> expired
    changed += SyncedSessionInput.objects.filter(
        session_id=session.pk,
        status=INPUT_STATUS_QUEUED,
    ).filter(
        models.Q(expires_at__lte=now)
        | ~models.Q(session_generation=session.generation)
    ).update(
        status=INPUT_STATUS_EXPIRED,
        content=models.F("content_preview"),
        claim_token="",
        lease_expires_at=None,
        finished_at=now,
        updated_at=now,
    )

    # 2. Timed-out claimed rows (before Popen barrier): return to queued if still valid, else expired
    timed_out_claimed = list(
        SyncedSessionInput.objects.select_for_update().filter(
            session_id=session.pk,
            status=INPUT_STATUS_CLAIMED,
            lease_expires_at__lte=now,
        )
    )
    for row in timed_out_claimed:
        if row.expires_at > now and row.session_generation == session.generation:
            row.status = INPUT_STATUS_QUEUED
            row.claim_token = ""
            row.worker_id = ""
            row.claimed_at = None
            row.lease_expires_at = None
            row.save(
                update_fields=[
                    "status",
                    "claim_token",
                    "worker_id",
                    "claimed_at",
                    "lease_expires_at",
                    "updated_at",
                ]
            )
        else:
            row.status = INPUT_STATUS_EXPIRED
            row.content = row.content_preview
            row.claim_token = ""
            row.lease_expires_at = None
            row.finished_at = now
            row.save(
                update_fields=[
                    "status",
                    "content",
                    "claim_token",
                    "lease_expires_at",
                    "finished_at",
                    "updated_at",
                ]
            )
        changed += 1

    # 3. Timed-out running rows (already passed Popen barrier): NEVER requeue -> mark failed
    changed += SyncedSessionInput.objects.filter(
        session_id=session.pk,
        status=INPUT_STATUS_RUNNING,
        lease_expires_at__lte=now,
    ).update(
        status=INPUT_STATUS_FAILED,
        content=models.F("content_preview"),
        error_code="lease_expired",
        error_message="本机执行超时或失联，为防重复执行未自动重试。",
        lease_expires_at=None,
        finished_at=now,
        updated_at=now,
    )

    return changed


def project_input_row_readonly(
    row: SyncedSessionInput, *, session_generation: str, now: datetime
) -> tuple[str, str]:
    """Project effective `(status, error_message)` in memory without writing SQLite."""
    status = row.status
    err_msg = row.error_message
    if status == INPUT_STATUS_QUEUED:
        if row.expires_at <= now or row.session_generation != session_generation:
            return INPUT_STATUS_EXPIRED, err_msg
        return INPUT_STATUS_QUEUED, err_msg
    if status == INPUT_STATUS_CLAIMED:
        if row.lease_expires_at is not None and row.lease_expires_at <= now:
            if row.expires_at > now and row.session_generation == session_generation:
                return INPUT_STATUS_QUEUED, err_msg
            return INPUT_STATUS_EXPIRED, err_msg
        return INPUT_STATUS_CLAIMED, err_msg
    if status == INPUT_STATUS_RUNNING:
        if row.lease_expires_at is not None and row.lease_expires_at <= now:
            return (
                INPUT_STATUS_FAILED,
                err_msg or "本机执行超时或失联，为防重复执行未自动重试。",
            )
        return INPUT_STATUS_RUNNING, err_msg
    return status, err_msg


def can_actor_cancel_input(
    *,
    decision: SessionAccessDecision,
    request_user: Any,
    row: SyncedSessionInput,
    effective_status: str,
) -> bool:
    """Strict per-actor cancellation ownership check (`owner` can cancel all; others only own queued rows)."""
    if effective_status != INPUT_STATUS_QUEUED:
        return False
    if decision.is_owner:
        return True
    if row.actor_type == INPUT_ACTOR_OWNER:
        return False
    if row.actor_type == INPUT_ACTOR_ACCOUNT:
        return bool(
            request_user is not None
            and getattr(request_user, "is_authenticated", False)
            and getattr(request_user, "is_active", False)
            and row.actor_user_id is not None
            and request_user.pk == row.actor_user_id
        )
    if row.actor_type == INPUT_ACTOR_PASSCODE:
        is_anon = request_user is None or not getattr(
            request_user, "is_authenticated", False
        )
        return bool(
            is_anon
            and decision.passcode_key_id
            and row.actor_passcode_key_id
            and row.actor_passcode_key_id == decision.passcode_key_id
        )
    return False


def serialize_input_item(
    row: SyncedSessionInput,
    *,
    session_generation: str,
    now: datetime,
    decision: SessionAccessDecision,
    request_user: Any,
) -> dict[str, Any]:
    """Strict whitelist serialization for visitor `/inputs/` responses (ALWAYS scrubbed `content_preview`)."""
    eff_status, eff_error = project_input_row_readonly(
        row, session_generation=session_generation, now=now
    )
    return {
        "inputId": row.input_id,
        "status": eff_status,
        "content": row.content_preview,
        "baseStepIndex": row.base_step_index,
        "dispatchedStepIndex": row.dispatched_step_index,
        "createdAt": _format_dt(row.created_at),
        "claimedAt": _format_dt(row.claimed_at) if eff_status != INPUT_STATUS_QUEUED else None,
        "dispatchedAt": _format_dt(row.dispatched_at),
        "finishedAt": _format_dt(row.finished_at),
        "expiresAt": _format_dt(row.expires_at),
        "errorMessage": eff_error,
        "canCancel": can_actor_cancel_input(
            decision=decision,
            request_user=request_user,
            row=row,
            effective_status=eff_status,
        ),
    }


def verify_input_actor_still_writable(
    session: SyncedSession, row: SyncedSessionInput
) -> bool:
    """Re-verify submitter's live write authority before claiming or passing `claimed -> running` barrier."""
    if not session.requires_passcode or session.source_tool != "agy":
        return False

    if row.actor_type == INPUT_ACTOR_OWNER:
        if row.actor_user_id is None:
            return False
        user = User.objects.filter(pk=row.actor_user_id, is_active=True).first()
        return bool(user is not None and is_creation_session_owner(user))

    if row.actor_type == INPUT_ACTOR_ACCOUNT:
        if row.actor_user_id is None:
            return False
        user = User.objects.filter(pk=row.actor_user_id, is_active=True).first()
        if user is None:
            return False
        if not session.is_published and not can_view_all_creation_sessions(user):
            return False
        if is_creation_session_owner(user):
            return True
        grant = SyncedSessionAccess.objects.filter(
            session_id=session.pk, user_id=user.pk
        ).first()
        scope_row = SyncedSessionAccessScope.objects.filter(
            session_id=session.pk, user_id=user.pk
        ).first()
        if (
            grant is not None
            and grant.is_permanent
            and scope_row is not None
            and scope_row.can_write_permanent
        ):
            return True
        has_view_perm = can_view_all_creation_sessions(user)
        if (
            (grant is not None or has_view_perm)
            and scope_row is not None
            and scope_row.redeemed_passcode_key_id
            and scope_row.redeemed_passcode_version is not None
        ):
            has_live_write_code = SyncedSessionPasscode.objects.filter(
                session_id=session.pk,
                key_id=scope_row.redeemed_passcode_key_id,
                is_active=True,
                scope=PASSCODE_SCOPE_WRITE,
                version=scope_row.redeemed_passcode_version,
            ).exists()
            if not has_live_write_code:
                return False
            if (
                row.actor_passcode_key_id
                and row.actor_passcode_key_id != scope_row.redeemed_passcode_key_id
            ):
                return SyncedSessionPasscode.objects.filter(
                    session_id=session.pk,
                    key_id=row.actor_passcode_key_id,
                    is_active=True,
                    scope=PASSCODE_SCOPE_WRITE,
                ).exists()
            return True
        return False

    if row.actor_type == INPUT_ACTOR_PASSCODE:
        if not session.is_published or not row.actor_passcode_key_id:
            return False
        return SyncedSessionPasscode.objects.filter(
            session_id=session.pk,
            key_id=row.actor_passcode_key_id,
            is_active=True,
            scope=PASSCODE_SCOPE_WRITE,
        ).exists()

    return False


def cancel_pending_inputs_in_tx(
    session_pk: int,
    *,
    now: datetime,
    actor_user_id: int | None = None,
    passcode_key_ids: list[str] | None = None,
    exclude_owners_and_global_viewers: bool = False,
) -> int:
    """Cancel pending `queued`/`claimed` inputs in-transaction and scrub raw content."""
    qs = SyncedSessionInput.objects.select_for_update().filter(
        session_id=session_pk,
        status__in=(INPUT_STATUS_QUEUED, INPUT_STATUS_CLAIMED),
    )
    if actor_user_id is not None:
        qs = qs.filter(actor_user_id=actor_user_id)
    if passcode_key_ids is not None:
        filtered_keys = [k for k in passcode_key_ids if k]
        if not filtered_keys:
            return 0
        qs = qs.filter(actor_passcode_key_id__in=filtered_keys)
    rows = list(qs)
    cancelled = 0
    for row in rows:
        if exclude_owners_and_global_viewers:
            if row.actor_type == INPUT_ACTOR_OWNER:
                continue
            if row.actor_user_id is not None:
                u = User.objects.filter(pk=row.actor_user_id, is_active=True).first()
                if u is not None and can_view_all_creation_sessions(u):
                    continue
        row.status = INPUT_STATUS_CANCELLED
        row.content = row.content_preview
        row.claim_token = ""
        row.lease_expires_at = None
        row.finished_at = now
        row.save(
            update_fields=[
                "status",
                "content",
                "claim_token",
                "lease_expires_at",
                "finished_at",
                "updated_at",
            ]
        )
        cancelled += 1
    return cancelled


def cancel_pending_inputs_for_passcode_keys_in_tx(
    session: SyncedSession,
    *,
    now: datetime,
    passcode_key_ids: list[str],
) -> int:
    """Cancel pending inputs tied to revoked/downgraded keys AND accounts that lost their sole write key."""
    filtered_keys = [k for k in passcode_key_ids if k]
    if not filtered_keys:
        return 0
    cancelled = cancel_pending_inputs_in_tx(
        session.pk, now=now, passcode_key_ids=filtered_keys
    )
    affected_user_ids = list(
        SyncedSessionAccessScope.objects.filter(
            session_id=session.pk,
            redeemed_passcode_key_id__in=filtered_keys,
        ).values_list("user_id", flat=True)
    )
    if affected_user_ids:
        extra_rows = list(
            SyncedSessionInput.objects.select_for_update().filter(
                session_id=session.pk,
                actor_user_id__in=affected_user_ids,
                status__in=(INPUT_STATUS_QUEUED, INPUT_STATUS_CLAIMED),
            )
        )
        for extra_row in extra_rows:
            if not verify_input_actor_still_writable(session, extra_row):
                extra_row.status = INPUT_STATUS_CANCELLED
                extra_row.content = extra_row.content_preview
                extra_row.claim_token = ""
                extra_row.lease_expires_at = None
                extra_row.finished_at = now
                extra_row.save(
                    update_fields=[
                        "status",
                        "content",
                        "claim_token",
                        "lease_expires_at",
                        "finished_at",
                        "updated_at",
                    ]
                )
                cancelled += 1
    return cancelled


def list_session_inputs_readonly(
    session: SyncedSession,
    *,
    decision: SessionAccessDecision,
    request_user: Any,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Pure read-only query of active + recent terminal inputs for the current session generation."""
    current_now = timezone.now() if now is None else now
    policy = SyncedSessionInputPolicy.objects.filter(session_id=session.pk).first()
    summary = get_session_input_runtime_summary(session, now=current_now)
    max_pending = (
        max(
            MIN_MAX_PENDING_INPUTS,
            min(MAX_MAX_PENDING_INPUTS, int(policy.max_pending_inputs)),
        )
        if policy is not None
        else DEFAULT_MAX_PENDING_INPUTS
    )

    active_rows = list(
        SyncedSessionInput.objects.filter(
            session_id=session.pk,
            session_generation=session.generation,
            status__in=ACTIVE_INPUT_STATUSES,
        ).order_by("id")
    )
    recent_terminal_rows = list(
        SyncedSessionInput.objects.filter(
            session_id=session.pk,
            session_generation=session.generation,
            status__in=TERMINAL_INPUT_STATUSES,
        ).order_by("-id")[:MAX_RECENT_TERMINAL_INPUTS]
    )
    by_id: dict[int, SyncedSessionInput] = {}
    for row in recent_terminal_rows:
        by_id[row.pk] = row
    for row in active_rows:
        by_id[row.pk] = row

    ordered_rows = sorted(by_id.values(), key=lambda r: r.pk)
    serialized: list[dict[str, Any]] = []
    pending_count = 0
    for row in ordered_rows:
        item = serialize_input_item(
            row,
            session_generation=session.generation,
            now=current_now,
            decision=decision,
            request_user=request_user,
        )
        if item["status"] in ACTIVE_INPUT_STATUSES:
            pending_count += 1
        serialized.append(item)

    return {
        "generation": session.generation,
        "inputEnabled": summary["inputEnabled"],
        "inputRuntimeEnabled": summary["inputRuntimeEnabled"],
        "inputDaemonReady": summary["inputDaemonReady"],
        "inputDaemonBusy": summary["inputDaemonBusy"],
        "pendingCount": pending_count,
        "maxPendingInputs": max_pending,
        "inputs": serialized,
    }


def _actor_tuple_for_decision(
    decision: SessionAccessDecision,
    request_user: Any,
) -> tuple[str, int | None, str]:
    """Return `(actor_type, actor_user_id, actor_passcode_key_id)` for ownership & idempotency matching."""
    if decision.is_owner:
        uid = getattr(request_user, "pk", None) if request_user is not None else None
        return INPUT_ACTOR_OWNER, uid, ""
    if (
        request_user is not None
        and getattr(request_user, "is_authenticated", False)
        and getattr(request_user, "is_active", False)
    ):
        pc_key = "" if decision.has_permanent_write else (decision.passcode_key_id or "")
        return INPUT_ACTOR_ACCOUNT, request_user.pk, pc_key
    return INPUT_ACTOR_PASSCODE, None, decision.passcode_key_id or ""


def _resolve_actor_label(
    session: SyncedSession,
    actor_type: str,
    request_user: Any,
    passcode_key_id: str,
) -> str:
    if actor_type == INPUT_ACTOR_OWNER:
        return (getattr(request_user, "display_name", "") or getattr(request_user, "email", "") or "owner")[:80]
    if actor_type == INPUT_ACTOR_ACCOUNT and request_user is not None:
        return (getattr(request_user, "display_name", "") or getattr(request_user, "email", "") or f"user:{request_user.pk}")[:80]
    if passcode_key_id:
        pc = SyncedSessionPasscode.objects.filter(
            session_id=session.pk, key_id=passcode_key_id
        ).first()
        if pc is not None and pc.label:
            return pc.label[:80]
        return f"passcode:{passcode_key_id}"
    return "passcode"


def enqueue_session_input_in_tx(
    *,
    session_pk: int,
    expected_generation: str,
    raw_content: object,
    raw_client_request_id: object,
    decision: SessionAccessDecision,
    request_user: Any,
    client_ip: str,
    reverify_access_fn: Any,
) -> tuple[dict[str, Any], int]:
    """Validate and enqueue a remote input atomically under SQLite IMMEDIATE lock."""
    if not isinstance(expected_generation, str) or not GENERATION_HEX_RE.fullmatch(
        expected_generation.strip()
    ):
        raise SyncRejectError(400, "invalid_generation", "缺少或非法的会话代次 expectedGeneration。")
    expected_gen = expected_generation.strip()

    if not isinstance(raw_client_request_id, str) or not CLIENT_REQUEST_ID_RE.fullmatch(
        raw_client_request_id.strip()
    ):
        raise SyncRejectError(
            400,
            "invalid_client_request_id",
            "缺少或非法的幂等标识 clientRequestId（须为 12..64 位字母数字下划线或连字符）。",
        )
    client_req_id = raw_client_request_id.strip()

    normalized_content = validate_remote_input_content(raw_content)
    content_sha = compute_content_sha256(normalized_content)
    content_preview = sanitize_input_preview(normalized_content)

    with transaction.atomic():
        now = timezone.now()
        session = SyncedSession.objects.select_for_update().filter(pk=session_pk).first()
        if session is None:
            raise SyncRejectError(404, "not_found", "请求的研究会话不存在或尚未公开。")
        if not session.is_published and not can_view_all_creation_sessions(request_user):
            raise SyncRejectError(404, "not_found", "请求的研究会话不存在或尚未公开。")

        live_decision: SessionAccessDecision = reverify_access_fn(session)
        if not live_decision.unlocked or live_decision.scope != PASSCODE_SCOPE_WRITE:
            raise SyncRejectError(
                403,
                "input_permission_required",
                "当前凭据仅具备只读查看权限，无法发送远程指令。",
            )
        if not session.requires_passcode or session.source_tool != "agy":
            raise SyncRejectError(
                403,
                "input_not_enabled",
                "该会话不支持网页端远程输入。",
            )

        policy = (
            SyncedSessionInputPolicy.objects.select_for_update()
            .filter(session_id=session.pk)
            .first()
        )
        if policy is None or not policy.input_enabled:
            raise SyncRejectError(
                403,
                "input_not_enabled",
                "该会话尚未开启网页端远程输入。",
            )
        if is_creation_input_disabled():
            raise SyncRejectError(
                503,
                "creation_input_disabled",
                "网页远程输入通道当前维护暂停中，请稍后再试。",
            )
        if session.generation != expected_gen:
            raise SyncRejectError(
                409,
                "generation_mismatch",
                "会话代次已变更，请刷新页面同步最新上下文后再发送。",
            )

        reconcile_session_inputs_in_tx(session, now)

        actor_type, actor_user_id, actor_pc_key = _actor_tuple_for_decision(
            live_decision, request_user
        )

        existing = (
            SyncedSessionInput.objects.select_for_update()
            .filter(session_id=session.pk, client_request_id=client_req_id)
            .first()
        )
        if existing is not None:
            same_actor = (
                existing.actor_type == actor_type
                and existing.actor_user_id == actor_user_id
                and (
                    actor_type != INPUT_ACTOR_PASSCODE
                    or existing.actor_passcode_key_id == actor_pc_key
                )
            )
            if same_actor and existing.content_sha256 == content_sha:
                item = serialize_input_item(
                    existing,
                    session_generation=session.generation,
                    now=now,
                    decision=live_decision,
                    request_user=request_user,
                )
                return {"input": item, "deduplicated": True}, 200
            raise SyncRejectError(
                409,
                "idempotency_conflict",
                "重复的 clientRequestId 对应不同指令内容或提交身份。",
            )

        effective_max_pending = max(
            MIN_MAX_PENDING_INPUTS,
            min(MAX_MAX_PENDING_INPUTS, int(policy.max_pending_inputs)),
        )
        active_count = SyncedSessionInput.objects.filter(
            session_id=session.pk,
            session_generation=session.generation,
            status__in=ACTIVE_INPUT_STATUSES,
        ).count()
        if active_count >= effective_max_pending:
            raise SyncRejectError(
                429,
                "input_queue_full",
                f"当前排队中的远程指令已达上限（{effective_max_pending} 条），请等待执行完成或撤回后再发。",
            )

        ttl = max(
            MIN_INPUT_TTL_SECONDS,
            min(MAX_INPUT_TTL_SECONDS, int(policy.input_ttl_seconds)),
        )
        actor_label = _resolve_actor_label(
            session, actor_type, request_user, actor_pc_key
        )
        row = SyncedSessionInput.objects.create(
            session=session,
            session_generation=session.generation,
            client_request_id=client_req_id,
            content=normalized_content,
            content_sha256=content_sha,
            content_preview=content_preview,
            base_step_index=session.max_step_index,
            status=INPUT_STATUS_QUEUED,
            actor_type=actor_type,
            actor_user_id=actor_user_id,
            actor_passcode_key_id=actor_pc_key,
            actor_label=actor_label,
            client_ip_hash=hash_client_ip(client_ip),
            expires_at=now + timedelta(seconds=ttl),
        )
        item = serialize_input_item(
            row,
            session_generation=session.generation,
            now=now,
            decision=live_decision,
            request_user=request_user,
        )
        return {"input": item, "deduplicated": False}, 201


def cancel_session_input_in_tx(
    *,
    session_pk: int,
    input_id: str,
    request_user: Any,
    reverify_access_fn: Any,
) -> dict[str, Any]:
    """Cancel a queued input (allowed during `.creation-input-disabled` for risk reduction)."""
    if not isinstance(input_id, str) or not INPUT_ID_RE.fullmatch(input_id):
        raise SyncRejectError(404, "not_found", "指定的输入任务不存在。")

    deferred_reject: SyncRejectError | None = None
    with transaction.atomic():
        now = timezone.now()
        session = SyncedSession.objects.select_for_update().filter(pk=session_pk).first()
        if session is None:
            raise SyncRejectError(404, "not_found", "请求的研究会话不存在或尚未公开。")
        if not session.is_published and not can_view_all_creation_sessions(request_user):
            raise SyncRejectError(404, "not_found", "请求的研究会话不存在或尚未公开。")

        live_decision: SessionAccessDecision = reverify_access_fn(session)
        if not live_decision.unlocked or live_decision.scope != PASSCODE_SCOPE_WRITE:
            raise SyncRejectError(
                403,
                "input_permission_required",
                "当前凭据无权撤回远程指令。",
            )

        reconcile_session_inputs_in_tx(session, now)

        row = (
            SyncedSessionInput.objects.select_for_update()
            .filter(session_id=session.pk, input_id=input_id)
            .first()
        )
        if row is None:
            deferred_reject = SyncRejectError(404, "not_found", "指定的输入任务不存在。")
        elif not can_actor_cancel_input(
            decision=live_decision,
            request_user=request_user,
            row=row,
            effective_status=INPUT_STATUS_QUEUED,
        ):
            deferred_reject = SyncRejectError(
                403,
                "input_cancel_forbidden",
                "仅允许撤回本人提交的排队指令。",
            )
        elif row.status != INPUT_STATUS_QUEUED:
            deferred_reject = SyncRejectError(
                409,
                "input_not_cancellable",
                "该指令已被本机认领或已结束，无法撤回。",
            )
        else:
            row.status = INPUT_STATUS_CANCELLED
            row.content = row.content_preview
            row.claim_token = ""
            row.lease_expires_at = None
            row.finished_at = now
            row.save(
                update_fields=[
                    "status",
                    "content",
                    "claim_token",
                    "lease_expires_at",
                    "finished_at",
                    "updated_at",
                ]
            )
            item = serialize_input_item(
                row,
                session_generation=session.generation,
                now=now,
                decision=live_decision,
                request_user=request_user,
            )
            return {"input": item}

    assert deferred_reject is not None
    raise deferred_reject


def claim_next_session_input(
    *, token_hash: str, envelope: dict[str, Any]
) -> dict[str, Any]:
    """Machine endpoint: poll/claim earliest valid queued input with idle write-throttling."""
    if is_creation_input_disabled():
        raise SyncRejectError(
            503,
            "creation_input_disabled",
            "网页远程输入通道已暂停。",
        )

    raw_slug = envelope.get("slug")
    if not isinstance(raw_slug, str):
        raise SyncRejectError(400, "invalid_slug", "缺少合法的会话 slug。")
    try:
        slug = validate_session_slug(raw_slug)
    except ValidationError as exc:
        raise SyncRejectError(400, "invalid_slug", exc.messages[0]) from exc

    try:
        source_tool, source_session_id = validate_source_identity(
            envelope.get("sourceTool"),
            envelope.get("sourceSessionId"),
        )
    except ValueError as exc:
        raise SyncRejectError(
            400, "invalid_session_meta", "sourceTool 或 sourceSessionId 格式非法。"
        ) from exc

    raw_worker_id = envelope.get("workerId", "local-daemon")
    if not isinstance(raw_worker_id, str) or not WORKER_ID_RE.fullmatch(
        raw_worker_id.strip()
    ):
        raise SyncRejectError(400, "invalid_payload", "workerId 格式非法。")
    worker_id = raw_worker_id.strip()

    raw_busy = envelope.get("busy", False)
    if not isinstance(raw_busy, bool):
        raise SyncRejectError(400, "invalid_payload", "busy 必须为布尔值。")
    worker_busy = raw_busy

    raw_lease = envelope.get("leaseSeconds", DEFAULT_LEASE_SECONDS)
    if not is_strict_int(raw_lease) or not (
        MIN_LEASE_SECONDS <= raw_lease <= MAX_LEASE_SECONDS
    ):
        raise SyncRejectError(
            400,
            "invalid_payload",
            f"leaseSeconds 必须为 {MIN_LEASE_SECONDS}..{MAX_LEASE_SECONDS} 之间的整数。",
        )
    lease_seconds = int(raw_lease)

    # Read-only fast path to avoid SQLite write amplification on idle 2s polling
    now = timezone.now()
    session_ro = SyncedSession.objects.filter(slug=slug).first()
    if session_ro is None:
        if SyncedSessionTombstone.objects.filter(slug=slug).exists():
            raise SyncRejectError(
                410, "session_deleted", "该会话已被站主删除，请停止轮询。"
            )
        return {"enabled": False, "input": None, "queuedCount": 0}
    if (session_ro.source_tool, session_ro.source_session_id) != (
        source_tool,
        source_session_id,
    ):
        raise SyncRejectError(409, "source_mismatch", "该 slug 已绑定其他来源会话。")

    policy_ro = SyncedSessionInputPolicy.objects.filter(
        session_id=session_ro.pk
    ).first()
    if (
        policy_ro is None
        or not policy_ro.input_enabled
        or not session_ro.requires_passcode
        or session_ro.source_tool != "agy"
    ):
        return {"enabled": False, "input": None, "queuedCount": 0}

    queued_count_ro = SyncedSessionInput.objects.filter(
        session_id=session_ro.pk,
        session_generation=session_ro.generation,
        status=INPUT_STATUS_QUEUED,
        expires_at__gt=now,
    ).count()
    needs_reconcile = SyncedSessionInput.objects.filter(
        session_id=session_ro.pk
    ).filter(
        models.Q(status=INPUT_STATUS_QUEUED, expires_at__lte=now)
        | (
            models.Q(status=INPUT_STATUS_QUEUED)
            & ~models.Q(session_generation=session_ro.generation)
        )
        | models.Q(
            status__in=(INPUT_STATUS_CLAIMED, INPUT_STATUS_RUNNING),
            lease_expires_at__lte=now,
        )
    ).exists()
    has_inflight_ro = SyncedSessionInput.objects.filter(
        session_id=session_ro.pk,
        status__in=(INPUT_STATUS_CLAIMED, INPUT_STATUS_RUNNING),
        lease_expires_at__gt=now,
    ).exists()
    poll_stale = (
        policy_ro.last_input_poll_at is None
        or (now - policy_ro.last_input_poll_at).total_seconds()
        >= CLAIM_POLL_WRITE_THROTTLE_SECONDS
    )
    can_claim_candidate = (not worker_busy) and (not has_inflight_ro) and queued_count_ro > 0
    if (
        not needs_reconcile
        and not can_claim_candidate
        and not poll_stale
        and policy_ro.last_worker_busy == worker_busy
    ):
        return {
            "enabled": True,
            "input": None,
            "queuedCount": queued_count_ro,
        }

    with transaction.atomic():
        now = timezone.now()
        token_row = (
            CreationSyncToken.objects.select_for_update()
            .filter(token_hash=token_hash, is_active=True)
            .first()
        )
        if token_row is None:
            raise SyncRejectError(401, "unauthorized", "同步令牌无效或已停用。")

        session = SyncedSession.objects.select_for_update().filter(slug=slug).first()
        if session is None:
            if SyncedSessionTombstone.objects.filter(slug=slug).exists():
                raise SyncRejectError(410, "session_deleted", "该会话已被站主删除。")
            return {"enabled": False, "input": None, "queuedCount": 0}
        if (session.source_tool, session.source_session_id) != (
            source_tool,
            source_session_id,
        ):
            raise SyncRejectError(409, "source_mismatch", "该 slug 已绑定其他来源会话。")

        policy = (
            SyncedSessionInputPolicy.objects.select_for_update()
            .filter(session_id=session.pk)
            .first()
        )
        if (
            policy is None
            or not policy.input_enabled
            or not session.requires_passcode
            or session.source_tool != "agy"
        ):
            return {"enabled": False, "input": None, "queuedCount": 0}
        if is_creation_input_disabled():
            raise SyncRejectError(503, "creation_input_disabled", "网页远程输入通道已暂停。")

        reconcile_session_inputs_in_tx(session, now)

        policy.last_input_poll_at = now
        policy.last_worker_busy = worker_busy
        policy.save(update_fields=["last_input_poll_at", "last_worker_busy", "updated_at"])

        token_row.last_used_at = now
        token_row.save(update_fields=["last_used_at"])

        has_inflight = SyncedSessionInput.objects.filter(
            session_id=session.pk,
            status__in=(INPUT_STATUS_CLAIMED, INPUT_STATUS_RUNNING),
        ).exists()

        claimed_payload: dict[str, Any] | None = None
        if not worker_busy and not has_inflight:
            candidates = list(
                SyncedSessionInput.objects.select_for_update()
                .filter(
                    session_id=session.pk,
                    session_generation=session.generation,
                    status=INPUT_STATUS_QUEUED,
                    expires_at__gt=now,
                )
                .order_by("id")
            )
            for cand in candidates:
                if not verify_input_actor_still_writable(session, cand):
                    cand.status = INPUT_STATUS_CANCELLED
                    cand.content = cand.content_preview
                    cand.claim_token = ""
                    cand.lease_expires_at = None
                    cand.finished_at = now
                    cand.save(
                        update_fields=[
                            "status",
                            "content",
                            "claim_token",
                            "lease_expires_at",
                            "finished_at",
                            "updated_at",
                        ]
                    )
                    continue

                claim_tok = secrets.token_hex(16)
                cand.status = INPUT_STATUS_CLAIMED
                cand.claim_token = claim_tok
                cand.worker_id = worker_id
                cand.claimed_at = now
                cand.lease_expires_at = now + timedelta(seconds=lease_seconds)
                cand.base_step_index = max(cand.base_step_index, session.max_step_index)
                cand.save(
                    update_fields=[
                        "status",
                        "claim_token",
                        "worker_id",
                        "claimed_at",
                        "lease_expires_at",
                        "base_step_index",
                        "updated_at",
                    ]
                )
                claimed_payload = {
                    "inputId": cand.input_id,
                    "claimToken": claim_tok,
                    "generation": cand.session_generation,
                    "content": cand.content,
                    "baseStepIndex": cand.base_step_index,
                    "createdAt": _format_dt(cand.created_at),
                    "expiresAt": _format_dt(cand.expires_at),
                }
                break

        remaining_queued = SyncedSessionInput.objects.filter(
            session_id=session.pk,
            session_generation=session.generation,
            status=INPUT_STATUS_QUEUED,
            expires_at__gt=now,
        ).count()
        return {
            "enabled": True,
            "input": claimed_payload,
            "queuedCount": remaining_queued,
        }


def heartbeat_session_input(
    *, token_hash: str, envelope: dict[str, Any]
) -> dict[str, Any]:
    """Machine endpoint: two-phase `claimed -> running` barrier, lease renewal, and terminal reports."""
    raw_slug = envelope.get("slug")
    if not isinstance(raw_slug, str):
        raise SyncRejectError(400, "invalid_slug", "缺少合法的会话 slug。")
    try:
        slug = validate_session_slug(raw_slug)
    except ValidationError as exc:
        raise SyncRejectError(400, "invalid_slug", exc.messages[0]) from exc

    try:
        source_tool, source_session_id = validate_source_identity(
            envelope.get("sourceTool"),
            envelope.get("sourceSessionId"),
        )
    except ValueError as exc:
        raise SyncRejectError(
            400, "invalid_session_meta", "sourceTool 或 sourceSessionId 格式非法。"
        ) from exc

    raw_input_id = envelope.get("inputId")
    raw_claim_token = envelope.get("claimToken")
    target_status = envelope.get("status")
    if (
        not isinstance(raw_input_id, str)
        or not INPUT_ID_RE.fullmatch(raw_input_id.strip())
        or not isinstance(raw_claim_token, str)
        or not (16 <= len(raw_claim_token.strip()) <= 64)
    ):
        raise SyncRejectError(400, "invalid_payload", "inputId 或 claimToken 格式非法。")
    input_id = raw_input_id.strip()
    claim_token = raw_claim_token.strip()

    if target_status not in (
        INPUT_STATUS_RUNNING,
        INPUT_STATUS_COMPLETED,
        INPUT_STATUS_FAILED,
    ):
        raise SyncRejectError(
            400,
            "invalid_payload",
            "status 仅支持 running、completed 或 failed。",
        )

    raw_lease = envelope.get("leaseSeconds", DEFAULT_LEASE_SECONDS)
    if not is_strict_int(raw_lease) or not (
        MIN_LEASE_SECONDS <= raw_lease <= MAX_LEASE_SECONDS
    ):
        raise SyncRejectError(
            400,
            "invalid_payload",
            f"leaseSeconds 必须为 {MIN_LEASE_SECONDS}..{MAX_LEASE_SECONDS} 之间的整数。",
        )
    lease_seconds = int(raw_lease)

    raw_step_idx = envelope.get("dispatchedStepIndex")
    dispatched_step_index: int | None = None
    if raw_step_idx is not None:
        if not is_strict_int(raw_step_idx) or not (0 <= raw_step_idx <= MAX_STEP_INDEX):
            raise SyncRejectError(
                400, "invalid_payload", "dispatchedStepIndex 须为合法非负整数。"
            )
        dispatched_step_index = int(raw_step_idx)

    raw_err_code = envelope.get("errorCode", "")
    raw_err_msg = envelope.get("errorMessage", "")
    if (
        not isinstance(raw_err_code, str)
        or not ERROR_CODE_RE.fullmatch(raw_err_code.strip())
        or not isinstance(raw_err_msg, str)
        or len(raw_err_msg) > 240
        or has_illegal_text_control_chars(raw_err_msg, allow_newlines=False)
    ):
        raise SyncRejectError(400, "invalid_payload", "errorCode 或 errorMessage 格式非法。")
    err_code = raw_err_code.strip()
    err_msg = sanitize_input_preview(raw_err_msg.strip())[:240]

    deferred_reject: SyncRejectError | None = None

    with transaction.atomic():
        now = timezone.now()
        token_row = (
            CreationSyncToken.objects.select_for_update()
            .filter(token_hash=token_hash, is_active=True)
            .first()
        )
        if token_row is None:
            raise SyncRejectError(401, "unauthorized", "同步令牌无效或已停用。")

        session = SyncedSession.objects.select_for_update().filter(slug=slug).first()
        if session is None:
            if SyncedSessionTombstone.objects.filter(slug=slug).exists():
                raise SyncRejectError(410, "session_deleted", "该会话已被站主删除。")
            raise SyncRejectError(404, "not_found", "会话不存在。")
        if (session.source_tool, session.source_session_id) != (
            source_tool,
            source_session_id,
        ):
            raise SyncRejectError(409, "source_mismatch", "该 slug 已绑定其他来源会话。")

        policy = (
            SyncedSessionInputPolicy.objects.select_for_update()
            .filter(session_id=session.pk)
            .first()
        )
        row = (
            SyncedSessionInput.objects.select_for_update()
            .filter(session_id=session.pk, input_id=input_id)
            .first()
        )
        if row is None:
            raise SyncRejectError(404, "not_found", "指定的输入任务不存在。")

        token_matches = bool(
            row.claim_token and hmac.compare_digest(row.claim_token, claim_token)
        )

        # 1. Terminal idempotency fast path (BEFORE lease check; preserves claim_token on terminal)
        if (
            token_matches
            and target_status in (INPUT_STATUS_COMPLETED, INPUT_STATUS_FAILED)
            and row.status == target_status
        ):
            if dispatched_step_index is not None and row.dispatched_step_index is None:
                row.dispatched_step_index = dispatched_step_index
                row.save(update_fields=["dispatched_step_index", "updated_at"])
            token_row.last_used_at = now
            token_row.save(update_fields=["last_used_at"])
            return {
                "ok": True,
                "inputId": row.input_id,
                "status": row.status,
                "dispatchedStepIndex": row.dispatched_step_index,
                "idempotent": True,
            }

        # 2. Reconcile expired leases before evaluating live transitions (commit via deferred_reject on error)
        reconcile_session_inputs_in_tx(session, now)
        row.refresh_from_db()
        token_matches = bool(
            row.claim_token and hmac.compare_digest(row.claim_token, claim_token)
        )
        if not token_matches or row.status not in (
            INPUT_STATUS_CLAIMED,
            INPUT_STATUS_RUNNING,
        ):
            deferred_reject = SyncRejectError(
                409, "lease_lost", "输入任务租约已失效或状态已变更。"
            )
        elif row.status == INPUT_STATUS_CLAIMED and target_status == INPUT_STATUS_COMPLETED:
            # 3. Strict transition matrix: `claimed` CANNOT jump directly to `completed`
            deferred_reject = SyncRejectError(
                409,
                "invalid_state_transition",
                "必须先完成 claimed -> running 启动屏障后才能上报 completed。",
            )

        # 4. Two-phase `claimed -> running` launch barrier (validated BEFORE mutating policy busy state!)
        if (
            deferred_reject is None
            and row.status == INPUT_STATUS_CLAIMED
            and target_status == INPUT_STATUS_RUNNING
        ):
            if is_creation_input_disabled():
                if row.expires_at > now and row.session_generation == session.generation:
                    row.status = INPUT_STATUS_QUEUED
                    row.claim_token = ""
                    row.worker_id = ""
                    row.claimed_at = None
                    row.lease_expires_at = None
                    row.save(
                        update_fields=[
                            "status",
                            "claim_token",
                            "worker_id",
                            "claimed_at",
                            "lease_expires_at",
                            "updated_at",
                        ]
                    )
                else:
                    row.status = INPUT_STATUS_EXPIRED
                    row.content = row.content_preview
                    row.claim_token = ""
                    row.lease_expires_at = None
                    row.finished_at = now
                    row.save(
                        update_fields=[
                            "status",
                            "content",
                            "claim_token",
                            "lease_expires_at",
                            "finished_at",
                            "updated_at",
                        ]
                    )
                if policy is not None:
                    policy.last_input_poll_at = now
                    policy.last_worker_busy = False
                    policy.save(
                        update_fields=[
                            "last_input_poll_at",
                            "last_worker_busy",
                            "updated_at",
                        ]
                    )
                deferred_reject = SyncRejectError(
                    503,
                    "creation_input_disabled",
                    "网页远程输入通道已暂停，已阻断新任务启动。",
                )
            elif (
                policy is None
                or not policy.input_enabled
                or not session.requires_passcode
                or session.source_tool != "agy"
                or row.session_generation != session.generation
                or not verify_input_actor_still_writable(session, row)
            ):
                row.status = INPUT_STATUS_CANCELLED
                row.content = row.content_preview
                row.claim_token = ""
                row.lease_expires_at = None
                row.finished_at = now
                row.save(
                    update_fields=[
                        "status",
                        "content",
                        "claim_token",
                        "lease_expires_at",
                        "finished_at",
                        "updated_at",
                    ]
                )
                if policy is not None:
                    policy.last_input_poll_at = now
                    policy.last_worker_busy = False
                    policy.save(
                        update_fields=[
                            "last_input_poll_at",
                            "last_worker_busy",
                            "updated_at",
                        ]
                    )
                deferred_reject = SyncRejectError(
                    409,
                    "lease_lost",
                    "会话策略或提交者写权限已变更，已取消该任务并阻断启动。",
                )

        if deferred_reject is None:
            # 5. All checks passed -> apply state transition and update policy heartbeat
            if target_status == INPUT_STATUS_RUNNING:
                if row.status == INPUT_STATUS_CLAIMED:
                    row.status = INPUT_STATUS_RUNNING
                    row.dispatched_at = now
                row.lease_expires_at = now + timedelta(seconds=lease_seconds)
                if dispatched_step_index is not None:
                    row.dispatched_step_index = dispatched_step_index
                row.save(
                    update_fields=[
                        "status",
                        "dispatched_at",
                        "lease_expires_at",
                        "dispatched_step_index",
                        "updated_at",
                    ]
                )
            else:
                row.status = target_status
                row.content = row.content_preview
                row.lease_expires_at = None
                row.finished_at = now
                if dispatched_step_index is not None:
                    row.dispatched_step_index = dispatched_step_index
                if target_status == INPUT_STATUS_FAILED:
                    row.error_code = err_code or "execution_failed"
                    row.error_message = err_msg or "本机执行指令失败，请稍后重试。"
                row.save(
                    update_fields=[
                        "status",
                        "content",
                        "lease_expires_at",
                        "finished_at",
                        "dispatched_step_index",
                        "error_code",
                        "error_message",
                        "updated_at",
                    ]
                )

            if policy is not None:
                policy.last_input_poll_at = now
                policy.last_worker_busy = target_status == INPUT_STATUS_RUNNING
                policy.save(
                    update_fields=[
                        "last_input_poll_at",
                        "last_worker_busy",
                        "updated_at",
                    ]
                )
            token_row.last_used_at = now
            token_row.save(update_fields=["last_used_at"])
            return {
                "ok": True,
                "inputId": row.input_id,
                "status": row.status,
                "dispatchedStepIndex": row.dispatched_step_index,
                "idempotent": False,
            }

    assert deferred_reject is not None
    raise deferred_reject


# ---------------------------------------------------------------------------
# Passcode & Policy Management Operations (used by `creation_admin`)
# ---------------------------------------------------------------------------


def validate_passcode_scope(raw_scope: str) -> Literal["read", "write"]:
    cleaned = (raw_scope or "").strip().lower()
    if cleaned == PASSCODE_SCOPE_READ:
        return PASSCODE_SCOPE_READ
    if cleaned == PASSCODE_SCOPE_WRITE:
        return PASSCODE_SCOPE_WRITE
    raise ValidationError("授权码权限 scope 仅支持 read 或 write。")


def add_session_passcode_in_tx(
    *,
    slug: str,
    raw_passcode: str,
    scope: str,
    label: str = "",
) -> SyncedSessionPasscode:
    valid_scope = validate_passcode_scope(scope)
    cleaned_pc = (raw_passcode or "").strip()
    if not cleaned_pc or has_illegal_text_control_chars(cleaned_pc, allow_newlines=False):
        raise ValidationError("授权码不能为空且不得包含控制字符。")
    cleaned_label = (label or "").strip()
    if len(cleaned_label) > 80 or has_illegal_text_control_chars(
        cleaned_label, allow_newlines=False
    ):
        raise ValidationError("备注 --label 须为不超过 80 个安全字符。")

    with transaction.atomic():
        session = SyncedSession.objects.select_for_update().filter(slug=slug).first()
        if session is None:
            raise ValidationError(f"会话 slug={slug!r} 不存在。")
        if not session.requires_passcode:
            raise ValidationError("公开会话不能添加分级授权码；请先切换为受保护模式。")
        active_count = SyncedSessionPasscode.objects.filter(
            session_id=session.pk, is_active=True
        ).count()
        if active_count >= MAX_PASSCODES_PER_SESSION:
            raise ValidationError(
                f"单个会话最多支持 {MAX_PASSCODES_PER_SESSION} 个活跃分级授权码。"
            )
        lookup = compute_passcode_lookup_hmac(session.pk, cleaned_pc)
        if SyncedSessionPasscode.objects.filter(
            session_id=session.pk, is_active=True, lookup_hmac=lookup
        ).exists():
            raise ValidationError("该会话已存在相同明文的活跃分级授权码。")
        if session.passcode_hash and verify_session_passcode(
            cleaned_pc, session.passcode_hash
        ):
            raise ValidationError(
                "该明文与会话原有单码一致，请改用 `upgrade-legacy-passcode` 升级避免跨表同明文异盐分叉。"
            )
        return SyncedSessionPasscode.objects.create(
            session=session,
            label=cleaned_label,
            scope=valid_scope,
            lookup_hmac=lookup,
            passcode_hash=make_password(cleaned_pc),
            version=1,
            is_active=True,
        )


def upgrade_legacy_passcode_in_tx(
    *,
    slug: str,
    raw_passcode: str,
    scope: str,
    label: str | None = None,
) -> tuple[SyncedSessionPasscode, bool, int]:
    """Promote existing `SyncedSession.passcode_hash` into `SyncedSessionPasscode` reusing the exact hash."""
    valid_scope = validate_passcode_scope(scope)
    cleaned_pc = (raw_passcode or "").strip()
    if not cleaned_pc or has_illegal_text_control_chars(cleaned_pc, allow_newlines=False):
        raise ValidationError("授权码不能为空且不得包含控制字符。")
    cleaned_label: str | None = None
    if label is not None:
        cleaned_label = label.strip()
        if len(cleaned_label) > 80 or has_illegal_text_control_chars(
            cleaned_label, allow_newlines=False
        ):
            raise ValidationError("备注 --label 须为不超过 80 个安全字符。")

    with transaction.atomic():
        now = timezone.now()
        session = SyncedSession.objects.select_for_update().filter(slug=slug).first()
        if session is None:
            raise ValidationError(f"会话 slug={slug!r} 不存在。")
        if not session.requires_passcode or not session.passcode_hash:
            raise ValidationError("该会话未配置 legacy 单码，无法执行 upgrade-legacy-passcode。")
        if not verify_session_passcode(cleaned_pc, session.passcode_hash):
            raise ValidationError("提供的明文授权码与当前会话既有 legacy 授权码不匹配。")

        lookup = compute_passcode_lookup_hmac(session.pk, cleaned_pc)
        existing = (
            SyncedSessionPasscode.objects.select_for_update()
            .filter(session_id=session.pk, is_active=True, lookup_hmac=lookup)
            .first()
        )
        cancelled_count = 0
        if existing is not None:
            prev_scope = existing.scope
            existing.scope = valid_scope
            existing.passcode_hash = session.passcode_hash
            if cleaned_label is not None:
                existing.label = cleaned_label
            existing.save(update_fields=["scope", "passcode_hash", "label", "updated_at"])
            if prev_scope == PASSCODE_SCOPE_WRITE and valid_scope == PASSCODE_SCOPE_READ:
                cancelled_count = cancel_pending_inputs_for_passcode_keys_in_tx(
                    session, now=now, passcode_key_ids=[existing.key_id]
                )
            return existing, False, cancelled_count

        active_count = SyncedSessionPasscode.objects.filter(
            session_id=session.pk, is_active=True
        ).count()
        if active_count >= MAX_PASSCODES_PER_SESSION:
            raise ValidationError(
                f"单个会话最多支持 {MAX_PASSCODES_PER_SESSION} 个活跃分级授权码。"
            )
        row = SyncedSessionPasscode.objects.create(
            session=session,
            label=cleaned_label or "主授权码",
            scope=valid_scope,
            lookup_hmac=lookup,
            passcode_hash=session.passcode_hash,
            version=1,
            is_active=True,
        )
        return row, True, 0


def revoke_session_passcodes_in_tx(
    *,
    slug: str,
    key_id: str | None = None,
    revoke_all: bool = False,
) -> tuple[list[str], bool, int]:
    """Revoke one or all multi-passcodes, sync-clear matching legacy hash, and cancel queued/claimed inputs."""
    if not revoke_all and not key_id:
        raise ValidationError("必须指定 --key-id 或 --all。")
    if key_id is not None and not PASSCODE_KEY_ID_RE.fullmatch(key_id.strip()):
        raise ValidationError("无效的 --key-id 格式（须为 16 位十六进制字符串）。")

    with transaction.atomic():
        now = timezone.now()
        session = SyncedSession.objects.select_for_update().filter(slug=slug).first()
        if session is None:
            raise ValidationError(f"会话 slug={slug!r} 不存在。")

        qs = SyncedSessionPasscode.objects.select_for_update().filter(
            session_id=session.pk, is_active=True
        )
        if not revoke_all:
            assert key_id is not None
            qs = qs.filter(key_id=key_id.strip())
        rows = list(qs)
        if not revoke_all and not rows:
            raise ValidationError(f"未找到会话 {slug!r} 对应的活跃授权码 key_id={key_id!r}。")

        revoked_keys: list[str] = []
        cleared_legacy = False
        for row in rows:
            revoked_keys.append(row.key_id)
            if session.passcode_hash and row.passcode_hash == session.passcode_hash:
                cleared_legacy = True
            row.is_active = False
            row.version += 1
            row.save(update_fields=["is_active", "version", "updated_at"])

        if cleared_legacy:
            session.passcode_hash = ""
            session.passcode_version += 1
            session.save(update_fields=["passcode_hash", "passcode_version", "updated_at"])

        cancelled = cancel_pending_inputs_for_passcode_keys_in_tx(
            session, now=now, passcode_key_ids=revoked_keys
        )
        return revoked_keys, cleared_legacy, cancelled


def set_session_input_policy_in_tx(
    *,
    slug: str,
    enabled: bool,
    input_ttl_seconds: int | None = None,
    max_pending_inputs: int | None = None,
) -> tuple[SyncedSessionInputPolicy, int]:
    """Enable or disable remote web input on a session (cancelling queued/claimed when disabled)."""
    if input_ttl_seconds is not None and not (
        MIN_INPUT_TTL_SECONDS <= input_ttl_seconds <= MAX_INPUT_TTL_SECONDS
    ):
        raise ValidationError(
            f"--input-ttl 须在 {MIN_INPUT_TTL_SECONDS}..{MAX_INPUT_TTL_SECONDS} 秒之间。"
        )
    if max_pending_inputs is not None and not (
        MIN_MAX_PENDING_INPUTS <= max_pending_inputs <= MAX_MAX_PENDING_INPUTS
    ):
        raise ValidationError(
            f"--max-pending-inputs 须在 {MIN_MAX_PENDING_INPUTS}..{MAX_MAX_PENDING_INPUTS} 之间。"
        )

    with transaction.atomic():
        now = timezone.now()
        session = SyncedSession.objects.select_for_update().filter(slug=slug).first()
        if session is None:
            raise ValidationError(f"会话 slug={slug!r} 不存在。")
        if enabled:
            if not session.requires_passcode:
                raise ValidationError("公开会话禁止启用网页端远程输入，请先设置授权码保护。")
            if session.source_tool != "agy":
                raise ValidationError("仅支持对主来源为 agy 的会话启用网页端远程输入。")

        policy, _ = SyncedSessionInputPolicy.objects.select_for_update().get_or_create(
            session=session,
            defaults={
                "input_enabled": enabled,
                "input_ttl_seconds": (
                    input_ttl_seconds
                    if input_ttl_seconds is not None
                    else DEFAULT_INPUT_TTL_SECONDS
                ),
                "max_pending_inputs": (
                    max_pending_inputs
                    if max_pending_inputs is not None
                    else DEFAULT_MAX_PENDING_INPUTS
                ),
            },
        )
        policy.input_enabled = enabled
        if input_ttl_seconds is not None:
            policy.input_ttl_seconds = input_ttl_seconds
        if max_pending_inputs is not None:
            policy.max_pending_inputs = max_pending_inputs
        policy.save(
            update_fields=[
                "input_enabled",
                "input_ttl_seconds",
                "max_pending_inputs",
                "updated_at",
            ]
        )

        cancelled = 0
        if not enabled:
            cancelled = cancel_pending_inputs_in_tx(session.pk, now=now)
        return policy, cancelled
