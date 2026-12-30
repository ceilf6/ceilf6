"""Isolated atomic rate limiters for session passcode unlock and machine sync endpoints."""

from __future__ import annotations

import threading
import time

from django.conf import settings
from django.http import HttpRequest

from comments.ratelimit import get_client_ip
from config.ratelimit import (
    consume_rate_limit_buckets,
    sorted_rate_limit_rules,
)

_UNLOCK_PROCESS_LOCK = threading.Lock()
_SYNC_PROCESS_LOCK = threading.Lock()
_RANDOM_SPARK_PROCESS_LOCK = threading.Lock()
_SESSION_INPUT_PROCESS_LOCK = threading.Lock()
_SYNC_INPUT_PROCESS_LOCK = threading.Lock()


def consume_unlock_rate_limit(request: HttpRequest, *, slug: str) -> tuple[bool, int]:
    """Atomically check and consume per-(IP, slug) and per-IP unlock buckets."""
    limits_cfg = getattr(settings, "CREATION_UNLOCK_RATE_LIMITS", None) or {}
    if not limits_cfg:
        return True, 0
    client_ip = get_client_ip(request)
    buckets: list[tuple[str, str, int, int]] = []
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("ip_slug", ())):
        buckets.append(("ip_slug", f"{client_ip}:{slug}", limit, window))
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("ip", ())):
        buckets.append(("ip", client_ip, limit, window))
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="creation_unlock_rl",
        lock_filename=".creation_unlock_ratelimit.lock",
        process_lock=_UNLOCK_PROCESS_LOCK,
        now_fn=time.time,
    )


def consume_sync_ip_rate_limit(request: HttpRequest) -> tuple[bool, int]:
    """Consume per-IP sync rate limit before bearer token lookup."""
    limits_cfg = getattr(settings, "CREATION_SYNC_RATE_LIMITS", None) or {}
    ip_rules = limits_cfg.get("ip", ()) if isinstance(limits_cfg, dict) else ()
    if not ip_rules:
        return True, 0
    client_ip = get_client_ip(request)
    buckets = [
        ("ip", client_ip, limit, window)
        for limit, window in sorted_rate_limit_rules(ip_rules)
    ]
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="creation_sync_rl",
        lock_filename=".creation_sync_ratelimit.lock",
        process_lock=_SYNC_PROCESS_LOCK,
        now_fn=time.time,
    )


def consume_sync_token_rate_limit(token_hash: str) -> tuple[bool, int]:
    """Consume per-token sync rate limit after bearer token validation."""
    limits_cfg = getattr(settings, "CREATION_SYNC_RATE_LIMITS", None) or {}
    token_rules = limits_cfg.get("token", ()) if isinstance(limits_cfg, dict) else ()
    if not token_rules:
        return True, 0
    buckets = [
        ("token", token_hash, limit, window)
        for limit, window in sorted_rate_limit_rules(token_rules)
    ]
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="creation_sync_rl",
        lock_filename=".creation_sync_ratelimit.lock",
        process_lock=_SYNC_PROCESS_LOCK,
        now_fn=time.time,
    )


def consume_random_spark_write_rate_limit(
    request: HttpRequest, *, user_id: int
) -> tuple[bool, int]:
    """Atomically check and consume per-user and per-IP random spark write buckets."""
    limits_cfg = getattr(settings, "CREATION_RANDOM_WRITE_RATE_LIMITS", None) or {}
    if not isinstance(limits_cfg, dict) or not limits_cfg:
        return True, 0
    client_ip = get_client_ip(request)
    buckets: list[tuple[str, str, int, int]] = []
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("user", ())):
        buckets.append(("user", str(user_id), limit, window))
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("ip", ())):
        buckets.append(("ip", client_ip, limit, window))
    if not buckets:
        return True, 0
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="creation_random_rl",
        lock_filename=".creation_random_ratelimit.lock",
        process_lock=_RANDOM_SPARK_PROCESS_LOCK,
        now_fn=time.time,
    )


def consume_session_input_rate_limit(
    request: HttpRequest, *, slug: str, actor_key: str
) -> tuple[bool, int]:
    """Atomically check and consume per-(session, actor) and per-IP remote input buckets."""
    limits_cfg = getattr(settings, "CREATION_INPUT_RATE_LIMITS", None) or {}
    if not isinstance(limits_cfg, dict) or not limits_cfg:
        return True, 0
    client_ip = get_client_ip(request)
    buckets: list[tuple[str, str, int, int]] = []
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("actor", ())):
        buckets.append(("actor", f"{slug}:{actor_key}", limit, window))
    for limit, window in sorted_rate_limit_rules(limits_cfg.get("ip", ())):
        buckets.append(("ip", client_ip, limit, window))
    if not buckets:
        return True, 0
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="creation_input_rl",
        lock_filename=".creation_input_ratelimit.lock",
        process_lock=_SESSION_INPUT_PROCESS_LOCK,
        now_fn=time.time,
    )


def consume_sync_input_ip_rate_limit(request: HttpRequest) -> tuple[bool, int]:
    """Consume isolated per-IP rate limit for local remote-input worker endpoints."""
    limits_cfg = getattr(settings, "CREATION_SYNC_INPUT_RATE_LIMITS", None) or {}
    ip_rules = limits_cfg.get("ip", ()) if isinstance(limits_cfg, dict) else ()
    if not ip_rules:
        return True, 0
    client_ip = get_client_ip(request)
    buckets = [
        ("ip", client_ip, limit, window)
        for limit, window in sorted_rate_limit_rules(ip_rules)
    ]
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="creation_sync_input_rl",
        lock_filename=".creation_sync_input_ratelimit.lock",
        process_lock=_SYNC_INPUT_PROCESS_LOCK,
        now_fn=time.time,
    )


def consume_sync_input_token_rate_limit(token_hash: str) -> tuple[bool, int]:
    """Consume isolated per-token rate limit for local remote-input worker endpoints."""
    limits_cfg = getattr(settings, "CREATION_SYNC_INPUT_RATE_LIMITS", None) or {}
    token_rules = limits_cfg.get("token", ()) if isinstance(limits_cfg, dict) else ()
    if not token_rules:
        return True, 0
    buckets = [
        ("token", token_hash, limit, window)
        for limit, window in sorted_rate_limit_rules(token_rules)
    ]
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="creation_sync_input_rl",
        lock_filename=".creation_sync_input_ratelimit.lock",
        process_lock=_SYNC_INPUT_PROCESS_LOCK,
        now_fn=time.time,
    )
