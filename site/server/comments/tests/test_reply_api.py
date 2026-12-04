"""API tests for the reply thread: GET /api/comments/<id>/replies/ and reply creation."""

from __future__ import annotations

import json
from typing import Any

from allauth.account.models import EmailAddress
from django.core.cache import cache
from django.db import connection
from django.test import Client, TestCase, TransactionTestCase, override_settings

from accounts.models import User
from accounts.tests.helpers import gen_test_credential
from comments.models import GUEST_DISPLAY_NAME, Comment
from comments.tests.helpers import assert_business_queries
from comments.views import MAX_SQLITE_INT64
from config.middleware import NO_STORE_CACHE_CONTROL

SLUG_A = "harness-cold-start"
SLUG_B = "cc-source-analysis"


def _create_member(username: str, email: str, display_name: str, *, verified: bool = True):
    user = User.objects.create_user(
        username, email, gen_test_credential(), display_name=display_name
    )
    EmailAddress.objects.create(
        user=user, email=user.email, verified=verified, primary=True
    )
    return user


class CommentRepliesListApiTests(TestCase):
    """The read-only reply listing endpoint."""

    def setUp(self) -> None:
        super().setUp()
        self.author = _create_member("u_replies_a", "replies-a@example.com", "楼主")
        self.other = _create_member("u_replies_b", "replies-b@example.com", "路人")
        self.owner = _create_member(
            "u_replies_owner", "replies-owner@example.com", "站主", verified=True
        )
        self.owner.is_comment_admin = True
        self.owner.save(update_fields=["is_comment_admin"])

    def _thread(self, *, slug: str = SLUG_A, reply_count: int = 1):
        root = Comment.objects.create(
            note_slug=slug, author=self.author, body="根评论"
        )
        replies = [
            Comment.objects.create(
                note_slug=slug, author=self.author, body=f"回复 {idx}", parent=root
            )
            for idx in range(reply_count)
        ]
        return root, replies

    def _assert_no_store(self, response: Any) -> None:
        self.assertEqual(response["Cache-Control"], NO_STORE_CACHE_CONTROL)
        self.assertIn("Cookie", response["Vary"])

    def test_replies_are_ascending_with_next_after_cursor(self) -> None:
        root, replies = self._thread(reply_count=25)
        url = f"/api/comments/{root.pk}/replies/"

        page1 = self.client.get(url)
        self.assertEqual(page1.status_code, 200)
        data1 = page1.json()
        self.assertEqual(len(data1["items"]), 20)
        self.assertEqual(
            [item["id"] for item in data1["items"]],
            [reply.pk for reply in replies[:20]],
        )
        self.assertEqual(data1["nextAfter"], replies[19].pk)
        self.assertEqual(data1["root"]["id"], root.pk)

        page2 = self.client.get(f"{url}?after={data1['nextAfter']}")
        self.assertEqual(page2.status_code, 200)
        data2 = page2.json()
        self.assertEqual(len(data2["items"]), 5)
        self.assertEqual(
            [item["id"] for item in data2["items"]],
            [reply.pk for reply in replies[20:]],
        )
        self.assertIsNone(data2["nextAfter"])

    def test_invalid_after_cursors_return_400_json(self) -> None:
        root, _ = self._thread()
        url = f"/api/comments/{root.pk}/replies/"
        bad_queries = [
            "after=",
            "after=0",
            "after=000",
            "after=-1",
            "after=%2B5",
            "after=abc",
            "after=12.5",
            "after=10%20",
            "after=10&after=20",
            f"after={MAX_SQLITE_INT64 + 1}",
            f"after={'9' * 5000}",
        ]
        for query in bad_queries:
            with self.subTest(query=query[:24]):
                res = self.client.get(f"{url}?{query}")
                self.assertEqual(res.status_code, 400)
                self._assert_no_store(res)
                self.assertEqual(
                    res.json(),
                    {"code": "invalid_cursor", "message": "分页游标参数无效。"},
                )

    def test_zero_cursor_is_rejected_by_both_endpoints(self) -> None:
        # A cursor is a positive integer: 0 is invalid on both endpoints.
        root, _ = self._thread()
        for url in (
            f"/api/comments/{root.pk}/replies/?after=0",
            f"/api/notes/{SLUG_A}/comments/?before=0",
        ):
            with self.subTest(url=url):
                res = self.client.get(url)
                self.assertEqual(res.status_code, 400)
                self.assertEqual(
                    res.json(),
                    {"code": "invalid_cursor", "message": "分页游标参数无效。"},
                )

    def test_unknown_non_root_and_unpublished_targets_return_404(self) -> None:
        root, replies = self._thread()
        unpublished_root = Comment.objects.create(
            note_slug="unpublished-note", author=self.author, body="已下线札记的评论"
        )

        targets = (
            str(root.pk + 9999),
            str(replies[0].pk),
            str(unpublished_root.pk),
            "0",
            "01",
            "abc",
            "١٢٣",
            str(MAX_SQLITE_INT64),
        )
        for raw_id in targets:
            with self.subTest(raw_id=raw_id[:16]):
                res = self.client.get(f"/api/comments/{raw_id}/replies/")
                self.assertEqual(res.status_code, 404)
                self._assert_no_store(res)
                self.assertEqual(
                    res.json(),
                    {"code": "comment_not_found", "message": "未找到对应的评论。"},
                )

    def test_method_guard_allows_get_and_head_only(self) -> None:
        root, _ = self._thread()
        url = f"/api/comments/{root.pk}/replies/"
        csrf_client = Client(enforce_csrf_checks=True)

        for method_name in ("post", "put", "patch", "delete", "options"):
            with self.subTest(method=method_name):
                res = getattr(csrf_client, method_name)(url)
                self.assertEqual(res.status_code, 405)
                self.assertEqual(res["Allow"], "GET, HEAD")
                self._assert_no_store(res)
                self.assertEqual(
                    res.json(),
                    {"code": "method_not_allowed", "message": "Method not allowed."},
                )

        head_ok = csrf_client.head(url)
        self.assertEqual(head_ok.status_code, 200)
        self.assertEqual(head_ok.content, b"")

    def test_root_summary_is_authoritative(self) -> None:
        root, replies = self._thread(reply_count=3)
        res = self.client.get(f"/api/comments/{root.pk}/replies/")
        self.assertEqual(res.status_code, 200)
        payload = res.json()
        self.assertEqual(payload["root"]["id"], root.pk)
        self.assertEqual(payload["root"]["replyCount"], 3)
        self.assertEqual(payload["root"]["latestReply"]["id"], replies[-1].pk)
        self.assertEqual(payload["root"]["parentId"], None)
        self.assertIsNone(payload["root"]["replyTo"])
        self.assertEqual(payload["root"]["replyCount"], len(payload["items"]))

    def test_can_delete_follows_the_viewer(self) -> None:
        root, replies = self._thread(reply_count=2)
        url = f"/api/comments/{root.pk}/replies/"

        anon_flags = [
            item["canDelete"]
            for item in self.client.get(url).json()["items"]
        ]
        self.assertEqual(anon_flags, [False, False])

        author_client = Client()
        author_client.force_login(self.author)
        author_flags = [
            item["canDelete"]
            for item in author_client.get(url).json()["items"]
        ]
        self.assertEqual(author_flags, [True, True])

        other_client = Client()
        other_client.force_login(self.other)
        other_flags = [
            item["canDelete"] for item in other_client.get(url).json()["items"]
        ]
        self.assertEqual(other_flags, [False, False])

        owner_client = Client()
        owner_client.force_login(self.owner)
        owner_flags = [
            item["canDelete"] for item in owner_client.get(url).json()["items"]
        ]
        self.assertEqual(owner_flags, [True, True])
        self.assertEqual(len(replies), 2)

    def test_reply_to_is_serialized_without_leaking_private_data(self) -> None:
        root, replies = self._thread(reply_count=2)
        replies[1].reply_to = replies[0]
        replies[1].save(update_fields=["reply_to"])

        res = self.client.get(f"/api/comments/{root.pk}/replies/")
        self.assertEqual(res.status_code, 200)
        raw_text = res.content.decode("utf-8")
        self.assertNotIn("replies-a@example.com", raw_text)
        self.assertNotIn("email", raw_text)
        self.assertNotIn(self.author.username, raw_text)

        items = {item["id"]: item for item in res.json()["items"]}
        self.assertIsNone(items[replies[0].pk]["replyTo"])
        self.assertEqual(
            items[replies[1].pk]["replyTo"],
            {
                "id": replies[0].pk,
                "author": {
                    "kind": "member",
                    "id": self.author.pk,
                    "displayName": "楼主",
                    "avatarColor": items[replies[0].pk]["author"]["avatarColor"],
                },
            },
        )
        self.assertEqual(items[replies[1].pk]["parentId"], root.pk)

    def test_business_query_budget_holds_for_single_multi_and_empty_pages(self) -> None:
        url_root, _ = self._thread(reply_count=1)
        multi_root, multi_replies = self._thread(reply_count=21)

        cases = (
            (url_root.pk, ""),
            (multi_root.pk, ""),
            (multi_root.pk, f"?after={multi_replies[-1].pk}"),
        )
        for root_pk, query in cases:
            with self.subTest(root_pk=root_pk, query=query):
                url = f"/api/comments/{root_pk}/replies/{query}"
                anon_res = assert_business_queries(self, 2, self.client.get, url)
                self.assertEqual(anon_res.status_code, 200)

                auth_client = Client()
                auth_client.force_login(self.author)
                auth_res = assert_business_queries(self, 4, auth_client.get, url)
                self.assertEqual(auth_res.status_code, 200)


