"""Account-scoped random inspiration history, custom tag pool, and incremental sync views."""

from __future__ import annotations

import json
import re
import time
import unicodedata
from typing import Any

from django.core.exceptions import RequestDataTooBig
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.http import HttpRequest, JsonResponse, RawPostDataException
from django.utils.cache import patch_vary_headers
from django.views.decorators.csrf import csrf_protect

from config.http import json_no_store
from config.sqlite_read import read_snapshot_atomic
from creation.models import (
    RandomSparkCustomTag,
    RandomSparkRecord,
    RandomSparkSyncState,
)
from creation.ratelimit import consume_random_spark_write_rate_limit
from creation.services import is_creation_disabled

MAX_SAVE_BODY_BYTES = 49_152
MAX_SMALL_MUTATION_BODY_BYTES = 4_096
MAX_INT64_DIGITS = 19
MAX_SQLITE_INT64 = (1 << 63) - 1

MAX_ITEMS_PER_SAVE = 10
MAX_CUSTOM_TAGS_PER_SAVE = 50
MAX_CUSTOM_TAGS_PER_USER = 200
MAX_CUSTOM_TAG_CHARS = 32
MAX_RECORD_TAGS = 64
MAX_PROMPT_SAVE_CHARS = 4_000
MAX_SPARK_SAVE_CHARS = 4_000
MAX_SOURCE_LABEL_CHARS = 64
MAX_SOURCE_DETAIL_CHARS = 240
MAX_SOURCE_URL_CHARS = 512
DEFAULT_PAGE_LIMIT = 12
MAX_PAGE_LIMIT = 50
DELTA_PAGE_LIMIT = 200

ENTRY_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
DECIMAL_UINT_RE = re.compile(r"^\d+$")
CURSOR_RE = re.compile(r"^(\d+):(\d+)$")

PRESET_TAGS: frozenset[str] = frozenset(
    {
        "中文",
        "英文",
        "纯音乐",
        "欢快",
        "松弛",
        "叙事",
        "律动",
        "复古",
        "空灵",
        "热血",
    }
)

SOURCE_LABELS_BY_ID: dict[str, str] = {
    "jinrishici": "今日诗词",
    "hitokoto": "一言",
    "poetrydb": "PoetryDB",
    "zhwiki": "中文维基百科",
    "enwiki": "英文维基百科",
}

# Explicit Unicode whitespace + delimiter sets shared 1:1 with TypeScript (zero `\s` engine drift).
TAG_WS_CHARS = (
    "\t\n\v\f\r \u0085\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
TAG_WS_OR_ANGLE_RE = re.compile(f"[<>{re.escape(TAG_WS_CHARS)}]+")
C0_C1_CONTROL_RE = re.compile(r"[\u0000-\u0008\u000e-\u001f\u007f-\u009f]+")
MULTI_ASCII_SPACE_RE = re.compile(r" +")
TAG_EDGE_CHARS = ",\uff0c\u3001;\uff1b:\uff1a\u2014\u2013" + TAG_WS_CHARS + "-"
TAG_EDGE_STRIP_RE = re.compile(
    f"^[{re.escape(TAG_EDGE_CHARS)}]+|[{re.escape(TAG_EDGE_CHARS)}]+$"
)

WIKIPEDIA_URL_RE = re.compile(
    r"^https://(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*wikipedia\.org/[A-Za-z0-9%._~:/?#\[\]@!$&'()*+,;=\-]*$",
    re.IGNORECASE,
)

ALLOWED_SAVE_TOP_KEYS = frozenset(
    {"expectedUserId", "clearEpoch", "items", "customTags"}
)
ALLOWED_SAVE_ITEM_KEYS = frozenset(
    {
        "entryKey",
        "baseRev",
        "promptText",
        "sparkText",
        "isVerbatim",
        "tags",
        "sourceMeta",
    }
)
ALLOWED_SOURCE_META_KEYS = frozenset({"sourceId", "sourceLabel", "detail", "url"})
ALLOWED_DELETE_KEYS = frozenset({"expectedUserId", "entryKey", "clearAll"})
ALLOWED_TAG_KEYS = frozenset({"expectedUserId", "action", "tag"})


class _OverlongJsonInt:
    __slots__ = ()


_OVERLONG_INT = _OverlongJsonInt()


def _parse_bounded_int(raw: str) -> Any:
    if len(raw.lstrip("-")) > MAX_INT64_DIGITS:
        return _OVERLONG_INT
    return int(raw)


def _reject_json_constant(constant: str) -> Any:
    raise ValueError(f"Unsupported JSON constant: {constant}")


def _strip_lone_surrogates(value: str) -> str:
    if not value:
        return ""
    return "".join(ch for ch in value if unicodedata.category(ch) != "Cs")


def sanitize_tag_text(raw: object) -> str:
    """Deterministic 6-step idempotent tag sanitizer isomorphic with frontend `sanitizeTagText`."""
    if not isinstance(raw, str) or not raw:
        return ""
    s = _strip_lone_surrogates(raw)
    s = TAG_WS_OR_ANGLE_RE.sub(" ", s)
    s = C0_C1_CONTROL_RE.sub("", s)
    s = MULTI_ASCII_SPACE_RE.sub(" ", s)
    s = TAG_EDGE_STRIP_RE.sub("", s)
    if not s:
        return ""
    if len(s) > MAX_CUSTOM_TAG_CHARS:
        s = s[:MAX_CUSTOM_TAG_CHARS]
    return TAG_EDGE_STRIP_RE.sub("", s)


def normalize_multiline_text(raw: str) -> str:
    s = _strip_lone_surrogates(raw)
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    s = s.replace("\u2028", "\n").replace("\u2029", "\n")
    return "".join(
        ch
        for ch in s
        if ch in ("\n", "\t")
        or (ord(ch) >= 0x20 and not (0x7F <= ord(ch) <= 0x9F))
    )


def normalize_wikipedia_url(source_id: str, raw_url: object) -> str:
    if source_id not in ("zhwiki", "enwiki") or not isinstance(raw_url, str):
        return ""
    cleaned = _strip_lone_surrogates(raw_url).strip()
    if not cleaned or len(cleaned) > MAX_SOURCE_URL_CHARS:
        return ""
    if not WIKIPEDIA_URL_RE.fullmatch(cleaned):
        return ""
    return cleaned


def _vary_json(payload: dict[str, Any], *, status: int = 200) -> JsonResponse:
    resp = json_no_store(payload, status=status)
    patch_vary_headers(resp, ("Cookie",))
    return resp


def _service_unavailable_response() -> JsonResponse:
    return _vary_json(
        {
            "error": "service_unavailable",
            "message": "研究创作实时同步服务维护中，请稍后再试。",
        },
        status=503,
    )


def _method_not_allowed_response(allowed: str) -> JsonResponse:
    resp = _vary_json(
        {"error": "method_not_allowed", "message": "不支持的请求方法。"},
        status=405,
    )
    resp["Allow"] = allowed
    return resp


def _auth_required_response() -> JsonResponse:
    return _vary_json(
        {"error": "authentication_required", "message": "请先登录账号。"},
        status=401,
    )


def _account_mismatch_response() -> JsonResponse:
    return _vary_json(
        {
            "error": "account_mismatch",
            "message": "当前登录账号已切换，请刷新页面后重试。",
        },
        status=409,
    )


def _is_strict_non_neg_int(value: object, *, max_val: int = MAX_SQLITE_INT64) -> bool:
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and 0 <= value <= max_val
    )


