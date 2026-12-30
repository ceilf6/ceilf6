"""Fine-grained Django Admin configuration for synced sessions, tokens, and grants."""

from __future__ import annotations

from typing import Any

from django import forms
from django.contrib import admin
from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import QuerySet
from django.http import HttpRequest
from django.utils import timezone

from creation.inputs import cancel_pending_inputs_in_tx
from creation.models import (
    PASSCODE_SCOPE_WRITE,
    CreationSyncToken,
    SyncedSession,
    SyncedSessionAccess,
    SyncedSessionAccessScope,
    SyncedSessionInput,
    SyncedSessionInputPolicy,
    SyncedSessionPasscode,
    SyncedSessionReport,
    SyncedSessionStep,
    SyncedSessionTombstone,
    validate_session_slug,
)
from creation.services import (
    can_view_all_creation_sessions,
    delete_sessions_with_tombstone,
    set_session_passcode,
    validate_source_identity,
)


class _CreationFineGrainedPermissionMixin:
    """Restrict `/ops-console/` module access strictly to superusers or `creation.*` holders."""

    def _perm_codename(self, action: str) -> str:
        opts = self.model._meta  # type: ignore[attr-defined]
        return f"{opts.app_label}.{action}_{opts.model_name}"

    def has_module_permission(self, request: HttpRequest) -> bool:
        return can_view_all_creation_sessions(request.user)

    def has_view_permission(
        self, request: HttpRequest, obj: Any = None
    ) -> bool:
        del obj
        return can_view_all_creation_sessions(request.user)

    def has_add_permission(self, request: HttpRequest) -> bool:
        user = request.user
        return bool(
            user.is_authenticated
            and user.is_active
            and (user.is_superuser or user.has_perm(self._perm_codename("add")))
        )

    def has_change_permission(
        self, request: HttpRequest, obj: Any = None
    ) -> bool:
        del obj
        user = request.user
        return bool(
            user.is_authenticated
            and user.is_active
            and (user.is_superuser or user.has_perm(self._perm_codename("change")))
        )

    def has_delete_permission(
        self, request: HttpRequest, obj: Any = None
    ) -> bool:
        del obj
        user = request.user
        return bool(
            user.is_authenticated
            and user.is_active
            and (user.is_superuser or user.has_perm(self._perm_codename("delete")))
        )


class SyncedSessionAdminForm(forms.ModelForm):
    new_passcode = forms.CharField(
        label="设置 / 轮换授权码",
        required=False,
        widget=forms.PasswordInput(render_value=False),
        help_text="留空保持原口令不变；填写新口令将自动哈希并递增 passcode_version 使旧解锁失效。",
    )
    clear_passcode = forms.BooleanField(
        label="清空口令并设为公开可读",
        required=False,
        help_text="勾选后清空口令哈希并将 requires_passcode 置为 False。",
    )

    class Meta:
        model = SyncedSession
        exclude = ("passcode_hash",)

    def clean_slug(self) -> str:
        slug = (self.cleaned_data.get("slug") or "").strip()
        validate_session_slug(slug)
        return slug

    def clean(self) -> dict[str, Any]:
        cleaned = super().clean()
        new_passcode = (cleaned.get("new_passcode") or "").strip()
        clear_passcode = bool(cleaned.get("clear_passcode"))
        requires_passcode = bool(cleaned.get("requires_passcode", True))
        wants_public = clear_passcode or not requires_passcode

        if new_passcode and clear_passcode:
            raise ValidationError("不能同时填写新授权码并勾选“清空口令并设为公开可读”。")

        if new_passcode and wants_public:
            raise ValidationError(
                "填写新授权码时必须保持勾选“需要访问授权码”，且不能勾选“清空口令并设为公开可读”。"
            )

        is_new = self.instance.pk is None
        if is_new:
            source_tool = cleaned.get("source_tool")
            source_id = cleaned.get("source_session_id")
            try:
                validate_source_identity(source_tool, source_id)
            except ValueError as exc:
                raise ValidationError(
                    "source_tool 或 source_session_id 格式非法。"
                ) from exc

            if not wants_public and not new_passcode:
                raise ValidationError(
                    "新建受保护会话时必须填写初始授权码，或勾选“清空口令并设为公开可读”。"
                )
        else:
            if (
                not wants_public
                and not bool(self.instance.requires_passcode)
                and not new_passcode
            ):
                raise ValidationError(
                    "将公开会话转为受保护状态时必须填写新授权码。"
                )
            if (
                wants_public
                and SyncedSessionReport.objects.filter(
                    session_id=self.instance.pk,
                    is_deleted=False,
                ).exists()
            ):
                raise ValidationError(
                    "该会话关联了受保护的研究看板报告，禁止直接设为公开可读；请先执行 delete-report 撤下报告。"
                )
            if (
                wants_public
                and SyncedSessionInputPolicy.objects.filter(
                    session_id=self.instance.pk,
                    input_enabled=True,
                ).exists()
            ):
                raise ValidationError(
                    "该会话已启用网页远程输入，禁止直接设为公开可读；请先关闭远程输入策略。"
                )
            if (
                wants_public
                and SyncedSessionPasscode.objects.filter(
                    session_id=self.instance.pk,
                    is_active=True,
                    scope=PASSCODE_SCOPE_WRITE,
                ).exists()
            ):
                raise ValidationError(
                    "该会话仍存在活跃的可写授权码，禁止直接设为公开可读；请先撤销可写授权码。"
                )
        return cleaned


