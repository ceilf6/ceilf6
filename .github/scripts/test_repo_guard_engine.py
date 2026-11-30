import io
import os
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


class MainTests(unittest.TestCase):
    def _run(self, env):
        with tempfile.NamedTemporaryFile("r+", delete=False) as fh:
            out_path = fh.name
        try:
            full_env = {"GITHUB_OUTPUT": out_path, **env}
            with mock.patch.dict(os.environ, full_env, clear=True), redirect_stdout(io.StringIO()):
                self.assertEqual(rge.main(), 0)
            with open(out_path, encoding="utf-8") as fh:
                return dict(line.split("=", 1) for line in fh.read().splitlines())
        finally:
            os.unlink(out_path)

    def test_commit_message_ignored_for_non_pr_events(self):
        out = self._run(
            {
                "IS_PR": "false",
                "HEAD_COMMIT_MESSAGE": CLAUDE_COMMIT,
                "EVENT_BODY": "",
                "DEFAULT_ENGINE": "claude-code,codex,dsh",
            }
        )
        self.assertEqual(out["engine"], "claude-code,codex,dsh")

    def test_outputs_are_single_line_even_with_hostile_input(self):
        out = self._run(
            {
                "IS_PR": "true",
                "HEAD_COMMIT_MESSAGE": "x\n\nRepo-Guard-Engine: codex\r\nengine=api\n",
                "EVENT_BODY": "",
                "DEFAULT_ENGINE": "",
            }
        )
        self.assertEqual(set(out), {"engine", "agy_model", "reason"})
        self.assertEqual(out["engine"], "codex")


if __name__ == "__main__":
    unittest.main()