def _is_strict_pos_int(value: object, *, max_val: int = MAX_SQLITE_INT64) -> bool:
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and 1 <= value <= max_val
    )


def _parse_json_body(
    request: HttpRequest, *, max_bytes: int
) -> tuple[dict[str, Any] | None, JsonResponse | None]:
    raw_ct = (request.META.get("CONTENT_TYPE") or "").split(";", 1)[0].strip().lower()
    if raw_ct != "application/json":
        return None, _vary_json(
            {
                "error": "unsupported_media_type",
                "message": "Content-Type 须为 application/json。",
            },
            status=415,
        )
    raw_len = str(request.META.get("CONTENT_LENGTH", "") or "").strip()
    if raw_len:
        try:
            parsed_len = int(raw_len)
        except ValueError:
            return None, _vary_json(
                {"error": "invalid_payload", "message": "非法的 Content-Length。"},
                status=400,
            )
        if parsed_len < 0:
            return None, _vary_json(
                {"error": "invalid_payload", "message": "非法的 Content-Length。"},
                status=400,
            )
        if parsed_len > max_bytes:
            return None, _vary_json(
                {"error": "payload_too_large", "message": "请求体超出允许上限。"},
                status=413,
            )
    try:
        raw_body = request.body
    except (RequestDataTooBig, RawPostDataException):
        return None, _vary_json(
            {"error": "payload_too_large", "message": "请求体超出允许上限。"},
            status=413,
        )
    if len(raw_body) > max_bytes:
        return None, _vary_json(
            {"error": "payload_too_large", "message": "请求体超出允许上限。"},
            status=413,
        )
    try:
        parsed = json.loads(
            raw_body.decode("utf-8"),
            parse_int=_parse_bounded_int,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, ValueError):
        return None, _vary_json(
            {"error": "invalid_json", "message": "请求体不是合法的 UTF-8 JSON。"},
            status=400,
        )
    if not isinstance(parsed, dict):
        return None, _vary_json(
            {"error": "invalid_payload", "message": "JSON 顶层须为对象。"},
            status=400,
        )
    return parsed, None


def _parse_uint_query(
    raw: str | None, *, default: int | None = None, min_val: int = 0, max_val: int = MAX_SQLITE_INT64
) -> tuple[int | None, bool]:
    if raw is None or raw == "":
        return default, True
    if not DECIMAL_UINT_RE.fullmatch(raw) or len(raw) > MAX_INT64_DIGITS:
        return None, False
    val = int(raw)
    if not (min_val <= val <= max_val):
        return None, False
    return val, True