@admin.register(SyncedSession)
class SyncedSessionAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    form = SyncedSessionAdminForm
    list_display = (
        "slug",
        "title",
        "source_tool",
        "reported_state",
        "step_count",
        "is_published",
        "is_listed",
        "requires_passcode",
        "passcode_version",
        "last_heartbeat_at",
    )
    list_filter = ("is_published", "is_listed", "requires_passcode", "source_tool")
    search_fields = ("slug", "title", "source_session_id")
    base_readonly_fields = (
        "generation",
        "auth_nonce",
        "passcode_version",
        "runtime_updated_ns",
        "step_count",
        "max_step_index",
        "ack_step_index",
        "max_source_updated_ns",
        "current_revision",
        "last_heartbeat_at",
        "last_activity_at",
        "created_at",
        "updated_at",
    )

    def get_readonly_fields(
        self, request: HttpRequest, obj: SyncedSession | None = None
    ) -> tuple[str, ...]:
        del request
        if obj is not None and obj.pk is not None:
            return ("slug", "source_tool", "source_session_id", *self.base_readonly_fields)
        return self.base_readonly_fields

    def save_model(
        self,
        request: HttpRequest,
        obj: SyncedSession,
        form: forms.ModelForm,
        change: bool,
    ) -> None:
        new_passcode = (form.cleaned_data.get("new_passcode") or "").strip()
        clear_passcode = bool(form.cleaned_data.get("clear_passcode"))
        wants_public_input = clear_passcode or not bool(obj.requires_passcode)
        if new_passcode and wants_public_input:
            raise ValidationError(
                "填写新授权码时必须保持勾选“需要访问授权码”，且不能勾选“清空口令并设为公开可读”。"
            )
        wants_public = clear_passcode or (not change and not obj.requires_passcode)

        with transaction.atomic():
            if not change:
                validate_session_slug(obj.slug)
                SyncedSessionTombstone.objects.filter(slug=obj.slug).delete()
                if wants_public:
                    set_session_passcode(obj, make_public=True)
                elif new_passcode:
                    set_session_passcode(obj, raw_passcode=new_passcode)
                super().save_model(request, obj, form, change)
            else:
                prev_row = (
                    SyncedSession.objects.select_for_update()
                    .filter(pk=obj.pk)
                    .values("requires_passcode", "is_published")
                    .first()
                )
                was_protected = bool(prev_row["requires_passcode"]) if prev_row else False
                was_published = bool(prev_row["is_published"]) if prev_row else False
                transitioning_to_public = clear_passcode or (
                    was_protected and not bool(obj.requires_passcode)
                )
                if transitioning_to_public:
                    # Restore flag before super().save_model so set_session_passcode owns the locked transition & version bump
                    obj.requires_passcode = True
                super().save_model(request, obj, form, change)
                if transitioning_to_public:
                    set_session_passcode(obj, make_public=True)
                elif new_passcode:
                    set_session_passcode(obj, raw_passcode=new_passcode)
                if was_published and not bool(obj.is_published):
                    cancel_pending_inputs_in_tx(
                        obj.pk,
                        now=timezone.now(),
                        exclude_owners_and_global_viewers=True,
                    )

    def delete_model(self, request: HttpRequest, obj: SyncedSession) -> None:
        del request
        delete_sessions_with_tombstone([obj])

    def delete_queryset(
        self, request: HttpRequest, queryset: QuerySet[SyncedSession]
    ) -> None:
        del request
        delete_sessions_with_tombstone(list(queryset))


