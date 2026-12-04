import io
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
DEFAULTS = dict(default_engine="codex,claude-code,dsh", default_agy_model="")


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
        self.assertEqual(sel(GEMINI_COMMIT).engine, "codex,claude-code,dsh")

    def test_unknown_author_falls_back_to_repo_default(self):
        r = sel("docs: a\n")
        self.assertEqual(r.engine, "codex,claude-code,dsh")
        self.assertEqual(r.agy_model, "")

    def test_invalid_repo_default_falls_back_to_api(self):
        self.assertEqual(sel("", default_engine="bogus").engine, "api")

    def test_multi_vendor_coauthors_exclude_every_author_vendor(self):
        msg = CLAUDE_COMMIT + "Co-Authored-By: Codex <noreply@openai.com>\n"
        r = sel(msg)
        self.assertEqual(r.engine, "agy,dsh")
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)
        # 显式指定参与开发的 codex 会被剔除，回到第三方评审
        self.assertEqual(sel(msg + "Repo-Guard-Engine: codex\n").engine, "agy,dsh")
        self.assertEqual(sel(msg + "Repo-Guard-Engine: codex,dsh\n").engine, "dsh")

    def test_claude_and_gemini_coauthors(self):
        msg = CLAUDE_COMMIT + "Co-Authored-By: Gemini <noreply@google.com>\n"
        self.assertEqual(sel(msg).engine, "codex,dsh")

    def test_reason_distinguishes_agy_without_model_from_same_vendor(self):
        msg = CLAUDE_COMMIT + "Co-Authored-By: Gemini <noreply@google.com>\n"
        r = sel(msg + "Repo-Guard-Engine: agy\n")
        self.assertEqual(r.engine, "codex,dsh")
        self.assertIn("只剩 agy", r.reason)
        self.assertNotIn("都与开发方", r.reason)
        r = sel(CLAUDE_COMMIT + "Repo-Guard-Engine: claude-code\n")
        self.assertIn("都与开发方", r.reason)

    def test_all_three_vendors_leave_only_third_party(self):
        msg = CLAUDE_COMMIT + "Co-Authored-By: Codex <noreply@openai.com>\nCo-Authored-By: Gemini <noreply@google.com>\n"
        r = sel(msg)
        self.assertEqual(r.engine, "dsh")
        r = sel(msg + "Repo-Guard-Engine: agy,codex\n")
        self.assertEqual(r.engine, "dsh")  # agy 没有可用模型、codex 同厂商，显式链被清空后回到推断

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
        self.assertEqual(sel(msg).engine, "codex,claude-code,dsh")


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

    def test_api_dropped_from_explicit_chain_when_author_known(self):
        r = sel(CODEX_COMMIT + "Repo-Guard-Engine: api\n")
        self.assertEqual(r.engine, "claude-code,agy,dsh")  # api 被剔除后链为空，回到推断
        self.assertIn("厂商无法判断", r.reason)
        self.assertEqual(sel(CODEX_COMMIT + "Repo-Guard-Engine: api,dsh\n").engine, "dsh")

    def test_api_kept_when_author_unknown(self):
        self.assertEqual(sel("x\n\nRepo-Guard-Engine: api\n").engine, "api")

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

    def test_last_paragraph_mixing_prose_is_not_a_trailer_block(self):
        msg = "ci: x\n\n文中举例：可以这样写\nRepo-Guard-Engine: dsh\n"
        r = sel(msg)
        self.assertEqual(r.engine, "codex,claude-code,dsh")
        self.assertNotIn("显式声明", r.reason)
        # 混入正文的段落里，共同作者署名同样不算
        msg2 = "ci: x\n\n说明一句\nCo-Authored-By: Codex <noreply@openai.com>\n"
        self.assertEqual(sel(msg2).engine, "codex,claude-code,dsh")
        # 即使末段同时含 Signed-off-by，混有普通说明文字时整段仍不得视为尾注块
        msg3 = (
            "ci: x\n\n说明文字混在同一末段\n"
            "Signed-off-by: Dev <dev@example.com>\n"
            "Repo-Guard-Engine: dsh\n"
            "Co-Authored-By: Codex <noreply@openai.com>\n"
        )
        r3 = sel(msg3)
        self.assertEqual(r3.engine, "codex,claude-code,dsh")
        self.assertNotIn("显式声明", r3.reason)

    def test_conflicts_last_paragraph_does_not_leak_earlier_body_declarations(self):
        msg = (
            "Merge branch 'main'\n\n"
            "Repo-Guard-Engine: dsh\n"
            "Co-Authored-By: Codex <noreply@openai.com>\n\n"
            "Conflicts:\n"
            "\t.github/workflows/repo-guard.yml\n"
        )
        r = sel(msg)
        self.assertEqual(r.engine, "codex,claude-code,dsh")
        self.assertNotIn("显式声明", r.reason)

    def test_pure_trailer_block_with_continuation_line_still_counts(self):
        msg = "ci: x\n\n正文段落\n\nRepo-Guard-Engine: dsh\nCo-Authored-By: Codex\n <noreply@openai.com>\n"
        self.assertEqual(sel(msg).engine, "dsh")

    def test_continuation_lines_fold_into_previous_trailer(self):
        self.assertEqual(sel("ci: x\n\nRepo-Guard-Engine: codex,\n agy\n").engine, "codex,agy")
        r = sel("ci: x\n\nRepo-Guard-Engine:\n codex,agy\n")
        self.assertEqual(r.engine, "codex,agy")
        self.assertIn("显式声明", r.reason)
        # 换行的共同作者署名同样能推断出开发方
        wrapped = "ci: x\n\nCo-Authored-By: Claude Opus 5.5\n <noreply@anthropic.com>\n"
        self.assertEqual(sel(wrapped).engine, "codex,agy,dsh")

    def test_extra_blank_lines_and_space_before_colon_follow_git(self):
        for msg in (
            "ci: x\n\n\nCo-Authored-By: Claude <bot@anthropic.com>\n",
            "ci: x\n\nCo-Authored-By : Claude <bot@anthropic.com>\n",
        ):
            r = sel(msg, default_engine="claude-code")
            self.assertEqual(r.engine, "codex,agy,dsh", repr(msg))
            self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_user_git_config_does_not_change_parsing(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = os.path.join(tmp, "gitconfig")
            with open(cfg, "w") as fh:
                fh.write("[trailer]\n\tseparators = \"#\"\n")
            with mock.patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": cfg}):
                self.assertEqual(sel(CLAUDE_COMMIT).engine, "codex,agy,dsh")

    def test_markdown_divider_in_body_does_not_hide_trailers(self):
        msg = (
            "fix: x\n\nRepo-Guard-Engine: claude-code\n\n---\n\n实现说明\n\n"
            "Co-Authored-By: Claude <bot@anthropic.com>\n"
        )
        r = sel(msg, default_engine="claude-code")
        self.assertEqual(r.engine, "codex,agy,dsh")  # 分隔线前的段落不是尾注块，末尾署名照常识别
        self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_repository_git_config_and_git_env_do_not_affect_parsing(self):
        with tempfile.TemporaryDirectory() as repo:
            subprocess.run(["git", "init", "-q", repo], check=True)
            subprocess.run(["git", "-C", repo, "config", "trailer.separators", "#"], check=True)
            cwd = os.getcwd()
            try:
                os.chdir(repo)
                with mock.patch.dict(os.environ, {"GIT_DIR": os.path.join(repo, ".git")}):
                    self.assertEqual(sel(CLAUDE_COMMIT).engine, "codex,agy,dsh")
            finally:
                os.chdir(cwd)

    def test_trailer_parse_failure_raises_instead_of_falling_back(self):
        with mock.patch.dict(os.environ, {"PATH": ""}):
            with self.assertRaises(rge.TrailerParseError):
                sel(CLAUDE_COMMIT)

    def test_trailer_block_falls_back_to_root_on_filenotfound_and_permission_error(self):
        for exc_cls in (FileNotFoundError, PermissionError):
            with mock.patch("tempfile.TemporaryDirectory", side_effect=exc_cls("no usable tempdir")):
                r = sel(CLAUDE_COMMIT)
                self.assertEqual(r.engine, "codex,agy,dsh")
                self.assertEqual(r.agy_model, rge.CROSS_VENDOR_AGY_MODEL)

    def test_trailer_block_raises_and_main_exits_nonzero_when_root_fallback_also_fails(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = os.path.join(tmp, "pr")
            os.makedirs(repo)
            _git(repo, "init", "-q")
            _git(
                repo,
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                CLAUDE_COMMIT,
            )
            out_file = os.path.join(tmp, "out.txt")
            # read_head_commit 正常读取提交，随后 trailer_block 临时目录与根目录执行双双失败时 main 必须返回 1
            orig_run = subprocess.run

            def fail_interpret_trailers(cmd, *args, **kwargs):
                if len(cmd) >= 2 and cmd[1] == "interpret-trailers":
                    raise OSError("sandbox blocked git interpret-trailers")
                return orig_run(cmd, *args, **kwargs)

            with mock.patch("tempfile.TemporaryDirectory", side_effect=FileNotFoundError("rofs")):
                with mock.patch("subprocess.run", side_effect=fail_interpret_trailers):
                    with mock.patch.dict(
                        os.environ,
                        {
                            "IS_PR": "true",
                            "REVIEW_TREE": repo,
                            "DEFAULT_ENGINE": "codex,claude-code,dsh",
                            "DEFAULT_AGY_MODEL": "",
                            "GITHUB_OUTPUT": out_file,
                        },
                    ):
                        self.assertEqual(rge.main(), 1)
                        self.assertFalse(os.path.exists(out_file))

    def test_indented_declaration_is_not_a_trailer(self):
        self.assertEqual(sel("ci: x\n\n    Repo-Guard-Engine: dsh\n").engine, "codex,claude-code,dsh")

    def test_empty_declaration_does_not_read_next_line(self):
        # 空声明不跨行读取下一行的 codex；该段因含非尾注行也不构成尾注块
        r = sel("x\n\nRepo-Guard-Engine:\ncodex\nCo-Authored-By: Codex <noreply@openai.com>\n")
        self.assertEqual(r.engine, "codex,claude-code,dsh")
        r = sel("x\n\nRepo-Guard-Engine:\nCo-Authored-By: Codex <noreply@openai.com>\n")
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

    def _run(self, is_pr, tree=None, expect_rc=0):
        out_path = os.path.join(self.tmp.name, "out.txt")
        open(out_path, "w").close()
        env = {
            "GITHUB_OUTPUT": out_path,
            "REVIEW_TREE": tree or self.tree,
            "DEFAULT_ENGINE": "codex,claude-code,dsh",
            "PATH": os.environ.get("PATH", ""),
        }
        if is_pr is not None:
            env["IS_PR"] = is_pr
        stdout = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), redirect_stdout(stdout), \
                mock.patch("sys.stderr", new_callable=io.StringIO):
            self.assertEqual(rge.main(), expect_rc)
        self.last_stdout = stdout.getvalue()
        with open(out_path, encoding="utf-8") as fh:
            return dict(line.split("=", 1) for line in fh.read().splitlines())

    def test_pr_event_reads_commit_from_review_tree(self):
        self.assertEqual(self._run("true")["engine"], "codex,agy,dsh")

    def test_repository_log_encoding_and_signature_settings_do_not_hide_trailers(self):
        _git(self.tree, "config", "i18n.logOutputEncoding", "UTF-16LE")
        _git(self.tree, "config", "log.showSignature", "true")
        out = self._run("true")
        self.assertEqual(out["engine"], "codex,agy,dsh")
        self.assertEqual(out["agy_model"], rge.CROSS_VENDOR_AGY_MODEL)

    def test_inherited_git_dir_does_not_redirect_commit_read(self):
        other = os.path.join(self.tmp.name, "other")
        os.makedirs(other)
        _git(other, "init", "-q")
        _git(other, "-c", "user.name=t", "-c", "user.email=t@example.invalid",
             "commit", "-q", "--allow-empty", "-m", "chore: 无署名")
        expected = subprocess.run(["git", "-C", self.tree, "rev-parse", "HEAD"], capture_output=True, text=True,
                                  check=True).stdout.strip()
        with mock.patch.dict(os.environ, {"GIT_DIR": os.path.join(other, ".git"), "GIT_WORK_TREE": other}):
            sha, message = rge.read_head_commit(self.tree)
        self.assertEqual(sha, expected)
        self.assertIn("anthropic.com", message)

    def test_pr_event_outputs_head_sha_of_review_tree(self):
        expected = subprocess.run(["git", "-C", self.tree, "rev-parse", "HEAD"], capture_output=True, text=True,
                                  check=True).stdout.strip()
        out = self._run("true")
        self.assertEqual(out["head_sha"], expected)
        self.assertEqual(self._run("false")["head_sha"], "")

    def test_non_pr_event_ignores_commit(self):
        self.assertEqual(self._run("false")["engine"], "codex,claude-code,dsh")

    def test_missing_or_invalid_is_pr_fails_without_output(self):
        for value in (None, "", "yes", "True "):
            out = self._run(value, expect_rc=0 if value == "True " else 1)
            if value == "True ":
                self.assertEqual(out["engine"], "codex,agy,dsh")  # 大小写与首尾空白容忍
            else:
                self.assertEqual(out, {}, value)

    def test_pr_event_fails_when_commit_cannot_be_read(self):
        missing = os.path.join(self.tmp.name, "not-a-repo")
        os.makedirs(missing)
        self.assertEqual(self._run("true", tree=missing, expect_rc=1), {})

    def test_pr_event_with_commit_lacking_trailers_uses_repo_default(self):
        self._commit("docs: 只有标题")
        self.assertEqual(self._run("true")["engine"], "codex,claude-code,dsh")

    def test_issue_event_does_not_need_review_tree(self):
        missing = os.path.join(self.tmp.name, "absent")
        self.assertEqual(self._run("false", tree=missing)["engine"], "codex,claude-code,dsh")

    def test_invalid_declaration_text_is_never_echoed_to_stdout(self):
        self._commit("x\n\nRepo-Guard-Engine: ::error::injected,codex\nCo-Authored-By: Codex <noreply@openai.com>\n")
        out = self._run("true")
        self.assertIn("engine=", self.last_stdout)  # 确认确实捕获到了标准输出
        self.assertNotIn("::error::", self.last_stdout)
        self.assertNotIn("injected", self.last_stdout + "".join(out.values()))
        self.assertEqual(out["engine"], "claude-code,agy,dsh")  # 回退到按 Codex 开发方推断的链
        self.assertIn("已忽略非法", out["reason"])

    def test_outputs_are_single_line_even_with_hostile_commit(self):
        self._commit("x\n\nRepo-Guard-Engine: codex\r\nRepo-Guard-Agy-Model: gemini-5\rengine=api\n")
        out = self._run("true")
        self.assertEqual(set(out), {"engine", "agy_model", "head_sha", "reason"})
        # 读取提交时单独的回车被当作换行，"engine=api" 成为独立的非尾注行，整段不再是尾注块：
        # 不会注入额外输出，也不会采纳该段的任何声明
        self.assertEqual(out["engine"], "codex,claude-code,dsh")
        self.assertNotIn("api", out["engine"].split(","))


class WorkflowSnippetTests(unittest.TestCase):
    """直接加载并实跑 .github/workflows/repo-guard.yml 中的内联脚本片段，防止 shell 错误被掩盖。"""

    @classmethod
    def setUpClass(cls):
        wf_path = os.path.join(os.path.dirname(__file__), "..", "workflows", "repo-guard.yml")
        with open(wf_path, encoding="utf-8") as fh:
            cls.workflow = fh.read()

    def _step_script(self, step_name: str) -> str:
        import re
        m = re.search(
            rf"- name: {re.escape(step_name)}\n(?:        (?!run:).*\n)*        run: \|\n((?:          .*\n)+)",
            self.workflow,
        )
        self.assertIsNotNone(m, f"未在 repo-guard.yml 中找到步骤 {step_name}")
        return "\n".join(line[10:] for line in m.group(1).splitlines())

    def test_repo_guard_action_uses_cc_mt_engine_only_on_dedicated_runner(self):
        _, action = self.workflow.split("      - uses: ceilf6/repo-guard@main\n")
        engines = [line.strip() for line in action.splitlines() if line.lstrip().startswith("engine:")]
        self.assertEqual(engines, [
            "engine: ${{ vars.REPO_GUARD_RUNNER == 'repo-guard-cc-mt' "
            "&& 'claude-code' || steps.engine.outputs.engine }}",
        ])

    def test_workflow_passes_selected_head_sha_to_repo_guard_action(self):
        self.assertIn("head-sha: ${{ steps.engine.outputs.head_sha }}", self.workflow)

    def test_workflow_concurrency_group_isolates_distinct_pr_commits(self):
        # 防止延迟到达的旧提交事件通过共享 PR 级并发组取消当前 HEAD 的评审
        self.assertIn(
            "format('pr-{0}-{1}', github.event.pull_request.number, github.event.pull_request.head.sha)",
            self.workflow,
        )

    def test_fallback_without_selector_fails_when_pr_head_cannot_be_read(self):
        script = self._step_script("Select review engine")
        with tempfile.TemporaryDirectory() as ws:
            os.makedirs(os.path.join(ws, "pr"))  # 非 git 仓库，git rev-parse HEAD 必失败
            out_file = os.path.join(ws, "out.txt")
            open(out_file, "w").close()
            proc = subprocess.run(
                ["bash", "-eo", "pipefail", "-c", script],
                cwd=ws,
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "IS_PR": "true",
                    "DEFAULT_ENGINE": "codex,claude-code,dsh",
                    "DEFAULT_AGY_MODEL": "",
                    "REVIEW_TREE": "pr",
                    "GITHUB_OUTPUT": out_file,
                    "GITHUB_WORKSPACE": ws,
                },
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0)

    def test_fallback_without_selector_validates_default_engine_and_agy_model(self):
        script = self._step_script("Select review engine")
        with tempfile.TemporaryDirectory() as tmp:
            ws = os.path.join(tmp, "ws")
            pr_dir = os.path.join(ws, "pr")
            os.makedirs(pr_dir)
            _git(pr_dir, "init", "-q")
            _git(
                pr_dir,
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "chore: test",
            )
            expected_sha = subprocess.run(
                ["git", "-C", pr_dir, "rev-parse", "HEAD"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()

            def run_fallback(default_engine: str, default_agy_model: str, is_pr: str = "true"):
                out_file = os.path.join(tmp, "fb_out.txt")
                open(out_file, "w").close()
                proc = subprocess.run(
                    ["bash", "-eo", "pipefail", "-c", script],
                    cwd=ws,
                    env={
                        "PATH": os.environ.get("PATH", ""),
                        "IS_PR": is_pr,
                        "DEFAULT_ENGINE": default_engine,
                        "DEFAULT_AGY_MODEL": default_agy_model,
                        "REVIEW_TREE": "pr",
                        "GITHUB_OUTPUT": out_file,
                        "GITHUB_WORKSPACE": ws,
                    },
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                with open(out_file, encoding="utf-8") as fh:
                    return dict(line.split("=", 1) for line in fh.read().splitlines() if "=" in line)

            for raw_engine, raw_model in (
                ("Claude-Code, Codex , dsh", "Claude-Opus-5-5-High"),
                ("bogus,rm -rf /", "$(whoami)"),
                ("codex,codex", "bad model;rm"),
                ("", ""),
                *(
                    (eng, "gemini-4-carbon-high")
                    for eng in rge.SUPPORTED_ENGINES
                ),
            ):
                fb = run_fallback(raw_engine, raw_model)
                expected = rge.select(commit_message="", default_engine=raw_engine, default_agy_model=raw_model)
                self.assertEqual(fb["engine"], expected.engine, (raw_engine, raw_model))
                self.assertEqual(fb["agy_model"], expected.agy_model, (raw_engine, raw_model))
                self.assertEqual(fb["head_sha"], expected_sha)

    def test_trusted_selector_main_path_and_multi_commit_latest_commit_rule(self):
        import shutil

        script = self._step_script("Select review engine")
        selector_src = os.path.join(os.path.dirname(__file__), "repo_guard_engine.py")
        with tempfile.TemporaryDirectory() as tmp:
            ws = os.path.join(tmp, "ws")
            pr_dir = os.path.join(ws, "pr")
            os.makedirs(pr_dir)
            _git(pr_dir, "init", "-q")
            # 提交 1 含 Claude 尾注
            _git(
                pr_dir,
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                CLAUDE_COMMIT,
            )
            # 提交 2 无厂商尾注：按 #90 设计只读最新提交，应回退到 DEFAULT_ENGINE
            _git(
                pr_dir,
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "fix: manual tweak without vendor trailer",
            )

            def run_main_selector() -> dict[str, str]:
                trusted_scripts = os.path.join(ws, "trusted", ".github", "scripts")
                os.makedirs(trusted_scripts, exist_ok=True)
                shutil.copy2(selector_src, os.path.join(trusted_scripts, "repo_guard_engine.py"))
                stray = os.path.join(ws, "legacy_stray.txt")
                with open(stray, "w", encoding="utf-8") as fh:
                    fh.write("stale")
                out_file = os.path.join(tmp, "main_out.txt")
                open(out_file, "w").close()
                proc = subprocess.run(
                    ["bash", "-eo", "pipefail", "-c", script],
                    cwd=ws,
                    env={
                        "PATH": os.environ.get("PATH", ""),
                        "IS_PR": "true",
                        "DEFAULT_ENGINE": "codex,claude-code,dsh",
                        "DEFAULT_AGY_MODEL": "",
                        "REVIEW_TREE": "pr",
                        "GITHUB_OUTPUT": out_file,
                        "GITHUB_WORKSPACE": ws,
                    },
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertFalse(os.path.exists(os.path.join(ws, "trusted")))
                self.assertFalse(os.path.exists(stray))
                self.assertTrue(os.path.isdir(pr_dir))
                with open(out_file, encoding="utf-8") as fh:
                    return dict(line.split("=", 1) for line in fh.read().splitlines() if "=" in line)

            out_no_trailer = run_main_selector()
            sha2 = subprocess.run(
                ["git", "-C", pr_dir, "rev-parse", "HEAD"], capture_output=True, text=True, check=True
            ).stdout.strip()
            self.assertEqual(out_no_trailer["engine"], "codex,claude-code,dsh")
            self.assertEqual(out_no_trailer["agy_model"], "")
            self.assertEqual(out_no_trailer["head_sha"], sha2)

            # 提交 3 含 Google 尾注：trusted 主路径应选出跨厂商链 codex,claude-code,dsh；提交 4 含 Claude 尾注选出 codex,agy,dsh
            _git(
                pr_dir,
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                GEMINI_COMMIT,
            )
            out_gemini = run_main_selector()
            sha_gemini = subprocess.run(
                ["git", "-C", pr_dir, "rev-parse", "HEAD"], capture_output=True, text=True, check=True
            ).stdout.strip()
            self.assertEqual(out_gemini["engine"], "codex,claude-code,dsh")
            self.assertEqual(out_gemini["agy_model"], "")
            self.assertEqual(out_gemini["head_sha"], sha_gemini)
            self.assertIn("google", out_gemini["reason"])

            _git(
                pr_dir,
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.invalid",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                CLAUDE_COMMIT,
            )
            out_claude = run_main_selector()
            sha3 = subprocess.run(
                ["git", "-C", pr_dir, "rev-parse", "HEAD"], capture_output=True, text=True, check=True
            ).stdout.strip()
            self.assertEqual(out_claude["engine"], "codex,agy,dsh")
            self.assertEqual(out_claude["agy_model"], rge.CROSS_VENDOR_AGY_MODEL)
            self.assertEqual(out_claude["head_sha"], sha3)

    def test_freshness_check_rejects_null_empty_or_malformed_api_head_sha(self):
        script = self._step_script("Check PR head is current")
        valid_sha = "a" * 40
        other_sha = "b" * 40
        with tempfile.TemporaryDirectory() as tmp:
            fake_bin = os.path.join(tmp, "bin")
            os.makedirs(fake_bin)
            curl_stub = os.path.join(fake_bin, "curl")
            with open(curl_stub, "w", encoding="utf-8") as fh:
                fh.write('#!/usr/bin/env bash\nprintf "%s" "$FAKE_API_JSON"\n')
            os.chmod(curl_stub, 0o755)

            def run_fresh(selected_sha: str, api_json: str):
                out_file = os.path.join(tmp, "fresh_out.txt")
                open(out_file, "w").close()
                proc = subprocess.run(
                    ["bash", "-eo", "pipefail", "-c", script],
                    cwd=tmp,
                    env={
                        "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}",
                        "GH_TOKEN": "tok",
                        "PR_NUMBER": "91",
                        "GITHUB_API_URL": "https://api.github.example",
                        "GITHUB_REPOSITORY": "ceilf6/ceilf6",
                        "SELECTED_HEAD_SHA": selected_sha,
                        "GITHUB_OUTPUT": out_file,
                        "FAKE_API_JSON": api_json,
                    },
                    capture_output=True,
                    text=True,
                )
                with open(out_file, encoding="utf-8") as fh:
                    outputs = dict(line.split("=", 1) for line in fh.read().splitlines() if "=" in line)
                return proc.returncode, outputs

            for bad_json in ('{"head":{"sha":null}}', '{"head":{"sha":""}}', '{"head":{"sha":"not-a-sha"}}', '{}'):
                rc, outputs = run_fresh(valid_sha, bad_json)
                self.assertNotEqual(rc, 0, bad_json)
                self.assertEqual(outputs, {}, bad_json)

            for bad_selected in ("", "short", "g" * 40):
                rc, outputs = run_fresh(bad_selected, f'{{"head":{{"sha":"{valid_sha}"}}}}')
                self.assertNotEqual(rc, 0, bad_selected)
                self.assertEqual(outputs, {}, bad_selected)

            rc_same, out_same = run_fresh(valid_sha.upper(), f'{{"head":{{"sha":"{valid_sha}"}}}}')
            self.assertEqual(rc_same, 0)
            self.assertEqual(out_same, {"stale": "false"})

            rc_diff, out_diff = run_fresh(valid_sha, f'{{"head":{{"sha":"{other_sha}"}}}}')
            self.assertEqual(rc_diff, 0)
            self.assertEqual(out_diff, {"stale": "true"})


if __name__ == "__main__":
    unittest.main()
