"""Trusted proxy client IP extraction and atomic comment rate limiting."""

from __future__ import annotations

from collections.abc import Iterable
import ipaddress
import time

from django.conf import settings
from django.http import HttpRequest
from django.http.request import split_domain_port

from config.ratelimit import (
    consume_rate_limit_buckets,
    get_process_lock_for_cache,
    sorted_rate_limit_rules,
)

_PROCESS_LOCK = get_process_lock_for_cache("default")


def _normalize_ip(raw_ip: str) -> str | None:
    """Validate and canonicalize IPv4/IPv6 (with optional `:port` or `[v6]:port`)."""
    candidate = raw_ip.strip()
    if not candidate:
        return None

    domain, port = split_domain_port(candidate)
    if domain and port:
        try:
            port_num = int(port)
        except ValueError:
            return None
        if not (1 <= port_num <= 65535):
            return None
        if domain.startswith("[") and domain.endswith("]"):
            candidate = domain[1:-1]
        else:
            candidate = domain
    elif candidate.startswith("[") and candidate.endswith("]"):
        candidate = candidate[1:-1]

    try:
        parsed = ipaddress.ip_address(candidate)
    except ValueError:
        return None

    if isinstance(parsed, ipaddress.IPv6Address) and parsed.ipv4_mapped is not None:
        return str(parsed.ipv4_mapped)
    return str(parsed)


def get_client_ip(request: HttpRequest) -> str:
    """Extract trusted client IP aligned with `settings.ALLAUTH_TRUSTED_PROXY_COUNT`."""
    remote_ip = _normalize_ip(str(request.META.get("REMOTE_ADDR", "") or ""))
    trusted_proxy_count = int(getattr(settings, "ALLAUTH_TRUSTED_PROXY_COUNT", 0) or 0)
    raw_xff = str(request.META.get("HTTP_X_FORWARDED_FOR", "") or "").strip()

    if trusted_proxy_count <= 0 or not raw_xff:
        return remote_ip or "unknown"

    raw_hops = [part.strip() for part in raw_xff.split(",")]
    if len(raw_hops) < trusted_proxy_count:
        return remote_ip or "unknown"

    normalized = _normalize_ip(raw_hops[-trusted_proxy_count])
    if normalized is not None:
        return normalized
    return remote_ip or "unknown"


def consume_rate_limit(
    *,
    request: HttpRequest,
    buckets: Iterable[tuple[int, int] | tuple[str, str, int, int]],
    key_prefix: str,
    cache_alias: str = "default",
    lock_name: str,
    lock_timeout_sec: float | None = None,
) -> tuple[bool, int]:
    """Consume rate-limit rules or pre-built buckets in an isolated cache alias."""
    raw_items = list(buckets)
    if not raw_items:
        return True, 0

    resolved_buckets: list[tuple[str, str, int, int]] = []
    ip_rules: list[tuple[int, int]] = []
    for entry in raw_items:
        if len(entry) == 2:
            limit, window = entry
            ip_rules.append((int(limit), int(window)))
        elif len(entry) == 4:
            scope, subject, limit, window = entry
            resolved_buckets.append(
                (str(scope), str(subject), int(limit), int(window))
            )
        else:
            raise ValueError(f"Unsupported rate limit bucket entry: {entry!r}")

    if ip_rules:
        client_ip = get_client_ip(request)
        for limit, window in sorted_rate_limit_rules(ip_rules):
            resolved_buckets.append(("ip", client_ip, limit, window))

    return consume_rate_limit_buckets(
        resolved_buckets,
        key_prefix=key_prefix,
        lock_filename=lock_name,
        process_lock=get_process_lock_for_cache(cache_alias),
        cache_alias=cache_alias,
        lock_timeout_sec=lock_timeout_sec,
        now_fn=time.time,
    )


def consume_comment_rate_limit(
    request: HttpRequest, *, user_id: int | None
) -> tuple[bool, int]:
    """Atomically check and consume all applicable buckets (all-or-nothing)."""
    limits_cfg = getattr(settings, "COMMENT_RATE_LIMITS", None) or {}
    if not limits_cfg:
        return True, 0

    client_ip = get_client_ip(request)
    buckets: list[tuple[str, str, int, int]] = []
    if user_id is None:
        for limit, window in sorted_rate_limit_rules(limits_cfg.get("guest_ip", ())):
            buckets.append(("guest_ip", client_ip, limit, window))
    else:
        for limit, window in sorted_rate_limit_rules(limits_cfg.get("member_user", ())):
            buckets.append(("member_user", str(user_id), limit, window))
        for limit, window in sorted_rate_limit_rules(limits_cfg.get("member_ip", ())):
            buckets.append(("member_ip", client_ip, limit, window))

    return consume_rate_limit(
        request=request,
        buckets=buckets,
        key_prefix="comments_rl",
        cache_alias="default",
        lock_name=".comments_ratelimit.lock",
    )


def consume_comment_image_rate_limit(
    request: HttpRequest, *, user_id: int | None
) -> tuple[bool, int]:
    """Atomically check and consume comment image upload buckets in a dedicated namespace."""
    limits_cfg = getattr(settings, "COMMENT_IMAGE_UPLOAD_RATE_LIMITS", None) or {}
    if not limits_cfg:
        return True, 0

    client_ip = get_client_ip(request)
    buckets: list[tuple[str, str, int, int]] = []
    if user_id is None:
        for limit, window in sorted_rate_limit_rules(limits_cfg.get("guest_ip", ())):
            buckets.append(("guest_ip", client_ip, limit, window))
    else:
        for limit, window in sorted_rate_limit_rules(limits_cfg.get("member_user", ())):
            buckets.append(("member_user", str(user_id), limit, window))
        for limit, window in sorted_rate_limit_rules(limits_cfg.get("member_ip", ())):
            buckets.append(("member_ip", client_ip, limit, window))

    return consume_rate_limit(
        request=request,
        buckets=buckets,
        key_prefix="comments_img_rl",
        cache_alias="default",
        lock_name=".comments_img_ratelimit.lock",
    )
