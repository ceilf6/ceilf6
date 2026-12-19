"""Regression tests verifying tokensig's db_constraint=False allows code-only rollback."""

from __future__ import annotations

import shutil
import stat
import unittest

from deploy import remote_server
from deploy.runtime import DeployConfig, DeployError
from deploy.tests.helpers import DeploySandbox


def _strip_tokensig_from_server(staged_server) -> None:
    """Turn a cloned server directory into a pre-tokensig release (v1)."""
    settings_py = staged_server / "config" / "settings.py"
    settings_py.write_text(
        settings_py.read_text(encoding="utf-8").replace(
            '    "tokensig.apps.TokenSigConfig",\n', ""
        ),
        encoding="utf-8",
    )
    urls_py = staged_server / "config" / "urls.py"
    urls_py.write_text(
        urls_py.read_text(encoding="utf-8").replace(
            '    path("api/tokensig/", include("tokensig.urls")),\n', ""
        ),
        encoding="utf-8",
    )
    tokensig_dir = staged_server / "tokensig"
    if tokensig_dir.exists():
        shutil.rmtree(tokensig_dir)


class TokenSigRollbackTests(unittest.TestCase):
    def test_tokensig_db_constraint_false_allows_code_only_rollback_and_default_fk_rejects(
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

        # 1. Deploy pre-tokensig release (v1)
        staged_v1 = sbx.clone_staged_server("v1-no-tokensig")
        _strip_tokensig_from_server(staged_v1)
        remote_server.deploy_release(cfg, staged_server=staged_v1, release_id="v1-no-tokensig")
        icon_map_path = sbx.app_root / "shared" / "tokensig-icon-map.json"
        self.assertFalse(icon_map_path.exists())

        # 2. Deploy current release with tokensig (db_constraint=False on TokenSigProfile.user)
        #    Must idempotently create shared/tokensig-icon-map.json (`{}` 0644) on legacy hosts!
        staged_v2 = sbx.clone_staged_server("v2-with-tokensig")
        remote_server.deploy_release(cfg, staged_server=staged_v2, release_id="v2-with-tokensig")
        self.assertTrue(icon_map_path.is_file())
        self.assertFalse(icon_map_path.is_symlink())
        self.assertEqual(icon_map_path.read_text(encoding="utf-8"), "{}\n")
        self.assertEqual(stat.S_IMODE(icon_map_path.stat().st_mode), 0o644)

        # Code-only rollback to v1 MUST succeed without --restore-db!
        remote_server.rollback_release(cfg, to_release="v1-no-tokensig")
        self.assertEqual(
            (sbx.app_root / "current").resolve(),
            (sbx.app_root / "releases" / "v1-no-tokensig").resolve(),
        )

        # 3. Negative control: changing TokenSigProfile.user to default db_constraint=True
        #    adds an inbound NO ACTION FK to accounts_user -> code-only rollback MUST be rejected!
        staged_v3_bad = sbx.clone_staged_server("v3-tokensig-bad-fk")
        for rel in (
            "tokensig/models.py",
            "tokensig/migrations/0001_initial.py",
        ):
            p = staged_v3_bad / rel
            p.write_text(
                p.read_text(encoding="utf-8").replace("db_constraint=False, ", "").replace("db_constraint=False,\n", ""),
                encoding="utf-8",
            )
        # Drop previous tokensig tables via a fresh sandbox for clean negative assertion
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
        _strip_tokensig_from_server(neg_v1)
        remote_server.deploy_release(cfg_neg, staged_server=neg_v1, release_id="neg-v1")
        remote_server.deploy_release(cfg_neg, staged_server=staged_v3_bad, release_id="neg-v2-bad-fk")

        with self.assertRaisesRegex(
            DeployError,
            r"Extra table tokensig_tokensigprofile has NO ACTION FK referencing accounts_user",
        ):
            remote_server.rollback_release(cfg_neg, to_release="neg-v1")
        self.assertEqual(
            (sbx_neg.app_root / "current").resolve(),
            (sbx_neg.app_root / "releases" / "neg-v2-bad-fk").resolve(),
        )

    def test_tokensig_0002_archived_devices_json_allows_code_only_rollback_to_0001(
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

        # 1. Construct a v2-0001-only release (strip 0002 migration + archived_devices_json field)
        staged_v2 = sbx.clone_staged_server("v2-0001-only")
        mig_0002 = (
            staged_v2
            / "tokensig"
            / "migrations"
            / "0002_tokensigprofile_archived_devices_json.py"
        )
        self.assertTrue(mig_0002.exists())
        mig_0002.unlink()
        self.assertFalse(mig_0002.exists())

        models_py = staged_v2 / "tokensig" / "models.py"
        models_before = models_py.read_text(encoding="utf-8")
        models_after = models_before.replace(
            '    archived_devices_json = models.TextField(\n'
            '        default="{}",\n'
            '        db_default="{}",\n'
            '        verbose_name="已解绑设备历史高水位 JSON",\n'
            '    )\n',
            "",
        )
        self.assertNotEqual(models_after, models_before)
        self.assertNotIn("archived_devices_json", models_after)
        models_py.write_text(models_after, encoding="utf-8")

        admin_py = staged_v2 / "tokensig" / "admin.py"
        admin_before = admin_py.read_text(encoding="utf-8")
        admin_after = admin_before.replace('        "archived_devices_json",\n', "")
        self.assertNotEqual(admin_after, admin_before)
        self.assertNotIn("archived_devices_json", admin_after)
        admin_py.write_text(admin_after, encoding="utf-8")
        remote_server.deploy_release(cfg, staged_server=staged_v2, release_id="v2-0001-only")

        # 2. Deploy current release with 0002_tokensigprofile_archived_devices_json
        #    Pre-populate live icon mappings and verify subsequent deploys record populated history & never overwrite them!
        icon_map_path = sbx.app_root / "shared" / "tokensig-icon-map.json"
        populated_marker = sbx.app_root / "shared" / ".tokensig-icon-map.populated"
        existing_map_payload = '{"cli_existing":{"img_v3_02e1_11111111":"img_v3_02187_22222222"}}\n'
        icon_map_path.write_text(existing_map_payload, encoding="utf-8")
        staged_v3 = sbx.clone_staged_server("v3-with-0002")
        remote_server.deploy_release(cfg, staged_server=staged_v3, release_id="v3-with-0002")
        self.assertEqual(icon_map_path.read_text(encoding="utf-8"), existing_map_payload)
        self.assertTrue(populated_marker.is_file())

        # 3. Accidental loss of a previously populated icon map MUST fail closed on BOTH deploy and rollback
        #    instead of silently auto-creating `{}` and reopening cross-app target key pass-through!
        icon_map_path.unlink()
        staged_v4 = sbx.clone_staged_server("v4-after-map-loss")
        with self.assertRaisesRegex(DeployError, "already-populated host"):
            remote_server.deploy_release(cfg, staged_server=staged_v4, release_id="v4-after-map-loss")
        self.assertFalse(icon_map_path.exists())
        with self.assertRaisesRegex(DeployError, "already-populated host"):
            remote_server.rollback_release(cfg, to_release="v2-0001-only")
        self.assertFalse(icon_map_path.exists())

        # Restoring valid backup recovers normal rollback!
        icon_map_path.write_text(existing_map_payload, encoding="utf-8")
        # 4. Pure code-only rollback back to v2-0001-only MUST succeed without --restore-db
        remote_server.rollback_release(cfg, to_release="v2-0001-only")
        self.assertEqual(
            (sbx.app_root / "current").resolve(),
            (sbx.app_root / "releases" / "v2-0001-only").resolve(),
        )
        self.assertEqual(icon_map_path.read_text(encoding="utf-8"), existing_map_payload)

        # 5. Explicit TOKENSIG_ICON_MAP_FILE in server.env is honored by _ensure_tokensig_icon_map_file!
        custom_map = sbx.app_root / "shared" / "custom-tokensig-map.json"
        with sbx.etc_env.open("a", encoding="utf-8") as fh:
            fh.write(f"\nTOKENSIG_ICON_MAP_FILE={custom_map}\n")
        staged_v5 = sbx.clone_staged_server("v5-custom-map-env")
        remote_server.deploy_release(cfg, staged_server=staged_v5, release_id="v5-custom-map-env")
        self.assertTrue(custom_map.is_file())
        self.assertEqual(custom_map.read_text(encoding="utf-8"), "{}\n")

        # 6. Concurrent upload lock exclusion (`r11-seat04-R1` & `r12-seat05-R2`):
        #    Even when `cfg.lock_file` (`REMOTE_LOCK_FILE`) is in a completely separate custom directory,
        #    `_ensure_tokensig_icon_map_file` and `sync_tokensig_icons._icon_map_lock_for` MUST resolve
        #    to the EXACT SAME co-located map lock path (`<map_dir>/.<map_name>.lock`)!
        import fcntl
        import os
        import sys
        import threading
        from pathlib import Path

        scripts_dir = str(Path(__file__).resolve().parents[2] / "scripts")
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        import sync_tokensig_icons as sti

        custom_deploy_lock_dir = sbx.var_dir / "custom_remote_lock_dir"
        custom_deploy_lock_dir.mkdir(parents=True, exist_ok=True)
        cfg_custom_lock = DeployConfig(
            app_root=sbx.app_root,
            etc_env=sbx.etc_env,
            var_dir=sbx.var_dir,
            lock_file=custom_deploy_lock_dir / "custom-deploy.lock",
            systemctl_bin=str(sbx.systemctl_bin),
            health_url=sbx.health_url,
            keep_releases=10,
            health_retries=10,
            health_interval=0.1,
            health_timeout=2.0,
        )
        _, _, deploy_resolved_lock = remote_server._resolve_tokensig_icon_map_target(
            cfg_custom_lock.app_root,
            {"TOKENSIG_ICON_MAP_FILE": str(custom_map)},
        )
        uploader_resolved_lock = Path(sti._icon_map_lock_for(str(custom_map)))
        self.assertEqual(deploy_resolved_lock, uploader_resolved_lock)
        self.assertNotEqual(deploy_resolved_lock.parent, cfg_custom_lock.lock_file.parent)

        map_lock_path = uploader_resolved_lock
        custom_marker = sbx.app_root / "shared" / ".custom-tokensig-map.json.populated"
        lock_fd = os.open(str(map_lock_path), os.O_CREAT | os.O_RDWR, 0o600)
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            # Simulate unverified candidate temporarily placed at custom_map while upload holds map_lock_path
            custom_map.write_text(existing_map_payload, encoding="utf-8")
            with self.assertRaisesRegex(DeployError, "Timed out"):
                remote_server._ensure_tokensig_icon_map_file(
                    cfg_custom_lock.app_root,
                    staged_server=staged_v5,
                    parsed_env={"TOKENSIG_ICON_MAP_FILE": str(custom_map)},
                    lock_timeout_sec=0.1,
                )
            self.assertFalse(custom_marker.exists())

            # Now simulate upload verification failing and rolling back to `{}` BEFORE releasing the lock!
            released = threading.Event()

            def _rollback_and_unlock() -> None:
                custom_map.write_text("{}\n", encoding="utf-8")
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
                released.set()

            timer = threading.Timer(0.1, _rollback_and_unlock)
            timer.start()
            remote_server._ensure_tokensig_icon_map_file(
                cfg_custom_lock.app_root,
                staged_server=staged_v5,
                parsed_env={"TOKENSIG_ICON_MAP_FILE": str(custom_map)},
                lock_timeout_sec=5.0,
            )
            timer.join(2.0)
            self.assertTrue(released.is_set())
            self.assertFalse(custom_marker.exists())
            self.assertEqual(custom_map.read_text(encoding="utf-8"), "{}\n")
        finally:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(lock_fd)
