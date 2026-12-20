"""Schema validation, bounded gzip decoding, and transactional SQLite operations for study reports."""

from __future__ import annotations

from datetime import date, datetime
import json
import math
import re
from typing import Any
import zlib

from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils import timezone

from creation.models import (
    CreationSyncToken,
    SyncedSession,
    SyncedSessionReport,
    SyncedSessionTombstone,
    validate_session_slug,
)
from creation.services import (
    GENERATION_HEX_RE,
    SyncRejectError,
    has_illegal_text_control_chars,
    is_strict_int,
    validate_source_identity,
)

MAX_REPORT_WIRE_BYTES = 61_440  # 60 KiB (< Nginx /api/ 64 KiB cap)
MAX_REPORT_UNCOMPRESSED_BYTES = 262_144  # 256 KiB streaming gunzip cap
MAX_JS_SAFE_INTEGER = 9_007_199_254_740_991  # Number.MAX_SAFE_INTEGER (2^53 - 1)

SLUG_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
DATE_YMD_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
ISO_TIMESTAMP_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z)?$"
)

VALID_TONES = frozenset({"neutral", "positive", "warning"})
VALID_CONDITION_CATEGORIES = frozenset({"baseline", "single", "multi", "ablation"})

ENVELOPE_KEYS = frozenset(
    {
        "sourceTool",
        "sourceSessionId",
        "expectedGeneration",
        "expectedDeleteEpoch",
        "reportRevision",
        "report",
    }
)

REPORT_TOP_KEYS = frozenset(
    {
        "schemaVersion",
        "generatedAt",
        "computeUnit",
        "overview",
        "metrics",
        "scales",
        "conditions",
        "zones",
        "cells",
        "frontierCallouts",
        "comparisonGroups",
        "qualityAudit",
        "findings",
        "nextDirections",
        "feedbackTimeline",
        "milestones",
    }
)


def _reject_json_constant(constant: str) -> Any:
    raise ValueError(f"Unsupported JSON constant: {constant}")


def _fail_schema(detail: str) -> SyncRejectError:
    return SyncRejectError(400, "invalid_report_schema", detail)


def _is_finite_number(val: object) -> bool:
    if not isinstance(val, (int, float)) or isinstance(val, bool):
        return False
    try:
        return math.isfinite(float(val))
    except OverflowError:
        return False


def _req_str(
    obj: dict[str, Any],
    key: str,
    *,
    min_len: int = 1,
    max_len: int,
    allow_newlines: bool = False,
) -> str:
    val = obj.get(key)
    if (
        not isinstance(val, str)
        or not (min_len <= len(val) <= max_len)
        or (min_len > 0 and not val.strip())
        or has_illegal_text_control_chars(val, allow_newlines=allow_newlines)
    ):
        raise _fail_schema(f"字段 {key} 必须为长度 {min_len}..{max_len} 的合法字符串。")
    return val


def _req_slug_id(obj: dict[str, Any], key: str) -> str:
    val = obj.get(key)
    if not isinstance(val, str) or not SLUG_ID_RE.fullmatch(val):
        raise _fail_schema(f"标识字段 {key} 格式非法。")
    return val


def _req_tone(obj: dict[str, Any], key: str = "tone") -> str:
    val = obj.get(key)
    if not isinstance(val, str) or val not in VALID_TONES:
        raise _fail_schema(f"字段 {key} 仅支持 neutral、positive 或 warning。")
    return val


def _req_date_ymd(obj: dict[str, Any], key: str = "date") -> str:
    val = obj.get(key)
    if not isinstance(val, str) or not DATE_YMD_RE.fullmatch(val):
        raise _fail_schema(f"日期字段 {key} 须符合 YYYY-MM-DD 格式。")
    try:
        date.fromisoformat(val)
    except ValueError as exc:
        raise _fail_schema(f"日期字段 {key} 不是合法公历日期。") from exc
    return val


def _req_iso_timestamp(obj: dict[str, Any], key: str) -> str:
    val = obj.get(key)
    if (
        not isinstance(val, str)
        or len(val) > 40
        or not ISO_TIMESTAMP_RE.fullmatch(val)
    ):
        raise _fail_schema(f"时间字段 {key} 须符合 ISO-8601 UTC 日期或时间格式。")
    try:
        if "T" in val:
            datetime.fromisoformat(val.replace("Z", "+00:00"))
        else:
            date.fromisoformat(val)
    except ValueError as exc:
        raise _fail_schema(f"时间字段 {key} 不是合法日历时间。") from exc
    return val


def _req_exact_dict(val: object, expected_keys: frozenset[str], label: str) -> dict[str, Any]:
    if not isinstance(val, dict) or set(val.keys()) != expected_keys:
        raise _fail_schema(f"{label} 字段集合不匹配。")
    return val


def _req_bounded_list(
    obj: dict[str, Any],
    key: str,
    *,
    min_len: int,
    max_len: int,
) -> list[Any]:
    val = obj.get(key)
    if not isinstance(val, list) or not (min_len <= len(val) <= max_len):
        raise _fail_schema(f"列表 {key} 长度须在 {min_len}..{max_len} 之间。")
    return val


