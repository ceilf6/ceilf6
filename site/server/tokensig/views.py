"""HTTP views for `/api/tokensig/*` (all mutations use POST to honor CDN constraints)."""

from __future__ import annotations

import hmac
import json
import time
from datetime import date, timedelta
from typing import Any

from allauth.account.models import EmailAddress
from django.conf import settings
from django.core.exceptions import RequestDataTooBig
from django.db import IntegrityError, transaction
from django.http import (
    HttpRequest,
    HttpResponse,
    HttpResponseRedirect,
    JsonResponse,
    RawPostDataException,
)
from django.utils import timezone
from django.utils.cache import patch_vary_headers
from django.views.decorators.csrf import csrf_exempt, csrf_protect

from accounts.context_processors import resolve_site_theme
from config.http import json_no_store
from config.middleware import NO_STORE_CACHE_CONTROL
from tokensig.models import DEFAULT_REDIRECT_URL, TokenSigDevice, TokenSigProfile
from tokensig.ratelimit import (
    consume_delete_device_rate_limit,
    consume_report_rate_limit,
    consume_rotate_rate_limit,
)
from tokensig.services import (
    CLOCK_SKEW_TOLERANCE_MS,
    DATE_KEY_RE,
    DEVICE_ID_RE,
    EXPECTED_DAY_TZ,
    FALLBACK_CRAWLER_DESCRIPTION,
    FALLBACK_PREVIEW_TITLE,
    MAX_ARCHIVED_DEVICES,
    MAX_BY_TOOL_ENTRIES,
    MAX_BY_TOOL_JSON_BYTES,
    MAX_BY_TOOL_KEY_LENGTH,
    MAX_DEVICE_NAME_LENGTH,
    MAX_DEVICES_PER_PROFILE,
    MAX_RECENT_DAYS_ENTRIES,
    MAX_RECENT_DAYS_JSON_BYTES,
    MAX_REPORT_FUTURE_DAYS,
    MAX_REPORT_PAST_DAYS,
    MAX_SQLITE_INT64,
    MONTH_KEY_RE,
    PUBLIC_ID_RE,
    ArchiveLimitExceededError,
    aggregate_profile_devices,
    archive_device_into_profile,
    build_feishu_inline_payload,
    build_lark_crawler_description,
    build_signature_url,
    device_to_snapshot,
    extract_public_id_from_url,
    generate_public_id,
    generate_write_token,
    get_profile_with_active_user_flag,
    has_forbidden_control_chars,
    hash_write_token,
    is_lark_url_crawler,
    is_tokensig_disabled,
    merge_device_fields_monotonic,
    pop_archived_device_snapshot,
    render_lark_crawler_html,
    render_preview_text,
    serialize_device,
    serialize_profile,
    validate_icon_key,
    validate_redirect_url,
    validate_template,
    validate_unit,
)

MAX_ME_BODY_BYTES = 4096
MAX_REPORT_BODY_BYTES = 4096
MAX_CALLBACK_BODY_BYTES = 16384
MAX_INT64_DIGITS = 19
ALLOWED_REPORT_KEYS = frozenset(
    {
        "deviceId",
        "deviceName",
        "dayTz",
        "todayDate",
        "recentDays",
        "monthKey",
        "monthTokens",
        "allTokens",
        "byTool",
        "collectedAtMs",
    }
)
REQUIRED_REPORT_KEYS = frozenset(
    {
        "deviceId",
        "dayTz",
        "todayDate",
        "recentDays",
        "monthKey",
        "monthTokens",
        "allTokens",
        "collectedAtMs",
    }
)
ALLOWED_UPDATE_KEYS = frozenset({"template", "unit", "iconKey", "redirectUrl"})


class _OverlongJsonInt:
    __slots__ = ()


_OVERLONG_INT = _OverlongJsonInt()


def _parse_bounded_int(raw: str) -> Any:
    if len(raw.lstrip("-")) > MAX_INT64_DIGITS:
        return _OVERLONG_INT
    return int(raw)