def _parse_cursor(raw: str | None) -> tuple[tuple[int, int] | None, bool]:
    if raw is None or raw == "":
        return None, True
    m = CURSOR_RE.fullmatch(raw)
    if not m:
        return None, False
    ts_str, id_str = m.group(1), m.group(2)
    if len(ts_str) > MAX_INT64_DIGITS or len(id_str) > MAX_INT64_DIGITS:
        return None, False
    ts_val, id_val = int(ts_str), int(id_str)
    if ts_val > MAX_SQLITE_INT64 or id_val > MAX_SQLITE_INT64 or id_val < 1:
        return None, False
    return (ts_val, id_val), True


def _get_or_create_sync_state_in_write_tx(user_id: int) -> RandomSparkSyncState:
    state = RandomSparkSyncState.objects.filter(user_id=user_id).first()
    if state is not None:
        return state
    try:
        with transaction.atomic():
            return RandomSparkSyncState.objects.create(user_id=user_id)
    except IntegrityError:
        return RandomSparkSyncState.objects.get(user_id=user_id)


def _allocate_next_sort_ts_us(sync_state: RandomSparkSyncState) -> int:
    now_us = int(time.time() * 1_000_000)
    next_ts = max(now_us, sync_state.last_sort_ts_us + 1)
    sync_state.last_sort_ts_us = next_ts
    return next_ts


def _list_user_custom_tags(user_id: int) -> list[str]:
    return list(
        RandomSparkCustomTag.objects.filter(user_id=user_id)
        .order_by("id")
        .values_list("tag", flat=True)
    )


def serialize_spark_record(row: RandomSparkRecord) -> dict[str, Any]:
    try:
        raw_tags = json.loads(row.tags_json)
        tags = [t for t in raw_tags if isinstance(t, str)] if isinstance(raw_tags, list) else []
    except ValueError:
        tags = []

    source_meta: dict[str, str] | None = None
    if row.source_id in SOURCE_LABELS_BY_ID:
        source_meta = {
            "sourceId": row.source_id,
            "sourceLabel": row.source_label or SOURCE_LABELS_BY_ID[row.source_id],
            "detail": row.source_detail,
            "url": row.source_url,
        }

    return {
        "entryKey": row.entry_key,
        "recordRev": row.record_rev,
        "promptText": row.prompt_text,
        "sparkText": row.spark_text,
        "isVerbatim": bool(row.is_verbatim),
        "tags": tags,
        "sourceMeta": source_meta,
        "updatedAt": row.updated_at.isoformat().replace("+00:00", "Z"),
    }


def _validate_and_normalize_save_item(
    raw_item: object,
) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(raw_item, dict):
        return None, "items 元素须为 JSON 对象。"
    unknown = set(raw_item.keys()) - ALLOWED_SAVE_ITEM_KEYS
    if unknown:
        return None, "items 包含未知字段。"

    entry_key = raw_item.get("entryKey")
    if not isinstance(entry_key, str) or not ENTRY_KEY_RE.fullmatch(entry_key):
        return None, "entryKey 格式不合法。"

    base_rev = raw_item.get("baseRev")
    if not _is_strict_non_neg_int(base_rev):
        return None, "baseRev 须为非负整数。"

    raw_prompt = raw_item.get("promptText")
    if not isinstance(raw_prompt, str):
        return None, "promptText 须为字符串。"
    prompt_text = normalize_multiline_text(raw_prompt).strip()
    if not prompt_text:
        return None, "promptText 不能为空。"
    if len(prompt_text) > MAX_PROMPT_SAVE_CHARS:
        return None, f"promptText 超出 {MAX_PROMPT_SAVE_CHARS} 字符上限。"

    raw_spark = raw_item.get("sparkText", "")
    if not isinstance(raw_spark, str):
        return None, "sparkText 须为字符串。"
    spark_text = normalize_multiline_text(raw_spark).strip()
    if len(spark_text) > MAX_SPARK_SAVE_CHARS:
        spark_text = spark_text[:MAX_SPARK_SAVE_CHARS].rstrip()

    is_verbatim = raw_item.get("isVerbatim")
    if not isinstance(is_verbatim, bool):
        return None, "isVerbatim 须为布尔值。"

    raw_tags = raw_item.get("tags")
    if not isinstance(raw_tags, list) or len(raw_tags) > MAX_RECORD_TAGS:
        return None, f"tags 须为长度不超过 {MAX_RECORD_TAGS} 的数组。"
    clean_tags: list[str] = []
    seen_tags: set[str] = set()
    for t in raw_tags:
        if not isinstance(t, str):
            return None, "tags 元素须为字符串。"
        ct = sanitize_tag_text(t)
        if ct and ct not in seen_tags:
            seen_tags.add(ct)
            clean_tags.append(ct)

    raw_source = raw_item.get("sourceMeta")
    source_id = ""
    source_label = ""
    source_detail = ""
    source_url = ""
    if raw_source is not None:
        if not isinstance(raw_source, dict):
            return None, "sourceMeta 须为对象或 null。"
        if set(raw_source.keys()) - ALLOWED_SOURCE_META_KEYS:
            return None, "sourceMeta 包含未知字段。"
        cand_id = raw_source.get("sourceId", "")
        if not isinstance(cand_id, str):
            return None, "sourceMeta.sourceId 须为字符串。"
        if cand_id in SOURCE_LABELS_BY_ID:
            source_id = cand_id
            raw_lbl = raw_source.get("sourceLabel", "")
            if not isinstance(raw_lbl, str):
                return None, "sourceMeta.sourceLabel 须为字符串。"
            lbl = normalize_multiline_text(raw_lbl).replace("\n", " ").strip()
            source_label = (lbl[:MAX_SOURCE_LABEL_CHARS].strip()) or SOURCE_LABELS_BY_ID[source_id]

            raw_det = raw_source.get("detail", "")
            if raw_det is not None and not isinstance(raw_det, str):
                return None, "sourceMeta.detail 须为字符串。"
            if isinstance(raw_det, str):
                det = normalize_multiline_text(raw_det).replace("\n", " ").strip()
                source_detail = det[:MAX_SOURCE_DETAIL_CHARS].strip()

            raw_u = raw_source.get("url", "")
            if raw_u is not None and not isinstance(raw_u, str):
                return None, "sourceMeta.url 须为字符串。"
            source_url = normalize_wikipedia_url(source_id, raw_u)

    return {
        "entry_key": entry_key,
        "base_rev": int(base_rev),
        "prompt_text": prompt_text,
        "spark_text": spark_text,
        "is_verbatim": is_verbatim,
        "tags_json": json.dumps(clean_tags, ensure_ascii=False, separators=(",", ":")),
        "source_id": source_id,
        "source_label": source_label,
        "source_detail": source_detail,
        "source_url": source_url,
    }, None


