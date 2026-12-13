"""Admin registration for the custom User model."""

from __future__ import annotations

from django.contrib import admin
from django.contrib.auth.admin import UserAdmin
from django.http import HttpRequest

from accounts.admin_tags import PrivateTagFilter, TaggedUserChangeForm, hide_tag_links
from accounts.models import User


@admin.register(User)
class AccountUserAdmin(UserAdmin):
    list_display = (
        "username",
        "display_name",
        "email",
        "is_comment_admin",
        "is_staff",
        "is_active",
    )
    list_filter = ("is_comment_admin", *UserAdmin.list_filter)
    search_fields = ("username", "display_name", "email")
    fieldsets = UserAdmin.fieldsets + (
        ("公开资料与站主角色", {"fields": ("display_name", "is_comment_admin")}),
    )
    add_fieldsets = UserAdmin.add_fieldsets + (
        ("公开资料", {"fields": ("display_name",)}),
    )

    def get_list_display(self, request):
        columns = super().get_list_display(request)
        if request.user.is_superuser:
            return (*columns[:2], "tag_names", *columns[2:])
        return columns

    @admin.display(description="私有标签", empty_value="—")
    def tag_names(self, obj: User) -> str:
        return "、".join(tag.name for tag in obj.private_tags.all())

    def get_queryset(self, request):
        users = super().get_queryset(request)
        if request.user.is_superuser:
            return users.prefetch_related("private_tags")
        return users

    def get_list_filter(self, request):
        filters = super().get_list_filter(request)
        if request.user.is_superuser:
            return (PrivateTagFilter, *filters)
        return filters

    def lookup_allowed(self, lookup, value, request=None):
        # Django allows direct M2M lookups even when absent from list_filter.
        # Block the hidden reverse accessor (User_private_tags+) as well.
        if "private_tags" in lookup:
            return False
        if lookup == PrivateTagFilter.parameter_name:
            return request is not None and request.user.is_superuser
        return super().lookup_allowed(lookup, value, request)

    def get_fieldsets(self, request, obj=None):
        sections = super().get_fieldsets(request, obj)
        if obj is not None and request.user.is_superuser:
            tags = ("私有标签", {"fields": ("tag_choices", "new_tags")})
            return (*sections[:1], tags, *sections[1:])
        return sections

    def get_form(self, request, obj=None, **kwargs):
        if obj is not None and request.user.is_superuser:
            kwargs["form"] = TaggedUserChangeForm
        return super().get_form(request, obj, **kwargs)

    def save_related(self, request, form, formsets, change):
        super().save_related(request, form, formsets, change)
        if request.user.is_superuser and isinstance(form, TaggedUserChangeForm):
            form.save_tags()

    def construct_change_message(self, request, form, formsets, add=False):
        messages = super().construct_change_message(request, form, formsets, add)
        # User history is shared with staff who can view the user.
        if isinstance(form, TaggedUserChangeForm) and form.changed_data:
            private = {form.fields[key].label for key in ("tag_choices", "new_tags")}
            change = messages[0]["changed"]
            public = [label for label in change["fields"] if label not in private]
            if not public:
                return None  # No change to record in the shared user history.
            change["fields"] = public
        return messages

    def log_change(self, request, obj, message):
        if message is not None:
            return super().log_change(request, obj, message)

    def get_deleted_objects(self, objs, request):
        objects, counts, permissions, protected = super().get_deleted_objects(
            objs, request
        )
        if not request.user.is_superuser:
            objects = hide_tag_links(objects, counts)
        return objects, counts, permissions, protected

    def get_readonly_fields(
        self, request: HttpRequest, obj: User | None = None
    ) -> tuple[str, ...]:
        base = tuple(super().get_readonly_fields(request, obj))
        if request.user.is_superuser:
            return base
        restricted = (
            "is_comment_admin",
            "is_staff",
            "is_superuser",
            "groups",
            "user_permissions",
        )
        return tuple(dict.fromkeys((*base, *restricted)))
