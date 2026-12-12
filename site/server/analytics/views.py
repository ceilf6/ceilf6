"""Page view collection endpoint (`POST /api/analytics/collect/`)."""

from __future__ import annotations

import contextlib
import hashlib
import hmac
import json
import logging
import pickle
import zlib
from collections.abc import Iterator
from typing import Any

from django.conf import settings
from django.core.exceptions import RequestDataTooBig
from django.db import DatabaseError, OperationalError, connections, transaction
from django.http import HttpRequest, HttpResponse, RawPostDataException
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt

from analytics.filters import is_filtered_visitor, normalize_referrer_host
from analytics.identity import compute_visitor_key, parse_visitor_uuid
from analytics.paths import (
    STATIC_WHITELIST_PATHS,
    classify_trackable_path,
    get_listed_dynamic_paths,
    is_syntactically_trackable_path,
    normalize_path,
)
from comments.ratelimit import consume_rate_limit, get_client_ip
from config.http import empty_no_store, json_no_store

logger = logging.getLogger(__name__)

MAX_COLLECT_BYTES = 1024
MAX_CONTENT_LENGTH_DIGITS = 10
REQUIRED_COLLECT_KEYS = frozenset({"v", "path", "vid", "ref"})


def _reject_json_constant(constant: str) -> None:
    raise ValueError(f"Unsupported JSON constant: {constant}")


def _parse_collect_payload(
    request: HttpRequest,
) -> tuple[str, str, str | None] | None:
    """Strictly parse and validate `(raw_path, canonical_vid, raw_ref)`; return None on HTTP 400."""
    raw_cl = request.META.get("CONTENT_LENGTH")
    if raw_cl is not None and str(raw_cl) != "":
        cl_text = str(raw_cl).strip()
        if (
            not cl_text
            or len(cl_text) > MAX_CONTENT_LENGTH_DIGITS
            or not cl_text.isascii()
            or not cl_text.isdigit()
        ):
            return None
        parsed_len = int(cl_text)
        if parsed_len < 0 or parsed_len > MAX_COLLECT_BYTES:
            return None

    try:
        raw_bytes = request.read(MAX_COLLECT_BYTES + 1)
    except (RequestDataTooBig, RawPostDataException, OSError):
        return None

    if not raw_bytes or len(raw_bytes) > MAX_COLLECT_BYTES:
        return None

    try:
        decoded = raw_bytes.decode("utf-8")
        payload: Any = json.loads(
            decoded, parse_constant=_reject_json_constant
        )
    except (
        UnicodeDecodeError,
        json.JSONDecodeError,
        ValueError,
        RecursionError,
    ):
        return None

    if not isinstance(payload, dict):
        return None
    if set(payload.keys()) != REQUIRED_COLLECT_KEYS:
        return None

    version = payload["v"]
    if type(version) is not int or version != 1:
        return None

    raw_path = payload["path"]
    if not isinstance(raw_path, str) or not raw_path or "\x00" in raw_path:
        return None

    canonical_vid = parse_visitor_uuid(payload["vid"])
    if canonical_vid is None:
        return None

    raw_ref = payload.get("ref")
    if raw_ref is not None and not isinstance(raw_ref, str):
        return None

    return raw_path, canonical_vid, raw_ref


def _is_sqlite_lock_or_busy(exc: OperationalError) -> bool:
    message = str(exc).lower()
    return "locked" in message or "busy" in message


def _contains_raw_vid(candidate: str, canonical_vid: str) -> bool:
    """Return True if `candidate` embeds the visitor UUID in canonical or hyphenless form."""
    vid_low = canonical_vid.lower()
    vid_compact = vid_low.replace("-", "")
    lowered = candidate.lower()
    return vid_low in lowered or vid_compact in lowered.replace("-", "")