def _require_authenticated_user(
    request: HttpRequest,
) -> tuple[Any | None, JsonResponse | None]:
    user = getattr(request, "user", None)
    if user is None or not user.is_authenticated or not user.is_active:
        return None, _auth_required_response()
    return user, None


def _check_rate_limit(request: HttpRequest, user_id: int) -> JsonResponse | None:
    allowed, retry_after = consume_random_spark_write_rate_limit(
        request, user_id=user_id
    )
    if allowed:
        return None
    wait_sec = max(1, int(retry_after))
    resp = _vary_json(
        {
            "error": "rate_limited",
            "message": f"操作过于频繁，请 {wait_sec} 秒后再试。",
            "retryAfter": wait_sec,
        },
        status=429,
    )
    resp["Retry-After"] = str(wait_sec)
    return resp


def random_state_view(
    request: HttpRequest,
    *,
    _snapshot_after_state_hook: Any | None = None,
) -> JsonResponse:
    """Consistent read-only snapshot endpoint for account history, delta above head, and custom tags."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "GET":
        return _method_not_allowed_response("GET")

    user, auth_err = _require_authenticated_user(request)
    if auth_err is not None:
        return auth_err

    expected_uid, ok_uid = _parse_uint_query(
        request.GET.get("expectedUserId"), default=None, min_val=1
    )
    if not ok_uid:
        return _vary_json(
            {"error": "invalid_query", "message": "expectedUserId 参数不合法。"},
            status=400,
        )
    if expected_uid is not None and expected_uid != user.pk:
        return _account_mismatch_response()

    cursor_pair, ok_cur = _parse_cursor(request.GET.get("cursor"))
    if not ok_cur:
        return _vary_json(
            {"error": "invalid_cursor", "message": "cursor 参数格式不合法。"},
            status=400,
        )

    delta_cursor_pair, ok_dcur = _parse_cursor(request.GET.get("deltaCursor"))
    if not ok_dcur:
        return _vary_json(
            {"error": "invalid_cursor", "message": "deltaCursor 参数格式不合法。"},
            status=400,
        )

    min_limit = 1 if cursor_pair is not None else 0
    limit, ok_lim = _parse_uint_query(
        request.GET.get("limit"),
        default=DEFAULT_PAGE_LIMIT,
        min_val=min_limit,
        max_val=MAX_PAGE_LIMIT,
    )
    if not ok_lim or limit is None:
        return _vary_json(
            {"error": "invalid_query", "message": "limit 参数超出合法范围。"},
            status=400,
        )

    known_clear_epoch, ok_ep = _parse_uint_query(
        request.GET.get("knownClearEpoch"), default=None, min_val=0
    )
    if not ok_ep:
        return _vary_json(
            {"error": "invalid_query", "message": "knownClearEpoch 参数不合法。"},
            status=400,
        )

    known_head_ts, ok_hts = _parse_uint_query(
        request.GET.get("knownHeadTs"), default=None, min_val=0
    )
    if not ok_hts:
        return _vary_json(
            {"error": "invalid_query", "message": "knownHeadTs 参数不合法。"},
            status=400,
        )

    if delta_cursor_pair is not None and known_head_ts is None:
        return _vary_json(
            {"error": "invalid_query", "message": "携带 deltaCursor 时须提供 knownHeadTs。"},
            status=400,
        )

    with read_snapshot_atomic("default"):
        sync_state = RandomSparkSyncState.objects.filter(user_id=user.pk).first()
        head_sort_ts = sync_state.last_sort_ts_us if sync_state is not None else 0
        list_revision = sync_state.list_revision if sync_state is not None else 0
        clear_epoch = sync_state.clear_epoch if sync_state is not None else 0

        if callable(_snapshot_after_state_hook):
            _snapshot_after_state_hook()

        active_base_qs = RandomSparkRecord.objects.filter(
            user_id=user.pk, is_deleted=False
        )
        total_count = active_base_qs.count()

        reset = False
        delta_items: list[dict[str, Any]] = []
        delta_next_cursor: str | None = None
        page_rows: list[RandomSparkRecord] = []
        next_cursor: str | None = None

        if known_clear_epoch is not None and known_clear_epoch != clear_epoch:
            reset = True
            eff_limit = max(limit, DEFAULT_PAGE_LIMIT)
            fetched = list(
                active_base_qs.order_by("-sort_ts_us", "-id")[: eff_limit + 1]
            )
            has_more = len(fetched) > eff_limit
            page_rows = fetched[:eff_limit]
            if has_more and page_rows:
                last_r = page_rows[-1]
                next_cursor = f"{last_r.sort_ts_us}:{last_r.pk}"
        else:
            if known_head_ts is not None and head_sort_ts > known_head_ts:
                d_qs = RandomSparkRecord.objects.filter(
                    user_id=user.pk, sort_ts_us__gt=known_head_ts
                )
                if delta_cursor_pair is not None:
                    d_ts, d_id = delta_cursor_pair
                    d_qs = d_qs.filter(
                        Q(sort_ts_us__lt=d_ts)
                        | Q(sort_ts_us=d_ts, id__lt=d_id)
                    )
                d_rows = list(
                    d_qs.order_by("-sort_ts_us", "-id")[: DELTA_PAGE_LIMIT + 1]
                )
                d_more = len(d_rows) > DELTA_PAGE_LIMIT
                d_slice = d_rows[:DELTA_PAGE_LIMIT]
                if d_more and d_slice:
                    last_d = d_slice[-1]
                    delta_next_cursor = f"{last_d.sort_ts_us}:{last_d.pk}"
                for d_row in d_slice:
                    if d_row.is_deleted:
                        delta_items.append(
                            {"entryKey": d_row.entry_key, "isDeleted": True}
                        )
                    else:
                        item_obj = serialize_spark_record(d_row)
                        item_obj["isDeleted"] = False
                        delta_items.append(item_obj)

            if limit > 0:
                p_qs = active_base_qs
                if cursor_pair is not None:
                    c_ts, c_id = cursor_pair
                    p_qs = p_qs.filter(
                        Q(sort_ts_us__lt=c_ts)
                        | Q(sort_ts_us=c_ts, id__lt=c_id)
                    )
                fetched = list(
                    p_qs.order_by("-sort_ts_us", "-id")[: limit + 1]
                )
                has_more = len(fetched) > limit
                page_rows = fetched[:limit]
                if has_more and page_rows:
                    last_r = page_rows[-1]
                    next_cursor = f"{last_r.sort_ts_us}:{last_r.pk}"

        include_tags = cursor_pair is None and delta_cursor_pair is None
        custom_tags = _list_user_custom_tags(user.pk) if include_tags else None

    payload: dict[str, Any] = {
        "items": [serialize_spark_record(r) for r in page_rows],
        "deltaItems": delta_items,
        "deltaNextCursor": delta_next_cursor,
        "nextCursor": next_cursor,
        "totalCount": total_count,
        "headSortTs": str(head_sort_ts),
        "listRevision": list_revision,
        "clearEpoch": clear_epoch,
        "reset": reset,
    }
    if custom_tags is not None:
        payload["customTags"] = custom_tags
    return _vary_json(payload, status=200)


@csrf_protect
def random_records_save_view(request: HttpRequest) -> JsonResponse:
    """Optimistic-concurrency save & guest batch merge endpoint (`POST` only)."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed_response("POST")

    user, auth_err = _require_authenticated_user(request)
    if auth_err is not None:
        return auth_err

    parsed, body_err = _parse_json_body(request, max_bytes=MAX_SAVE_BODY_BYTES)
    if body_err is not None or parsed is None:
        return body_err  # type: ignore[return-value]

    if set(parsed.keys()) - ALLOWED_SAVE_TOP_KEYS:
        return _vary_json(
            {"error": "invalid_payload", "message": "请求包含未知字段。"},
            status=400,
        )

    expected_uid = parsed.get("expectedUserId")
    if not _is_strict_pos_int(expected_uid):
        return _vary_json(
            {"error": "invalid_payload", "message": "expectedUserId 须为正整数。"},
            status=400,
        )
    if expected_uid != user.pk:
        return _account_mismatch_response()

    clear_epoch_arg = parsed.get("clearEpoch")
    if not _is_strict_non_neg_int(clear_epoch_arg):
        return _vary_json(
            {"error": "invalid_payload", "message": "clearEpoch 须为非负整数。"},
            status=400,
        )

    raw_items = parsed.get("items")
    if not isinstance(raw_items, list) or len(raw_items) > MAX_ITEMS_PER_SAVE:
        return _vary_json(
            {
                "error": "invalid_payload",
                "message": f"items 须为 0..{MAX_ITEMS_PER_SAVE} 条数组。",
            },
            status=400,
        )

    has_custom_tags_key = "customTags" in parsed
    raw_custom_tags = parsed.get("customTags", [])
    if not isinstance(raw_custom_tags, list) or len(raw_custom_tags) > MAX_CUSTOM_TAGS_PER_SAVE:
        return _vary_json(
            {
                "error": "invalid_payload",
                "message": f"customTags 须为 0..{MAX_CUSTOM_TAGS_PER_SAVE} 个字符串数组。",
            },
            status=400,
        )
    if len(raw_items) == 0 and len(raw_custom_tags) == 0:
        return _vary_json(
            {"error": "invalid_payload", "message": "items 与 customTags 不可同时为空。"},
            status=400,
        )

    normalized_items: list[dict[str, Any]] = []
    seen_batch_keys: set[str] = set()
    for raw_it in raw_items:
        norm_it, err_msg = _validate_and_normalize_save_item(raw_it)
        if err_msg is not None or norm_it is None:
            return _vary_json(
                {"error": "invalid_payload", "message": err_msg or "记录字段不合法。"},
                status=400,
            )
        if norm_it["entry_key"] in seen_batch_keys:
            return _vary_json(
                {"error": "invalid_payload", "message": "单批次 items 中存在重复的 entryKey。"},
                status=400,
            )
        seen_batch_keys.add(norm_it["entry_key"])
        normalized_items.append(norm_it)

    cleaned_incoming_custom_tags: list[str] = []
    seen_incoming_tags: set[str] = set()
    for raw_ct in raw_custom_tags:
        if not isinstance(raw_ct, str):
            return _vary_json(
                {"error": "invalid_payload", "message": "customTags 元素须为字符串。"},
                status=400,
            )
        ct = sanitize_tag_text(raw_ct)
        if ct and ct not in PRESET_TAGS and ct not in seen_incoming_tags:
            seen_incoming_tags.add(ct)
            cleaned_incoming_custom_tags.append(ct)

    rl_err = _check_rate_limit(request, user.pk)
    if rl_err is not None:
        return rl_err

    with transaction.atomic():
        sync_state = _get_or_create_sync_state_in_write_tx(user.pk)
        prev_head_ts = sync_state.last_sort_ts_us

        if int(clear_epoch_arg) != sync_state.clear_epoch:
            active_total = RandomSparkRecord.objects.filter(
                user_id=user.pk, is_deleted=False
            ).count()
            return _vary_json(
                {
                    "error": "stale_clear_epoch",
                    "message": "历史记录已在其他窗口清空。",
                    "clearEpoch": sync_state.clear_epoch,
                    "listRevision": sync_state.list_revision,
                    "headSortTs": str(sync_state.last_sort_ts_us),
                    "totalCount": active_total,
                },
                status=409,
            )

        existing_by_key: dict[str, RandomSparkRecord] = {
            r.entry_key: r
            for r in RandomSparkRecord.objects.filter(
                user_id=user.pk,
                entry_key__in=[it["entry_key"] for it in normalized_items],
            )
        }

        results: list[dict[str, Any]] = []
        state_dirty = False

        for norm_it in normalized_items:
            ekey = norm_it["entry_key"]
            base_rev = norm_it["base_rev"]
            existing = existing_by_key.get(ekey)

            if existing is None:
                if base_rev > 0:
                    results.append(
                        {"entryKey": ekey, "outcome": "deleted", "item": None}
                    )
                    continue
                next_ts = _allocate_next_sort_ts_us(sync_state)
                sync_state.list_revision += 1
                state_dirty = True
                created = RandomSparkRecord.objects.create(
                    user_id=user.pk,
                    entry_key=ekey,
                    record_rev=1,
                    is_deleted=False,
                    prompt_text=norm_it["prompt_text"],
                    spark_text=norm_it["spark_text"],
                    is_verbatim=norm_it["is_verbatim"],
                    tags_json=norm_it["tags_json"],
                    source_id=norm_it["source_id"],
                    source_label=norm_it["source_label"],
                    source_detail=norm_it["source_detail"],
                    source_url=norm_it["source_url"],
                    sort_ts_us=next_ts,
                )
                existing_by_key[ekey] = created
                results.append(
                    {
                        "entryKey": ekey,
                        "outcome": "applied",
                        "item": serialize_spark_record(created),
                    }
                )
                continue

            if existing.is_deleted:
                results.append(
                    {"entryKey": ekey, "outcome": "deleted", "item": None}
                )
                continue

            same_content = (
                existing.prompt_text == norm_it["prompt_text"]
                and existing.spark_text == norm_it["spark_text"]
                and bool(existing.is_verbatim) == bool(norm_it["is_verbatim"])
                and existing.tags_json == norm_it["tags_json"]
                and existing.source_id == norm_it["source_id"]
                and existing.source_label == norm_it["source_label"]
                and existing.source_detail == norm_it["source_detail"]
                and existing.source_url == norm_it["source_url"]
            )
            if same_content:
                results.append(
                    {
                        "entryKey": ekey,
                        "outcome": "unchanged",
                        "item": serialize_spark_record(existing),
                    }
                )
                continue

            if base_rev != existing.record_rev:
                results.append(
                    {
                        "entryKey": ekey,
                        "outcome": "conflict",
                        "item": serialize_spark_record(existing),
                    }
                )
                continue

            next_ts = _allocate_next_sort_ts_us(sync_state)
            sync_state.list_revision += 1
            state_dirty = True
            existing.record_rev += 1
            existing.prompt_text = norm_it["prompt_text"]
            existing.spark_text = norm_it["spark_text"]
            existing.is_verbatim = norm_it["is_verbatim"]
            existing.tags_json = norm_it["tags_json"]
            existing.source_id = norm_it["source_id"]
            existing.source_label = norm_it["source_label"]
            existing.source_detail = norm_it["source_detail"]
            existing.source_url = norm_it["source_url"]
            existing.sort_ts_us = next_ts
            existing.save(
                update_fields=[
                    "record_rev",
                    "prompt_text",
                    "spark_text",
                    "is_verbatim",
                    "tags_json",
                    "source_id",
                    "source_label",
                    "source_detail",
                    "source_url",
                    "sort_ts_us",
                    "updated_at",
                ]
            )
            results.append(
                {
                    "entryKey": ekey,
                    "outcome": "applied",
                    "item": serialize_spark_record(existing),
                }
            )

        if state_dirty:
            sync_state.save(
                update_fields=["last_sort_ts_us", "list_revision", "updated_at"]
            )

        accepted_custom_tags: list[str] = []
        overflow_custom_tags: list[str] = []
        current_pool = _list_user_custom_tags(user.pk)
        if has_custom_tags_key and cleaned_incoming_custom_tags:
            pool_set = set(current_pool)
            for ct in cleaned_incoming_custom_tags:
                if ct in pool_set:
                    accepted_custom_tags.append(ct)
                elif len(current_pool) < MAX_CUSTOM_TAGS_PER_USER:
                    RandomSparkCustomTag.objects.create(user_id=user.pk, tag=ct)
                    current_pool.append(ct)
                    pool_set.add(ct)
                    accepted_custom_tags.append(ct)
                else:
                    overflow_custom_tags.append(ct)

        total_count = RandomSparkRecord.objects.filter(
            user_id=user.pk, is_deleted=False
        ).count()

    return _vary_json(
        {
            "results": results,
            "customTags": current_pool,
            "acceptedCustomTags": accepted_custom_tags,
            "overflowCustomTags": overflow_custom_tags,
            "totalCount": total_count,
            "prevHeadSortTs": str(prev_head_ts),
            "headSortTs": str(sync_state.last_sort_ts_us),
            "listRevision": sync_state.list_revision,
            "clearEpoch": sync_state.clear_epoch,
        },
        status=200,
    )


