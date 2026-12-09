"""Django Admin registration for tokenSig profiles and devices (masked tokens, suspension toggle)."""

from __future__ import annotations

from django.contrib import admin

from tokensig.models import TokenSigDevice, TokenSigProfile


class TokenSigDeviceInline(admin.TabularInline):
    model = TokenSigDevice
    extra = 0
    can_delete = False
    readonly_fields = (
        "device_id",
        "device_name",
        "today_date",
        "month_key",
        "month_tokens",
        "all_tokens",
        "collected_at_ms",
        "updated_at",
    )
    fields = readonly_fields

    def has_add_permission(self, request, obj=None):
        del request, obj
        return False


@admin.register(TokenSigProfile)
class TokenSigProfileAdmin(admin.ModelAdmin):
    list_display = (
        "public_id",
        "user_id",
        "write_token_prefix",
        "unit",
        "is_suspended",
        "updated_at",
    )
    list_filter = ("is_suspended", "unit", "created_at")
    search_fields = ("public_id", "write_token_prefix", "redirect_url")
    readonly_fields = (
        "user",
        "public_id",
        "write_token_prefix",
        "archived_devices_json",
        "created_at",
        "updated_at",
    )
    exclude = ("write_token_hash",)
    inlines = (TokenSigDeviceInline,)

    def has_add_permission(self, request):
        del request
        return False


@admin.register(TokenSigDevice)
class TokenSigDeviceAdmin(admin.ModelAdmin):
    list_display = (
        "profile",
        "device_id",
        "device_name",
        "today_date",
        "all_tokens",
        "updated_at",
    )
    search_fields = ("device_id", "device_name", "profile__public_id")
    readonly_fields = (
        "profile",
        "device_id",
        "device_name",
        "today_date",
        "recent_days_json",
        "month_key",
        "month_tokens",
        "all_tokens",
        "by_tool_json",
        "collected_at_ms",
        "updated_at",
    )

    def has_add_permission(self, request):
        del request
        return False

    def has_delete_permission(self, request, obj=None):
        del request, obj
        return False
