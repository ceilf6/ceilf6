#!/usr/bin/env python3
"""为 Repo Guard 选择评审引擎链，保证评审与开发来自不同厂商。

只读取 PR 最新提交信息的 git 尾注块（由 `git interpret-trailers --parse` 按 git 规则解析），
不解析 PR / Issue 正文的 Markdown。
优先级（高到低）：
1. 显式声明：`Repo-Guard-Engine: codex,agy`，可选 `Repo-Guard-Agy-Model: <slug>`（同一键取最后一次出现，
   末次为空视为撤销）。已识别开发方时，链中与开发方同厂商的引擎会被剔除；全部被剔除则按推断处理。
2. 自动推断：按 `Co-Authored-By:` 署名的厂商邮箱域名推断开发方（可多家合写），选用与所有开发方都不同厂商的引擎链。
   链中含 agy 时，agy 模型同样排除开发方厂商（见 AGY_ALLOWED_VENDORS）：
   Claude 开发只用 Gemini，Codex 开发不用 OpenAI，Gemini 开发不用 Gemini。
3. 回退：仓库变量 REPO_GUARD_ENGINE / AGY_MODEL。Issue 事件没有提交，直接回退。

所有取值都经过白名单校验，非法声明会被忽略并回退，不会把任意文本传给 action。
选择器本身由工作流从 PR 基线（base.sha）或默认分支检出，不受被评审改动影响。
是否为 PR 事件由工作流按 GitHub 表达式计算后以 $IS_PR 传入（缺失或非法时失败），
提交信息用固定参数调用 git 读取评审树（$REVIEW_TREE）的 HEAD，
用户文本不经环境变量或 shell 传递。结果写入 $GITHUB_OUTPUT（engine、agy_model、reason）。
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass

SUPPORTED_ENGINES = ("api", "claude-code", "codex", "dsh", "agy")

# agy 默认模型是 Claude；Claude 开发时若链中含 agy，必须改用非 Claude 模型才算跨厂商。
CROSS_VENDOR_AGY_MODEL = "gemini-4-carbon-high"

# 引擎的固定厂商；agy 取决于模型（见 AGY_ALLOWED_VENDORS），dsh 不属于三家开发方厂商。
# api 的后端由仓库变量配置（provider/model/base-url），选择器无法可靠判断其厂商：
# 已识别开发方时一律视为可能同厂商而剔除。
ENGINE_VENDORS = {"claude-code": "anthropic", "codex": "openai"}
UNKNOWN_VENDOR_ENGINES = frozenset({"api"})

# 开发方厂商 -> 不含该厂商的引擎链（统一按 codex -> claude-code -> agy -> dsh 优先级排序）
CROSS_VENDOR_CHAINS = {
    "anthropic": ("codex", "agy", "dsh"),
    "openai": ("claude-code", "agy", "dsh"),
    "google": ("codex", "claude-code", "dsh"),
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
# 开发方厂商 -> agy 可用的评审模型厂商（Claude 开发按 #90 只用 Gemini）；多家合写时取交集
AGY_ALLOWED_VENDORS = {
    "anthropic": {"google"},
    "openai": {"google", "anthropic"},
    "google": {"anthropic", "openai"},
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


class TrailerParseError(RuntimeError):
    """无法用 git 解析提交尾注。"""


def _hermetic_git_env(ceiling: str) -> dict[str, str]:
    """隔离所有 git 配置来源（系统、用户、仓库级 .git/config 与 GIT_* 变量），保证解析结果只取决于提交信息本身。"""
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env["GIT_CONFIG_SYSTEM"] = os.devnull
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    # 在空目录或根目录中运行并禁止向上查找仓库，避免读取任何仓库级配置
    env["GIT_CEILING_DIRECTORIES"] = ceiling
    return env


TRAILER_LINE_RE = re.compile(r"^[A-Za-z0-9-]+[ \t]*:.*")
TRAILER_CONTINUATION_RE = re.compile(r"^[ \t]+\S.*")


def _extract_pure_trailer_last_paragraph(commit_message: str) -> list[str]:
    """提取并校验非标题末段：要求每一行均为合法尾注键或缩进续行，否则返回空列表。"""
    lines = commit_message.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines:
        return []
    blank_idx = -1
    for idx in range(len(lines) - 1, -1, -1):
        if not lines[idx].strip():
            blank_idx = idx
            break
    if blank_idx <= 0 or not any(line.strip() for line in lines[:blank_idx]):
        return []
    para = lines[blank_idx + 1 :]
    if not para or not TRAILER_LINE_RE.match(para[0]):
        return []
    if not all(TRAILER_LINE_RE.match(line) or TRAILER_CONTINUATION_RE.match(line) for line in para[1:]):
        return []
    return para


def trailer_block(commit_message: str) -> list[str]:
    """用 git 自身的规则解析提交尾注块，返回规范化后的 `Key: value` 行。

    先提取并校验非标题末段完全由尾注行与缩进续行组成（封堵混合 `Signed-off-by` 说明末段），
    再仅以固定标题 + 已校验末段喂给 `git interpret-trailers --parse --no-divider`（防止末段为 `Conflicts:` 时
    Git 跳过末段向上抓取前序正文段中的声明）。只读沙盒无法创建临时目录时自动回退根目录执行。
    """
    if not (commit_message or "").strip():
        return []
    para = _extract_pure_trailer_last_paragraph(commit_message)
    if not para:
        return []
    isolated_input = "subject\n\n" + "\n".join(para) + "\n"

    def _run_git(cwd: str, ceiling: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", "interpret-trailers", "--parse", "--no-divider"],
            input=isolated_input,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=cwd,
            env=_hermetic_git_env(ceiling),
            timeout=30,
            check=False,
        )

    tmp_ctx: tempfile.TemporaryDirectory[str] | None = None
    try:
        tmp_ctx = tempfile.TemporaryDirectory()
    except OSError:
        # Python 在只读沙盒中扫描全部候选临时目录失败时抛 FileNotFoundError（OSError 子类）
        tmp_ctx = None

    try:
        if tmp_ctx is not None:
            with tmp_ctx as tmp:
                proc = _run_git(tmp, os.path.dirname(tmp))
        else:
            root_dir = os.path.abspath(os.sep)
            proc = _run_git(root_dir, root_dir)
    except (OSError, subprocess.SubprocessError) as exc:
        raise TrailerParseError(f"git interpret-trailers 执行失败: {exc}") from exc
    if proc.returncode != 0:
        raise TrailerParseError(
            f"git interpret-trailers 退出码 {proc.returncode}: {proc.stderr.strip()[:300]}"
        )
    return [line for line in proc.stdout.split("\n") if line.strip()]


def trailer_values(regex: re.Pattern[str], trailers: list[str]) -> list[str]:
    return [m.group(1) for m in (regex.match(line) for line in trailers) if m]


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


def infer_author_vendors(trailers: list[str]) -> frozenset[str]:
    """返回尾注块中全部已识别的开发方厂商（可能为空，也可能有多家合写）。"""
    return frozenset(
        v for v in (vendor_from_co_author(c) for c in trailer_values(CO_AUTHOR_RE, trailers)) if v
    )


def cross_vendor_chain(authors: frozenset[str]) -> tuple[str, ...]:
    """各开发方跨厂商链的交集，保持优先顺序；多家合写时只留下与所有开发方都不同厂商的引擎。"""
    order = ("codex", "claude-code", "agy", "dsh")
    return tuple(e for e in order if all(e in CROSS_VENDOR_CHAINS[v] for v in authors))


def agy_allowed_vendors(authors: frozenset[str]) -> set[str] | None:
    """agy 模型允许的厂商集合；无开发方约束时返回 None。"""
    if not authors:
        return None
    allowed = {"anthropic", "openai", "google"}
    for v in authors:
        allowed &= AGY_ALLOWED_VENDORS[v]
    return allowed


def agy_fallback_model(allowed: set[str]) -> str | None:
    """候选都不满足时的替代模型：agy 默认模型（Claude）允许时用默认，否则用 Gemini；都不允许时 agy 不可用。"""
    if "anthropic" in allowed:
        return ""
    if "google" in allowed:
        return CROSS_VENDOR_AGY_MODEL
    return None


def agy_model_vendor(model: str) -> str | None:
    if not model:
        return "anthropic"
    for vendor, prefixes in AGY_MODEL_VENDOR_PREFIXES:
        if model.startswith(prefixes):
            return vendor
    return None


def _resolve_agy_model(
    chain: tuple[str, ...],
    authors: frozenset[str],
    candidates: list[tuple[str, str | None]],
) -> tuple[str | None, str]:
    """按优先级逐个校验候选来源（格式，以及链中含 agy 时的厂商约束），取第一个同时满足的值。

    全部不满足时用允许的替代模型。返回 (agy_model, 附加说明)；agy_model 为 None 表示没有可用的
    跨厂商模型，调用方应从链中去掉 agy。
    """
    allowed = agy_allowed_vendors(authors) if "agy" in chain else None
    who = "、".join(sorted(authors))
    note = ""
    for source, raw in candidates:
        if raw is None or not raw.strip():
            continue
        value = raw.strip().lower()
        if not AGY_MODEL_RE.match(value):
            note += f"；忽略{source}中格式非法的 agy 模型"
            continue
        if allowed is not None and agy_model_vendor(value) not in allowed:
            note += f"；{source}的 agy 模型 {value} 与开发方 {who} 同厂商或厂商未知，跳过"
            continue
        return value, note
    if allowed is None:
        return "", note
    fallback = agy_fallback_model(allowed)
    if fallback is None:
        return None, note + f"；agy 没有与开发方 {who} 都不同厂商的模型"
    if agy_model_vendor("") not in allowed:
        note += f"；agy 改用 {fallback or 'agy 默认模型'}"
    return fallback, note


def _finalize(chain: tuple[str, ...], authors, candidates, reason: str) -> Selection | None:
    model, note = _resolve_agy_model(chain, authors, candidates)
    if model is None:
        chain = tuple(e for e in chain if e != "agy")
        if not chain:
            return None
        model = ""
    return Selection(",".join(chain), model, reason + note)


def select(*, commit_message: str, default_engine: str, default_agy_model: str) -> Selection:
    trailers = trailer_block(commit_message)  # 每次选择只解析一次
    agy_candidates = [
        ("提交信息", _last(trailer_values(AGY_MODEL_TRAILER_RE, trailers))),
        ("仓库变量 AGY_MODEL", default_agy_model),
    ]
    authors = infer_author_vendors(trailers)
    who = "、".join(sorted(authors))
    warnings = ""

    raw = _last(trailer_values(ENGINE_TRAILER_RE, trailers))
    if raw is not None:
        chain = parse_engine_chain(raw)
        if chain is None:
            # 只记录固定原因，不回显原文：stdout 会被 runner 解析，原文可能被当作工作流命令
            warnings = "；已忽略非法的 Repo-Guard-Engine 声明"
        else:
            kept = tuple(
                e for e in chain
                if ENGINE_VENDORS.get(e) not in authors and not (authors and e in UNKNOWN_VENDOR_ENGINES)
            )
            dropped = [e for e in chain if e not in kept]
            note = f"；剔除与开发方 {who} 同厂商或厂商无法判断的引擎 {','.join(dropped)}" if dropped else ""
            if not kept:
                warnings = f"；显式声明的引擎都与开发方 {who} 同厂商或厂商无法判断，已忽略"
            else:
                result = _finalize(kept, authors, agy_candidates, f"提交信息显式声明 Repo-Guard-Engine{note}")
                if result is not None:
                    return result
                # kept 只剩 agy，且 agy 没有与所有开发方都不同厂商的模型
                warnings = f"；显式声明剔除同厂商引擎后只剩 agy，但 agy 没有与开发方 {who} 都不同厂商的模型，已忽略"

    if authors:
        result = _finalize(
            cross_vendor_chain(authors), authors, agy_candidates,
            f"按开发方厂商 {who} 选择跨厂商引擎链{warnings}",
        )
        if result is not None:
            return result

    fallback = parse_engine_chain(default_engine or "") or ("api",)
    model, note = _resolve_agy_model(fallback, frozenset(), agy_candidates)
    return Selection(",".join(fallback), model or "", f"未声明也无法推断开发方，使用仓库默认{warnings}{note}")


def parse_is_pr(raw: str | None) -> bool:
    """解析工作流传入的 IS_PR（由 GitHub 表达式计算的布尔值）；缺失或非法时抛出 ValueError。"""
    value = (raw or "").strip().lower()
    if value not in ("true", "false"):
        raise ValueError(f"IS_PR 必须是 true 或 false，实际为 {value[:20]!r}")
    return value == "true"


class CommitReadError(RuntimeError):
    """PR 事件下无法读取评审树 HEAD 的提交信息。"""


HEAD_SHA_RE = re.compile(r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$")


def read_head_commit(tree: str) -> tuple[str, str]:
    """一次读取评审树 HEAD 的 (SHA, 提交信息)；git 异常、非零退出或输出异常时抛出 CommitReadError。

    清除全部 GIT_* 变量（含 GIT_DIR / GIT_WORK_TREE 等仓库定位变量），只按 -C 指定的评审树定位仓库；
    固定 UTF-8 输出、关闭签名展示，并隔离用户与系统级配置，避免 i18n.logOutputEncoding、
    log.showSignature 等配置改变输出导致漏读尾注（仓库本身的配置由可信的检出步骤生成）。
    同一次读取得到的 SHA 作为输出供新鲜度检查使用，保证两者指向同一提交。
    """
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env["GIT_CONFIG_GLOBAL"] = os.devnull
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    try:
        proc = subprocess.run(
            ["git", "-C", tree, "log", "-1", "--encoding=UTF-8", "--no-show-signature", "--format=%H%x00%B", "HEAD"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise CommitReadError(f"读取 {tree} 的 HEAD 提交失败: {exc}") from exc
    if proc.returncode != 0:
        raise CommitReadError(f"读取 {tree} 的 HEAD 提交失败（git 退出码 {proc.returncode}）: {proc.stderr.strip()[:300]}")
    sha, sep, message = proc.stdout.partition("\x00")
    sha = sha.strip()
    if not sep or not HEAD_SHA_RE.match(sha):
        raise CommitReadError(f"读取 {tree} 的 HEAD 提交失败：输出格式异常")
    return sha, message


def main() -> int:
    env = os.environ
    try:
        is_pr = parse_is_pr(env.get("IS_PR"))
    except ValueError as exc:
        # 无法判定事件归属时不能静默回退到可能同厂商的默认链
        print(f"::error::{exc}", file=sys.stderr)
        return 1
    commit_message = ""
    head_sha = ""
    if is_pr:
        try:
            head_sha, commit_message = read_head_commit(env.get("REVIEW_TREE", "."))
        except CommitReadError as exc:
            # PR 事件读不到提交时不能静默回退到可能同厂商的默认链，直接让选择步骤失败
            print(f"::error::{exc}", file=sys.stderr)
            return 1
    try:
        result = select(
            commit_message=commit_message,
            default_engine=env.get("DEFAULT_ENGINE", ""),
            default_agy_model=env.get("DEFAULT_AGY_MODEL", ""),
        )
    except TrailerParseError as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1
    lines = [
        f"engine={result.engine}",
        f"agy_model={result.agy_model}",
        f"head_sha={head_sha}",
        f"reason={result.reason}",
    ]
    out_path = env.get("GITHUB_OUTPUT")
    if out_path:
        with open(out_path, "a", encoding="utf-8") as fh:
            fh.write("\n".join(lines) + "\n")
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