def decode_report_request_body(
    raw_body: bytes,
    content_encoding: str | None = None,
) -> dict[str, Any]:
    """Decode raw or gzipped JSON upload body within wire (60 KiB) and gunzip (256 KiB) bounds."""
    if len(raw_body) > MAX_REPORT_WIRE_BYTES:
        raise SyncRejectError(
            413,
            "payload_too_large",
            f"报告上传请求体不得超过 {MAX_REPORT_WIRE_BYTES} 字节。",
        )

    enc = (content_encoding or "").strip().lower()
    if enc in ("", "identity"):
        uncompressed = raw_body
    elif enc == "gzip":
        decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
        try:
            chunk = decompressor.decompress(
                raw_body, MAX_REPORT_UNCOMPRESSED_BYTES + 1
            )
            if len(chunk) > MAX_REPORT_UNCOMPRESSED_BYTES or decompressor.unconsumed_tail:
                raise SyncRejectError(
                    413,
                    "payload_too_large",
                    f"解压后报告体积不得超过 {MAX_REPORT_UNCOMPRESSED_BYTES} 字节。",
                )
            tail = decompressor.flush(
                MAX_REPORT_UNCOMPRESSED_BYTES + 1 - len(chunk)
            )
            uncompressed = chunk + tail
        except SyncRejectError:
            raise
        except zlib.error as exc:
            raise SyncRejectError(
                400,
                "invalid_payload",
                "gzip 压缩流损坏或格式无效。",
            ) from exc

        if not decompressor.eof:
            raise SyncRejectError(
                400,
                "invalid_payload",
                "gzip 压缩流未完整结束。",
            )
        if len(uncompressed) > MAX_REPORT_UNCOMPRESSED_BYTES:
            raise SyncRejectError(
                413,
                "payload_too_large",
                f"解压后报告体积不得超过 {MAX_REPORT_UNCOMPRESSED_BYTES} 字节。",
            )
    else:
        raise SyncRejectError(
            415,
            "unsupported_encoding",
            "Content-Encoding 仅支持 identity 或 gzip。",
        )

    try:
        decoded = uncompressed.decode("utf-8")
        parsed = json.loads(decoded, parse_constant=_reject_json_constant)
    except (UnicodeDecodeError, ValueError) as exc:
        raise SyncRejectError(
            400,
            "invalid_payload",
            "报告 JSON 语法无效或包含非法数值常量。",
        ) from exc

    if not isinstance(parsed, dict):
        raise SyncRejectError(
            400,
            "invalid_payload",
            "报告顶层载荷须为 JSON 对象。",
        )
    return parsed


