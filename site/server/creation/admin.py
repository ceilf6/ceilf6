"""Fine-grained Django Admin configuration for synced sessions, tokens, and grants."""

from __future__ import annotations

from typing import Any

from django import forms
from django.contrib import admin
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.db.models import QuerySet
from django.http import HttpRequest
from django.utils import timezone

from creation.inputs import (
    MAX_INPUT_TTL_SECONDS,
    MAX_MAX_PENDING_INPUTS,
    MIN_INPUT_TTL_SECONDS,
    MIN_MAX_PENDING_INPUTS,
    cancel_pending_inputs_in_tx,
    revoke_session_passcodes_in_tx,
)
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
    compute_passcode_lookup_hmac,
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
            if new_passcode and not wants_public:
                new_lookup = compute_passcode_lookup_hmac(
                    self.instance.pk, new_passcode
                )
                if SyncedSessionPasscode.objects.filter(
                    session_id=self.instance.pk,
                    is_active=True,
                    lookup_hmac=new_lookup,
                ).exists():
                    raise ValidationError(
                        "新授权码与现存活跃分级授权码重复，请使用不同口令或直接管理对应分级授权码。"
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

    def get_readonly_fields(
        self, request: HttpRequest, obj: SyncedSessionAccess | None = None
    ) -> tuple[str, ...]:
        del request
        if obj is not None and obj.pk is not None:
            return ("session", "user", *self.readonly_fields)
        return self.readonly_fields

    def save_model(
        self,
        request: HttpRequest,
        obj: SyncedSessionAccess,
        form: forms.ModelForm,
        change: bool,
    ) -> None:
        with transaction.atomic():
            was_permanent = False
            if change and obj.pk is not None:
                was_permanent = bool(
                    SyncedSessionAccess.objects.select_for_update()
                    .filter(pk=obj.pk)
                    .values_list("is_permanent", flat=True)
                    .first()
                )
            elif not change:
                # Clear any orphaned scope row before creating a fresh access grant
                SyncedSessionAccessScope.objects.filter(
                    session_id=obj.session_id,
                    user_id=obj.user_id,
                ).delete()
            super().save_model(request, obj, form, change)
            if change and was_permanent != bool(obj.is_permanent):
                # Reset permanent write flag on any is_permanent transition (True->False or False->True)
                # so revoking or later re-enabling permanent read never silently resurrects write privilege.
                SyncedSessionAccessScope.objects.filter(
                    session_id=obj.session_id,
                    user_id=obj.user_id,
                    can_write_permanent=True,
                ).update(can_write_permanent=False)
            if was_permanent and not obj.is_permanent:
                scope_row = SyncedSessionAccessScope.objects.filter(
                    session_id=obj.session_id,
                    user_id=obj.user_id,
                ).first()
                has_active_write_code = bool(
                    scope_row is not None
                    and scope_row.redeemed_passcode_key_id
                    and scope_row.redeemed_passcode_version is not None
                    and SyncedSessionPasscode.objects.filter(
                        session_id=obj.session_id,
                        key_id=scope_row.redeemed_passcode_key_id,
                        is_active=True,
                        scope=PASSCODE_SCOPE_WRITE,
                        version=scope_row.redeemed_passcode_version,
                    ).exists()
                )
                if not has_active_write_code:
                    cancel_pending_inputs_in_tx(
                        obj.session_id,
                        now=timezone.now(),
                        actor_user_id=obj.user_id,
                    )

    def delete_model(self, request: HttpRequest, obj: SyncedSessionAccess) -> None:
        del request
        with transaction.atomic():
            SyncedSessionAccessScope.objects.filter(
                session_id=obj.session_id,
                user_id=obj.user_id,
            ).delete()
            cancel_pending_inputs_in_tx(
                obj.session_id,
                now=timezone.now(),
                actor_user_id=obj.user_id,
            )
            obj.delete()

    def delete_queryset(
        self, request: HttpRequest, queryset: QuerySet[SyncedSessionAccess]
    ) -> None:
        del request
        with transaction.atomic():
            now = timezone.now()
            pairs = list(queryset.values_list("session_id", "user_id"))
            for session_id, user_id in pairs:
                SyncedSessionAccessScope.objects.filter(
                    session_id=session_id,
                    user_id=user_id,
                ).delete()
                cancel_pending_inputs_in_tx(
                    session_id,
                    now=now,
                    actor_user_id=user_id,
                )
            queryset.delete()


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
        "is_active",
        "version",
        "last_used_at",
        "created_at",
        "updated_at",
    )
    exclude = ("passcode_hash", "lookup_hmac")
    actions = ("revoke_selected_passcodes",)

    def has_add_permission(self, request: HttpRequest) -> bool:
        del request
        return False

    @admin.action(
        permissions=["change"],
        description="撤销所选分级授权码（同步清理匹配遗留码与排队指令）",
    )
    def revoke_selected_passcodes(
        self, request: HttpRequest, queryset: QuerySet[SyncedSessionPasscode]
    ) -> None:
        if not self.has_change_permission(request):
            raise PermissionDenied("缺少修改分级授权码权限。")
        revoked_total = 0
        cancelled_total = 0
        for row in queryset.filter(is_active=True):
            sess = SyncedSession.objects.filter(pk=row.session_id).first()
            if sess is None:
                continue
            keys, _cleared_legacy, cancelled = revoke_session_passcodes_in_tx(
                slug=sess.slug,
                key_id=row.key_id,
            )
            revoked_total += len(keys)
            cancelled_total += cancelled
        self.message_user(
            request,
            f"已撤销 {revoked_total} 个分级授权码，并取消 {cancelled_total} 条排队指令。",
        )

    def delete_model(self, request: HttpRequest, obj: SyncedSessionPasscode) -> None:
        del request
        with transaction.atomic():
            sess = SyncedSession.objects.filter(pk=obj.session_id).first()
            if obj.is_active and sess is not None:
                revoke_session_passcodes_in_tx(
                    slug=sess.slug,
                    key_id=obj.key_id,
                )
            else:
                cancel_pending_inputs_in_tx(
                    obj.session_id,
                    now=timezone.now(),
                    passcode_key_ids=[obj.key_id],
                )
            obj.delete()

    def delete_queryset(
        self, request: HttpRequest, queryset: QuerySet[SyncedSessionPasscode]
    ) -> None:
        del request
        with transaction.atomic():
            now = timezone.now()
            rows = list(queryset)
            for row in rows:
                sess = SyncedSession.objects.filter(pk=row.session_id).first()
                if row.is_active and sess is not None:
                    revoke_session_passcodes_in_tx(
                        slug=sess.slug,
                        key_id=row.key_id,
                    )
                else:
                    cancel_pending_inputs_in_tx(
                        row.session_id,
                        now=now,
                        passcode_key_ids=[row.key_id],
                    )
            SyncedSessionPasscode.objects.filter(
                pk__in=[r.pk for r in rows]
            ).delete()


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
    readonly_fields = (
        "redeemed_passcode_key_id",
        "redeemed_passcode_version",
        "updated_at",
    )

    def get_readonly_fields(
        self, request: HttpRequest, obj: SyncedSessionAccessScope | None = None
    ) -> tuple[str, ...]:
        del request
        if obj is not None and obj.pk is not None:
            return ("session", "user", *self.readonly_fields)
        return self.readonly_fields

    def save_model(
        self,
        request: HttpRequest,
        obj: SyncedSessionAccessScope,
        form: forms.ModelForm,
        change: bool,
    ) -> None:
        with transaction.atomic():
            was_perm_write = False
            if change and obj.pk is not None:
                was_perm_write = bool(
                    SyncedSessionAccessScope.objects.select_for_update()
                    .filter(pk=obj.pk)
                    .values_list("can_write_permanent", flat=True)
                    .first()
                )
            super().save_model(request, obj, form, change)
            if was_perm_write and not obj.can_write_permanent:
                has_active_write_code = bool(
                    obj.redeemed_passcode_key_id
                    and obj.redeemed_passcode_version is not None
                    and SyncedSessionPasscode.objects.filter(
                        session_id=obj.session_id,
                        key_id=obj.redeemed_passcode_key_id,
                        is_active=True,
                        scope=PASSCODE_SCOPE_WRITE,
                        version=obj.redeemed_passcode_version,
                    ).exists()
                )
                if not has_active_write_code:
                    cancel_pending_inputs_in_tx(
                        obj.session_id,
                        now=timezone.now(),
                        actor_user_id=obj.user_id,
                    )

    def delete_model(self, request: HttpRequest, obj: SyncedSessionAccessScope) -> None:
        del request
        with transaction.atomic():
            cancel_pending_inputs_in_tx(
                obj.session_id,
                now=timezone.now(),
                actor_user_id=obj.user_id,
            )
            obj.delete()

    def delete_queryset(
        self, request: HttpRequest, queryset: QuerySet[SyncedSessionAccessScope]
    ) -> None:
        del request
        with transaction.atomic():
            now = timezone.now()
            pairs = list(queryset.values_list("session_id", "user_id"))
            for session_id, user_id in pairs:
                cancel_pending_inputs_in_tx(
                    session_id,
                    now=now,
                    actor_user_id=user_id,
                )
            queryset.delete()