def _build_keyed_ip_rate_limit_buckets(
    request: HttpRequest,
    raw_rules: Any,
) -> list[tuple[str, str, int, int]]:
    rules = list(raw_rules or ())
    if not rules:
        return []
    salt_bytes = str(getattr(settings, "ANALYTICS_VISITOR_SALT", "")).encode(
        "utf-8"
    )
    client_ip = get_client_ip(request)
    keyed_subject = hmac.new(
        salt_bytes,
        f"ratelimit-ip:{client_ip}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return [
        ("ip_hmac", keyed_subject, int(limit), int(window))
        for limit, window in rules
    ]


@contextlib.contextmanager
def _sqlite_collect_busy_timeout(using: str = "default") -> Iterator[None]:
    """Temporarily cap SQLite `busy_timeout` for analytics collect so lock contention degrades fast."""
    conn = connections[using]
    if conn.vendor != "sqlite":
        yield
        return
    collect_ms = max(
        1, int(getattr(settings, "ANALYTICS_COLLECT_BUSY_TIMEOUT_MS", 250))
    )
    conn.ensure_connection()
    prev_ms: int | None = None
    try:
        with conn.cursor() as cursor:
            cursor.execute("PRAGMA busy_timeout;")
            row = cursor.fetchone()
            prev_ms = int(row[0]) if row and row[0] is not None else 5000
            cursor.execute(f"PRAGMA busy_timeout = {collect_ms};")
        yield
    finally:
        if prev_ms is not None and conn.connection is not None:
            with contextlib.suppress(DatabaseError):
                with conn.cursor() as cursor:
                    cursor.execute(f"PRAGMA busy_timeout = {prev_ms};")


def _record_page_visit(
    *,
    normalized_path: str,
    visitor_key: str,
    referrer_host: str,
    using: str = "default",
) -> None:
    """Acquire SQLite IMMEDIATE write lock via `transaction.atomic`, then read clock, classify, cap, and UPSERT."""
    db_conn = connections[using]

    with transaction.atomic(using=using):
        now = timezone.now()
        day = timezone.localdate(now)
        path_kind = classify_trackable_path(normalized_path, using=using)
        if path_kind is None:
            return

        day_param = db_conn.ops.adapt_datefield_value(day)
        now_param = db_conn.ops.adapt_datetimefield_value(now)

        with db_conn.cursor() as cursor:
            if path_kind == "unlisted":
                cap = int(
                    getattr(settings, "ANALYTICS_UNLISTED_PATHS_PER_DAY", 50)
                )
                if cap <= 0:
                    return
                cursor.execute(
                    "SELECT DISTINCT path FROM analytics_pagevisit WHERE day = %s",
                    [day_param],
                )
                existing_paths = {row[0] for row in cursor.fetchall()}
                if normalized_path not in existing_paths:
                    listed_paths = get_listed_dynamic_paths(using=using)
                    unlisted_existing = (
                        existing_paths - STATIC_WHITELIST_PATHS - listed_paths
                    )
                    if len(unlisted_existing) >= cap:
                        return

            cursor.execute(
                """
                INSERT INTO analytics_pagevisit (
                    day, path, visitor_key, views, first_seen, last_seen, referrer_host
                )
                VALUES (%s, %s, %s, 1, %s, %s, %s)
                ON CONFLICT(day, path, visitor_key) DO UPDATE SET
                    views = analytics_pagevisit.views + 1,
                    last_seen = excluded.last_seen,
                    referrer_host = CASE
                        WHEN analytics_pagevisit.referrer_host = ''
                             AND excluded.referrer_host != ''
                        THEN excluded.referrer_host
                        ELSE analytics_pagevisit.referrer_host
                    END
                """,
                [
                    day_param,
                    normalized_path,
                    visitor_key,
                    now_param,
                    now_param,
                    referrer_host,
                ],
            )
            cursor.execute(
                "DELETE FROM analytics_rollupday WHERE day = %s",
                [day_param],
            )


