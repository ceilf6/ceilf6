"""Core domain services for synced AI coding sessions, access control, and sync ingestion."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import unicodedata
from collections.abc import Iterable
from datetime import datetime
from pathlib import Path
from typing import Any

from django.conf import settings
from django.contrib.auth.hashers import check_password, make_password
from django.core import signing
from django.core.cache import cache
from django.core.exceptions import ValidationError
from django.db import models, transaction
from django.http import HttpRequest, HttpResponseBase
from django.utils import timezone

from creation.models import (
    REPORTED_STATE_CHOICES,
    STEP_KIND_CHOICES,
    STEP_STATUS_CHOICES,
    STEP_STATUS_DONE,
    STEP_STATUS_ERROR,
    STEP_STATUS_RUNNING,
    CreationSyncToken,
    SyncedSession,
    SyncedSessionAccess,
    SyncedSessionReport,
    SyncedSessionStep,
    SyncedSessionTombstone,
    generate_session_auth_nonce,
    generate_session_generation,
    validate_session_slug,
)

UNLOCK_COOKIE_NAME = "wjh_creation_unlock"
UNLOCK_COOKIE_PATH = "/api/creation/"
UNLOCK_COOKIE_SALT = "creation.unlock.v1"
UNLOCK_COOKIE_MAX_AGE = 30 * 86400
UNLOCK_COOKIE_MAX_ENTRIES = 16

PASSCODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
PASSCODE_LENGTH = 12

MAX_SYNC_BODY_BYTES = 32768
MAX_UNLOCK_BODY_BYTES = 4096
MAX_RUNTIME_JSON_BYTES = 12288
MAX_THINKING_TEXT_BYTES = 12288
MAX_TOOL_CALLS_JSON_BYTES = 12288
MAX_CONTENT_MD_BYTES = 16384
MAX_SYNC_STEPS_PER_BATCH = 50
MAX_SKIPPED_INDICES_PER_BATCH = 2000
MAX_RUNNING_TASKS = 20
MAX_STEP_INDEX = 10_000_000
MAX_SQLITE_INT64 = (1 << 63) - 1

SOURCE_TOOL_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,23}$")
GENERATION_HEX_RE = re.compile(r"^[0-9a-f]{16}$")

VALID_REPORTED_STATES = frozenset(key for key, _ in REPORTED_STATE_CHOICES)
VALID_STEP_KINDS = frozenset(key for key, _ in STEP_KIND_CHOICES)
VALID_STEP_STATUSES = frozenset(key for key, _ in STEP_STATUS_CHOICES)
STEP_VIEW_MODE_FULL = "full"
STEP_VIEW_MODE_DIALOGUE = "dialogue"
VALID_STEP_VIEW_MODES = frozenset({STEP_VIEW_MODE_FULL, STEP_VIEW_MODE_DIALOGUE})


def parse_step_view_mode(raw_mode: object) -> str:
    """Parse optional `?mode=dialogue|full` view mode (defaults to `'full'` when omitted)."""
    if raw_mode is None or raw_mode == "":
        return STEP_VIEW_MODE_FULL
    if not isinstance(raw_mode, str):
        raise ValueError("invalid_mode")
    cleaned = raw_mode.strip().lower()
    if cleaned not in VALID_STEP_VIEW_MODES:
        raise ValueError("invalid_mode")
    return cleaned


def apply_step_view_mode_filter(
    qs: models.QuerySet[SyncedSessionStep],
    view_mode: str,
) -> models.QuerySet[SyncedSessionStep]:
    """Filter step queryset for `'dialogue'` (non-blank user/assistant messages) vs `'full'`."""
    if view_mode == STEP_VIEW_MODE_DIALOGUE:
        return (
            qs.filter(kind__in=("user", "assistant"))
            .annotate(
                _trimmed_content=models.Func(
                    models.F("content_md"),
                    models.Value(" \t\r\n"),
                    function="TRIM",
                    output_field=models.TextField(),
                )
            )
            .exclude(_trimmed_content="")
        )
    return qs
REQUIRED_RUNTIME_KEYS = frozenset(
    {
        "runtimeUpdatedNs",
        "workspaceLabel",
        "gitBranch",
        "activeModel",
        "reportedState",
        "agentCount",
        "runningTasks",
        "omittedTaskCount",
    }
)
REQUIRED_TASK_KEYS = frozenset({"id", "title", "startedAt", "status"})
STEP_STATUS_RANK = {
    STEP_STATUS_RUNNING: 1,
    STEP_STATUS_DONE: 2,
    STEP_STATUS_ERROR: 2,
}

# Precomputed dummy PBKDF2 hash used when passcode_hash is empty to equalize timing.
_DUMMY_PASSCODE_HASH = make_password("dummy-creation-passcode-constant-time")


class SyncRejectError(Exception):
    """Raised inside sync write transaction to force full rollback before returning HTTP error."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra or {}

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "error": self.code,
            "message": self.message,
        }
        payload.update(self.extra)
        return payload


def is_creation_disabled() -> bool:
    """Return True when creation service is disabled by env flag or kill-switch file."""
    if not getattr(settings, "CREATION_ENABLED", True):
        return True
    disable_file = getattr(settings, "CREATION_DISABLE_FILE", None)
    if disable_file:
        try:
            return Path(disable_file).is_file()
        except OSError:
            return False
    return False


