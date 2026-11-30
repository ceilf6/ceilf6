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


def sel(msg, **kw):
    return rge.select(commit_message=msg, **{**DEFAULTS, **kw})


class InferenceTests(unittest.TestCase):
    def test_claude_author_gets_cross_vendor_chain_and_gemini_agy(self):
        r = sel(CLAUDE_COMMIT)
        self.assertEqual(r.engine, "codex,agy,dsh")
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)
        self.assertIn("anthropic", r.reason)

    def test_codex_and_gemini_authors_exclude_their_own_vendor(self):
        self.assertEqual(sel(CODEX_COMMIT).engine, "claude-code,agy,dsh")
        self.assertEqual(sel(GEMINI_COMMIT).engine, "claude-code,codex,dsh")

    def test_unknown_author_falls_back_to_repo_default(self):
        r = sel("docs: a\n")
        self.assertEqual(r.engine, "claude-code,codex,dsh")
        self.assertEqual(r.agy_model, "")

    def test_invalid_repo_default_falls_back_to_api(self):
        self.assertEqual(sel("", default_engine="bogus").engine, "api")

    def test_mixed_vendor_coauthors_are_ambiguous(self):
        msg = CLAUDE_COMMIT + "Co-Authored-By: Codex <noreply@openai.com>\n"
        self.assertEqual(sel(msg).engine, "claude-code,codex,dsh")

    def test_human_name_containing_vendor_word_is_ignored(self):
        msg = "fix: a\n\nCo-Authored-By: Claude Martin <claude.martin@example.org>\nCo-Authored-By: Codex <noreply@openai.com>\n"
        self.assertEqual(sel(msg).engine, "claude-code,agy,dsh")

    def test_vendor_identified_by_email_domain_only(self):
        self.assertIsNone(rge.vendor_from_co_author("Gemini Fan <g@example.com>"))
        self.assertEqual(rge.vendor_from_co_author("Bot <noreply@anthropic.com>"), "anthropic")
        self.assertEqual(rge.vendor_from_co_author("Bot <x@mail.openai.com>"), "openai")
        self.assertIsNone(rge.vendor_from_co_author("Bot <x@notopenai.com>"))
        self.assertIsNone(rge.vendor_from_co_author("no email"))

    def test_co_author_outside_trailer_block_is_ignored(self):
        msg = "fix: a\n\nCo-Authored-By: Codex <noreply@openai.com>\n\n正文最后一段\n"
        self.assertEqual(sel(msg).engine, "claude-code,codex,dsh")


class DeclarationTests(unittest.TestCase):
    def test_explicit_trailer_wins_over_inference(self):
        r = sel(CLAUDE_COMMIT + "Repo-Guard-Engine: agy, dsh\n")
        self.assertEqual(r.engine, "agy,dsh")
        self.assertIn("显式声明", r.reason)
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_same_vendor_engines_are_removed_from_explicit_chain(self):
        r = sel(CODEX_COMMIT + "Repo-Guard-Engine: codex,agy\n")
        self.assertEqual(r.engine, "agy")
        self.assertIn("剔除", r.reason)
        r = sel(CLAUDE_COMMIT + "Repo-Guard-Engine: dsh,claude-code\n")
        self.assertEqual(r.engine, "dsh")

    def test_explicit_chain_of_only_same_vendor_falls_back_to_cross_vendor_chain(self):
        r = sel(CLAUDE_COMMIT + "Repo-Guard-Engine: claude-code\n")
        self.assertEqual(r.engine, "codex,agy,dsh")
        self.assertIn("同厂商", r.reason)

    def test_explicit_chain_kept_when_author_unknown(self):
        self.assertEqual(sel("x\n\nRepo-Guard-Engine: claude-code\n").engine, "claude-code")

    def test_trailing_empty_declaration_revokes_earlier_one(self):
        r = sel(CODEX_COMMIT + "Repo-Guard-Engine: dsh\nRepo-Guard-Engine:\n")
        self.assertEqual(r.engine, "claude-code,agy,dsh")
        self.assertIn("忽略", r.reason)
        m = sel(CODEX_COMMIT + "Repo-Guard-Agy-Model: gemini-5\nRepo-Guard-Agy-Model:\n",
                default_agy_model="claude-opus-5-5")
        self.assertEqual(m.agy_model, "claude-opus-5-5")

    def test_last_trailer_wins(self):
        self.assertEqual(sel("x\n\nRepo-Guard-Engine: codex\nRepo-Guard-Engine: dsh\n").engine, "dsh")

    def test_invalid_declaration_is_ignored_and_falls_back_to_inference(self):
        for bad in ("codex,rm -rf /", "codex,codex", "gpt"):
            r = sel(CLAUDE_COMMIT + f"Repo-Guard-Engine: {bad}\n")
            self.assertEqual(r.engine, "codex,agy,dsh", bad)
            self.assertIn("忽略", r.reason)

    def test_subject_only_commit_has_no_trailer_block(self):
        self.assertEqual(sel("Repo-Guard-Engine: dsh\n", default_engine="codex").engine, "codex")

    def test_declaration_outside_last_paragraph_is_ignored(self):
        msg = "ci: x\n\nRepo-Guard-Engine: agy\n\nCo-Authored-By: Codex <noreply@openai.com>\n"
        r = sel(msg)
        self.assertEqual(r.engine, "claude-code,agy,dsh")
        self.assertNotIn("显式声明", r.reason)

    def test_indented_declaration_is_not_a_trailer(self):
        self.assertEqual(sel("ci: x\n\n    Repo-Guard-Engine: dsh\n").engine, "claude-code,codex,dsh")

    def test_empty_declaration_does_not_read_next_line(self):
        r = sel("x\n\nRepo-Guard-Engine:\ncodex\nCo-Authored-By: Codex <noreply@openai.com>\n")
        self.assertEqual(r.engine, "claude-code,agy,dsh")
        self.assertNotIn("显式声明", r.reason)
        self.assertIn("忽略", r.reason)

    def test_crlf_trailer_block(self):
        self.assertEqual(sel("x\r\n\r\nRepo-Guard-Engine: dsh\r\n").engine, "dsh")