def validate_and_normalize_report_payload(raw_report: object) -> dict[str, Any]:
    """Validate and normalize a `StudyReportV1` payload strictly matching the shared contract."""
    top = _req_exact_dict(raw_report, REPORT_TOP_KEYS, "report")
    if not is_strict_int(top.get("schemaVersion")) or top["schemaVersion"] != 1:
        raise _fail_schema("schemaVersion 必须为整数 1。")

    generated_at = _req_iso_timestamp(top, "generatedAt")
    compute_unit = _req_str(top, "computeUnit", min_len=1, max_len=24)

    # 1. overview
    raw_ov = _req_exact_dict(
        top["overview"],
        frozenset({"badge", "title", "question", "spine", "stats"}),
        "overview",
    )
    seen_spine_ids: set[str] = set()
    spine_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(raw_ov, "spine", min_len=1, max_len=8):
        s = _req_exact_dict(
            item, frozenset({"id", "step", "title", "summary"}), "overview.spine[]"
        )
        sid = _req_slug_id(s, "id")
        if sid in seen_spine_ids:
            raise _fail_schema(f"overview.spine 存在重复 id: {sid}。")
        seen_spine_ids.add(sid)
        spine_out.append(
            {
                "id": sid,
                "step": _req_str(s, "step", min_len=1, max_len=40),
                "title": _req_str(s, "title", min_len=1, max_len=120),
                "summary": _req_str(
                    s, "summary", min_len=1, max_len=360, allow_newlines=True
                ),
            }
        )

    seen_stat_ids: set[str] = set()
    stats_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(raw_ov, "stats", min_len=1, max_len=8):
        st = _req_exact_dict(
            item,
            frozenset({"id", "label", "value", "hint", "tone"}),
            "overview.stats[]",
        )
        stid = _req_slug_id(st, "id")
        if stid in seen_stat_ids:
            raise _fail_schema(f"overview.stats 存在重复 id: {stid}。")
        seen_stat_ids.add(stid)
        stats_out.append(
            {
                "id": stid,
                "label": _req_str(st, "label", min_len=1, max_len=80),
                "value": _req_str(st, "value", min_len=1, max_len=60),
                "hint": _req_str(st, "hint", min_len=0, max_len=160),
                "tone": _req_tone(st),
            }
        )

    overview_out = {
        "badge": _req_str(raw_ov, "badge", min_len=1, max_len=80),
        "title": _req_str(raw_ov, "title", min_len=1, max_len=160),
        "question": _req_str(
            raw_ov, "question", min_len=1, max_len=600, allow_newlines=True
        ),
        "spine": spine_out,
        "stats": stats_out,
    }

    # 2. metrics
    metric_keys: set[str] = set()
    metrics_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "metrics", min_len=1, max_len=10):
        m = _req_exact_dict(
            item,
            frozenset(
                {
                    "key",
                    "label",
                    "shortLabel",
                    "description",
                    "unit",
                    "precision",
                    "minDomain",
                    "maxDomain",
                    "higherIsBetter",
                }
            ),
            "metrics[]",
        )
        mkey = _req_slug_id(m, "key")
        if mkey in metric_keys:
            raise _fail_schema(f"metrics 存在重复 key: {mkey}。")
        metric_keys.add(mkey)
        prec = m.get("precision")
        if not is_strict_int(prec) or not (0 <= prec <= 4):
            raise _fail_schema("metrics[].precision 须为 0..4 的整数。")
        hib = m.get("higherIsBetter")
        if not isinstance(hib, bool):
            raise _fail_schema("metrics[].higherIsBetter 须为布尔值。")
        min_dom = m.get("minDomain")
        max_dom = m.get("maxDomain")
        if min_dom is not None and (
            not _is_finite_number(min_dom) or not (-1e6 <= float(min_dom) <= 1e6)
        ):
            raise _fail_schema("metrics[].minDomain 非法。")
        if max_dom is not None and (
            not _is_finite_number(max_dom) or not (-1e6 <= float(max_dom) <= 1e6)
        ):
            raise _fail_schema("metrics[].maxDomain 非法。")
        if (
            min_dom is not None
            and max_dom is not None
            and float(min_dom) >= float(max_dom)
        ):
            raise _fail_schema("metrics[] 的 minDomain 必须小于 maxDomain。")
        metrics_out.append(
            {
                "key": mkey,
                "label": _req_str(m, "label", min_len=1, max_len=80),
                "shortLabel": _req_str(m, "shortLabel", min_len=1, max_len=40),
                "description": _req_str(
                    m, "description", min_len=0, max_len=240, allow_newlines=True
                ),
                "unit": _req_str(m, "unit", min_len=0, max_len=16),
                "precision": prec,
                "minDomain": float(min_dom) if min_dom is not None else None,
                "maxDomain": float(max_dom) if max_dom is not None else None,
                "higherIsBetter": hib,
            }
        )

    # 3. scales
    scale_order_by_id: dict[str, int] = {}
    scales_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "scales", min_len=1, max_len=16):
        sc = _req_exact_dict(
            item, frozenset({"id", "label", "archTag", "order"}), "scales[]"
        )
        sc_id = _req_slug_id(sc, "id")
        if sc_id in scale_order_by_id:
            raise _fail_schema(f"scales 存在重复 id: {sc_id}。")
        order_val = sc.get("order")
        if not is_strict_int(order_val) or not (0 <= order_val <= 100):
            raise _fail_schema("scales[].order 须为 0..100 的整数。")
        scale_order_by_id[sc_id] = order_val
        scales_out.append(
            {
                "id": sc_id,
                "label": _req_str(sc, "label", min_len=1, max_len=48),
                "archTag": _req_str(sc, "archTag", min_len=0, max_len=48),
                "order": order_val,
            }
        )

    # 4. conditions
    cond_ids: set[str] = set()
    conditions_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "conditions", min_len=1, max_len=16):
        cd = _req_exact_dict(
            item,
            frozenset(
                {
                    "id",
                    "shortLabel",
                    "label",
                    "description",
                    "category",
                    "inMainChart",
                }
            ),
            "conditions[]",
        )
        cid = _req_slug_id(cd, "id")
        if cid in cond_ids:
            raise _fail_schema(f"conditions 存在重复 id: {cid}。")
        cond_ids.add(cid)
        cat = cd.get("category")
        if not isinstance(cat, str) or cat not in VALID_CONDITION_CATEGORIES:
            raise _fail_schema("conditions[].category 非法。")
        in_main = cd.get("inMainChart")
        if not isinstance(in_main, bool):
            raise _fail_schema("conditions[].inMainChart 须为布尔值。")
        conditions_out.append(
            {
                "id": cid,
                "shortLabel": _req_str(cd, "shortLabel", min_len=1, max_len=32),
                "label": _req_str(cd, "label", min_len=1, max_len=96),
                "description": _req_str(
                    cd, "description", min_len=1, max_len=320, allow_newlines=True
                ),
                "category": cat,
                "inMainChart": in_main,
            }
        )

    # 5. zones
    seen_zone_ids: set[str] = set()
    zones_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "zones", min_len=0, max_len=6):
        zn = _req_exact_dict(
            item,
            frozenset({"id", "fromScaleId", "toScaleId", "label", "summary", "tone"}),
            "zones[]",
        )
        zid = _req_slug_id(zn, "id")
        if zid in seen_zone_ids:
            raise _fail_schema(f"zones 存在重复 id: {zid}。")
        seen_zone_ids.add(zid)
        from_sc = _req_slug_id(zn, "fromScaleId")
        to_sc = _req_slug_id(zn, "toScaleId")
        if from_sc not in scale_order_by_id or to_sc not in scale_order_by_id:
            raise _fail_schema("zones[] 引用了未声明的 scaleId。")
        if scale_order_by_id[from_sc] > scale_order_by_id[to_sc]:
            raise _fail_schema("zones[] 的 fromScaleId 顺序不得大于 toScaleId。")
        zones_out.append(
            {
                "id": zid,
                "fromScaleId": from_sc,
                "toScaleId": to_sc,
                "label": _req_str(zn, "label", min_len=1, max_len=80),
                "summary": _req_str(
                    zn, "summary", min_len=0, max_len=240, allow_newlines=True
                ),
                "tone": _req_tone(zn),
            }
        )

    # 6. cells
    seen_cell_pairs: set[tuple[str, str]] = set()
    cells_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "cells", min_len=1, max_len=120):
        cl = _req_exact_dict(
            item,
            frozenset(
                {
                    "scaleId",
                    "conditionId",
                    "sampleCount",
                    "compute",
                    "values",
                    "stdDevs",
                    "note",
                    "tone",
                }
            ),
            "cells[]",
        )
        sc_id = _req_slug_id(cl, "scaleId")
        cd_id = _req_slug_id(cl, "conditionId")
        if sc_id not in scale_order_by_id or cd_id not in cond_ids:
            raise _fail_schema("cells[] 引用了未声明的 scaleId 或 conditionId。")
        pair = (sc_id, cd_id)
        if pair in seen_cell_pairs:
            raise _fail_schema(f"cells 存在重复 (scaleId, conditionId): {pair}。")
        seen_cell_pairs.add(pair)

        samples = cl.get("sampleCount")
        if not is_strict_int(samples) or not (1 <= samples <= 100_000):
            raise _fail_schema("cells[].sampleCount 须为 1..100000 的整数。")
        comp = cl.get("compute")
        if not _is_finite_number(comp) or not (0.0 < float(comp) <= 1e9):
            raise _fail_schema("cells[].compute 必须为 > 0 的有限正数以支持对数坐标。")

        raw_vals = cl.get("values")
        if not isinstance(raw_vals, dict) or not (1 <= len(raw_vals) <= len(metric_keys)):
            raise _fail_schema("cells[].values 须为非空指标字典。")
        vals_out: dict[str, float] = {}
        for k, v in raw_vals.items():
            if (
                not isinstance(k, str)
                or k not in metric_keys
                or not _is_finite_number(v)
                or not (-1e6 <= float(v) <= 1e6)
            ):
                raise _fail_schema(f"cells[].values 包含非法指标或数值: {k!r}。")
            vals_out[k] = float(v)

        raw_stds = cl.get("stdDevs")
        if not isinstance(raw_stds, dict) or len(raw_stds) > len(vals_out):
            raise _fail_schema("cells[].stdDevs 格式非法。")
        stds_out: dict[str, float] = {}
        for k, v in raw_stds.items():
            if (
                not isinstance(k, str)
                or k not in vals_out
                or not _is_finite_number(v)
                or not (0.0 <= float(v) <= 1e6)
            ):
                raise _fail_schema(f"cells[].stdDevs 包含非法指标或负数标准差: {k!r}。")
            stds_out[k] = float(v)

        cells_out.append(
            {
                "scaleId": sc_id,
                "conditionId": cd_id,
                "sampleCount": samples,
                "compute": float(comp),
                "values": vals_out,
                "stdDevs": stds_out,
                "note": _req_str(
                    cl, "note", min_len=0, max_len=200, allow_newlines=True
                ),
                "tone": _req_tone(cl),
            }
        )

    # 7. frontierCallouts
    seen_fc_ids: set[str] = set()
    callouts_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "frontierCallouts", min_len=0, max_len=12):
        fc = _req_exact_dict(
            item,
            frozenset({"id", "scaleId", "conditionId", "badge", "text", "tone"}),
            "frontierCallouts[]",
        )
        fc_id = _req_slug_id(fc, "id")
        if fc_id in seen_fc_ids:
            raise _fail_schema(f"frontierCallouts 存在重复 id: {fc_id}。")
        seen_fc_ids.add(fc_id)
        sc_id = _req_slug_id(fc, "scaleId")
        cd_id = _req_slug_id(fc, "conditionId")
        if (sc_id, cd_id) not in seen_cell_pairs:
            raise _fail_schema("frontierCallouts[] 引用的单元格在 cells 中不存在。")
        callouts_out.append(
            {
                "id": fc_id,
                "scaleId": sc_id,
                "conditionId": cd_id,
                "badge": _req_str(fc, "badge", min_len=1, max_len=48),
                "text": _req_str(
                    fc, "text", min_len=1, max_len=240, allow_newlines=True
                ),
                "tone": _req_tone(fc),
            }
        )

    # 8. comparisonGroups
    seen_cg_ids: set[str] = set()
    groups_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "comparisonGroups", min_len=0, max_len=12):
        cg = _req_exact_dict(
            item,
            frozenset(
                {
                    "id",
                    "tag",
                    "title",
                    "question",
                    "takeaway",
                    "tone",
                    "columns",
                    "rows",
                }
            ),
            "comparisonGroups[]",
        )
        cg_id = _req_slug_id(cg, "id")
        if cg_id in seen_cg_ids:
            raise _fail_schema(f"comparisonGroups 存在重复 id: {cg_id}。")
        seen_cg_ids.add(cg_id)
        raw_cols = _req_bounded_list(cg, "columns", min_len=2, max_len=10)
        cols_out: list[str] = []
        for col in raw_cols:
            if (
                not isinstance(col, str)
                or not (1 <= len(col) <= 64)
                or not col.strip()
                or has_illegal_text_control_chars(col, allow_newlines=False)
            ):
                raise _fail_schema("comparisonGroups[].columns 元素非法。")
            cols_out.append(col)

        seen_row_ids: set[str] = set()
        rows_out: list[dict[str, Any]] = []
        for r_item in _req_bounded_list(cg, "rows", min_len=1, max_len=20):
            rw = _req_exact_dict(
                r_item,
                frozenset({"id", "cells", "tone"}),
                "comparisonGroups[].rows[]",
            )
            rid = _req_slug_id(rw, "id")
            if rid in seen_row_ids:
                raise _fail_schema(f"comparisonGroups.rows 存在重复 id: {rid}。")
            seen_row_ids.add(rid)
            rcells = rw.get("cells")
            if not isinstance(rcells, list) or len(rcells) != len(cols_out):
                raise _fail_schema("comparisonGroups[].rows[].cells 列数与 columns 不一致。")
            rcells_out: list[str] = []
            for cell_txt in rcells:
                if (
                    not isinstance(cell_txt, str)
                    or len(cell_txt) > 160
                    or has_illegal_text_control_chars(cell_txt, allow_newlines=False)
                ):
                    raise _fail_schema("comparisonGroups[].rows[].cells 单元格字符串非法。")
                rcells_out.append(cell_txt)
            rows_out.append(
                {
                    "id": rid,
                    "cells": rcells_out,
                    "tone": _req_tone(rw),
                }
            )
        groups_out.append(
            {
                "id": cg_id,
                "tag": _req_str(cg, "tag", min_len=1, max_len=48),
                "title": _req_str(cg, "title", min_len=1, max_len=120),
                "question": _req_str(
                    cg, "question", min_len=1, max_len=300, allow_newlines=True
                ),
                "takeaway": _req_str(
                    cg, "takeaway", min_len=1, max_len=400, allow_newlines=True
                ),
                "tone": _req_tone(cg),
                "columns": cols_out,
                "rows": rows_out,
            }
        )

    # 9. qualityAudit
    raw_qa = _req_exact_dict(
        top["qualityAudit"],
        frozenset({"title", "summary", "dimensions", "rows"}),
        "qualityAudit",
    )
    dim_keys: set[str] = set()
    dims_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(raw_qa, "dimensions", min_len=0, max_len=16):
        dm = _req_exact_dict(
            item, frozenset({"key", "label", "probed"}), "qualityAudit.dimensions[]"
        )
        dkey = _req_slug_id(dm, "key")
        if dkey in dim_keys:
            raise _fail_schema(f"qualityAudit.dimensions 存在重复 key: {dkey}。")
        dim_keys.add(dkey)
        probed = dm.get("probed")
        if not isinstance(probed, bool):
            raise _fail_schema("qualityAudit.dimensions[].probed 须为布尔值。")
        dims_out.append(
            {
                "key": dkey,
                "label": _req_str(dm, "label", min_len=1, max_len=64),
                "probed": probed,
            }
        )

    seen_qa_rows: set[str] = set()
    qa_rows_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(raw_qa, "rows", min_len=0, max_len=40):
        qr = _req_exact_dict(
            item,
            frozenset({"id", "label", "tag", "scores"}),
            "qualityAudit.rows[]",
        )
        qrid = _req_slug_id(qr, "id")
        if qrid in seen_qa_rows:
            raise _fail_schema(f"qualityAudit.rows 存在重复 id: {qrid}。")
        seen_qa_rows.add(qrid)
        raw_scores = qr.get("scores")
        if not isinstance(raw_scores, dict) or len(raw_scores) > len(dim_keys):
            raise _fail_schema("qualityAudit.rows[].scores 非法。")
        scores_out: dict[str, float] = {}
        for k, v in raw_scores.items():
            if (
                not isinstance(k, str)
                or k not in dim_keys
                or not _is_finite_number(v)
                or not (0.0 <= float(v) <= 100.0)
            ):
                raise _fail_schema(f"qualityAudit.rows[].scores 键值越界: {k!r}。")
            scores_out[k] = float(v)
        qa_rows_out.append(
            {
                "id": qrid,
                "label": _req_str(qr, "label", min_len=1, max_len=80),
                "tag": _req_str(qr, "tag", min_len=0, max_len=48),
                "scores": scores_out,
            }
        )

    quality_audit_out = {
        "title": _req_str(raw_qa, "title", min_len=1, max_len=120),
        "summary": _req_str(
            raw_qa, "summary", min_len=0, max_len=400, allow_newlines=True
        ),
        "dimensions": dims_out,
        "rows": qa_rows_out,
    }

    # 10. findings
    seen_find_ids: set[str] = set()
    findings_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "findings", min_len=0, max_len=16):
        fn = _req_exact_dict(
            item,
            frozenset(
                {
                    "id",
                    "tag",
                    "title",
                    "phenomenon",
                    "cause",
                    "conclusion",
                    "tone",
                }
            ),
            "findings[]",
        )
        fid = _req_slug_id(fn, "id")
        if fid in seen_find_ids:
            raise _fail_schema(f"findings 存在重复 id: {fid}。")
        seen_find_ids.add(fid)
        findings_out.append(
            {
                "id": fid,
                "tag": _req_str(fn, "tag", min_len=1, max_len=48),
                "title": _req_str(fn, "title", min_len=1, max_len=140),
                "phenomenon": _req_str(
                    fn, "phenomenon", min_len=1, max_len=500, allow_newlines=True
                ),
                "cause": _req_str(
                    fn, "cause", min_len=1, max_len=500, allow_newlines=True
                ),
                "conclusion": _req_str(
                    fn, "conclusion", min_len=1, max_len=500, allow_newlines=True
                ),
                "tone": _req_tone(fn),
            }
        )

    # 11. nextDirections
    seen_dir_ids: set[str] = set()
    dirs_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "nextDirections", min_len=0, max_len=12):
        dr = _req_exact_dict(
            item,
            frozenset(
                {
                    "id",
                    "tag",
                    "title",
                    "budgetEstimate",
                    "question",
                    "design",
                    "expectedSignal",
                    "tone",
                }
            ),
            "nextDirections[]",
        )
        did = _req_slug_id(dr, "id")
        if did in seen_dir_ids:
            raise _fail_schema(f"nextDirections 存在重复 id: {did}。")
        seen_dir_ids.add(did)
        dirs_out.append(
            {
                "id": did,
                "tag": _req_str(dr, "tag", min_len=1, max_len=48),
                "title": _req_str(dr, "title", min_len=1, max_len=140),
                "budgetEstimate": _req_str(
                    dr, "budgetEstimate", min_len=0, max_len=80
                ),
                "question": _req_str(
                    dr, "question", min_len=1, max_len=400, allow_newlines=True
                ),
                "design": _req_str(
                    dr, "design", min_len=1, max_len=500, allow_newlines=True
                ),
                "expectedSignal": _req_str(
                    dr, "expectedSignal", min_len=1, max_len=400, allow_newlines=True
                ),
                "tone": _req_tone(dr),
            }
        )

    # 12. feedbackTimeline
    seen_fb_ids: set[str] = set()
    fb_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "feedbackTimeline", min_len=0, max_len=30):
        fb = _req_exact_dict(
            item,
            frozenset({"id", "date", "stage", "summary", "impact"}),
            "feedbackTimeline[]",
        )
        fbid = _req_slug_id(fb, "id")
        if fbid in seen_fb_ids:
            raise _fail_schema(f"feedbackTimeline 存在重复 id: {fbid}。")
        seen_fb_ids.add(fbid)
        fb_out.append(
            {
                "id": fbid,
                "date": _req_date_ymd(fb),
                "stage": _req_str(fb, "stage", min_len=1, max_len=80),
                "summary": _req_str(
                    fb, "summary", min_len=1, max_len=600, allow_newlines=True
                ),
                "impact": _req_str(
                    fb, "impact", min_len=1, max_len=400, allow_newlines=True
                ),
            }
        )

    # 13. milestones
    seen_ms_ids: set[str] = set()
    ms_out: list[dict[str, Any]] = []
    for item in _req_bounded_list(top, "milestones", min_len=1, max_len=50):
        ms = _req_exact_dict(
            item,
            frozenset({"id", "date", "badge", "title", "summary", "highlights"}),
            "milestones[]",
        )
        msid = _req_slug_id(ms, "id")
        if msid in seen_ms_ids:
            raise _fail_schema(f"milestones 存在重复 id: {msid}。")
        seen_ms_ids.add(msid)
        hl_list = _req_bounded_list(ms, "highlights", min_len=0, max_len=12)
        hl_out: list[str] = []
        for hl in hl_list:
            if (
                not isinstance(hl, str)
                or not (1 <= len(hl) <= 300)
                or not hl.strip()
                or has_illegal_text_control_chars(hl, allow_newlines=True)
            ):
                raise _fail_schema("milestones[].highlights 元素非法。")
            hl_out.append(hl)
        ms_out.append(
            {
                "id": msid,
                "date": _req_date_ymd(ms),
                "badge": _req_str(ms, "badge", min_len=1, max_len=48),
                "title": _req_str(ms, "title", min_len=1, max_len=140),
                "summary": _req_str(
                    ms, "summary", min_len=1, max_len=600, allow_newlines=True
                ),
                "highlights": hl_out,
            }
        )
    ms_out.sort(key=lambda m: m["date"], reverse=True)

    return {
        "schemaVersion": 1,
        "generatedAt": generated_at,
        "computeUnit": compute_unit,
        "overview": overview_out,
        "metrics": metrics_out,
        "scales": scales_out,
        "conditions": conditions_out,
        "zones": zones_out,
        "cells": cells_out,
        "frontierCallouts": callouts_out,
        "comparisonGroups": groups_out,
        "qualityAudit": quality_audit_out,
        "findings": findings_out,
        "nextDirections": dirs_out,
        "feedbackTimeline": fb_out,
        "milestones": ms_out,
    }