def is_strict_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def has_illegal_text_control_chars(text: str, *, allow_newlines: bool) -> bool:
    """Reject binary C0/C1 control chars and unpaired surrogates while permitting Markdown newlines."""
    for ch in text:
        if allow_newlines and ch in ("\n", "\r", "\t"):
            continue
        code = ord(ch)
        if code < 32 or code == 127 or (0x80 <= code <= 0x9F):
            return True
        if unicodedata.category(ch) == "Cs":
            return True
    return False


def hash_sync_token(plaintext: str) -> str:
    return hashlib.sha256(plaintext.encode("utf-8")).hexdigest()


def generate_sync_token() -> tuple[str, str, str]:
    """Return `(plaintext, sha256_hex, masked_prefix)` for a fresh machine sync token."""
    plaintext = f"csync_{secrets.token_urlsafe(28)}"
    return plaintext, hash_sync_token(plaintext), f"{plaintext[:12]}…"


def generate_passcode() -> str:
    """Generate a 12-character unambiguous passcode (60-bit entropy)."""
    return "".join(secrets.choice(PASSCODE_ALPHABET) for _ in range(PASSCODE_LENGTH))


def verify_session_passcode(raw_passcode: str, stored_hash: str) -> bool:
    """Constant-time passcode verification with dummy fallback when hash is empty."""
    if not stored_hash:
        check_password(raw_passcode or "", _DUMMY_PASSCODE_HASH)
        return False
    if not raw_passcode:
        check_password("", stored_hash)
        return False
    return check_password(raw_passcode, stored_hash)


def set_session_passcode(
    session: SyncedSession,
    *,
    raw_passcode: str | None = None,
    make_public: bool = False,
) -> SyncedSession:
    """Atomically update passcode/public mode and bump passcode_version on persisted rows."""
    if make_public:
        next_requires = False
        next_hash = ""
    else:
        if not raw_passcode or not raw_passcode.strip():
            raise ValueError("raw_passcode must be non-empty unless make_public=True.")
        next_requires = True
        next_hash = make_password(raw_passcode)

    if session.pk is None:
        session.requires_passcode = next_requires
        session.passcode_hash = next_hash
        if not session.passcode_version:
            session.passcode_version = 1
        return session

    with transaction.atomic():
        locked = SyncedSession.objects.select_for_update().get(pk=session.pk)
        if make_public and SyncedSessionReport.objects.filter(
            session_id=locked.pk,
            is_deleted=False,
        ).exists():
            raise ValidationError(
                "该会话关联了受保护的研究看板报告，禁止直接切换为公开模式；请先执行 delete-report 撤下报告。"
            )
        locked.requires_passcode = next_requires
        locked.passcode_hash = next_hash
        locked.passcode_version += 1
        locked.save(
            update_fields=[
                "requires_passcode",
                "passcode_hash",
                "passcode_version",
                "updated_at",
            ]
        )
        session.requires_passcode = locked.requires_passcode
        session.passcode_hash = locked.passcode_hash
        session.passcode_version = locked.passcode_version
        session.updated_at = locked.updated_at
    return session


def delete_sessions_with_tombstone(sessions: Iterable[SyncedSession]) -> list[str]:
    """Atomically delete sessions and record tombstones so stale daemons receive 410 Gone."""
    deleted_slugs: list[str] = []
    with transaction.atomic():
        pks: list[int] = []
        for sess in sessions:
            validate_session_slug(sess.slug)
            deleted_slugs.append(sess.slug)
            if sess.pk is not None:
                pks.append(sess.pk)
        if pks:
            SyncedSessionReport.objects.filter(session_id__in=pks).delete()
            SyncedSession.objects.filter(pk__in=pks).delete()
        now = timezone.now()
        for slug in deleted_slugs:
            SyncedSessionTombstone.objects.update_or_create(
                slug=slug,
                defaults={"deleted_at": now},
            )
    return deleted_slugs


def can_view_all_creation_sessions(user: Any) -> bool:
    """Global creation read privilege: superuser or explicit `creation.view_syncedsession` only."""
    return bool(
        user is not None
        and getattr(user, "is_authenticated", False)
        and getattr(user, "is_active", False)
        and (
            getattr(user, "is_superuser", False)
            or user.has_perm("creation.view_syncedsession")
        )
    )


def load_unlock_cookie_map(request: HttpRequest) -> dict[str, dict[str, Any]]:
    raw = request.COOKIES.get(UNLOCK_COOKIE_NAME, "")
    if not raw:
        return {}
    try:
        loaded = signing.loads(
            raw,
            salt=UNLOCK_COOKIE_SALT,
            max_age=UNLOCK_COOKIE_MAX_AGE,
        )
    except signing.BadSignature:
        return {}
    if not isinstance(loaded, dict):
        return {}
    cleaned: dict[str, dict[str, Any]] = {}
    for slug, entry in loaded.items():
        if (
            isinstance(slug, str)
            and isinstance(entry, dict)
            and isinstance(entry.get("n"), str)
            and is_strict_int(entry.get("v"))
        ):
            cleaned[slug] = {"n": entry["n"], "v": entry["v"]}
            if len(cleaned) >= UNLOCK_COOKIE_MAX_ENTRIES:
                break
    return cleaned