def _reject_json_constant(constant: str) -> None:
    raise ValueError(f"Unsupported JSON constant: {constant}")


def _service_unavailable_response() -> JsonResponse:
    return json_no_store(
        {
            "error": "service_unavailable",
            "message": "tokenSig 服务维护中，请稍后再试。",
        },
        status=503,
    )


def _method_not_allowed(allowed: tuple[str, ...]) -> JsonResponse:
    resp = json_no_store(
        {"error": "method_not_allowed", "message": "Method not allowed."},
        status=405,
    )
    resp["Allow"] = ", ".join(allowed)
    return resp


def _parse_json_body(
    request: HttpRequest, *, max_bytes: int, require_json_ct: bool = True
) -> tuple[dict[str, Any] | None, JsonResponse | None]:
    raw_len = str(request.META.get("CONTENT_LENGTH", "") or "").strip()
    if raw_len:
        try:
            parsed_len = int(raw_len)
        except ValueError:
            return None, json_no_store(
                {"error": "invalid_payload", "detail": "Invalid Content-Length."},
                status=400,
            )
        if parsed_len < 0 or parsed_len > max_bytes:
            return None, json_no_store(
                {"error": "payload_too_large", "detail": "Request body too large."},
                status=413,
            )

    if require_json_ct and (request.content_type or "").lower() != "application/json":
        return None, json_no_store(
            {"error": "invalid_payload", "detail": "Content-Type must be application/json."},
            status=400,
        )

    try:
        raw_body = request.body
    except (RequestDataTooBig, RawPostDataException):
        return None, json_no_store(
            {"error": "payload_too_large", "detail": "Request body too large."},
            status=413,
        )

    if len(raw_body) > max_bytes:
        return None, json_no_store(
            {"error": "payload_too_large", "detail": "Request body too large."},
            status=413,
        )

    try:
        decoded = raw_body.decode("utf-8")
        data = json.loads(
            decoded,
            parse_int=_parse_bounded_int,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None, json_no_store(
            {"error": "invalid_payload", "detail": "Malformed JSON body."},
            status=400,
        )

    if not isinstance(data, dict):
        return None, json_no_store(
            {"error": "invalid_payload", "detail": "JSON root must be an object."},
            status=400,
        )
    return data, None


def _require_verified_member(request: HttpRequest) -> JsonResponse | None:
    user = request.user
    if not user.is_authenticated:
        return json_no_store(
            {"error": "authentication_required", "message": "请先登录账号。"},
            status=401,
        )
    if not user.is_active:
        return json_no_store(
            {"error": "account_inactive", "message": "当前账号已停用。"},
            status=403,
        )
    has_verified_email = bool(
        user.is_superuser
        or EmailAddress.objects.filter(user=user, verified=True).exists()
    )
    if not has_verified_email:
        return json_no_store(
            {"error": "email_not_verified", "message": "请先完成邮箱验证后再操作。"},
            status=403,
        )
    return None


def _is_valid_nonneg_int64(value: object) -> bool:
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and 0 <= value <= MAX_SQLITE_INT64
    )