@csrf_exempt
def collect_view(request: HttpRequest) -> HttpResponse:
    """Receive client page view beacons with privacy hashing, filtering, and atomic SQLite UPSERT."""
    if request.method != "POST":
        res = json_no_store(
            {
                "code": "method_not_allowed",
                "message": "仅支持 POST 请求。",
            },
            status=405,
        )
        res["Allow"] = "POST"
        return res

    parsed = _parse_collect_payload(request)
    if parsed is None:
        return json_no_store(
            {
                "code": "invalid_payload",
                "message": "统计上报载荷无效。",
            },
            status=400,
        )
    raw_path, canonical_vid, raw_ref = parsed

    session_cookie_name = getattr(settings, "SESSION_COOKIE_NAME", "sessionid")
    has_session_cookie = session_cookie_name in request.COOKIES
    try:
        with (
            _sqlite_collect_busy_timeout("default")
            if has_session_cookie
            else contextlib.nullcontext()
        ):
            if is_filtered_visitor(request):
                return empty_no_store(status=204)
    except OperationalError as exc:
        if _is_sqlite_lock_or_busy(exc):
            logger.warning(
                "Analytics visitor filter skipped due to SQLite lock contention: %s",
                exc,
            )
            return empty_no_store(status=204)
        logger.error(
            "Analytics visitor filter failed due to operational database error",
            exc_info=True,
        )
        return json_no_store(
            {
                "code": "internal_error",
                "message": "统计服务暂时不可用。",
            },
            status=500,
        )
    except DatabaseError:
        logger.error(
            "Analytics visitor filter failed due to database error",
            exc_info=True,
        )
        return json_no_store(
            {
                "code": "internal_error",
                "message": "统计服务暂时不可用。",
            },
            status=500,
        )

    normalized_path = normalize_path(raw_path)
    if not is_syntactically_trackable_path(normalized_path):
        return empty_no_store(status=204)
    if _contains_raw_vid(normalized_path, canonical_vid):
        return empty_no_store(status=204)

    rate_limits = _build_keyed_ip_rate_limit_buckets(
        request, getattr(settings, "ANALYTICS_RATE_LIMITS", ())
    )
    rl_timeout_sec = max(
        0.01,
        int(getattr(settings, "ANALYTICS_COLLECT_BUSY_TIMEOUT_MS", 250))
        / 1000.0,
    )
    try:
        allowed, retry_after = consume_rate_limit(
            request=request,
            buckets=rate_limits,
            key_prefix="analytics_rl",
            cache_alias="analytics_ratelimit",
            lock_name=".analytics_ratelimit.lock",
            lock_timeout_sec=rl_timeout_sec,
        )
    except (
        OSError,
        zlib.error,
        pickle.UnpicklingError,
        EOFError,
        ValueError,
        TypeError,
    ) as exc:
        logger.warning(
            "Analytics rate-limit cache unavailable or corrupted, dropping collect sample: %s",
            exc,
        )
        return empty_no_store(status=204)
    if not allowed:
        res = empty_no_store(status=429)
        res["Retry-After"] = str(retry_after)
        return res

    visitor_key = compute_visitor_key(canonical_vid)
    referrer_host = normalize_referrer_host(raw_ref)
    if referrer_host and _contains_raw_vid(referrer_host, canonical_vid):
        referrer_host = ""

    try:
        with _sqlite_collect_busy_timeout("default"):
            _record_page_visit(
                normalized_path=normalized_path,
                visitor_key=visitor_key,
                referrer_host=referrer_host,
            )
    except OperationalError as exc:
        if _is_sqlite_lock_or_busy(exc):
            logger.warning(
                "Analytics collect skipped due to SQLite lock contention: %s",
                exc,
            )
            return empty_no_store(status=204)
        logger.error(
            "Analytics collect failed due to operational database error",
            exc_info=True,
        )
        return json_no_store(
            {
                "code": "internal_error",
                "message": "统计服务暂时不可用。",
            },
            status=500,
        )
    except DatabaseError:
        logger.error(
            "Analytics collect failed due to database error",
            exc_info=True,
        )
        return json_no_store(
            {
                "code": "internal_error",
                "message": "统计服务暂时不可用。",
            },
            status=500,
        )

    return empty_no_store(status=204)
