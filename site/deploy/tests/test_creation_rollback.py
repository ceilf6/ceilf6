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


def _strip_random_spark_0003_from_creation_server(staged_server) -> None:
    """Turn a cloned server directory into a `creation 0002`-only release (without 0003)."""
    for rel in (
        "creation/migrations/0003_random_spark_account_sync.py",
        "creation/random_sparks.py",
        "creation/tests/test_random_sparks.py",
    ):
        target = staged_server / rel
        if target.exists():
            target.unlink()

    models_py = staged_server / "creation" / "models.py"
    models_txt = models_py.read_text(encoding="utf-8")
    marker = "\n\nclass RandomSparkSyncState(models.Model):"
    assert marker in models_txt, "RandomSparkSyncState marker missing in models.py"
    models_py.write_text(models_txt.split(marker, 1)[0] + "\n", encoding="utf-8")

    admin_py = staged_server / "creation" / "admin.py"
    admin_txt = admin_py.read_text(encoding="utf-8")
    admin_marker = "\n\nfrom creation.models import (  # noqa: E402\n    RandomSparkCustomTag,"
    assert admin_marker in admin_txt, "RandomSpark admin block missing in admin.py"
    admin_py.write_text(admin_txt.split(admin_marker, 1)[0] + "\n", encoding="utf-8")

    ratelimit_py = staged_server / "creation" / "ratelimit.py"
    rl_txt = ratelimit_py.read_text(encoding="utf-8")
    assert "_RANDOM_SPARK_PROCESS_LOCK = threading.Lock()\n" in rl_txt
    rl_marker = "\n\ndef consume_random_spark_write_rate_limit("
    assert rl_marker in rl_txt, "consume_random_spark_write_rate_limit missing in ratelimit.py"
    rl_txt = rl_txt.replace("_RANDOM_SPARK_PROCESS_LOCK = threading.Lock()\n", "")
    ratelimit_py.write_text(rl_txt.split(rl_marker, 1)[0] + "\n", encoding="utf-8")

    urls_py = staged_server / "creation" / "urls.py"
    urls_txt = urls_py.read_text(encoding="utf-8")
    for snippet in (
        """from creation.random_sparks import (
    random_records_delete_view,
    random_records_save_view,
    random_state_view,
    random_tags_view,
)
""",
        """    path("random/state/", random_state_view, name="creation-random-state"),
    path(
        "random/records/save/",
        random_records_save_view,
        name="creation-random-records-save",
    ),
    path(
        "random/records/delete/",
        random_records_delete_view,
        name="creation-random-records-delete",
    ),
    path("random/tags/", random_tags_view, name="creation-random-tags"),
""",
    ):
        assert snippet in urls_txt, f"Snippet missing in urls.py: {snippet!r}"
        urls_txt = urls_txt.replace(snippet, "")
    urls_py.write_text(urls_txt, encoding="utf-8")