def _is_valid_iso_date(value: object) -> bool:
    if not isinstance(value, str) or not DATE_KEY_RE.fullmatch(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _validate_report_payload(
    payload: dict[str, Any],
) -> tuple[dict[str, Any] | None, str | None]:
    """Validate `POST /api/tokensig/report/` JSON matching the CLI Asia/Shanghai contract.

    `todayDate` must fall within `[server_today - 14d, server_today + 1d]`, `monthKey` must
    equal `todayDate[:7]`, and `recentDays` keys cannot exceed `server_today + 1d`.
    """
    unknown = set(payload.keys()) - ALLOWED_REPORT_KEYS
    if unknown:
        return None, f"Unexpected keys: {', '.join(sorted(unknown))}"
    missing = REQUIRED_REPORT_KEYS - set(payload.keys())
    if missing:
        return None, f"Missing required keys: {', '.join(sorted(missing))}"

    device_id = payload["deviceId"]
    if not isinstance(device_id, str) or not DEVICE_ID_RE.fullmatch(device_id):
        return None, "Invalid deviceId (expected 1-64 chars of [A-Za-z0-9._-])."

    raw_device_name = payload.get("deviceName", "")
    if not isinstance(raw_device_name, str) or has_forbidden_control_chars(raw_device_name):
        return None, "deviceName must be a valid string without control or surrogate characters."
    device_name = " ".join(raw_device_name.split())[:MAX_DEVICE_NAME_LENGTH]

    if payload["dayTz"] != EXPECTED_DAY_TZ:
        return None, f"dayTz must be {EXPECTED_DAY_TZ}."

    server_today = timezone.localdate()
    min_report_day = server_today - timedelta(days=MAX_REPORT_PAST_DAYS)
    max_report_day = server_today + timedelta(days=MAX_REPORT_FUTURE_DAYS)

    today_date = payload["todayDate"]
    if not _is_valid_iso_date(today_date):
        return None, "todayDate must be a valid YYYY-MM-DD date."
    today_date_obj = date.fromisoformat(today_date)
    if not (min_report_day <= today_date_obj <= max_report_day):
        return None, "todayDate is out of the accepted server date range."

    month_key = payload["monthKey"]
    if not isinstance(month_key, str) or not MONTH_KEY_RE.fullmatch(month_key):
        return None, "monthKey must be a valid YYYY-MM string."
    if month_key != today_date[:7]:
        return None, "monthKey must match todayDate's YYYY-MM prefix."
    if month_key > server_today.strftime("%Y-%m"):
        return None, "monthKey cannot exceed the current server month."

    month_tokens = payload["monthTokens"]
    all_tokens = payload["allTokens"]
    if not _is_valid_nonneg_int64(month_tokens) or not _is_valid_nonneg_int64(all_tokens):
        return None, "monthTokens and allTokens must be non-negative int64 values."

    collected_at_ms = payload["collectedAtMs"]
    if not _is_valid_nonneg_int64(collected_at_ms) or collected_at_ms <= 0:
        return None, "collectedAtMs must be a positive int64 millisecond timestamp."

    raw_recent = payload["recentDays"]
    if not isinstance(raw_recent, dict) or len(raw_recent) > MAX_RECENT_DAYS_ENTRIES:
        return None, f"recentDays must be an object with at most {MAX_RECENT_DAYS_ENTRIES} entries."
    recent_days: dict[str, int] = {}
    for k, v in raw_recent.items():
        if not _is_valid_iso_date(k) or not _is_valid_nonneg_int64(v):
            return None, "recentDays entries must map YYYY-MM-DD to non-negative int64."
        if date.fromisoformat(k) > max_report_day:
            return None, "recentDays cannot contain dates beyond the accepted server date range."
        recent_days[k] = v
    recent_days_json = json.dumps(recent_days, separators=(",", ":"), sort_keys=True)
    if len(recent_days_json.encode("utf-8")) > MAX_RECENT_DAYS_JSON_BYTES:
        return None, "recentDays payload exceeds size limit."

    raw_by_tool = payload.get("byTool", {})
    if not isinstance(raw_by_tool, dict) or len(raw_by_tool) > MAX_BY_TOOL_ENTRIES:
        return None, f"byTool must be an object with at most {MAX_BY_TOOL_ENTRIES} entries."
    by_tool: dict[str, int] = {}
    for k, v in raw_by_tool.items():
        if (
            not isinstance(k, str)
            or not k.strip()
            or len(k.strip()) > MAX_BY_TOOL_KEY_LENGTH
            or has_forbidden_control_chars(k)
            or not _is_valid_nonneg_int64(v)
        ):
            return None, "byTool entries must map valid tool names to non-negative int64."
        by_tool[k.strip()] = v
    by_tool_json = json.dumps(by_tool, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    if len(by_tool_json.encode("utf-8")) > MAX_BY_TOOL_JSON_BYTES:
        return None, "byTool payload exceeds size limit."

    return {
        "device_id": device_id,
        "device_name": device_name,
        "today_date": today_date,
        "recent_days_json": recent_days_json,
        "month_key": month_key,
        "month_tokens": month_tokens,
        "all_tokens": all_tokens,
        "by_tool_json": by_tool_json,
        "collected_at_ms": collected_at_ms,
    }, None


def _get_me_view(request: HttpRequest) -> JsonResponse:
    user = request.user
    if not user.is_authenticated:
        return json_no_store(
            {"error": "authentication_required", "message": "请先登录账号。"},
            status=401,
        )
    if not user.is_active:
        return json_no_store(
            {"error": "account_inactive", "message": "当前账号已停用。"},
            status=403,
        )

    profile = TokenSigProfile.objects.filter(user_id=user.pk).first()
    if profile is None:
        return json_no_store({"profile": None, "devices": []})

    devices = list(profile.devices.all())
    return json_no_store(
        {
            "profile": serialize_profile(profile, devices, request=request),
            "devices": [serialize_device(d) for d in devices],
        }
    )


@csrf_protect
def _update_me_view(request: HttpRequest) -> JsonResponse:
    auth_err = _require_verified_member(request)
    if auth_err is not None:
        return auth_err

    payload, parse_err = _parse_json_body(request, max_bytes=MAX_ME_BODY_BYTES)
    if parse_err is not None or payload is None:
        return parse_err  # type: ignore[return-value]

    unknown = set(payload.keys()) - ALLOWED_UPDATE_KEYS
    if unknown:
        return json_no_store(
            {
                "error": "invalid_payload",
                "detail": f"Unexpected keys: {', '.join(sorted(unknown))}",
            },
            status=400,
        )

    profile = TokenSigProfile.objects.filter(user_id=request.user.pk).first()
    if profile is None:
        return json_no_store(
            {"error": "profile_not_found", "message": "请先开通 tokenSig 服务。"},
            status=404,
        )
    if profile.is_suspended:
        return json_no_store(
            {"error": "account_suspended", "message": "当前 tokenSig 服务已停用。"},
            status=403,
        )

    update_fields: list[str] = []
    if "template" in payload:
        val, err = validate_template(payload["template"])
        if err is not None or val is None:
            return json_no_store({"error": "invalid_template", "message": err}, status=400)
        profile.template = val
        update_fields.append("template")

    if "unit" in payload:
        val, err = validate_unit(payload["unit"])
        if err is not None or val is None:
            return json_no_store({"error": "invalid_unit", "message": err}, status=400)
        profile.unit = val
        update_fields.append("unit")

    if "iconKey" in payload:
        val, err = validate_icon_key(payload["iconKey"])
        if err is not None or val is None:
            return json_no_store({"error": "invalid_icon_key", "message": err}, status=400)
        profile.icon_key = val
        update_fields.append("icon_key")

    if "redirectUrl" in payload:
        val, err = validate_redirect_url(payload["redirectUrl"])
        if err is not None or val is None:
            return json_no_store({"error": "invalid_redirect_url", "message": err}, status=400)
        profile.redirect_url = val
        update_fields.append("redirect_url")

    if update_fields:
        update_fields.append("updated_at")
        profile.save(update_fields=update_fields)

    devices = list(profile.devices.all())
    return json_no_store(
        {
            "profile": serialize_profile(profile, devices, request=request),
            "devices": [serialize_device(d) for d in devices],
        }
    )


@csrf_exempt
def me_view(request: HttpRequest) -> JsonResponse:
    """GET returns profile read-only; POST updates profile configuration (CSRF-enforced)."""
    if is_tokensig_disabled():
        return _service_unavailable_response()
    if request.method in ("GET", "HEAD"):
        return _get_me_view(request)
    if request.method == "POST":
        return _update_me_view(request)
    return _method_not_allowed(("GET", "HEAD", "POST"))


@csrf_protect
def _me_init_post(request: HttpRequest) -> JsonResponse:
    auth_err = _require_verified_member(request)
    if auth_err is not None:
        return auth_err

    plaintext, token_hash, token_prefix = generate_write_token()
    try:
        with transaction.atomic():
            if TokenSigProfile.objects.filter(user_id=request.user.pk).exists():
                return json_no_store(
                    {"error": "already_initialized", "message": "你已开通 tokenSig 服务。"},
                    status=409,
                )
            public_id = generate_public_id()
            while TokenSigProfile.objects.filter(public_id=public_id).exists():
                public_id = generate_public_id()
            profile = TokenSigProfile.objects.create(
                user=request.user,
                public_id=public_id,
                write_token_hash=token_hash,
                write_token_prefix=token_prefix,
                redirect_url=DEFAULT_REDIRECT_URL,
            )
    except IntegrityError:
        return json_no_store(
            {"error": "already_initialized", "message": "你已开通 tokenSig 服务。"},
            status=409,
        )

    return json_no_store(
        {
            "profile": serialize_profile(profile, [], request=request),
            "devices": [],
            "writeToken": plaintext,
        },
        status=201,
    )


@csrf_exempt
def me_init_view(request: HttpRequest) -> JsonResponse:
    """Explicitly initialize the current user's profile and return plaintext writeToken once."""
    if is_tokensig_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed(("POST",))
    return _me_init_post(request)


@csrf_protect
def _me_rotate_token_post(request: HttpRequest) -> JsonResponse:
    auth_err = _require_verified_member(request)
    if auth_err is not None:
        return auth_err

    profile = TokenSigProfile.objects.filter(user_id=request.user.pk).first()
    if profile is None:
        return json_no_store(
            {"error": "profile_not_found", "message": "请先开通 tokenSig 服务。"},
            status=404,
        )
    if profile.is_suspended:
        return json_no_store(
            {"error": "account_suspended", "message": "当前 tokenSig 服务已停用。"},
            status=403,
        )

    allowed, retry_after = consume_rotate_rate_limit(request.user.pk)
    if not allowed:
        resp = json_no_store(
            {
                "error": "rate_limited",
                "retryAfter": retry_after,
                "message": "轮换密钥过于频繁，请稍后再试。",
            },
            status=429,
        )
        resp["Retry-After"] = str(retry_after)
        return resp

    plaintext, token_hash, token_prefix = generate_write_token()
    with transaction.atomic():
        profile.write_token_hash = token_hash
        profile.write_token_prefix = token_prefix
        profile.save(update_fields=["write_token_hash", "write_token_prefix", "updated_at"])

    devices = list(profile.devices.all())
    return json_no_store(
        {
            "profile": serialize_profile(profile, devices, request=request),
            "writeToken": plaintext,
        }
    )


@csrf_exempt
def me_rotate_token_view(request: HttpRequest) -> JsonResponse:
    """Rotate write token (rate limited); immediately invalidates previous token."""
    if is_tokensig_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed(("POST",))
    return _me_rotate_token_post(request)


@csrf_protect
def _me_delete_device_post(request: HttpRequest, device_id: str) -> JsonResponse:
    auth_err = _require_verified_member(request)
    if auth_err is not None:
        return auth_err

    if not DEVICE_ID_RE.fullmatch(device_id):
        return json_no_store(
            {"error": "invalid_device_id", "message": "设备标识格式无效。"},
            status=400,
        )

    allowed, retry_after = consume_delete_device_rate_limit(request.user.pk)
    if not allowed:
        resp = json_no_store(
            {
                "error": "rate_limited",
                "retryAfter": retry_after,
                "message": "删除设备过于频繁，请稍后再试。",
            },
            status=429,
        )
        resp["Retry-After"] = str(retry_after)
        return resp

    # `settings.DATABASES["default"]["OPTIONS"]["transaction_mode"] == "IMMEDIATE"` acquires
    # the SQLite write lock upon entering `transaction.atomic()`, serializing read-modify-write
    # updates to `profile.archived_devices_json` against concurrent deletes and reports.
    with transaction.atomic():
        profile = TokenSigProfile.objects.filter(user_id=request.user.pk).first()
        if profile is None:
            return json_no_store(
                {"error": "profile_not_found", "message": "请先开通 tokenSig 服务。"},
                status=404,
            )
        if profile.is_suspended:
            return json_no_store(
                {"error": "account_suspended", "message": "当前 tokenSig 服务已停用。"},
                status=403,
            )

        device = TokenSigDevice.objects.filter(
            profile=profile, device_id=device_id
        ).first()
        if device is None:
            return json_no_store(
                {"error": "device_not_found", "message": "未找到该设备记录。"},
                status=404,
            )

        try:
            archive_device_into_profile(profile, device)
        except ArchiveLimitExceededError:
            return json_no_store(
                {
                    "error": "archive_limit_reached",
                    "message": f"已归档历史设备数量已达上限（{MAX_ARCHIVED_DEVICES} 台），无法继续解绑新设备。",
                },
                status=409,
            )
        device.delete()
        devices = list(profile.devices.all())

    return json_no_store(
        {
            "ok": True,
            "deletedDeviceId": device_id,
            "profile": serialize_profile(profile, devices, request=request),
            "devices": [serialize_device(d) for d in devices],
        }
    )


@csrf_exempt
def me_delete_device_view(request: HttpRequest, device_id: str) -> JsonResponse:
    """Delete one stored device record (POST for CDN compatibility)."""
    if is_tokensig_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed(("POST",))
    return _me_delete_device_post(request, device_id)


def _extract_bearer_token(request: HttpRequest) -> str | None:
    raw = str(request.META.get("HTTP_AUTHORIZATION", "") or "").strip()
    if not raw.lower().startswith("bearer "):
        return None
    token = raw[7:].strip()
    return token or None


@csrf_exempt
def report_view(request: HttpRequest) -> JsonResponse:
    """Ingest one device usage snapshot authenticated by `Authorization: Bearer <writeToken>`."""
    if is_tokensig_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed(("POST",))

    token = _extract_bearer_token(request)
    if not token:
        return json_no_store(
            {"error": "invalid_token", "message": "Missing Bearer token."},
            status=401,
        )

    token_hash = hash_write_token(token)
    profile = get_profile_with_active_user_flag(write_token_hash=token_hash)
    if profile is None:
        return json_no_store(
            {"error": "invalid_token", "message": "Invalid write token."},
            status=401,
        )
    if profile.is_suspended or not getattr(profile, "has_active_user", False):
        return json_no_store(
            {"error": "account_suspended", "message": "Account is suspended or inactive."},
            status=403,
        )

    payload, parse_err = _parse_json_body(request, max_bytes=MAX_REPORT_BODY_BYTES)
    if parse_err is not None or payload is None:
        return parse_err  # type: ignore[return-value]

    cleaned, validation_err = _validate_report_payload(payload)
    if validation_err is not None or cleaned is None:
        return json_no_store(
            {"error": "invalid_payload", "detail": validation_err},
            status=400,
        )

    server_now_ms = int(time.time() * 1000)
    if cleaned["collected_at_ms"] > server_now_ms + CLOCK_SKEW_TOLERANCE_MS:
        return json_no_store(
            {
                "error": "clock_skew",
                "detail": "collectedAtMs is too far ahead of server time.",
            },
            status=400,
        )

    allowed, retry_after = consume_report_rate_limit(
        request, profile_id=profile.pk, device_id=cleaned["device_id"]
    )
    if not allowed:
        resp = json_no_store(
            {
                "error": "rate_limited",
                "retryAfter": retry_after,
                "message": "上报过于频繁，请稍后重试。",
            },
            status=429,
        )
        resp["Retry-After"] = str(retry_after)
        return resp

    with transaction.atomic():
        # Re-verify token hash and active/suspended state inside the IMMEDIATE write lock
        # so mid-flight token rotation or suspension cannot be bypassed.
        locked_profile = get_profile_with_active_user_flag(write_token_hash=token_hash)
        if locked_profile is None:
            return json_no_store(
                {"error": "invalid_token", "message": "Invalid write token."},
                status=401,
            )
        if locked_profile.is_suspended or not getattr(
            locked_profile, "has_active_user", False
        ):
            return json_no_store(
                {
                    "error": "account_suspended",
                    "message": "Account is suspended or inactive.",
                },
                status=403,
            )

        existing = TokenSigDevice.objects.filter(
            profile=locked_profile, device_id=cleaned["device_id"]
        ).first()
        ignored = False

        if existing is None:
            current_count = TokenSigDevice.objects.filter(
                profile=locked_profile
            ).count()
            if current_count >= MAX_DEVICES_PER_PROFILE:
                return json_no_store(
                    {
                        "error": "device_limit_reached",
                        "message": f"最多可绑定 {MAX_DEVICES_PER_PROFILE} 台设备，请先在网页删除旧设备。",
                    },
                    status=409,
                )
            archived_prev = pop_archived_device_snapshot(
                locked_profile, cleaned["device_id"]
            )
            if archived_prev is not None:
                merged = merge_device_fields_monotonic(archived_prev, cleaned)
                TokenSigDevice.objects.create(profile=locked_profile, **merged)
            else:
                TokenSigDevice.objects.create(profile=locked_profile, **cleaned)
        elif cleaned["collected_at_ms"] <= existing.collected_at_ms:
            ignored = True
        else:
            merged = merge_device_fields_monotonic(device_to_snapshot(existing), cleaned)
            existing.device_name = merged["device_name"]
            existing.today_date = merged["today_date"]
            existing.recent_days_json = merged["recent_days_json"]
            existing.month_key = merged["month_key"]
            existing.month_tokens = merged["month_tokens"]
            existing.all_tokens = merged["all_tokens"]
            existing.by_tool_json = merged["by_tool_json"]
            existing.collected_at_ms = merged["collected_at_ms"]
            existing.save()

        devices = list(locked_profile.devices.all())
        totals = aggregate_profile_devices(devices, profile=locked_profile)
        preview_text = render_preview_text(
            locked_profile.template, locked_profile.unit, totals
        )

    return json_no_store(
        {
            "ok": True,
            "ignored": ignored,
            "publicId": locked_profile.public_id,
            "signatureUrl": build_signature_url(request, locked_profile.public_id),
            "previewText": preview_text,
            "deviceCount": len(devices),
        }
    )


def _verify_feishu_token_if_configured(payload: dict[str, Any]) -> bool:
    """Validate Feishu Verification Token when `TOKENSIG_FEISHU_VERIFICATION_TOKENS` is set.

    When unset (default), the callback operates in open multi-tenant passive-preview mode so
    arbitrary external Feishu tenants can register their own link-preview apps without owner setup.
    """
    configured = tuple(
        t for t in getattr(settings, "TOKENSIG_FEISHU_VERIFICATION_TOKENS", ()) if t
    )
    if not configured:
        return True
    header = payload.get("header")
    incoming = payload.get("token")
    if not isinstance(incoming, str) and isinstance(header, dict):
        incoming = header.get("token")
    if not isinstance(incoming, str) or not incoming:
        return False
    try:
        incoming_bytes = incoming.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return any(
        hmac.compare_digest(incoming_bytes, expected.encode("utf-8"))
        for expected in configured
    )


@csrf_exempt
def feishu_callback_view(request: HttpRequest) -> JsonResponse:
    """Pure read-only Feishu link preview callback (`url_verification` & `url.preview.get`)."""
    if is_tokensig_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed(("POST",))

    payload, parse_err = _parse_json_body(
        request, max_bytes=MAX_CALLBACK_BODY_BYTES, require_json_ct=False
    )
    if parse_err is not None or payload is None:
        return parse_err  # type: ignore[return-value]

    if not _verify_feishu_token_if_configured(payload):
        return json_no_store(
            {"error": "invalid_verification_token", "message": "Invalid Feishu verification token."},
            status=403,
        )

    if payload.get("type") == "url_verification" and isinstance(
        payload.get("challenge"), str
    ):
        return json_no_store({"challenge": payload["challenge"]})

    header = payload.get("header")
    event = payload.get("event")
    if (
        isinstance(header, dict)
        and header.get("event_type") == "url.preview.get"
        and isinstance(event, dict)
    ):
        context = event.get("context")
        raw_url = context.get("url", "") if isinstance(context, dict) else ""
        public_id = extract_public_id_from_url(raw_url, request=request)
        if public_id:
            profile = get_profile_with_active_user_flag(public_id=public_id)
            if (
                profile is not None
                and not profile.is_suspended
                and getattr(profile, "has_active_user", False)
            ):
                devices = list(profile.devices.all())
                raw_app_id = header.get("app_id", "")
                callback_app_id = raw_app_id if isinstance(raw_app_id, str) else ""
                raw_host = event.get("host", "")
                callback_host = raw_host.strip() if isinstance(raw_host, str) else ""
                return json_no_store(
                    build_feishu_inline_payload(
                        profile,
                        devices,
                        app_id=callback_app_id,
                        host=callback_host,
                    )
                )

    return json_no_store({"inline": {"title": FALLBACK_PREVIEW_TITLE}})


@csrf_exempt
def redirect_view(request: HttpRequest, public_id: str) -> HttpResponse:
    """Serve escaped OG metadata to Feishu `LarkUrl` crawlers; redirect normal clients to `redirect_url`."""
    if request.method not in ("GET", "HEAD"):
        return _method_not_allowed(("GET", "HEAD"))

    active_profile: TokenSigProfile | None = None
    if not is_tokensig_disabled() and PUBLIC_ID_RE.fullmatch(public_id):
        candidate = get_profile_with_active_user_flag(public_id=public_id)
        if (
            candidate is not None
            and not candidate.is_suspended
            and getattr(candidate, "has_active_user", False)
        ):
            active_profile = candidate

    user_agent = str(request.META.get("HTTP_USER_AGENT", "") or "")
    if is_lark_url_crawler(user_agent):
        active_theme = resolve_site_theme(request)
        if active_profile is not None:
            devices = list(active_profile.devices.all()[:MAX_DEVICES_PER_PROFILE])
            totals = aggregate_profile_devices(devices, profile=active_profile)
            title = render_preview_text(
                active_profile.template, active_profile.unit, totals
            )
            description = build_lark_crawler_description(totals, active_profile.unit)
            html_body = render_lark_crawler_html(
                title, description, site_theme=active_theme
            )
        else:
            html_body = render_lark_crawler_html(
                FALLBACK_PREVIEW_TITLE,
                FALLBACK_CRAWLER_DESCRIPTION,
                site_theme=active_theme,
            )
        response: HttpResponse = HttpResponse(
            html_body, content_type="text/html; charset=utf-8", status=200
        )
    else:
        target = "/workshop/tokensig"
        if active_profile is not None:
            valid_url, err = validate_redirect_url(active_profile.redirect_url)
            if err is None and valid_url:
                target = valid_url
        response = HttpResponseRedirect(target)

    response["Cache-Control"] = NO_STORE_CACHE_CONTROL
    patch_vary_headers(response, ("User-Agent", "Cookie"))
    return response
