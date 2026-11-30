#!/usr/bin/env python3
"""为 Repo Guard 选择评审引擎链，保证评审与开发来自不同厂商。

优先级（高到低）：
1. 显式声明：PR 最新提交信息或 PR/Issue 正文**最后一段**（尾注块）中的
   `Repo-Guard-Engine: codex,agy`（提交信息优先，同一来源取最后一次出现）。
   可选 `Repo-Guard-Agy-Model: <slug>`。正文中间的示例行不会被当作声明。
2. 自动推断：从尾注块的 `Co-Authored-By:` 或正文尾注块中的生成标记推断开发方厂商，
   选用不含该厂商的引擎链。Claude 开发且链中含 agy 时，agy 只接受 `gemini-` 模型，
   否则固定为 CROSS_VENDOR_AGY_MODEL。
3. 回退：仓库变量 REPO_GUARD_ENGINE / AGY_MODEL。

所有取值都经过白名单校验，非法声明会被忽略并回退，不会把任意文本传给 action。
输入通过环境变量传入，结果写入 $GITHUB_OUTPUT（engine、agy_model、reason）。
"""

from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass

SUPPORTED_ENGINES = ("api", "claude-code", "codex", "dsh", "agy")

# agy 默认模型是 Claude；Claude 开发时若链中含 agy，必须改用非 Claude 模型才算跨厂商。
CROSS_VENDOR_AGY_MODEL = "gemini-4-carbon-high"

# 开发方厂商 -> 不含该厂商的引擎链
CROSS_VENDOR_CHAINS = {
    "anthropic": ("codex", "agy", "dsh"),
    "openai": ("claude-code", "agy", "dsh"),
    "google": ("claude-code", "codex", "dsh"),
}

# 逐行匹配；字段两侧空白限定在同一行内，不会跨行读到下一行
ENGINE_TRAILER_RE = re.compile(r"^[ \t]*Repo-Guard-Engine[ \t]*:[ \t]*(\S[^\r\n]*?)[ \t\r]*$", re.I)
AGY_MODEL_TRAILER_RE = re.compile(r"^[ \t]*Repo-Guard-Agy-Model[ \t]*:[ \t]*(\S[^\r\n]*?)[ \t\r]*$", re.I)
AGY_MODEL_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
CO_AUTHOR_RE = re.compile(r"^[ \t]*Co-Authored-By[ \t]*:[ \t]*(\S[^\r\n]*?)[ \t\r]*$", re.I)

# 按出现位置判定的厂商关键词（小写匹配）
VENDOR_KEYWORDS = (
    ("anthropic", ("claude", "anthropic")),
    ("openai", ("codex", "openai", "gpt-")),
    ("google", ("gemini", "antigravity", "google")),
)
BODY_VENDOR_MARKERS = (
    ("anthropic", ("generated with [claude code]",)),
    ("openai", ("generated with codex", "generated with [codex]")),
    ("google", ("generated with antigravity", "generated with [antigravity]")),
)


@dataclass(frozen=True)
class Selection:
    engine: str
    agy_model: str
    reason: str


def parse_engine_chain(raw: str) -> tuple[str, ...] | None:
    """解析逗号分隔的引擎链；含不支持的引擎、重复或为空时返回 None。"""
    items = [p.strip().lower() for p in raw.split(",")]
    items = [p for p in items if p]
    if not items or len(set(items)) != len(items):
        return None
    if any(p not in SUPPORTED_ENGINES for p in items):
        return None
    return tuple(items)


def trailer_block(text: str) -> list[str]:
    """返回最后一个非空段落的各行（git 尾注约定），段落以空行分隔。"""
    paragraphs = re.split(r"\n[ \t\r]*\n", (text or "").replace("\r\n", "\n").strip())
    return paragraphs[-1].split("\n") if paragraphs and paragraphs[-1] else []


def _trailer_values(regex: re.Pattern[str], text: str) -> list[str]:
    return [m.group(1) for m in (regex.match(line) for line in trailer_block(text)) if m]


def _last_match(regex: re.Pattern[str], text: str) -> str | None:
    values = _trailer_values(regex, text)
    return values[-1] if values else None