def write_unlock_cookie(
    response: HttpResponseBase,
    request: HttpRequest,
    entries: dict[str, dict[str, Any]],
) -> None:
    trimmed_items = list(entries.items())[-UNLOCK_COOKIE_MAX_ENTRIES:]
    signed = signing.dumps(dict(trimmed_items), salt=UNLOCK_COOKIE_SALT, compress=True)
    response.set_cookie(
        UNLOCK_COOKIE_NAME,
        signed,
        max_age=UNLOCK_COOKIE_MAX_AGE,
        path=UNLOCK_COOKIE_PATH,
        httponly=True,
        samesite="Lax",
        secure=request.is_secure(),
    )


def delete_unlock_cookie(response: HttpResponseBase) -> None:
    response.delete_cookie(
        UNLOCK_COOKIE_NAME,
        path=UNLOCK_COOKIE_PATH,
        samesite="Lax",
    )


def resolve_session_access(
    request: HttpRequest, session: SyncedSession
) -> tuple[bool, str | None]:
    """Determine `(unlocked, unlock_method)` with strict isolation between auth users and anon cookies."""
    if not session.requires_passcode:
        return True, "public"

    user = getattr(request, "user", None)
    if (
        user is not None
        and getattr(user, "is_authenticated", False)
        and getattr(user, "is_active", False)
    ):
        if can_view_all_creation_sessions(user):
            return True, "owner"
        grant = SyncedSessionAccess.objects.filter(
            session_id=session.pk,
            user_id=user.pk,
        ).first()
        if grant is not None:
            if grant.is_permanent:
                return True, "permanent_grant"
            if grant.redeemed_passcode_version == session.passcode_version:
                return True, "account_passcode"
        return False, None

    # Inactive authenticated account or anonymous visitor:
    if user is not None and getattr(user, "is_authenticated", False):
        return False, None

    cookie_map = load_unlock_cookie_map(request)
    entry = cookie_map.get(session.slug)
    if (
        entry is not None
        and entry.get("n") == session.auth_nonce
        and entry.get("v") == session.passcode_version
    ):
        return True, "cookie_passcode"
    return False, None


def compute_effective_status(
    session: SyncedSession, *, now: datetime | None = None
) -> str:
    """Derive live online state from `last_heartbeat_at` and `CREATION_HEARTBEAT_STALE_SECONDS`."""
    current_now = timezone.now() if now is None else now
    stale_seconds = int(getattr(settings, "CREATION_HEARTBEAT_STALE_SECONDS", 180))
    if session.last_heartbeat_at is None:
        return "offline"
    elapsed = (current_now - session.last_heartbeat_at).total_seconds()
    if elapsed > stale_seconds:
        return "offline"
    return session.reported_state