class CommentReplyCreateApiTests(TestCase):
    """Publishing a reply reuses every root-comment guard."""

    def setUp(self) -> None:
        super().setUp()
        cache.clear()
        self.author = _create_member("u_reply_post", "reply-post@example.com", "楼主")
        self.client_c = Client(enforce_csrf_checks=True)
        self.client_c.force_login(self.author)
        self.csrf = self.client_c.get("/api/me/").json()["csrfToken"]
        self.root = Comment.objects.create(
            note_slug=SLUG_A, author=self.author, body="根评论"
        )
        self.other_root = Comment.objects.create(
            note_slug=SLUG_B, author=self.author, body="另一篇的根评论"
        )

    def _post(self, payload: Any, *, url: str | None = None, **extra: Any):
        headers = dict(extra)
        headers["HTTP_X_CSRFTOKEN"] = self.csrf
        return self.client_c.post(
            url or f"/api/notes/{SLUG_A}/comments/",
            data=json.dumps(payload),
            content_type="application/json",
            **headers,
        )

    def test_reply_to_root_and_reply_to_reply_return_201(self) -> None:
        res = self._post(
            {
                "body": "回复根评论",
                "expectedAuthorKind": "member",
                "parentId": self.root.pk,
            }
        )
        self.assertEqual(res.status_code, 201)
        payload = res.json()
        self.assertEqual(payload["parentId"], self.root.pk)
        self.assertIsNone(payload["replyTo"])
        self.assertNotIn("replyCount", payload)
        self.assertNotIn("latestReply", payload)
        self.assertEqual(payload["body"], "回复根评论")

        first_reply = Comment.objects.get(body="回复根评论")

        res2 = self._post(
            {
                "body": "回复回复",
                "expectedAuthorKind": "member",
                "parentId": self.root.pk,
                "replyToId": first_reply.pk,
            }
        )
        self.assertEqual(res2.status_code, 201)
        payload2 = res2.json()
        self.assertEqual(payload2["parentId"], self.root.pk)
        self.assertEqual(payload2["replyTo"]["id"], first_reply.pk)
        self.assertEqual(payload2["replyTo"]["author"]["id"], self.author.pk)
        self.assertNotIn("email", res2.content.decode("utf-8"))

        # The reply shows up in the thread listing, never in the root list.
        replies = self.client_c.get(f"/api/comments/{self.root.pk}/replies/").json()
        self.assertEqual([item["id"] for item in replies["items"]], [first_reply.pk, payload2["id"]])
        roots = self.client_c.get(f"/api/notes/{SLUG_A}/comments/").json()
        self.assertEqual([item["id"] for item in roots["items"]], [self.root.pk])
        self.assertEqual(roots["items"][0]["replyCount"], 2)

    def test_root_comment_201_is_the_full_root_shape_and_matches_the_list(self) -> None:
        res = self._post({"body": "新的根评论", "expectedAuthorKind": "member"})
        self.assertEqual(res.status_code, 201)
        created = res.json()
        self.assertEqual(created["parentId"], None)
        self.assertIsNone(created["replyTo"])
        self.assertEqual(created["replyCount"], 0)
        self.assertIsNone(created["latestReply"])

        listed = self.client_c.get(f"/api/notes/{SLUG_A}/comments/").json()["items"][0]
        self.assertEqual(listed, created)

    def test_invalid_reply_target_payloads_return_400(self) -> None:
        bad_payloads = [
            {"parentId": "1"},
            {"parentId": 1.5},
            {"parentId": True},
            {"parentId": None},
            {"parentId": 0},
            {"parentId": -1},
            {"parentId": MAX_SQLITE_INT64 + 1},
            {"replyToId": 1},
            {"parentId": self.root.pk, "replyToId": None},
            {"parentId": self.root.pk, "replyToId": "1"},
            {"parentId": self.root.pk, "replyToId": 1.5},
            {"parentId": self.root.pk, "replyToId": True},
        ]
        for payload in bad_payloads:
            with self.subTest(payload=payload):
                body = {"body": "非法目标", "expectedAuthorKind": "member", **payload}
                res = self._post(body)
                self.assertEqual(res.status_code, 400)
                self.assertEqual(res.json()["code"], "invalid_payload")
                self.assertEqual(res.json()["message"], "回复目标参数无效。")
        self.assertEqual(Comment.objects.filter(body="非法目标").count(), 0)

    def test_overlong_reply_target_integers_use_the_reply_target_error(self) -> None:
        # A 5000-digit integer is longer than Python's int_max_str_digits
        # limit: the parser must not turn it into a generic JSON error.
        overlong = "9" * 5000
        for key in ("parentId", "replyToId"):
            with self.subTest(key=key):
                raw = (
                    '{"body": "超长目标", "expectedAuthorKind": "member", "'
                    + key
                    + '": '
                    + overlong
                    + "}"
                ).encode("utf-8")
                res = self.client_c.post(
                    f"/api/notes/{SLUG_A}/comments/",
                    data=raw,
                    content_type="application/json",
                    HTTP_X_CSRFTOKEN=self.csrf,
                )
                self.assertEqual(res.status_code, 400)
                self.assertEqual(res.json()["code"], "invalid_payload")
                self.assertEqual(res.json()["message"], "回复目标参数无效。")
        self.assertEqual(Comment.objects.filter(body="超长目标").count(), 0)

    def test_missing_cross_note_or_non_root_parent_returns_404(self) -> None:
        reply = Comment.objects.create(
            note_slug=SLUG_A, author=self.author, body="既有回复", parent=self.root
        )
        targets = (
            self.root.pk + 9999,
            self.other_root.pk,
            reply.pk,
        )
        for parent_id in targets:
            with self.subTest(parent_id=parent_id):
                res = self._post(
                    {
                        "body": "找不到的父评论",
                        "expectedAuthorKind": "member",
                        "parentId": parent_id,
                    }
                )
                self.assertEqual(res.status_code, 404)
                self.assertEqual(res.json()["code"], "comment_not_found")
        self.assertEqual(Comment.objects.filter(body="找不到的父评论").count(), 0)

    def test_reply_target_failures_return_404_reply_target_not_found(self) -> None:
        other_thread_reply = Comment.objects.create(
            note_slug=SLUG_A, author=self.author, body="另一条线程的回复", parent=self.other_root
        )
        targets = (self.root.pk + 9999, other_thread_reply.pk)
        for reply_to_id in targets:
            with self.subTest(reply_to_id=reply_to_id):
                res = self._post(
                    {
                        "body": "找不到的被回复评论",
                        "expectedAuthorKind": "member",
                        "parentId": self.root.pk,
                        "replyToId": reply_to_id,
                    }
                )
                self.assertEqual(res.status_code, 404)
                self.assertEqual(res.json()["code"], "reply_target_not_found")
        self.assertEqual(
            Comment.objects.filter(body="找不到的被回复评论").count(), 0
        )

    @override_settings(ALLOW_GUEST_COMMENTS=False)
    def test_guest_switch_is_shared_with_root_comments(self) -> None:
        guest_client = Client(enforce_csrf_checks=True)
        csrf = guest_client.get("/api/me/").json()["csrfToken"]
        res = guest_client.post(
            f"/api/notes/{SLUG_A}/comments/",
            data=json.dumps(
                {
                    "body": "访客回复",
                    "expectedAuthorKind": "guest",
                    "parentId": self.root.pk,
                }
            ),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(res.status_code, 403)
        self.assertEqual(res.json()["code"], "guest_comments_disabled")
        self.assertEqual(Comment.objects.filter(body="访客回复").count(), 0)

    def test_email_verification_and_identity_guards_are_shared(self) -> None:
        unverified = _create_member(
            "u_reply_unverified", "reply-unverified@example.com", "未验证", verified=False
        )
        unverified_client = Client(enforce_csrf_checks=True)
        unverified_client.force_login(unverified)
        csrf = unverified_client.get("/api/me/").json()["csrfToken"]
        res = unverified_client.post(
            f"/api/notes/{SLUG_A}/comments/",
            data=json.dumps(
                {
                    "body": "未验证回复",
                    "expectedAuthorKind": "member",
                    "parentId": self.root.pk,
                }
            ),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf,
        )
        self.assertEqual(res.status_code, 403)
        self.assertEqual(res.json()["code"], "email_not_verified")

        mismatch = self._post(
            {
                "body": "身份冲突回复",
                "expectedAuthorKind": "guest",
                "parentId": self.root.pk,
            }
        )
        self.assertEqual(mismatch.status_code, 409)
        self.assertEqual(mismatch.json()["code"], "author_state_changed")
        self.assertEqual(
            Comment.objects.filter(body__in=["未验证回复", "身份冲突回复"]).count(), 0
        )

    def test_honeypot_is_shared_with_root_comments(self) -> None:
        res = self._post(
            {
                "body": "蜜罐回复",
                "expectedAuthorKind": "member",
                "parentId": self.root.pk,
                "website": "https://spam.invalid",
            }
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json()["code"], "honeypot_triggered")
        self.assertEqual(Comment.objects.filter(body="蜜罐回复").count(), 0)

    def test_missing_target_does_not_consume_the_rate_limit_quota(self) -> None:
        with override_settings(
            ALLAUTH_TRUSTED_PROXY_COUNT=0,
            COMMENT_RATE_LIMITS={"guest_ip": ((2, 60),)},
        ):
            guest_client = Client(enforce_csrf_checks=True)
            csrf = guest_client.get(
                "/api/me/", REMOTE_ADDR="203.0.113.7"
            ).json()["csrfToken"]

            def post(payload: dict[str, Any]):
                return guest_client.post(
                    f"/api/notes/{SLUG_A}/comments/",
                    data=json.dumps(payload),
                    content_type="application/json",
                    HTTP_X_CSRFTOKEN=csrf,
                    REMOTE_ADDR="203.0.113.7",
                )

            missing = post(
                {
                    "body": "目标不存在",
                    "expectedAuthorKind": "guest",
                    "parentId": self.root.pk + 9999,
                }
            )
            self.assertEqual(missing.status_code, 404)
            self.assertEqual(missing.json()["code"], "comment_not_found")

            # The failed lookup must not have eaten one of the two allowed slots.
            first = post({"body": "配额甲", "expectedAuthorKind": "guest"})
            second = post({"body": "配额乙", "expectedAuthorKind": "guest"})
            self.assertEqual((first.status_code, second.status_code), (201, 201))
            third = post({"body": "配额丙", "expectedAuthorKind": "guest"})
            self.assertEqual(third.status_code, 429)
            self.assertEqual(third.json()["code"], "rate_limited")


class ReplyCreateCommitConflictTests(TransactionTestCase):
    """A foreign key conflict raised at COMMIT maps to 404 comment_not_found."""

    def test_commit_time_foreign_key_conflict_maps_to_404_comment_not_found(self) -> None:
        author = _create_member("u_reply_conflict", "reply-conflict@example.com", "冲突作者")
        root = Comment.objects.create(
            note_slug=SLUG_A, author=author, body="将被并发删除的根评论"
        )

        client = Client(enforce_csrf_checks=True)
        client.force_login(author)
        csrf = client.get("/api/me/").json()["csrfToken"]

        injected: list[str] = []

        def inject_missing_parent(execute, sql, params, many, context):
            if (
                not injected
                and sql.lstrip().upper().startswith('INSERT INTO "COMMENTS_COMMENT"')
            ):
                injected.append(sql)
                # The parent row disappears right before the reply is inserted;
                # the deferred foreign key only fails when the transaction commits.
                context["cursor"].cursor.execute(
                    'DELETE FROM "comments_comment" WHERE "id" = ?',
                    (root.pk,),
                )
            return execute(sql, params, many, context)

        with connection.execute_wrapper(inject_missing_parent):
            res = client.post(
                f"/api/notes/{SLUG_A}/comments/",
                data=json.dumps(
                    {
                        "body": "提交期插入的回复",
                        "expectedAuthorKind": "member",
                        "parentId": root.pk,
                    }
                ),
                content_type="application/json",
                HTTP_X_CSRFTOKEN=csrf,
            )

        self.assertEqual(len(injected), 1)
        self.assertEqual(res.status_code, 404)
        self.assertEqual(
            res.json(),
            {"code": "comment_not_found", "message": "未找到对应的评论。"},
        )
        self.assertEqual(Comment.objects.filter(body="提交期插入的回复").count(), 0)
