"""Core domain logic for tokenSig: validation, aggregation, formatting, and Feishu previews."""

from __future__ import annotations

import hashlib
import html
import json
import logging
import os
import re
import secrets
import time
import unicodedata
from collections.abc import Iterable
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db.models import Exists, OuterRef
from django.http import HttpRequest
from django.utils import timezone

from accounts.context_processors import (
    DEFAULT_SITE_THEME,
    PUBLISHED_SITE_THEMES,
)
from tokensig.models import (
    DEFAULT_REDIRECT_URL,
    DEFAULT_TEMPLATE,
    UNIT_EN,
    UNIT_ZH,
    TokenSigDevice,
    TokenSigProfile,
)

logger = logging.getLogger(__name__)

MAX_DEVICES_PER_PROFILE = 20
MAX_TEMPLATE_LENGTH = 200
MAX_DEVICE_NAME_LENGTH = 80
MAX_REDIRECT_URL_LENGTH = 512
MAX_RECENT_DAYS_ENTRIES = 7
# Stored per-device retention bounds exceed single-report inbound limits (7 days / 20 tools)
# so multi-report unions keep full rolling 7-day windows and tool history without unbounded growth.
MAX_RETAINED_RECENT_DAYS = 14
MAX_RECENT_DAYS_JSON_BYTES = 512
MAX_BY_TOOL_ENTRIES = 20
MAX_MERGED_BY_TOOL_ENTRIES = 50
MAX_ARCHIVED_DEVICES = 200
MAX_REPORT_PAST_DAYS = 14
MAX_REPORT_FUTURE_DAYS = 1
MAX_BY_TOOL_KEY_LENGTH = 40
MAX_BY_TOOL_JSON_BYTES = 2048
MAX_SQLITE_INT64 = (1 << 63) - 1
CLOCK_SKEW_TOLERANCE_MS = 300_000
EXPECTED_DAY_TZ = "Asia/Shanghai"
SHANGHAI_TZ = ZoneInfo(EXPECTED_DAY_TZ)
MIN_PLACEHOLDER_YEAR = 1900
MAX_PLACEHOLDER_YEAR = 2100
FALLBACK_PREVIEW_TITLE = "tokenSig · 飞书 AI Token 实时签名"
FALLBACK_CRAWLER_DESCRIPTION = "实时展示多设备 AI Coding Token 消耗统计。"
FEISHU_CHAT_HOST = "im_message"
LARK_URL_UA_MARKER = "larkurl"

DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
ICON_KEY_RE = re.compile(r"^img_[a-zA-Z0-9_-]{8,100}$")
DATE_KEY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MONTH_KEY_RE = re.compile(r"^\d{4}-(?:0[1-9]|1[0-2])$")
PUBLIC_ID_RE = re.compile(r"^u_[a-f0-9]{10}$")
PUBLIC_ID_PATH_RE = re.compile(r"^/api/tokensig/u/(u_[a-f0-9]{10})/?$")
PLACEHOLDER_RE = re.compile(
    r"\{\s*([a-z0-9_]+)(?:\s*:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}))?\s*\}",
    re.IGNORECASE,
)
SITE_SIGNATURE_HOSTS = frozenset({"wangjinghong.com", "www.wangjinghong.com"})

ALLOWED_EXACT_REDIRECT_HOSTS = frozenset(
    {
        "wangjinghong.com",
        "www.wangjinghong.com",
        "github.com",
    }
)
LOCAL_DEV_REDIRECT_HOSTS = frozenset({"localhost", "127.0.0.1"})
FEISHU_DOC_SUFFIXES = (".feishu.cn", ".larkoffice.com", ".larksuite.com")
FEISHU_BLOCKED_SUBDOMAIN_PREFIXES = ("applink.", "open.")
FEISHU_ALLOWED_DOC_PATH_PREFIXES = (
    "/wiki/",
    "/docx/",
    "/doc/",
    "/docs/",
    "/base/",
    "/sheets/",
)
FORBIDDEN_TEXT_CATEGORIES = frozenset({"Cc", "Cf", "Cs", "Zl", "Zp"})
ALLOWED_EMOJI_JOINERS = frozenset({"\u200d", "\ufe0e", "\ufe0f"})


def is_tokensig_disabled() -> bool:
    """Return True when tokenSig is disabled by env flag or kill-switch marker file."""
    if not getattr(settings, "TOKENSIG_ENABLED", True):
        return True
    disable_file = getattr(settings, "TOKENSIG_DISABLE_FILE", None)
    if disable_file:
        try:
            return Path(disable_file).is_file()
        except OSError:
            return False
    return False


def generate_public_id() -> str:
    return f"u_{secrets.token_hex(5)}"


def hash_write_token(plaintext: str) -> str:
    return hashlib.sha256(plaintext.encode("utf-8")).hexdigest()


def generate_write_token() -> tuple[str, str, str]:
    """Return `(plaintext, sha256_hex, masked_prefix)` for a fresh write token."""
    plaintext = f"ts_live_{secrets.token_urlsafe(24)}"
    return plaintext, hash_write_token(plaintext), f"{plaintext[:12]}…"


def build_signature_url(request: HttpRequest | None, public_id: str) -> str:
    path = f"/api/tokensig/u/{public_id}"
    if request is not None:
        return request.build_absolute_uri(path)
    return f"https://www.wangjinghong.com{path}"


def get_profile_with_active_user_flag(**lookup: Any) -> TokenSigProfile | None:
    """Fetch a profile annotated with `has_active_user` without inner-joining `accounts_user`."""
    user_model = get_user_model()
    return (
        TokenSigProfile.objects.annotate(
            has_active_user=Exists(
                user_model.objects.filter(pk=OuterRef("user_id"), is_active=True)
            )
        )
        .filter(**lookup)
        .first()
    )


def has_forbidden_control_chars(text: str) -> bool:
    for ch in text:
        if ch in ALLOWED_EMOJI_JOINERS:
            continue
        if unicodedata.category(ch) in FORBIDDEN_TEXT_CATEGORIES:
            return True
    return False


def validate_template(raw_value: object) -> tuple[str | None, str | None]:
    if not isinstance(raw_value, str):
        return None, "签名模板必须为字符串。"
    cleaned = raw_value.strip()
    if not cleaned:
        return None, "签名模板不能为空。"
    if len(cleaned) > MAX_TEMPLATE_LENGTH:
        return None, f"签名模板长度不能超过 {MAX_TEMPLATE_LENGTH} 个字符。"
    if has_forbidden_control_chars(cleaned):
        return None, "签名模板不能包含控制字符或换行。"
    return cleaned, None


