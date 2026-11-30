#!/usr/bin/env python3
"""为 Repo Guard 选择评审引擎链，保证评审与开发来自不同厂商。

优先级（高到低）：
1. 显式声明：PR 最新提交信息或 PR/Issue 正文**最后一段**（尾注块）中的
   `Repo-Guard-Engine: codex,agy`（提交信息优先，同一来源取最后一次出现）。
   可选 `Repo-Guard-Agy-Model: <slug>`。正文中间的示例行不会被当作声明。
2. 自动推断：从提交尾注块 `Co-Authored-By:` 署名的厂商邮箱域名，或正文中独占一行的生成标记推断开发方厂商，
   选用不含该厂商的引擎链。链中含 agy 时，agy 模型同样排除开发方厂商（见 AGY_ALLOWED_VENDORS）：
   Claude 开发只用 Gemini，Codex 开发不用 OpenAI，Gemini 开发不用 Gemini。
3. 回退：仓库变量 REPO_GUARD_ENGINE / AGY_MODEL。

所有取值都经过白名单校验，非法声明会被忽略并回退，不会把任意文本传给 action。
正文从 $GITHUB_EVENT_PATH 的事件 JSON 读取，提交信息用固定参数调用 git 读取评审树（$REVIEW_TREE）的 HEAD，
用户文本不经环境变量或 shell 传递。结果写入 $GITHUB_OUTPUT（engine、agy_model、reason）。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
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
# 共同作者只按署名邮箱的厂商域名识别，不看姓名（普通人名可能含 Claude、Gemini 等词）
VENDOR_EMAIL_DOMAINS = {
    "anthropic.com": "anthropic",
    "openai.com": "openai",
    "google.com": "google",
}
CO_AUTHOR_EMAIL_RE = re.compile(r"<[^<>@\s]+@([^<>\s]+)>\s*$")
# 正文生成标记：必须独占一行（行首只允许空白和表情符号等非字母数字字符），可出现在正文任意段落，
# 与配置尾注分段也能识别；行内引用的示例文字不算。只用于推断开发方，不会覆盖显式声明。
BODY_VENDOR_MARKER_RE = re.compile(
    r"^[^\w\n]*generated with \[?(claude code|codex|antigravity)\]?(?:\(\S*\))?[ \t\r]*$",
    re.I | re.M,
)
BODY_MARKER_VENDOR = {"claude code": "anthropic", "codex": "openai", "antigravity": "google"}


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


def trailer_block(text: str, *, skip_subject: bool = False) -> list[str]:
    """返回最后一个非空段落的各行（git 尾注约定），段落以空行分隔。

    skip_subject=True 用于提交信息：首段是标题，不算尾注；只有标题的提交没有尾注块。
    PR / Issue 正文允许只有一段的显式声明。
    """
    paragraphs = [p for p in re.split(r"\n[ \t\r]*\n", (text or "").replace("\r\n", "\n").strip()) if p]
    if skip_subject:
        paragraphs = paragraphs[1:]
    return paragraphs[-1].split("\n") if paragraphs else []


def _trailer_values(regex: re.Pattern[str], text: str, *, is_commit: bool) -> list[str]:
    lines = trailer_block(text, skip_subject=is_commit)
    return [m.group(1) for m in (regex.match(line) for line in lines) if m]


def _last_match(regex: re.Pattern[str], text: str, *, is_commit: bool) -> str | None:
    values = _trailer_values(regex, text, is_commit=is_commit)
    return values[-1] if values else None


def vendor_from_co_author(value: str) -> str | None:
    """从 `Name <email>` 署名中按邮箱域名（含子域名）识别厂商。"""
    m = CO_AUTHOR_EMAIL_RE.search(value or "")
    if not m:
        return None
    domain = m.group(1).lower().rstrip(".")
    for vendor_domain, vendor in VENDOR_EMAIL_DOMAINS.items():
        if domain == vendor_domain or domain.endswith("." + vendor_domain):
            return vendor
    return None


# 反引号围栏的信息串不能含反引号（否则是行内代码，不是围栏）；波浪线围栏不限
FENCE_OPEN_RE = re.compile(r"^[ ]{0,3}(?:(`{3,})[^`]*|(~{3,}).*)$")
# 缩进代码块：行首至少 4 个空格或一个制表符
INDENTED_CODE_RE = re.compile(r"^(?: {4}|[ ]{0,3}\t)")
QUOTE_RE = re.compile(r"^[ ]{0,3}>")
PLACEHOLDER = "\x00"


def plain_text(body: str) -> str:
    """把 Markdown 围栏代码块和引用行替换为占位行，只保留正文普通文本。

    缩进代码（行首 4 个空格或制表符）同样跳过。围栏按 CommonMark 规则：记录开栏字符与长度，只有同字符、长度不小于开栏、其后只有空白的行才闭合。
    被跳过的行替换为不会匹配任何规则的占位行（而不是删除或留空），代码块仍是独立的一段：
    正文以代码示例结尾时，最后一段就是这个占位段，前面的普通段落不会被当成尾注块。
    """
    kept: list[str] = []
    fence_char = ""
    fence_len = 0
    in_quote = False
    for line in (body or "").replace("\r\n", "\n").split("\n"):
        if fence_char:
            stripped = line.lstrip(" ")
            run = len(stripped) - len(stripped.lstrip(fence_char))
            if (
                len(line) - len(stripped) <= 3
                and run >= fence_len
                and not stripped[run:].strip(" \t")
            ):
                fence_char, fence_len = "", 0
            kept.append(PLACEHOLDER)
            continue
        m = FENCE_OPEN_RE.match(line)
        if m:
            fence = m.group(1) or m.group(2)
            fence_char, fence_len = fence[0], len(fence)
            kept.append(PLACEHOLDER)
            continue
        if not line.strip():
            in_quote = False
            kept.append(line)
            continue
        if QUOTE_RE.match(line):
            in_quote = True  # 引用段落持续到下一个空行，惰性续行同样属于引用
        skip = in_quote or INDENTED_CODE_RE.match(line)
        kept.append(PLACEHOLDER if skip else line)
    return "\n".join(kept)


def infer_author_vendor(commit_message: str, body: str) -> str | None:
    co_authors = _trailer_values(CO_AUTHOR_RE, commit_message, is_commit=True)
    vendors = {v for v in (vendor_from_co_author(c) for c in co_authors) if v}
    if len(vendors) == 1:
        return vendors.pop()
    if len(vendors) > 1:
        return None  # 多厂商合写时无法确定，回退默认
    body_vendors = {
        BODY_MARKER_VENDOR[m.lower()] for m in BODY_VENDOR_MARKER_RE.findall(plain_text(body))
    }
    return body_vendors.pop() if len(body_vendors) == 1 else None


# agy 模型的厂商：按 slug 前缀判定；空值表示 agy 默认模型（claude-opus-5-5-high，属 Claude）
AGY_MODEL_VENDOR_PREFIXES = (
    ("anthropic", ("claude-",)),
    ("google", ("gemini-",)),
    ("openai", ("gpt-", "codex-", "o1", "o3", "o4")),
)
# 开发方厂商 -> agy 可用的评审模型厂商（Claude 开发按 #90 只用 Gemini），以及不满足时的替换模型
AGY_ALLOWED_VENDORS = {
    "anthropic": ({"google"}, CROSS_VENDOR_AGY_MODEL),
    "openai": ({"google", "anthropic"}, CROSS_VENDOR_AGY_MODEL),
    "google": ({"anthropic", "openai"}, ""),  # 空值即 agy 默认的 Claude 模型
}


def agy_model_vendor(model: str) -> str | None:
    if not model:
        return "anthropic"
    for vendor, prefixes in AGY_MODEL_VENDOR_PREFIXES:
        if model.startswith(prefixes):
            return vendor
    return None


def _resolve_agy_model(
    chain: tuple[str, ...],
    author_vendor: str | None,
    candidates: list[tuple[str, str | None]],
) -> tuple[str, str]:
    """按优先级逐个校验候选来源，取第一个格式合法的值；再按开发方厂商排除同厂商模型。

    返回 (agy_model, 附加说明)。
    """
    model = ""
    note = ""
    for source, raw in candidates:
        if raw is None or not raw.strip():
            continue
        value = raw.strip().lower()
        if AGY_MODEL_RE.match(value):
            model = value
            break
        note += f"；忽略{source}中格式非法的 agy 模型"
    if "agy" in chain and author_vendor in AGY_ALLOWED_VENDORS:
        allowed, replacement = AGY_ALLOWED_VENDORS[author_vendor]
        if agy_model_vendor(model) not in allowed:
            shown = model or "agy 默认模型"
            model = replacement
            note += f"；{shown} 与开发方 {author_vendor} 同厂商或厂商未知，agy 改用 {replacement or 'agy 默认模型'}"
    return model, note


def select(
    *,
    commit_message: str,
    body: str,
    default_engine: str,
    default_agy_model: str,
) -> Selection:
    agy_candidates = [
        ("提交信息", _last_match(AGY_MODEL_TRAILER_RE, commit_message, is_commit=True)),
        ("正文", _last_match(AGY_MODEL_TRAILER_RE, plain_text(body), is_commit=False)),
        ("仓库变量 AGY_MODEL", default_agy_model),
    ]
    author_vendor = infer_author_vendor(commit_message, body)
    warnings = ""

    body_text = plain_text(body)
    for source, text, is_commit in (("提交信息", commit_message, True), ("正文", body_text, False)):
        raw = _last_match(ENGINE_TRAILER_RE, text, is_commit=is_commit)
        if raw is None:
            continue
        chain = parse_engine_chain(raw)
        if chain is None:
            warnings += f"；忽略{source}中非法的 Repo-Guard-Engine: {raw[:80]!r}"
            continue
        model, note = _resolve_agy_model(chain, author_vendor, agy_candidates)
        return Selection(",".join(chain), model, f"{source}显式声明 Repo-Guard-Engine{warnings}{note}")

    if author_vendor in CROSS_VENDOR_CHAINS:
        chain = CROSS_VENDOR_CHAINS[author_vendor]
        model, note = _resolve_agy_model(chain, author_vendor, agy_candidates)
        return Selection(
            ",".join(chain), model, f"按开发方厂商 {author_vendor} 选择跨厂商引擎链{warnings}{note}"
        )

    fallback = parse_engine_chain(default_engine or "") or ("api",)
    model, note = _resolve_agy_model(fallback, author_vendor, agy_candidates)
    return Selection(",".join(fallback), model, f"未声明也无法推断开发方，使用仓库默认{warnings}{note}")


def read_event(path: str | None, event_name: str) -> tuple[bool, str]:
    """从事件 JSON 读取 (是否为 PR, 正文)。文件缺失或格式错误时按非 PR、空正文处理。"""
    try:
        with open(path or "", encoding="utf-8") as fh:
            event = json.load(fh)
    except (OSError, ValueError):
        return False, ""
    if not isinstance(event, dict):
        return False, ""
    pr = event.get("pull_request") if isinstance(event.get("pull_request"), dict) else None
    issue = event.get("issue") if isinstance(event.get("issue"), dict) else None
    is_pr = event_name == "pull_request" or (
        event_name == "issue_comment" and issue is not None and issue.get("pull_request") is not None
    )
    body = (pr or issue or {}).get("body") or ""
    return is_pr, body if isinstance(body, str) else ""


def read_head_commit_message(tree: str) -> str:
    """用固定参数读取评审树 HEAD 的提交信息；失败时返回空串。"""
    try:
        proc = subprocess.run(
            ["git", "-C", tree, "log", "-1", "--format=%B", "HEAD"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return proc.stdout if proc.returncode == 0 else ""


def main() -> int:
    env = os.environ
    is_pr, body = read_event(env.get("GITHUB_EVENT_PATH"), env.get("GITHUB_EVENT_NAME", ""))
    commit_message = read_head_commit_message(env.get("REVIEW_TREE", ".")) if is_pr else ""
    result = select(
        commit_message=commit_message,
        body=body,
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