class AgyModelTests(unittest.TestCase):
    def test_agy_model_trailer_validated(self):
        self.assertEqual(
            sel(CODEX_COMMIT + "Repo-Guard-Agy-Model: gemini-4-carbon-high\n").agy_model, "gemini-4-carbon-high"
        )
        bad = sel(CODEX_COMMIT + "Repo-Guard-Agy-Model: $(whoami)\n")
        self.assertEqual(bad.agy_model, "")
        self.assertIn("格式非法", bad.reason)

    def test_invalid_commit_model_does_not_mask_valid_repo_variable(self):
        r = sel(CODEX_COMMIT + "Repo-Guard-Agy-Model: $(id)\n", default_agy_model="claude-opus-5-5")
        self.assertEqual(r.agy_model, "claude-opus-5-5")

    def test_claude_author_forces_gemini_for_non_gemini_slugs(self):
        for slug in ("gpt-6.2-astra", "claude-opus-5-5-high", "deepseek-v4"):
            r = sel(CLAUDE_COMMIT + f"Repo-Guard-Agy-Model: {slug}\n")
            self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL, slug)
        self.assertEqual(sel(CLAUDE_COMMIT, default_agy_model="gpt-6.2-astra").agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_claude_author_keeps_declared_gemini_model(self):
        self.assertEqual(sel(CLAUDE_COMMIT + "Repo-Guard-Agy-Model: gemini-5-pro\n").agy_model, "gemini-5-pro")

    def test_codex_author_never_reviewed_by_openai_agy_model(self):
        # 候选都是 OpenAI 模型时被跳过，回到 agy 默认模型（Claude），对 Codex 开发方仍是跨厂商
        for r in (
            sel(CODEX_COMMIT, default_agy_model="gpt-6.2-astra"),
            sel(CODEX_COMMIT + "Repo-Guard-Agy-Model: codex-mini\n"),
        ):
            self.assertEqual(r.agy_model, "")
            self.assertEqual(rge.agy_model_vendor(r.agy_model), "anthropic")

    def test_codex_author_keeps_cross_vendor_agy_models(self):
        self.assertEqual(sel(CODEX_COMMIT).agy_model, "")
        self.assertEqual(
            sel(CODEX_COMMIT, default_agy_model="claude-opus-5-5-high").agy_model, "claude-opus-5-5-high"
        )

    def test_gemini_author_with_explicit_agy_chain_drops_gemini_model(self):
        r = sel(GEMINI_COMMIT + "Repo-Guard-Engine: agy\n", default_agy_model="gemini-4-carbon-high")
        self.assertEqual(r.engine, "agy")
        self.assertEqual(r.agy_model, "")

    def test_unknown_vendor_model_is_skipped_for_known_author(self):
        self.assertEqual(sel(CODEX_COMMIT, default_agy_model="deepseek-v4").agy_model, "")
        self.assertEqual(sel(CLAUDE_COMMIT, default_agy_model="deepseek-v4").agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_vendor_rejected_commit_model_falls_back_to_valid_repo_variable(self):
        r = sel(CODEX_COMMIT + "Repo-Guard-Agy-Model: gpt-6.2-astra\n", default_agy_model="claude-opus-5-5-high")
        self.assertEqual(r.agy_model, "claude-opus-5-5-high")
        self.assertIn("跳过", r.reason)

    def test_all_candidates_rejected_uses_allowed_default_or_replacement(self):
        r = sel(CODEX_COMMIT + "Repo-Guard-Agy-Model: gpt-6.2-astra\n", default_agy_model="codex-mini")
        self.assertEqual(r.agy_model, "")  # agy 默认 Claude 模型对 Codex 开发方可用
        r = sel(CLAUDE_COMMIT + "Repo-Guard-Agy-Model: claude-x\n", default_agy_model="gpt-6")
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)  # Claude 开发方只能用 Gemini

    def test_invalid_repo_variable_model_is_dropped(self):
        r = sel("docs: a\n", default_agy_model="bad model;rm")
        self.assertEqual(r.agy_model, "")
        self.assertIn("AGY_MODEL", r.reason)


def _git(cwd, *args):
    subprocess.run(["git", "-C", cwd, *args], check=True, capture_output=True)


class MainTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.tree = os.path.join(self.tmp.name, "pr")
        os.makedirs(self.tree)
        _git(self.tree, "init", "-q")
        self._commit(CLAUDE_COMMIT)

    def _commit(self, message):
        _git(self.tree, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
             "commit", "-q", "--allow-empty", "-m", message)

    def _run(self, event_name, event, tree=None, expect_rc=0):
        event_path = os.path.join(self.tmp.name, "event.json")
        with open(event_path, "w", encoding="utf-8") as fh:
            json.dump(event, fh, ensure_ascii=False)
        out_path = os.path.join(self.tmp.name, "out.txt")
        open(out_path, "w").close()
        env = {
            "GITHUB_OUTPUT": out_path,
            "GITHUB_EVENT_PATH": event_path,
            "GITHUB_EVENT_NAME": event_name,
            "REVIEW_TREE": tree or self.tree,
            "DEFAULT_ENGINE": "claude-code,codex,dsh",
            "PATH": os.environ.get("PATH", ""),
        }
        stdout = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), redirect_stdout(stdout), \
                mock.patch("sys.stderr", new_callable=io.StringIO):
            self.assertEqual(rge.main(), expect_rc)
        self.last_stdout = stdout.getvalue()
        with open(out_path, encoding="utf-8") as fh:
            return dict(line.split("=", 1) for line in fh.read().splitlines())

    def test_pr_event_reads_commit_from_review_tree(self):
        self.assertEqual(self._run("pull_request", {"pull_request": {"body": "x"}})["engine"], "codex,agy,dsh")

    def test_pr_comment_reads_commit(self):
        event = {"issue": {"body": "x", "pull_request": {"url": "u"}}}
        self.assertEqual(self._run("issue_comment", event)["engine"], "codex,agy,dsh")

    def test_body_is_never_parsed(self):
        event = {"issue": {"body": "x\n\nRepo-Guard-Engine: dsh\n", "pull_request": {"url": "u"}}}
        self.assertEqual(self._run("issue_comment", event)["engine"], "codex,agy,dsh")

    def test_plain_issue_events_use_repo_default(self):
        self.assertEqual(self._run("issues", {"issue": {"body": "x"}})["engine"], "claude-code,codex,dsh")
        self.assertEqual(self._run("issue_comment", {"issue": {"body": "x"}})["engine"], "claude-code,codex,dsh")

    def test_bad_event_file_on_comment_falls_back(self):
        self.assertEqual(self._run("issue_comment", [])["engine"], "claude-code,codex,dsh")

    def test_pr_event_fails_when_commit_cannot_be_read(self):
        missing = os.path.join(self.tmp.name, "not-a-repo")
        os.makedirs(missing)
        out = self._run("pull_request", {"pull_request": {}}, tree=missing, expect_rc=1)
        self.assertEqual(out, {})  # 失败时不写任何选择结果

    def test_pr_event_with_commit_lacking_trailers_uses_repo_default(self):
        self._commit("docs: 只有标题")
        self.assertEqual(self._run("pull_request", {"pull_request": {}})["engine"], "claude-code,codex,dsh")

    def test_issue_event_does_not_need_review_tree(self):
        missing = os.path.join(self.tmp.name, "absent")
        self.assertEqual(self._run("issues", {"issue": {}}, tree=missing)["engine"], "claude-code,codex,dsh")

    def test_invalid_declaration_text_is_never_echoed_to_stdout(self):
        self._commit("x\n\nRepo-Guard-Engine: ::error::injected,codex\nCo-Authored-By: Codex <noreply@openai.com>\n")
        out = self._run("pull_request", {"pull_request": {}})
        self.assertIn("engine=", self.last_stdout)  # 确认确实捕获到了标准输出
        self.assertNotIn("::error::", self.last_stdout)
        self.assertNotIn("injected", self.last_stdout + "".join(out.values()))
        self.assertEqual(out["engine"], "claude-code,agy,dsh")  # 回退到按 Codex 开发方推断的链
        self.assertIn("已忽略非法", out["reason"])

    def test_outputs_are_single_line_even_with_hostile_commit(self):
        self._commit("x\n\nRepo-Guard-Engine: codex\r\nengine=api\n")
        out = self._run("pull_request", {"pull_request": {}})
        self.assertEqual(set(out), {"engine", "agy_model", "reason"})
        self.assertEqual(out["engine"], "codex")


if __name__ == "__main__":
    unittest.main()
