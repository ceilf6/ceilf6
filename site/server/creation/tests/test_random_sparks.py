"""Backend tests for `/api/creation/random/*` account history, custom tag pool, and incremental sync."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import Client, TestCase, override_settings

from creation.models import (
    RandomSparkCustomTag,
    RandomSparkRecord,
    RandomSparkSyncState,
)
from creation.random_sparks import (
    normalize_wikipedia_url,
    random_state_view,
    sanitize_tag_text,
)

User = get_user_model()

FIXTURE_PATH = (
    Path(__file__).resolve().parents[3]
    / "src"
    / "data"
    / "__fixtures__"
    / "random_spark_norm_cases.json"
)


class RandomSparkNormalizationFixtureTests(TestCase):
    def test_shared_tag_and_wiki_url_cases_match_and_are_idempotent(self) -> None:
        fixture = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
        for case in fixture["tagCases"]:
            raw = (
                "".join(chr(c) for c in case["rawCodeUnits"])
                if "rawCodeUnits" in case
                else case["raw"]
            )
            expected = case["expected"]
            once = sanitize_tag_text(raw)
            twice = sanitize_tag_text(once)
            self.assertEqual(once, expected, f"Mismatch for raw={raw!r}")
            self.assertEqual(twice, once, f"Non-idempotent for raw={raw!r}")

        for ucase in fixture["wikiUrlCases"]:
            actual = normalize_wikipedia_url(ucase["sourceId"], ucase["raw"])
            self.assertEqual(
                actual,
                ucase["expected"],
                f"URL mismatch for {ucase!r}",
            )
            self.assertEqual(
                normalize_wikipedia_url(ucase["sourceId"], actual),
                actual,
            )


class RandomSparkAccountApiTests(TestCase):
    def setUp(self) -> None:
        self.user_a = User.objects.create_user(
            username="spark_a",
            email="spark_a@example.com",
            password="Password123!",
        )
        self.user_b = User.objects.create_user(
            username="spark_b",
            email="spark_b@example.com",
            password="Password123!",
        )
        self.client_a, self.csrf_a = self._authed_csrf_client(self.user_a)
        self.client_b, self.csrf_b = self._authed_csrf_client(self.user_b)

    def _authed_csrf_client(self, user: Any) -> tuple[Client, str]:
        c = Client(enforce_csrf_checks=True)
        c.force_login(user)
        me_resp = c.get("/api/me/")
        self.assertEqual(me_resp.status_code, 200)
        token = me_resp.json()["csrfToken"]
        return c, token

    def _post_json(
        self, client: Client, csrf_token: str, url: str, body: dict
    ):
        return client.post(
            url,
            data=json.dumps(body, ensure_ascii=False),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=csrf_token,
        )

    def test_auth_csrf_account_mismatch_kill_switch_and_rate_limit_guards(self) -> None:
        anon = Client(enforce_csrf_checks=True)
        self.assertEqual(anon.get("/api/creation/random/state/").status_code, 401)
        me_anon = anon.get("/api/me/").json()["csrfToken"]
        self.assertEqual(
            self._post_json(
                anon,
                me_anon,
                "/api/creation/random/tags/",
                {"expectedUserId": 1, "action": "add", "tag": "电子"},
            ).status_code,
            401,
        )

        # Missing CSRF -> 403 csrf_failed
        no_csrf_resp = self.client_a.post(
            "/api/creation/random/tags/",
            data=json.dumps(
                {"expectedUserId": self.user_a.pk, "action": "add", "tag": "电子"}
            ),
            content_type="application/json",
        )
        self.assertEqual(no_csrf_resp.status_code, 403)

        # expectedUserId mismatch -> 409 account_mismatch (zero DB mutation!)
        mismatch_resp = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/tags/",
            {"expectedUserId": self.user_b.pk, "action": "add", "tag": "串号标签"},
        )
        self.assertEqual(mismatch_resp.status_code, 409)
        self.assertEqual(mismatch_resp.json()["error"], "account_mismatch")
        self.assertEqual(RandomSparkCustomTag.objects.count(), 0)

        get_mismatch = self.client_a.get(
            f"/api/creation/random/state/?expectedUserId={self.user_b.pk}"
        )
        self.assertEqual(get_mismatch.status_code, 409)
        self.assertEqual(get_mismatch.json()["error"], "account_mismatch")

        # Kill switch -> 503
        with override_settings(CREATION_ENABLED=False):
            self.assertEqual(
                self.client_a.get("/api/creation/random/state/").status_code, 503
            )
            self.assertEqual(
                self._post_json(
                    self.client_a,
                    self.csrf_a,
                    "/api/creation/random/tags/",
                    {"expectedUserId": self.user_a.pk, "action": "add", "tag": "电子"},
                ).status_code,
                503,
            )

        # Rate limit -> 429 with Retry-After
        with override_settings(
            CREATION_RANDOM_WRITE_RATE_LIMITS={"user": ((1, 60),)}
        ):
            r1 = self._post_json(
                self.client_a,
                self.csrf_a,
                "/api/creation/random/tags/",
                {"expectedUserId": self.user_a.pk, "action": "add", "tag": "限流一"},
            )
            self.assertEqual(r1.status_code, 200)
            r2 = self._post_json(
                self.client_a,
                self.csrf_a,
                "/api/creation/random/tags/",
                {"expectedUserId": self.user_a.pk, "action": "add", "tag": "限流二"},
            )
            self.assertEqual(r2.status_code, 429)
            self.assertIn("Retry-After", r2)

    def test_get_state_does_not_create_sync_state_row_and_handles_lone_surrogates(self) -> None:
        init_resp = self.client_a.get("/api/creation/random/state/")
        self.assertEqual(init_resp.status_code, 200)
        self.assertIn("Cookie", init_resp.get("Vary", ""))
        self.assertFalse(
            RandomSparkSyncState.objects.filter(user_id=self.user_a.pk).exists()
        )

        # Save payload containing lone surrogates (\ud800) and Wikipedia apostrophe URL -> 200 (never 500!)
        raw_json_with_surrogate = (
            '{"expectedUserId":'
            + str(self.user_a.pk)
            + ',"clearEpoch":0,"items":[{"entryKey":"spark_surrogate_01",'
            + '"baseRev":0,"promptText":"夜上海\\ud800 — Euler",'
            + '"sparkText":"Euler\\udc00 identity",'
            + '"isVerbatim":false,"tags":["电子\\ud800","复古"],'
            + '"sourceMeta":{"sourceId":"enwiki","sourceLabel":"英文维基百科",'
            + '"detail":"Euler\'s identity","url":"https://en.wikipedia.org/wiki/Euler\'s_identity"}}],'
            + '"customTags":["电子\\ud800"]}'
        )
        save_resp = self.client_a.post(
            "/api/creation/random/records/save/",
            data=raw_json_with_surrogate.encode("utf-8"),
            content_type="application/json",
            HTTP_X_CSRFTOKEN=self.csrf_a,
        )
        self.assertEqual(save_resp.status_code, 200)
        sdata = save_resp.json()
        self.assertEqual(sdata["results"][0]["outcome"], "applied")
        saved_item = sdata["results"][0]["item"]
        self.assertEqual(saved_item["promptText"], "夜上海 — Euler")
        self.assertEqual(saved_item["tags"], ["电子", "复古"])
        self.assertEqual(
            saved_item["sourceMeta"],
            {
                "sourceId": "enwiki",
                "sourceLabel": "英文维基百科",
                "detail": "Euler's identity",
                "url": "https://en.wikipedia.org/wiki/Euler's_identity",
            },
        )
        self.assertEqual(sdata["customTags"], ["电子"])

    def test_optimistic_base_rev_conflict_unchanged_and_tag_pool_decoupling(self) -> None:
        # Saving a record with item.tags=["夜上海"] (without top-level customTags) MUST NOT add 夜上海 to custom tag pool!
        r1 = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/save/",
            {
                "expectedUserId": self.user_a.pk,
                "clearEpoch": 0,
                "items": [
                    {
                        "entryKey": "spark_optimistic_01",
                        "baseRev": 0,
                        "promptText": "夜上海 — 初稿",
                        "sparkText": "初稿",
                        "isVerbatim": True,
                        "tags": ["夜上海"],
                        "sourceMeta": None,
                    }
                ],
            },
        )
        self.assertEqual(r1.status_code, 200)
        d1 = r1.json()
        self.assertEqual(d1["prevHeadSortTs"], "0")
        self.assertGreater(int(d1["headSortTs"]), 0)
        self.assertEqual(d1["results"][0]["item"]["recordRev"], 1)
        self.assertEqual(d1["customTags"], [])

        # Idempotent replay of exact same content (even with baseRev=0) -> outcome="unchanged", rev stays 1
        r_unchanged = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/save/",
            {
                "expectedUserId": self.user_a.pk,
                "clearEpoch": 0,
                "items": [
                    {
                        "entryKey": "spark_optimistic_01",
                        "baseRev": 0,
                        "promptText": "夜上海 — 初稿",
                        "sparkText": "初稿",
                        "isVerbatim": True,
                        "tags": ["夜上海"],
                        "sourceMeta": None,
                    }
                ],
            },
        )
        self.assertEqual(r_unchanged.json()["results"][0]["outcome"], "unchanged")
        self.assertEqual(r_unchanged.json()["results"][0]["item"]["recordRev"], 1)

        # Device 1 updates from baseRev=1 -> rev=2
        r2 = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/save/",
            {
                "expectedUserId": self.user_a.pk,
                "clearEpoch": 0,
                "items": [
                    {
                        "entryKey": "spark_optimistic_01",
                        "baseRev": 1,
                        "promptText": "夜上海 — 设备一二稿",
                        "sparkText": "设备一二稿",
                        "isVerbatim": True,
                        "tags": ["夜上海"],
                        "sourceMeta": None,
                    }
                ],
            },
        )
        self.assertEqual(r2.json()["results"][0]["outcome"], "applied")
        self.assertEqual(r2.json()["results"][0]["item"]["recordRev"], 2)

        # Device 2 concurrently submits different content still anchored at baseRev=1 -> outcome="conflict"!
        r_conflict = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/save/",
            {
                "expectedUserId": self.user_a.pk,
                "clearEpoch": 0,
                "items": [
                    {
                        "entryKey": "spark_optimistic_01",
                        "baseRev": 1,
                        "promptText": "夜上海 — 设备二冲突稿",
                        "sparkText": "设备二冲突稿",
                        "isVerbatim": True,
                        "tags": ["夜上海"],
                        "sourceMeta": None,
                    }
                ],
            },
        )
        self.assertEqual(r_conflict.status_code, 200)
        res_c = r_conflict.json()["results"][0]
        self.assertEqual(res_c["outcome"], "conflict")
        self.assertEqual(res_c["item"]["promptText"], "夜上海 — 设备一二稿")
        self.assertEqual(res_c["item"]["recordRev"], 2)

    @override_settings(
        CREATION_RANDOM_WRITE_RATE_LIMITS={
            "user": ((10_000, 60),),
            "ip": ((10_000, 60),),
        }
    )
    def test_tombstone_no_eviction_over_505_deletes_and_clear_epoch_protection(self) -> None:
        # Pre-delete spark_deleted_first (even before save arrives), then delete 505 more records
        first_del = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/delete/",
            {"expectedUserId": self.user_a.pk, "entryKey": "spark_deleted_first"},
        )
        self.assertEqual(first_del.status_code, 200)

        for idx in range(505):
            del_r = self._post_json(
                self.client_a,
                self.csrf_a,
                "/api/creation/random/records/delete/",
                {
                    "expectedUserId": self.user_a.pk,
                    "entryKey": f"spark_other_del_{idx:04d}",
                },
            )
            self.assertEqual(del_r.status_code, 200)

        # Late save of spark_deleted_first MUST STILL hit tombstone ("deleted") and NEVER resurrect!
        late_save = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/save/",
            {
                "expectedUserId": self.user_a.pk,
                "clearEpoch": 0,
                "items": [
                    {
                        "entryKey": "spark_deleted_first",
                        "baseRev": 0,
                        "promptText": "迟到的旧保存",
                        "sparkText": "迟到的旧保存",
                        "isVerbatim": False,
                        "tags": [],
                        "sourceMeta": None,
                    }
                ],
            },
        )
        self.assertEqual(late_save.status_code, 200)
        self.assertEqual(late_save.json()["results"][0]["outcome"], "deleted")
        self.assertEqual(late_save.json()["totalCount"], 0)

        # clearAll purges all tombstones and advances clearEpoch 0 -> 1
        clear_resp = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/delete/",
            {"expectedUserId": self.user_a.pk, "clearAll": True},
        )
        self.assertEqual(clear_resp.status_code, 200)
        self.assertEqual(clear_resp.json()["clearEpoch"], 1)
        self.assertEqual(
            RandomSparkRecord.objects.filter(user_id=self.user_a.pk).count(), 0
        )

        # Any stale save carrying old clearEpoch=0 is rejected with 409 stale_clear_epoch!
        stale_epoch_resp = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/save/",
            {
                "expectedUserId": self.user_a.pk,
                "clearEpoch": 0,
                "items": [
                    {
                        "entryKey": "spark_pre_clear_inflight",
                        "baseRev": 0,
                        "promptText": "清空前在途请求",
                        "sparkText": "清空前在途请求",
                        "isVerbatim": False,
                        "tags": [],
                        "sourceMeta": None,
                    }
                ],
            },
        )
        self.assertEqual(stale_epoch_resp.status_code, 409)
        self.assertEqual(stale_epoch_resp.json()["error"], "stale_clear_epoch")
        self.assertEqual(stale_epoch_resp.json()["clearEpoch"], 1)

        # Even under new clearEpoch=1, an update to a pre-clear record (baseRev >= 1) cannot resurrect!
        post_clear_old_edit = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/save/",
            {
                "expectedUserId": self.user_a.pk,
                "clearEpoch": 1,
                "items": [
                    {
                        "entryKey": "spark_old_edited",
                        "baseRev": 2,
                        "promptText": "旧记录编辑不应重建",
                        "sparkText": "旧记录编辑不应重建",
                        "isVerbatim": True,
                        "tags": [],
                        "sourceMeta": None,
                    }
                ],
            },
        )
        self.assertEqual(post_clear_old_edit.status_code, 200)
        self.assertEqual(
            post_clear_old_edit.json()["results"][0]["outcome"], "deleted"
        )

    def test_deep_1250_pagination_with_over_205_cross_device_deltas_preserves_depth(self) -> None:
        # Bulk seed 1,250 active records with strictly monotonic sort_ts_us (1..1250)
        rows = [
            RandomSparkRecord(
                user_id=self.user_a.pk,
                entry_key=f"spark_seed_{i:04d}",
                record_rev=1,
                is_deleted=False,
                prompt_text=f"灵感第 {i:04d} 条",
                spark_text=f"灵感第 {i:04d} 条",
                is_verbatim=False,
                tags_json="[]",
                sort_ts_us=1000 + i,
            )
            for i in range(1, 1251)
        ]
        RandomSparkRecord.objects.bulk_create(rows)
        sync_state = RandomSparkSyncState.objects.create(
            user_id=self.user_a.pk,
            last_sort_ts_us=2250,
            list_revision=1250,
            clear_epoch=0,
        )

        # Simulate Device A already scrolled down 1,200 items (24 pages of 50)
        loaded_keys: list[str] = []
        cursor: str | None = None
        head_ts = ""
        for _ in range(24):
            qs = "?limit=50" + (f"&cursor={cursor}" if cursor else "")
            page = self.client_a.get(f"/api/creation/random/state/{qs}").json()
            if not head_ts:
                head_ts = page["headSortTs"]
            loaded_keys.extend(it["entryKey"] for it in page["items"])
            cursor = page["nextCursor"]

        self.assertEqual(len(loaded_keys), 1200)
        self.assertEqual(head_ts, "2250")
        self.assertIsNotNone(cursor)

        # Now Device B performs 205 mutations:
        # - Deletes spark_seed_1240 (turns into tombstone at sort_ts_us > 2250)
        # - Updates spark_seed_0010 (originally below cursor! moves above head_ts)
        # - Inserts 203 brand-new records
        del_row = RandomSparkRecord.objects.get(
            user_id=self.user_a.pk, entry_key="spark_seed_1240"
        )
        del_row.is_deleted = True
        del_row.prompt_text = ""
        del_row.sort_ts_us = 2251
        del_row.save()

        upd_row = RandomSparkRecord.objects.get(
            user_id=self.user_a.pk, entry_key="spark_seed_0010"
        )
        upd_row.prompt_text = "置顶后的第 10 条"
        upd_row.record_rev = 2
        upd_row.sort_ts_us = 2252
        upd_row.save()

        new_rows = [
            RandomSparkRecord(
                user_id=self.user_a.pk,
                entry_key=f"spark_new_b_{j:03d}",
                record_rev=1,
                is_deleted=False,
                prompt_text=f"跨端新增 {j}",
                spark_text=f"跨端新增 {j}",
                is_verbatim=False,
                tags_json="[]",
                sort_ts_us=2252 + j,
            )
            for j in range(1, 204)
        ]
        RandomSparkRecord.objects.bulk_create(new_rows)
        sync_state.last_sort_ts_us = 2455
        sync_state.list_revision += 205
        sync_state.save()

        # Device A requests next downward page (limit=50) while passing knownHeadTs=2250:
        # 1) reset MUST be False (no truncation of the 1,200 loaded items!)
        # 2) First delta page returns 200 items + deltaNextCursor; second delta page returns remaining 5 items!
        p25 = self.client_a.get(
            f"/api/creation/random/state/?limit=50&cursor={cursor}&knownClearEpoch=0&knownHeadTs={head_ts}"
        ).json()
        self.assertFalse(p25["reset"])
        self.assertEqual(len(p25["deltaItems"]), 200)
        self.assertIsNotNone(p25["deltaNextCursor"])
        # Because spark_seed_0010 moved UP above 2250, the remaining downward items below cursor are 49 (50 - 1)!
        self.assertEqual(len(p25["items"]), 49)
        self.assertIsNone(p25["nextCursor"])

        p25_delta2 = self.client_a.get(
            f"/api/creation/random/state/?limit=0&knownClearEpoch=0&knownHeadTs={head_ts}&deltaCursor={p25['deltaNextCursor']}"
        ).json()
        self.assertEqual(len(p25_delta2["deltaItems"]), 5)
        self.assertIsNone(p25_delta2["deltaNextCursor"])

        all_deltas = p25["deltaItems"] + p25_delta2["deltaItems"]
        self.assertEqual(len(all_deltas), 205)

        # Apply deltas + downward page exactly as frontend merges serverHistory -> total MUST equal 1250 - 1 + 203 = 1452!
        delta_remove_keys = {d["entryKey"] for d in all_deltas}
        merged_keys = [
            d["entryKey"] for d in all_deltas if not d["isDeleted"]
        ] + [k for k in loaded_keys if k not in delta_remove_keys] + [
            it["entryKey"] for it in p25["items"]
        ]
        self.assertEqual(len(merged_keys), 1452)
        self.assertEqual(len(set(merged_keys)), 1452)
        self.assertEqual(p25["totalCount"], 1452)

    def test_custom_tag_200_soft_cap_overflow_and_user_cascade_orphan_isolation(self) -> None:
        # Pre-fill 199 custom tags for user_a
        RandomSparkCustomTag.objects.bulk_create(
            [
                RandomSparkCustomTag(user_id=self.user_a.pk, tag=f"标签_{i:03d}")
                for i in range(199)
            ]
        )
        # Merge 2 new guest custom tags + 1 preset tag ("复古") + 1 duplicate ("标签_001")
        merge_resp = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/records/save/",
            {
                "expectedUserId": self.user_a.pk,
                "clearEpoch": 0,
                "items": [],
                "customTags": ["复古", "标签_001", "新词200", "溢出201"],
            },
        )
        self.assertEqual(merge_resp.status_code, 200)
        mdata = merge_resp.json()
        self.assertEqual(len(mdata["customTags"]), 200)
        self.assertEqual(mdata["acceptedCustomTags"], ["标签_001", "新词200"])
        self.assertEqual(mdata["overflowCustomTags"], ["溢出201"])

        # Direct POST /tags/ add when full -> 400 tag_limit_reached
        over_resp = self._post_json(
            self.client_a,
            self.csrf_a,
            "/api/creation/random/tags/",
            {"expectedUserId": self.user_a.pk, "action": "add", "tag": "再加一个"},
        )
        self.assertEqual(over_resp.status_code, 400)
        self.assertEqual(over_resp.json()["error"], "tag_limit_reached")

        # Read-only snapshot enforcement: attempting a write inside _snapshot_after_state_hook raises OperationalError (query_only=ON)
        from django.db.utils import OperationalError

        req = self.client_a.request().wsgi_request
        req.method = "GET"
        req.user = self.user_a
        with self.assertRaises(OperationalError):
            random_state_view(
                req,
                _snapshot_after_state_hook=lambda: RandomSparkCustomTag.objects.create(
                    user_id=self.user_b.pk, tag="禁止快照内写入"
                ),
            )

        # ORM user.delete() cascades all 3 db_constraint=False tables
        uid_a = self.user_a.pk
        RandomSparkRecord.objects.create(
            user_id=uid_a,
            entry_key="spark_cascade_01",
            prompt_text="级联清理测试",
            sort_ts_us=1,
        )
        self.user_a.delete()
        self.assertFalse(RandomSparkRecord.objects.filter(user_id=uid_a).exists())
        self.assertFalse(RandomSparkCustomTag.objects.filter(user_id=uid_a).exists())
        self.assertFalse(RandomSparkSyncState.objects.filter(user_id=uid_a).exists())

        # Simulated rollback-window orphan row (raw SQL user deletion) never leaks to user_b
        orphan_uid = 999999
        with connection.cursor() as cur:
            cur.execute(
                """
                INSERT INTO creation_randomsparkrecord (
                    user_id, entry_key, record_rev, is_deleted, prompt_text,
                    spark_text, is_verbatim, tags_json, source_id, source_label,
                    source_detail, source_url, sort_ts_us, created_at, updated_at
                ) VALUES (?, 'spark_orphan_01', 1, 0, '孤儿记录', '', 0, '[]', '', '', '', '', 1, '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z')
                """,
                [orphan_uid],
            )
        b_state = self.client_b.get("/api/creation/random/state/").json()
        self.assertEqual(b_state["items"], [])
        self.assertEqual(b_state["totalCount"], 0)

    def test_staff_with_view_syncedsession_cannot_access_private_random_spark_admin_views(
        self,
    ) -> None:
        from django.contrib.auth.models import Permission
        from django.urls import reverse

        state_row = RandomSparkSyncState.objects.create(
            user_id=self.user_a.pk,
            last_sort_ts_us=100,
            list_revision=1,
            clear_epoch=0,
        )
        rec_row = RandomSparkRecord.objects.create(
            user_id=self.user_a.pk,
            entry_key="spark_private_admin_01",
            prompt_text="私人机密灵感内容",
            sort_ts_us=100,
        )
        tag_row = RandomSparkCustomTag.objects.create(
            user_id=self.user_a.pk,
            tag="私密标签",
        )

        auditor = User.objects.create_user(
            username="u_session_auditor",
            email="auditor@example.com",
            password="StrongPassword!123",
            is_staff=True,
        )
        view_sess_perm = Permission.objects.get(
            content_type__app_label="creation",
            codename="view_syncedsession",
        )
        auditor.user_permissions.add(view_sess_perm)

        superuser = User.objects.create_superuser(
            username="u_random_super",
            email="super@example.com",
            password="StrongPassword!123",
        )

        admin_urls = [
            reverse("admin:creation_randomsparksyncstate_changelist"),
            reverse("admin:creation_randomsparksyncstate_change", args=[state_row.pk]),
            reverse("admin:creation_randomsparkrecord_changelist"),
            reverse("admin:creation_randomsparkrecord_change", args=[rec_row.pk]),
            reverse("admin:creation_randomsparkcustomtag_changelist"),
            reverse("admin:creation_randomsparkcustomtag_change", args=[tag_row.pk]),
        ]

        auditor_client = Client()
        auditor_client.force_login(auditor)
        for url in admin_urls:
            resp = auditor_client.get(url)
            self.assertEqual(resp.status_code, 403, f"Expected 403 for auditor on {url}")

        super_client = Client()
        super_client.force_login(superuser)
        for url in admin_urls:
            resp = super_client.get(url)
            self.assertEqual(resp.status_code, 200, f"Expected 200 for superuser on {url}")

    def test_logout_confirmation_template_includes_random_spark_session_storage_cleanup(
        self,
    ) -> None:
        authed = Client()
        authed.force_login(self.user_a)
        logout_page = authed.get("/accounts/logout/")
        self.assertEqual(logout_page.status_code, 200)
        html = logout_page.content.decode("utf-8")
        self.assertIn("wangjinghong:creation-random-claimed-batches:v1:", html)
        self.assertIn("wangjinghong:creation-random-user-unsynced:v1:", html)
        self.assertIn(f'"{self.user_a.pk}"', html)
