"""Sandbox deploy, Nginx AST preflight, custom path confinement, rollback, and --restore-db tests for comment images."""

from __future__ import annotations

import contextlib
import http.cookies
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import unittest
import urllib.error
import urllib.request
from typing import Any

from PIL import Image

from deploy import remote_server, sqlite_ops
from deploy.runtime import DeployConfig, DeployError, build_runtime_env
from deploy.tests.helpers import DEPLOY_DIR, DeploySandbox

SLUG = "harness-cold-start"


def _make_large_png_bytes(min_bytes: int = 70_000) -> bytes:
    """Build a deterministic noisy RGB PNG strictly larger than 64 KiB."""
    raw = os.urandom(320 * 260 * 3)
    img = Image.frombytes("RGB", (320, 260), raw)
    buf = io.BytesIO()
    img.save(buf, format="PNG", compress_level=0)
    data = buf.getvalue()
    assert len(data) >= min_bytes, f"Expected >= {min_bytes} bytes, got {len(data)}"
    return data


def _encode_multipart_form(
    fields: dict[str, str],
    *,
    file_field: str,
    filename: str,
    file_bytes: bytes,
    content_type: str = "image/png",
) -> tuple[bytes, str]:
    boundary = "----wjhCommentImageBoundary9f8e7d6c"
    chunks: list[bytes] = []
    for k, v in fields.items():
        chunks.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{k}"\r\n\r\n'
                f"{v}\r\n"
            ).encode("utf-8")
        )
    chunks.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode("utf-8")
    )
    chunks.append(file_bytes)
    chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def _sandbox_csrf(sbx: DeploySandbox) -> tuple[str, str]:
    status, hdrs, me_data = sbx.http_request("/api/me/")
    assert status == 200, f"GET /api/me/ failed: {status} {me_data}"
    jar = http.cookies.SimpleCookie()
    for line in hdrs.get("set-cookie-all", "").splitlines():
        if line.strip():
            jar.load(line)
    return me_data["csrfToken"], jar["csrftoken"].value


