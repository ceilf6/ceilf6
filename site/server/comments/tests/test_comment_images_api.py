"""API, security, concurrency, query-budget, and management-command tests for comment images."""

from __future__ import annotations

from datetime import timedelta
import io
import json
import os
from pathlib import Path
import tempfile
from unittest.mock import patch

from allauth.account.models import EmailAddress
from django.conf import settings
from django.core.cache import cache
from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.management import call_command
from django.db import connection
from django.test import Client, RequestFactory, TestCase, TransactionTestCase, override_settings
from django.utils import timezone

from accounts.models import User
from accounts.tests.helpers import gen_test_credential
from comments.image_storage import MAX_PENDING_IMAGES_PER_MEMBER, STAGED_IMAGE_TTL_SECONDS
from comments.models import IMAGE_ONLY_BODY_PLACEHOLDER, Comment, CommentImage
from comments.tests.helpers import assert_business_queries
from comments.tests.test_image_storage import _make_png_bytes
from comments.views import comment_replies_view, note_comments_view

SLUG_A = "harness-cold-start"
SLUG_B = "cc-source-analysis"
UPLOAD_URL = "/api/comments/images/"
COMMENTS_A_URL = f"/api/notes/{SLUG_A}/comments/"


def _make_member(username: str, email: str, display_name: str, *, verified: bool = True) -> User:
    user = User.objects.create_user(
        username,
        email,
        gen_test_credential(),
        display_name=display_name,
    )
    EmailAddress.objects.create(
        user=user, email=email, verified=verified, primary=True
    )
    return user