@admin.register(CreationSyncToken)
class CreationSyncTokenAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    list_display = ("name", "token_prefix", "is_active", "last_used_at", "created_at")
    list_filter = ("is_active",)
    search_fields = ("name", "token_prefix")
    readonly_fields = ("token_prefix", "last_used_at", "created_at")
    exclude = ("token_hash",)

    def has_add_permission(self, request: HttpRequest) -> bool:
        del request
        return False


@admin.register(SyncedSessionAccess)
class SyncedSessionAccessAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    list_display = (
        "session",
        "user",
        "is_permanent",
        "redeemed_passcode_version",
        "note",
        "updated_at",
    )
    list_filter = ("is_permanent",)
    search_fields = ("session__slug", "note")
    readonly_fields = ("created_at", "updated_at")


@admin.register(SyncedSessionTombstone)
class SyncedSessionTombstoneAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    list_display = ("slug", "deleted_at")
    search_fields = ("slug",)
    readonly_fields = ("deleted_at",)


@admin.register(SyncedSessionStep)
class SyncedSessionStepAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    list_display = (
        "session",
        "step_index",
        "revision",
        "kind",
        "status",
        "model_name",
        "updated_at",
    )
    list_filter = ("kind", "status")
    search_fields = ("session__slug", "model_name")
    readonly_fields = (
        "session",
        "step_index",
        "revision",
        "source_updated_ns",
        "payload_hash",
        "kind",
        "status",
        "created_at_source",
        "model_name",
        "thinking_text",
        "tool_calls_json",
        "content_md",
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "updated_at",
    )

    def has_add_permission(self, request: HttpRequest) -> bool:
        del request
        return False


from creation.models import (  # noqa: E402
    RandomSparkCustomTag,
    RandomSparkRecord,
    RandomSparkSyncState,
)


class _RandomSparkSuperuserOnlyAdminMixin:
    """Restrict private per-user random inspiration tables strictly to superusers.

    Staff auditors holding `creation.view_syncedsession` MUST NOT gain visibility
    into other users' private inspiration prompts, history, or custom tag pools.
    """

    @staticmethod
    def _is_active_superuser(request: HttpRequest) -> bool:
        user = getattr(request, "user", None)
        return bool(
            user is not None
            and user.is_authenticated
            and user.is_active
            and user.is_superuser
        )

    def has_module_permission(self, request: HttpRequest) -> bool:
        return self._is_active_superuser(request)

    def has_view_permission(
        self, request: HttpRequest, obj: object | None = None
    ) -> bool:
        del obj
        return self._is_active_superuser(request)

    def has_add_permission(self, request: HttpRequest) -> bool:
        del request
        return False

    def has_change_permission(
        self, request: HttpRequest, obj: object | None = None
    ) -> bool:
        del obj
        return self._is_active_superuser(request)

    def has_delete_permission(
        self, request: HttpRequest, obj: object | None = None
    ) -> bool:
        del obj
        return self._is_active_superuser(request)


