#!/usr/bin/env python3
"""为 Repo Guard 选择评审引擎链，保证评审与开发来自不同厂商。

只读取 PR 最新提交信息的 git 尾注块（标题之后的最后一段），不解析 PR / Issue 正文的 Markdown。
优先级（高到低）：
1. 显式声明：`Repo-Guard-Engine: codex,agy`，可选 `Repo-Guard-Agy-Model: <slug>`（同一键取最后一次出现，
   末次为空视为撤销）。已识别开发方时，链中与开发方同厂商的引擎会被剔除；全部被剔除则按推断处理。
2. 自动推断：按 `Co-Authored-By:` 署名的厂商邮箱域名推断开发方，选用不含该厂商的引擎链。
   链中含 agy 时，agy 模型同样排除开发方厂商（见 AGY_ALLOWED_VENDORS）：
   Claude 开发只用 Gemini，Codex 开发不用 OpenAI，Gemini 开发不用 Gemini。
3. 回退：仓库变量 REPO_GUARD_ENGINE / AGY_MODEL。Issue 事件没有提交，直接回退。

所有取值都经过白名单校验，非法声明会被忽略并回退，不会把任意文本传给 action。
选择器本身由工作流从 PR 基线（base.sha）或默认分支检出，不受被评审改动影响。
事件类型从 $GITHUB_EVENT_PATH 的事件 JSON 判定，提交信息用固定参数调用 git 读取评审树（$REVIEW_TREE）的 HEAD，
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

# 引擎的固定厂商；agy 取决于模型（见 AGY_ALLOWED_VENDORS），api/dsh 不属于三家开发方厂商
ENGINE_VENDORS = {"claude-code": "anthropic", "codex": "openai"}

# 开发方厂商 -> 不含该厂商的引擎链
CROSS_VENDOR_CHAINS = {
    "anthropic": ("codex", "agy", "dsh"),
    "openai": ("claude-code", "agy", "dsh"),
    "google": ("claude-code", "codex", "dsh"),
}

# 尾注行：键在行首，字段两侧空白限定在同一行内
# 声明允许空值：同一键以最后一次出现为准，末次为空即视为撤销（非法），回退到下一优先级
ENGINE_TRAILER_RE = re.compile(r"^Repo-Guard-Engine[ \t]*:[ \t]*([^\r\n]*?)[ \t\r]*$", re.I)
AGY_MODEL_TRAILER_RE = re.compile(r"^Repo-Guard-Agy-Model[ \t]*:[ \t]*([^\r\n]*?)[ \t\r]*$", re.I)
CO_AUTHOR_RE = re.compile(r"^Co-Authored-By[ \t]*:[ \t]*(\S[^\r\n]*?)[ \t\r]*$", re.I)
AGY_MODEL_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")

# 共同作者只按署名邮箱的厂商域名识别，不看姓名（普通人名可能含 Claude、Gemini 等词）
VENDOR_EMAIL_DOMAINS = {
    "anthropic.com": "anthropic",
    "openai.com": "openai",
    "google.com": "google",
}
CO_AUTHOR_EMAIL_RE = re.compile(r"<[^<>@\s]+@([^<>\s]+)>\s*$")

# agy 模型的厂商：按 slug 前缀判定；空值表示 agy 默认模型（claude-opus-5-5-high，属 Claude）
AGY_MODEL_VENDOR_PREFIXES = (
    ("anthropic", ("claude-",)),
    ("google", ("gemini-",)),
    ("openai", ("gpt-", "codex-", "o1", "o3", "o4")),
)
# 开发方厂商 -> agy 可用的评审模型厂商（Claude 开发按 #90 只用 Gemini），以及不满足时的替换模型
AGY_ALLOWED_VENDORS = {
    "anthropic": ({"google"}, CROSS_VENDOR_AGY_MODEL),
    "openai": ({"google", "anthropic"}, ""),  # agy 默认的 Claude 模型已满足跨厂商
    "google": ({"anthropic", "openai"}, ""),  # 空值即 agy 默认的 Claude 模型
}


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


def trailer_block(commit_message: str) -> list[str]:
    """返回提交信息的尾注块：标题之后的最后一个非空段落；只有标题的提交没有尾注块。"""
    text = (commit_message or "").replace("\r\n", "\n").strip()
    paragraphs = [p for p in re.split(r"\n[ \t]*\n", text) if p.strip()]
    return paragraphs[-1].split("\n") if len(paragraphs) > 1 else []


def trailer_values(regex: re.Pattern[str], commit_message: str) -> list[str]:
    return [m.group(1) for m in (regex.match(line) for line in trailer_block(commit_message)) if m]


def _last(values: list[str]) -> str | None:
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


def infer_author_vendor(commit_message: str) -> str | None:
    vendors = {
        v for v in (vendor_from_co_author(c) for c in trailer_values(CO_AUTHOR_RE, commit_message)) if v
    }
    return vendors.pop() if len(vendors) == 1 else None  # 多厂商合写或无法识别时回退默认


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
    """按优先级逐个校验候选来源（格式，以及链中含 agy 时的厂商约束），取第一个同时满足的值。

    全部不满足时：有厂商约束则用替代模型，否则为空（agy 默认模型）。返回 (agy_model, 附加说明)。
    """
    constraint = AGY_ALLOWED_VENDORS.get(author_vendor) if "agy" in chain else None
    note = ""
    for source, raw in candidates:
        if raw is None or not raw.strip():
            continue
        value = raw.strip().lower()
        if not AGY_MODEL_RE.match(value):
            note += f"；忽略{source}中格式非法的 agy 模型"
            continue
        if constraint and agy_model_vendor(value) not in constraint[0]:
            note += f"；{source}的 agy 模型 {value} 与开发方 {author_vendor} 同厂商或厂商未知，跳过"
            continue
        return value, note
    if constraint:
        allowed, replacement = constraint
        if agy_model_vendor("") not in allowed:
            note += f"；agy 改用 {replacement or 'agy 默认模型'}"
            return replacement, note
    return "", note


def select(*, commit_message: str, default_engine: str, default_agy_model: str) -> Selection:
    agy_candidates = [
        ("提交信息", _last(trailer_values(AGY_MODEL_TRAILER_RE, commit_message))),
        ("仓库变量 AGY_MODEL", default_agy_model),
    ]
    author_vendor = infer_author_vendor(commit_message)
    warnings = ""

    raw = _last(trailer_values(ENGINE_TRAILER_RE, commit_message))
    if raw is not None:
        chain = parse_engine_chain(raw)
        if chain is None:
            # 只记录固定原因，不回显原文：stdout 会被 runner 解析，原文可能被当作工作流命令
            warnings = "；已忽略非法的 Repo-Guard-Engine 声明"
        else:
            kept = tuple(e for e in chain if author_vendor is None or ENGINE_VENDORS.get(e) != author_vendor)
            dropped = [e for e in chain if e not in kept]
            if kept:
                note = f"；剔除与开发方 {author_vendor} 同厂商的引擎 {','.join(dropped)}" if dropped else ""
                model, agy_note = _resolve_agy_model(kept, author_vendor, agy_candidates)
                return Selection(",".join(kept), model, f"提交信息显式声明 Repo-Guard-Engine{note}{agy_note}")
            warnings = f"；显式声明的引擎 {','.join(dropped)} 全部与开发方 {author_vendor} 同厂商，已忽略"

    if author_vendor in CROSS_VENDOR_CHAINS:
        chain = CROSS_VENDOR_CHAINS[author_vendor]
        model, note = _resolve_agy_model(chain, author_vendor, agy_candidates)
        return Selection(
            ",".join(chain), model, f"按开发方厂商 {author_vendor} 选择跨厂商引擎链{warnings}{note}"
        )

    fallback = parse_engine_chain(default_engine or "") or ("api",)
    model, note = _resolve_agy_model(fallback, author_vendor, agy_candidates)
    return Selection(",".join(fallback), model, f"未声明也无法推断开发方，使用仓库默认{warnings}{note}")


def read_is_pr(path: str | None, event_name: str) -> bool:
    """从事件 JSON 判定是否为 PR 事件。文件缺失或格式错误时按非 PR 处理。"""
    if event_name == "pull_request":
        return True
    if event_name != "issue_comment":
        return False
    try:
        with open(path or "", encoding="utf-8") as fh:
            event = json.load(fh)
    except (OSError, ValueError):
        return False
    issue = event.get("issue") if isinstance(event, dict) else None
    return isinstance(issue, dict) and issue.get("pull_request") is not None


class CommitReadError(RuntimeError):
    """PR 事件下无法读取评审树 HEAD 的提交信息。"""


def read_head_commit_message(tree: str) -> str:
    """用固定参数读取评审树 HEAD 的提交信息；git 异常或非零退出时抛出 CommitReadError。"""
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
    except (OSError, subprocess.SubprocessError) as exc:
        raise CommitReadError(f"读取 {tree} 的 HEAD 提交失败: {exc}") from exc
    if proc.returncode != 0:
        raise CommitReadError(f"读取 {tree} 的 HEAD 提交失败（git 退出码 {proc.returncode}）: {proc.stderr.strip()[:300]}")
    return proc.stdout


def main() -> int:
    env = os.environ
    is_pr = read_is_pr(env.get("GITHUB_EVENT_PATH"), env.get("GITHUB_EVENT_NAME", ""))
    commit_message = ""
    if is_pr:
        try:
            commit_message = read_head_commit_message(env.get("REVIEW_TREE", "."))
        except CommitReadError as exc:
            # PR 事件读不到提交时不能静默回退到可能同厂商的默认链，直接让选择步骤失败
            print(f"::error::{exc}", file=sys.stderr)
            return 1
    result = select(
        commit_message=commit_message,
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
