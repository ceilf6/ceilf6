"""Exercise private tags through Django's real admin views."""

from django.contrib import admin
from django.contrib.admin.models import LogEntry
from django.contrib.auth.models import Permission
from django.test import TestCase
from django.urls import reverse
from django.utils.text import capfirst

from accounts.models import PrivateTag, User


class PrivateTagAdminTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.owner = User.objects.create_superuser("owner", "owner@example.com")
        cls.staff = User.objects.create_user(
            "editor", is_staff=True, is_comment_admin=True
        )
        cls.staff.user_permissions.add(
            *Permission.objects.filter(
                content_type__app_label="accounts",
                codename__in=["view_user", "change_user", "delete_user"],
            )
        )
        cls.reader = User.objects.create_user("reader", display_name="读者")
        cls.list_url = reverse("admin:accounts_user_changelist")
        cls.change_url = reverse("admin:accounts_user_change", args=[cls.reader.pk])

    def setUp(self):
        self.client.force_login(self.owner)

    def edit(self, **data):
        return self.client.post(
            self.change_url,
            {
                "username": self.reader.username,
                "display_name": self.reader.display_name,
                "is_active": "on",
                "date_joined_0": "2026-01-01",
                "date_joined_1": "09:30:00",
                "initial-date_joined_0": "2026-01-01",
                "initial-date_joined_1": "09:30:00",
                "_save": "保存",
                **data,
            },
        )

    def test_add_reuse_uncheck_and_clear(self):
        self.assertContains(self.client.get(self.change_url), "新增标签")
        self.assertNotContains(
            self.client.get(reverse("admin:accounts_user_add")), "新增标签"
        )
        response = self.edit(new_tags=" 甲，乙, 甲 , ,Ａ, A")
        self.assertRedirects(response, self.list_url)
        self.assertEqual(
            list(self.reader.private_tags.values_list("name", flat=True)),
            ["A", "乙", "甲"],
        )
        shared = PrivateTag.objects.get(name="甲")
        self.staff.private_tags.add(shared)
        other = self.staff.private_tags.create(name="丙")
        form = self.client.get(self.change_url).context["adminform"].form
        self.assertEqual(
            set(form.initial["tag_choices"]), set(self.reader.private_tags.all())
        )
        self.assertRedirects(
            self.edit(tag_choices=[other.pk], new_tags="丙"), self.list_url
        )
        self.assertEqual(list(self.reader.private_tags.all()), [other])
        self.assertEqual(set(PrivateTag.objects.all()), {shared, other})
        self.assertRedirects(self.edit(), self.list_url)
        self.assertFalse(self.reader.private_tags.exists())
        self.assertEqual(set(self.staff.private_tags.all()), {shared, other})

    def test_invalid_input_does_not_clear_or_partially_save(self):
        original = self.reader.private_tags.create(name="原标签")
        for value in ("新," + "字" * 33, "换\n行", "隐\u200b形"):
            with self.subTest(value=value):
                response = self.edit(new_tags=value)
                self.assertIn("new_tags", response.context["adminform"].form.errors)
                self.assertEqual(list(self.reader.private_tags.all()), [original])
                self.assertEqual(list(PrivateTag.objects.all()), [original])

    def test_filter_exact_untagged_and_escape(self):
        tag = self.reader.private_tags.create(name="<b>小组</b>")
        self.reader.private_tags.create(name="小组")
        self.staff.private_tags.create(name="小组二")
        page = self.client.get(self.list_url)
        self.assertContains(page, "&lt;b&gt;小组&lt;/b&gt;")
        self.assertNotContains(page, tag.name)
        self.assertContains(page, "未打标")
        for value, expected in [
            (tag.pk, [self.reader]),
            ("none", [self.owner]),
            ("bad", []),
        ]:
            response = self.client.get(self.list_url, {"ptag": value})
            self.assertEqual(list(response.context["cl"].result_list), expected)

    def test_staff_cannot_read_filter_or_write_tags(self):
        tag = self.reader.private_tags.create(name="内部组别")
        other = self.staff.private_tags.create(name="另一组别")
        self.assertFalse(admin.site.is_registered(PrivateTag))
        self.client.force_login(self.staff)
        for url in (self.list_url, self.change_url):
            page = self.client.get(url)
            for hidden in ("私有标签", "tag_choices", "new_tags", tag.name, other.name):
                self.assertNotContains(page, hidden)
        for key in (
            "ptag",
            "private_tags",
            "private_tags__pk",
            "private_tags__isnull",
            "private_tags__name",
            "User_private_tags+__isnull",
        ):
            with self.subTest(key=key):
                self.assertEqual(
                    self.client.get(self.list_url, {key: tag.pk}).status_code, 400
                )
        response = self.edit(
            display_name="新昵称",
            tag_choices=[other.pk],
            new_tags="不可写",
            private_tags=[other.pk],
        )
        self.assertRedirects(response, self.list_url)
        self.reader.refresh_from_db()
        self.assertEqual(self.reader.display_name, "新昵称")
        self.assertEqual(list(self.reader.private_tags.all()), [tag])
        self.assertFalse(PrivateTag.objects.filter(name="不可写").exists())

    def test_staff_history_and_both_delete_confirmations_hide_links(self):
        self.assertRedirects(
            self.edit(new_tags="内部分类", display_name="新昵称"), self.list_url
        )
        self.assertRedirects(
            self.edit(new_tags="内部分类,另一分类", display_name="新昵称"),
            self.list_url,
        )
        self.assertNotIn("新增标签", LogEntry.objects.latest("pk").get_change_message())
        self.client.force_login(self.staff)
        history = self.client.get(
            reverse("admin:accounts_user_history", args=[self.reader.pk])
        )
        self.assertContains(history, "公开昵称")
        for private in ("已有标签", "新增标签", "内部分类", "另一分类"):
            self.assertNotContains(history, private)
        single = self.client.get(
            reverse("admin:accounts_user_delete", args=[self.reader.pk])
        )
        bulk = self.client.post(
            self.list_url,
            {
                "action": "delete_selected",
                "_selected_action": [self.reader.pk],
            },
        )
        meta = User.private_tags.through._meta
        for page in (single, bulk):
            self.assertContains(page, "新昵称")
            for private in (
                "内部分类",
                "另一分类",
                capfirst(meta.verbose_name),
                meta.verbose_name_plural,
                meta.object_name,
            ):
                self.assertNotContains(page, private)

    def test_tag_only_change_does_not_add_shared_history(self):
        self.assertRedirects(self.edit(), self.list_url)
        before = LogEntry.objects.count()
        self.assertRedirects(self.edit(new_tags="内部分类"), self.list_url)
        self.assertTrue(self.reader.private_tags.filter(name="内部分类").exists())
        self.assertEqual(LogEntry.objects.count(), before)

    def test_save_cleans_up_links_left_by_pre_tag_release(self):
        obsolete = PrivateTag.objects.create(name="已删除账号的分类")
        User.private_tags.through.objects.create(user_id=99999, privatetag=obsolete)
        self.assertRedirects(self.edit(new_tags="新分类"), self.list_url)
        self.assertFalse(PrivateTag.objects.filter(pk=obsolete.pk).exists())
        self.assertFalse(User.private_tags.through.objects.filter(user_id=99999).exists())

    def test_user_deletion_removes_only_unused_tags(self):
        shared = self.reader.private_tags.create(name="共同分类")
        self.reader.private_tags.create(name="个人分类")
        self.staff.private_tags.add(shared)
        self.reader.delete()
        self.assertEqual(list(PrivateTag.objects.all()), [shared])
        User.objects.filter(pk=self.staff.pk).delete()
        self.assertFalse(PrivateTag.objects.exists())

    def test_own_account_does_not_expose_private_tags(self):
        self.reader.private_tags.create(name="内部分类")
        self.client.force_login(self.reader)
        identity = self.client.get("/api/me/")
        self.assertEqual(identity.json()["user"]["displayName"], "读者")
        self.assertNotIn("内部分类", str(identity.json()))
        self.assertNotContains(self.client.get("/accounts/settings/"), "内部分类")
        self.assertEqual(str(self.reader), "读者")