def vendor_from_text(text: str) -> str | None:
    for vendor, words in VENDOR_KEYWORDS:
        lowered = text.lower()
        if any(w in lowered for w in words):
            return vendor
    return None


def infer_author_vendor(commit_message: str, body: str) -> str | None:
    co_authors = _trailer_values(CO_AUTHOR_RE, commit_message)
    vendors = {v for v in (vendor_from_text(c) for c in co_authors) if v}
    if len(vendors) == 1:
        return vendors.pop()
    if len(vendors) > 1:
        return None  # 多厂商合写时无法确定，回退默认
    lowered = "\n".join(trailer_block(body)).lower()
    body_vendors = {v for v, marks in BODY_VENDOR_MARKERS if any(m in lowered for m in marks)}
    return body_vendors.pop() if len(body_vendors) == 1 else None


def _resolve_agy_model(
    chain: tuple[str, ...],
    author_vendor: str | None,
    declared: str | None,
    default_model: str,
) -> tuple[str, str]:
    """返回 (agy_model, 附加说明)。"""
    model = default_model.strip().lower()
    note = ""
    if model and not AGY_MODEL_RE.match(model):
        model = ""
        note = "；忽略格式非法的仓库变量 AGY_MODEL"
    if declared is not None:
        candidate = declared.strip().lower()
        if AGY_MODEL_RE.match(candidate):
            model = candidate
        else:
            note += "；忽略非法的 Repo-Guard-Agy-Model"
    if "agy" in chain and author_vendor == "anthropic" and not model.startswith("gemini-"):
        model = CROSS_VENDOR_AGY_MODEL
        note += f"；开发方为 Claude，agy 改用 {CROSS_VENDOR_AGY_MODEL}"
    return model, note


def select(
    *,
    commit_message: str,
    body: str,
    default_engine: str,
    default_agy_model: str,
) -> Selection:
    declared_agy = _last_match(AGY_MODEL_TRAILER_RE, commit_message) or _last_match(
        AGY_MODEL_TRAILER_RE, body
    )
    author_vendor = infer_author_vendor(commit_message, body)
    warnings = ""

    for source, text in (("提交信息", commit_message), ("正文", body)):
        raw = _last_match(ENGINE_TRAILER_RE, text)
        if raw is None:
            continue
        chain = parse_engine_chain(raw)
        if chain is None:
            warnings += f"；忽略{source}中非法的 Repo-Guard-Engine: {raw[:80]!r}"
            continue
        model, note = _resolve_agy_model(chain, author_vendor, declared_agy, default_agy_model)
        return Selection(",".join(chain), model, f"{source}显式声明 Repo-Guard-Engine{warnings}{note}")

    if author_vendor in CROSS_VENDOR_CHAINS:
        chain = CROSS_VENDOR_CHAINS[author_vendor]
        model, note = _resolve_agy_model(chain, author_vendor, declared_agy, default_agy_model)
        return Selection(
            ",".join(chain), model, f"按开发方厂商 {author_vendor} 选择跨厂商引擎链{warnings}{note}"
        )

    fallback = parse_engine_chain(default_engine or "") or ("api",)
    model, note = _resolve_agy_model(fallback, author_vendor, declared_agy, default_agy_model)
    return Selection(",".join(fallback), model, f"未声明也无法推断开发方，使用仓库默认{warnings}{note}")


def main() -> int:
    env = os.environ
    is_pr = env.get("IS_PR", "").lower() == "true"
    commit_message = env.get("HEAD_COMMIT_MESSAGE", "") if is_pr else ""
    result = select(
        commit_message=commit_message,
        body=env.get("EVENT_BODY", ""),
        default_engine=env.get("DEFAULT_ENGINE", ""),
        default_agy_model=env.get("DEFAULT_AGY_MODEL", ""),
    )
    lines = [f"engine={result.engine}", f"agy_model={result.agy_model}", f"reason={result.reason}"]
    out_path = env.get("GITHUB_OUTPUT")
    if out_path:
        with open(out_path, "a", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