def validate_unit(raw_value: object) -> tuple[str | None, str | None]:
    if not isinstance(raw_value, str):
        return None, "数字单位必须为 en 或 zh。"
    lowered = raw_value.strip().lower()
    if lowered not in {UNIT_EN, UNIT_ZH}:
        return None, "数字单位仅支持 en 或 zh。"
    return lowered, None


def validate_icon_key(raw_value: object) -> tuple[str | None, str | None]:
    if not isinstance(raw_value, str):
        return None, "图标 Key 必须为字符串。"
    cleaned = raw_value.strip()
    if not cleaned:
        return "", None
    if not ICON_KEY_RE.fullmatch(cleaned):
        return None, "图标 Key 格式无效（须为空或 img_ 开头的合法飞书 image_key）。"
    return cleaned, None


def validate_redirect_url(
    raw_value: object, *, allow_local_http: bool | None = None
) -> tuple[str | None, str | None]:
    """Validate click-through redirect URL against the strict domain allowlist."""
    if not isinstance(raw_value, str):
        return None, "跳转链接必须为字符串。"
    cleaned = raw_value.strip()
    if not cleaned:
        return DEFAULT_REDIRECT_URL, None
    if len(cleaned) > MAX_REDIRECT_URL_LENGTH:
        return None, f"跳转链接长度不能超过 {MAX_REDIRECT_URL_LENGTH} 个字符。"
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in cleaned) or has_forbidden_control_chars(cleaned):
        return None, "跳转链接不能包含空白、控制或非法代理字符。"

    try:
        parsed = urlsplit(cleaned)
        scheme = parsed.scheme.lower()
        username = parsed.username
        password = parsed.password
        hostname = (parsed.hostname or "").lower()
        _ = parsed.port
    except ValueError:
        return None, "跳转链接格式无效。"

    if username or password:
        return None, "跳转链接不能包含认证信息。"

    if not hostname or hostname.endswith("."):
        return None, "跳转链接缺少有效域名。"

    local_http_ok = settings.DEBUG if allow_local_http is None else allow_local_http
    if scheme == "http":
        if local_http_ok and hostname in LOCAL_DEV_REDIRECT_HOSTS:
            return cleaned, None
        return None, "跳转链接必须使用 https:// 协议。"
    if scheme != "https":
        return None, "跳转链接必须使用 https:// 协议。"

    extra_hosts = {
        h.strip().lower()
        for h in getattr(settings, "TOKENSIG_EXTRA_REDIRECT_HOSTS", ())
        if isinstance(h, str) and h.strip()
    }
    if hostname in ALLOWED_EXACT_REDIRECT_HOSTS or hostname in extra_hosts:
        return cleaned, None

    if any(hostname.endswith(suffix) for suffix in FEISHU_DOC_SUFFIXES):
        if any(
            hostname.startswith(prefix)
            for prefix in FEISHU_BLOCKED_SUBDOMAIN_PREFIXES
        ):
            return None, "不允许使用飞书通用跳转子域，请填写云文档链接。"
        path = parsed.path or ""
        if any(path.startswith(prefix) for prefix in FEISHU_ALLOWED_DOC_PATH_PREFIXES):
            return cleaned, None
        return None, "飞书域名仅允许云文档路径（/wiki/、/docx/、/doc/、/docs/、/base/、/sheets/）。"

    return (
        None,
        "跳转链接域名不在允许名单内（仅支持 wangjinghong.com、飞书云文档或 github.com）。",
    )


def _trim_trailing_zero(num_str: str) -> str:
    if "." not in num_str:
        return num_str
    return num_str.rstrip("0").rstrip(".")


def format_tokens(count: int | float, unit: str = UNIT_EN) -> str:
    """Format token counts identically to CLI `src/format.mjs`."""
    n = max(0, int(count or 0))
    if unit == UNIT_ZH:
        if n >= 100_000_000:
            decimals = 1 if n >= 10_000_000_000 else 2
            return f"{_trim_trailing_zero(f'{n / 100_000_000:.{decimals}f}')}亿"
        if n >= 10_000:
            decimals = 0 if n >= 1_000_000 else 1
            return f"{_trim_trailing_zero(f'{n / 10_000:.{decimals}f}')}万"
        return str(n)

    if n >= 1_000_000_000:
        return f"{_trim_trailing_zero(f'{n / 1_000_000_000:.2f}')}B"
    if n >= 1_000_000:
        decimals = 0 if n >= 100_000_000 else (1 if n >= 10_000_000 else 2)
        return f"{_trim_trailing_zero(f'{n / 1_000_000:.{decimals}f}')}M"
    if n >= 1_000:
        decimals = 0 if n >= 100_000 else 1
        return f"{_trim_trailing_zero(f'{n / 1_000:.{decimals}f}')}K"
    return str(n)


def _clamp_int64(value: object) -> int:
    if isinstance(value, bool):
        return 0
    try:
        n = int(value or 0)  # type: ignore[arg-type]
    except (ValueError, TypeError):
        return 0
    if n < 0:
        return 0
    if n > MAX_SQLITE_INT64:
        return MAX_SQLITE_INT64
    return n


