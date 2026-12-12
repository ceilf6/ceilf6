"""Shared atomic file-cache rate-limit bucket consumer with isolated lock/prefix per caller."""

from __future__ import annotations

import hashlib
import math
import os
import threading
import time
from collections.abc import Iterable, Iterator
from contextlib import contextmanager

from django.core.cache import caches
from django.core.cache.backends.base import BaseCache
from django.core.cache.backends.filebased import FileBasedCache
from django.core.files import locks


_PROCESS_LOCKS_GUARD = threading.Lock()
_PROCESS_LOCKS: dict[str, threading.Lock] = {}


def get_process_lock_for_cache(cache_alias: str) -> threading.Lock:
    """Return a dedicated process-wide threading.Lock per Django cache alias."""
    with _PROCESS_LOCKS_GUARD:
        lock = _PROCESS_LOCKS.get(cache_alias)
        if lock is None:
            lock = threading.Lock()
            _PROCESS_LOCKS[cache_alias] = lock
        return lock


def build_rate_limit_cache_key(
    prefix: str, scope: str, subject: str, window: int
) -> str:
    digest = hashlib.sha256(subject.encode("utf-8")).hexdigest()[:32]
    return f"{prefix}_{scope}_{digest}_{window}"


def sorted_rate_limit_rules(
    raw_rules: Iterable[tuple[int, int]],
) -> list[tuple[int, int]]:
    return sorted(
        ((int(limit), int(window)) for limit, window in raw_rules),
        key=lambda pair: pair[1],
    )


@contextmanager
def _bucket_lock(
    backend: BaseCache, *, process_lock: threading.Lock, lock_filename: str
) -> Iterator[None]:
    with process_lock:
        if isinstance(backend, FileBasedCache):
            os.makedirs(backend._dir, exist_ok=True)
            lock_path = os.path.join(backend._dir, lock_filename)
            with open(lock_path, "a+b") as lock_file:
                locks.lock(lock_file, locks.LOCK_EX)
                try:
                    yield
                finally:
                    locks.unlock(lock_file)
        else:
            yield


def _unpack_bucket_entry(
    entry: object, *, now: float, window: int
) -> tuple[int, float]:
    if (
        isinstance(entry, tuple)
        and len(entry) == 2
        and isinstance(entry[0], int)
        and not isinstance(entry[0], bool)
        and isinstance(entry[1], (int, float))
        and not isinstance(entry[1], bool)
        and float(entry[1]) > now
    ):
        return entry[0], float(entry[1])
    return 0, float(now + window)


def consume_rate_limit_buckets(
    buckets: list[tuple[str, str, int, int]],
    *,
    key_prefix: str,
    lock_filename: str,
    process_lock: threading.Lock | None = None,
    cache_alias: str = "default",
    now_fn=None,
) -> tuple[bool, int]:
    """Atomically check and consume all buckets (all-or-nothing)."""
    if not buckets:
        return True, 0

    backend = caches[cache_alias]
    effective_lock = (
        get_process_lock_for_cache(cache_alias)
        if process_lock is None
        else process_lock
    )
    clock = time.time if now_fn is None else now_fn
    with _bucket_lock(
        backend, process_lock=effective_lock, lock_filename=lock_filename
    ):
        now = clock()
        staged: dict[str, tuple[int, float]] = {}
        for scope, subject, limit, window in buckets:
            if window <= 0:
                continue
            if limit <= 0:
                return False, max(1, window)

            cache_key = build_rate_limit_cache_key(
                key_prefix, scope, subject, window
            )
            if cache_key in staged:
                current_count, exp_ts = staged[cache_key]
            else:
                current_count, exp_ts = _unpack_bucket_entry(
                    backend.get(cache_key), now=now, window=window
                )

            if current_count + 1 > limit:
                retry_after = max(1, min(window, math.ceil(exp_ts - now)))
                return False, retry_after

            staged[cache_key] = (current_count + 1, exp_ts)

        for cache_key, (next_count, exp_ts) in staged.items():
            ttl = max(1, math.ceil(exp_ts - now))
            backend.set(cache_key, (next_count, exp_ts), timeout=ttl)

    return True, 0
