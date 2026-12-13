"""Superuser-only controls for private account tags."""

from __future__ import annotations

import unicodedata

from django import forms
from django.contrib import admin
from django.contrib.auth.forms import UserChangeForm
from django.utils.text import capfirst

from accounts.models import (
    FORBIDDEN_UNICODE_CATEGORIES,
    PrivateTag,
    User,
    delete_unused_tags,
)


class TaggedUserChangeForm(UserChangeForm):
    tag_choices = forms.ModelMultipleChoiceField(
        label="已有标签",
        queryset=PrivateTag.objects.all(),
        widget=forms.CheckboxSelectMultiple,
        required=False,
        help_text="勾选要保留的标签。取消勾选即可移除。",
    )
    new_tags = forms.CharField(
        label="新增标签",
        required=False,
        strip=False,
        max_length=512,
        widget=forms.TextInput(attrs={"class": "vTextField", "autocomplete": "off"}),
        help_text="多个标签用逗号分隔，每个最多 32 个字符。仅超级管理员可见。",
    )

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.initial["tag_choices"] = list(self.instance.private_tags.all())

    def clean_new_tags(self) -> list[str]:
        raw = unicodedata.normalize("NFKC", self.cleaned_data["new_tags"])
        if any(unicodedata.category(ch) in FORBIDDEN_UNICODE_CATEGORIES for ch in raw):
            raise forms.ValidationError("标签不能包含控制字符或不可见格式字符。")
        names = {part.strip() for part in raw.split(",")} - {""}
        if any(
            len(name) > PrivateTag._meta.get_field("name").max_length for name in names
        ):
            raise forms.ValidationError("每个标签最多 32 个字符。")
        return sorted(names)

    def save_tags(self) -> None:
        if not {"tag_choices", "new_tags"}.intersection(self.changed_data):
            return
        tags = list(self.cleaned_data["tag_choices"])
        for name in self.cleaned_data["new_tags"]:
            tag, _ = PrivateTag.objects.get_or_create(name=name)
            tags.append(tag)
        self.instance.private_tags.set(tags)
        delete_unused_tags(self.instance._state.db)


class PrivateTagFilter(admin.SimpleListFilter):
    title = "私有标签"
    parameter_name = "ptag"

    def lookups(self, request, model_admin):
        return [
            ("none", "未打标"),
            *((str(tag.pk), tag.name) for tag in PrivateTag.objects.all()),
        ]

    def queryset(self, request, queryset):
        value = self.value()
        if value is None:
            return queryset
        if value == "none":
            return queryset.filter(private_tags__isnull=True)
        if value not in dict(self.lookup_choices):
            return queryset.none()
        return queryset.filter(private_tags__pk=value)


def hide_tag_links(objects: list, counts: dict) -> list:
    """Omit unregistered through rows from both admin deletion previews."""
    meta = User.private_tags.through._meta
    counts.pop(meta.verbose_name_plural, None)
    prefix = f"{capfirst(meta.verbose_name)}: "

    def visible(items):
        for item in items:
            if isinstance(item, list):
                children = list(visible(item))
                if children:
                    yield children
            elif not item.startswith(prefix):
                yield item

    return list(visible(objects))