@admin.register(RandomSparkSyncState)
class RandomSparkSyncStateAdmin(_RandomSparkSuperuserOnlyAdminMixin, admin.ModelAdmin):
    list_display = ("user", "list_revision", "clear_epoch", "last_sort_ts_us", "updated_at")
    readonly_fields = ("user", "list_revision", "clear_epoch", "last_sort_ts_us", "updated_at")


@admin.register(RandomSparkRecord)
class RandomSparkRecordAdmin(_RandomSparkSuperuserOnlyAdminMixin, admin.ModelAdmin):
    list_display = ("user", "entry_key", "record_rev", "is_deleted", "source_id", "updated_at")
    list_filter = ("is_deleted", "source_id", "is_verbatim")
    search_fields = ("entry_key", "prompt_text")
    readonly_fields = ("created_at", "updated_at")


@admin.register(RandomSparkCustomTag)
class RandomSparkCustomTagAdmin(_RandomSparkSuperuserOnlyAdminMixin, admin.ModelAdmin):
    list_display = ("user", "tag", "created_at")
    search_fields = ("tag",)
    readonly_fields = ("created_at",)


@admin.register(SyncedSessionPasscode)
class SyncedSessionPasscodeAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    list_display = (
        "session",
        "key_id",
        "label",
        "scope",
        "is_active",
        "version",
        "last_used_at",
        "updated_at",
    )
    list_filter = ("scope", "is_active")
    search_fields = ("session__slug", "key_id", "label")
    readonly_fields = (
        "session",
        "key_id",
        "scope",
        "version",
        "last_used_at",
        "created_at",
        "updated_at",
    )
    exclude = ("passcode_hash", "lookup_hmac")

    def has_add_permission(self, request: HttpRequest) -> bool:
        del request
        return False


@admin.register(SyncedSessionAccessScope)
class SyncedSessionAccessScopeAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    list_display = (
        "session",
        "user",
        "can_write_permanent",
        "redeemed_passcode_key_id",
        "redeemed_passcode_version",
        "updated_at",
    )
    list_filter = ("can_write_permanent",)
    search_fields = ("session__slug", "redeemed_passcode_key_id")
    readonly_fields = ("updated_at",)


@admin.register(SyncedSessionInputPolicy)
class SyncedSessionInputPolicyAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    list_display = (
        "session",
        "input_enabled",
        "input_ttl_seconds",
        "max_pending_inputs",
        "last_input_poll_at",
        "last_worker_busy",
        "updated_at",
    )
    list_filter = ("input_enabled", "last_worker_busy")
    search_fields = ("session__slug",)
    readonly_fields = ("last_input_poll_at", "last_worker_busy", "updated_at")


@admin.register(SyncedSessionInput)
class SyncedSessionInputAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    list_display = (
        "input_id",
        "session",
        "status",
        "actor_type",
        "actor_label",
        "dispatched_step_index",
        "created_at",
        "finished_at",
    )
    list_filter = ("status", "actor_type")
    search_fields = ("input_id", "session__slug", "actor_label", "error_code")
    readonly_fields = (
        "input_id",
        "session",
        "session_generation",
        "client_request_id",
        "content_preview",
        "base_step_index",
        "status",
        "actor_type",
        "actor_user",
        "actor_passcode_key_id",
        "actor_label",
        "worker_id",
        "dispatched_step_index",
        "error_code",
        "error_message",
        "expires_at",
        "lease_expires_at",
        "created_at",
        "claimed_at",
        "dispatched_at",
        "finished_at",
        "updated_at",
    )
    exclude = ("content", "content_sha256", "client_ip_hash", "claim_token")

    def has_add_permission(self, request: HttpRequest) -> bool:
        del request
        return False