def _is_valid_iso_date_str(value: object) -> bool:
    if not isinstance(value, str) or not DATE_KEY_RE.fullmatch(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _parse_int_map(raw_json: str) -> dict[str, int]:
    try:
        data = json.loads(raw_json or "{}")
    except (ValueError, TypeError):
        return {}
    if not isinstance(data, dict):
        return {}
    result: dict[str, int] = {}
    for k, v in data.items():
        if isinstance(k, str) and isinstance(v, int) and not isinstance(v, bool) and v >= 0:
            result[k] = _clamp_int64(v)
    return result


def _prune_recent_days(
    days_map: dict[str, int], *, today: date | None = None
) -> dict[str, int]:
    """Keep valid YYYY-MM-DD entries within `[server_today - 14d, server_today + 1d]`."""
    anchor = today or timezone.localdate()
    min_day = anchor - timedelta(days=MAX_RETAINED_RECENT_DAYS)
    max_day = anchor + timedelta(days=MAX_REPORT_FUTURE_DAYS)
    pruned: dict[str, int] = {}
    for k, v in days_map.items():
        if (
            not isinstance(k, str)
            or not DATE_KEY_RE.fullmatch(k)
            or isinstance(v, bool)
            or not isinstance(v, int)
            or v < 0
        ):
            continue
        try:
            day_obj = date.fromisoformat(k)
        except ValueError:
            continue
        if min_day <= day_obj <= max_day:
            pruned[k] = _clamp_int64(v)
    return pruned


def _normalize_by_tool(tool_map: dict[str, int]) -> dict[str, int]:
    """Keep up to `MAX_MERGED_BY_TOOL_ENTRIES` positive tools by descending high-water-mark.

    Avoids folding overflow into a synthetic bucket so re-reporting a previously trimmed tool
    cannot double-count tokens against an anonymous bucket; lifetime totals remain exact in
    `all_tokens`.
    """
    positive: dict[str, int] = {}
    for name, val in tool_map.items():
        if (
            isinstance(name, str)
            and name
            and isinstance(val, int)
            and not isinstance(val, bool)
            and val > 0
        ):
            positive[name] = _clamp_int64(val)
    if len(positive) <= MAX_MERGED_BY_TOOL_ENTRIES:
        return positive
    ordered = sorted(positive.items(), key=lambda item: (-item[1], item[0]))
    return dict(ordered[:MAX_MERGED_BY_TOOL_ENTRIES])


def device_to_snapshot(dev: TokenSigDevice) -> dict[str, Any]:
    return {
        "today_date": dev.today_date if _is_valid_iso_date_str(dev.today_date) else "",
        "recent_days": _parse_int_map(dev.recent_days_json),
        "month_key": (
            dev.month_key
            if isinstance(dev.month_key, str) and MONTH_KEY_RE.fullmatch(dev.month_key)
            else ""
        ),
        "month_tokens": _clamp_int64(dev.month_tokens),
        "all_tokens": _clamp_int64(dev.all_tokens),
        "by_tool": _parse_int_map(dev.by_tool_json),
        "collected_at_ms": _clamp_int64(dev.collected_at_ms),
    }


def cleaned_to_snapshot(cleaned: dict[str, Any]) -> dict[str, Any]:
    today_date = cleaned.get("today_date", "")
    month_key = cleaned.get("month_key", "")
    return {
        "today_date": today_date if _is_valid_iso_date_str(today_date) else "",
        "recent_days": _parse_int_map(str(cleaned.get("recent_days_json", "{}") or "{}")),
        "month_key": (
            month_key
            if isinstance(month_key, str) and MONTH_KEY_RE.fullmatch(month_key)
            else ""
        ),
        "month_tokens": _clamp_int64(cleaned.get("month_tokens", 0)),
        "all_tokens": _clamp_int64(cleaned.get("all_tokens", 0)),
        "by_tool": _parse_int_map(str(cleaned.get("by_tool_json", "{}") or "{}")),
        "collected_at_ms": _clamp_int64(cleaned.get("collected_at_ms", 0)),
    }


def archived_entry_to_snapshot(entry: dict[str, Any]) -> dict[str, Any]:
    raw_today = entry.get("todayDate", "")
    raw_month = entry.get("monthKey", "")
    raw_recent = entry.get("recentDays", {})
    raw_tools = entry.get("byTool", {})
    recent_days = (
        {
            k: _clamp_int64(v)
            for k, v in raw_recent.items()
            if _is_valid_iso_date_str(k)
            and isinstance(v, int)
            and not isinstance(v, bool)
            and v >= 0
        }
        if isinstance(raw_recent, dict)
        else {}
    )
    by_tool = (
        {
            k: _clamp_int64(v)
            for k, v in raw_tools.items()
            if isinstance(k, str)
            and k
            and isinstance(v, int)
            and not isinstance(v, bool)
            and v > 0
        }
        if isinstance(raw_tools, dict)
        else {}
    )
    return {
        "today_date": raw_today if _is_valid_iso_date_str(raw_today) else "",
        "recent_days": recent_days,
        "month_key": (
            raw_month
            if isinstance(raw_month, str) and MONTH_KEY_RE.fullmatch(raw_month)
            else ""
        ),
        "month_tokens": _clamp_int64(entry.get("monthTokens", 0)),
        "all_tokens": _clamp_int64(entry.get("allTokens", 0)),
        "by_tool": by_tool,
        "collected_at_ms": _clamp_int64(entry.get("collectedAtMs", 0)),
    }


def _merge_snapshots_monotonic(
    prev: dict[str, Any],
    incoming: dict[str, Any],
    *,
    today: date | None = None,
) -> dict[str, Any]:
    prev_today = prev.get("today_date", "")
    inc_today = incoming.get("today_date", "")
    merged_today_date = max(
        prev_today if _is_valid_iso_date_str(prev_today) else "",
        inc_today if _is_valid_iso_date_str(inc_today) else "",
    )

    prev_month = prev.get("month_key", "")
    prev_month_valid = (
        prev_month
        if isinstance(prev_month, str) and MONTH_KEY_RE.fullmatch(prev_month)
        else ""
    )
    inc_month = incoming.get("month_key", "")
    inc_month_valid = (
        inc_month
        if isinstance(inc_month, str) and MONTH_KEY_RE.fullmatch(inc_month)
        else ""
    )
    prev_month_tokens = _clamp_int64(prev.get("month_tokens", 0))
    inc_month_tokens = _clamp_int64(incoming.get("month_tokens", 0))
    server_month = (today or timezone.localdate()).strftime("%Y-%m")

    if inc_month_valid == prev_month_valid:
        merged_month_key = inc_month_valid
        merged_month_tokens = _clamp_int64(max(prev_month_tokens, inc_month_tokens))
    elif inc_month_valid > prev_month_valid and inc_month_valid <= server_month:
        merged_month_key = inc_month_valid
        merged_month_tokens = inc_month_tokens
    else:
        merged_month_key = prev_month_valid
        merged_month_tokens = prev_month_tokens

    merged_recent: dict[str, int] = {}
    for source in (prev.get("recent_days", {}), incoming.get("recent_days", {})):
        if not isinstance(source, dict):
            continue
        for k, v in source.items():
            if (
                isinstance(k, str)
                and isinstance(v, int)
                and not isinstance(v, bool)
                and v >= 0
            ):
                clamped = _clamp_int64(v)
                if clamped > merged_recent.get(k, -1):
                    merged_recent[k] = clamped
    pruned_recent = _prune_recent_days(merged_recent, today=today)

    merged_tools: dict[str, int] = {}
    for source in (prev.get("by_tool", {}), incoming.get("by_tool", {})):
        if not isinstance(source, dict):
            continue
        for k, v in source.items():
            if (
                isinstance(k, str)
                and k
                and isinstance(v, int)
                and not isinstance(v, bool)
                and v > 0
            ):
                clamped = _clamp_int64(v)
                if clamped > merged_tools.get(k, 0):
                    merged_tools[k] = clamped
    normalized_tools = _normalize_by_tool(merged_tools)

    return {
        "today_date": merged_today_date,
        "recent_days": pruned_recent,
        "month_key": merged_month_key,
        "month_tokens": merged_month_tokens,
        "all_tokens": _clamp_int64(
            max(
                _clamp_int64(prev.get("all_tokens", 0)),
                _clamp_int64(incoming.get("all_tokens", 0)),
            )
        ),
        "by_tool": normalized_tools,
        "collected_at_ms": _clamp_int64(
            max(
                _clamp_int64(prev.get("collected_at_ms", 0)),
                _clamp_int64(incoming.get("collected_at_ms", 0)),
            )
        ),
    }


def merge_device_fields_monotonic(
    prev: dict[str, Any],
    incoming_cleaned: dict[str, Any],
    *,
    today: date | None = None,
) -> dict[str, Any]:
    """Merge a previous device snapshot with incoming cleaned fields monotonically.

    Returns a 9-key dict matching `TokenSigDevice`'s writable fields exactly.
    """
    merged = _merge_snapshots_monotonic(
        prev, cleaned_to_snapshot(incoming_cleaned), today=today
    )
    return {
        "device_id": incoming_cleaned["device_id"],
        "device_name": incoming_cleaned["device_name"],
        "today_date": merged["today_date"],
        "recent_days_json": json.dumps(
            merged["recent_days"], separators=(",", ":"), sort_keys=True
        ),
        "month_key": merged["month_key"],
        "month_tokens": merged["month_tokens"],
        "all_tokens": merged["all_tokens"],
        "by_tool_json": json.dumps(
            merged["by_tool"], ensure_ascii=False, separators=(",", ":"), sort_keys=True
        ),
        "collected_at_ms": merged["collected_at_ms"],
    }


class ArchiveLimitExceededError(Exception):
    """Raised when archiving another distinct device would exceed `MAX_ARCHIVED_DEVICES`."""


def parse_archived_devices(raw_json: str) -> dict[str, dict[str, Any]]:
    try:
        data = json.loads(raw_json or "{}")
    except (ValueError, TypeError):
        return {}
    if not isinstance(data, dict):
        return {}
    parsed: dict[str, dict[str, Any]] = {}
    for dev_id, raw_entry in data.items():
        if (
            not isinstance(dev_id, str)
            or not DEVICE_ID_RE.fullmatch(dev_id)
            or not isinstance(raw_entry, dict)
        ):
            continue
        snap = archived_entry_to_snapshot(raw_entry)
        parsed[dev_id] = {
            "todayDate": snap["today_date"],
            "allTokens": snap["all_tokens"],
            "monthKey": snap["month_key"],
            "monthTokens": snap["month_tokens"],
            "recentDays": snap["recent_days"],
            "byTool": snap["by_tool"],
            "collectedAtMs": snap["collected_at_ms"],
            "archivedAtMs": _clamp_int64(raw_entry.get("archivedAtMs", 0)),
        }
    return parsed


def archive_device_into_profile(
    profile: TokenSigProfile,
    device: TokenSigDevice,
    *,
    today: date | None = None,
    now_ms: int | None = None,
) -> None:
    """Persist a deleted device's high-water-mark snapshot keyed by `device_id`.

    Raises `ArchiveLimitExceededError` instead of evicting existing entries once
    `MAX_ARCHIVED_DEVICES` distinct archived devices is reached, preserving full
    per-device identity (zero double-counting on re-sync and zero drop on totals).
    """
    if not isinstance(device.device_id, str) or not DEVICE_ID_RE.fullmatch(device.device_id):
        raise ValueError("Invalid device_id for archiving.")
    anchor = today or timezone.localdate()
    archived = parse_archived_devices(profile.archived_devices_json)
    if device.device_id not in archived and len(archived) >= MAX_ARCHIVED_DEVICES:
        raise ArchiveLimitExceededError(
            f"Archived device limit reached ({MAX_ARCHIVED_DEVICES})."
        )

    dev_snap = device_to_snapshot(device)
    if device.device_id in archived:
        merged_snap = _merge_snapshots_monotonic(
            archived_entry_to_snapshot(archived[device.device_id]),
            dev_snap,
            today=anchor,
        )
    else:
        merged_snap = _merge_snapshots_monotonic(
            {
                "today_date": "",
                "recent_days": {},
                "month_key": "",
                "month_tokens": 0,
                "all_tokens": 0,
                "by_tool": {},
                "collected_at_ms": 0,
            },
            dev_snap,
            today=anchor,
        )

    archived_at_ms = _clamp_int64(
        now_ms if now_ms is not None else int(time.time() * 1000)
    )
    archived[device.device_id] = {
        "todayDate": merged_snap["today_date"],
        "allTokens": merged_snap["all_tokens"],
        "monthKey": merged_snap["month_key"],
        "monthTokens": merged_snap["month_tokens"],
        "recentDays": merged_snap["recent_days"],
        "byTool": merged_snap["by_tool"],
        "collectedAtMs": merged_snap["collected_at_ms"],
        "archivedAtMs": archived_at_ms,
    }

    for entry in archived.values():
        entry["recentDays"] = _prune_recent_days(entry["recentDays"], today=anchor)

    profile.archived_devices_json = json.dumps(
        archived, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    )
    profile.save(update_fields=["archived_devices_json", "updated_at"])


def pop_archived_device_snapshot(
    profile: TokenSigProfile, device_id: str
) -> dict[str, Any] | None:
    """Pop an archived device snapshot by `device_id` so re-syncing avoids double counting."""
    if not isinstance(device_id, str) or not DEVICE_ID_RE.fullmatch(device_id):
        return None
    archived = parse_archived_devices(profile.archived_devices_json)
    entry = archived.pop(device_id, None)
    if entry is None:
        return None
    profile.archived_devices_json = json.dumps(
        archived, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    )
    profile.save(update_fields=["archived_devices_json", "updated_at"])
    return archived_entry_to_snapshot(entry)


def aggregate_profile_devices(
    devices: Iterable[TokenSigDevice],
    *,
    profile: TokenSigProfile | None = None,
    today: date | None = None,
) -> dict[str, Any]:
    """Aggregate active and archived device snapshots using Asia/Shanghai calendar boundaries."""
    base_today = today or timezone.localdate()
    today_iso = base_today.isoformat()
    week_keys = {(base_today - timedelta(days=offset)).isoformat() for offset in range(7)}
    month_prefix = base_today.strftime("%Y-%m")

    today_total = 0
    week_total = 0
    month_total = 0
    all_total = 0
    by_tool: dict[str, int] = {}
    device_count = 0
    active_ids: set[str] = set()

    for dev in devices:
        device_count += 1
        active_ids.add(dev.device_id)
        all_total = _clamp_int64(all_total + _clamp_int64(dev.all_tokens))
        if dev.month_key == month_prefix:
            month_total = _clamp_int64(month_total + _clamp_int64(dev.month_tokens))

        recent_days = _parse_int_map(dev.recent_days_json)
        if today_iso in recent_days:
            today_total = _clamp_int64(today_total + recent_days[today_iso])
        for day_key, day_val in recent_days.items():
            if day_key in week_keys:
                week_total = _clamp_int64(week_total + day_val)

        for tool_name, tool_val in _parse_int_map(dev.by_tool_json).items():
            by_tool[tool_name] = _clamp_int64(by_tool.get(tool_name, 0) + tool_val)

    if profile is not None:
        for dev_id, entry in parse_archived_devices(profile.archived_devices_json).items():
            if dev_id in active_ids:
                continue
            all_total = _clamp_int64(all_total + entry["allTokens"])
            if entry["monthKey"] == month_prefix:
                month_total = _clamp_int64(month_total + entry["monthTokens"])

            recent_days = entry["recentDays"]
            if today_iso in recent_days:
                today_total = _clamp_int64(today_total + recent_days[today_iso])
            for day_key, day_val in recent_days.items():
                if day_key in week_keys:
                    week_total = _clamp_int64(week_total + day_val)

            for tool_name, tool_val in entry["byTool"].items():
                by_tool[tool_name] = _clamp_int64(by_tool.get(tool_name, 0) + tool_val)

    return {
        "todayDate": today_iso,
        "today": today_total,
        "week": week_total,
        "month": month_total,
        "all": all_total,
        "byTool": by_tool,
        "deviceCount": device_count,
    }


def format_tools_summary(
    by_tool: dict[str, int] | None,
    unit: str = UNIT_EN,
    *,
    limit: int | None = None,
) -> str:
    """Format positive tool token totals sorted descending; `limit=None` keeps all positive tools."""
    effective_unit = UNIT_ZH if unit == UNIT_ZH else UNIT_EN
    items = by_tool or {}
    sorted_tools = [
        (name, val)
        for name, val in sorted(items.items(), key=lambda item: item[1], reverse=True)
        if val > 0
    ]
    if limit is not None:
        sorted_tools = sorted_tools[:limit]
    return " / ".join(
        f"{name.removesuffix(' CLI')} {format_tokens(val, effective_unit)}"
        for name, val in sorted_tools
    )


def _parse_placeholder_date(raw_date: str) -> date | None:
    try:
        parsed = date.fromisoformat(raw_date)
    except ValueError:
        return None
    if parsed.year < MIN_PLACEHOLDER_YEAR or parsed.year > MAX_PLACEHOLDER_YEAR:
        return None
    return parsed


def _resolve_date_placeholder(key: str, raw_date: str, today: date) -> str | None:
    target = _parse_placeholder_date(raw_date)
    if target is None:
        return None
    if key == "day":
        return str(max(0, (today - target).days + 1))
    if key == "days":
        return str(max(0, (today - target).days))
    if key == "until":
        return str(max(0, (target - today).days))
    return None


def render_preview_text(
    template: str,
    unit: str,
    totals: dict[str, Any],
    *,
    now: datetime | None = None,
) -> str:
    """Render signature preview text with placeholders capped at 200 characters."""
    effective_template = (template or DEFAULT_TEMPLATE).strip() or DEFAULT_TEMPLATE
    effective_unit = UNIT_ZH if unit == UNIT_ZH else UNIT_EN
    if now is None:
        local_now = timezone.now().astimezone(SHANGHAI_TZ)
    elif timezone.is_aware(now):
        local_now = now.astimezone(SHANGHAI_TZ)
    else:
        local_now = now.replace(tzinfo=SHANGHAI_TZ)
    today = local_now.date()

    tools_summary = format_tools_summary(totals.get("byTool"), effective_unit, limit=None)

    today_val = format_tokens(totals.get("today", 0), effective_unit)
    week_val = format_tokens(totals.get("week", 0), effective_unit)
    month_val = format_tokens(totals.get("month", 0), effective_unit)
    all_val = format_tokens(totals.get("all", 0), effective_unit)

    replacements = {
        "today": today_val,
        "today_tokens": today_val,
        "week": week_val,
        "week_tokens": week_val,
        "month": month_val,
        "month_tokens": month_val,
        "all": all_val,
        "all_tokens": all_val,
        "total": all_val,
        "total_tokens": all_val,
        "tools": tools_summary or "0",
        "updated": local_now.strftime("%H:%M"),
    }

    def _replace(match: re.Match[str]) -> str:
        key = match.group(1).lower()
        raw_date = match.group(2)
        if raw_date is not None:
            resolved = _resolve_date_placeholder(key, raw_date, today)
            return resolved if resolved is not None else match.group(0)
        return replacements.get(key, match.group(0))

    rendered = " ".join(PLACEHOLDER_RE.sub(_replace, effective_template).split())
    if len(rendered) <= MAX_TEMPLATE_LENGTH:
        return rendered
    return f"{rendered[: MAX_TEMPLATE_LENGTH - 1]}…"


_BUNDLED_PRESET_CACHE: tuple[str, int, int, int, int, frozenset[str]] | None = None
_ICON_MAP_CACHE: (
    tuple[str, int, int, int, int, dict[str, dict[str, str]], frozenset[str], frozenset[str]]
    | None
) = None
PRESET_LEGACY_ICON_PREFIX = "img_v3_02e1_"


def _get_preset_icon_keys_path() -> Path:
    return Path(__file__).resolve().parent / "preset_icon_keys.json"


def _load_bundled_preset_icon_keys() -> frozenset[str] | None:
    """Load bundled preset icon keys with fd-bound `(dev, ino, mtime_ns, size)` cache; return None on cold-start failure."""
    global _BUNDLED_PRESET_CACHE
    path = _get_preset_icon_keys_path()
    path_str = str(path)
    try:
        st = path.stat()
    except OSError as exc:
        logger.error("Failed to stat tokenSig preset_icon_keys.json at %s: %s", path_str, exc)
        if _BUNDLED_PRESET_CACHE is not None and _BUNDLED_PRESET_CACHE[0] == path_str:
            return _BUNDLED_PRESET_CACHE[5]
        return None

    if (
        _BUNDLED_PRESET_CACHE is not None
        and _BUNDLED_PRESET_CACHE[0] == path_str
        and _BUNDLED_PRESET_CACHE[1] == st.st_dev
        and _BUNDLED_PRESET_CACHE[2] == st.st_ino
        and _BUNDLED_PRESET_CACHE[3] == st.st_mtime_ns
        and _BUNDLED_PRESET_CACHE[4] == st.st_size
    ):
        return _BUNDLED_PRESET_CACHE[5]

    try:
        with path.open("rb") as fh:
            f_st = os.fstat(fh.fileno())
            raw = json.loads(fh.read().decode("utf-8"))
    except (OSError, ValueError, TypeError) as exc:
        logger.error("Failed to parse tokenSig preset_icon_keys.json at %s: %s", path_str, exc)
        if _BUNDLED_PRESET_CACHE is not None and _BUNDLED_PRESET_CACHE[0] == path_str:
            return _BUNDLED_PRESET_CACHE[5]
        return None

    if not isinstance(raw, list) or not raw:
        logger.error("Invalid or empty tokenSig preset_icon_keys.json at %s", path_str)
        if _BUNDLED_PRESET_CACHE is not None and _BUNDLED_PRESET_CACHE[0] == path_str:
            return _BUNDLED_PRESET_CACHE[5]
        return None

    cleaned_keys: set[str] = set()
    for item in raw:
        if not isinstance(item, str) or not ICON_KEY_RE.fullmatch(item.strip()):
            logger.error("Malformed icon key entry in tokenSig preset_icon_keys.json at %s", path_str)
            if _BUNDLED_PRESET_CACHE is not None and _BUNDLED_PRESET_CACHE[0] == path_str:
                return _BUNDLED_PRESET_CACHE[5]
            return None
        cleaned_keys.add(item.strip())

    frozen = frozenset(cleaned_keys)
    _BUNDLED_PRESET_CACHE = (
        path_str,
        f_st.st_dev,
        f_st.st_ino,
        f_st.st_mtime_ns,
        f_st.st_size,
        frozen,
    )
    return frozen


def _get_icon_map_populated_marker_path(map_path: Path) -> Path:
    marker_name = (
        ".tokensig-icon-map.populated"
        if map_path.name == "tokensig-icon-map.json"
        else f".{map_path.name}.populated"
    )
    return map_path.parent / marker_name


def _has_on_disk_populated_icon_map_history(map_path: Path) -> bool:
    marker_path = _get_icon_map_populated_marker_path(map_path)
    try:
        if marker_path.exists() or marker_path.is_symlink():
            return True
        parent = map_path.parent
        if parent.is_dir() and any(parent.glob(f"{map_path.name}.bak-*")):
            return True
    except OSError:
        return True
    return False


def _load_icon_map_state() -> tuple[
    dict[str, dict[str, str]], frozenset[str], frozenset[str], bool
]:
    """Load `(app_maps, dynamic_preset_keys, all_mapped_keys_and_values, map_state_ok)` from `TOKENSIG_ICON_MAP_FILE`.

    Uses `os.fstat(fh.fileno())` on the opened file descriptor and includes `(st_dev, st_ino, st_mtime_ns, st_size)`
    in the cache key so atomic `mv` swaps and timestamp-preserving (`cp -p`) rollbacks never retain a stale candidate.
    Refuses unexpectedly cleared `{}` files when on-disk populated history (`.populated` marker or `.bak-*`) exists,
    while allowing explicit operator reset once `.populated` and `.bak-*` are removed under the map lock.
    """
    global _ICON_MAP_CACHE
    raw_path = getattr(settings, "TOKENSIG_ICON_MAP_FILE", None)
    if not raw_path:
        return {}, frozenset(), frozenset(), True
    path = Path(raw_path)
    path_str = str(path)
    try:
        st = path.stat()
    except OSError as exc:
        logger.error("Failed to stat configured TOKENSIG_ICON_MAP_FILE at %s: %s", path_str, exc)
        if _ICON_MAP_CACHE is not None and _ICON_MAP_CACHE[0] == path_str:
            return _ICON_MAP_CACHE[5], _ICON_MAP_CACHE[6], _ICON_MAP_CACHE[7], True
        return {}, frozenset(), frozenset(), False

    if (
        _ICON_MAP_CACHE is not None
        and _ICON_MAP_CACHE[0] == path_str
        and _ICON_MAP_CACHE[1] == st.st_dev
        and _ICON_MAP_CACHE[2] == st.st_ino
        and _ICON_MAP_CACHE[3] == st.st_mtime_ns
        and _ICON_MAP_CACHE[4] == st.st_size
    ):
        return _ICON_MAP_CACHE[5], _ICON_MAP_CACHE[6], _ICON_MAP_CACHE[7], True

    try:
        with path.open("rb") as fh:
            f_st = os.fstat(fh.fileno())
            raw = json.loads(fh.read().decode("utf-8"))
    except (OSError, ValueError, TypeError) as exc:
        logger.error("Failed to parse TOKENSIG_ICON_MAP_FILE at %s: %s", path_str, exc)
        if _ICON_MAP_CACHE is not None and _ICON_MAP_CACHE[0] == path_str:
            return _ICON_MAP_CACHE[5], _ICON_MAP_CACHE[6], _ICON_MAP_CACHE[7], True
        return {}, frozenset(), frozenset(), False

    if not isinstance(raw, dict):
        logger.error("Invalid non-object TOKENSIG_ICON_MAP_FILE at %s", path_str)
        if _ICON_MAP_CACHE is not None and _ICON_MAP_CACHE[0] == path_str:
            return _ICON_MAP_CACHE[5], _ICON_MAP_CACHE[6], _ICON_MAP_CACHE[7], True
        return {}, frozenset(), frozenset(), False

    parsed: dict[str, dict[str, str]] = {}
    dynamic_presets: set[str] = set()
    all_mapped: set[str] = set()
    for raw_key, mapping in raw.items():
        if not isinstance(raw_key, str) or not raw_key.strip():
            logger.error("Skipping empty/non-string top-level key in TOKENSIG_ICON_MAP_FILE at %s", path_str)
            continue
        app_id = raw_key.strip()
        if app_id == "_preset_keys":
            if not isinstance(mapping, list):
                logger.error("Malformed non-list _preset_keys in TOKENSIG_ICON_MAP_FILE at %s", path_str)
                if _ICON_MAP_CACHE is not None and _ICON_MAP_CACHE[0] == path_str:
                    return _ICON_MAP_CACHE[5], _ICON_MAP_CACHE[6], _ICON_MAP_CACHE[7], True
                return {}, frozenset(), frozenset(), False
            for item in mapping:
                if not isinstance(item, str) or not ICON_KEY_RE.fullmatch(item.strip()):
                    logger.error("Skipping malformed entry in _preset_keys at %s", path_str)
                    continue
                dynamic_presets.add(item.strip())
            continue
        if app_id.startswith("_"):
            continue
        if not isinstance(mapping, dict):
            logger.error("Malformed non-dict app mapping for %s in %s", app_id, path_str)
            if _ICON_MAP_CACHE is not None and _ICON_MAP_CACHE[0] == path_str:
                return _ICON_MAP_CACHE[5], _ICON_MAP_CACHE[6], _ICON_MAP_CACHE[7], True
            return {}, frozenset(), frozenset(), False
        clean_map: dict[str, str] = {}
        for k, v in mapping.items():
            ck = k.strip() if isinstance(k, str) else ""
            cv = v.strip() if isinstance(v, str) else ""
            if ck and ICON_KEY_RE.fullmatch(ck):
                all_mapped.add(ck)
            if cv and ICON_KEY_RE.fullmatch(cv):
                all_mapped.add(cv)
            if not ck or not ICON_KEY_RE.fullmatch(cv):
                logger.error("Skipping malformed icon mapping entry under %s in %s", app_id, path_str)
                continue
            clean_map[ck] = cv
        if clean_map:
            parsed[app_id] = clean_map
    frozen_dynamic = frozenset(dynamic_presets)
    frozen_all_mapped = frozenset(all_mapped)
    if not parsed and not frozen_dynamic and _has_on_disk_populated_icon_map_history(path):
        logger.error(
            "Refusing unexpectedly empty TOKENSIG_ICON_MAP_FILE at %s despite on-disk populated history",
            path_str,
        )
        if _ICON_MAP_CACHE is not None and _ICON_MAP_CACHE[0] == path_str:
            return _ICON_MAP_CACHE[5], _ICON_MAP_CACHE[6], _ICON_MAP_CACHE[7], True
        return {}, frozenset(), frozenset(), False
    _ICON_MAP_CACHE = (
        path_str,
        f_st.st_dev,
        f_st.st_ino,
        f_st.st_mtime_ns,
        f_st.st_size,
        parsed,
        frozen_dynamic,
        frozen_all_mapped,
    )
    return parsed, frozen_dynamic, frozen_all_mapped, True


def _load_icon_map() -> dict[str, dict[str, str]]:
    """Load `{app_id: {icon_key: app_owned_image_key}}` from `TOKENSIG_ICON_MAP_FILE` with stat cache."""
    return _load_icon_map_state()[0]


def resolve_feishu_image_key(icon_key: str, *, app_id: str = "") -> str:
    """Resolve `icon_key` for a specific Feishu `app_id`, preventing cross-app key rejection."""
    cleaned = (icon_key or "").strip()
    if not cleaned:
        return ""
    icon_map, dynamic_presets, all_mapped_keys_and_values, map_state_ok = _load_icon_map_state()
    if not map_state_ok:
        return ""
    app_key = (app_id or "").strip()
    if app_key and app_key in icon_map:
        app_mapping = icon_map[app_key]
        if cleaned in app_mapping:
            return app_mapping[cleaned]
        if cleaned in app_mapping.values():
            return cleaned
    bundled_presets = _load_bundled_preset_icon_keys()
    if bundled_presets is None:
        return ""
    # Preset keys and other apps' mapped source/target keys belong only to their mapped app.
    if (
        cleaned.startswith(PRESET_LEGACY_ICON_PREFIX)
        or cleaned in bundled_presets
        or cleaned in dynamic_presets
        or cleaned in all_mapped_keys_and_values
    ):
        return ""
    return cleaned


def is_lark_url_crawler(user_agent: str) -> bool:
    """Return True for Feishu link-preview prefetch crawlers (`LarkUrl`), False for human browsers."""
    return isinstance(user_agent, str) and LARK_URL_UA_MARKER in user_agent.lower()


def build_feishu_chat_card(
    profile: TokenSigProfile,
    totals: dict[str, Any],
    title: str,
    *,
    image_key: str = "",
) -> dict[str, Any]:
    """Build Feishu `url.preview.get` Card JSON 2.0 raw preview card for `im_message` hosts."""
    effective_unit = UNIT_ZH if profile.unit == UNIT_ZH else UNIT_EN
    all_val = format_tokens(totals.get("all", 0), effective_unit)
    month_val = format_tokens(totals.get("month", 0), effective_unit)
    week_val = format_tokens(totals.get("week", 0), effective_unit)
    today_val = format_tokens(totals.get("today", 0), effective_unit)

    device_count = max(0, int(totals.get("deviceCount", 0) or 0))
    tools_summary = format_tools_summary(totals.get("byTool"), effective_unit, limit=3)
    note_text = f"设备数：{device_count} 台"
    if tools_summary:
        note_text = f"{note_text} · 主要工具：{tools_summary}"

    valid_url, err = validate_redirect_url(profile.redirect_url)
    button_url = valid_url if err is None and valid_url else DEFAULT_REDIRECT_URL

    def _metric_column(label: str, value: str) -> dict[str, Any]:
        return {
            "tag": "column",
            "width": "weighted",
            "weight": 1,
            "elements": [
                {
                    "tag": "markdown",
                    "content": f"**{label}**\n{value}",
                }
            ],
        }

    header: dict[str, Any] = {
        "template": "blue",
        "title": {"tag": "plain_text", "content": title},
    }
    if image_key:
        header["icon"] = {"tag": "custom_icon", "img_key": image_key}

    return {
        "type": "raw",
        "data": {
            "schema": "2.0",
            "config": {"enable_forward": True},
            "header": header,
            "body": {
                "elements": [
                    {
                        "tag": "column_set",
                        "flex_mode": "none",
                        "columns": [
                            _metric_column("累计 Tokens", all_val),
                            _metric_column("本月", month_val),
                        ],
                    },
                    {
                        "tag": "column_set",
                        "flex_mode": "none",
                        "columns": [
                            _metric_column("近 7 日", week_val),
                            _metric_column("今日", today_val),
                        ],
                    },
                    {
                        "tag": "div",
                        "text": {"tag": "plain_text", "content": note_text},
                    },
                    {
                        "tag": "button",
                        "text": {"tag": "plain_text", "content": "打开详情页"},
                        "type": "primary",
                        "behaviors": [
                            {
                                "type": "open_url",
                                "default_url": button_url,
                                "pc_url": "",
                                "ios_url": "",
                                "android_url": "",
                            }
                        ],
                    },
                ]
            },
        },
    }


def build_lark_crawler_description(totals: dict[str, Any], unit: str = UNIT_EN) -> str:
    """Build concise plain-text OG description for Feishu `LarkUrl` link crawlers."""
    effective_unit = UNIT_ZH if unit == UNIT_ZH else UNIT_EN
    all_val = format_tokens(totals.get("all", 0), effective_unit)
    month_val = format_tokens(totals.get("month", 0), effective_unit)
    week_val = format_tokens(totals.get("week", 0), effective_unit)
    today_val = format_tokens(totals.get("today", 0), effective_unit)
    desc = f"累计 {all_val} · 本月 {month_val} · 近 7 日 {week_val} · 今日 {today_val}"
    tools_summary = format_tools_summary(totals.get("byTool"), effective_unit, limit=3)
    if tools_summary:
        desc = f"{desc} · {tools_summary}"
    return desc


def render_lark_crawler_html(
    title: str, description: str, *, site_theme: str = DEFAULT_SITE_THEME
) -> str:
    """Render minimal, strictly escaped HTML5 metadata page for `LarkUrl` crawlers."""
    safe_title = html.escape(title or FALLBACK_PREVIEW_TITLE, quote=True)
    safe_desc = html.escape(description or FALLBACK_CRAWLER_DESCRIPTION, quote=True)
    resolved_theme = (
        site_theme if site_theme in PUBLISHED_SITE_THEMES else DEFAULT_SITE_THEME
    )
    return (
        "<!doctype html>\n"
        '<html lang="zh-CN">\n'
        "<head>\n"
        '<meta charset="utf-8">\n'
        '<meta name="robots" content="noindex, nofollow">\n'
        '<link rel="icon" href="/favicon.ico" sizes="32x32">\n'
        f'<link rel="icon" id="favicon" type="image/svg+xml" sizes="any" href="/favicon-{resolved_theme}.svg">\n'
        f"<title>{safe_title}</title>\n"
        '<meta property="og:type" content="website">\n'
        f'<meta property="og:title" content="{safe_title}">\n'
        f'<meta property="og:description" content="{safe_desc}">\n'
        f'<meta name="description" content="{safe_desc}">\n'
        "</head>\n"
        f"<body><p>{safe_title}</p></body>\n"
        "</html>\n"
    )


def build_feishu_inline_payload(
    profile: TokenSigProfile,
    devices: Iterable[TokenSigDevice],
    *,
    app_id: str = "",
    host: str = "",
    today: date | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Build Feishu `url.preview.get` response; attach raw `card` only for `im_message` hosts."""
    totals = aggregate_profile_devices(devices, profile=profile, today=today)
    title = render_preview_text(profile.template, profile.unit, totals, now=now)
    inline: dict[str, str] = {"title": title}
    resolved_image_key = resolve_feishu_image_key(profile.icon_key, app_id=app_id)
    if resolved_image_key:
        inline["image_key"] = resolved_image_key
    payload: dict[str, Any] = {"inline": inline}
    if host == FEISHU_CHAT_HOST:
        payload["card"] = build_feishu_chat_card(
            profile, totals, title, image_key=resolved_image_key
        )
    return payload


def extract_public_id_from_url(
    raw_url: str, *, request: HttpRequest | None = None
) -> str | None:
    """Strictly parse `context.url` and match only our own `/api/tokensig/u/<id>` (or `/u/<id>/`) path."""
    if not isinstance(raw_url, str) or not raw_url.strip():
        return None
    try:
        parsed = urlsplit(raw_url.strip())
        scheme = parsed.scheme.lower()
        hostname = (parsed.hostname or "").lower()
        username = parsed.username
        password = parsed.password
        _ = parsed.port
    except ValueError:
        return None

    if username or password or not hostname or hostname.endswith("."):
        return None

    allowed_hosts = set(SITE_SIGNATURE_HOSTS)
    if request is not None:
        try:
            req_host = request.get_host().split(":", 1)[0].lower()
            if req_host:
                allowed_hosts.add(req_host)
        except Exception:
            pass

    if scheme == "https":
        if hostname not in allowed_hosts:
            return None
    elif scheme == "http":
        if not (settings.DEBUG and hostname in LOCAL_DEV_REDIRECT_HOSTS):
            return None
    else:
        return None

    match = PUBLIC_ID_PATH_RE.fullmatch(parsed.path or "")
    return match.group(1) if match else None


def serialize_device(dev: TokenSigDevice, *, today: date | None = None) -> dict[str, Any]:
    base_today = today or timezone.localdate()
    today_iso = base_today.isoformat()
    month_prefix = base_today.strftime("%Y-%m")
    recent_days = _parse_int_map(dev.recent_days_json)
    return {
        "deviceId": dev.device_id,
        "deviceName": dev.device_name or dev.device_id,
        "todayTokens": recent_days.get(today_iso, 0),
        "monthTokens": dev.month_tokens if dev.month_key == month_prefix else 0,
        "allTokens": dev.all_tokens,
        "byTool": _parse_int_map(dev.by_tool_json),
        "collectedAtMs": dev.collected_at_ms,
        "updatedAt": dev.updated_at.isoformat() if dev.updated_at else "",
    }


def serialize_profile(
    profile: TokenSigProfile,
    devices: list[TokenSigDevice],
    *,
    request: HttpRequest | None = None,
    today: date | None = None,
) -> dict[str, Any]:
    totals = aggregate_profile_devices(devices, profile=profile, today=today)
    preview_text = render_preview_text(profile.template, profile.unit, totals)
    return {
        "publicId": profile.public_id,
        "signatureUrl": build_signature_url(request, profile.public_id),
        "writeTokenPrefix": profile.write_token_prefix,
        "template": profile.template,
        "unit": profile.unit,
        "iconKey": profile.icon_key,
        "redirectUrl": profile.redirect_url or DEFAULT_REDIRECT_URL,
        "isSuspended": profile.is_suspended,
        "previewText": preview_text,
        "totals": totals,
        "deviceCount": len(devices),
        "maxDevices": MAX_DEVICES_PER_PROFILE,
        "updatedAt": profile.updated_at.isoformat() if profile.updated_at else "",
    }