def _current_generation_watermarks(
    session: SyncedSession, existing_row: SyncedSessionReport | None
) -> tuple[int, int, bool]:
    """Return `(report_revision, delete_epoch, has_active_report)` for `session.generation`."""
    if existing_row is None or existing_row.session_generation != session.generation:
        return 0, 0, False
    return (
        existing_row.report_revision,
        existing_row.delete_epoch,
        not existing_row.is_deleted,
    )


def get_report_meta_in_transaction(
    *,
    slug: str,
    raw_source_tool: object,
    raw_source_session_id: object,
) -> dict[str, Any]:
    """Return source-bound report revision & generation metadata without disclosing `sourceSessionId`."""
    try:
        validated_slug = validate_session_slug(slug)
    except ValidationError as exc:
        raise SyncRejectError(400, "invalid_slug", exc.messages[0]) from exc

    try:
        source_tool, source_session_id = validate_source_identity(
            raw_source_tool, raw_source_session_id
        )
    except ValueError as exc:
        raise SyncRejectError(
            400,
            "invalid_session_meta",
            "缺少或非法的 source_tool / source_session_id。",
        ) from exc

    with transaction.atomic():
        session = SyncedSession.objects.filter(slug=validated_slug).first()
        if session is None:
            if SyncedSessionTombstone.objects.filter(slug=validated_slug).exists():
                raise SyncRejectError(410, "session_deleted", "该会话已被站主删除。")
            raise SyncRejectError(
                404, "session_not_found", "目标研究会话不存在，请先创建会话。"
            )

        if (session.source_tool, session.source_session_id) != (
            source_tool,
            source_session_id,
        ):
            raise SyncRejectError(
                409, "source_mismatch", "该 slug 已绑定其他来源会话。"
            )

        row = SyncedSessionReport.objects.filter(session_id=session.pk).first()
        cur_rev, cur_epoch, has_active = _current_generation_watermarks(session, row)

    return {
        "slug": session.slug,
        "generation": session.generation,
        "requiresPasscode": session.requires_passcode,
        "hasActiveReport": has_active,
        "reportRevision": cur_rev,
        "deleteEpoch": cur_epoch,
    }


