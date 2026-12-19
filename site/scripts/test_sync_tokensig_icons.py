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

        # Transactional rollback test when post-reload origin verification fails
        calls: list[str] = []

        def fake_ssh(remote_host: str, ssh_key: str | None, remote_cmd: str) -> str:
            calls.append(remote_cmd)
            if "cat /etc/nginx/snippets/wangjinghong-api.conf" in remote_cmd:
                return original
            return "ok"

        with self.assertRaises(RuntimeError):
            sti.transactional_patch_nginx_snippet(
                remote_host="root@example",
                ssh_key="/tmp/fake_key",
                origin_ip="203.0.113.10",
                legacy_manifest=[],
                ssh_runner=fake_ssh,
                scp_writer=lambda *a, **kw: calls.append("scp_write"),
                verifier=lambda **kw: (_ for _ in ()).throw(RuntimeError("origin 404 on legacy icon")),
            )
        joined = "\n".join(calls)
        self.assertIn("cp -p", joined)
        # Must restore backup and reload nginx on verifier failure
        self.assertTrue(any("mv -f" in c and "nginx -t && systemctl reload nginx" in c for c in calls))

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
            sti.rsync_to_ecs(
                out_dir=out_dir,
                preset_keys_file=preset_file,
                remote_host="root@example",
                ssh_key=None,
                ssh_runner=lambda *a: expected_sha,
                cmd_runner=lambda argv, **kw: transferred_cmds.append(list(argv)),
            )
            self.assertTrue(len(transferred_cmds) >= 2)
            flat = " ".join(" ".join(c) for c in transferred_cmds)
            self.assertNotIn("presets-raw.json", flat)
            self.assertNotIn("upload-checkpoint.json", flat)

    def test_06_verify_public_catalog_and_404_no_immutable_cache(self) -> None:
        k_png = "img_v3_02e1_11111111-2222-3333-4444-55555555555g"
        k_gif = "img_v3_02e1_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeeg"
        catalog_payload = {
            "version": 1,
            "totalGroups": 1,
            "totalItems": 2,
            "uniqueIcons": 2,
            "primaryAppId": "cli_primary",
            "primaryAppMappedKeys": [k_png, k_gif],
            "groups": [
                {
                    "name": "本月热门",
                    "images": [
                        {"k": k_png, "d": "TOP 1", "e": "png"},
                        {"k": k_gif, "d": "TOP 2", "e": "gif"},
                    ],
                }
            ],
        }
        leak_immutable_on_404 = {"enabled": False}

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
                elif self.path == f"/tokensig-icons/{k_png}.png":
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
                    min_groups=1,
                    min_unique=2,
                    expect_primary_mapped_count=2,
                )
                self.assertEqual(summary["legacy_checked"], 2)
                self.assertEqual(summary["legacy_gif_checked"], 1)
                self.assertTrue(summary["not_found_cache_clean"])

                # Expect mapped count mismatch fails
                with self.assertRaises(ValueError):
                    sti.verify_public_catalog(
                        base_url=base_url,
                        legacy_items=legacy,
                        strict_headers=True,
                        min_groups=1,
                        min_unique=2,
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
                        min_unique=2,
                    )
            finally:
                httpd.shutdown()

    def test_07_feishu_incremental_upload_backoff_token_refresh_and_remote_verify(self) -> None:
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
            (out_dir / "catalog.json").write_text(
                json.dumps(
                    {
                        "version": 1,
                        "totalGroups": 1,
                        "totalItems": 3,
                        "uniqueIcons": 3,
                        "groups": [
                            {
                                "name": "组",
                                "images": [
                                    {"k": k_done, "d": "1", "e": "png"},
                                    {"k": k_new1, "d": "2", "e": "png"},
                                    {"k": k_new2, "d": "3", "e": "png"},
                                ],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            map_file = root / "map.json"
            map_file.write_text(
                json.dumps({"cli_app": {k_done: "img_v3_02187_existing"}}),
                encoding="utf-8",
            )

            token_calls = {"count": 0}
            upload_attempts: dict[str, int] = {}

            def fake_token_fetcher(app_id: str, app_secret: str) -> str:
                token_calls["count"] += 1
                return f"tok_{token_calls['count']}"

            def fake_image_uploader(token: str, icon_key: str, file_path: Path) -> tuple[int, dict[str, object]]:
                cnt = upload_attempts.get(icon_key, 0) + 1
                upload_attempts[icon_key] = cnt
                if icon_key == k_new1 and cnt == 1:
                    # Simulate rate-limit 429 first
                    return 429, {"code": 99991400, "msg": "rate limit"}
                if icon_key == k_new2 and cnt == 1:
                    # Simulate expired tenant_access_token
                    return 200, {"code": 99991663, "msg": "token expired"}
                return 200, {"code": 0, "data": {"image_key": f"img_v3_02187_owned_{icon_key[-4:]}"}}

            remote_cmds: list[str] = []

            result_map = sti.upload_missing_icons_to_feishu(
                out_dir=out_dir,
                checkpoint_dir=ckpt_dir,
                map_file=map_file,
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
                ssh_runner=lambda _h, _k, cmd: (remote_cmds.append(cmd), "ok")[1],
                scp_writer=lambda *a, **kw: remote_cmds.append("scp_map_tmp"),
            )

            self.assertNotIn(k_done, upload_attempts)
            self.assertEqual(upload_attempts[k_new1], 2)
            self.assertEqual(upload_attempts[k_new2], 2)
            self.assertGreaterEqual(token_calls["count"], 2)
            self.assertEqual(len(result_map["cli_app"]), 3)
            # Local --map-file must be atomically updated too
            saved_local = json.loads(map_file.read_text(encoding="utf-8"))
            self.assertEqual(len(saved_local["cli_app"]), 3)
            # Remote replacement must set 0644, test www-data read, and verify Django resolution
            joined_remote = "\n".join(remote_cmds)
            self.assertIn("chmod 0644", joined_remote)
            self.assertIn("www-data", joined_remote)
            self.assertIn("resolve_feishu_image_key", joined_remote)


if __name__ == "__main__":
    unittest.main()