def _format_dt(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.isoformat()


def serialize_public_session_card(
    session: SyncedSession,
    *,
    request: HttpRequest,
    now: datetime | None = None,
    access_override: tuple[bool, str | None] | None = None,
) -> dict[str, Any]:
    """Serialize strictly whitelisted public shell fields (zero protected fields when locked)."""
    unlocked, unlock_method = (
        access_override
        if access_override is not None
        else resolve_session_access(request, session)
    )
    payload: dict[str, Any] = {
        "slug": session.slug,
        "title": session.title,
        "subtitle": session.subtitle,
        "sourceTool": session.source_tool,
        "workspaceLabel": session.workspace_label,
        "effectiveStatus": compute_effective_status(session, now=now),
        "stepCount": session.step_count,
        "lastHeartbeatAt": _format_dt(session.last_heartbeat_at),
        "lastActivityAt": _format_dt(session.last_activity_at),
        "requiresPasscode": session.requires_passcode,
        "unlocked": unlocked,
        "unlockMethod": unlock_method,
    }
    if can_view_all_creation_sessions(getattr(request, "user", None)):
        payload["isPublished"] = session.is_published
        payload["isListed"] = session.is_listed
    return payload


def get_cached_dialogue_count(session: SyncedSession) -> int:
    """Return dialogue step count keyed by `(pk, generation, current_revision)` so 15s polls avoid repeated table scans."""
    if session.pk is None:
        return 0
    cache_key = f"creation:dlg_cnt:{session.pk}:{session.generation}:{session.current_revision}"
    cached = cache.get(cache_key)
    if is_strict_int(cached) and cached >= 0:
        return int(cached)
    computed = apply_step_view_mode_filter(
        SyncedSessionStep.objects.filter(session_id=session.pk),
        STEP_VIEW_MODE_DIALOGUE,
    ).count()
    cache.set(cache_key, computed, timeout=3600)
    return computed


def serialize_unlocked_session(
    session: SyncedSession,
    *,
    request: HttpRequest,
    unlock_method: str | None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Serialize full session status bar and running task drawer for authorized viewers."""
    payload = serialize_public_session_card(
        session,
        request=request,
        now=now,
        access_override=(True, unlock_method),
    )
    try:
        parsed_tasks = json.loads(session.running_tasks_json or "[]")
        running_tasks = parsed_tasks if isinstance(parsed_tasks, list) else []
    except ValueError:
        running_tasks = []
    payload.update(
        {
            "generation": session.generation,
            "currentRevision": session.current_revision,
            "reportedState": session.reported_state,
            "gitBranch": session.git_branch,
            "activeModel": session.active_model,
            "agentCount": session.agent_count,
            "dialogueCount": get_cached_dialogue_count(session),
            "runningTasks": running_tasks,
            "omittedTaskCount": session.omitted_task_count,
            "sourceSessionId": session.source_session_id,
        }
    )
    return payload


def serialize_step(step: SyncedSessionStep) -> dict[str, Any]:
    try:
        parsed_calls = json.loads(step.tool_calls_json or "[]")
        tool_calls = parsed_calls if isinstance(parsed_calls, list) else []
    except ValueError:
        tool_calls = []
    return {
        "stepIndex": step.step_index,
        "revision": step.revision,
        "kind": step.kind,
        "status": step.status,
        "createdAtSource": step.created_at_source,
        "modelName": step.model_name,
        "thinkingText": step.thinking_text,
        "toolCalls": tool_calls,
        "contentMd": step.content_md,
        "inputTokens": step.input_tokens,
        "outputTokens": step.output_tokens,
        "cacheReadTokens": step.cache_read_tokens,
        "updatedAt": _format_dt(step.updated_at),
    }


def build_unlocked_initial_payload(
    session: SyncedSession,
    *,
    request: HttpRequest,
    unlock_method: str | None,
    page_size: int = 80,
    view_mode: str = STEP_VIEW_MODE_FULL,
) -> dict[str, Any]:
    """Snapshot `generation`/`current_revision`, then read latest `page_size` steps for `view_mode`."""
    session_pk = session.pk
    gen = session.generation
    snap_rev = session.current_revision
    base_qs = apply_step_view_mode_filter(
        SyncedSessionStep.objects.filter(session_id=session.pk),
        view_mode,
    )
    rows = list(base_qs.order_by("-step_index")[: page_size + 1])
    has_more_history = len(rows) > page_size
    asc_rows = list(reversed(rows[:page_size]))
    next_before_step_index = (
        asc_rows[0].step_index if (has_more_history and asc_rows) else None
    )
    newest_step_index = asc_rows[-1].step_index if asc_rows else None
    return {
        "session": serialize_unlocked_session(
            session, request=request, unlock_method=unlock_method
        ),
        "steps": [serialize_step(row) for row in asc_rows],
        "pagination": {
            "generation": gen,
            "currentRevision": snap_rev,
            "viewMode": view_mode,
            "hasMoreHistory": has_more_history,
            "nextBeforeStepIndex": next_before_step_index,
            "newestStepIndex": newest_step_index,
        },
    }


def compute_step_payload_hash(step_data: dict[str, Any]) -> str:
    """Compute canonical 10-field UTF-8 JSON SHA-256 hex digest for step content idempotency."""
    raw_tool_calls = step_data.get("toolCalls")
    if isinstance(raw_tool_calls, str):
        raise TypeError("toolCalls must be a parsed list of dicts, not a JSON string.")
    normalized_calls: list[dict[str, str]] = []
    for item in raw_tool_calls or []:
        if not isinstance(item, dict):
            raise TypeError("Each toolCalls item must be a dict.")
        normalized_calls.append(
            {
                "name": str(item.get("name") or ""),
                "status": str(item.get("status") or ""),
                "summary": str(item.get("summary") or ""),
            }
        )

    canonical_obj = {
        "kind": str(step_data.get("kind") or ""),
        "status": str(step_data.get("status") or ""),
        "createdAtSource": str(step_data.get("createdAtSource") or ""),
        "modelName": str(step_data.get("modelName") or ""),
        "thinkingText": str(step_data.get("thinkingText") or ""),
        "toolCalls": normalized_calls,
        "contentMd": str(step_data.get("contentMd") or ""),
        "inputTokens": int(step_data.get("inputTokens") or 0),
        "outputTokens": int(step_data.get("outputTokens") or 0),
        "cacheReadTokens": int(step_data.get("cacheReadTokens") or 0),
    }
    encoded = json.dumps(
        canonical_obj,
        ensure_ascii=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def validate_source_identity(source_tool: object, source_session_id: object) -> tuple[str, str]:
    if (
        not isinstance(source_tool, str)
        or not SOURCE_TOOL_RE.fullmatch(source_tool)
        or not isinstance(source_session_id, str)
        or not (1 <= len(source_session_id) <= 128)
        or any(ch.isspace() for ch in source_session_id)
        or has_illegal_text_control_chars(source_session_id, allow_newlines=False)
    ):
        raise ValueError("Invalid sourceTool or sourceSessionId.")
    return source_tool, source_session_id


def _normalize_and_validate_runtime(raw_runtime: object) -> tuple[dict[str, Any], str]:
    if not isinstance(raw_runtime, dict) or set(raw_runtime.keys()) != REQUIRED_RUNTIME_KEYS:
        raise SyncRejectError(
            400,
            "invalid_runtime",
            "runtime 必须精确包含 8 个规定字段且类型合法。",
        )

    runtime_updated_ns = raw_runtime["runtimeUpdatedNs"]
    workspace_label = raw_runtime["workspaceLabel"]
    git_branch = raw_runtime["gitBranch"]
    active_model = raw_runtime["activeModel"]
    reported_state = raw_runtime["reportedState"]
    agent_count = raw_runtime["agentCount"]
    running_tasks = raw_runtime["runningTasks"]
    omitted_task_count = raw_runtime["omittedTaskCount"]

    if (
        not is_strict_int(runtime_updated_ns)
        or not (0 <= runtime_updated_ns <= MAX_SQLITE_INT64)
        or not isinstance(workspace_label, str)
        or len(workspace_label) > 160
        or has_illegal_text_control_chars(workspace_label, allow_newlines=False)
        or not isinstance(git_branch, str)
        or len(git_branch) > 120
        or has_illegal_text_control_chars(git_branch, allow_newlines=False)
        or not isinstance(active_model, str)
        or len(active_model) > 80
        or has_illegal_text_control_chars(active_model, allow_newlines=False)
        or not isinstance(reported_state, str)
        or reported_state not in VALID_REPORTED_STATES
        or not is_strict_int(agent_count)
        or not (0 <= agent_count <= 100_000)
        or not is_strict_int(omitted_task_count)
        or not (0 <= omitted_task_count <= 100_000)
        or not isinstance(running_tasks, list)
        or len(running_tasks) > MAX_RUNNING_TASKS
    ):
        raise SyncRejectError(
            400,
            "invalid_runtime",
            "runtime 字段类型或取值超出允许范围。",
        )

    normalized_tasks: list[dict[str, str]] = []
    for task in running_tasks:
        if not isinstance(task, dict) or not REQUIRED_TASK_KEYS.issubset(task.keys()):
            raise SyncRejectError(
                400,
                "invalid_runtime",
                "runningTasks 元素缺少必填字段 id/title/startedAt/status。",
            )
        t_id = task.get("id")
        t_title = task.get("title")
        t_started = task.get("startedAt")
        t_status = task.get("status")
        if (
            not isinstance(t_id, str)
            or not (1 <= len(t_id) <= 128)
            or has_illegal_text_control_chars(t_id, allow_newlines=False)
            or not isinstance(t_title, str)
            or len(t_title) > 2048
            or has_illegal_text_control_chars(t_title, allow_newlines=True)
            or not isinstance(t_started, str)
            or len(t_started) > 64
            or has_illegal_text_control_chars(t_started, allow_newlines=False)
            or not isinstance(t_status, str)
            or not (1 <= len(t_status) <= 32)
            or has_illegal_text_control_chars(t_status, allow_newlines=False)
        ):
            raise SyncRejectError(
                400,
                "invalid_runtime",
                "runningTasks 元素字段格式非法。",
            )
        normalized_tasks.append(
            {
                "id": t_id,
                "title": t_title,
                "startedAt": t_started,
                "status": t_status,
            }
        )

    normalized_runtime = {
        "runtimeUpdatedNs": runtime_updated_ns,
        "workspaceLabel": workspace_label,
        "gitBranch": git_branch,
        "activeModel": active_model,
        "reportedState": reported_state,
        "agentCount": agent_count,
        "runningTasks": normalized_tasks,
        "omittedTaskCount": omitted_task_count,
    }
    canonical_runtime_bytes = json.dumps(
        normalized_runtime,
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    if len(canonical_runtime_bytes) > MAX_RUNTIME_JSON_BYTES:
        raise SyncRejectError(
            400,
            "runtime_too_large",
            f"规范化 runtime 超过 {MAX_RUNTIME_JSON_BYTES} UTF-8 字节上限。",
        )
    tasks_json = json.dumps(
        normalized_tasks,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return normalized_runtime, tasks_json


def _extract_raw_step_index(raw_step: object) -> int:
    if not isinstance(raw_step, dict):
        raise SyncRejectError(400, "invalid_payload", "steps 元素必须为对象。")
    if "stepIndex" in raw_step:
        idx = raw_step["stepIndex"]
    elif "step_index" in raw_step:
        idx = raw_step["step_index"]
    else:
        raise SyncRejectError(400, "invalid_step_index", "步骤缺少 stepIndex。")
    if not is_strict_int(idx) or not (0 <= idx <= MAX_STEP_INDEX):
        raise SyncRejectError(
            400,
            "invalid_step_index",
            "stepIndex 必须为 0..10000000 之间的整数。",
        )
    return idx


def _normalize_and_validate_step(raw_step: dict[str, Any], step_index: int) -> dict[str, Any]:
    def _reject(msg: str) -> SyncRejectError:
        return SyncRejectError(
            400,
            "invalid_step",
            msg,
            extra={"stepIndex": step_index},
        )

    kind = raw_step.get("kind")
    status = raw_step.get("status")
    source_updated_ns = raw_step.get("sourceUpdatedNs")
    created_at_source = raw_step.get("createdAtSource", "")
    model_name = raw_step.get("modelName", "")
    thinking_text = raw_step.get("thinkingText", "")
    tool_calls = raw_step.get("toolCalls", [])
    content_md = raw_step.get("contentMd", "")
    input_tokens = raw_step.get("inputTokens", 0)
    output_tokens = raw_step.get("outputTokens", 0)
    cache_read_tokens = raw_step.get("cacheReadTokens", 0)

    if created_at_source is None:
        created_at_source = ""
    if model_name is None:
        model_name = ""
    if thinking_text is None:
        thinking_text = ""
    if tool_calls is None:
        tool_calls = []
    if content_md is None:
        content_md = ""
    if input_tokens is None:
        input_tokens = 0
    if output_tokens is None:
        output_tokens = 0
    if cache_read_tokens is None:
        cache_read_tokens = 0

    if not isinstance(kind, str) or kind not in VALID_STEP_KINDS:
        raise _reject("非法步骤 kind。")
    if not isinstance(status, str) or status not in VALID_STEP_STATUSES:
        raise _reject("非法步骤 status。")
    if not is_strict_int(source_updated_ns) or not (0 <= source_updated_ns <= MAX_SQLITE_INT64):
        raise _reject("sourceUpdatedNs 必须为非负 64 位整数。")
    for tok_val in (input_tokens, output_tokens, cache_read_tokens):
        if not is_strict_int(tok_val) or not (0 <= tok_val <= MAX_SQLITE_INT64):
            raise _reject("Token 计数必须为非负整数。")

    if (
        not isinstance(created_at_source, str)
        or len(created_at_source) > 48
        or has_illegal_text_control_chars(created_at_source, allow_newlines=False)
        or not isinstance(model_name, str)
        or len(model_name) > 80
        or has_illegal_text_control_chars(model_name, allow_newlines=False)
        or not isinstance(thinking_text, str)
        or has_illegal_text_control_chars(thinking_text, allow_newlines=True)
        or not isinstance(content_md, str)
        or has_illegal_text_control_chars(content_md, allow_newlines=True)
        or not isinstance(tool_calls, list)
    ):
        raise _reject("步骤文本字段或 toolCalls 类型/字符非法。")

    normalized_calls: list[dict[str, str]] = []
    for call in tool_calls:
        if not isinstance(call, dict):
            raise _reject("toolCalls 元素必须为字典对象。")
        c_name = call.get("name")
        c_status = call.get("status", "done")
        c_summary = call.get("summary", "")
        if c_status is None:
            c_status = "done"
        if c_summary is None:
            c_summary = ""
        if (
            not isinstance(c_name, str)
            or not (1 <= len(c_name) <= 80)
            or has_illegal_text_control_chars(c_name, allow_newlines=False)
            or not isinstance(c_status, str)
            or not (1 <= len(c_status) <= 24)
            or has_illegal_text_control_chars(c_status, allow_newlines=False)
            or not isinstance(c_summary, str)
            or has_illegal_text_control_chars(c_summary, allow_newlines=True)
        ):
            raise _reject("toolCalls 元素字段非法。")
        normalized_calls.append(
            {
                "name": c_name,
                "status": c_status,
                "summary": c_summary,
            }
        )

    tool_calls_json = json.dumps(
        normalized_calls,
        ensure_ascii=False,
        separators=(",", ":"),
    )
    if len(thinking_text.encode("utf-8")) > MAX_THINKING_TEXT_BYTES:
        raise _reject(f"thinkingText 超过 {MAX_THINKING_TEXT_BYTES} UTF-8 字节上限。")
    if len(tool_calls_json.encode("utf-8")) > MAX_TOOL_CALLS_JSON_BYTES:
        raise _reject(f"toolCalls JSON 超过 {MAX_TOOL_CALLS_JSON_BYTES} UTF-8 字节上限。")
    if len(content_md.encode("utf-8")) > MAX_CONTENT_MD_BYTES:
        raise _reject(f"contentMd 超过 {MAX_CONTENT_MD_BYTES} UTF-8 字节上限。")

    canonical_step = {
        "kind": kind,
        "status": status,
        "createdAtSource": created_at_source,
        "modelName": model_name,
        "thinkingText": thinking_text,
        "toolCalls": normalized_calls,
        "contentMd": content_md,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cacheReadTokens": cache_read_tokens,
    }
    payload_hash = compute_step_payload_hash(canonical_step)
    return {
        "step_index": step_index,
        "source_updated_ns": source_updated_ns,
        "payload_hash": payload_hash,
        "kind": kind,
        "status": status,
        "created_at_source": created_at_source,
        "model_name": model_name,
        "thinking_text": thinking_text,
        "tool_calls_json": tool_calls_json,
        "content_md": content_md,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cache_read_tokens": cache_read_tokens,
    }


def ingest_sync_batch(
    *,
    token_hash: str,
    envelope: dict[str, Any],
) -> dict[str, Any]:
    """Execute exception-driven atomic sync ingestion with contiguous cursor verification."""
    raw_session_meta = envelope.get("session")
    if not isinstance(raw_session_meta, dict):
        raise SyncRejectError(400, "invalid_session_meta", "缺少合法的 session 元数据对象。")

    raw_slug = raw_session_meta.get("slug")
    if not isinstance(raw_slug, str):
        raise SyncRejectError(400, "invalid_slug", "缺少合法的会话 slug。")
    try:
        slug = validate_session_slug(raw_slug)
    except ValidationError as exc:
        raise SyncRejectError(400, "invalid_slug", exc.messages[0]) from exc

    try:
        source_tool, source_session_id = validate_source_identity(
            raw_session_meta.get("sourceTool"),
            raw_session_meta.get("sourceSessionId"),
        )
    except ValueError as exc:
        raise SyncRejectError(
            400,
            "invalid_session_meta",
            "session.sourceTool 或 session.sourceSessionId 缺失或格式非法。",
        ) from exc

    raw_title = raw_session_meta.get("title")
    raw_subtitle = raw_session_meta.get("subtitle")
    if raw_title is not None and (
        not isinstance(raw_title, str)
        or len(raw_title) > 160
        or has_illegal_text_control_chars(raw_title, allow_newlines=False)
    ):
        raise SyncRejectError(400, "invalid_session_meta", "session.title 格式非法。")
    if raw_subtitle is not None and (
        not isinstance(raw_subtitle, str)
        or len(raw_subtitle) > 240
        or has_illegal_text_control_chars(raw_subtitle, allow_newlines=False)
    ):
        raise SyncRejectError(400, "invalid_session_meta", "session.subtitle 格式非法。")

    raw_steps = envelope.get("steps")
    if not isinstance(raw_steps, list) or len(raw_steps) > MAX_SYNC_STEPS_PER_BATCH:
        raise SyncRejectError(
            400,
            "invalid_payload",
            f"steps 必须为不超过 {MAX_SYNC_STEPS_PER_BATCH} 条的数组。",
        )

    has_skipped_key = "skippedStepIndices" in envelope and envelope["skippedStepIndices"] is not None
    raw_skipped = envelope.get("skippedStepIndices") if has_skipped_key else []
    if not isinstance(raw_skipped, list) or len(raw_skipped) > MAX_SKIPPED_INDICES_PER_BATCH:
        raise SyncRejectError(
            400,
            "invalid_payload",
            f"skippedStepIndices 必须为不超过 {MAX_SKIPPED_INDICES_PER_BATCH} 项的数组。",
        )

    has_prev_ack = "prevAckStepIndex" in envelope and envelope["prevAckStepIndex"] is not None
    has_batch_end = "batchEndStepIndex" in envelope and envelope["batchEndStepIndex"] is not None
    if has_prev_ack != has_batch_end:
        raise SyncRejectError(
            400,
            "invalid_payload",
            "prevAckStepIndex 与 batchEndStepIndex 必须成对提供或同时省略。",
        )

    prev_ack: int | None = None
    batch_end: int | None = None
    if has_prev_ack:
        raw_prev = envelope["prevAckStepIndex"]
        raw_end = envelope["batchEndStepIndex"]
        if (
            not is_strict_int(raw_prev)
            or not is_strict_int(raw_end)
            or not (-1 <= raw_prev <= raw_end <= MAX_STEP_INDEX)
        ):
            raise SyncRejectError(
                400,
                "invalid_payload",
                "游标区间必须满足 -1 <= prevAckStepIndex <= batchEndStepIndex <= 10000000。",
            )
        prev_ack = raw_prev
        batch_end = raw_end

    has_runtime = "runtime" in envelope and envelope["runtime"] is not None
    raw_runtime = envelope.get("runtime") if has_runtime else None

    with transaction.atomic():
        # 1. Re-verify active sync token inside write lock
        now = timezone.now()
        token_row = (
            CreationSyncToken.objects.select_for_update()
            .filter(token_hash=token_hash, is_active=True)
            .first()
        )
        if token_row is None:
            raise SyncRejectError(401, "unauthorized", "同步令牌无效或已停用。")

        # 2. Validate slug & fetch existing session or check tombstone (do NOT create yet)
        try:
            validate_session_slug(slug)
        except ValidationError as exc:
            raise SyncRejectError(400, "invalid_slug", exc.messages[0]) from exc

        session = SyncedSession.objects.select_for_update().filter(slug=slug).first()
        if session is not None:
            if (session.source_tool, session.source_session_id) != (
                source_tool,
                source_session_id,
            ):
                raise SyncRejectError(
                    409,
                    "source_mismatch",
                    "该 slug 已绑定其他来源会话，拒绝覆盖。",
                )
            effective_ack = session.ack_step_index
        else:
            if SyncedSessionTombstone.objects.filter(slug=slug).exists():
                raise SyncRejectError(
                    410,
                    "session_deleted",
                    "该会话已被站主删除，请停止同步。",
                )
            effective_ack = -1

        # 3. Validate runtime snapshot if present
        normalized_runtime: dict[str, Any] | None = None
        runtime_tasks_json = "[]"
        if has_runtime:
            normalized_runtime, runtime_tasks_json = _normalize_and_validate_runtime(
                raw_runtime
            )

        # 4. Pre-validate non-negative integer step indices & contiguous interval coverage
        step_indices = [_extract_raw_step_index(item) for item in raw_steps]
        skip_indices: list[int] = []
        for skip_val in raw_skipped:
            if not is_strict_int(skip_val) or not (0 <= skip_val <= MAX_STEP_INDEX):
                raise SyncRejectError(
                    400,
                    "invalid_step_index",
                    "skippedStepIndices 元素必须为 0..10000000 之间的整数。",
                )
            skip_indices.append(skip_val)

        if len(set(step_indices)) != len(step_indices):
            raise SyncRejectError(
                400,
                "duplicate_step_index",
                "同一批次 steps 不得包含重复的 stepIndex。",
            )

        if prev_ack is not None and batch_end is not None:
            if prev_ack != effective_ack:
                raise SyncRejectError(
                    409,
                    "cursor_mismatch",
                    "确认游标与服务端当前水位不一致，请重新拉取 cursor 对齐。",
                    extra={"ackStepIndex": effective_ack},
                )
            new_indices = [idx for idx in step_indices if idx > effective_ack]
            if any(not (effective_ack < idx <= batch_end) for idx in new_indices):
                raise SyncRejectError(
                    400,
                    "non_contiguous_batch",
                    "新增步骤下标越出了 batchEndStepIndex。",
                )
            if len(set(skip_indices)) != len(skip_indices) or any(
                not (effective_ack < idx <= batch_end) for idx in skip_indices
            ):
                raise SyncRejectError(
                    400,
                    "non_contiguous_batch",
                    "skippedStepIndices 存在重复或越出了 (prevAckStepIndex, batchEndStepIndex] 区间。",
                )
            s_new = set(new_indices)
            s_skip = set(skip_indices)
            if not s_new.isdisjoint(s_skip):
                raise SyncRejectError(
                    400,
                    "non_contiguous_batch",
                    "steps 与 skippedStepIndices 下标集合不得重叠。",
                )
            if session is not None and s_skip:
                if SyncedSessionStep.objects.filter(
                    session_id=session.pk,
                    step_index__in=s_skip,
                ).exists():
                    raise SyncRejectError(
                        400,
                        "non_contiguous_batch",
                        "skippedStepIndices 与库内已存在步骤冲突。",
                    )
            if len(s_new) + len(s_skip) != batch_end - effective_ack:
                raise SyncRejectError(
                    400,
                    "non_contiguous_batch",
                    "批次未完整覆盖 (prevAckStepIndex, batchEndStepIndex] 连续区间。",
                )
        else:
            if skip_indices:
                raise SyncRejectError(
                    400,
                    "invalid_patch_step",
                    "无游标修补包不得携带非空 skippedStepIndices。",
                )
            if session is None or any(not (0 <= idx <= effective_ack) for idx in step_indices):
                raise SyncRejectError(
                    400,
                    "invalid_patch_step",
                    "无游标修补包仅允许修补或补插已确认游标范围内的步骤。",
                )

        normalized_steps = [
            _normalize_and_validate_step(raw_step, idx)
            for raw_step, idx in zip(raw_steps, step_indices, strict=True)
        ]

        # 5. All validations passed -> persist session, runtime, and monotonic step upserts
        token_row.last_used_at = now
        token_row.save(update_fields=["last_used_at"])

        if session is None:
            initial_title = (raw_title or "").strip() or slug
            initial_subtitle = (raw_subtitle or "").strip()
            session = SyncedSession.objects.create(
                slug=slug,
                title=initial_title,
                subtitle=initial_subtitle,
                source_tool=source_tool,
                source_session_id=source_session_id,
                is_published=False,
                is_listed=False,
                requires_passcode=True,
                passcode_hash="",
                passcode_version=1,
            )

        if (
            normalized_runtime is not None
            and normalized_runtime["runtimeUpdatedNs"] > session.runtime_updated_ns
        ):
            session.workspace_label = normalized_runtime["workspaceLabel"]
            session.git_branch = normalized_runtime["gitBranch"]
            session.active_model = normalized_runtime["activeModel"]
            session.reported_state = normalized_runtime["reportedState"]
            session.agent_count = normalized_runtime["agentCount"]
            session.running_tasks_json = runtime_tasks_json
            session.omitted_task_count = normalized_runtime["omittedTaskCount"]
            session.runtime_updated_ns = normalized_runtime["runtimeUpdatedNs"]

        existing_by_index: dict[int, SyncedSessionStep] = {}
        if normalized_steps:
            existing_by_index = {
                row.step_index: row
                for row in SyncedSessionStep.objects.select_for_update().filter(
                    session_id=session.pk,
                    step_index__in=step_indices,
                )
            }

        inserted_count = 0
        updated_count = 0
        for incoming in normalized_steps:
            idx = incoming["step_index"]
            existing = existing_by_index.get(idx)
            if existing is None:
                session.current_revision += 1
                step_row = SyncedSessionStep.objects.create(
                    session=session,
                    revision=session.current_revision,
                    **incoming,
                )
                inserted_count += 1
                session.step_count += 1
                session.max_step_index = max(session.max_step_index, step_row.step_index)
                session.max_source_updated_ns = max(
                    session.max_source_updated_ns, step_row.source_updated_ns
                )
                session.last_activity_at = now
                continue

            in_rank = STEP_STATUS_RANK[incoming["status"]]
            ex_rank = STEP_STATUS_RANK[existing.status]

            if in_rank < ex_rank:
                # Never regress a terminal done/error step back to running
                continue

            if in_rank == ex_rank:
                if incoming["payload_hash"] == existing.payload_hash:
                    if incoming["source_updated_ns"] > existing.source_updated_ns:
                        existing.source_updated_ns = incoming["source_updated_ns"]
                        existing.save(update_fields=["source_updated_ns", "updated_at"])
                        session.max_source_updated_ns = max(
                            session.max_source_updated_ns, existing.source_updated_ns
                        )
                    continue

                if incoming["source_updated_ns"] <= existing.source_updated_ns:
                    continue

                session.current_revision += 1
                next_source_ns = incoming["source_updated_ns"]
            else:
                # Rank promotion: running -> done / error
                session.current_revision += 1
                next_source_ns = max(
                    incoming["source_updated_ns"],
                    existing.source_updated_ns + 1,
                )

            existing.revision = session.current_revision
            existing.source_updated_ns = next_source_ns
            existing.payload_hash = incoming["payload_hash"]
            existing.kind = incoming["kind"]
            existing.status = incoming["status"]
            existing.created_at_source = incoming["created_at_source"]
            existing.model_name = incoming["model_name"]
            existing.thinking_text = incoming["thinking_text"]
            existing.tool_calls_json = incoming["tool_calls_json"]
            existing.content_md = incoming["content_md"]
            existing.input_tokens = incoming["input_tokens"]
            existing.output_tokens = incoming["output_tokens"]
            existing.cache_read_tokens = incoming["cache_read_tokens"]
            existing.save()
            updated_count += 1
            session.max_source_updated_ns = max(
                session.max_source_updated_ns, existing.source_updated_ns
            )
            session.last_activity_at = now

        if batch_end is not None:
            session.ack_step_index = batch_end
        session.last_heartbeat_at = now
        session.save()

        return {
            "ok": True,
            "slug": session.slug,
            "generation": session.generation,
            "ackStepIndex": session.ack_step_index,
            "currentRevision": session.current_revision,
            "maxSourceUpdatedNs": session.max_source_updated_ns,
            "runtimeUpdatedNs": session.runtime_updated_ns,
            "insertedCount": inserted_count,
            "updatedCount": updated_count,
        }
