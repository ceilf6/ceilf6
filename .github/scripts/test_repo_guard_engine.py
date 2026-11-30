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
        self.assertIn("忽略非法", bad.reason)

    def test_explicit_claude_agy_model_overridden_for_claude_author(self):
        msg = CLAUDE_COMMIT + "Repo-Guard-Agy-Model: claude-opus-5-5-high\n"
        r = rge.select(commit_message=msg, body="", **DEFAULTS)
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)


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