def _sandbox_upload_guest_image(
    sbx: DeploySandbox,
    *,
    slug: str = SLUG,
    raw_bytes: bytes | None = None,
    client_ipv6: str = "2001:db8::10",
) -> tuple[int, Any]:
    csrf_tok, csrf_cookie = _sandbox_csrf(sbx)
    body, ctype = _encode_multipart_form(
        {"slug": slug, "expectedAuthorKind": "guest"},
        file_field="image",
        filename="upload.png",
        file_bytes=_make_large_png_bytes() if raw_bytes is None else raw_bytes,
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(
        f"{sbx.base_url}/api/comments/images/",
        data=body,
        method="POST",
        headers={
            "Host": "www.wangjinghong.com",
            "X-Forwarded-Proto": "https",
            "Origin": "https://www.wangjinghong.com",
            "Content-Type": ctype,
            "X-CSRFToken": csrf_tok,
            "Cookie": f"csrftoken={csrf_cookie}",
            "X-Forwarded-For": client_ipv6,
        },
    )
    try:
        with opener.open(req, timeout=5.0) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read().decode("utf-8", errors="replace")
        finally:
            exc.close()
        return exc.code, json.loads(raw)


def _sandbox_get_raw(
    sbx: DeploySandbox, path: str
) -> tuple[int, dict[str, str], bytes]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(
        f"{sbx.base_url}{path}",
        method="GET",
        headers={
            "Host": "www.wangjinghong.com",
            "X-Forwarded-Proto": "https",
        },
    )
    try:
        with opener.open(req, timeout=5.0) as resp:
            return (
                resp.status,
                {k.lower(): v for k, v in resp.headers.items()},
                resp.read(),
            )
    except urllib.error.HTTPError as exc:
        try:
            data = exc.read()
            hdrs = {k.lower(): v for k, v in exc.headers.items()}
        finally:
            exc.close()
        return exc.code, hdrs, data


def _sandbox_post_guest_comment_with_images(
    sbx: DeploySandbox,
    *,
    slug: str = SLUG,
    body: str,
    image_tokens: list[str],
    client_ipv6: str = "2001:db8::10",
) -> tuple[int, Any]:
    csrf_tok, csrf_cookie = _sandbox_csrf(sbx)
    status, _, payload = sbx.http_request(
        f"/api/notes/{slug}/comments/",
        method="POST",
        json_body={
            "body": body,
            "expectedAuthorKind": "guest",
            "imageTokens": image_tokens,
        },
        extra_headers={
            "Origin": "https://www.wangjinghong.com",
            "X-CSRFToken": csrf_tok,
            "Cookie": f"csrftoken={csrf_cookie}",
            "X-Forwarded-For": client_ipv6,
        },
    )
    return status, payload


def _strip_comment_images_from_server(staged_server: Path) -> None:
    """Turn a cloned server tree into a simulated pre-comment-images release (v1)."""
    for rel_remove in (
        "comments/migrations/0003_comment_images.py",
        "comments/image_storage.py",
        "comments/capabilities.py",
        "comments/management/commands/cleanup_comment_images.py",
    ):
        target = staged_server / rel_remove
        assert target.is_file(), f"Expected {target} to exist before stripping"
        target.unlink()

    models_py = staged_server / "comments" / "models.py"
    models_txt = models_py.read_text(encoding="utf-8")
    idx_img_import = models_txt.index("from comments.image_storage import (")
    idx_max_body = models_txt.index("MAX_COMMENT_BODY_LENGTH = 1000")
    models_txt = models_txt[:idx_img_import] + models_txt[idx_max_body:]
    placeholder_field = (
        "    body_is_placeholder = models.BooleanField(\n"
        '        "正文是否为纯图占位",\n'
        "        default=False,\n"
        "        db_default=False,\n"
        "    )\n"
    )
    assert placeholder_field in models_txt
    models_txt = models_txt.replace(placeholder_field, "", 1)
    models_txt = models_txt[: models_txt.index("class CommentImage(models.Model):")]
    models_py.write_text(models_txt, encoding="utf-8")

    admin_py = staged_server / "comments" / "admin.py"
    admin_py.write_text(
        '"""Admin registration for strictly read/delete-only Comment moderation."""\n\n'
        "from __future__ import annotations\n\n"
        "from django.contrib import admin\n"
        "from django.http import HttpRequest\n\n"
        "from comments.models import GUEST_DISPLAY_NAME, Comment\n"
        "from comments.permissions import can_delete_comment\n\n"
        "@admin.register(Comment)\n"
        "class CommentAdmin(admin.ModelAdmin):\n"
        '    list_display = ("id", "note_slug", "created_at")\n'
        '    readonly_fields = ("note_slug", "author", "body", "created_at", "parent", "reply_to")\n'
        "    def has_add_permission(self, request: HttpRequest) -> bool:\n"
        "        return False\n"
        "    def has_change_permission(self, request: HttpRequest, obj: Comment | None = None) -> bool:\n"
        "        return False\n",
        encoding="utf-8",
    )

    serializers_py = staged_server / "comments" / "serializers.py"
    ser_txt = serializers_py.read_text(encoding="utf-8")
    ser_txt = ser_txt.replace(
        "from comments.models import GUEST_DISPLAY_NAME, Comment, CommentImage",
        "from comments.models import GUEST_DISPLAY_NAME, Comment",
    )
    ser_txt = (
        ser_txt[: ser_txt.index("def serialize_comment_image(")]
        + 'def serialize_comment(comment: Comment, *, viewer: Any) -> dict[str, Any]:\n'
        '    return {\n'
        '        "id": comment.pk,\n'
        '        "body": comment.body,\n'
        '        "createdAt": format_utc_iso(comment.created_at),\n'
        '        "canDelete": can_delete_comment(viewer, comment),\n'
        '        "author": serialize_comment_author(comment),\n'
        '        "parentId": comment.parent_id,\n'
        '        "replyTo": serialize_reply_target(comment),\n'
        '    }\n\n'
        'def serialize_root_comment(comment: Comment, *, viewer: Any, reply_count: int, latest_reply: Comment | None) -> dict[str, Any]:\n'
        '    payload = serialize_comment(comment, viewer=viewer)\n'
        '    payload["replyCount"] = reply_count\n'
        '    payload["latestReply"] = serialize_comment(latest_reply, viewer=viewer) if latest_reply is not None else None\n'
        '    return payload\n'
    )
    serializers_py.write_text(ser_txt, encoding="utf-8")

    views_py = staged_server / "comments" / "views.py"
    views_py.write_text(
        '"""Minimal pre-comment-images views stub matching v1 comment list and create contracts."""\n\n'
        "from __future__ import annotations\n\n"
        "import json\n"
        "from django.db.models import Count, OuterRef, Subquery\n"
        "from django.http import HttpRequest, HttpResponse, JsonResponse\n"
        "from django.views.decorators.csrf import csrf_exempt, csrf_protect\n\n"
        "from comments.models import Comment\n"
        "from comments.serializers import serialize_comment, serialize_root_comment\n"
        "from comments.slugs import get_valid_note_slugs\n"
        "from config.http import empty_no_store, json_no_store\n\n"
        "@csrf_protect\n"
        "def _create(request: HttpRequest, slug: str) -> JsonResponse:\n"
        "    if slug not in get_valid_note_slugs():\n"
        '        return json_no_store({"code": "note_not_found", "message": "not found"}, status=404)\n'
        '    payload = json.loads(request.body.decode("utf-8"))\n'
        '    body = str(payload.get("body", "")).strip()\n'
        "    if not body:\n"
        '        return json_no_store({"code": "invalid_body", "message": "empty"}, status=400)\n'
        "    c = Comment(note_slug=slug, author=None, body=body)\n"
        "    c.full_clean()\n"
        "    c.save()\n"
        "    return json_no_store(serialize_root_comment(c, viewer=request.user, reply_count=0, latest_reply=None), status=201)\n\n"
        "@csrf_exempt\n"
        "def note_comments_view(request: HttpRequest, slug: str) -> JsonResponse:\n"
        '    if request.method == "POST":\n'
        "        return _create(request, slug)\n"
        "    rows = list(\n"
        "        Comment.objects.filter(note_slug=slug, parent__isnull=True)\n"
        '        .select_related("author", "reply_to__author")\n'
        '        .annotate(reply_count=Count("replies"), latest_reply_id=Subquery(Comment.objects.filter(parent_id=OuterRef("pk")).order_by("-pk").values("pk")[:1]))\n'
        '        .order_by("-pk")[:20]\n'
        "    )\n"
        "    items = [serialize_root_comment(r, viewer=request.user, reply_count=r.reply_count, latest_reply=None) for r in rows]\n"
        '    return json_no_store({"items": items, "nextBefore": None, "repliesEnabled": True}, status=200)\n\n'
        "@csrf_exempt\n"
        "def comment_replies_view(request: HttpRequest, comment_id: str) -> HttpResponse:\n"
        '    return json_no_store({"code": "comment_not_found", "message": "not found"}, status=404)\n\n'
        "@csrf_exempt\n"
        "def delete_comment_view(request: HttpRequest, comment_id: str) -> HttpResponse:\n"
        "    Comment.objects.filter(pk=int(comment_id)).delete()\n"
        "    return empty_no_store(status=204)\n",
        encoding="utf-8",
    )

    urls_py = staged_server / "config" / "urls.py"
    urls_txt = urls_py.read_text(encoding="utf-8")
    for snippet in (
        "    comment_image_file_view,\n",
        "    comment_images_upload_view,\n",
        '    path(\n        "api/comments/images/",\n        comment_images_upload_view,\n        name="api-comment-images-upload",\n    ),\n',
        '    path(\n        "api/comments/images/<str:filename>",\n        comment_image_file_view,\n        name="api-comment-image-file",\n    ),\n',
    ):
        assert snippet in urls_txt, f"Expected snippet in urls.py: {snippet!r}"
        urls_txt = urls_txt.replace(snippet, "", 1)
    urls_py.write_text(urls_txt, encoding="utf-8")

    acc_views_py = staged_server / "accounts" / "views.py"
    acc_txt = acc_views_py.read_text(encoding="utf-8")
    for snippet in (
        "from comments.capabilities import is_guest_comment_images_allowed\n",
        "    guest_comment_images_allowed = is_guest_comment_images_allowed()\n",
        '                "guestCommentImagesAllowed": guest_comment_images_allowed,\n',
        '            "guestCommentImagesAllowed": guest_comment_images_allowed,\n',
    ):
        assert snippet in acc_txt, f"Expected snippet in accounts/views.py: {snippet!r}"
        acc_txt = acc_txt.replace(snippet, "")
    acc_views_py.write_text(acc_txt, encoding="utf-8")


class CommentImagesDeployAndRollbackTests(unittest.TestCase):
    def _cfg(self, sbx: DeploySandbox) -> DeployConfig:
        return DeployConfig(
            app_root=sbx.app_root,
            etc_env=sbx.etc_env,
            var_dir=sbx.var_dir,
            lock_file=sbx.lock_file,
            systemctl_bin=str(sbx.systemctl_bin),
            health_url=sbx.health_url,
            keep_releases=10,
            keep_backups=10,
            health_retries=15,
            health_interval=0.1,
            health_timeout=2.0,
        )

    def test_custom_comment_images_path_and_overlap_confinement(self) -> None:
        sbx = DeploySandbox()
        self.addCleanup(sbx.close)

        # Default derives <sqlite_parent>/comment-images and SQLITE_BACKUPS_PATH=<var>/backups
        env_default, sqlite_default, _, _ = build_runtime_env(
            {}, var_dir=sbx.var_dir, app_root=sbx.app_root
        )
        self.assertEqual(
            Path(env_default["COMMENT_IMAGES_PATH"]),
            sqlite_default.parent / "comment-images",
        )
        self.assertEqual(
            Path(env_default["SQLITE_BACKUPS_PATH"]),
            sbx.var_dir.resolve() / "backups",
        )

        # Nested SQLITE_PATH derives nested comment-images while keeping SQLITE_BACKUPS_PATH at <var>/backups
        nested_sqlite = sbx.var_dir / "db" / "live.sqlite3"
        env_nested, _, _, _ = build_runtime_env(
            {"SQLITE_PATH": str(nested_sqlite)},
            var_dir=sbx.var_dir,
            app_root=sbx.app_root,
        )
        self.assertEqual(
            Path(env_nested["COMMENT_IMAGES_PATH"]),
            nested_sqlite.resolve().parent / "comment-images",
        )
        self.assertEqual(
            Path(env_nested["SQLITE_BACKUPS_PATH"]),
            sbx.var_dir.resolve() / "backups",
        )

        # Reject escape outside var_dir or overlap with backups/, cache/, mail/, or SQLITE_PATH
        for bad_cimg in (
            "/tmp/outside-comment-images",
            str(sbx.var_dir / "backups"),
            str(sbx.var_dir / "backups" / "imgs"),
            str(sbx.var_dir / "cache"),
            str(sbx.var_dir / "cache" / "imgs"),
            str(sbx.var_dir / "mail"),
            str(sbx.var_dir / "db.sqlite3"),
        ):
            with self.subTest(bad_cimg=bad_cimg):
                with self.assertRaises(DeployError):
                    build_runtime_env(
                        {"COMMENT_IMAGES_PATH": bad_cimg},
                        var_dir=sbx.var_dir,
                        app_root=sbx.app_root,
                    )

        # Custom COMMENT_IMAGES_PATH in server.env is initialized by deploy_release AND used by running WSGI daemon!
        custom_cimg = sbx.var_dir / "custom-cimg"
        with sbx.etc_env.open("a", encoding="utf-8") as fh:
            fh.write(f"COMMENT_IMAGES_PATH={custom_cimg}\n")
        cfg = self._cfg(sbx)
        staged = sbx.clone_staged_server("v-custom-cimg")
        remote_server.deploy_release(
            cfg, staged_server=staged, release_id="v-custom-cimg"
        )
        self.assertTrue(custom_cimg.is_dir())

        up_status, up_payload = _sandbox_upload_guest_image(sbx)
        self.assertEqual(up_status, 201, up_payload)
        webp_files = list(custom_cimg.glob("*.webp"))
        self.assertEqual(len(webp_files), 1)

    def test_nginx_ast_preflight_and_code_only_rollback_roundtrip(self) -> None:
        sbx = DeploySandbox()
        self.addCleanup(sbx.close)
        cfg = self._cfg(sbx)

        full_nginx_text = (DEPLOY_DIR / "nginx-wangjinghong.conf").read_text(
            encoding="utf-8"
        )
        self.assertIn("location = /api/comments/images/", full_nginx_text)
        self.assertIn("location ^~ /api/comments/images/", full_nginx_text)

        # Start with v1 (pre-comment-images) + legacy Nginx without /api/comments/images/ blocks
        legacy_without_cimg = (
            full_nginx_text[: full_nginx_text.index("# Comment image upload")]
            + full_nginx_text[
                full_nginx_text.index("# Privacy-preserving page analytics beacon") :
            ]
        )
        sbx.nginx_snippet_path.write_text(legacy_without_cimg, encoding="utf-8")

        staged_v1 = sbx.clone_staged_server("v1-pre-cimg")
        _strip_comment_images_from_server(staged_v1)
        remote_server.deploy_release(cfg, staged_server=staged_v1, release_id="v1")

        # Create 2 comments on v1 and delete the 2nd to leave a sqlite_sequence high-water mark = 2
        c1 = sbx.post_guest_comment(SLUG, "v1 历史留言一")
        c2 = sbx.post_guest_comment(SLUG, "v1 待删高水位留言")
        self.assertGreater(c2["id"], c1["id"])
        del_status, _, _ = sbx.http_request(
            f"/api/comments/{c2['id']}/delete/", method="POST"
        )
        self.assertEqual(del_status, 204)

        # Negative Nginx AST preflight cases for v2 (contains comments/image_storage.py):
        # 1) Missing /api/comments/images/ blocks
        staged_v2 = sbx.clone_staged_server("v2-with-cimg")
        with self.assertRaisesRegex(DeployError, r"/api/comments/images/"):
            remote_server.deploy_release(
                cfg, staged_server=staged_v2, release_id="v2-missing-nginx"
            )
        self.assertEqual(
            (sbx.app_root / "current").resolve(),
            (sbx.app_root / "releases" / "v1").resolve(),
        )

        # 2) client_max_body_size < 6m on `= /api/comments/images/`
        sbx.nginx_snippet_path.write_text(
            full_nginx_text.replace("client_max_body_size 6m;", "client_max_body_size 64k;", 1),
            encoding="utf-8",
        )
        with self.assertRaisesRegex(DeployError, r"client_max_body_size"):
            remote_server.deploy_release(
                cfg, staged_server=staged_v2, release_id="v2-small-body"
            )

        # 3) Prefix block placed AFTER `location ^~ /api/`
        cimg_section = full_nginx_text[
            full_nginx_text.index("# Comment image upload") : full_nginx_text.index(
                "# Privacy-preserving page analytics beacon"
            )
        ]
        misordered_nginx = legacy_without_cimg + "\n" + cimg_section
        sbx.nginx_snippet_path.write_text(misordered_nginx, encoding="utf-8")
        with self.assertRaisesRegex(DeployError, r"/api/comments/images/"):
            remote_server.deploy_release(
                cfg, staged_server=staged_v2, release_id="v2-misordered"
            )

        # 4) Overriding upstream private Cache-Control with no-store inside `^~ /api/comments/images/`
        no_store_override = full_nginx_text.replace(
            'add_header Content-Security-Policy "default-src \'none\'; sandbox" always;',
            'add_header Cache-Control "private, no-store" always;\n    add_header Content-Security-Policy "default-src \'none\'; sandbox" always;',
            1,
        )
        sbx.nginx_snippet_path.write_text(no_store_override, encoding="utf-8")
        with self.assertRaisesRegex(DeployError, r"Cache-Control"):
            remote_server.deploy_release(
                cfg, staged_server=staged_v2, release_id="v2-nostore-override"
            )

        # Restore compliant Nginx snippet -> v2 deploy succeeds!
        sbx.nginx_snippet_path.write_text(full_nginx_text, encoding="utf-8")
        remote_server.deploy_release(cfg, staged_server=staged_v2, release_id="v2")

        # Upload > 64 KiB PNG on v2 and publish a pure-image comment + text+image comment
        up1_status, up1 = _sandbox_upload_guest_image(sbx)
        self.assertEqual(up1_status, 201, up1)
        pure_status, pure_comment = _sandbox_post_guest_comment_with_images(
            sbx, body="", image_tokens=[up1["uploadToken"]]
        )
        self.assertEqual(pure_status, 201, pure_comment)
        # Verify sqlite_sequence high-water mark was preserved across 0003 migration!
        self.assertGreater(pure_comment["id"], c2["id"])
        self.assertEqual(pure_comment["body"], "[图片]")
        self.assertIs(pure_comment["bodyIsPlaceholder"], True)
        img_url = pure_comment["images"][0]["url"]

        img_status, img_hdrs, img_bytes = _sandbox_get_raw(sbx, img_url)
        self.assertEqual(img_status, 200)
        self.assertEqual(img_hdrs.get("content-type"), "image/webp")
        self.assertEqual(img_hdrs.get("cache-control"), "private, max-age=3600")
        self.assertEqual(len(img_bytes), up1["sizeBytes"])

        # Pure code-only rollback to v1 WITHOUT --restore-db MUST succeed!
        remote_server.rollback_release(cfg, to_release="v1")
        self.assertEqual(
            (sbx.app_root / "current").resolve(),
            (sbx.app_root / "releases" / "v1").resolve(),
        )
        v1_list_status, _, v1_list = sbx.http_request(f"/api/notes/{SLUG}/comments/")
        self.assertEqual(v1_list_status, 200)
        self.assertEqual(v1_list["items"][0]["body"], "[图片]")

        # v1 can still create new text comments while body_is_placeholder column uses DEFAULT 0
        v1_new = sbx.post_guest_comment(SLUG, "回退期间新增纯文本留言")
        self.assertGreater(v1_new["id"], pure_comment["id"])

        # Forward deploy v3 restores full image payloads and 200 image serving!
        staged_v3 = sbx.clone_staged_server("v3-forward")
        remote_server.deploy_release(cfg, staged_server=staged_v3, release_id="v3")
        v3_list_status, _, v3_list = sbx.http_request(f"/api/notes/{SLUG}/comments/")
        self.assertEqual(v3_list_status, 200)
        self.assertIs(v3_list["imagesEnabled"], True)
        imaged_row = next(
            it for it in v3_list["items"] if it["id"] == pure_comment["id"]
        )
        self.assertIs(imaged_row["bodyIsPlaceholder"], True)
        self.assertEqual(imaged_row["images"][0]["url"], img_url)
        self.assertEqual(_sandbox_get_raw(sbx, img_url)[0], 200)

    def test_restore_db_backup_protection_and_deleted_file_degradation(self) -> None:
        sbx = DeploySandbox()
        self.addCleanup(sbx.close)

        # Configure nested SQLITE_PATH=<var>/db/live.sqlite3 while backups remain at <var>/backups
        nested_sqlite = sbx.var_dir / "db" / "live.sqlite3"
        env_text = sbx.etc_env.read_text(encoding="utf-8").replace(
            f"SQLITE_PATH={sbx.var_dir / 'db.sqlite3'}",
            f"SQLITE_PATH={nested_sqlite}",
        )
        sbx.etc_env.write_text(env_text, encoding="utf-8")
        os.chmod(sbx.etc_env, 0o600)

        cfg = self._cfg(sbx)
        staged = sbx.clone_staged_server("v-restore")
        remote_server.deploy_release(cfg, staged_server=staged, release_id="v-restore")

        parsed_env = remote_server.load_and_validate_env_file(sbx.etc_env)
        runtime_env, sqlite_path, _, _ = build_runtime_env(
            parsed_env, var_dir=sbx.var_dir, app_root=sbx.app_root
        )
        cimg_dir = Path(runtime_env["COMMENT_IMAGES_PATH"])
        backups_dir = sbx.var_dir / "backups"
        venv_py = str(sbx.app_root / "shared" / "venv" / "bin" / "python")
        server_dir = sbx.app_root / "current" / "server"

        def _take_backup(name: str) -> Path:
            dst = backups_dir / name
            self.assertEqual(sqlite_ops.main(["backup", str(sqlite_path), str(dst)]), 0)
            return dst

        def _run_cleanup(*extra_args: str) -> dict[str, int]:
            proc = subprocess.run(
                [
                    venv_py,
                    "manage.py",
                    "cleanup_comment_images",
                    "--grace-seconds",
                    "0",
                    "--json",
                    *extra_args,
                ],
                cwd=str(server_dir),
                env=runtime_env,
                capture_output=True,
                text=True,
                check=True,
            )
            return json.loads(proc.stdout)

        # (5a) Snapshot A before image X -> post X -> restore A (creates pre-rollback B) -> cleanup protects X -> restore B -> X 200!
        snap_a = _take_backup("db-20261217T010000_000001Z-snapA.sqlite3")
        _, up_x = _sandbox_upload_guest_image(sbx, client_ipv6="2001:db8::21")
        _, comment_x = _sandbox_post_guest_comment_with_images(
            sbx,
            body="跨快照往返保护",
            image_tokens=[up_x["uploadToken"]],
            client_ipv6="2001:db8::21",
        )
        url_x = comment_x["images"][0]["url"]
        key_x = url_x.rsplit("/", 1)[-1]
        self.assertTrue((cimg_dir / key_x).is_file())

        before_pre_rb = set(backups_dir.glob("pre-rollback-*.sqlite3"))
        remote_server.rollback_release(
            cfg, to_release="v-restore", restore_db=snap_a.name
        )
        new_pre_rb = sorted(set(backups_dir.glob("pre-rollback-*.sqlite3")) - before_pre_rb)
        self.assertEqual(len(new_pre_rb), 1)
        snap_b = new_pre_rb[0]

        stats_a = _run_cleanup()
        self.assertGreaterEqual(stats_a["protected_by_backups"], 1)
        self.assertTrue((cimg_dir / key_x).is_file())

        remote_server.rollback_release(
            cfg, to_release="v-restore", restore_db=snap_b.name
        )
        self.assertEqual(_sandbox_get_raw(sbx, url_x)[0], 200)

        # (5b) Staged Y in snapshot A2 -> bind Y -> restore A2 (creates safety backup B2 with bound Y) -> expire Y -> restore B2 -> Y 200!
        _, up_y = _sandbox_upload_guest_image(sbx, client_ipv6="2001:db8::22")
        snap_a2 = _take_backup("db-20261217T020000_000001Z-snapA2.sqlite3")
        _, comment_y = _sandbox_post_guest_comment_with_images(
            sbx,
            body="暂存转安全备份保护",
            image_tokens=[up_y["uploadToken"]],
            client_ipv6="2001:db8::22",
        )
        url_y = comment_y["images"][0]["url"]
        key_y = url_y.rsplit("/", 1)[-1]

        before_pre_rb2 = set(backups_dir.glob("pre-rollback-*.sqlite3"))
        remote_server.rollback_release(
            cfg, to_release="v-restore", restore_db=snap_a2.name
        )
        snap_b2 = sorted(
            set(backups_dir.glob("pre-rollback-*.sqlite3")) - before_pre_rb2
        )[0]

        # Expire staged Y in live DB and run cleanup -> live staged row deleted, but disk file Y protected by snap_b2!
        with contextlib.closing(sqlite3.connect(str(sqlite_path))) as conn:
            conn.execute(
                "UPDATE comments_commentimage SET created_at = '2020-01-01 00:00:00' WHERE upload_token = ?",
                (up_y["uploadToken"],),
            )
            conn.commit()
        _run_cleanup()
        self.assertTrue((cimg_dir / key_y).is_file())

        remote_server.rollback_release(
            cfg, to_release="v-restore", restore_db=snap_b2.name
        )
        self.assertEqual(_sandbox_get_raw(sbx, url_y)[0], 200)

        # Also verify member 12-cap FIFO eviction protects a file still cited in safety backup B2b!
        subprocess.run(
            [
                venv_py,
                "manage.py",
                "shell",
                "-c",
                "from accounts.models import User; from allauth.account.models import EmailAddress; "
                "u, _ = User.objects.get_or_create(username='u_fifo_rb', defaults={'email': 'fifo-rb@example.com', 'display_name': 'FIFO'}); "
                "EmailAddress.objects.get_or_create(user=u, email='fifo-rb@example.com', defaults={'verified': True, 'primary': True})",
            ],
            cwd=str(server_dir),
            env=runtime_env,
            check=True,
            capture_output=True,
        )
        _, up_y_fifo = _sandbox_upload_guest_image(sbx, client_ipv6="2001:db8::25")
        with contextlib.closing(sqlite3.connect(str(sqlite_path))) as conn:
            uid = conn.execute(
                "SELECT id FROM accounts_user WHERE username = 'u_fifo_rb'"
            ).fetchone()[0]
            conn.execute(
                "UPDATE comments_commentimage SET uploader_id = ? WHERE upload_token = ?",
                (uid, up_y_fifo["uploadToken"]),
            )
            conn.commit()
        snap_a2b = _take_backup("db-20261217T023000_000001Z-snapA2b.sqlite3")
        with contextlib.closing(sqlite3.connect(str(sqlite_path))) as conn:
            conn.execute(
                "UPDATE comments_commentimage SET uploader_id = NULL WHERE upload_token = ?",
                (up_y_fifo["uploadToken"],),
            )
            conn.commit()
        _, comment_y_fifo = _sandbox_post_guest_comment_with_images(
            sbx,
            body="FIFO备份保护",
            image_tokens=[up_y_fifo["uploadToken"]],
            client_ipv6="2001:db8::25",
        )
        url_y_fifo = comment_y_fifo["images"][0]["url"]
        key_y_fifo = url_y_fifo.rsplit("/", 1)[-1]
        before_pre_rb2b = set(backups_dir.glob("pre-rollback-*.sqlite3"))
        remote_server.rollback_release(
            cfg, to_release="v-restore", restore_db=snap_a2b.name
        )
        snap_b2b = sorted(
            set(backups_dir.glob("pre-rollback-*.sqlite3")) - before_pre_rb2b
        )[0]
        # Simulate member FIFO eviction deleting that unattached row via ORM post_delete -> on_commit
        subprocess.run(
            [
                venv_py,
                "manage.py",
                "shell",
                "-c",
                f"from comments.models import CommentImage; "
                f"row = CommentImage.objects.get(upload_token={up_y_fifo['uploadToken']!r}); "
                f"row._check_backups_before_unlink = True; row.delete()",
            ],
            cwd=str(server_dir),
            env=runtime_env,
            check=True,
            capture_output=True,
        )
        self.assertTrue((cimg_dir / key_y_fifo).is_file())
        remote_server.rollback_release(
            cfg, to_release="v-restore", restore_db=snap_b2b.name
        )
        self.assertEqual(_sandbox_get_raw(sbx, url_y_fifo)[0], 200)

        # (5c) Active comment delete unlinks Z.webp -> --restore-db of old snapshot C -> GET Z returns 404 (not 500) + --prune-missing-records
        _, up_z = _sandbox_upload_guest_image(sbx, client_ipv6="2001:db8::23")
        _, comment_z = _sandbox_post_guest_comment_with_images(
            sbx,
            body="",
            image_tokens=[up_z["uploadToken"]],
            client_ipv6="2001:db8::23",
        )
        url_z = comment_z["images"][0]["url"]
        key_z = url_z.rsplit("/", 1)[-1]
        snap_c = _take_backup("db-20261217T030000_000001Z-snapC.sqlite3")

        subprocess.run(
            [
                venv_py,
                "manage.py",
                "shell",
                "-c",
                f"from comments.models import Comment; Comment.objects.filter(pk={comment_z['id']}).delete()",
            ],
            cwd=str(server_dir),
            env=runtime_env,
            check=True,
            capture_output=True,
        )
        self.assertFalse((cimg_dir / key_z).exists())

        remote_server.rollback_release(
            cfg, to_release="v-restore", restore_db=snap_c.name
        )
        self.assertEqual(sbx.http_request(f"/api/notes/{SLUG}/comments/")[0], 200)
        z_status, z_hdrs, _ = _sandbox_get_raw(sbx, url_z)
        self.assertEqual(z_status, 404)
        self.assertIn("no-store", z_hdrs.get("cache-control", ""))

        prune_stats = _run_cleanup("--prune-missing-records")
        self.assertEqual(prune_stats["missing_records_pruned"], 1)

        # (5d) Staged snapshot D -> bind & actively delete W.webp -> --restore-db D within 2h -> binding tok_w rejected 400 invalid_images!
        _, up_w = _sandbox_upload_guest_image(sbx, client_ipv6="2001:db8::24")
        snap_d = _take_backup("db-20261217T040000_000001Z-snapD.sqlite3")
        _, comment_w = _sandbox_post_guest_comment_with_images(
            sbx,
            body="删图后恢复暂存",
            image_tokens=[up_w["uploadToken"]],
            client_ipv6="2001:db8::24",
        )
        subprocess.run(
            [
                venv_py,
                "manage.py",
                "shell",
                "-c",
                f"from comments.models import Comment; Comment.objects.filter(pk={comment_w['id']}).delete()",
            ],
            cwd=str(server_dir),
            env=runtime_env,
            check=True,
            capture_output=True,
        )
        remote_server.rollback_release(
            cfg, to_release="v-restore", restore_db=snap_d.name
        )
        bind_w_status, bind_w_payload = _sandbox_post_guest_comment_with_images(
            sbx,
            body="尝试绑定缺文件暂存",
            image_tokens=[up_w["uploadToken"]],
            client_ipv6="2001:db8::24",
        )
        self.assertEqual(bind_w_status, 400)
        self.assertEqual(bind_w_payload["code"], "invalid_images")
        self.assertEqual(bind_w_payload["invalidTokens"], [up_w["uploadToken"]])

    def test_negative_control_removing_db_constraint_false_blocks_code_only_rollback(
        self,
    ) -> None:
        sbx = DeploySandbox()
        self.addCleanup(sbx.close)
        cfg = self._cfg(sbx)

        neg_v1 = sbx.clone_staged_server("neg-v1")
        _strip_comment_images_from_server(neg_v1)
        remote_server.deploy_release(cfg, staged_server=neg_v1, release_id="neg-v1")

        neg_v2 = sbx.clone_staged_server("neg-v2-bad-fk")
        models_p = neg_v2 / "comments" / "models.py"
        models_before = models_p.read_text(encoding="utf-8")
        models_after = models_before.replace("        db_constraint=False,\n        db_index=False,", "        db_index=False,", 1)
        self.assertNotEqual(models_after, models_before)
        models_p.write_text(models_after, encoding="utf-8")

        mig_p = neg_v2 / "comments" / "migrations" / "0003_comment_images.py"
        mig_before = mig_p.read_text(encoding="utf-8")
        mig_after = mig_before.replace(
            "                        db_constraint=False,\n                        db_index=False,",
            "                        db_index=False,",
            1,
        )
        self.assertNotEqual(mig_after, mig_before)
        mig_p.write_text(mig_after, encoding="utf-8")

        remote_server.deploy_release(
            cfg, staged_server=neg_v2, release_id="neg-v2-bad-fk"
        )
        with self.assertRaisesRegex(
            DeployError,
            r"Extra table comments_commentimage has NO ACTION FK referencing comments_comment",
        ):
            remote_server.rollback_release(cfg, to_release="neg-v1")


if __name__ == "__main__":
    unittest.main()