@csrf_protect
def random_records_delete_view(request: HttpRequest) -> JsonResponse:
    """Single-record tombstone delete or full account history clear (`POST` only)."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed_response("POST")

    user, auth_err = _require_authenticated_user(request)
    if auth_err is not None:
        return auth_err

    parsed, body_err = _parse_json_body(
        request, max_bytes=MAX_SMALL_MUTATION_BODY_BYTES
    )
    if body_err is not None or parsed is None:
        return body_err  # type: ignore[return-value]

    if set(parsed.keys()) - ALLOWED_DELETE_KEYS:
        return _vary_json(
            {"error": "invalid_payload", "message": "请求包含未知字段。"},
            status=400,
        )

    expected_uid = parsed.get("expectedUserId")
    if not _is_strict_pos_int(expected_uid):
        return _vary_json(
            {"error": "invalid_payload", "message": "expectedUserId 须为正整数。"},
            status=400,
        )
    if expected_uid != user.pk:
        return _account_mismatch_response()

    has_entry_key = "entryKey" in parsed
    has_clear_all = "clearAll" in parsed
    if has_entry_key == has_clear_all:
        return _vary_json(
            {
                "error": "invalid_payload",
                "message": "必须且仅能指定 entryKey 或 clearAll 之一。",
            },
            status=400,
        )

    entry_key = ""
    if has_entry_key:
        raw_ek = parsed.get("entryKey")
        if not isinstance(raw_ek, str) or not ENTRY_KEY_RE.fullmatch(raw_ek):
            return _vary_json(
                {"error": "invalid_payload", "message": "entryKey 格式不合法。"},
                status=400,
            )
        entry_key = raw_ek
    else:
        if parsed.get("clearAll") is not True:
            return _vary_json(
                {"error": "invalid_payload", "message": "clearAll 须为布尔真值 true。"},
                status=400,
            )

    rl_err = _check_rate_limit(request, user.pk)
    if rl_err is not None:
        return rl_err

    with transaction.atomic():
        sync_state = _get_or_create_sync_state_in_write_tx(user.pk)
        prev_head_ts = sync_state.last_sort_ts_us
        deleted_count = 0

        if has_entry_key:
            existing = RandomSparkRecord.objects.filter(
                user_id=user.pk, entry_key=entry_key
            ).first()
            if existing is None:
                # Pre-insert tombstone so any in-flight save for this entryKey cannot resurrect it.
                next_ts = _allocate_next_sort_ts_us(sync_state)
                sync_state.list_revision += 1
                sync_state.save(
                    update_fields=["last_sort_ts_us", "list_revision", "updated_at"]
                )
                RandomSparkRecord.objects.create(
                    user_id=user.pk,
                    entry_key=entry_key,
                    record_rev=1,
                    is_deleted=True,
                    prompt_text="",
                    spark_text="",
                    is_verbatim=False,
                    tags_json="[]",
                    source_id="",
                    source_label="",
                    source_detail="",
                    source_url="",
                    sort_ts_us=next_ts,
                )
            elif not existing.is_deleted:
                deleted_count = 1
                next_ts = _allocate_next_sort_ts_us(sync_state)
                sync_state.list_revision += 1
                sync_state.save(
                    update_fields=["last_sort_ts_us", "list_revision", "updated_at"]
                )
                existing.is_deleted = True
                existing.prompt_text = ""
                existing.spark_text = ""
                existing.is_verbatim = False
                existing.tags_json = "[]"
                existing.source_id = ""
                existing.source_label = ""
                existing.source_detail = ""
                existing.source_url = ""
                existing.sort_ts_us = next_ts
                existing.save(
                    update_fields=[
                        "is_deleted",
                        "prompt_text",
                        "spark_text",
                        "is_verbatim",
                        "tags_json",
                        "source_id",
                        "source_label",
                        "source_detail",
                        "source_url",
                        "sort_ts_us",
                        "updated_at",
                    ]
                )
        else:
            active_qs = RandomSparkRecord.objects.filter(
                user_id=user.pk, is_deleted=False
            )
            deleted_count = active_qs.count()
            RandomSparkRecord.objects.filter(user_id=user.pk).delete()
            _allocate_next_sort_ts_us(sync_state)
            sync_state.clear_epoch += 1
            sync_state.list_revision += 1
            sync_state.save(
                update_fields=[
                    "last_sort_ts_us",
                    "clear_epoch",
                    "list_revision",
                    "updated_at",
                ]
            )

        remaining = RandomSparkRecord.objects.filter(
            user_id=user.pk, is_deleted=False
        ).count()

    return _vary_json(
        {
            "deletedCount": deleted_count,
            "totalCount": remaining,
            "prevHeadSortTs": str(prev_head_ts),
            "headSortTs": str(sync_state.last_sort_ts_us),
            "listRevision": sync_state.list_revision,
            "clearEpoch": sync_state.clear_epoch,
        },
        status=200,
    )


@csrf_protect
def random_tags_view(request: HttpRequest) -> JsonResponse:
    """Account-scoped persistent custom tag pool add/remove endpoint (`POST` only)."""
    if is_creation_disabled():
        return _service_unavailable_response()
    if request.method != "POST":
        return _method_not_allowed_response("POST")

    user, auth_err = _require_authenticated_user(request)
    if auth_err is not None:
        return auth_err

    parsed, body_err = _parse_json_body(
        request, max_bytes=MAX_SMALL_MUTATION_BODY_BYTES
    )
    if body_err is not None or parsed is None:
        return body_err  # type: ignore[return-value]

    if set(parsed.keys()) - ALLOWED_TAG_KEYS:
        return _vary_json(
            {"error": "invalid_payload", "message": "请求包含未知字段。"},
            status=400,
        )

    expected_uid = parsed.get("expectedUserId")
    if not _is_strict_pos_int(expected_uid):
        return _vary_json(
            {"error": "invalid_payload", "message": "expectedUserId 须为正整数。"},
            status=400,
        )
    if expected_uid != user.pk:
        return _account_mismatch_response()

    action = parsed.get("action")
    if action not in ("add", "remove"):
        return _vary_json(
            {"error": "invalid_payload", "message": "action 须为 add 或 remove。"},
            status=400,
        )

    raw_tag = parsed.get("tag")
    if not isinstance(raw_tag, str):
        return _vary_json(
            {"error": "invalid_payload", "message": "tag 须为字符串。"},
            status=400,
        )
    cleaned_tag = sanitize_tag_text(raw_tag)
    if action == "add" and not cleaned_tag:
        return _vary_json(
            {"error": "invalid_tag", "message": "自定义标签不能为空。"},
            status=400,
        )

    rl_err = _check_rate_limit(request, user.pk)
    if rl_err is not None:
        return rl_err

    with transaction.atomic():
        if action == "add":
            if cleaned_tag not in PRESET_TAGS:
                exists = RandomSparkCustomTag.objects.filter(
                    user_id=user.pk, tag=cleaned_tag
                ).exists()
                if not exists:
                    cur_count = RandomSparkCustomTag.objects.filter(
                        user_id=user.pk
                    ).count()
                    if cur_count >= MAX_CUSTOM_TAGS_PER_USER:
                        return _vary_json(
                            {
                                "error": "tag_limit_reached",
                                "message": f"常用自定义标签最多保存 {MAX_CUSTOM_TAGS_PER_USER} 个，请先移除不常用标签。",
                            },
                            status=400,
                        )
                    RandomSparkCustomTag.objects.create(
                        user_id=user.pk, tag=cleaned_tag
                    )
        else:
            candidates = {t for t in (cleaned_tag, _strip_lone_surrogates(raw_tag).strip()) if t}
            if candidates:
                RandomSparkCustomTag.objects.filter(
                    user_id=user.pk, tag__in=candidates
                ).delete()

        custom_tags = _list_user_custom_tags(user.pk)

    return _vary_json(
        {"tag": cleaned_tag, "customTags": custom_tags},
        status=200,
    )
