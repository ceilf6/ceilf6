"""Regression tests verifying creation's db_constraint=False allows code-only rollback."""

from __future__ import annotations

import shutil
import unittest

from deploy import remote_server
from deploy.runtime import DeployConfig, DeployError
from deploy.tests.helpers import DeploySandbox


def _strip_creation_from_server(staged_server) -> None:
    """Turn a cloned server directory into a pre-creation release (v1)."""
    env_py = staged_server / "config" / "env.py"
    env_txt = env_py.read_text(encoding="utf-8")
    for snippet in (
        "    creation_enabled: bool\n",
        "    creation_disable_file: Path | None\n",
        "        creation_enabled=creation_enabled,\n",
        "        creation_disable_file=creation_disable_file,\n",
    ):
        env_txt = env_txt.replace(snippet, "")
    env_py.write_text(env_txt, encoding="utf-8")

    settings_py = staged_server / "config" / "settings.py"
    settings_txt = settings_py.read_text(encoding="utf-8")
    for snippet in (
        "CREATION_ENABLED = _RUNTIME.creation_enabled\n",
        "CREATION_DISABLE_FILE = _RUNTIME.creation_disable_file\n",
        '    "creation.apps.CreationConfig",\n',
        '    "creation.middleware.CreationKillSwitchMiddleware",\n',
        '    "creation.middleware.CreationUnlockCookieMiddleware",\n',
    ):
        settings_txt = settings_txt.replace(snippet, "")
    settings_py.write_text(settings_txt, encoding="utf-8")

    urls_py = staged_server / "config" / "urls.py"
    urls_py.write_text(
        urls_py.read_text(encoding="utf-8").replace(
            '    path("api/creation/", include("creation.urls")),\n', ""
        ),
        encoding="utf-8",
    )
    creation_dir = staged_server / "creation"
    if creation_dir.exists():
        shutil.rmtree(creation_dir)


class CreationRollbackTests(unittest.TestCase):
    def test_creation_db_constraint_false_allows_code_only_rollback_and_default_fk_rejects(
        self,
    ) -> None:
        sbx = DeploySandbox()
        self.addCleanup(sbx.close)

        cfg = DeployConfig(
            app_root=sbx.app_root,
            etc_env=sbx.etc_env,
            var_dir=sbx.var_dir,
            lock_file=sbx.lock_file,
            systemctl_bin=str(sbx.systemctl_bin),
            health_url=sbx.health_url,
            keep_releases=10,
            health_retries=10,
            health_interval=0.1,
            health_timeout=2.0,
        )

        # 1. Deploy pre-creation release (v1)
        staged_v1 = sbx.clone_staged_server("v1-no-creation")
        _strip_creation_from_server(staged_v1)
        remote_server.deploy_release(
            cfg, staged_server=staged_v1, release_id="v1-no-creation"
        )

        # 2. Deploy current release with creation (0001_initial + 0002_syncedsessionreport, db_constraint=False)
        staged_v2 = sbx.clone_staged_server("v2-with-creation")
        remote_server.deploy_release(
            cfg, staged_server=staged_v2, release_id="v2-with-creation"
        )

        # Populate a SyncedSession + SyncedSessionReport row in live SQLite DB before code-only rollback!
        import sqlite3

        db_file = sbx.var_dir / "db.sqlite3"
        with sqlite3.connect(str(db_file)) as conn:
            cur = conn.execute(
                """
                INSERT INTO creation_syncedsession (
                    slug, generation, auth_nonce, title, subtitle, source_tool,
                    source_session_id, workspace_label, git_branch, active_model,
                    reported_state, agent_count, running_tasks_json, omitted_task_count,
                    runtime_updated_ns, step_count, max_step_index, ack_step_index,
                    max_source_updated_ns, current_revision, is_published, is_listed,
                    requires_passcode, passcode_hash, passcode_version, sort_order,
                    created_at, updated_at
                ) VALUES (
                    'rollback-demo', '0123456789abcdef', 'fedcba9876543210fedcba9876543210',
                    'Demo', '', 'agy', 'sess-1', '', 'main', '', 'idle', 0, '[]', 0,
                    0, 0, -1, -1, 0, 0, 1, 1, 1, 'pbkdf2_sha256$1$a$b', 1, 0,
                    '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
                )
                """
            )
            sess_pk = cur.lastrowid
            conn.execute(
                """
                INSERT INTO creation_syncedsessionreport (
                    session_id, session_generation, report_revision, delete_epoch,
                    is_deleted, report_json, updated_at
                ) VALUES (?, '0123456789abcdef', 1, 0, 0, '{}', '2026-01-01T00:00:00Z')
                """,
                [sess_pk],
            )
            conn.commit()

        # Code-only rollback to v1 (pre-creation) MUST succeed without --restore-db!
        remote_server.rollback_release(cfg, to_release="v1-no-creation")
        self.assertEqual(
            (sbx.app_root / "current").resolve(),
            (sbx.app_root / "releases" / "v1-no-creation").resolve(),
        )

        # 3. Negative control: removing db_constraint=False on SyncedSessionAccess.user
        #    introduces an inbound NO ACTION FK referencing accounts_user -> code-only rollback MUST fail!
        sbx_neg = DeploySandbox()
        self.addCleanup(sbx_neg.close)
        cfg_neg = DeployConfig(
            app_root=sbx_neg.app_root,
            etc_env=sbx_neg.etc_env,
            var_dir=sbx_neg.var_dir,
            lock_file=sbx_neg.lock_file,
            systemctl_bin=str(sbx_neg.systemctl_bin),
            health_url=sbx_neg.health_url,
            keep_releases=10,
            health_retries=10,
            health_interval=0.1,
            health_timeout=2.0,
        )
        neg_v1 = sbx_neg.clone_staged_server("neg-v1")
        _strip_creation_from_server(neg_v1)
        remote_server.deploy_release(cfg_neg, staged_server=neg_v1, release_id="neg-v1")

        staged_v2_bad = sbx_neg.clone_staged_server("neg-v2-bad-fk")
        for rel in (
            "creation/models.py",
            "creation/migrations/0001_initial.py",
        ):
            p = staged_v2_bad / rel
            before = p.read_text(encoding="utf-8")
            after = before.replace("db_constraint=False, ", "").replace(
                "db_constraint=False,\n", ""
            )
            self.assertNotEqual(after, before)
            p.write_text(after, encoding="utf-8")

        remote_server.deploy_release(
            cfg_neg, staged_server=staged_v2_bad, release_id="neg-v2-bad-fk"
        )

        with self.assertRaisesRegex(
            DeployError,
            r"Extra table creation_syncedsessionaccess has NO ACTION FK referencing accounts_user",
        ):
            remote_server.rollback_release(cfg_neg, to_release="neg-v1")
        self.assertEqual(
            (sbx_neg.app_root / "current").resolve(),
            (sbx_neg.app_root / "releases" / "neg-v2-bad-fk").resolve(),
        )
