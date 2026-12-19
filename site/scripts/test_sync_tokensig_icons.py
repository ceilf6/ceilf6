"""Unit tests for `sync_tokensig_icons.py` (uses synthetic temp fixtures; zero dependency on `site/public/tokensig-icons`)."""

from __future__ import annotations

import hashlib
import http.server
import io
import json
import socketserver
import threading
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import sync_tokensig_icons as sti

# Minimal valid PNG (8-byte magic + minimal chunk header) and GIF89a bytes
FAKE_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
FAKE_GIF = b"GIF89a" + b"\x01\x00\x01\x00\x00\x00\x00;"

SCRIPT_DIR = Path(__file__).resolve().parent
SITE_DIR = SCRIPT_DIR.parent


class SyncTokenSigIconsUnitTests(unittest.TestCase):
    def test_01_magic_detection_and_key_validation(self) -> None:
        self.assertEqual(sti.detect_image_ext(FAKE_PNG), "png")
        self.assertEqual(sti.detect_image_ext(FAKE_GIF), "gif")
        self.assertEqual(sti.detect_image_ext(b"GIF87a123456"), "gif")
        with self.assertRaises(sti.InvalidImageFormatError):
            sti.detect_image_ext(b"<!doctype html><html>404</html>")
        with self.assertRaises(sti.InvalidImageFormatError):
            sti.detect_image_ext(b"")

        sti.validate_icon_key("img_v3_02e1_cf42a888-b257-4f5a-9ad7-22317623e75g")
        for bad in ("", "../etc/passwd", "img_short", "not_img_1234567890", "img_v3_bad/slash"):
            with self.assertRaises(ValueError):
                sti.validate_icon_key(bad)

    def test_02_export_legacy_manifest_and_seed_integrity(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            seed_dir = root / "seed"
            seed_dir.mkdir()
            k_png = "img_v3_02e1_11111111-2222-3333-4444-55555555555g"
            k_gif = "img_v3_02e1_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeeg"
            (seed_dir / f"{k_png}.png").write_bytes(FAKE_PNG)
            (seed_dir / f"{k_gif}.gif").write_bytes(FAKE_GIF)

            manifest_path = root / "legacy.json"
            items = sti.export_legacy_manifest(seed_dir, manifest_path)
            self.assertEqual(
                items,
                [
                    {"k": k_png, "e": "png"},
                    {"k": k_gif, "e": "gif"},
                ],
            )

            presets = {
                "result": [
                    {
                        "name": "本  月  热  门",
                        "images": [
                            {"key": k_png, "description": "TOP 1"},
                            {"key": k_gif, "description": "TOP 2"},
                        ],
                    },
                    {
                        "name": "蜡笔小新",
                        "images": [
                            {"key": k_gif, "description": "动感超人"},
                            {"key": "img_v3_02h9_new_shinchan_0001", "description": ""},
                        ],
                    },
                ]
            }
            presets_file = root / "presets-raw.json"
            presets_file.write_text(json.dumps(presets, ensure_ascii=False), encoding="utf-8")

            out_dir = root / "out"
            preset_keys_file = root / "preset_keys.json"
            lock_file = root / "lock.json"
            icon_map_file = root / "map.json"
            icon_map_file.write_text(
                json.dumps({"cli_primary": {k_png: "img_v3_02187_mapped_png"}}),
                encoding="utf-8",
            )

            downloaded: list[str] = []

            def fake_download(key: str) -> bytes:
                downloaded.append(key)
                return FAKE_PNG

            catalog = sti.build_catalog(
                out_dir=out_dir,
                presets_file=presets_file,
                seed_dir=seed_dir,
                legacy_manifest_file=manifest_path,
                preset_keys_file=preset_keys_file,
                write_preset_keys=True,
                lock_file=lock_file,
                write_lock_file=True,
                icon_map_file=icon_map_file,
                primary_app_id="cli_primary",
                min_groups=2,
                min_unique=3,
                downloader=fake_download,
            )

            # Seeded files must NOT be re-downloaded
            self.assertEqual(downloaded, ["img_v3_02h9_new_shinchan_0001"])
            self.assertEqual(catalog["groups"][0]["name"], "本月热门")
            # Cross-group description inheritance on k_gif ("TOP 2 · 动感超人")
            self.assertIn("动感超人", catalog["groups"][0]["images"][1]["d"])
            self.assertEqual(catalog["groups"][0]["images"][1]["e"], "gif")
            # Empty description puzzle fallback
            self.assertEqual(catalog["groups"][1]["images"][1]["d"], "蜡笔小新 #2")
            self.assertEqual(catalog["primaryAppId"], "cli_primary")
            self.assertEqual(catalog["primaryAppMappedKeys"], [k_png])

            # Missing primary_app_id when icon_map_file is given must fail
            with self.assertRaises(ValueError):
                sti.build_catalog(
                    out_dir=out_dir,
                    presets_file=presets_file,
                    legacy_manifest_file=manifest_path,
                    preset_keys_file=preset_keys_file,
                    icon_map_file=icon_map_file,
                    primary_app_id="",
                    min_groups=2,
                    min_unique=3,
                    downloader=fake_download,
                )

            # Non-existent primary_app_id in map must fail instead of silently emitting []
            with self.assertRaises(KeyError):
                sti.build_catalog(
                    out_dir=out_dir,
                    presets_file=presets_file,
                    legacy_manifest_file=manifest_path,
                    preset_keys_file=preset_keys_file,
                    icon_map_file=icon_map_file,
                    primary_app_id="cli_unknown",
                    min_groups=2,
                    min_unique=3,
                    downloader=fake_download,
                )

            # Missing --presets-file must raise FileNotFoundError and NEVER fall back to network
            with self.assertRaises(FileNotFoundError):
                sti.build_catalog(
                    out_dir=out_dir,
                    presets_file=root / "does-not-exist.json",
                    preset_keys_file=preset_keys_file,
                    min_groups=1,
                    min_unique=1,
                    downloader=fake_download,
                )

            # Tampered lock_file sha256 must fail
            bad_lock = root / "bad_lock.json"
            bad_lock.write_text(
                json.dumps({"presetsSha256": "0" * 64, "uniqueIcons": 3, "totalGroups": 2, "totalItems": 4}),
                encoding="utf-8",
            )
            with self.assertRaises(ValueError):
                sti.build_catalog(
                    out_dir=out_dir,
                    presets_file=presets_file,
                    lock_file=bad_lock,
                    preset_keys_file=preset_keys_file,
                    min_groups=2,
                    min_unique=3,
                    downloader=fake_download,
                )

            # Legacy manifest mismatch (missing key or wrong extension) must fail
            bad_legacy = root / "bad_legacy.json"
            bad_legacy.write_text(json.dumps([{"k": k_png, "e": "gif"}]), encoding="utf-8")
            with self.assertRaises(ValueError):
                sti.build_catalog(
                    out_dir=out_dir,
                    presets_file=presets_file,
                    legacy_manifest_file=bad_legacy,
                    preset_keys_file=preset_keys_file,
                    min_groups=2,
                    min_unique=3,
                    downloader=fake_download,
                )

            # Upstream corrupt JSON or lock mismatch MUST NOT overwrite an existing frozen write_presets_file!
            frozen_copy = root / "frozen-presets.json"
            orig_frozen_bytes = presets_file.read_bytes()
            frozen_copy.write_bytes(orig_frozen_bytes)
            with mock.patch.object(sti, "_http_get_bytes", return_value=b"{corrupt-upstream-json"):
                with self.assertRaises(ValueError):
                    sti.build_catalog(
                        out_dir=out_dir,
                        write_presets_file=frozen_copy,
                        lock_file=lock_file,
                        min_groups=2,
                        min_unique=3,
                        downloader=fake_download,
                    )
            self.assertEqual(frozen_copy.read_bytes(), orig_frozen_bytes)

            drifted_upstream = json.dumps({"result": presets["result"][:1]}).encode("utf-8")
            with mock.patch.object(sti, "_http_get_bytes", return_value=drifted_upstream):
                with self.assertRaises(ValueError):
                    sti.build_catalog(
                        out_dir=out_dir,
                        write_presets_file=frozen_copy,
                        lock_file=lock_file,
                        min_groups=1,
                        min_unique=1,
                        downloader=fake_download,
                    )
            self.assertEqual(frozen_copy.read_bytes(), orig_frozen_bytes)

    def test_03_committed_manifests_consistency(self) -> None:
        legacy_path = SCRIPT_DIR / "tokensig_legacy_icons.json"
        lock_path = SCRIPT_DIR / "tokensig_catalog_lock.json"
        preset_path = SITE_DIR / "server" / "tokensig" / "preset_icon_keys.json"
        self.assertTrue(legacy_path.is_file(), f"Missing {legacy_path}")
        self.assertTrue(lock_path.is_file(), f"Missing {lock_path}")
        self.assertTrue(preset_path.is_file(), f"Missing {preset_path}")

        legacy = json.loads(legacy_path.read_text(encoding="utf-8"))
        lock = json.loads(lock_path.read_text(encoding="utf-8"))
        presets = json.loads(preset_path.read_text(encoding="utf-8"))

        self.assertEqual(len(legacy), 95)
        self.assertEqual(sum(1 for item in legacy if item["e"] == "gif"), 4)
        self.assertGreaterEqual(len(presets), 1397)
        self.assertEqual(len(presets), lock["uniqueIcons"])
        preset_set = set(presets)
        for item in legacy:
            sti.validate_icon_key(item["k"])
            self.assertIn(item["k"], preset_set)

    def test_04_nginx_snippet_patch_and_rollback_on_verify_failure(self) -> None:
        original = (
            "# Header comment\n"
            "location ^~ /django-static/ {\n"
            "    alias /opt/wangjinghong/current/server/staticfiles/;\n"
            "}\n"
            "location ^~ /my-custom-admin-console/ {\n"
            "    proxy_pass http://127.0.0.1:8000;\n"
            "}\n"
        )
        patched = sti.patch_nginx_snippet_text(original)
        self.assertIn("# BEGIN tokensig-icons", patched)
        self.assertIn("# END tokensig-icons", patched)
        self.assertIn("location = /tokensig-icons/catalog.json", patched)
        self.assertIn("location ^~ /tokensig-icons/", patched)
        self.assertIn("location ^~ /my-custom-admin-console/", patched)
        # Cache-Control must NOT use `always` (so 404 responses are not cached for 1 year)
        for line in patched.splitlines():
            if "Cache-Control" in line and ("31536000" in line or "max-age=300" in line):
                self.assertNotIn("always", line)
            if "X-Content-Type-Options" in line:
                self.assertIn("always", line)
        # Idempotent re-application
        self.assertEqual(sti.patch_nginx_snippet_text(patched), patched)

        # Bootstrap template site/deploy/nginx-wangjinghong.conf MUST NOT pre-enable /tokensig-icons/ before rsync-ecs,
        # and applying patch_nginx_snippet_text to it must insert NGINX_TOKENSIG_BLOCK cleanly!
        deploy_tpl = (SITE_DIR / "deploy" / "nginx-wangjinghong.conf").read_text(encoding="utf-8")
        self.assertNotIn(sti.NGINX_MARKER_BEGIN, deploy_tpl)
        uncommented_tpl = "\n".join(
            line for line in deploy_tpl.splitlines() if not line.lstrip().startswith("#")
        )
        self.assertNotIn("/tokensig-icons/", uncommented_tpl)
        patched_tpl = sti.patch_nginx_snippet_text(deploy_tpl)
        self.assertIn(sti.NGINX_TOKENSIG_BLOCK, patched_tpl)

        # Readiness polling: 2 transient false probes during worker HUP reload followed by ready -> succeeds without rollback!
        probe_attempts = {"n": 0}
        verify_kwargs_seen: dict[str, object] = {}
        ok_calls: list[str] = []

        def flaky_prober() -> bool:
            probe_attempts["n"] += 1
            return probe_attempts["n"] >= 3

        def _snippet_probe_json(text: str) -> str:
            raw = text.encode("utf-8")
            return json.dumps({"sha256": hashlib.sha256(raw).hexdigest(), "text": text})

        def ok_ssh(remote_host: str, ssh_key: str | None, remote_cmd: str) -> str:
            ok_calls.append(remote_cmd)
            if "raw = p.read_bytes()" in remote_cmd:
                return _snippet_probe_json(original)
            return "ok"

        res = sti.transactional_patch_nginx_snippet(
            remote_host="root@example",
            ssh_key="/tmp/fake_key",
            origin_ip="203.0.113.10",
            legacy_manifest=[],
            sleep_fn=lambda _: None,
            readiness_prober=flaky_prober,
            ssh_runner=ok_ssh,
            scp_writer=lambda *a, **kw: ok_calls.append("scp_write"),
            verifier=lambda **kw: (verify_kwargs_seen.update(kw), {"ok": True})[1],
        )
        self.assertEqual(res, {"ok": True})
        self.assertEqual(probe_attempts["n"], 3)
        self.assertTrue(verify_kwargs_seen.get("check_all_icons"))
        self.assertTrue(verify_kwargs_seen.get("check_api_health"))
        self.assertFalse(any(".rollback-" in c for c in ok_calls if "NGINX_ROLLBACK_SKIPPED" in c))

        # Transactional rollback test + real bash execution of Nginx CAS apply & rollback scripts!
        calls: list[str] = []

        def fake_ssh(remote_host: str, ssh_key: str | None, remote_cmd: str) -> str:
            calls.append(remote_cmd)
            if "raw = p.read_bytes()" in remote_cmd:
                return _snippet_probe_json(original)
            return "ok"

        with self.assertRaises(RuntimeError):
            sti.transactional_patch_nginx_snippet(
                remote_host="root@example",
                ssh_key="/tmp/fake_key",
                origin_ip="203.0.113.10",
                legacy_manifest=[],
                sleep_fn=lambda _: None,
                readiness_prober=lambda: True,
                ssh_runner=fake_ssh,
                scp_writer=lambda *a, **kw: calls.append("scp_write"),
                verifier=lambda **kw: (_ for _ in ()).throw(RuntimeError("origin 404 on non-first new icon")),
            )
        joined = "\n".join(calls)
        self.assertIn("flock -w 30", joined)
        self.assertIn("cp -p", joined)
        self.assertTrue(any("NGINX_ROLLBACK_SKIPPED_CONCURRENT_EDIT_OR_BAD_BACKUP" in c for c in calls))

        # Execute generated Nginx apply & rollback bash scripts directly in a real temp directory!
        import subprocess

        with tempfile.TemporaryDirectory() as ntd:
            nroot = Path(ntd)
            snip = nroot / "wangjinghong-api.conf"
            snip.write_text(original, encoding="utf-8")
            orig_sha = hashlib.sha256(original.encode("utf-8")).hexdigest()
            patched_sha = hashlib.sha256(patched.encode("utf-8")).hexdigest()
            cand = nroot / "cand.tmp"
            bak = nroot / "snip.bak"
            rb_tmp = nroot / "snip.rb"

            # 1) Concurrent edit before apply -> exits 42 without overwriting concurrent change
            cand.write_text(patched, encoding="utf-8")
            snip.write_text(original + "# concurrent edit\n", encoding="utf-8")
            apply_sh = sti._build_nginx_apply_inner_bash(
                snippet_path=str(snip),
                remote_tmp=str(cand),
                backup_path=str(bak),
                rollback_tmp=str(rb_tmp),
                orig_sha256=orig_sha,
                patched_sha256=patched_sha,
                nginx_reload_cmd="true",
            )
            p_cas_fail = subprocess.run(["bash", "-c", apply_sh], capture_output=True, text=True)
            self.assertEqual(p_cas_fail.returncode, 42)
            self.assertIn("# concurrent edit", snip.read_text(encoding="utf-8"))

            # 2) Clean apply succeeds, then concurrent edit during verify prevents rollback from clobbering!
            snip.write_text(original, encoding="utf-8")
            cand.write_text(patched, encoding="utf-8")
            p_apply_ok = subprocess.run(["bash", "-c", apply_sh], capture_output=True, text=True)
            self.assertEqual(p_apply_ok.returncode, 0, p_apply_ok.stderr)
            self.assertEqual(snip.read_text(encoding="utf-8"), patched)

            concurrent_during_verify = patched + "\n# admin hotfix during verify\n"
            snip.write_text(concurrent_during_verify, encoding="utf-8")
            rb_sh = sti._build_nginx_rollback_inner_bash(
                snippet_path=str(snip),
                remote_tmp=str(cand),
                backup_path=str(bak),
                rollback_tmp=str(rb_tmp),
                orig_sha256=orig_sha,
                patched_sha256=patched_sha,
                nginx_reload_cmd="true",
            )
            p_rb_skip = subprocess.run(["bash", "-c", rb_sh], capture_output=True, text=True)
            self.assertEqual(p_rb_skip.returncode, 42)
            self.assertEqual(snip.read_text(encoding="utf-8"), concurrent_during_verify)

            # 3) Normal rollback when snippet still matches patched_sha restores exact original!
            snip.write_text(patched, encoding="utf-8")
            p_rb_ok = subprocess.run(["bash", "-c", rb_sh], capture_output=True, text=True)
            self.assertEqual(p_rb_ok.returncode, 0, p_rb_ok.stderr)
            self.assertEqual(snip.read_text(encoding="utf-8"), original)

    def test_05_rsync_ecs_whitelist_and_remote_preset_sha_gate(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out_dir = root / "out"
            out_dir.mkdir()
            k1 = "img_v3_02e1_11111111-2222-3333-4444-55555555555g"
            (out_dir / f"{k1}.png").write_bytes(FAKE_PNG)
            # Non-whitelisted private files accidentally placed in out_dir
            (out_dir / "presets-raw.json").write_text("{}", encoding="utf-8")
            (out_dir / "upload-checkpoint.json").write_text("{}", encoding="utf-8")
            catalog_data = {
                "version": 1,
                "totalGroups": 1,
                "totalItems": 1,
                "uniqueIcons": 1,
                "groups": [{"name": "热门", "images": [{"k": k1, "d": "TOP 1", "e": "png"}]}],
            }
            (out_dir / "catalog.json").write_text(json.dumps(catalog_data), encoding="utf-8")
            preset_file = root / "preset_keys.json"
            preset_bytes = json.dumps([k1]).encode("utf-8")
            preset_file.write_bytes(preset_bytes)
            expected_sha = hashlib.sha256(preset_bytes).hexdigest()

            allowed_files = sti.collect_whitelisted_public_files(out_dir)
            self.assertEqual([p.name for p in allowed_files], [f"{k1}.png"])

            # Remote SHA mismatch must abort before rsync
            with self.assertRaises(ValueError):
                sti.rsync_to_ecs(
                    out_dir=out_dir,
                    preset_keys_file=preset_file,
                    remote_host="root@example",
                    ssh_key=None,
                    ssh_runner=lambda *a: "deadbeef" * 8,
                    cmd_runner=lambda *a, **kw: None,
                )

            # Matching SHA succeeds and only transfers whitelisted icon files + catalog.json
            transferred_cmds: list[list[str]] = []
            ssh_cmds: list[str] = []

            def fake_rsync_ssh(_h: str, _k: str | None, cmd: str) -> str:
                ssh_cmds.append(cmd)
                return expected_sha if "sha256sum " in cmd else "ok"

            sti.rsync_to_ecs(
                out_dir=out_dir,
                preset_keys_file=preset_file,
                remote_host="root@example",
                ssh_key=None,
                ssh_runner=fake_rsync_ssh,
                cmd_runner=lambda argv, **kw: transferred_cmds.append(list(argv)),
            )
            self.assertTrue(len(transferred_cmds) >= 2)
            for cmd in transferred_cmds:
                self.assertIn("-rptz", cmd)
                self.assertNotIn("-rlptz", cmd)
                self.assertNotIn("--chown=root:root", cmd)
            self.assertTrue(any("chown -R root:root" in c for c in ssh_cmds))
            flat = " ".join(" ".join(c) for c in transferred_cmds)
            self.assertNotIn("presets-raw.json", flat)
            self.assertNotIn("upload-checkpoint.json", flat)

            # Symlinked icon in local cache or remote static dir MUST be rejected (`r08-seat02-R7`)!
            real_png_outside = root / "outside_valid.png"
            real_png_outside.write_bytes(FAKE_PNG)
            (out_dir / f"{k1}.png").unlink()
            (out_dir / f"{k1}.png").symlink_to(real_png_outside)
            with self.assertRaisesRegex(ValueError, "symlink"):
                sti.collect_whitelisted_public_files(out_dir)
            with self.assertRaisesRegex(ValueError, "symlink"):
                sti.rsync_to_ecs(
                    out_dir=out_dir,
                    preset_keys_file=preset_file,
                    remote_host="root@example",
                    ssh_key=None,
                    ssh_runner=fake_rsync_ssh,
                    cmd_runner=lambda *a, **kw: None,
                )
            (out_dir / f"{k1}.png").unlink()
            (out_dir / f"{k1}.png").write_bytes(FAKE_PNG)

            # Execute the REAL system `rsync` binary locally with the exact flags used by `rsync_to_ecs`
            # so macOS openrsync (protocol 29) & GNU rsync compatibility is verified in CI and dev!
            import shutil
            import subprocess

            rsync_bin = shutil.which("rsync")
            self.assertIsNotNone(rsync_bin, "System rsync binary must exist")
            local_dst = root / "real_rsync_dst"
            local_dst.mkdir()
            list_file = root / "files.lst"
            list_file.write_text(f"{k1}.png\n", encoding="utf-8")
            subprocess.run(
                [
                    "rsync",
                    "-rptz",
                    "--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r",
                    f"--files-from={list_file}",
                    f"{out_dir}/",
                    f"{local_dst}/",
                ],
                check=True,
            )
            subprocess.run(
                [
                    "rsync",
                    "-rptz",
                    "--chmod=Fu=rw,Fgo=r",
                    str(out_dir / "catalog.json"),
                    str(local_dst / ".catalog.json.tmp"),
                ],
                check=True,
            )
            self.assertTrue((local_dst / f"{k1}.png").is_file())
            self.assertTrue((local_dst / ".catalog.json.tmp").is_file())
            self.assertFalse((local_dst / "presets-raw.json").exists())

            # Remote publish inner bash MUST reject any symlink inside remote_dir (`rc == 45`)
            (local_dst / "sneaky_link.png").symlink_to(real_png_outside)
            cat_raw = (local_dst / ".catalog.json.tmp").read_bytes()
            sh_sym_reject = sti._build_catalog_publish_inner_bash(
                remote_dir=str(local_dst),
                remote_tmp=str(local_dst / ".catalog.json.tmp"),
                remote_final=str(local_dst / "catalog.json"),
                catalog_sha256=hashlib.sha256(cat_raw).hexdigest(),
                chown_cmd="true",
                owner_check_cmd="true",
                reader_check_cmd="true",
            )
            r_sym = subprocess.run(["bash", "-c", sh_sym_reject], capture_output=True, text=True)
            self.assertEqual(r_sym.returncode, 45)

    def test_06_verify_public_catalog_all_icons_and_404_no_immutable_cache(self) -> None:
        k_png = "img_v3_02e1_11111111-2222-3333-4444-55555555555g"
        k_gif = "img_v3_02e1_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeeg"
        k_tail = "img_v3_02h9_99999999-8888-7777-6666-55555555555g"
        catalog_payload = {
            "version": 1,
            "totalGroups": 1,
            "totalItems": 3,
            "uniqueIcons": 3,
            "primaryAppId": "cli_primary",
            "primaryAppMappedKeys": [k_png, k_gif, k_tail],
            "groups": [
                {
                    "name": "本月热门",
                    "images": [
                        {"k": k_png, "d": "TOP 1", "e": "png"},
                        {"k": k_gif, "d": "TOP 2", "e": "gif"},
                        {"k": k_tail, "d": "TOP 3", "e": "png"},
                    ],
                }
            ],
        }
        leak_immutable_on_404 = {"enabled": False}
        fail_tail_icon = {"enabled": False}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path == "/tokensig-icons/catalog.json":
                    body = json.dumps(catalog_payload).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "public, max-age=300")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/api/me/":
                    body = json.dumps({"user": None}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == f"/tokensig-icons/{k_png}.png":
                    self.send_response(200)
                    self.send_header("Content-Type", "image/png")
                    self.send_header("Cache-Control", "public, max-age=31536000, immutable")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    self.end_headers()
                    self.wfile.write(FAKE_PNG)
                elif self.path == f"/tokensig-icons/{k_tail}.png" and not fail_tail_icon["enabled"]:
                    self.send_response(200)
                    self.send_header("Content-Type", "image/png")
                    self.send_header("Cache-Control", "public, max-age=31536000, immutable")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    self.end_headers()
                    self.wfile.write(FAKE_PNG)
                elif self.path == f"/tokensig-icons/{k_gif}.gif":
                    self.send_response(200)
                    self.send_header("Content-Type", "image/gif")
                    self.send_header("Cache-Control", "public, max-age=31536000, immutable")
                    self.send_header("X-Content-Type-Options", "nosniff")
                    self.end_headers()
                    self.wfile.write(FAKE_GIF)
                else:
                    self.send_response(404)
                    if leak_immutable_on_404["enabled"]:
                        self.send_header("Cache-Control", "public, max-age=31536000, immutable")
                    self.end_headers()
                    self.wfile.write(b"not found")

        with socketserver.TCPServer(("127.0.0.1", 0), Handler) as httpd:
            port = httpd.server_address[1]
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                base_url = f"http://127.0.0.1:{port}"
                legacy = [{"k": k_png, "e": "png"}, {"k": k_gif, "e": "gif"}]
                summary = sti.verify_public_catalog(
                    base_url=base_url,
                    legacy_items=legacy,
                    strict_headers=True,
                    check_all_icons=True,
                    check_api_health=True,
                    min_groups=1,
                    min_unique=3,
                    expect_primary_mapped_count=3,
                )
                self.assertEqual(summary["legacy_checked"], 2)
                self.assertEqual(summary["legacy_gif_checked"], 1)
                self.assertEqual(summary["total_icons_checked"], 3)
                self.assertTrue(summary["not_found_cache_clean"])

                # Legacy manifest extension conflict or missing key vs public catalog.json MUST fail immediately!
                with self.assertRaisesRegex(ValueError, "extension mismatch"):
                    sti.verify_public_catalog(
                        base_url=base_url,
                        legacy_items=[{"k": k_gif, "e": "png"}],
                        strict_headers=True,
                        check_all_icons=True,
                        min_groups=1,
                        min_unique=3,
                    )
                with self.assertRaisesRegex(ValueError, "missing from public catalog"):
                    sti.verify_public_catalog(
                        base_url=base_url,
                        legacy_items=[{"k": "img_v3_02e1_missing_legacy_key_001", "e": "png"}],
                        strict_headers=True,
                        check_all_icons=True,
                        min_groups=1,
                        min_unique=3,
                    )

                # Non-first non-legacy icon returning 404 MUST fail check_all_icons=True (and trigger Nginx rollback!)
                fail_tail_icon["enabled"] = True
                with self.assertRaises(ValueError):
                    sti.verify_public_catalog(
                        base_url=base_url,
                        legacy_items=legacy,
                        strict_headers=True,
                        check_all_icons=True,
                        min_groups=1,
                        min_unique=3,
                    )

                # Empty/invalid origin_ip or HTTP base_url MUST be rejected BEFORE any remote SSH/SCP!
                precheck_calls: list[str] = []
                for bad_ip, bad_url in (
                    ("", "https://www.wangjinghong.com"),
                    ("   ", "https://www.wangjinghong.com"),
                    ("not-an-ip", "https://www.wangjinghong.com"),
                    ("127.0.0.1", base_url),
                ):
                    with self.assertRaises(ValueError):
                        sti.transactional_patch_nginx_snippet(
                            remote_host="root@example",
                            ssh_key=None,
                            origin_ip=bad_ip,
                            legacy_manifest=legacy,
                            base_url=bad_url,
                            ssh_runner=lambda *a: (precheck_calls.append("ssh"), "ok")[1],
                            scp_writer=lambda *a, **kw: precheck_calls.append("scp"),
                        )
                self.assertEqual(precheck_calls, [])

                # _probe_url with origin_ip MUST reject http:// or empty origin_ip without falling back to opener!
                with mock.patch.object(sti, "_build_direct_opener") as m_opener:
                    with self.assertRaises(ValueError):
                        sti._probe_url("http://example.invalid", "/tokensig-icons/catalog.json", origin_ip="127.0.0.1")
                    with self.assertRaises(ValueError):
                        sti._probe_url("https://www.wangjinghong.com", "/tokensig-icons/catalog.json", origin_ip="  ")
                    m_opener.assert_not_called()

                # _OriginPinnedHTTPSConnection MUST bind TCP strictly to (origin_ip, port) and TLS SNI + Host to base_url!
                captured_tcp: list[tuple[str, int]] = []
                captured_sni: list[str | None] = []
                captured_req_headers: list[dict[str, str]] = []

                class _FakeWrappedSock:
                    def close(self) -> None:
                        return

                class _FakeSSLContext:
                    def wrap_socket(self, sock: object, server_hostname: str | None = None) -> _FakeWrappedSock:
                        captured_sni.append(server_hostname)
                        return _FakeWrappedSock()

                class _FakeHTTPResp:
                    status = 200

                    def getheaders(self) -> list[tuple[str, str]]:
                        return [("Cache-Control", "public, max-age=300")]

                    def read(self) -> bytes:
                        return b'{"ok":true}'

                with (
                    mock.patch.object(
                        sti.socket,
                        "create_connection",
                        side_effect=lambda addr, *_a: (captured_tcp.append(addr), object())[1],
                    ),
                    mock.patch.object(sti, "_build_ssl_context", return_value=_FakeSSLContext()),
                    mock.patch.object(
                        sti._OriginPinnedHTTPSConnection,
                        "request",
                        autospec=True,
                        side_effect=lambda self_conn, _m, _p, headers=None: (
                            self_conn.connect(),
                            captured_req_headers.append(dict(headers or {})),
                        )[0],
                    ),
                    mock.patch.object(
                        sti._OriginPinnedHTTPSConnection,
                        "getresponse",
                        return_value=_FakeHTTPResp(),
                    ),
                ):
                    st_pin, hdr_pin, raw_pin = sti._probe_url(
                        "https://www.wangjinghong.com:8443",
                        "/tokensig-icons/catalog.json",
                        origin_ip="127.0.0.1",
                    )
                self.assertEqual(st_pin, 200)
                self.assertEqual(raw_pin, b'{"ok":true}')
                self.assertIn("max-age=300", hdr_pin.get("cache-control", ""))
                self.assertEqual(captured_tcp, [("127.0.0.1", 8443)])
                self.assertEqual(captured_sni, ["www.wangjinghong.com"])
                self.assertEqual(captured_req_headers[0]["Host"], "www.wangjinghong.com:8443")

                rb_calls: list[str] = []
                snip_sample = "location ^~ /api/ {}\n"
                snip_sample_json = json.dumps(
                    {
                        "sha256": hashlib.sha256(snip_sample.encode("utf-8")).hexdigest(),
                        "text": snip_sample,
                    }
                )
                with self.assertRaises(RuntimeError):
                    sti.transactional_patch_nginx_snippet(
                        remote_host="root@example",
                        ssh_key=None,
                        origin_ip="127.0.0.1",
                        legacy_manifest=legacy,
                        base_url="https://www.wangjinghong.com",
                        min_groups=1,
                        min_unique=3,
                        sleep_fn=lambda _: None,
                        readiness_prober=lambda: True,
                        verifier=lambda **kw: sti.verify_public_catalog(
                            **{**kw, "base_url": base_url, "origin_ip": None}
                        ),
                        ssh_runner=lambda _h, _k, cmd: (
                            rb_calls.append(cmd),
                            snip_sample_json if "raw = p.read_bytes()" in cmd else "ok",
                        )[1],
                        scp_writer=lambda *a, **kw: rb_calls.append("scp"),
                    )
                self.assertTrue(any(".rollback-" in c for c in rb_calls))
                fail_tail_icon["enabled"] = False

                # verify_public_catalog MUST check primaryAppId, duplicate mapped keys, and out-of-catalog mapped keys!
                summary_app = sti.verify_public_catalog(
                    base_url=base_url,
                    legacy_items=legacy,
                    strict_headers=True,
                    min_groups=1,
                    min_unique=3,
                    expect_primary_mapped_count=3,
                    expect_primary_app_id="cli_primary",
                )
                self.assertEqual(summary_app["unique_icons"], 3)

                with self.assertRaisesRegex(ValueError, "primaryAppId"):
                    sti.verify_public_catalog(
                        base_url=base_url,
                        legacy_items=legacy,
                        strict_headers=True,
                        min_groups=1,
                        min_unique=3,
                        expect_primary_app_id="cli_wrong_app",
                    )

                orig_mapped = list(catalog_payload["primaryAppMappedKeys"])  # type: ignore[arg-type]
                try:
                    # Duplicate keys totaling 3 MUST be rejected even when count == 3!
                    catalog_payload["primaryAppMappedKeys"] = [k_png, k_png, k_png]
                    with self.assertRaisesRegex(ValueError, "duplicate"):
                        sti.verify_public_catalog(
                            base_url=base_url,
                            legacy_items=legacy,
                            strict_headers=True,
                            min_groups=1,
                            min_unique=3,
                            expect_primary_mapped_count=3,
                        )
                    # Key outside catalog groups MUST be rejected!
                    catalog_payload["primaryAppMappedKeys"] = [
                        k_png,
                        k_gif,
                        "img_v3_02e1_outside_catalog_key_99",
                    ]
                    with self.assertRaisesRegex(ValueError, "outside catalog"):
                        sti.verify_public_catalog(
                            base_url=base_url,
                            legacy_items=legacy,
                            strict_headers=True,
                            min_groups=1,
                            min_unique=3,
                            expect_primary_mapped_count=3,
                        )
                finally:
                    catalog_payload["primaryAppMappedKeys"] = orig_mapped

                # Expect mapped count mismatch fails
                with self.assertRaises(ValueError):
                    sti.verify_public_catalog(
                        base_url=base_url,
                        legacy_items=legacy,
                        strict_headers=True,
                        min_groups=1,
                        min_unique=3,
                        expect_primary_mapped_count=99,
                    )

                # If 404 leaks immutable Cache-Control, strict origin check must fail
                leak_immutable_on_404["enabled"] = True
                with self.assertRaises(ValueError):
                    sti.verify_public_catalog(
                        base_url=base_url,
                        legacy_items=legacy,
                        strict_headers=True,
                        min_groups=1,
                        min_unique=3,
                    )
            finally:
                httpd.shutdown()

    def test_07_feishu_incremental_upload_remote_merge_systemd_run_and_catalog_refresh(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out_dir = root / "out"
            ckpt_dir = root / "ckpt"
            out_dir.mkdir()
            ckpt_dir.mkdir()
            k_done = "img_v3_02e1_11111111-2222-3333-4444-55555555555g"
            k_new1 = "img_v3_02h9_22222222-3333-4444-5555-66666666666g"
            k_new2 = "img_v3_02lk_33333333-4444-5555-6666-77777777777g"
            for k in (k_done, k_new1, k_new2):
                (out_dir / f"{k}.png").write_bytes(FAKE_PNG)

            presets_raw = {
                "result": [
                    {
                        "name": "组",
                        "images": [
                            {"key": k_done, "description": "1"},
                            {"key": k_new1, "description": "2"},
                            {"key": k_new2, "description": "3"},
                        ],
                    }
                ]
            }
            presets_file = root / "presets-raw.json"
            presets_bytes = json.dumps(presets_raw, ensure_ascii=False).encode("utf-8")
            presets_file.write_bytes(presets_bytes)
            preset_keys_file = root / "preset_keys.json"
            preset_keys_bytes = json.dumps(sorted([k_done, k_new1, k_new2])).encode("utf-8")
            preset_keys_file.write_bytes(preset_keys_bytes)
            preset_sha = hashlib.sha256(preset_keys_bytes).hexdigest()
            lock_file = root / "lock.json"
            lock_file.write_text(
                json.dumps(
                    {
                        "presetsSha256": hashlib.sha256(presets_bytes).hexdigest(),
                        "totalGroups": 1,
                        "totalItems": 3,
                        "uniqueIcons": 3,
                    }
                ),
                encoding="utf-8",
            )
            legacy_file = root / "legacy.json"
            legacy_file.write_text(json.dumps([{"k": k_done, "e": "png"}]), encoding="utf-8")

            # Initial catalog built from stale local map that ALSO contains long-deleted apps,
            # revoked keys, and deleted _preset_keys that MUST NOT be resurrected on remote!
            k_revoked = "img_v3_02e1_revoked_old_key_0001"
            stale_map_file = root / "map.json"
            stale_map_file.write_text(
                json.dumps(
                    {
                        "_preset_keys": ["img_v3_02zz_stale_local_deleted"],
                        "cli_app": {
                            k_done: "img_v3_02187_existing",
                            k_revoked: "img_v3_02187_revoked_val",
                        },
                        "cli_stale_deleted_app": {
                            "img_v3_02e1_stale_src": "img_v3_02777_stale_dst",
                        },
                    }
                ),
                encoding="utf-8",
            )
            initial_cat = sti.build_catalog(
                out_dir=out_dir,
                presets_file=presets_file,
                lock_file=lock_file,
                preset_keys_file=preset_keys_file,
                legacy_manifest_file=legacy_file,
                icon_map_file=stale_map_file,
                primary_app_id="cli_app",
                min_groups=1,
                min_unique=3,
            )
            self.assertEqual(initial_cat["primaryAppMappedKeys"], [k_done])

            # Remote initial map had `cli_deleted_midflight` and `_preset_keys`,
            # AND during upload an admin DELETES `cli_deleted_midflight`, CLEARS `_preset_keys`,
            # AND concurrently adds `cli_third_concurrent`!
            remote_initial_obj = {
                "_preset_keys": ["img_v3_02zz_deleted_midflight"],
                "cli_app": {k_done: "img_v3_02187_existing"},
                "cli_other_app": {"img_v3_02e1_other_src01": "img_v3_02999_other_target01"},
                "cli_deleted_midflight": {"img_v3_02e1_del_src01": "img_v3_02666_del_target01"},
            }
            remote_concurrent_obj = {
                "_preset_keys": [],
                "cli_app": {k_done: "img_v3_02187_existing"},
                "cli_other_app": {"img_v3_02e1_other_src01": "img_v3_02999_other_target01"},
                "cli_third_concurrent": {"img_v3_02e1_third_src01": "img_v3_02888_third_target01"},
            }
            snapshot_fetches = {"n": 0}

            token_calls = {"count": 0}
            upload_attempts: dict[str, int] = {}

            def fake_token_fetcher(app_id: str, app_secret: str) -> str:
                token_calls["count"] += 1
                return f"tok_{token_calls['count']}"

            def fake_image_uploader(token: str, icon_key: str, file_path: Path) -> tuple[int, dict[str, object]]:
                cnt = upload_attempts.get(icon_key, 0) + 1
                upload_attempts[icon_key] = cnt
                if icon_key == k_new1 and cnt == 1:
                    return 429, {"code": 99991400, "msg": "rate limit"}
                if icon_key == k_new2 and cnt == 1:
                    return 200, {"code": 99991663, "msg": "token expired"}
                return 200, {"code": 0, "data": {"image_key": f"img_v3_02187_owned_{icon_key[-4:]}"}}

            remote_cmds: list[str] = []
            scp_targets: list[str] = []
            rsync_cmds: list[list[str]] = []

            live_remote_after_swap: dict[str, object] | None = None

            def fake_ssh(_h: str, _k: str | None, cmd: str) -> str:
                remote_cmds.append(cmd)
                if "sha256sum " in cmd:
                    return preset_sha
                if "hashlib.sha256(raw).hexdigest()" in cmd and "print(json.dumps(" in cmd:
                    snapshot_fetches["n"] += 1
                    if live_remote_after_swap is not None:
                        obj = live_remote_after_swap
                    else:
                        obj = remote_initial_obj if snapshot_fetches["n"] == 1 else remote_concurrent_obj
                    raw = json.dumps(obj).encode("utf-8")
                    return json.dumps(
                        {
                            "exists": True,
                            "sha256": hashlib.sha256(raw).hexdigest(),
                            "map": obj,
                        }
                    )
                return "ok"

            with mock.patch("time.strftime", return_value="20261219190000"):
                result_map = sti.upload_missing_icons_to_feishu(
                    out_dir=out_dir,
                    checkpoint_dir=ckpt_dir,
                    map_file=stale_map_file,
                    app_id="cli_app",
                    app_secret="sec_test",
                    concurrency=1,
                    interval_sec=0.0,
                    checkpoint_every=1,
                    sleep_fn=lambda _: None,
                    token_fetcher=fake_token_fetcher,
                    image_uploader=fake_image_uploader,
                    remote_host="root@example",
                    ssh_key=None,
                    remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                    refresh_catalog_presets_file=presets_file,
                    refresh_catalog_lock_file=lock_file,
                    refresh_catalog_preset_keys_file=preset_keys_file,
                    refresh_catalog_legacy_manifest=legacy_file,
                    refresh_min_groups=1,
                    refresh_min_unique=3,
                    ssh_runner=fake_ssh,
                    scp_writer=lambda _src, _h, _k, dst: scp_targets.append(dst),
                    cmd_runner=lambda argv, **kw: rsync_cmds.append(list(argv)),
                )
                live_remote_after_swap = result_map
                # Second call in the exact same mocked second MUST still generate a distinct candidate temp path!
                sti.upload_missing_icons_to_feishu(
                    out_dir=out_dir,
                    checkpoint_dir=ckpt_dir,
                    map_file=stale_map_file,
                    app_id="cli_app",
                    app_secret="sec_test",
                    concurrency=1,
                    interval_sec=0.0,
                    checkpoint_every=1,
                    sleep_fn=lambda _: None,
                    token_fetcher=fake_token_fetcher,
                    image_uploader=fake_image_uploader,
                    remote_host="root@example",
                    ssh_key=None,
                    remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                    ssh_runner=fake_ssh,
                    scp_writer=lambda _src, _h, _k, dst: scp_targets.append(dst),
                )

            self.assertEqual(len(scp_targets), 2)
            self.assertNotEqual(scp_targets[0], scp_targets[1])

            self.assertNotIn(k_done, upload_attempts)
            self.assertEqual(upload_attempts[k_new1], 2)
            self.assertEqual(upload_attempts[k_new2], 2)
            self.assertGreaterEqual(token_calls["count"], 2)
            # Preserved live remote apps + concurrent addition, AND NEVER resurrected deleted apps/keys!
            self.assertEqual(sorted(result_map["cli_app"].keys()), sorted([k_done, k_new1, k_new2]))
            self.assertNotIn(k_revoked, result_map["cli_app"])
            self.assertIn("cli_other_app", result_map)
            self.assertIn("cli_third_concurrent", result_map)
            self.assertNotIn("cli_stale_deleted_app", result_map)
            self.assertNotIn("cli_deleted_midflight", result_map)
            self.assertEqual(result_map["_preset_keys"], [])

            # Refreshed catalog.json MUST now list all 3 primaryAppMappedKeys and be rsynced!
            refreshed_catalog = json.loads((out_dir / "catalog.json").read_text(encoding="utf-8"))
            self.assertEqual(len(refreshed_catalog["primaryAppMappedKeys"]), 3)
            self.assertGreaterEqual(len(rsync_cmds), 2)

            # --refresh-remote-catalog without --remote-map MUST be rejected before uploading or publishing!
            with (
                mock.patch.dict("os.environ", {"FEISHU_APP_ID": "cli_app", "FEISHU_APP_SECRET": "sec"}),
                self.assertRaisesRegex(ValueError, "--remote-map"),
            ):
                sti.main(
                    [
                        "upload-feishu",
                        "--out-dir",
                        str(out_dir),
                        "--checkpoint-dir",
                        str(ckpt_dir),
                        "--map-file",
                        str(stale_map_file),
                        "--remote-host",
                        "root@example",
                        "--refresh-remote-catalog",
                    ]
                )
            with self.assertRaisesRegex(ValueError, "remote_map_path"):
                sti.upload_missing_icons_to_feishu(
                    out_dir=out_dir,
                    checkpoint_dir=ckpt_dir,
                    map_file=stale_map_file,
                    app_id="cli_app",
                    app_secret="sec_test",
                    remote_host="root@example",
                    remote_map_path=None,
                    refresh_catalog_presets_file=presets_file,
                )

            # Remote Django verification MUST verify candidate SHA-256 inside flock and use systemd-run
            joined_remote = "\n".join(remote_cmds)
            self.assertIn("exp_cand_sha", joined_remote)
            self.assertIn("systemd-run", joined_remote)
            self.assertIn("EnvironmentFile=/etc/wangjinghong/server.env", joined_remote)
            self.assertNotIn(". /etc/wangjinghong/server.env", joined_remote)
            self.assertIn("flock -w 30", joined_remote)
            self.assertIn("resolve_feishu_image_key", joined_remote)

            # Compile EVERY `python3 -c <code>` snippet embedded inside remote SSH commands (including inside `bash -c`)
            # so inline Python syntax errors can NEVER slip past unit tests!
            import shlex

            def _extract_python_c_snippets(shell_cmd: str) -> list[str]:
                found: list[str] = []
                tokens = shlex.split(shell_cmd)
                for i, tok in enumerate(tokens):
                    if tok in ("python3", "python") or tok.endswith("/python") or tok.endswith("/python3"):
                        if i + 2 < len(tokens) and tokens[i + 1] == "-c":
                            found.append(tokens[i + 2])
                    elif tok == "bash" and i + 2 < len(tokens) and tokens[i + 1] == "-c":
                        found.extend(_extract_python_c_snippets(tokens[i + 2]))
                return found

            compiled_count = 0
            for cmd in remote_cmds:
                for py_src in _extract_python_c_snippets(cmd):
                    compile(py_src, "<remote-python-c>", "exec")
                    compiled_count += 1
            self.assertGreaterEqual(compiled_count, 6)

    def test_09_real_shell_swap_execution_backup_failure_concurrent_local_map_and_orphan_isolation(
        self,
    ) -> None:
        import subprocess

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            target = root / "tokensig-icon-map.json"
            orig_payload = {
                "cli_app": {"img_v3_02e1_11111111-2222-3333-4444-55555555555g": "img_v3_02187_old"},
                "cli_other": {"img_v3_0299_orphan_src": "not_a_valid_key"},
            }
            orig_bytes = (json.dumps(orig_payload, indent=2) + "\n").encode("utf-8")
            target.write_bytes(orig_bytes)
            orig_sha = hashlib.sha256(orig_bytes).hexdigest()

            cand_payload = {
                "cli_app": {
                    "img_v3_02e1_11111111-2222-3333-4444-55555555555g": "img_v3_02187_old",
                    "img_v3_02h9_22222222-3333-4444-5555-66666666666g": "img_v3_02187_new",
                },
                "cli_other": {"img_v3_0299_orphan_src": "not_a_valid_key"},
            }
            cand_bytes = (json.dumps(cand_payload, indent=2) + "\n").encode("utf-8")
            cand_sha = hashlib.sha256(cand_bytes).hexdigest()

            cand_tmp = root / "cand.tmp"
            bak_tmp = root / "target.bak"

            # 1) Candidate tampered before lock -> exits 43, target untouched
            cand_tmp.write_bytes(b'{"cli_app": {}}\n')
            sh_tampered = sti._build_remote_map_swap_inner_bash(
                remote_map_path=str(target),
                remote_tmp=str(cand_tmp),
                remote_bak=str(bak_tmp),
                clean_app="cli_app",
                latest_exists=True,
                latest_sha=orig_sha,
                candidate_sha256=cand_sha,
                verify_cmd="true",
                chown_cmd="true",
                reader_check_cmd="true",
            )
            r43 = subprocess.run(["bash", "-c", sh_tampered], capture_output=True, text=True)
            self.assertEqual(r43.returncode, 43)
            self.assertEqual(target.read_bytes(), orig_bytes)

            # 2) Target modified concurrently before lock -> exits 42, concurrent target untouched
            concurrent_bytes = b'{"cli_app": {}, "cli_concurrent": {}}\n'
            target.write_bytes(concurrent_bytes)
            cand_tmp.write_bytes(cand_bytes)
            r42 = subprocess.run(["bash", "-c", sh_tampered], capture_output=True, text=True)
            self.assertEqual(r42.returncode, 42)
            self.assertEqual(target.read_bytes(), concurrent_bytes)

            # 3) Backup `cp` leaves a partial corrupt `.bak` and exits 1 -> MUST NOT overwrite intact target with partial `.bak`!
            target.write_bytes(orig_bytes)
            cand_tmp.write_bytes(cand_bytes)
            fake_partial_cp = root / "partial_cp.sh"
            fake_partial_cp.write_text('#!/bin/sh\nprintf "{partial-corrupt" > "$2"\nexit 1\n', encoding="utf-8")
            fake_partial_cp.chmod(0o755)
            sh_partial_bak = sti._build_remote_map_swap_inner_bash(
                remote_map_path=str(target),
                remote_tmp=str(cand_tmp),
                remote_bak=str(bak_tmp),
                clean_app="cli_app",
                latest_exists=True,
                latest_sha=orig_sha,
                candidate_sha256=cand_sha,
                verify_cmd="true",
                chown_cmd="true",
                reader_check_cmd="true",
                cp_cmd=str(fake_partial_cp),
            )
            r_bak_fail = subprocess.run(["bash", "-c", sh_partial_bak], capture_output=True, text=True)
            self.assertNotEqual(r_bak_fail.returncode, 0)
            self.assertEqual(target.read_bytes(), orig_bytes)
            self.assertFalse(bak_tmp.exists())

            # 4) Verify fails AFTER swap -> restores verified full backup cleanly!
            cand_tmp.write_bytes(cand_bytes)
            sh_verify_fail = sti._build_remote_map_swap_inner_bash(
                remote_map_path=str(target),
                remote_tmp=str(cand_tmp),
                remote_bak=str(bak_tmp),
                clean_app="cli_app",
                latest_exists=True,
                latest_sha=orig_sha,
                candidate_sha256=cand_sha,
                verify_cmd="false",
                chown_cmd="true",
                reader_check_cmd="true",
            )
            r_vfail = subprocess.run(["bash", "-c", sh_verify_fail], capture_output=True, text=True)
            self.assertNotEqual(r_vfail.returncode, 0)
            self.assertEqual(target.read_bytes(), orig_bytes)

            # 5) Clean swap succeeds (`rc == 0`) and preserves non-target malformed entry verbatim!
            cand_tmp.write_bytes(cand_bytes)
            sh_ok = sti._build_remote_map_swap_inner_bash(
                remote_map_path=str(target),
                remote_tmp=str(cand_tmp),
                remote_bak=str(bak_tmp),
                clean_app="cli_app",
                latest_exists=True,
                latest_sha=orig_sha,
                candidate_sha256=cand_sha,
                verify_cmd="true",
                chown_cmd="true",
                reader_check_cmd="true",
            )
            r_ok = subprocess.run(["bash", "-c", sh_ok], capture_output=True, text=True)
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
            self.assertEqual(target.read_bytes(), cand_bytes)

            # 6) Preserving non-target `{"img_v3_0299_orphan_src": "not_a_valid_key"}` verbatim AND
            #    interleaved shared `map_file` clobber during `scp_writer` cannot corrupt SCP bytes or catalog!
            merged = sti._build_authoritative_icon_map(
                orig_payload,
                target_app_id="cli_app",
                pending_uploaded={"img_v3_02h9_22222222-3333-4444-5555-66666666666g": "img_v3_02187_new"},
            )
            self.assertEqual(
                merged["cli_other"],
                {"img_v3_0299_orphan_src": "not_a_valid_key"},
            )

            out_dir = root / "out"
            ckpt_dir = root / "ckpt"
            out_dir.mkdir()
            ckpt_dir.mkdir()
            k1 = "img_v3_02e1_11111111-2222-3333-4444-55555555555g"
            k2 = "img_v3_02h9_22222222-3333-4444-5555-66666666666g"
            (out_dir / f"{k1}.png").write_bytes(FAKE_PNG)
            (out_dir / f"{k2}.png").write_bytes(FAKE_PNG)
            presets_file = root / "presets.json"
            pbytes = json.dumps(
                {"result": [{"name": "组", "images": [{"key": k1, "description": "1"}, {"key": k2, "description": "2"}]}]}
            ).encode("utf-8")
            presets_file.write_bytes(pbytes)
            pkeys_file = root / "pkeys.json"
            pkbytes = json.dumps(sorted([k1, k2])).encode("utf-8")
            pkeys_file.write_bytes(pkbytes)
            pk_sha = hashlib.sha256(pkbytes).hexdigest()
            lock_file = root / "lock.json"
            lock_file.write_text(
                json.dumps({"presetsSha256": hashlib.sha256(pbytes).hexdigest(), "totalGroups": 1, "totalItems": 2, "uniqueIcons": 2}),
                encoding="utf-8",
            )
            sti.build_catalog(
                out_dir=out_dir,
                presets_file=presets_file,
                lock_file=lock_file,
                preset_keys_file=pkeys_file,
                min_groups=1,
                min_unique=2,
            )
            shared_map = root / "shared-map.json"
            shared_map.write_text("{}", encoding="utf-8")
            scp_copied_bytes: list[bytes] = []

            def clobbering_scp(local_src: Path, _h: str, _k: str | None, _dst: str) -> None:
                # Simulate another concurrent process clobbering `shared_map` BEFORE scp reads `local_src`!
                shared_map.write_text('{"cli_app": {}}', encoding="utf-8")
                scp_copied_bytes.append(local_src.read_bytes())

            def race_ssh(_h: str, _k: str | None, cmd: str) -> str:
                if "sha256sum " in cmd:
                    return pk_sha
                if "raw = p.read_bytes() if exists" in cmd:
                    return json.dumps({"exists": True, "sha256": orig_sha, "map": orig_payload})
                # Also clobber shared_map right after swap to verify catalog refresh still uses immutable candidate!
                shared_map.write_text('{"cli_app": {}}', encoding="utf-8")
                return "ok"

            sti.upload_missing_icons_to_feishu(
                out_dir=out_dir,
                checkpoint_dir=ckpt_dir,
                map_file=shared_map,
                app_id="cli_app",
                app_secret="sec",
                concurrency=1,
                interval_sec=0.0,
                sleep_fn=lambda _: None,
                token_fetcher=lambda *_: "tok",
                image_uploader=lambda *_: (200, {"code": 0, "data": {"image_key": "img_v3_02187_new"}}),
                remote_host="root@example",
                remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                refresh_catalog_presets_file=presets_file,
                refresh_catalog_lock_file=lock_file,
                refresh_catalog_preset_keys_file=pkeys_file,
                refresh_min_groups=1,
                refresh_min_unique=2,
                ssh_runner=race_ssh,
                scp_writer=clobbering_scp,
                cmd_runner=lambda *a, **kw: None,
            )
            self.assertEqual(len(scp_copied_bytes), 1)
            uploaded_obj = json.loads(scp_copied_bytes[0].decode("utf-8"))
            self.assertEqual(len(uploaded_obj["cli_app"]), 2)
            self.assertEqual(uploaded_obj["cli_other"], {"img_v3_0299_orphan_src": "not_a_valid_key"})
            cat_after = json.loads((out_dir / "catalog.json").read_text(encoding="utf-8"))
            self.assertEqual(sorted(cat_after["primaryAppMappedKeys"]), sorted([k1, k2]))

    def test_10_max_arg_strlen_1302_scale_malformed_target_repair_key_collision_and_catalog_cas(
        self,
    ) -> None:
        import shlex
        import subprocess

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)

            # 1) Top-level & entry key collision after strip MUST raise ValueError instead of clobbering!
            with self.assertRaisesRegex(ValueError, "Colliding top-level key"):
                sti._build_authoritative_icon_map(
                    {
                        "cli_a": {"img_v3_0299_orphan_src": "img_v3_02187_app_a_owned"},
                        " cli_a ": {},
                    },
                    target_app_id="cli_b",
                    pending_uploaded={},
                )
            with self.assertRaisesRegex(ValueError, "Colliding top-level key"):
                sti._build_authoritative_icon_map(
                    {"_preset_keys": ["img_v3_02e1_11111111"], " _preset_keys ": []},
                    target_app_id="cli_b",
                    pending_uploaded={},
                )
            with self.assertRaisesRegex(ValueError, "Colliding icon key"):
                sti._build_authoritative_icon_map(
                    {"cli_a": {"img_v3_0299_dup_key": "img_v3_02187_v1", " img_v3_0299_dup_key ": "img_v3_02187_v2"}},
                    target_app_id="cli_b",
                    pending_uploaded={},
                )

            # 2) Target app with malformed existing entries (`"not_a_valid_key"` or `None`) gets repaired by pending_uploaded,
            #    AND 1,302 full-length preset keys produce an O(1) fixed-length SSH command (< 8 KiB << 131,072 B Linux MAX_ARG_STRLEN)!
            out_dir = root / "scale_out"
            ckpt_dir = root / "scale_ckpt"
            out_dir.mkdir()
            ckpt_dir.mkdir()
            preset_path = SITE_DIR / "server" / "tokensig" / "preset_icon_keys.json"
            real_keys = json.loads(preset_path.read_text(encoding="utf-8"))[:1302]
            self.assertEqual(len(real_keys), 1302)
            for k in real_keys:
                (out_dir / f"{k}.png").write_bytes(FAKE_PNG)
            (out_dir / "catalog.json").write_text(
                json.dumps(
                    {
                        "version": 1,
                        "totalGroups": 1,
                        "totalItems": 1302,
                        "uniqueIcons": 1302,
                        "groups": [{"name": "全量", "images": [{"k": k, "d": "1", "e": "png"} for k in real_keys]}],
                    }
                ),
                encoding="utf-8",
            )
            remote_with_bad_target = {
                "cli_app": {
                    real_keys[0]: "not_a_valid_key",
                    real_keys[1]: None,
                },
                "cli_other": {"img_v3_0299_orphan_src": "not_a_valid_key"},
            }
            remote_raw = json.dumps(remote_with_bad_target).encode("utf-8")
            remote_sha = hashlib.sha256(remote_raw).hexdigest()
            recorded_ssh: list[str] = []

            def scale_ssh(_h: str, _k: str | None, cmd: str) -> str:
                recorded_ssh.append(cmd)
                if "raw = p.read_bytes() if exists" in cmd:
                    return json.dumps({"exists": True, "sha256": remote_sha, "map": remote_with_bad_target})
                return "ok"

            map_out = root / "scale-map.json"
            res_scale = sti.upload_missing_icons_to_feishu(
                out_dir=out_dir,
                checkpoint_dir=ckpt_dir,
                map_file=map_out,
                app_id="cli_app",
                app_secret="sec",
                concurrency=4,
                interval_sec=0.0,
                checkpoint_every=500,
                sleep_fn=lambda _: None,
                token_fetcher=lambda *_: "tok",
                image_uploader=lambda _t, k, _p: (
                    200,
                    {"code": 0, "data": {"image_key": f"img_v3_02187_{k[-36:]}"}},
                ),
                remote_host="root@example",
                remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                ssh_runner=scale_ssh,
                scp_writer=lambda *a, **kw: None,
            )
            # Both malformed entries on cli_app were uploaded & repaired, while cli_other remained untouched!
            self.assertEqual(len(res_scale["cli_app"]), 1302)
            self.assertTrue(sti.ICON_KEY_RE.fullmatch(res_scale["cli_app"][real_keys[0]]))
            self.assertTrue(sti.ICON_KEY_RE.fullmatch(res_scale["cli_app"][real_keys[1]]))
            self.assertEqual(res_scale["cli_other"], {"img_v3_0299_orphan_src": "not_a_valid_key"})

            for cmd in recorded_ssh:
                self.assertLess(len(cmd.encode("utf-8")), 8192)
                for arg in shlex.split(cmd):
                    self.assertLess(len(arg.encode("utf-8")), 8192)

            # 3) Real bash execution of `_build_catalog_publish_inner_bash`:
            #    rejects stale remote map SHA-256 (`rc == 42`) and tampered catalog (`rc == 43`) without overwriting newer catalog!
            rdir = root / "remote_icons"
            rdir.mkdir()
            live_cat = rdir / "catalog.json"
            live_cat.write_bytes(b'{"version":1,"newer":true}\n')
            cand_cat = rdir / ".catalog.json.tmp-1"
            cand_cat_bytes = b'{"version":1,"older":true}\n'
            cand_cat.write_bytes(cand_cat_bytes)
            cand_cat_sha = hashlib.sha256(cand_cat_bytes).hexdigest()
            live_map = root / "remote-map.json"
            live_map.write_bytes(b'{"cli_app":{"new":1}}\n')

            pub_stale_sh = sti._build_catalog_publish_inner_bash(
                remote_dir=str(rdir),
                remote_tmp=str(cand_cat),
                remote_final=str(live_cat),
                catalog_sha256=cand_cat_sha,
                expected_remote_map_path=str(live_map),
                expected_remote_map_sha256="0" * 64,
                chown_cmd="true",
                owner_check_cmd="true",
                reader_check_cmd="true",
            )
            r_stale = subprocess.run(["bash", "-c", pub_stale_sh], capture_output=True, text=True)
            self.assertEqual(r_stale.returncode, 42)
            self.assertEqual(live_cat.read_bytes(), b'{"version":1,"newer":true}\n')

            cand_cat.write_bytes(cand_cat_bytes)
            pub_ok_sh = sti._build_catalog_publish_inner_bash(
                remote_dir=str(rdir),
                remote_tmp=str(cand_cat),
                remote_final=str(live_cat),
                catalog_sha256=cand_cat_sha,
                expected_remote_map_path=str(live_map),
                expected_remote_map_sha256=hashlib.sha256(live_map.read_bytes()).hexdigest(),
                chown_cmd="true",
                owner_check_cmd="true",
                reader_check_cmd="true",
            )
            r_pub_ok = subprocess.run(["bash", "-c", pub_ok_sh], capture_output=True, text=True)
            self.assertEqual(r_pub_ok.returncode, 0, r_pub_ok.stderr)
            self.assertEqual(live_cat.read_bytes(), cand_cat_bytes)

            # 4) Failing owner check MUST trigger non-zero exit (45) even under `set -e`!
            cand_cat.write_bytes(cand_cat_bytes)
            pub_bad_owner_sh = sti._build_catalog_publish_inner_bash(
                remote_dir=str(rdir),
                remote_tmp=str(cand_cat),
                remote_final=str(live_cat),
                catalog_sha256=cand_cat_sha,
                chown_cmd="true",
                owner_check_cmd="false",
                reader_check_cmd="true",
            )
            r_bad_owner = subprocess.run(["bash", "-c", pub_bad_owner_sh], capture_output=True, text=True)
            self.assertEqual(r_bad_owner.returncode, 45)

    def test_11_standalone_rsync_map_sha_single_catalog_read_padded_app_id_and_fresh_bootstrap(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out_dir = root / "out"
            ckpt_dir = root / "ckpt"
            out_dir.mkdir()
            ckpt_dir.mkdir()
            k1 = "img_v3_02e1_11111111-2222-3333-4444-55555555555g"
            k2 = "img_v3_02h9_22222222-3333-4444-5555-66666666666g"
            (out_dir / f"{k1}.png").write_bytes(FAKE_PNG)
            (out_dir / f"{k2}.png").write_bytes(FAKE_PNG)
            presets_file = root / "presets.json"
            pbytes = json.dumps(
                {"result": [{"name": "组", "images": [{"key": k1, "description": "1"}, {"key": k2, "description": "2"}]}]}
            ).encode("utf-8")
            presets_file.write_bytes(pbytes)
            pkeys_file = root / "pkeys.json"
            pkbytes = json.dumps(sorted([k1, k2])).encode("utf-8")
            pkeys_file.write_bytes(pkbytes)
            pk_sha = hashlib.sha256(pkbytes).hexdigest()
            lock_file = root / "lock.json"
            lock_file.write_text(
                json.dumps({"presetsSha256": hashlib.sha256(pbytes).hexdigest(), "totalGroups": 1, "totalItems": 2, "uniqueIcons": 2}),
                encoding="utf-8",
            )

            # 1) Fresh bootstrap without --icon-map-file omits primaryAppMappedKeys & primaryAppMapSha256,
            #    so standalone rsync_to_ecs does NOT require remote tokensig-icon-map.json yet!
            fresh_cat = sti.build_catalog(
                out_dir=out_dir,
                presets_file=presets_file,
                lock_file=lock_file,
                preset_keys_file=pkeys_file,
                min_groups=1,
                min_unique=2,
            )
            self.assertNotIn("primaryAppMappedKeys", fresh_cat)
            fresh_ssh_cmds: list[str] = []
            sti.rsync_to_ecs(
                out_dir=out_dir,
                preset_keys_file=pkeys_file,
                remote_host="root@example",
                ssh_key=None,
                ssh_runner=lambda _h, _k, cmd: (fresh_ssh_cmds.append(cmd), pk_sha if "sha256sum " in cmd else "ok")[1],
                cmd_runner=lambda *a, **kw: None,
            )
            self.assertFalse(any("exp_map_sha" in c for c in fresh_ssh_cmds))

            # 2) Build with padded `" cli_app "` in icon_map_file embeds `primaryAppMapSha256`,
            #    AND standalone `rsync_to_ecs` automatically binds `exp_map_sha` in the remote lock script!
            padded_map_file = root / "padded-map.json"
            padded_map_bytes = json.dumps({" cli_app ": {f" {k1} ": "img_v3_02187_existing"}}).encode("utf-8")
            padded_map_file.write_bytes(padded_map_bytes)
            padded_map_sha = hashlib.sha256(padded_map_bytes).hexdigest()

            mapped_cat = sti.build_catalog(
                out_dir=out_dir,
                presets_file=presets_file,
                lock_file=lock_file,
                preset_keys_file=pkeys_file,
                icon_map_file=padded_map_file,
                primary_app_id="cli_app",
                min_groups=1,
                min_unique=2,
            )
            self.assertEqual(mapped_cat["primaryAppMappedKeys"], [k1])
            self.assertEqual(mapped_cat["primaryAppMapSha256"], padded_map_sha)

            # Also verify single-read atomicity in `rsync_to_ecs`: mutating `out_dir/catalog.json` inside
            # `collect_whitelisted_public_files` / `cmd_runner` cannot desync whitelist from uploaded catalog!
            orig_collect = sti.collect_whitelisted_public_files
            uploaded_cat_payloads: list[dict[str, object]] = []
            whitelist_files_seen: list[list[str]] = []
            mapped_ssh_cmds: list[str] = []

            def intercept_collect(od: Path, **kw: object) -> list[Path]:
                # Clobber out_dir/catalog.json on disk right before whitelist extraction runs!
                (od / "catalog.json").write_text(
                    json.dumps(
                        {
                            "version": 1,
                            "totalGroups": 1,
                            "totalItems": 1,
                            "uniqueIcons": 1,
                            "groups": [{"name": "被篡改", "images": [{"k": k2, "d": "2", "e": "png"}]}],
                        }
                    ),
                    encoding="utf-8",
                )
                res = orig_collect(od, **kw)
                whitelist_files_seen.append([p.name for p in res])
                return res

            def fake_rsync_cmd(argv: list[str], **kw: object) -> None:
                if any(".catalog.json" in a for a in argv):
                    local_cat_arg = argv[-2]
                    uploaded_cat_payloads.append(json.loads(Path(local_cat_arg).read_text(encoding="utf-8")))

            with mock.patch.object(sti, "collect_whitelisted_public_files", side_effect=intercept_collect):
                sti.rsync_to_ecs(
                    out_dir=out_dir,
                    preset_keys_file=pkeys_file,
                    remote_host="root@example",
                    ssh_key=None,
                    ssh_runner=lambda _h, _k, cmd: (
                        mapped_ssh_cmds.append(cmd),
                        pk_sha if "sha256sum " in cmd else "ok",
                    )[1],
                    cmd_runner=fake_rsync_cmd,
                )

            self.assertEqual(whitelist_files_seen, [[f"{k1}.png", f"{k2}.png"]])
            self.assertEqual(len(uploaded_cat_payloads), 1)
            self.assertEqual(uploaded_cat_payloads[0]["primaryAppMapSha256"], padded_map_sha)
            self.assertTrue(any(padded_map_sha in c and "exp_map_sha" in c for c in mapped_ssh_cmds))

            # Empty remote_map_path or expected_remote_map_path MUST fail fast before any SSH/rsync!
            sti.atomic_write_json(out_dir / "catalog.json", mapped_cat)
            for empty_kw in ({"remote_map_path": ""}, {"remote_map_path": "  "}, {"expected_remote_map_path": ""}):
                with self.assertRaisesRegex(ValueError, "remote_map_path"):
                    sti.rsync_to_ecs(
                        out_dir=out_dir,
                        preset_keys_file=pkeys_file,
                        remote_host="root@example",
                        ssh_key=None,
                        ssh_runner=lambda *a: self.fail("SSH must not run on empty remote_map_path"),
                        cmd_runner=lambda *a, **kw: self.fail("rsync must not run on empty remote_map_path"),
                        **empty_kw,
                    )

            # Real bash execution: delayed/replayed unmapped base catalog MUST NOT overwrite an already-mapped catalog
            # OR publish when remote tokensig-icon-map.json already contains app mappings!
            import subprocess

            b_rdir = root / "bootstrap_guard_icons"
            b_rdir.mkdir()
            b_live_cat = b_rdir / "catalog.json"
            b_cand_cat = b_rdir / ".catalog.json.tmp-boot"
            b_base_bytes = (json.dumps(fresh_cat) + "\n").encode("utf-8")
            b_base_sha = hashlib.sha256(b_base_bytes).hexdigest()
            b_mapped_bytes = (json.dumps(mapped_cat) + "\n").encode("utf-8")
            b_remote_map = root / "bootstrap-guard-map.json"
            b_remote_map.write_text("{}\n", encoding="utf-8")

            # (a) Fresh directory + `{}` empty map -> bootstrap base catalog succeeds (`rc == 0`)
            b_cand_cat.write_bytes(b_base_bytes)
            boot_ok_sh = sti._build_catalog_publish_inner_bash(
                remote_dir=str(b_rdir),
                remote_tmp=str(b_cand_cat),
                remote_final=str(b_live_cat),
                catalog_sha256=b_base_sha,
                is_mapped_catalog=False,
                expected_remote_map_path=str(b_remote_map),
                chown_cmd="true",
                owner_check_cmd="true",
                reader_check_cmd="true",
            )
            r_boot_ok = subprocess.run(["bash", "-c", boot_ok_sh], capture_output=True, text=True)
            self.assertEqual(r_boot_ok.returncode, 0, r_boot_ok.stderr)
            self.assertEqual(b_live_cat.read_bytes(), b_base_bytes)

            # (b) After Step 3 publishes a mapped catalog, delayed base catalog MUST be rejected (`rc == 46`)!
            b_live_cat.write_bytes(b_mapped_bytes)
            b_cand_cat.write_bytes(b_base_bytes)
            r_boot_after_cat = subprocess.run(["bash", "-c", boot_ok_sh], capture_output=True, text=True)
            self.assertEqual(r_boot_after_cat.returncode, 46)
            self.assertEqual(b_live_cat.read_bytes(), b_mapped_bytes)

            # (c) Even if catalog.json does not exist yet, non-empty app mappings in remote map reject unmapped base catalog!
            b_live_cat.unlink()
            b_remote_map.write_bytes(padded_map_bytes)
            b_cand_cat.write_bytes(b_base_bytes)
            r_boot_existing_map = subprocess.run(["bash", "-c", boot_ok_sh], capture_output=True, text=True)
            self.assertEqual(r_boot_existing_map.returncode, 46)
            self.assertFalse(b_live_cat.exists())

            # 3) Restore 2-icon catalog (`k1` + `k2`) first! Whitespace-padded `" cli_app "` on remote initial map
            #    skips already-mapped `k1` (0 duplicate uploads for k1) AND aborts if `" cli_app "` is concurrently deleted!
            sti.atomic_write_json(out_dir / "catalog.json", mapped_cat)
            self.assertEqual(
                [p.name for p in sti.collect_whitelisted_public_files(out_dir)],
                [f"{k1}.png", f"{k2}.png"],
            )
            upload_seen: list[str] = []
            snap_step = {"n": 0}
            init_padded = {" cli_app ": {k1: "img_v3_02187_existing"}}

            def padded_del_ssh(_h: str, _k: str | None, cmd: str) -> str:
                if "raw = p.read_bytes() if exists" in cmd:
                    snap_step["n"] += 1
                    obj = init_padded if snap_step["n"] == 1 else {}
                    raw = json.dumps(obj).encode("utf-8")
                    return json.dumps({"exists": True, "sha256": hashlib.sha256(raw).hexdigest(), "map": obj})
                return "ok"

            with self.assertRaisesRegex(RuntimeError, "concurrently removed"):
                sti.upload_missing_icons_to_feishu(
                    out_dir=out_dir,
                    checkpoint_dir=ckpt_dir,
                    map_file=padded_map_file,
                    app_id="cli_app",
                    app_secret="sec",
                    concurrency=1,
                    interval_sec=0.0,
                    sleep_fn=lambda _: None,
                    token_fetcher=lambda *_: "tok",
                    image_uploader=lambda _t, k, _p: (
                        upload_seen.append(k),
                        (200, {"code": 0, "data": {"image_key": "img_v3_02187_k2"}}),
                    )[1],
                    remote_host="root@example",
                    remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                    ssh_runner=padded_del_ssh,
                    scp_writer=lambda *a, **kw: None,
                )
            # Only k2 was uploaded (k1 was recognized under `" cli_app "`!), and deletion aborted publish!
            self.assertEqual(upload_seen, [k2])

    def test_08_upload_fail_fast_persists_completed_progress_and_resumes_only_delta(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out_dir = root / "out"
            ckpt_dir = root / "ckpt"
            out_dir.mkdir()
            ckpt_dir.mkdir()
            keys = [f"img_v3_02h9_test_batch_{idx:04d}" for idx in range(10)]
            for k in keys:
                (out_dir / f"{k}.png").write_bytes(FAKE_PNG)
            (out_dir / "catalog.json").write_text(
                json.dumps(
                    {
                        "version": 1,
                        "totalGroups": 1,
                        "totalItems": 10,
                        "uniqueIcons": 10,
                        "groups": [{"name": "组", "images": [{"k": k, "d": k, "e": "png"} for k in keys]}],
                    }
                ),
                encoding="utf-8",
            )
            map_file = root / "map.json"
            map_file.write_text("{}", encoding="utf-8")

            # Run 1: concurrency=1, checkpoint_every=20, 4th icon (index 3) fails fatally.
            # Must stop immediately after index 3 (4 upload calls total, NOT 10!) AND persist icons 0..2!
            calls_run1: list[str] = []

            def fail_on_fourth(_tok: str, icon_k: str, _p: Path) -> tuple[int, dict[str, object]]:
                calls_run1.append(icon_k)
                if icon_k == keys[3]:
                    return 400, {"code": 234001, "msg": "fatal simulated error on 4th"}
                return 200, {"code": 0, "data": {"image_key": f"img_v3_02187_ok_{icon_k[-4:]}"}}

            with self.assertRaises(RuntimeError):
                sti.upload_missing_icons_to_feishu(
                    out_dir=out_dir,
                    checkpoint_dir=ckpt_dir,
                    map_file=map_file,
                    app_id="cli_resume",
                    app_secret="sec",
                    concurrency=1,
                    interval_sec=0.0,
                    checkpoint_every=20,
                    sleep_fn=lambda _: None,
                    token_fetcher=lambda *_: "tok",
                    image_uploader=fail_on_fourth,
                )
            self.assertEqual(calls_run1, keys[:4])
            saved_mid = json.loads(map_file.read_text(encoding="utf-8"))
            self.assertEqual(sorted(saved_mid["cli_resume"].keys()), keys[:3])

            # Run 2: resumes and ONLY uploads remaining 7 keys (keys[3:])!
            calls_run2: list[str] = []
            res_final = sti.upload_missing_icons_to_feishu(
                out_dir=out_dir,
                checkpoint_dir=ckpt_dir,
                map_file=map_file,
                app_id="cli_resume",
                app_secret="sec",
                concurrency=2,
                interval_sec=0.0,
                checkpoint_every=5,
                sleep_fn=lambda _: None,
                token_fetcher=lambda *_: "tok",
                image_uploader=lambda _t, icon_k, _p: (
                    calls_run2.append(icon_k),
                    (200, {"code": 0, "data": {"image_key": f"img_v3_02187_ok_{icon_k[-4:]}"}}),
                )[1],
            )
            self.assertEqual(sorted(calls_run2), keys[3:])
            self.assertEqual(len(res_final["cli_resume"]), 10)
            # Local-mode success MUST delete checkpoint so resetting map_file re-uploads instead of resurrecting (`r11-seat04-R2`)!
            ckpt_local = ckpt_dir / "feishu-upload-cli_resume.checkpoint.json"
            self.assertFalse(ckpt_local.exists())
            map_file.write_text("{}", encoding="utf-8")
            calls_after_reset: list[str] = []
            res_after_reset = sti.upload_missing_icons_to_feishu(
                out_dir=out_dir,
                checkpoint_dir=ckpt_dir,
                map_file=map_file,
                app_id="cli_resume",
                app_secret="sec",
                concurrency=2,
                interval_sec=0.0,
                sleep_fn=lambda _: None,
                token_fetcher=lambda *_: "tok",
                image_uploader=lambda _t, icon_k, _p: (
                    calls_after_reset.append(icon_k),
                    (200, {"code": 0, "data": {"image_key": f"img_v3_02187_reup_{icon_k[-4:]}"}}),
                )[1],
            )
            self.assertEqual(sorted(calls_after_reset), keys)
            self.assertEqual(len(res_after_reset["cli_resume"]), 10)

            # Run 3: Cross-catalog-version checkpoint containing a retired key outside current catalog.json
            # MUST skip the retired key (never writing it to local/remote map!) and reject mismatched app_id!
            k_retired = "img_v3_02h9_retired_old_batch_9999"
            ckpt_cross = ckpt_dir / "feishu-upload-cli_cross.checkpoint.json"
            ckpt_cross.write_text(
                json.dumps(
                    {
                        "app_id": "cli_wrong",
                        "pending_uploaded": {
                            keys[0]: "img_v3_02187_ckpt_valid_0000",
                            k_retired: "img_v3_02187_ckpt_retired_9999",
                        },
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "app_id"):
                sti.upload_missing_icons_to_feishu(
                    out_dir=out_dir,
                    checkpoint_dir=ckpt_dir,
                    map_file=map_file,
                    app_id="cli_cross",
                    app_secret="sec",
                    concurrency=1,
                    interval_sec=0.0,
                    sleep_fn=lambda _: None,
                    token_fetcher=lambda *_: "tok",
                    image_uploader=lambda *_: (200, {"code": 0, "data": {"image_key": "img_v3_02187_unused"}}),
                )

            # Fix app_id in checkpoint and shrink current catalog to ONLY keys[0] (already mapped on remote):
            # zero uploads should run, and retired key k_retired MUST NOT appear in resulting map!
            (out_dir / "catalog.json").write_text(
                json.dumps(
                    {
                        "version": 1,
                        "totalGroups": 1,
                        "totalItems": 1,
                        "uniqueIcons": 1,
                        "groups": [{"name": "组", "images": [{"k": keys[0], "d": keys[0], "e": "png"}]}],
                    }
                ),
                encoding="utf-8",
            )
            ckpt_cross.write_text(
                json.dumps(
                    {
                        "app_id": "cli_cross",
                        "pending_uploaded": {
                            keys[0]: "img_v3_02187_ckpt_valid_0000",
                            k_retired: "img_v3_02187_ckpt_retired_9999",
                        },
                    }
                ),
                encoding="utf-8",
            )
            remote_cross_init = {"cli_cross": {keys[0]: "img_v3_02187_remote_live_0000"}}
            remote_cross_raw = json.dumps(remote_cross_init).encode("utf-8")
            remote_cross_sha = hashlib.sha256(remote_cross_raw).hexdigest()
            calls_cross: list[str] = []
            res_cross = sti.upload_missing_icons_to_feishu(
                out_dir=out_dir,
                checkpoint_dir=ckpt_dir,
                map_file=map_file,
                app_id="cli_cross",
                app_secret="sec",
                concurrency=1,
                interval_sec=0.0,
                sleep_fn=lambda _: None,
                token_fetcher=lambda *_: "tok",
                image_uploader=lambda _t, icon_k, _p: (
                    calls_cross.append(icon_k),
                    (200, {"code": 0, "data": {"image_key": "img_v3_02187_unexpected"}}),
                )[1],
                remote_host="root@example",
                remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                ssh_runner=lambda _h, _k, cmd: (
                    json.dumps({"exists": True, "sha256": remote_cross_sha, "map": remote_cross_init})
                    if "raw = p.read_bytes() if exists" in cmd
                    else "ok"
                ),
                scp_writer=lambda *a, **kw: None,
            )
            self.assertEqual(calls_cross, [])
            self.assertEqual(res_cross["cli_cross"], {keys[0]: "img_v3_02187_remote_live_0000"})
            self.assertNotIn(k_retired, res_cross["cli_cross"])

    def test_12_round7_catalog_preflight_validation_nginx_tx_multiapp_and_cli_origin_ip(
        self,
    ) -> None:
        import subprocess

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)

            # 1) r07-seat02-R3: Empty catalog `{}` and conflicting-extension catalog MUST be rejected
            #    by validate_catalog_data, collect_whitelisted_public_files, and rsync_to_ecs BEFORE any SSH/rsync!
            c_dir = root / "bad_cat_dir"
            c_dir.mkdir()
            k_a = "img_v3_02e1_aaaaaaaa-1111-2222-3333-44444444444g"
            k_b = "img_v3_02h9_bbbbbbbb-1111-2222-3333-44444444444g"
            (c_dir / f"{k_a}.png").write_bytes(FAKE_PNG)
            (c_dir / f"{k_a}.gif").write_bytes(FAKE_GIF)
            pkeys = root / "pkeys.json"
            pkeys.write_text(json.dumps([k_a, k_b]), encoding="utf-8")

            for bad_cat in (
                {},
                {"version": 1, "groups": []},
                {
                    "version": 1,
                    "totalGroups": 2,
                    "totalItems": 2,
                    "uniqueIcons": 1,
                    "groups": [
                        {"name": "组1", "images": [{"k": k_a, "d": "1", "e": "gif"}]},
                        {"name": "组2", "images": [{"k": k_a, "d": "2", "e": "png"}]},
                    ],
                },
            ):
                (c_dir / "catalog.json").write_text(json.dumps(bad_cat), encoding="utf-8")
                with self.assertRaises(ValueError):
                    sti.collect_whitelisted_public_files(c_dir)
                with self.assertRaises(ValueError):
                    sti.rsync_to_ecs(
                        out_dir=c_dir,
                        preset_keys_file=pkeys,
                        remote_host="root@example",
                        ssh_key=None,
                        ssh_runner=lambda *a: self.fail("SSH must not run on invalid catalog"),
                        cmd_runner=lambda *a, **kw: self.fail("rsync must not run on invalid catalog"),
                    )

            # 2) r07-seat02-R2 + r07-seat01-R1 + r07-seat02-R5:
            #    - Stale out_dir/catalog.json only has retired k_a, while frozen presets-raw.json only has k_b;
            #    - Remote tokensig-icon-map.json initially only has cli_other_enterprise (no cli_primary yet!);
            #    - Secondary app is blocked from clobbering existing primaryAppId on remote catalog.json;
            #    - Primary app preflights frozen presets-raw.json FIRST, uploads ONLY k_b (never k_a!),
            #      preserves cli_other_enterprise, marks .tokensig-icon-map.populated, and publishes catalog with [k_b]!
            u_dir = root / "upload_preflight_dir"
            u_ckpt = root / "upload_preflight_ckpt"
            u_dir.mkdir()
            u_ckpt.mkdir()
            (u_dir / f"{k_a}.png").write_bytes(FAKE_PNG)
            (u_dir / f"{k_b}.png").write_bytes(FAKE_PNG)
            # Stale cached catalog.json on disk ONLY lists k_a!
            (u_dir / "catalog.json").write_text(
                json.dumps(
                    {
                        "version": 1,
                        "totalGroups": 1,
                        "totalItems": 1,
                        "uniqueIcons": 1,
                        "groups": [{"name": "旧组", "images": [{"k": k_a, "d": "A", "e": "png"}]}],
                    }
                ),
                encoding="utf-8",
            )
            frozen_presets = root / "frozen-b.json"
            frozen_bytes = json.dumps(
                {"result": [{"name": "新组", "images": [{"key": k_b, "description": "B"}]}]}
            ).encode("utf-8")
            frozen_presets.write_bytes(frozen_bytes)
            frozen_lock = root / "frozen-b.lock.json"
            frozen_lock.write_text(
                json.dumps(
                    {
                        "presetsSha256": hashlib.sha256(frozen_bytes).hexdigest(),
                        "totalGroups": 1,
                        "totalItems": 1,
                        "uniqueIcons": 1,
                    }
                ),
                encoding="utf-8",
            )
            pk_bytes = json.dumps([k_a, k_b]).encode("utf-8")
            pkeys.write_bytes(pk_bytes)
            pk_sha = hashlib.sha256(pk_bytes).hexdigest()

            other_only_map = {"cli_other_enterprise": {k_a: "img_v3_02187_other_owned"}}
            other_only_file = root / "other-only-map.json"
            other_only_raw = json.dumps(other_only_map).encode("utf-8")
            other_only_file.write_bytes(other_only_raw)
            other_only_sha = hashlib.sha256(other_only_raw).hexdigest()

            # r07-seat02-R5 (1C without secret): --allow-missing-primary-app emits primaryAppMappedKeys=[] + map SHA!
            cat_1c = sti.build_catalog(
                out_dir=u_dir,
                presets_file=frozen_presets,
                lock_file=frozen_lock,
                preset_keys_file=pkeys,
                icon_map_file=other_only_file,
                primary_app_id="cli_primary",
                allow_missing_primary_app=True,
                min_groups=1,
                min_unique=1,
            )
            self.assertEqual(cat_1c["primaryAppId"], "cli_primary")
            self.assertEqual(cat_1c["primaryAppMappedKeys"], [])
            self.assertEqual(cat_1c["primaryAppMapSha256"], other_only_sha)

            # Restore stale k_a catalog on disk to test r07-seat02-R2 preflight override!
            (u_dir / "catalog.json").write_text(
                json.dumps(
                    {
                        "version": 1,
                        "totalGroups": 1,
                        "totalItems": 1,
                        "uniqueIcons": 1,
                        "groups": [{"name": "旧组", "images": [{"k": k_a, "d": "A", "e": "png"}]}],
                    }
                ),
                encoding="utf-8",
            )
            # Corrupt lock file MUST fail BEFORE requesting Feishu token or mutating remote!
            bad_lock = root / "bad.lock.json"
            bad_lock.write_text(
                json.dumps({"presetsSha256": "f" * 64, "totalGroups": 1, "totalItems": 1, "uniqueIcons": 1}),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                sti.upload_missing_icons_to_feishu(
                    out_dir=u_dir,
                    checkpoint_dir=u_ckpt,
                    map_file=other_only_file,
                    app_id="cli_primary",
                    app_secret="sec",
                    token_fetcher=lambda *_: self.fail("Token fetcher must not run before preflight passes"),
                    remote_host="root@example",
                    remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                    refresh_catalog_presets_file=frozen_presets,
                    refresh_catalog_lock_file=bad_lock,
                    refresh_catalog_preset_keys_file=pkeys,
                    refresh_min_groups=1,
                    refresh_min_unique=1,
                    ssh_runner=lambda *_: "",
                )

            # Secondary app trying to --refresh-remote-catalog over cli_primary MUST fail before uploading!
            with self.assertRaisesRegex(ValueError, "primaryAppId"):
                sti.upload_missing_icons_to_feishu(
                    out_dir=u_dir,
                    checkpoint_dir=u_ckpt,
                    map_file=other_only_file,
                    app_id="cli_secondary",
                    app_secret="sec",
                    token_fetcher=lambda *_: self.fail("Token fetcher must not run when primaryAppId conflicts"),
                    remote_host="root@example",
                    remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                    refresh_catalog_presets_file=frozen_presets,
                    refresh_catalog_lock_file=frozen_lock,
                    refresh_catalog_preset_keys_file=pkeys,
                    refresh_min_groups=1,
                    refresh_min_unique=1,
                    ssh_runner=lambda _h, _k, cmd: "PRIMARY_APP:cli_primary" if "PRIMARY_APP:" in cmd else "",
                )

            uploaded_keys_seen: list[str] = []
            published_catalogs: list[dict[str, object]] = []

            def preflight_ssh(_h: str, _k: str | None, cmd: str) -> str:
                if "sha256sum " in cmd:
                    return pk_sha
                if "raw = p.read_bytes() if exists" in cmd:
                    return json.dumps({"exists": True, "sha256": other_only_sha, "map": other_only_map})
                return ""

            def capture_rsync(argv: list[str], **kw: object) -> None:
                if any(".catalog.json" in a for a in argv):
                    published_catalogs.append(json.loads(Path(argv[-2]).read_text(encoding="utf-8")))

            def upload_and_mutate_frozen_midflight(_t: str, k: str, _p: Path):
                uploaded_keys_seen.append(k)
                # r08-seat02-R3: Concurrently rewrite frozen_presets + frozen_lock on disk to ONLY k_a mid-upload!
                # The in-flight run MUST keep its immutable preflight snapshot ([k_b]) and publish [k_b]!
                mutated_bytes = json.dumps(
                    {"result": [{"name": "中途并发篡改组", "images": [{"key": k_a, "description": "A"}]}]}
                ).encode("utf-8")
                frozen_presets.write_bytes(mutated_bytes)
                frozen_lock.write_text(
                    json.dumps(
                        {
                            "presetsSha256": hashlib.sha256(mutated_bytes).hexdigest(),
                            "totalGroups": 1,
                            "totalItems": 1,
                            "uniqueIcons": 1,
                        }
                    ),
                    encoding="utf-8",
                )
                return 200, {"code": 0, "data": {"image_key": "img_v3_02187_primary_kb"}}

            # Corrupt local map_file (interrupted scp / invalid JSON) MUST NOT block remote mode (`r12-seat05-R1`),
            # AND preflight build_catalog MUST NOT clobber local out_dir/catalog.json if upload/swap fails (`r12-seat05-R3`)!
            corrupt_local_map = root / "corrupt-local-snapshot.json"
            corrupt_local_map.write_text("{corrupt-scp-residue", encoding="utf-8")
            prior_local_cat_bytes = (u_dir / "catalog.json").read_bytes()
            with self.assertRaisesRegex(RuntimeError, "simulated upload failure"):
                sti.upload_missing_icons_to_feishu(
                    out_dir=u_dir,
                    checkpoint_dir=u_ckpt,
                    map_file=corrupt_local_map,
                    app_id="cli_primary",
                    app_secret="sec",
                    concurrency=1,
                    interval_sec=0.0,
                    sleep_fn=lambda _: None,
                    token_fetcher=lambda *_: "tok",
                    image_uploader=lambda *_: (_ for _ in ()).throw(RuntimeError("simulated upload failure")),
                    remote_host="root@example",
                    remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                    refresh_catalog_presets_file=frozen_presets,
                    refresh_catalog_lock_file=frozen_lock,
                    refresh_catalog_preset_keys_file=pkeys,
                    refresh_min_groups=1,
                    refresh_min_unique=1,
                    ssh_runner=preflight_ssh,
                )
            # Local catalog.json was NOT prematurely overwritten during preflight!
            self.assertEqual((u_dir / "catalog.json").read_bytes(), prior_local_cat_bytes)
            # Clean checkpoint created by the aborted upload above before next sub-case
            for cp in u_ckpt.glob("*.checkpoint.json"):
                cp.unlink()

            res_multi = sti.upload_missing_icons_to_feishu(
                out_dir=u_dir,
                checkpoint_dir=u_ckpt,
                map_file=corrupt_local_map,
                app_id="cli_primary",
                app_secret="sec",
                concurrency=1,
                interval_sec=0.0,
                sleep_fn=lambda _: None,
                token_fetcher=lambda *_: "tok",
                image_uploader=upload_and_mutate_frozen_midflight,
                remote_host="root@example",
                remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                refresh_catalog_presets_file=frozen_presets,
                refresh_catalog_lock_file=frozen_lock,
                refresh_catalog_preset_keys_file=pkeys,
                refresh_min_groups=1,
                refresh_min_unique=1,
                ssh_runner=preflight_ssh,
                scp_writer=lambda *a, **kw: None,
                cmd_runner=capture_rsync,
            )
            # Corrupt local snapshot was overwritten cleanly with verified remote candidate after remote publish!
            self.assertEqual(json.loads(corrupt_local_map.read_text(encoding="utf-8"))["cli_primary"], {k_b: "img_v3_02187_primary_kb"})
            self.assertEqual(uploaded_keys_seen, [k_b])
            self.assertEqual(res_multi["cli_other_enterprise"], other_only_map["cli_other_enterprise"])
            self.assertEqual(res_multi["cli_primary"], {k_b: "img_v3_02187_primary_kb"})
            self.assertEqual(len(published_catalogs), 1)
            self.assertEqual(published_catalogs[0]["groups"][0]["images"][0]["k"], k_b)
            self.assertEqual(published_catalogs[0]["primaryAppMappedKeys"], [k_b])

            # r08-seat02-R2: Missing/empty remote map with populated history (or disappearing mid-upload in 1C) MUST abort!
            frozen_presets.write_bytes(frozen_bytes)
            frozen_lock.write_text(
                json.dumps(
                    {
                        "presetsSha256": hashlib.sha256(frozen_bytes).hexdigest(),
                        "totalGroups": 1,
                        "totalItems": 1,
                        "uniqueIcons": 1,
                    }
                ),
                encoding="utf-8",
            )
            for bad_remote_snapshot in (
                {"exists": False, "sha256": "", "map": {}, "populated_history": True},
                {
                    "exists": True,
                    "sha256": "a" * 64,
                    "map": {"_preset_keys": ["img_v3_02zz_dynamic_extra"]},
                    "populated_history": True,
                },
            ):
                with self.assertRaisesRegex(RuntimeError, "prior populated history"):
                    sti.upload_missing_icons_to_feishu(
                        out_dir=u_dir,
                        checkpoint_dir=u_ckpt,
                        map_file=other_only_file,
                        app_id="cli_primary",
                        app_secret="sec",
                        remote_host="root@example",
                        remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                        ssh_runner=lambda _h, _k, cmd, snap=bad_remote_snapshot: (
                            json.dumps(snap) if "raw = p.read_bytes() if exists" in cmd else ""
                        ),
                    )

            disappear_step = {"n": 0}

            def midflight_disappear_ssh(_h: str, _k: str | None, cmd: str) -> str:
                if "raw = p.read_bytes() if exists" in cmd:
                    disappear_step["n"] += 1
                    if disappear_step["n"] == 1:
                        return json.dumps({"exists": True, "sha256": other_only_sha, "map": other_only_map})
                    return json.dumps({"exists": False, "sha256": "", "map": {}})
                return ""

            with self.assertRaisesRegex(RuntimeError, "disappeared during upload"):
                sti.upload_missing_icons_to_feishu(
                    out_dir=u_dir,
                    checkpoint_dir=u_ckpt,
                    map_file=other_only_file,
                    app_id="cli_primary",
                    app_secret="sec",
                    concurrency=1,
                    interval_sec=0.0,
                    sleep_fn=lambda _: None,
                    token_fetcher=lambda *_: "tok",
                    image_uploader=lambda *_: (200, {"code": 0, "data": {"image_key": "img_v3_02187_primary_kb"}}),
                    remote_host="root@example",
                    remote_map_path="/opt/wangjinghong/shared/tokensig-icon-map.json",
                    ssh_runner=midflight_disappear_ssh,
                    scp_writer=lambda *a, **kw: None,
                )

            # 3) r07-seat02-R4 + r08-seat02-R4/R5/R6: Real bash tests of Nginx tx lease, state write failure,
            #    strict commit ownership check, and dual-failure expired-lease baseline inheritance!
            n_dir = root / "nginx_tx"
            n_dir.mkdir()
            snip = n_dir / "wangjinghong-api.conf"
            tx_file = n_dir / ".wangjinghong-api.conf.tx.json"
            orig_text = "location ^~ /api/ {}\n"
            patched_text = sti.patch_nginx_snippet_text(orig_text)
            orig_sha = hashlib.sha256(orig_text.encode("utf-8")).hexdigest()
            patched_sha = hashlib.sha256(patched_text.encode("utf-8")).hexdigest()
            snip.write_text(orig_text, encoding="utf-8")

            cand_a = n_dir / "cand.a"
            bak_a = n_dir / "bak.a"
            rb_a = n_dir / "rb.a"

            # r08-seat02-R6: If tx_state_path is occupied by a directory (or unwritable), apply MUST fail
            # BEFORE modifying snippet_path so unverified config is NEVER left active!
            tx_file.mkdir()
            cand_a.write_text(patched_text, encoding="utf-8")
            sh_apply_a = sti._build_nginx_apply_inner_bash(
                snippet_path=str(snip),
                remote_tmp=str(cand_a),
                backup_path=str(bak_a),
                rollback_tmp=str(rb_a),
                orig_sha256=orig_sha,
                patched_sha256=patched_sha,
                nginx_reload_cmd="true",
                tx_id="tx-A",
                tx_state_path=str(tx_file),
                tx_ttl_sec=120.0,
            )
            r_tx_dir = subprocess.run(["bash", "-c", sh_apply_a], capture_output=True, text=True)
            self.assertNotEqual(r_tx_dir.returncode, 0)
            self.assertEqual(snip.read_text(encoding="utf-8"), orig_text)
            tx_file.rmdir()

            # r08-seat02-R5: Commit when tx_file is missing MUST fail non-zero (`rc == 49`)!
            sh_commit_missing = sti._build_nginx_commit_inner_bash(
                tx_id="tx-A",
                tx_state_path=str(tx_file),
                snippet_path=str(snip),
                patched_sha256=patched_sha,
            )
            self.assertEqual(subprocess.run(["bash", "-c", sh_commit_missing]).returncode, 49)

            # Task A applies patch (`tx-A`, `verifying` with active TTL)
            cand_a.write_text(patched_text, encoding="utf-8")
            ra = subprocess.run(["bash", "-c", sh_apply_a], capture_output=True, text=True)
            self.assertEqual(ra.returncode, 0, ra.stderr)

            # Overlapping Task B while Task A is actively verifying MUST exit 47 without touching snippet!
            cand_b = n_dir / "cand.b"
            bak_b = n_dir / "bak.b"
            rb_b = n_dir / "rb.b"
            cand_b.write_text(patched_text, encoding="utf-8")
            sh_apply_b_active = sti._build_nginx_apply_inner_bash(
                snippet_path=str(snip),
                remote_tmp=str(cand_b),
                backup_path=str(bak_b),
                rollback_tmp=str(rb_b),
                orig_sha256=patched_sha,
                patched_sha256=patched_sha,
                nginx_reload_cmd="true",
                tx_id="tx-B",
                tx_state_path=str(tx_file),
                tx_ttl_sec=120.0,
            )
            rb_overlap = subprocess.run(["bash", "-c", sh_apply_b_active], capture_output=True, text=True)
            self.assertEqual(rb_overlap.returncode, 47)

            # r08-seat02-R4: Task A's lease expires (`expires_at=0`), Task B takes over identical `patched_text`
            # (`orig_sha256 == patched_sha256`), AND Task B ALSO fails verification!
            # Task B MUST inherit pre-A `orig_text` baseline and restore `orig_text` (NOT `patched_text`)!
            expired_a_tx = json.loads(tx_file.read_text(encoding="utf-8"))
            expired_a_tx["expires_at"] = 0.0
            tx_file.write_text(json.dumps(expired_a_tx), encoding="utf-8")
            cand_b.write_text(patched_text, encoding="utf-8")
            rb_takeover_fail = subprocess.run(["bash", "-c", sh_apply_b_active], capture_output=True, text=True)
            self.assertEqual(rb_takeover_fail.returncode, 0, rb_takeover_fail.stderr)

            # Stale Task A attempting to commit after Task B took over MUST fail (`rc == 49`)!
            self.assertEqual(subprocess.run(["bash", "-c", sh_commit_missing]).returncode, 49)

            sh_rb_b = sti._build_nginx_rollback_inner_bash(
                snippet_path=str(snip),
                remote_tmp=str(cand_b),
                backup_path=str(bak_b),
                rollback_tmp=str(rb_b),
                orig_sha256=patched_sha,
                patched_sha256=patched_sha,
                nginx_reload_cmd="true",
                tx_id="tx-B",
                tx_state_path=str(tx_file),
            )
            r_b_rollback = subprocess.run(["bash", "-c", sh_rb_b], capture_output=True, text=True)
            self.assertEqual(r_b_rollback.returncode, 0, r_b_rollback.stderr)
            self.assertEqual(snip.read_text(encoding="utf-8"), orig_text)
            self.assertFalse(tx_file.exists())

            # Now test Task A expired -> Task B takes over AND commits -> stale Task A rollback exits 42 without undoing B!
            cand_a.write_text(patched_text, encoding="utf-8")
            self.assertEqual(subprocess.run(["bash", "-c", sh_apply_a]).returncode, 0)
            expired_a_tx2 = json.loads(tx_file.read_text(encoding="utf-8"))
            expired_a_tx2["expires_at"] = 0.0
            tx_file.write_text(json.dumps(expired_a_tx2), encoding="utf-8")
            cand_b.write_text(patched_text, encoding="utf-8")
            self.assertEqual(subprocess.run(["bash", "-c", sh_apply_b_active]).returncode, 0)
            sh_commit_b = sti._build_nginx_commit_inner_bash(
                tx_id="tx-B",
                tx_state_path=str(tx_file),
                snippet_path=str(snip),
                patched_sha256=patched_sha,
            )
            self.assertEqual(subprocess.run(["bash", "-c", sh_commit_b]).returncode, 0)

            sh_rb_a = sti._build_nginx_rollback_inner_bash(
                snippet_path=str(snip),
                remote_tmp=str(cand_a),
                backup_path=str(bak_a),
                rollback_tmp=str(rb_a),
                orig_sha256=orig_sha,
                patched_sha256=patched_sha,
                nginx_reload_cmd="true",
                tx_id="tx-A",
                tx_state_path=str(tx_file),
            )
            r_stale_rb = subprocess.run(["bash", "-c", sh_rb_a], capture_output=True, text=True)
            self.assertEqual(r_stale_rb.returncode, 42)
            self.assertEqual(snip.read_text(encoding="utf-8"), patched_text)

            # r09-seat03-R1: Task A expired -> Admin edits snippet to new valid config X -> Task C applies & fails verify ->
            # MUST roll back to Admin's config X (NOT old baseline orig_text O)!
            snip.write_text(orig_text, encoding="utf-8")
            tx_file.unlink(missing_ok=True)
            cand_a.write_text(patched_text, encoding="utf-8")
            self.assertEqual(subprocess.run(["bash", "-c", sh_apply_a]).returncode, 0)
            exp_tx = json.loads(tx_file.read_text(encoding="utf-8"))
            exp_tx["expires_at"] = 0.0
            tx_file.write_text(json.dumps(exp_tx), encoding="utf-8")

            admin_x = "location ^~ /api/ { client_max_body_size 128k; }\n"
            admin_x_patched = sti.patch_nginx_snippet_text(admin_x)
            admin_x_sha = hashlib.sha256(admin_x.encode("utf-8")).hexdigest()
            admin_x_patched_sha = hashlib.sha256(admin_x_patched.encode("utf-8")).hexdigest()
            snip.write_text(admin_x, encoding="utf-8")
            cand_c = n_dir / "cand.c"
            bak_c = n_dir / "bak.c"
            rb_c = n_dir / "rb.c"
            cand_c.write_text(admin_x_patched, encoding="utf-8")
            sh_apply_c = sti._build_nginx_apply_inner_bash(
                snippet_path=str(snip),
                remote_tmp=str(cand_c),
                backup_path=str(bak_c),
                rollback_tmp=str(rb_c),
                orig_sha256=admin_x_sha,
                patched_sha256=admin_x_patched_sha,
                nginx_reload_cmd="true",
                tx_id="tx-C",
                tx_state_path=str(tx_file),
                tx_ttl_sec=120.0,
            )
            self.assertEqual(subprocess.run(["bash", "-c", sh_apply_c]).returncode, 0)
            sh_rb_c = sti._build_nginx_rollback_inner_bash(
                snippet_path=str(snip),
                remote_tmp=str(cand_c),
                backup_path=str(bak_c),
                rollback_tmp=str(rb_c),
                orig_sha256=admin_x_sha,
                patched_sha256=admin_x_patched_sha,
                nginx_reload_cmd="true",
                tx_id="tx-C",
                tx_state_path=str(tx_file),
            )
            self.assertEqual(subprocess.run(["bash", "-c", sh_rb_c]).returncode, 0)
            self.assertEqual(snip.read_text(encoding="utf-8"), admin_x)

            # 4) r09-seat03-R2 + r09-seat03-R5: First swap on fresh `{}` host creates non-empty `.bak-*-verified`,
            #    prunes empty `{}` pre-swap backup, allows full README recovery if map is lost, and blocks base catalog!
            first_dir = root / "first_swap_shared"
            first_dir.mkdir()
            first_map = first_dir / "tokensig-icon-map.json"
            empty_init = b"{}\n"
            first_map.write_bytes(empty_init)
            first_cand = first_dir / "tokensig-icon-map.json.tmp-first"
            first_bak = first_dir / "tokensig-icon-map.json.bak-first"
            first_nonempty = (json.dumps({"cli_primary": {k_b: "img_v3_02187_primary_kb"}}) + "\n").encode("utf-8")
            first_cand.write_bytes(first_nonempty)
            sh_first_swap = sti._build_remote_map_swap_inner_bash(
                remote_map_path=str(first_map),
                remote_tmp=str(first_cand),
                remote_bak=str(first_bak),
                clean_app="cli_primary",
                latest_exists=True,
                latest_sha=hashlib.sha256(empty_init).hexdigest(),
                candidate_sha256=hashlib.sha256(first_nonempty).hexdigest(),
                verify_cmd="true",
                chown_cmd="true",
                reader_check_cmd="true",
            )
            r_first = subprocess.run(["bash", "-c", sh_first_swap], capture_output=True, text=True)
            self.assertEqual(r_first.returncode, 0, r_first.stderr)
            baks_after_first = list(first_dir.glob("tokensig-icon-map.json.bak-*"))
            self.assertEqual(len(baks_after_first), 1)
            self.assertEqual(baks_after_first[0].read_bytes(), first_nonempty)

            # Simulate accidental deletion of tokensig-icon-map.json after 1st upload:
            first_map.unlink()
            # r09-seat03-R5: Unmapped bootstrap catalog MUST fail (`rc == 46`) when `.populated`/`.bak-*` exists!
            b_rdir = root / "r9_boot_icons"
            b_rdir.mkdir()
            b_cand = b_rdir / ".catalog.tmp"
            b_raw = b'{"version":1,"groups":[{"name":"g","images":[{"k":"' + k_b.encode() + b'","d":"1","e":"png"}]}]}\n'
            b_cand.write_bytes(b_raw)
            sh_boot_pop = sti._build_catalog_publish_inner_bash(
                remote_dir=str(b_rdir),
                remote_tmp=str(b_cand),
                remote_final=str(b_rdir / "catalog.json"),
                catalog_sha256=hashlib.sha256(b_raw).hexdigest(),
                is_mapped_catalog=False,
                expected_remote_map_path=str(first_map),
                chown_cmd="true",
                owner_check_cmd="true",
                reader_check_cmd="true",
            )
            self.assertEqual(subprocess.run(["bash", "-c", sh_boot_pop]).returncode, 46)

            # Recovering latest `.bak-*` per README restores exact verified non-empty map!
            import shlex

            restore_sh = (
                f"latest=$(ls -1t {shlex.quote(str(first_dir))}/tokensig-icon-map.json.bak-* | head -n 1) && "
                f'test -n "$latest" && cp -p "$latest" {shlex.quote(str(first_map))}.restore && '
                f"mv -f {shlex.quote(str(first_map))}.restore {shlex.quote(str(first_map))}"
            )
            self.assertEqual(subprocess.run(["bash", "-c", restore_sh]).returncode, 0)
            self.assertEqual(first_map.read_bytes(), first_nonempty)

            # 5) r07-seat02-R6: CLI `verify-public --origin-ip ""` or `"   "` MUST raise ValueError without public fallback!
            with (
                mock.patch.object(sti, "verify_public_catalog", return_value={"ok": True}) as m_vp,
                mock.patch("sys.stdout", new=io.StringIO()),
            ):
                for bad_cli_ip in ("", "   ", "not-an-ip"):
                    with self.assertRaises(ValueError):
                        sti.main(["verify-public", "--origin-ip", bad_cli_ip])
                m_vp.assert_not_called()

                sti.main(["verify-public", "--base-url", "https://www.wangjinghong.com"])
                m_vp.assert_called_once()
                self.assertIsNone(m_vp.call_args.kwargs["origin_ip"])
                self.assertFalse(m_vp.call_args.kwargs["strict_headers"])

            # 6) r11-seat04-R3: Bounded fail-fast pool in verify_public_catalog & build_catalog MUST stop
            #    submitting remaining ~1,380 queued items immediately on the first probe/download failure!
            many_keys = [f"img_v3_02e1_failfast_probe_{i:04d}" for i in range(60)]
            many_cat = {
                "version": 1,
                "totalGroups": 1,
                "totalItems": 60,
                "uniqueIcons": 60,
                "groups": [{"name": "批量组", "images": [{"k": k, "d": str(i), "e": "png"} for i, k in enumerate(many_keys)]}],
            }
            probed_paths: list[str] = []

            def fast_fail_probe(_base: str, path_q: str, **_kw: object) -> tuple[int, dict[str, str], bytes]:
                probed_paths.append(path_q)
                if path_q == "/tokensig-icons/catalog.json":
                    return 200, {"cache-control": "public, max-age=300"}, json.dumps(many_cat).encode("utf-8")
                if path_q.endswith(f"{many_keys[1]}.png"):
                    return 404, {}, b"not found"
                return 200, {"cache-control": "public, max-age=31536000, immutable"}, FAKE_PNG

            with mock.patch.object(sti, "_probe_url", side_effect=fast_fail_probe):
                with self.assertRaisesRegex(ValueError, "returned HTTP 404"):
                    sti.verify_public_catalog(
                        base_url="https://www.wangjinghong.com",
                        check_all_icons=True,
                        verify_workers=4,
                        min_groups=1,
                        min_unique=60,
                    )
            # Only catalog.json + at most a tiny bounded window (<< 60 icons!) were probed before aborting!
            self.assertLessEqual(len(probed_paths), 12)

            # 7) r02-seat03-R1: Producer/consumer alignment between S1 validate_catalog_data/build_catalog
            #    and S2a frontend parseTokenSigIconCatalog:
            #    - build_catalog merges upstream groups whose names normalize to the same name;
            #    - validate_catalog_data rejects duplicate group names and any malformed primaryAppMapSha256.
            dup_presets = root / "dup-group-presets.json"
            k_dup_1 = "img_v3_02h9_merge_group_0001"
            k_dup_2 = "img_v3_02h9_merge_group_0002"
            dup_presets.write_text(
                json.dumps(
                    {
                        "result": [
                            {"name": "蜡 笔 小 新", "images": [{"key": k_dup_1, "description": "A"}]},
                            {"name": "蜡笔小新", "images": [{"key": k_dup_2, "description": "B"}]},
                        ]
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            merged_cat = sti.build_catalog(
                out_dir=root / "merged-out",
                presets_file=dup_presets,
                min_groups=1,
                min_unique=2,
                downloader=lambda _k: FAKE_PNG,
            )
            self.assertEqual(merged_cat["totalGroups"], 1)
            self.assertEqual(len(merged_cat["groups"]), 1)
            self.assertEqual(merged_cat["groups"][0]["name"], "蜡笔小新")
            self.assertEqual([x["k"] for x in merged_cat["groups"][0]["images"]], [k_dup_1, k_dup_2])

            with self.assertRaisesRegex(ValueError, "Duplicate group name"):
                sti.validate_catalog_data(
                    {
                        "version": 1,
                        "totalGroups": 2,
                        "totalItems": 2,
                        "uniqueIcons": 2,
                        "groups": [
                            {"name": "重复组", "images": [{"k": k_dup_1, "d": "1", "e": "png"}]},
                            {"name": "重复组", "images": [{"k": k_dup_2, "d": "2", "e": "png"}]},
                        ],
                    }
                )

            for bad_sha in ("not-64-lowercase-hex", None):
                with self.assertRaisesRegex(ValueError, "primaryAppMapSha256"):
                    sti.validate_catalog_data(
                        {
                            "version": 1,
                            "totalGroups": 1,
                            "totalItems": 1,
                            "uniqueIcons": 1,
                            "primaryAppId": "cli_ab9d1f88e2381d07",
                            "primaryAppMappedKeys": [k_dup_1],
                            "primaryAppMapSha256": bad_sha,
                            "groups": [
                                {"name": "单组", "images": [{"k": k_dup_1, "d": "1", "e": "png"}]},
                            ],
                        },
                        require_map_sha_when_mapped=False,
                    )


if __name__ == "__main__":
    unittest.main()
