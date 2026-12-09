"""Core domain logic for tokenSig: validation, aggregation, formatting, and Feishu previews."""

from __future__ import annotations

import hashlib
import html
import json
import re
import secrets
import unicodedata
from collections.abc import Iterable
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db.models import Exists, OuterRef
from django.http import HttpRequest
from django.utils import timezone

from tokensig.models import (
    DEFAULT_REDIRECT_URL,
    DEFAULT_TEMPLATE,
    UNIT_EN,
    UNIT_ZH,
    TokenSigDevice,
    TokenSigProfile,
)

MAX_DEVICES_PER_PROFILE = 20
MAX_TEMPLATE_LENGTH = 200
MAX_DEVICE_NAME_LENGTH = 80
MAX_REDIRECT_URL_LENGTH = 512
MAX_RECENT_DAYS_ENTRIES = 7
MAX_RECENT_DAYS_JSON_BYTES = 512
MAX_BY_TOOL_ENTRIES = 20
MAX_BY_TOOL_KEY_LENGTH = 40
MAX_BY_TOOL_JSON_BYTES = 2048
MAX_SQLITE_INT64 = (1 << 63) - 1
CLOCK_SKEW_TOLERANCE_MS = 300_000
EXPECTED_DAY_TZ = "Asia/Shanghai"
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
PLACEHOLDER_RE = re.compile(r"\{\s*([a-z0-9_]+)\s*\}", re.IGNORECASE)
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
            result[k] = v
    return result


def aggregate_profile_devices(
    devices: Iterable[TokenSigDevice], *, today: date | None = None
) -> dict[str, Any]:
    """Aggregate multi-device snapshots using Asia/Shanghai calendar boundaries."""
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

    for dev in devices:
        device_count += 1
        all_total += max(0, int(dev.all_tokens or 0))
        if dev.month_key == month_prefix:
            month_total += max(0, int(dev.month_tokens or 0))

        recent_days = _parse_int_map(dev.recent_days_json)
        if today_iso in recent_days:
            today_total += recent_days[today_iso]
        for day_key, day_val in recent_days.items():
            if day_key in week_keys:
                week_total += day_val

        for tool_name, tool_val in _parse_int_map(dev.by_tool_json).items():
            by_tool[tool_name] = by_tool.get(tool_name, 0) + tool_val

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
    local_now = timezone.localtime(now) if now is not None else timezone.localtime()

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
        return replacements.get(key, match.group(0))

    rendered = " ".join(PLACEHOLDER_RE.sub(_replace, effective_template).split())
    if len(rendered) <= MAX_TEMPLATE_LENGTH:
        return rendered
    return f"{rendered[: MAX_TEMPLATE_LENGTH - 1]}…"


_ICON_MAP_CACHE: tuple[str, int, int, dict[str, dict[str, str]]] | None = None
PRESET_LEGACY_ICON_PREFIX = "img_v3_02e1_"


def _load_icon_map() -> dict[str, dict[str, str]]:
    """Load `{app_id: {icon_key: app_owned_image_key}}` from `TOKENSIG_ICON_MAP_FILE` with stat cache."""
    global _ICON_MAP_CACHE
    raw_path = getattr(settings, "TOKENSIG_ICON_MAP_FILE", None)
    if not raw_path:
        return {}
    path = Path(raw_path)
    try:
        st = path.stat()
    except OSError:
        return {}
    path_str = str(path)
    if (
        _ICON_MAP_CACHE is not None
        and _ICON_MAP_CACHE[0] == path_str
        and _ICON_MAP_CACHE[1] == st.st_mtime_ns
        and _ICON_MAP_CACHE[2] == st.st_size
    ):
        return _ICON_MAP_CACHE[3]
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    parsed: dict[str, dict[str, str]] = {}
    for app_id, mapping in raw.items():
        if not isinstance(app_id, str) or not app_id.strip() or not isinstance(mapping, dict):
            continue
        clean_map: dict[str, str] = {}
        for k, v in mapping.items():
            if (
                isinstance(k, str)
                and isinstance(v, str)
                and ICON_KEY_RE.fullmatch(v.strip())
            ):
                clean_map[k.strip()] = v.strip()
        if clean_map:
            parsed[app_id.strip()] = clean_map
    _ICON_MAP_CACHE = (path_str, st.st_mtime_ns, st.st_size, parsed)
    return parsed


def resolve_feishu_image_key(icon_key: str, *, app_id: str = "") -> str:
    """Resolve `icon_key` for a specific Feishu `app_id`, preventing cross-app key rejection."""
    cleaned = (icon_key or "").strip()
    if not cleaned:
        return ""
    icon_map = _load_icon_map()
    app_key = (app_id or "").strip()
    if app_key and app_key in icon_map:
        app_mapping = icon_map[app_key]
        if cleaned in app_mapping:
            return app_mapping[cleaned]
        if cleaned in app_mapping.values():
            return cleaned
    # Preset keys belong only to apps explicitly listed in `icon_map`; never leak them to other apps.
    if cleaned.startswith(PRESET_LEGACY_ICON_PREFIX) or any(
        cleaned in mapping for mapping in icon_map.values()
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

    return {
        "type": "raw",
        "data": {
            "schema": "2.0",
            "config": {"enable_forward": True},
            "header": {
                "template": "blue",
                "title": {"tag": "plain_text", "content": title},
            },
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


def render_lark_crawler_html(title: str, description: str) -> str:
    """Render minimal, strictly escaped HTML5 metadata page for `LarkUrl` crawlers."""
    safe_title = html.escape(title or FALLBACK_PREVIEW_TITLE, quote=True)
    safe_desc = html.escape(description or FALLBACK_CRAWLER_DESCRIPTION, quote=True)
    return (
        "<!doctype html>\n"
        '<html lang="zh-CN">\n'
        "<head>\n"
        '<meta charset="utf-8">\n'
        '<meta name="robots" content="noindex, nofollow">\n'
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
    totals = aggregate_profile_devices(devices, today=today)
    title = render_preview_text(profile.template, profile.unit, totals, now=now)
    inline: dict[str, str] = {"title": title}
    resolved_image_key = resolve_feishu_image_key(profile.icon_key, app_id=app_id)
    if resolved_image_key:
        inline["image_key"] = resolved_image_key
    payload: dict[str, Any] = {"inline": inline}
    if host == FEISHU_CHAT_HOST:
        payload["card"] = build_feishu_chat_card(profile, totals, title)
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
    totals = aggregate_profile_devices(devices, today=today)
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
