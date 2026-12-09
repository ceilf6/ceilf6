"""Atomic rate limiting for tokenSig write endpoints with isolated cache keys and lock."""

from __future__ import annotations

import threading

from django.conf import settings
from django.http import HttpRequest

from comments.ratelimit import get_client_ip
from config.ratelimit import (
    consume_rate_limit_buckets,
    sorted_rate_limit_rules,
)

_PROCESS_LOCK = threading.Lock()


def consume_report_rate_limit(
    request: HttpRequest, *, profile_id: int, device_id: str
) -> tuple[bool, int]:
    """Atomically check per-device, per-profile, and per-client-IP report quotas."""
    limits_cfg = getattr(settings, "TOKENSIG_REPORT_RATE_LIMITS", None) or {}
    if not limits_cfg:
        return True, 0

    client_ip = get_client_ip(request)
    buckets: list[tuple[str, str, int, int]] = []
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("device", ())):
        buckets.append(("report_dev", f"{profile_id}:{device_id}", limit, window))
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("profile", ())):
        buckets.append(("report_profile", str(profile_id), limit, window))
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("ip", ())):
        buckets.append(("report_ip", client_ip, limit, window))
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="tokensig_rl",
        lock_filename=".tokensig_ratelimit.lock",
        process_lock=_PROCESS_LOCK,
    )


def consume_rotate_rate_limit(user_id: int) -> tuple[bool, int]:
    """Rate limit write-token rotation per user."""
    rules = getattr(settings, "TOKENSIG_ROTATE_RATE_LIMITS", None) or ()
    buckets = [
        ("rotate_user", str(user_id), limit, window)
        for limit, window in sorted_rate_limit_rules(rules)
    ]
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="tokensig_rl",
        lock_filename=".tokensig_ratelimit.lock",
        process_lock=_PROCESS_LOCK,
    )


def consume_delete_device_rate_limit(user_id: int) -> tuple[bool, int]:
    """Rate limit device unbind/archive mutations per user."""
    rules = getattr(settings, "TOKENSIG_DELETE_DEVICE_RATE_LIMITS", None) or ()
    buckets = [
        ("delete_dev_user", str(user_id), limit, window)
        for limit, window in sorted_rate_limit_rules(rules)
    ]
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="tokensig_rl",
        lock_filename=".tokensig_ratelimit.lock",
        process_lock=_PROCESS_LOCK,
    )