def upsert_session_report_in_transaction(
    *,
    slug: str,
    envelope: dict[str, Any],
    token_hash: str | None = None,
) -> dict[str, Any]:
    """Atomically verify source, generation, delete_epoch, and monotonic revision, then persist report."""
    try:
        validated_slug = validate_session_slug(slug)
    except ValidationError as exc:
        raise SyncRejectError(400, "invalid_slug", exc.messages[0]) from exc

    if not isinstance(envelope, dict) or set(envelope.keys()) != ENVELOPE_KEYS:
        raise SyncRejectError(
            400,
            "invalid_payload",
            "报告上传信封必须精确包含 sourceTool、sourceSessionId、expectedGeneration、expectedDeleteEpoch、reportRevision 与 report。",
        )

    try:
        source_tool, source_session_id = validate_source_identity(
            envelope.get("sourceTool"), envelope.get("sourceSessionId")
        )
    except ValueError as exc:
        raise SyncRejectError(
            400,
            "invalid_session_meta",
            "缺少或非法的 sourceTool / sourceSessionId。",
        ) from exc

    expected_gen = envelope.get("expectedGeneration")
    if not isinstance(expected_gen, str) or not GENERATION_HEX_RE.fullmatch(
        expected_gen
    ):
        raise SyncRejectError(
            400,
            "invalid_generation",
            "expectedGeneration 须为 16 位小写十六进制会话代次标识。",
        )

    expected_epoch = envelope.get("expectedDeleteEpoch")
    if not is_strict_int(expected_epoch) or not (
        0 <= expected_epoch <= MAX_JS_SAFE_INTEGER
    ):
        raise SyncRejectError(
            400,
            "invalid_delete_epoch",
            f"expectedDeleteEpoch 须为 0..{MAX_JS_SAFE_INTEGER} 的整数。",
        )

    incoming_rev = envelope.get("reportRevision")
    if not is_strict_int(incoming_rev) or not (
        1 <= incoming_rev <= MAX_JS_SAFE_INTEGER
    ):
        raise SyncRejectError(
            400,
            "invalid_report_revision",
            f"reportRevision 须为 1..{MAX_JS_SAFE_INTEGER} 的正整数。",
        )

    normalized_report = validate_and_normalize_report_payload(envelope.get("report"))
    serialized_json = json.dumps(
        normalized_report, ensure_ascii=False, separators=(",", ":")
    )

    with transaction.atomic():
        if token_hash is not None:
            now = timezone.now()
            updated_tokens = CreationSyncToken.objects.filter(
                token_hash=token_hash, is_active=True
            ).update(last_used_at=now)
            if updated_tokens == 0:
                raise SyncRejectError(
                    401, "unauthorized", "同步令牌无效或已停用。"
                )

        locked = (
            SyncedSession.objects.select_for_update()
            .filter(slug=validated_slug)
            .first()
        )
        if locked is None:
            if SyncedSessionTombstone.objects.filter(slug=validated_slug).exists():
                raise SyncRejectError(410, "session_deleted", "该会话已被站主删除。")
            raise SyncRejectError(
                404, "session_not_found", "目标研究会话不存在，请先创建会话。"
            )

        if (locked.source_tool, locked.source_session_id) != (
            source_tool,
            source_session_id,
        ):
            raise SyncRejectError(
                409, "source_mismatch", "该 slug 已绑定其他来源会话。"
            )

        if not locked.requires_passcode:
            raise SyncRejectError(
                409,
                "public_session_report_forbidden",
                "保密研究报告仅允许挂载在受授权保护（非公开）的会话上。",
            )

        existing = (
            SyncedSessionReport.objects.select_for_update()
            .filter(session_id=locked.pk)
            .first()
        )
        cur_rev, cur_epoch, _ = _current_generation_watermarks(locked, existing)

        if expected_gen != locked.generation:
            raise SyncRejectError(
                409,
                "generation_mismatch",
                "会话代次已变更，请重新查询 report/meta 后上传。",
                extra={
                    "currentGeneration": locked.generation,
                    "currentReportRevision": cur_rev,
                    "currentDeleteEpoch": cur_epoch,
                },
            )

        if expected_epoch != cur_epoch:
            raise SyncRejectError(
                409,
                "report_withdrawn_conflict",
                "报告曾被撤下，撤下代次已更新，请重新查询 report/meta 确认后再发布。",
                extra={
                    "currentGeneration": locked.generation,
                    "currentReportRevision": cur_rev,
                    "currentDeleteEpoch": cur_epoch,
                },
            )

        if incoming_rev <= cur_rev:
            raise SyncRejectError(
                409,
                "stale_report_revision",
                "reportRevision 必须严格大于当前已记录的版本水位。",
                extra={
                    "currentGeneration": locked.generation,
                    "currentReportRevision": cur_rev,
                    "currentDeleteEpoch": cur_epoch,
                },
            )

        if existing is None:
            saved = SyncedSessionReport.objects.create(
                session=locked,
                session_generation=locked.generation,
                report_revision=incoming_rev,
                delete_epoch=cur_epoch,
                is_deleted=False,
                report_json=serialized_json,
            )
        else:
            existing.session_generation = locked.generation
            existing.report_revision = incoming_rev
            existing.delete_epoch = cur_epoch
            existing.is_deleted = False
            existing.report_json = serialized_json
            existing.save(
                update_fields=[
                    "session_generation",
                    "report_revision",
                    "delete_epoch",
                    "is_deleted",
                    "report_json",
                    "updated_at",
                ]
            )
            saved = existing

    return {
        "ok": True,
        "slug": locked.slug,
        "generation": locked.generation,
        "reportRevision": saved.report_revision,
        "deleteEpoch": saved.delete_epoch,
        "updatedAt": saved.updated_at.isoformat(),
    }