class SyncedSessionInputPolicyAdminForm(forms.ModelForm):
    class Meta:
        model = SyncedSessionInputPolicy
        fields = (
            "session",
            "input_enabled",
            "input_ttl_seconds",
            "max_pending_inputs",
        )

    def clean(self) -> dict[str, Any]:
        cleaned = super().clean()
        session = cleaned.get("session") or getattr(self.instance, "session", None)
        input_enabled = bool(cleaned.get("input_enabled"))
        ttl = cleaned.get("input_ttl_seconds")
        max_pending = cleaned.get("max_pending_inputs")

        if ttl is None or not (MIN_INPUT_TTL_SECONDS <= int(ttl) <= MAX_INPUT_TTL_SECONDS):
            self.add_error(
                "input_ttl_seconds",
                f"排队超时秒数必须在 {MIN_INPUT_TTL_SECONDS}..{MAX_INPUT_TTL_SECONDS} 之间。",
            )
        if max_pending is None or not (
            MIN_MAX_PENDING_INPUTS <= int(max_pending) <= MAX_MAX_PENDING_INPUTS
        ):
            self.add_error(
                "max_pending_inputs",
                f"最大活跃排队数必须在 {MIN_MAX_PENDING_INPUTS}..{MAX_MAX_PENDING_INPUTS} 之间。",
            )
        if input_enabled and session is not None:
            if not session.requires_passcode:
                raise ValidationError(
                    "公开会话禁止启用网页端远程输入，请先为会话设置授权码保护。"
                )
            if session.source_tool != "agy":
                raise ValidationError(
                    "仅支持对主来源为 agy 的会话启用网页端远程输入。"
                )
        return cleaned