class CommentImagesApiTests(TransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.factory = RequestFactory()
        self._tmp = tempfile.TemporaryDirectory(prefix="cimg-api-")
        self.addCleanup(self._tmp.cleanup)
        self.root_dir = Path(self._tmp.name) / "comment-images"
        self.backups_dir = Path(self._tmp.name) / "backups"
        self.root_dir.mkdir(parents=True, exist_ok=True)
        self.backups_dir.mkdir(parents=True, exist_ok=True)
        self._override = override_settings(
            COMMENT_IMAGES_ROOT=self.root_dir,
            SQLITE_BACKUPS_ROOT=self.backups_dir,
        )
        self._override.enable()
        self.addCleanup(self._override.disable)

    def _csrf(self, client: Client) -> str:
        return client.get("/api/me/").json()["csrfToken"]

    def _upload(
        self,
        client: Client,
        *,
        csrf: str,
        slug: str = SLUG_A,
        expected_kind: str = "guest",
        raw_bytes: bytes | None = None,
        filename: str = "shot.png",
        content_type: str = "image/png",
        extra_fields: dict[str, str] | None = None,
    ):
        payload: dict[str, object] = {
            "slug": slug,
            "expectedAuthorKind": expected_kind,
            "image": SimpleUploadedFile(
                filename,
                _make_png_bytes() if raw_bytes is None else raw_bytes,
                content_type=content_type,
            ),
        }
        if extra_fields:
            payload.update(extra_fields)
        return client.post(UPLOAD_URL, data=payload, HTTP_X_CSRFTOKEN=csrf)

    def _post_comment(
        self,
        client: Client,
        payload: dict[str, object],
        *,
        csrf: str,
        slug: str = SLUG_A,
    ):
        return client.post(
            f"/api/notes/{slug}/comments/",
            data=json.dumps(payload),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )

    def test_staged_image_not_public_until_bound_then_serves_private_cache_etag_304_and_head(
        self,
    ) -> None:
        guest = Client(enforce_csrf_checks=True)
        csrf = self._csrf(guest)

        # Non-POST on upload endpoint returns 405
        self.assertEqual(guest.get(UPLOAD_URL).status_code, 405)

        up_res = self._upload(guest, csrf=csrf, raw_bytes=_make_png_bytes((80, 60)))
        self.assertEqual(up_res.status_code, 201)
        up_json = up_res.json()
        self.assertEqual(
            set(up_json.keys()), {"uploadToken", "width", "height", "sizeBytes"}
        )
        self.assertEqual((up_json["width"], up_json["height"]), (80, 60))

        staged_row = CommentImage.objects.get(upload_token=up_json["uploadToken"])
        img_url = f"/api/comments/images/{staged_row.storage_key}"

        # Anti-free-image-host: unattached upload MUST return 404 no-store!
        unattached_get = guest.get(img_url)
        self.assertEqual(unattached_get.status_code, 404)
        self.assertIn("no-store", unattached_get["Cache-Control"])

        # Pure-image comment creation: body="" -> wire body="[图片]" + bodyIsPlaceholder=True
        create_res = self._post_comment(
            guest,
            {
                "body": "   ",
                "expectedAuthorKind": "guest",
                "imageTokens": [up_json["uploadToken"]],
            },
            csrf=csrf,
        )
        self.assertEqual(create_res.status_code, 201)
        created = create_res.json()
        self.assertEqual(created["body"], IMAGE_ONLY_BODY_PLACEHOLDER)
        self.assertIs(created["bodyIsPlaceholder"], True)
        self.assertEqual(
            created["images"],
            [
                {
                    "id": staged_row.public_id,
                    "url": img_url,
                    "width": 80,
                    "height": 60,
                }
            ],
        )
        self.assertNotIn(up_json["uploadToken"], create_res.content.decode("utf-8"))

        # Literal "[图片]" typed by user with image -> bodyIsPlaceholder=False
        up2 = self._upload(guest, csrf=csrf).json()
        lit_res = self._post_comment(
            guest,
            {
                "body": "[图片]",
                "expectedAuthorKind": "guest",
                "imageTokens": [up2["uploadToken"]],
            },
            csrf=csrf,
        )
        self.assertEqual(lit_res.status_code, 201)
        self.assertEqual(lit_res.json()["body"], "[图片]")
        self.assertIs(lit_res.json()["bodyIsPlaceholder"], False)

        # Empty body WITHOUT images still rejected with 400 invalid_body
        empty_no_img = self._post_comment(
            guest, {"body": "   ", "expectedAuthorKind": "guest"}, csrf=csrf
        )
        self.assertEqual(empty_no_img.status_code, 400)
        self.assertEqual(empty_no_img.json()["code"], "invalid_body")

        # Now bound image GET returns 200 WebP with private cache, nosniff, CSP sandbox & ETag
        img_get = guest.get(img_url)
        self.assertEqual(img_get.status_code, 200)
        self.assertEqual(img_get["Content-Type"], "image/webp")
        self.assertEqual(img_get["Cache-Control"], "private, max-age=3600")
        self.assertEqual(img_get["X-Content-Type-Options"], "nosniff")
        self.assertEqual(
            img_get["Content-Security-Policy"], "default-src 'none'; sandbox"
        )
        etag = img_get["ETag"]
        self.assertTrue(etag.startswith('"') and etag.endswith('"'))
        body_bytes = b"".join(img_get.streaming_content)
        self.assertEqual(len(body_bytes), up_json["sizeBytes"])

        # Conditional GET with If-None-Match -> 304
        not_mod = guest.get(img_url, HTTP_IF_NONE_MATCH=etag)
        self.assertEqual(not_mod.status_code, 304)
        self.assertEqual(not_mod["Cache-Control"], "private, max-age=3600")

        # HEAD -> 200 empty body with Content-Length; POST -> 405
        head_res = guest.head(img_url)
        self.assertEqual(head_res.status_code, 200)
        self.assertEqual(int(head_res["Content-Length"]), up_json["sizeBytes"])
        self.assertEqual(guest.post(img_url, HTTP_X_CSRFTOKEN=csrf).status_code, 405)

    def test_binding_order_validation_missing_disk_file_and_identity_upgrade_vs_hijack(
        self,
    ) -> None:
        member_a = _make_member("u_img_a", "img-a@example.com", "甲")
        member_b = _make_member("u_img_b", "img-b@example.com", "乙")

        guest_c = Client(enforce_csrf_checks=True)
        guest_csrf = self._csrf(guest_c)
        t1 = self._upload(guest_c, csrf=guest_csrf, raw_bytes=_make_png_bytes((30, 20))).json()["uploadToken"]
        t2 = self._upload(guest_c, csrf=guest_csrf, raw_bytes=_make_png_bytes((50, 40))).json()["uploadToken"]

        # Duplicate token, >4 tokens, cross-slug token -> 400 invalid_images without consuming text rate limit
        dup_res = self._post_comment(
            guest_c,
            {"body": "重复图", "expectedAuthorKind": "guest", "imageTokens": [t1, t1]},
            csrf=guest_csrf,
        )
        self.assertEqual(dup_res.status_code, 400)
        self.assertEqual(dup_res.json()["code"], "invalid_images")

        cross_res = self._post_comment(
            guest_c,
            {"body": "跨文章绑定", "expectedAuthorKind": "guest", "imageTokens": [t1]},
            csrf=guest_csrf,
            slug=SLUG_B,
        )
        self.assertEqual(cross_res.status_code, 400)
        self.assertEqual(cross_res.json()["code"], "invalid_images")
        self.assertEqual(cross_res.json()["invalidTokens"], [t1])

        # Guest uploads t1,t2 -> logs in as member_a -> binds [t2, t1] in reverse order -> 201!
        guest_c.force_login(member_a)
        member_a_csrf = self._csrf(guest_c)
        upgraded = self._post_comment(
            guest_c,
            {"body": "", "expectedAuthorKind": "member", "imageTokens": [t2, t1]},
            csrf=member_a_csrf,
        )
        self.assertEqual(upgraded.status_code, 201)
        self.assertEqual(
            [(im["width"], im["height"]) for im in upgraded.json()["images"]],
            [(50, 40), (30, 20)],
        )

        # Re-using an already bound token -> 400 invalid_images
        reuse_res = self._post_comment(
            guest_c,
            {"body": "复用", "expectedAuthorKind": "member", "imageTokens": [t1]},
            csrf=member_a_csrf,
        )
        self.assertEqual(reuse_res.status_code, 400)
        self.assertEqual(reuse_res.json()["invalidTokens"], [t1])

        # Member A's upload CANNOT be bound by Member B or Guest!
        t_member_a = self._upload(
            guest_c, csrf=member_a_csrf, expected_kind="member"
        ).json()["uploadToken"]

        client_b = Client(enforce_csrf_checks=True)
        client_b.force_login(member_b)
        csrf_b = self._csrf(client_b)
        hijack_b = self._post_comment(
            client_b,
            {"body": "冒用", "expectedAuthorKind": "member", "imageTokens": [t_member_a]},
            csrf=csrf_b,
        )
        self.assertEqual(hijack_b.status_code, 400)
        self.assertEqual(hijack_b.json()["code"], "invalid_images")
        self.assertEqual(hijack_b.json()["invalidTokens"], [t_member_a])

        anon_c = Client(enforce_csrf_checks=True)
        anon_csrf = self._csrf(anon_c)
        hijack_anon = self._post_comment(
            anon_c,
            {"body": "匿名冒用", "expectedAuthorKind": "guest", "imageTokens": [t_member_a]},
            csrf=anon_csrf,
        )
        self.assertEqual(hijack_anon.status_code, 400)
        self.assertEqual(hijack_anon.json()["invalidTokens"], [t_member_a])

        # Staged row whose disk file disappeared (e.g. --restore-db of staged snapshot) -> 400 invalid_images!
        t_missing_file = self._upload(
            guest_c, csrf=member_a_csrf, expected_kind="member"
        ).json()["uploadToken"]
        row_missing = CommentImage.objects.get(upload_token=t_missing_file)
        (self.root_dir / row_missing.storage_key).unlink()
        missing_bind = self._post_comment(
            guest_c,
            {"body": "", "expectedAuthorKind": "member", "imageTokens": [t_missing_file]},
            csrf=member_a_csrf,
        )
        self.assertEqual(missing_bind.status_code, 400)
        self.assertEqual(missing_bind.json()["code"], "invalid_images")
        self.assertEqual(missing_bind.json()["invalidTokens"], [t_missing_file])

        # Expired staged token -> 400 invalid_images
        t_exp = self._upload(
            guest_c, csrf=member_a_csrf, expected_kind="member"
        ).json()["uploadToken"]
        CommentImage.objects.filter(upload_token=t_exp).update(
            created_at=timezone.now() - timedelta(seconds=STAGED_IMAGE_TTL_SECONDS + 10)
        )
        exp_bind = self._post_comment(
            guest_c,
            {"body": "", "expectedAuthorKind": "member", "imageTokens": [t_exp]},
            csrf=member_a_csrf,
        )
        self.assertEqual(exp_bind.status_code, 400)
        self.assertEqual(exp_bind.json()["invalidTokens"], [t_exp])

    def test_member_12_pending_cap_fifo_eviction_and_resilience_when_old_unlink_fails(
        self,
    ) -> None:
        member = _make_member("u_cap", "cap@example.com", "配额用户")
        client = Client(enforce_csrf_checks=True)
        client.force_login(member)
        csrf = self._csrf(client)

        with override_settings(
            COMMENT_IMAGE_UPLOAD_RATE_LIMITS={
                "member_user": ((100, 60),),
                "member_ip": ((100, 60),),
            }
        ):
            tokens: list[str] = []
            for _ in range(MAX_PENDING_IMAGES_PER_MEMBER):
                res = self._upload(client, csrf=csrf, expected_kind="member")
                self.assertEqual(res.status_code, 201)
                tokens.append(res.json()["uploadToken"])

            self.assertEqual(
                CommentImage.objects.filter(uploader=member, comment__isnull=True).count(),
                MAX_PENDING_IMAGES_PER_MEMBER,
            )
            oldest_row = CommentImage.objects.get(upload_token=tokens[0])

            # 13th upload when unlinking the evicted 1st file fails with OSError MUST STILL succeed (201)
            # and MUST NOT delete the newly uploaded 13th file!
            real_unlink = os.unlink

            def fail_evicted_unlink(path_or_name, *args, **kwargs):
                if str(path_or_name) == oldest_row.storage_key:
                    raise OSError("simulated EIO on evicted file")
                return real_unlink(path_or_name, *args, **kwargs)

            with patch("comments.image_storage.os.unlink", side_effect=fail_evicted_unlink):
                res_13 = self._upload(client, csrf=csrf, expected_kind="member")

            self.assertEqual(res_13.status_code, 201)
            tok_13 = res_13.json()["uploadToken"]
            self.assertFalse(CommentImage.objects.filter(upload_token=tokens[0]).exists())
            self.assertEqual(
                CommentImage.objects.filter(uploader=member, comment__isnull=True).count(),
                MAX_PENDING_IMAGES_PER_MEMBER,
            )

            # The 13th token binds and serves cleanly!
            bind_13 = self._post_comment(
                client,
                {"body": "第13张", "expectedAuthorKind": "member", "imageTokens": [tok_13]},
                csrf=csrf,
            )
            self.assertEqual(bind_13.status_code, 201)
            self.assertEqual(client.get(bind_13.json()["images"][0]["url"]).status_code, 200)

    def test_delete_409_preserves_images_confirmed_204_and_dangling_comment_return_404(
        self,
    ) -> None:
        member = _make_member("u_del", "del-img@example.com", "删评者")
        client = Client(enforce_csrf_checks=True)
        client.force_login(member)
        csrf = self._csrf(client)

        t_root = self._upload(client, csrf=csrf, expected_kind="member").json()["uploadToken"]
        root_json = self._post_comment(
            client,
            {"body": "带图主评", "expectedAuthorKind": "member", "imageTokens": [t_root]},
            csrf=csrf,
        ).json()
        root_img_url = root_json["images"][0]["url"]

        t_reply = self._upload(client, csrf=csrf, expected_kind="member").json()["uploadToken"]
        reply_json = self._post_comment(
            client,
            {
                "body": "",
                "expectedAuthorKind": "member",
                "parentId": root_json["id"],
                "imageTokens": [t_reply],
            },
            csrf=csrf,
        ).json()
        reply_img_url = reply_json["images"][0]["url"]

        # Delete root with stale expectedReplyCount=0 -> 409; BOTH images stay 200!
        del_409 = client.post(
            f"/api/comments/{root_json['id']}/delete/",
            data=json.dumps({"expectedReplyCount": 0}),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(del_409.status_code, 409)
        self.assertEqual(client.get(root_img_url).status_code, 200)
        self.assertEqual(client.get(reply_img_url).status_code, 200)

        # Confirmed delete with expectedReplyCount=1 -> 204; BOTH images immediately 404!
        del_204 = client.post(
            f"/api/comments/{root_json['id']}/delete/",
            data=json.dumps({"expectedReplyCount": 1}),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(del_204.status_code, 204)
        self.assertEqual(client.get(root_img_url).status_code, 404)
        self.assertEqual(client.get(reply_img_url).status_code, 404)

        # Simulate rolled-back v1 raw SQL delete of Comment leaving dangling CommentImage row
        t_dang = self._upload(client, csrf=csrf, expected_kind="member").json()["uploadToken"]
        dang_json = self._post_comment(
            client,
            {"body": "旧版回退删", "expectedAuthorKind": "member", "imageTokens": [t_dang]},
            csrf=csrf,
        ).json()
        dang_img_url = dang_json["images"][0]["url"]
        self.assertEqual(client.get(dang_img_url).status_code, 200)
        with connection.cursor() as cur:
            cur.execute("DELETE FROM comments_comment WHERE id = %s", [dang_json["id"]])
        self.assertEqual(client.get(dang_img_url).status_code, 404)

        out = io.StringIO()
        call_command("cleanup_comment_images", "--grace-seconds", "0", stdout=out)
        self.assertEqual(CommentImage.objects.count(), 0)

    def test_kill_switch_guest_toggle_and_exists_query_budget_zero_n_plus_1(
        self,
    ) -> None:
        member = _make_member("u_qb", "qb@example.com", "预算员")
        guest_c = Client(enforce_csrf_checks=True)
        guest_csrf = self._csrf(guest_c)

        with override_settings(ALLOW_GUEST_COMMENT_IMAGES=False):
            self.assertEqual(
                self._upload(guest_c, csrf=guest_csrf).status_code, 403
            )
            self.assertEqual(
                self._post_comment(
                    guest_c,
                    {"body": "纯文字访客仍可发", "expectedAuthorKind": "guest"},
                    csrf=guest_csrf,
                ).status_code,
                201,
            )

        with override_settings(COMMENT_IMAGES_ENABLED=False):
            self.assertIs(
                guest_c.get(COMMENTS_A_URL).json()["imagesEnabled"], False
            )
            self.assertEqual(
                self._upload(guest_c, csrf=guest_csrf).status_code, 503
            )
            self.assertEqual(
                self._post_comment(
                    guest_c,
                    {
                        "body": "带图被熔断",
                        "expectedAuthorKind": "guest",
                        "imageTokens": ["0" * 32],
                    },
                    csrf=guest_csrf,
                ).status_code,
                503,
            )

        # Query budget check: pure-text page runs 1 query; page with multiple imaged roots + replies runs +1 batch query
        req_text = self.factory.get(COMMENTS_A_URL)
        req_text.user = member
        assert_business_queries(self, 1, note_comments_view, req_text, slug=SLUG_A)

        auth_c = Client(enforce_csrf_checks=True)
        auth_c.force_login(member)
        auth_csrf = self._csrf(auth_c)
        created_roots: list[int] = []
        for idx in range(3):
            tok_r = self._upload(auth_c, csrf=auth_csrf, expected_kind="member").json()["uploadToken"]
            r_id = self._post_comment(
                auth_c,
                {"body": f"图根{idx}", "expectedAuthorKind": "member", "imageTokens": [tok_r]},
                csrf=auth_csrf,
            ).json()["id"]
            created_roots.append(r_id)
            tok_rep = self._upload(auth_c, csrf=auth_csrf, expected_kind="member").json()["uploadToken"]
            self._post_comment(
                auth_c,
                {
                    "body": "",
                    "expectedAuthorKind": "member",
                    "parentId": r_id,
                    "imageTokens": [tok_rep],
                },
                csrf=auth_csrf,
            )

        # 1 root page query + 1 latest_rows query + 1 batch CommentImage query = 3 (constant, regardless of 3 roots + 3 replies!)
        req_imaged = self.factory.get(COMMENTS_A_URL)
        req_imaged.user = member
        res_imaged = assert_business_queries(
            self, 3, note_comments_view, req_imaged, slug=SLUG_A
        )
        imaged_items = json.loads(res_imaged.content)["items"]
        self.assertEqual(len(imaged_items[0]["images"]), 1)
        self.assertEqual(len(imaged_items[0]["latestReply"]["images"]), 1)

        # Reply thread endpoint: 1 summary query + 1 reply page query + 1 batch CommentImage query = 3
        req_thread = self.factory.get(f"/api/comments/{created_roots[0]}/replies/")
        req_thread.user = member
        res_thread = assert_business_queries(
            self, 3, comment_replies_view, req_thread, comment_id=str(created_roots[0])
        )
        thread_payload = json.loads(res_thread.content)
        self.assertEqual(len(thread_payload["root"]["images"]), 1)
        self.assertEqual(len(thread_payload["items"][0]["images"]), 1)

    def test_upload_guards_rate_limit_before_decode_and_cleanup_command_json_prune(
        self,
    ) -> None:
        unv = _make_member("u_unv_img", "unv-img@example.com", "未验证", verified=False)
        unv_c = Client(enforce_csrf_checks=True)
        unv_c.force_login(unv)
        unv_csrf = self._csrf(unv_c)
        self.assertEqual(
            self._upload(unv_c, csrf=unv_csrf, expected_kind="member").status_code,
            403,
        )

        # Author drift -> 409; unknown slug -> 404; extra form field -> 400; >5 MiB -> 413
        guest_c = Client(enforce_csrf_checks=True)
        guest_csrf = self._csrf(guest_c)
        self.assertEqual(
            self._upload(guest_c, csrf=guest_csrf, expected_kind="member").status_code,
            409,
        )
        self.assertEqual(
            self._upload(guest_c, csrf=guest_csrf, slug="unknown-note").status_code,
            404,
        )
        self.assertEqual(
            self._upload(
                guest_c, csrf=guest_csrf, extra_fields={"unexpected": "1"}
            ).status_code,
            400,
        )
        self.assertEqual(
            self._upload(
                guest_c, csrf=guest_csrf, raw_bytes=b"x" * (5 * 1024 * 1024 + 1)
            ).status_code,
            413,
        )

        # Upload rate limit runs BEFORE Pillow sanitize_and_store_comment_image
        cache.clear()
        with override_settings(
            COMMENT_IMAGE_UPLOAD_RATE_LIMITS={"guest_ip": ((1, 60),)}
        ):
            first = self._upload(guest_c, csrf=guest_csrf)
            self.assertEqual(first.status_code, 201)
            with patch(
                "comments.views.sanitize_and_store_comment_image"
            ) as mocked_sanitize:
                second = self._upload(guest_c, csrf=guest_csrf)
                self.assertEqual(second.status_code, 429)
                self.assertIn("Retry-After", second)
                mocked_sanitize.assert_not_called()

        # Pure-image comment whose disk file vanishes -> GET 404 + cleanup --prune-missing-records --json
        cache.clear()
        tok = self._upload(guest_c, csrf=guest_csrf).json()["uploadToken"]
        pure_res = self._post_comment(
            guest_c,
            {"body": "", "expectedAuthorKind": "guest", "imageTokens": [tok]},
            csrf=guest_csrf,
        ).json()
        img_row = CommentImage.objects.get(upload_token=tok)
        (self.root_dir / img_row.storage_key).unlink()
        self.assertEqual(guest_c.get(pure_res["images"][0]["url"]).status_code, 404)

        orphan_disk = self.root_dir / ("f" * 32 + ".webp")
        orphan_disk.write_bytes(b"orphan")
        out = io.StringIO()
        call_command(
            "cleanup_comment_images",
            "--grace-seconds",
            "0",
            "--prune-missing-records",
            "--json",
            stdout=out,
        )
        stats = json.loads(out.getvalue())
        self.assertEqual(stats["missing_attached_files"], 1)
        self.assertEqual(stats["missing_records_pruned"], 1)
        self.assertEqual(stats["disk_orphans_deleted"], 1)
        self.assertFalse(orphan_disk.exists())
        comment_after = Comment.objects.get(pk=pure_res["id"])
        self.assertFalse(comment_after.body_is_placeholder)
        self.assertEqual(comment_after.body, IMAGE_ONLY_BODY_PLACEHOLDER)
