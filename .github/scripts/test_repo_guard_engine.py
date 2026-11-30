import io
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

import repo_guard_engine as rge

CLAUDE_COMMIT = "feat: x\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n"
CODEX_COMMIT = "fix: y\n\nCo-Authored-By: Codex <noreply@openai.com>\n"
GEMINI_COMMIT = "fix: z\n\nCo-Authored-By: Gemini Carbon <noreply@google.com>\n"
DEFAULTS = dict(default_engine="claude-code,codex,dsh", default_agy_model="")


class SelectTests(unittest.TestCase):
    def test_claude_author_gets_cross_vendor_chain_and_gemini_agy(self):
        r = rge.select(commit_message=CLAUDE_COMMIT, body="", **DEFAULTS)
        self.assertEqual(r.engine, "codex,agy,dsh")
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)
        self.assertIn("anthropic", r.reason)

    def test_codex_and_gemini_authors_exclude_their_own_vendor(self):
        self.assertEqual(
            rge.select(commit_message=CODEX_COMMIT, body="", **DEFAULTS).engine,
            "claude-code,agy,dsh",
        )
        self.assertEqual(
            rge.select(commit_message=GEMINI_COMMIT, body="", **DEFAULTS).engine,
            "claude-code,codex,dsh",
        )

    def test_explicit_commit_trailer_wins_over_inference(self):
        msg = CLAUDE_COMMIT + "Repo-Guard-Engine: agy, dsh\n"
        r = rge.select(commit_message=msg, body="Repo-Guard-Engine: codex", **DEFAULTS)
        self.assertEqual(r.engine, "agy,dsh")
        self.assertIn("提交信息", r.reason)
        # Claude 开发且链中有 agy：agy 仍强制改用非 Claude 模型
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_body_trailer_used_when_commit_has_none(self):
        r = rge.select(commit_message="chore: a\n", body="说明\n\nRepo-Guard-Engine: codex\n", **DEFAULTS)
        self.assertEqual(r.engine, "codex")
        self.assertIn("正文", r.reason)

    def test_last_trailer_in_same_source_wins(self):
        msg = "x\n\nRepo-Guard-Engine: codex\nRepo-Guard-Engine: dsh\n"
        self.assertEqual(rge.select(commit_message=msg, body="", **DEFAULTS).engine, "dsh")

    def test_invalid_declaration_is_ignored_and_falls_back_to_inference(self):
        for bad in ("codex,rm -rf /", "codex,codex", "  ,  ", "gpt"):
            msg = CLAUDE_COMMIT + f"Repo-Guard-Engine: {bad}\n"
            r = rge.select(commit_message=msg, body="", **DEFAULTS)
            self.assertEqual(r.engine, "codex,agy,dsh", bad)
            self.assertIn("忽略", r.reason)

    def test_unknown_author_falls_back_to_repo_default(self):
        r = rge.select(commit_message="docs: a\n", body="", **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,codex,dsh")
        self.assertEqual(r.agy_model, "")

    def test_invalid_repo_default_falls_back_to_api(self):
        r = rge.select(commit_message="", body="", default_engine="bogus", default_agy_model="")
        self.assertEqual(r.engine, "api")

    def test_mixed_vendor_coauthors_are_ambiguous(self):
        msg = CLAUDE_COMMIT + "Co-Authored-By: Codex <noreply@openai.com>\n"
        r = rge.select(commit_message=msg, body="", **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,codex,dsh")

    def test_body_generation_marker_infers_vendor(self):
        body = "改动\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n"
        r = rge.select(commit_message="", body=body, **DEFAULTS)
        self.assertEqual(r.engine, "codex,agy,dsh")

    def test_agy_model_trailer_validated(self):
        ok = rge.select(
            commit_message=CODEX_COMMIT + "Repo-Guard-Agy-Model: gemini-4-carbon-high\n", body="", **DEFAULTS
        )
        self.assertEqual(ok.agy_model, "gemini-4-carbon-high")
        bad = rge.select(
            commit_message=CODEX_COMMIT + "Repo-Guard-Agy-Model: $(whoami)\n", body="", **DEFAULTS
        )
        self.assertEqual(bad.agy_model, "")
        self.assertIn("格式非法", bad.reason)

    def test_explicit_claude_agy_model_overridden_for_claude_author(self):
        msg = CLAUDE_COMMIT + "Repo-Guard-Agy-Model: claude-opus-5-5-high\n"
        r = rge.select(commit_message=msg, body="", **DEFAULTS)
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)


class TrailerBlockTests(unittest.TestCase):
    def test_example_in_middle_of_body_is_not_a_declaration(self):
        body = "用法示例：\n\nRepo-Guard-Engine: claude-code\n\n其他说明。\n"
        r = rge.select(commit_message=CODEX_COMMIT, body=body, **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,agy,dsh")  # 来自推断，不是示例
        self.assertNotIn("显式声明", r.reason)

    def test_declaration_in_commit_subject_area_is_ignored(self):
        msg = "ci: 支持 Repo-Guard-Engine: codex 尾注\n\nRepo-Guard-Engine: agy\n\nCo-Authored-By: Codex <noreply@openai.com>\n"
        r = rge.select(commit_message=msg, body="", **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,agy,dsh")

    def test_empty_declaration_does_not_read_next_line(self):
        msg = "x\n\nRepo-Guard-Engine:\ncodex\nCo-Authored-By: Codex <noreply@openai.com>\n"
        r = rge.select(commit_message=msg, body="", **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,agy,dsh")
        self.assertNotIn("显式声明", r.reason)

    def test_subject_only_commit_has_no_trailer_block(self):
        r = rge.select(commit_message="Repo-Guard-Engine: dsh\n", body="", default_engine="codex", default_agy_model="")
        self.assertEqual(r.engine, "codex")
        self.assertNotIn("显式声明", r.reason)
        # 正文仍支持只有一段的显式声明
        r2 = rge.select(commit_message="", body="Repo-Guard-Engine: dsh", default_engine="codex", default_agy_model="")
        self.assertEqual(r2.engine, "dsh")

    def test_crlf_trailer_block(self):
        msg = "x\r\n\r\nRepo-Guard-Engine: dsh\r\n"
        self.assertEqual(rge.select(commit_message=msg, body="", **DEFAULTS).engine, "dsh")


class BodyMarkerTests(unittest.TestCase):
    MARKER = "🤖 Generated with [Claude Code](https://claude.com/claude-code)"

    def test_marker_separate_from_declaration_still_infers_vendor(self):
        body = f"改动说明\n\n{self.MARKER}\n\nRepo-Guard-Engine: agy\n"
        r = rge.select(commit_message="", body=body, **DEFAULTS)
        self.assertEqual(r.engine, "agy")
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_inline_marker_text_is_not_a_marker(self):
        body = "文档里提到 Generated with [Claude Code] 这类标记。\n"
        r = rge.select(commit_message="", body=body, **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,codex,dsh")

    def test_conflicting_markers_are_ambiguous(self):
        body = f"{self.MARKER}\n\nGenerated with Codex\n"
        r = rge.select(commit_message="", body=body, **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,codex,dsh")

class CoAuthorIdentityTests(unittest.TestCase):
    def test_human_name_containing_vendor_word_is_ignored(self):
        msg = "fix: a\n\nCo-Authored-By: Claude Martin <claude.martin@example.org>\nCo-Authored-By: Codex <noreply@openai.com>\n"
        r = rge.select(commit_message=msg, body="", **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,agy,dsh")

    def test_vendor_identified_by_email_domain_only(self):
        self.assertEqual(rge.vendor_from_co_author("Gemini Fan <g@example.com>"), None)
        self.assertEqual(rge.vendor_from_co_author("Bot <noreply@anthropic.com>"), "anthropic")
        self.assertEqual(rge.vendor_from_co_author("Bot <x@mail.openai.com>"), "openai")
        self.assertEqual(rge.vendor_from_co_author("Bot <x@notopenai.com>"), None)
        self.assertEqual(rge.vendor_from_co_author("no email"), None)

    def test_real_multi_vendor_coauthors_still_ambiguous(self):
        msg = CLAUDE_COMMIT + "Co-Authored-By: Codex <noreply@openai.com>\n"
        self.assertEqual(rge.select(commit_message=msg, body="", **DEFAULTS).engine, "claude-code,codex,dsh")

class AgyModelTests(unittest.TestCase):
    def test_claude_author_forces_gemini_for_non_gemini_slugs(self):
        for slug in ("gpt-6.2-astra", "claude-opus-5-5-high", "deepseek-v4"):
            msg = CLAUDE_COMMIT + f"Repo-Guard-Agy-Model: {slug}\n"
            r = rge.select(commit_message=msg, body="", **DEFAULTS)
            self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL, slug)
        r = rge.select(
            commit_message=CLAUDE_COMMIT, body="", default_engine="", default_agy_model="gpt-6.2-astra"
        )
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_claude_author_keeps_declared_gemini_model(self):
        msg = CLAUDE_COMMIT + "Repo-Guard-Agy-Model: gemini-5-pro\n"
        self.assertEqual(rge.select(commit_message=msg, body="", **DEFAULTS).agy_model, "gemini-5-pro")

    def test_invalid_repo_variable_model_is_dropped(self):
        r = rge.select(
            commit_message=CODEX_COMMIT, body="", default_engine="", default_agy_model="bad model;rm"
        )
        self.assertEqual(r.agy_model, "")
        self.assertIn("AGY_MODEL", r.reason)


class AgyVendorExclusionTests(unittest.TestCase):
    def test_codex_author_never_reviewed_by_openai_agy_model(self):
        r = rge.select(commit_message=CODEX_COMMIT, body="", default_engine="", default_agy_model="gpt-6.2-astra")
        self.assertEqual(r.engine, "claude-code,agy,dsh")
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)
        declared = rge.select(
            commit_message=CODEX_COMMIT + "Repo-Guard-Agy-Model: codex-mini\n", body="", **DEFAULTS
        )
        self.assertEqual(declared.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_codex_author_keeps_cross_vendor_agy_models(self):
        self.assertEqual(rge.select(commit_message=CODEX_COMMIT, body="", **DEFAULTS).agy_model, "")
        r = rge.select(commit_message=CODEX_COMMIT, body="", default_engine="", default_agy_model="claude-opus-5-5-high")
        self.assertEqual(r.agy_model, "claude-opus-5-5-high")

    def test_gemini_author_with_explicit_agy_chain_drops_gemini_model(self):
        msg = GEMINI_COMMIT + "Repo-Guard-Engine: agy\n"
        r = rge.select(commit_message=msg, body="", default_engine="", default_agy_model="gemini-4-carbon-high")
        self.assertEqual(r.engine, "agy")
        self.assertEqual(r.agy_model, "")  # agy 默认的 Claude 模型

    def test_unknown_vendor_model_is_replaced_for_known_author(self):
        r = rge.select(commit_message=CODEX_COMMIT, body="", default_engine="", default_agy_model="deepseek-v4")
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_invalid_commit_model_does_not_mask_valid_body_model(self):
        msg = CODEX_COMMIT + "Repo-Guard-Agy-Model: $(id)\n"
        r = rge.select(commit_message=msg, body="x\n\nRepo-Guard-Agy-Model: claude-opus-5-5\n", **DEFAULTS)
        self.assertEqual(r.agy_model, "claude-opus-5-5")
        self.assertIn("提交信息中格式非法", r.reason)


class PlainTextTests(unittest.TestCase):
    def test_quote_and_fenced_code_markers_are_ignored(self):
        for body in (
            "> Generated with Codex\n",
            "说明\n\n```\nGenerated with Codex\n```\n",
            "~~~md\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n~~~\n",
        ):
            r = rge.select(commit_message="", body=body, **DEFAULTS)
            self.assertEqual(r.engine, "claude-code,codex,dsh", body)

    def test_longer_fence_not_closed_by_shorter_or_suffixed_lines(self):
        body = "````\n```\n```js\nGenerated with Codex\n````\n"
        r = rge.select(commit_message="", body=body, **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,codex,dsh")

    def test_declaration_inside_trailing_fence_is_ignored(self):
        for body in (
            "示例：\n\n```\nRepo-Guard-Engine: dsh\nRepo-Guard-Agy-Model: gemini-x\n```\n",
            "示例：\n```\nRepo-Guard-Engine: dsh\n```",
        ):
            r = rge.select(commit_message="", body=body, **DEFAULTS)
            self.assertEqual(r.engine, "claude-code,codex,dsh", body)
            self.assertEqual(r.agy_model, "", body)

    def test_paragraph_before_removed_fence_is_not_a_trailer_block(self):
        body = "Repo-Guard-Engine: dsh\n\n```\ncode\n```\n"
        r = rge.select(commit_message="", body=body, **DEFAULTS)
        self.assertEqual(r.engine, "claude-code,codex,dsh")

    def test_paragraph_before_trailing_quote_is_not_a_trailer_block(self):
        body = "Repo-Guard-Engine: dsh\n\n> 引用\n"
        self.assertEqual(rge.select(commit_message="", body=body, **DEFAULTS).engine, "claude-code,codex,dsh")

    def test_indented_code_declaration_and_marker_are_ignored(self):
        for body in ("示例：\n\n    Repo-Guard-Engine: dsh\n", "示例：\n\n\tGenerated with Codex\n"):
            r = rge.select(commit_message="", body=body, **DEFAULTS)
            self.assertEqual(r.engine, "claude-code,codex,dsh", body)

    def test_inline_triple_backtick_code_does_not_open_fence(self):
        body = "```inline``` 是行内代码\n\nRepo-Guard-Engine: dsh\n"
        self.assertEqual(rge.select(commit_message="", body=body, **DEFAULTS).engine, "dsh")

    def test_up_to_three_space_indent_still_counts(self):
        body = "说明\n\n   Repo-Guard-Engine: dsh\n"
        self.assertEqual(rge.select(commit_message="", body=body, **DEFAULTS).engine, "dsh")

    def test_quote_lazy_continuation_is_ignored(self):
        body = "> 示例：\nGenerated with Codex\n"
        self.assertEqual(rge.select(commit_message="", body=body, **DEFAULTS).engine, "claude-code,codex,dsh")

    def test_marker_after_blank_line_following_quote_counts(self):
        body = "> 引用\n\nGenerated with Codex\n"
        self.assertEqual(rge.select(commit_message="", body=body, **DEFAULTS).engine, "claude-code,agy,dsh")

    def test_declaration_after_fence_still_counts(self):
        body = "```\nRepo-Guard-Engine: dsh\n```\n\nRepo-Guard-Engine: codex\n"
        self.assertEqual(rge.select(commit_message="", body=body, **DEFAULTS).engine, "codex")

    def test_marker_after_closed_fence_still_counts(self):
        body = "```\nGenerated with Codex\n```\n\nGenerated with Codex\n"
        self.assertEqual(rge.select(commit_message="", body=body, **DEFAULTS).engine, "claude-code,agy,dsh")


def _git(cwd, *args):
    subprocess.run(["git", "-C", cwd, *args], check=True, capture_output=True)


class MainTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.tree = os.path.join(self.tmp.name, "pr")
        os.makedirs(self.tree)
        _git(self.tree, "init", "-q")
        _git(self.tree, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
             "commit", "-q", "--allow-empty", "-m", CLAUDE_COMMIT)

    def _run(self, event_name, event, extra_env=None):
        event_path = os.path.join(self.tmp.name, "event.json")
        with open(event_path, "w", encoding="utf-8") as fh:
            json.dump(event, fh, ensure_ascii=False)
        out_path = os.path.join(self.tmp.name, "out.txt")
        open(out_path, "w").close()
        env = {
            "GITHUB_OUTPUT": out_path,
            "GITHUB_EVENT_PATH": event_path,
            "GITHUB_EVENT_NAME": event_name,
            "REVIEW_TREE": self.tree,
            "DEFAULT_ENGINE": "claude-code,codex,dsh",
            "PATH": os.environ.get("PATH", ""),
            **(extra_env or {}),
        }
        with mock.patch.dict(os.environ, env, clear=True), redirect_stdout(io.StringIO()):
            self.assertEqual(rge.main(), 0)
        with open(out_path, encoding="utf-8") as fh:
            return dict(line.split("=", 1) for line in fh.read().splitlines())

    def test_pr_event_reads_commit_from_review_tree(self):
        out = self._run("pull_request", {"pull_request": {"body": "说明"}})
        self.assertEqual(out["engine"], "codex,agy,dsh")

    def test_pr_comment_reads_commit_for_inference(self):
        event = {"issue": {"body": "说明", "pull_request": {"url": "u"}}}
        self.assertEqual(self._run("issue_comment", event)["engine"], "codex,agy,dsh")

    def test_pr_comment_body_declaration_beats_inference(self):
        event = {"issue": {"body": "x\n\nRepo-Guard-Engine: dsh", "pull_request": {"url": "u"}}}
        self.assertEqual(self._run("issue_comment", event)["engine"], "dsh")

    def test_commit_message_ignored_for_plain_issue_events(self):
        out = self._run("issues", {"issue": {"body": "普通 Issue"}})
        self.assertEqual(out["engine"], "claude-code,codex,dsh")

    def test_large_body_is_read_from_event_file(self):
        body = ("长正文" * 60000) + "\n\nRepo-Guard-Engine: dsh\n"  # 远超单个环境变量上限
        out = self._run("issues", {"issue": {"body": body}})
        self.assertEqual(out["engine"], "dsh")

    def test_missing_or_bad_event_file_falls_back(self):
        out = self._run("pull_request", [], {"GITHUB_EVENT_PATH": os.path.join(self.tmp.name, "nope.json")})
        self.assertEqual(out["engine"], "claude-code,codex,dsh")

    def test_outputs_are_single_line_even_with_hostile_input(self):
        event = {"issue": {"body": "x\n\nRepo-Guard-Engine: codex\r\nengine=api\n"}}
        out = self._run("issues", event)
        self.assertEqual(set(out), {"engine", "agy_model", "reason"})
        self.assertEqual(out["engine"], "codex")


if __name__ == "__main__":
    unittest.main()