@admin.register(SyncedSessionInputPolicy)
class SyncedSessionInputPolicyAdmin(_CreationFineGrainedPermissionMixin, admin.ModelAdmin):
    form = SyncedSessionInputPolicyAdminForm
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

    def get_readonly_fields(
        self, request: HttpRequest, obj: SyncedSessionInputPolicy | None = None
    ) -> tuple[str, ...]:
        del request
        if obj is not None and obj.pk is not None:
            return ("session", *self.readonly_fields)
        return self.readonly_fields

    def save_model(
        self,
        request: HttpRequest,
        obj: SyncedSessionInputPolicy,
        form: forms.ModelForm,
        change: bool,
    ) -> None:
        with transaction.atomic():
            super().save_model(request, obj, form, change)
            if not obj.input_enabled:
                cancel_pending_inputs_in_tx(obj.session_id, now=timezone.now())

    def delete_model(self, request: HttpRequest, obj: SyncedSessionInputPolicy) -> None:
        del request
        with transaction.atomic():
            cancel_pending_inputs_in_tx(obj.session_id, now=timezone.now())
            obj.delete()

    def delete_queryset(
        self, request: HttpRequest, queryset: QuerySet[SyncedSessionInputPolicy]
    ) -> None:
        del request
        with transaction.atomic():
            now = timezone.now()
            session_ids = list(queryset.values_list("session_id", flat=True))
            for session_id in session_ids:
                cancel_pending_inputs_in_tx(session_id, now=now)
            queryset.delete()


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