def _strip_report_0002_from_creation_server(staged_server) -> None:
    """Turn a cloned server directory into a `creation 0001_initial`-only release (without 0002 or 0003)."""
    _strip_random_spark_0003_from_creation_server(staged_server)
    for rel in (
        "creation/migrations/0002_syncedsessionreport.py",
        "creation/reports.py",
        "creation/tests/test_reports.py",
        "creation/management/commands/creation_admin.py",
    ):
        target = staged_server / rel
        if target.exists():
            target.unlink()

    models_py = staged_server / "creation" / "models.py"
    models_txt = models_py.read_text(encoding="utf-8")
    marker = "\n\nclass SyncedSessionReport(models.Model):"
    assert marker in models_txt, "SyncedSessionReport marker missing in models.py"
    models_py.write_text(models_txt.split(marker, 1)[0] + "\n", encoding="utf-8")

    services_py = staged_server / "creation" / "services.py"
    services_txt = services_py.read_text(encoding="utf-8")
    for snippet in (
        "    SyncedSessionReport,\n",
        """        if make_public and SyncedSessionReport.objects.filter(
            session_id=locked.pk,
            is_deleted=False,
        ).exists():
            raise ValidationError(
                "该会话关联了受保护的研究看板报告，禁止直接切换为公开模式；请先执行 delete-report 撤下报告。"
            )
""",
        "            SyncedSessionReport.objects.filter(session_id__in=pks).delete()\n",
    ):
        assert snippet in services_txt, f"Snippet missing in services.py: {snippet!r}"
        services_txt = services_txt.replace(snippet, "")
    services_py.write_text(services_txt, encoding="utf-8")

    admin_py = staged_server / "creation" / "admin.py"
    admin_txt = admin_py.read_text(encoding="utf-8")
    for snippet in (
        "    SyncedSessionReport,\n",
        """            if (
                wants_public
                and SyncedSessionReport.objects.filter(
                    session_id=self.instance.pk,
                    is_deleted=False,
                ).exists()
            ):
                raise ValidationError(
                    "该会话关联了受保护的研究看板报告，禁止直接设为公开可读；请先执行 delete-report 撤下报告。"
                )
""",
    ):
        assert snippet in admin_txt, f"Snippet missing in admin.py: {snippet!r}"
        admin_txt = admin_txt.replace(snippet, "")
    admin_py.write_text(admin_txt, encoding="utf-8")

    views_py = staged_server / "creation" / "views.py"
    views_txt = views_py.read_text(encoding="utf-8")
    import_block = """from creation.reports import (
    decode_report_request_body,
    get_report_meta_in_transaction,
    read_active_report_row_for_unlocked_session,
    serialize_report_row,
    upsert_session_report_in_transaction,
)
"""
    view_marker = "\n\n@csrf_exempt\ndef session_report_meta_view("
    assert import_block in views_txt and view_marker in views_txt
    views_txt = views_txt.replace(import_block, "").split(view_marker, 1)[0] + "\n"
    views_py.write_text(views_txt, encoding="utf-8")

    urls_py = staged_server / "creation" / "urls.py"
    urls_txt = urls_py.read_text(encoding="utf-8")
    for snippet in (
        """    path(
        "sessions/<str:slug>/report/",
        session_report_view,
        name="creation-session-report",
    ),
    path(
        "sessions/<str:slug>/report/meta/",
        session_report_meta_view,
        name="creation-session-report-meta",
    ),
""",
        "    session_report_meta_view,\n",
        "    session_report_view,\n",
    ):
        assert snippet in urls_txt, f"Snippet missing in urls.py: {snippet!r}"
        urls_txt = urls_txt.replace(snippet, "")
    urls_py.write_text(urls_txt, encoding="utf-8")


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

    def test_report_0002_rolls_back_to_creation_0001_preserving_report_data_while_report_fk_rejects(
        self,
    ) -> None:
        import sqlite3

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

        # 1. Deploy release with creation 0001_initial ONLY (`creation_syncedsession` exists in target release!)
        staged_0001 = sbx.clone_staged_server("v1-creation-0001")
        _strip_report_0002_from_creation_server(staged_0001)
        remote_server.deploy_release(
            cfg, staged_server=staged_0001, release_id="v1-creation-0001"
        )

        # 2. Deploy release adding 0002_syncedsessionreport (`db_constraint=False`)
        staged_0002 = sbx.clone_staged_server("v2-creation-0002")
        remote_server.deploy_release(
            cfg, staged_server=staged_0002, release_id="v2-creation-0002"
        )

        db_file = sbx.var_dir / "db.sqlite3"
        expected_json = '{"schemaVersion":1,"marker":"preserved-across-0001-rollback"}'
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
                    'harness-study', '0123456789abcdef', 'fedcba9876543210fedcba9876543210',
                    'Study', '', 'agy', 'sess-2', '', 'main', '', 'idle', 0, '[]', 0,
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
                ) VALUES (?, '0123456789abcdef', 7, 2, 0, ?, '2026-01-01T00:00:00Z')
                """,
                [sess_pk, expected_json],
            )
            conn.commit()

        # 3. Code-only rollback to `v1-creation-0001` MUST succeed AND leave report data & watermarks intact!
        remote_server.rollback_release(cfg, to_release="v1-creation-0001")
        self.assertEqual(
            (sbx.app_root / "current").resolve(),
            (sbx.app_root / "releases" / "v1-creation-0001").resolve(),
        )
        with sqlite3.connect(str(db_file)) as conn:
            row = conn.execute(
                """
                SELECT session_generation, report_revision, delete_epoch, is_deleted, report_json
                FROM creation_syncedsessionreport
                WHERE session_id = ?
                """,
                [sess_pk],
            ).fetchone()
        self.assertEqual(
            row,
            ("0123456789abcdef", 7, 2, 0, expected_json),
        )

        # 4. Negative control: restoring DB FK ONLY on SyncedSessionReport.session (`0002_syncedsessionreport`)
        #    MUST be rejected when rolling back to `creation 0001_initial`!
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
        neg_0001 = sbx_neg.clone_staged_server("neg-v1-creation-0001")
        _strip_report_0002_from_creation_server(neg_0001)
        remote_server.deploy_release(
            cfg_neg, staged_server=neg_0001, release_id="neg-v1-creation-0001"
        )

        neg_0002_bad = sbx_neg.clone_staged_server("neg-v2-bad-report-fk")
        models_p = neg_0002_bad / "creation" / "models.py"
        models_before = models_p.read_text(encoding="utf-8")
        head, tail = models_before.split("class SyncedSessionReport(models.Model):", 1)
        tail_after = tail.replace("        db_constraint=False,\n", "", 1)
        self.assertNotEqual(tail_after, tail)
        models_p.write_text(
            head + "class SyncedSessionReport(models.Model):" + tail_after,
            encoding="utf-8",
        )

        mig2_p = neg_0002_bad / "creation" / "migrations" / "0002_syncedsessionreport.py"
        mig2_before = mig2_p.read_text(encoding="utf-8")
        mig2_after = mig2_before.replace("db_constraint=False, ", "")
        self.assertNotEqual(mig2_after, mig2_before)
        mig2_p.write_text(mig2_after, encoding="utf-8")

        remote_server.deploy_release(
            cfg_neg, staged_server=neg_0002_bad, release_id="neg-v2-bad-report-fk"
        )
        with self.assertRaisesRegex(
            DeployError,
            r"Extra table creation_syncedsessionreport has NO ACTION FK referencing creation_syncedsession",
        ):
            remote_server.rollback_release(cfg_neg, to_release="neg-v1-creation-0001")
        self.assertEqual(
            (sbx_neg.app_root / "current").resolve(),
            (sbx_neg.app_root / "releases" / "neg-v2-bad-report-fk").resolve(),
        )

    def test_random_spark_0003_rolls_back_to_0002_preserving_account_records_while_fk_rejects(
        self,
    ) -> None:
        import sqlite3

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

        # 1. Deploy release with creation 0001 + 0002 (before 0003_random_spark_account_sync)
        staged_0002 = sbx.clone_staged_server("v1-creation-0002")
        _strip_random_spark_0003_from_creation_server(staged_0002)
        remote_server.deploy_release(
            cfg, staged_server=staged_0002, release_id="v1-creation-0002"
        )

        # 2. Deploy release adding 0003_random_spark_account_sync (`db_constraint=False`)
        staged_0003 = sbx.clone_staged_server("v2-creation-0003")
        remote_server.deploy_release(
            cfg, staged_server=staged_0003, release_id="v2-creation-0003"
        )

        db_file = sbx.var_dir / "db.sqlite3"
        with sqlite3.connect(str(db_file)) as conn:
            conn.execute(
                """
                INSERT INTO creation_randomsparksyncstate (
                    user_id, last_sort_ts_us, list_revision, clear_epoch, updated_at
                ) VALUES (1, 1797938700999999, 5, 1, '2026-12-22T12:00:00Z')
                """
            )
            conn.execute(
                """
                INSERT INTO creation_randomsparkrecord (
                    user_id, entry_key, record_rev, is_deleted, prompt_text,
                    spark_text, is_verbatim, tags_json, source_id, source_label,
                    source_detail, source_url, sort_ts_us, created_at, updated_at
                ) VALUES (
                    1, 'spark_rollback_test_01', 2, 0, '电子 — 潮汐锁定',
                    '潮汐锁定', 0, '["电子"]', 'zhwiki', '中文维基百科',
                    '潮汐锁定', 'https://zh.wikipedia.org/wiki/%E6%BD%AE%E6%B1%90%E9%94%81%E5%AE%9A',
                    1797938700999999, '2026-12-22T12:00:00Z', '2026-12-22T12:00:00Z'
                )
                """
            )
            conn.execute(
                """
                INSERT INTO creation_randomsparkcustomtag (
                    user_id, tag, created_at
                ) VALUES (1, '电子', '2026-12-22T12:00:00Z')
                """
            )
            conn.commit()

        # 3. Code-only rollback to `v1-creation-0002` MUST succeed AND preserve all 3 tables' rows!
        remote_server.rollback_release(cfg, to_release="v1-creation-0002")
        self.assertEqual(
            (sbx.app_root / "current").resolve(),
            (sbx.app_root / "releases" / "v1-creation-0002").resolve(),
        )
        with sqlite3.connect(str(db_file)) as conn:
            rec_row = conn.execute(
                "SELECT entry_key, record_rev, prompt_text FROM creation_randomsparkrecord WHERE user_id = 1"
            ).fetchone()
            tag_row = conn.execute(
                "SELECT tag FROM creation_randomsparkcustomtag WHERE user_id = 1"
            ).fetchone()
            state_row = conn.execute(
                "SELECT list_revision, clear_epoch FROM creation_randomsparksyncstate WHERE user_id = 1"
            ).fetchone()
        self.assertEqual(rec_row, ("spark_rollback_test_01", 2, "电子 — 潮汐锁定"))
        self.assertEqual(tag_row, ("电子",))
        self.assertEqual(state_row, (5, 1))

        # 4. Negative control: removing `db_constraint=False` on RandomSparkRecord.user (`0003`)
        #    introduces an inbound NO ACTION FK on `accounts_user` -> rollback MUST be rejected!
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
        neg_0002 = sbx_neg.clone_staged_server("neg-v1-creation-0002")
        _strip_random_spark_0003_from_creation_server(neg_0002)
        remote_server.deploy_release(
            cfg_neg, staged_server=neg_0002, release_id="neg-v1-creation-0002"
        )

        neg_0003_bad = sbx_neg.clone_staged_server("neg-v2-bad-random-fk")
        models_p = neg_0003_bad / "creation" / "models.py"
        models_before = models_p.read_text(encoding="utf-8")
        head, tail = models_before.split("class RandomSparkRecord(models.Model):", 1)
        tail_after = tail.replace("        db_constraint=False,\n", "", 1)
        self.assertNotEqual(tail_after, tail)
        models_p.write_text(
            head + "class RandomSparkRecord(models.Model):" + tail_after,
            encoding="utf-8",
        )

        mig3_p = (
            neg_0003_bad
            / "creation"
            / "migrations"
            / "0003_random_spark_account_sync.py"
        )
        mig3_before = mig3_p.read_text(encoding="utf-8")
        mig3_head, mig3_tail = mig3_before.split("name='RandomSparkRecord',", 1)
        mig3_tail_after = mig3_tail.replace("db_constraint=False, ", "", 1)
        self.assertNotEqual(mig3_tail_after, mig3_tail)
        mig3_p.write_text(
            mig3_head + "name='RandomSparkRecord'," + mig3_tail_after,
            encoding="utf-8",
        )

        remote_server.deploy_release(
            cfg_neg, staged_server=neg_0003_bad, release_id="neg-v2-bad-random-fk"
        )
        with self.assertRaisesRegex(
            DeployError,
            r"Extra table creation_randomsparkrecord has NO ACTION FK referencing accounts_user",
        ):
            remote_server.rollback_release(cfg_neg, to_release="neg-v1-creation-0002")
        self.assertEqual(
            (sbx_neg.app_root / "current").resolve(),
            (sbx_neg.app_root / "releases" / "neg-v2-bad-random-fk").resolve(),
        )
