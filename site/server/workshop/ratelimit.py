"""Atomic per-IP rate limiting for workshop public aggregation endpoints."""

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


def consume_git_wrapped_rate_limit(request: HttpRequest) -> tuple[bool, int]:
    """Rate limit `/api/workshop/git-wrapped/` queries per client IP."""
    rules = getattr(settings, "GIT_WRAPPED_RATE_LIMITS", None) or ()
    if not rules:
        return True, 0

    client_ip = get_client_ip(request)
    buckets = [
        ("git_wrapped_ip", client_ip, limit, window)
        for limit, window in sorted_rate_limit_rules(rules)
    ]
    return consume_rate_limit_buckets(
        buckets,
        key_prefix="workshop_rl",
        lock_filename=".workshop_ratelimit.lock",
        process_lock=_PROCESS_LOCK,
    )