def soft_delete_session_report_in_transaction(*, slug: str) -> dict[str, Any]:
    """Withdraw report JSON while preserving revision floor and incrementing `delete_epoch`."""
    validated_slug = validate_session_slug(slug)
    with transaction.atomic():
        locked = (
            SyncedSession.objects.select_for_update()
            .filter(slug=validated_slug)
            .first()
        )
        if locked is None:
            raise ValidationError(f"Synced session slug={validated_slug!r} does not exist.")

        existing = (
            SyncedSessionReport.objects.select_for_update()
            .filter(session_id=locked.pk)
            .first()
        )
        if existing is None or existing.session_generation != locked.generation:
            saved = SyncedSessionReport.objects.update_or_create(
                session=locked,
                defaults={
                    "session_generation": locked.generation,
                    "report_revision": 0,
                    "delete_epoch": 1,
                    "is_deleted": True,
                    "report_json": "",
                },
            )[0]
            had_active = False
        else:
            had_active = not existing.is_deleted
            existing.is_deleted = True
            existing.report_json = ""
            existing.delete_epoch = min(existing.delete_epoch + 1, MAX_JS_SAFE_INTEGER)
            existing.save(
                update_fields=[
                    "is_deleted",
                    "report_json",
                    "delete_epoch",
                    "updated_at",
                ]
            )
            saved = existing

    return {
        "slug": locked.slug,
        "hadActiveReport": had_active,
        "reportRevision": saved.report_revision,
        "deleteEpoch": saved.delete_epoch,
    }


def read_active_report_row_for_unlocked_session(
    session: SyncedSession,
) -> SyncedSessionReport | None:
    """Read active report row inside caller's transaction; return None if public, withdrawn, or stale gen."""
    if not session.requires_passcode or session.pk is None:
        return None
    row = SyncedSessionReport.objects.filter(
        session_id=session.pk,
        is_deleted=False,
        session_generation=session.generation,
    ).first()
    if row is None or not row.report_json:
        return None
    return row


def serialize_report_row(
    session: SyncedSession, row: SyncedSessionReport | None
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """Parse stored JSON outside DB lock into `(report_dict, report_meta_dict)`."""
    if row is None:
        return None, None
    try:
        parsed = json.loads(row.report_json)
    except ValueError:
        return None, None
    if not isinstance(parsed, dict):
        return None, None
    return (
        parsed,
        {
            "reportRevision": row.report_revision,
            "updatedAt": row.updated_at.isoformat(),
            "generation": session.generation,
        },
    )
