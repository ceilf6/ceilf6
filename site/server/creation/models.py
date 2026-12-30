"""Database models for synced AI coding sessions, steps, tombstones, and access grants."""

from __future__ import annotations

import re
import secrets

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models

SESSION_SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")

STATE_RUNNING = "running"
STATE_IDLE = "idle"
STATE_ARCHIVED = "archived"
REPORTED_STATE_CHOICES = (
    (STATE_RUNNING, "运行中"),
    (STATE_IDLE, "空闲"),
    (STATE_ARCHIVED, "已归档"),
)

STEP_KIND_USER = "user"
STEP_KIND_ASSISTANT = "assistant"
STEP_KIND_SYSTEM = "system"
STEP_KIND_TOOL = "tool"
STEP_KIND_CHOICES = (
    (STEP_KIND_USER, "用户输入"),
    (STEP_KIND_ASSISTANT, "模型响应"),
    (STEP_KIND_SYSTEM, "系统事件"),
    (STEP_KIND_TOOL, "工具结果"),
)

STEP_STATUS_RUNNING = "running"
STEP_STATUS_DONE = "done"
STEP_STATUS_ERROR = "error"
STEP_STATUS_CHOICES = (
    (STEP_STATUS_RUNNING, "进行中"),
    (STEP_STATUS_DONE, "已完成"),
    (STEP_STATUS_ERROR, "错误"),
)

PASSCODE_SCOPE_READ = "read"
PASSCODE_SCOPE_WRITE = "write"
PASSCODE_SCOPE_CHOICES = (
    (PASSCODE_SCOPE_READ, "仅查看"),
    (PASSCODE_SCOPE_WRITE, "可查看与输入"),
)

INPUT_STATUS_QUEUED = "queued"
INPUT_STATUS_CLAIMED = "claimed"
INPUT_STATUS_RUNNING = "running"
INPUT_STATUS_COMPLETED = "completed"
INPUT_STATUS_FAILED = "failed"
INPUT_STATUS_CANCELLED = "cancelled"
INPUT_STATUS_EXPIRED = "expired"
INPUT_STATUS_CHOICES = (
    (INPUT_STATUS_QUEUED, "排队中"),
    (INPUT_STATUS_CLAIMED, "已认领"),
    (INPUT_STATUS_RUNNING, "执行中"),
    (INPUT_STATUS_COMPLETED, "已完成"),
    (INPUT_STATUS_FAILED, "执行失败"),
    (INPUT_STATUS_CANCELLED, "已撤回"),
    (INPUT_STATUS_EXPIRED, "已超时"),
)

INPUT_ACTOR_OWNER = "owner"
INPUT_ACTOR_ACCOUNT = "account"
INPUT_ACTOR_PASSCODE = "passcode"
INPUT_ACTOR_CHOICES = (
    (INPUT_ACTOR_OWNER, "站主"),
    (INPUT_ACTOR_ACCOUNT, "授权账号"),
    (INPUT_ACTOR_PASSCODE, "授权码访客"),
)


def generate_passcode_key_id() -> str:
    return secrets.token_hex(8)


def generate_input_id() -> str:
    return f"cinp_{secrets.token_hex(12)}"


def validate_session_slug(value: object) -> str:
    """Validate single-segment URL-safe lowercase slug (1..64 chars)."""
    if not isinstance(value, str) or not SESSION_SLUG_RE.fullmatch(value):
        raise ValidationError(
            "会话标识 slug 须为 1-64 位小写字母、数字或非首尾连字符（禁止 '/'、'.'、'_' 或空白字符）。",
            code="invalid_slug",
        )
    return value


def generate_session_generation() -> str:
    return secrets.token_hex(8)


def generate_session_auth_nonce() -> str:
    return secrets.token_hex(16)


class CreationSyncToken(models.Model):
    """Machine bearer token metadata for local read-only sync daemons."""

    name = models.CharField(max_length=80, verbose_name="令牌名称")
    token_hash = models.CharField(
        max_length=64,
        unique=True,
        db_index=True,
        verbose_name="令牌哈希 (SHA-256)",
    )
    token_prefix = models.CharField(
        max_length=24,
        blank=True,
        default="",
        verbose_name="脱敏前缀",
    )
    is_active = models.BooleanField(default=True, verbose_name="启用中")
    last_used_at = models.DateTimeField(
        null=True,
        blank=True,
        verbose_name="最近使用时间",
    )
    created_at = models.DateTimeField(auto_now_add=True, verbose_name="创建时间")

    class Meta:
        ordering = ("-created_at",)
        verbose_name = "研究同步令牌"
        verbose_name_plural = "研究同步令牌"

    def __str__(self) -> str:
        return f"{self.name} ({self.token_prefix})"


class SyncedSession(models.Model):
    """Synced AI coding session metadata and runtime heartbeat snapshot (fail-closed defaults)."""

    slug = models.CharField(
        max_length=64,
        unique=True,
        db_index=True,
        validators=[validate_session_slug],
        verbose_name="会话 Slug",
    )
    generation = models.CharField(
        max_length=16,
        default=generate_session_generation,
        editable=False,
        verbose_name="公开代次标识",
    )
    auth_nonce = models.CharField(
        max_length=32,
        default=generate_session_auth_nonce,
        editable=False,
        verbose_name="匿名凭据盐值",
    )
    title = models.CharField(max_length=160, verbose_name="会话标题")
    subtitle = models.CharField(
        max_length=240,
        blank=True,
        default="",
        verbose_name="副标题 / 摘要",
    )
    source_tool = models.CharField(max_length=24, verbose_name="来源工具")
    source_session_id = models.CharField(
        max_length=128,
        db_index=True,
        verbose_name="来源会话 ID",
    )
    workspace_label = models.CharField(
        max_length=160,
        blank=True,
        default="",
        verbose_name="脱敏工作区路径",
    )
    git_branch = models.CharField(
        max_length=120,
        blank=True,
        default="",
        verbose_name="Git 分支",
    )
    active_model = models.CharField(
        max_length=80,
        blank=True,
        default="",
        verbose_name="当前模型",
    )
    reported_state = models.CharField(
        max_length=16,
        choices=REPORTED_STATE_CHOICES,
        default=STATE_IDLE,
        verbose_name="上报运行态",
    )
    agent_count = models.PositiveIntegerField(default=0, verbose_name="活跃代理数")
    running_tasks_json = models.TextField(
        default="[]",
        verbose_name="后台任务快照 JSON",
    )
    omitted_task_count = models.PositiveIntegerField(
        default=0,
        verbose_name="已省略后台任务数",
    )
    runtime_updated_ns = models.PositiveBigIntegerField(
        default=0,
        verbose_name="运行态更新水位 (ns)",
    )
    step_count = models.PositiveIntegerField(default=0, verbose_name="步骤总数")
    max_step_index = models.IntegerField(default=-1, verbose_name="最大步骤下标")
    ack_step_index = models.IntegerField(default=-1, verbose_name="连续确认游标")
    max_source_updated_ns = models.PositiveBigIntegerField(
        default=0,
        verbose_name="步骤最大源时间戳 (ns)",
    )
    current_revision = models.PositiveBigIntegerField(
        default=0,
        verbose_name="当前单调修订号",
    )
    is_published = models.BooleanField(
        default=False,
        db_index=True,
        verbose_name="已发布",
    )
    is_listed = models.BooleanField(
        default=False,
        db_index=True,
        verbose_name="列表公开可见",
    )
    requires_passcode = models.BooleanField(
        default=True,
        verbose_name="需要授权码",
    )
    passcode_hash = models.CharField(
        max_length=256,
        blank=True,
        default="",
        verbose_name="授权码哈希",
    )
    passcode_version = models.PositiveIntegerField(
        default=1,
        verbose_name="授权码版本号",
    )
    sort_order = models.IntegerField(default=0, verbose_name="排序权重")
    last_heartbeat_at = models.DateTimeField(
        null=True,
        blank=True,
        verbose_name="最近心跳时间",
    )
    last_activity_at = models.DateTimeField(
        null=True,
        blank=True,
        verbose_name="最近步骤活动时间",
    )
    created_at = models.DateTimeField(auto_now_add=True, verbose_name="创建时间")
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("sort_order", "-last_activity_at", "-created_at")
        verbose_name = "同步研究会话"
        verbose_name_plural = "同步研究会话"

    def __str__(self) -> str:
        return f"{self.slug} ({self.source_tool}:{self.source_session_id})"


class SyncedSessionTombstone(models.Model):
    """Tombstone preventing deleted slugs from being silently re-created by stale sync daemons."""

    slug = models.CharField(
        max_length=64,
        unique=True,
        validators=[validate_session_slug],
        verbose_name="已删除会话 Slug",
    )
    deleted_at = models.DateTimeField(auto_now=True, verbose_name="删除时间")

    class Meta:
        ordering = ("-deleted_at",)
        verbose_name = "已删除会话墓碑"
        verbose_name_plural = "已删除会话墓碑"

    def __str__(self) -> str:
        return self.slug


class SyncedSessionStep(models.Model):
    """Individual conversation/reasoning/tool step within a synced session."""

    session = models.ForeignKey(
        SyncedSession,
        on_delete=models.CASCADE,
        related_name="steps",
        verbose_name="所属会话",
    )
    step_index = models.PositiveIntegerField(verbose_name="源步骤下标")
    revision = models.PositiveBigIntegerField(verbose_name="会话内修订号")
    source_updated_ns = models.PositiveBigIntegerField(
        default=0,
        verbose_name="源更新时间戳 (ns)",
    )
    payload_hash = models.CharField(
        max_length=64,
        verbose_name="规范化内容哈希",
    )
    kind = models.CharField(
        max_length=16,
        choices=STEP_KIND_CHOICES,
        verbose_name="步骤类型",
    )
    status = models.CharField(
        max_length=16,
        choices=STEP_STATUS_CHOICES,
        default=STEP_STATUS_DONE,
        verbose_name="步骤状态",
    )
    created_at_source = models.CharField(
        max_length=48,
        blank=True,
        default="",
        verbose_name="源创建时间",
    )
    model_name = models.CharField(
        max_length=80,
        blank=True,
        default="",
        verbose_name="模型名称",
    )
    thinking_text = models.TextField(
        blank=True,
        default="",
        verbose_name="推理思考文本",
    )
    tool_calls_json = models.TextField(
        default="[]",
        verbose_name="工具调用摘要 JSON",
    )
    content_md = models.TextField(
        blank=True,
        default="",
        verbose_name="脱敏正文 Markdown",
    )
    input_tokens = models.PositiveBigIntegerField(default=0, verbose_name="输入 Tokens")
    output_tokens = models.PositiveBigIntegerField(default=0, verbose_name="输出 Tokens")
    cache_read_tokens = models.PositiveBigIntegerField(
        default=0,
        verbose_name="缓存命中 Tokens",
    )
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("step_index",)
        verbose_name = "同步会话步骤"
        verbose_name_plural = "同步会话步骤"
        constraints = (
            models.UniqueConstraint(
                fields=("session", "step_index"),
                name="creation_unique_session_step_index",
            ),
            models.UniqueConstraint(
                fields=("session", "revision"),
                name="creation_unique_session_revision",
            ),
        )

    def __str__(self) -> str:
        return f"{self.session.slug}#{self.step_index} (rev={self.revision})"


class SyncedSessionAccess(models.Model):
    """Per-user access grant (permanent viewer grant or redeemed passcode version).

    `user` MUST set `db_constraint=False` so adding this table never introduces a
    SQLite `NO ACTION` inbound foreign key against `accounts_user`, preserving
    code-only rollback compatibility (`verify-schema --allow-newer-migrations`).
    """

    session = models.ForeignKey(
        SyncedSession,
        on_delete=models.CASCADE,
        related_name="access_grants",
        verbose_name="所属会话",
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="creation_session_grants",
        verbose_name="授权用户",
    )
    is_permanent = models.BooleanField(
        default=False,
        verbose_name="永久直读授权",
    )
    redeemed_passcode_version = models.PositiveIntegerField(
        null=True,
        blank=True,
        verbose_name="已兑现授权码版本",
    )
    note = models.CharField(
        max_length=160,
        blank=True,
        default="",
        verbose_name="备注",
    )
    created_at = models.DateTimeField(auto_now_add=True, verbose_name="创建时间")
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("-updated_at",)
        verbose_name = "会话访问授权"
        verbose_name_plural = "会话访问授权"
        constraints = (
            models.UniqueConstraint(
                fields=("session", "user"),
                name="creation_unique_session_user_access",
            ),
        )

    def __str__(self) -> str:
        mode = "permanent" if self.is_permanent else f"v{self.redeemed_passcode_version}"
        return f"{self.session.slug} -> user_id={self.user_id} ({mode})"


class SyncedSessionReport(models.Model):
    """Passcode-protected structured study report attached to a `SyncedSession`.

    `session` uses `db_constraint=False` so `PRAGMA foreign_key_list` emits zero
    inbound `NO ACTION` foreign keys against `creation_syncedsession`, keeping
    code-only rollbacks (`verify-schema --allow-newer-migrations`) 100% lossless.
    `is_deleted` and `delete_epoch` preserve monotonic revision & withdrawal CAS
    watermarks across `delete-report` and public/private mode transitions within
    the lifetime of a `SyncedSession` row.
    """

    session = models.OneToOneField(
        SyncedSession,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="study_report",
        verbose_name="所属会话",
    )
    session_generation = models.CharField(
        max_length=16,
        verbose_name="绑定会话代次",
    )
    report_revision = models.PositiveBigIntegerField(
        default=1,
        verbose_name="报告单调修订号",
    )
    delete_epoch = models.PositiveBigIntegerField(
        default=0,
        verbose_name="报告撤下代次",
    )
    is_deleted = models.BooleanField(
        default=False,
        verbose_name="已撤下墓碑态",
    )
    report_json = models.TextField(
        blank=True,
        default="",
        verbose_name="规范化报告 JSON",
    )
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("-updated_at",)
        verbose_name = "会话研究看板报告"
        verbose_name_plural = "会话研究看板报告"

    def __str__(self) -> str:
        state = "deleted" if self.is_deleted else "active"
        return (
            f"session_id={self.session_id} rev={self.report_revision} "
            f"epoch={self.delete_epoch} ({state})"
        )


class RandomSparkSyncState(models.Model):
    """Per-user monotonic watermark, list revision, and clear-all epoch coordinator.

    `user` uses `db_constraint=False` so `PRAGMA foreign_key_list` emits zero
    inbound `NO ACTION` foreign keys against `accounts_user`, keeping code-only
    rollbacks (`verify-schema --allow-newer-migrations`) 100% compatible.
    """

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="random_spark_sync_state",
        verbose_name="所属账号",
    )
    last_sort_ts_us = models.PositiveBigIntegerField(
        default=0,
        verbose_name="单调排序微秒水位",
    )
    list_revision = models.PositiveBigIntegerField(
        default=0,
        verbose_name="历史列表变更修订号",
    )
    clear_epoch = models.PositiveBigIntegerField(
        default=0,
        verbose_name="全量清空代次",
    )
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("-updated_at",)
        verbose_name = "随机灵感同步状态"
        verbose_name_plural = "随机灵感同步状态"

    def __str__(self) -> str:
        return (
            f"user_id={self.user_id} rev={self.list_revision} "
            f"epoch={self.clear_epoch} ts={self.last_sort_ts_us}"
        )


class RandomSparkRecord(models.Model):
    """Account-scoped unlimited inspiration history item with optimistic rev & delete tombstone."""

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="random_spark_records",
        verbose_name="所属账号",
    )
    entry_key = models.CharField(
        max_length=64,
        verbose_name="记录幂等键",
    )
    record_rev = models.PositiveBigIntegerField(
        default=1,
        verbose_name="服务端权威记录修订号",
    )
    is_deleted = models.BooleanField(
        default=False,
        verbose_name="已删除轻量墓碑",
    )
    prompt_text = models.TextField(
        blank=True,
        default="",
        verbose_name="最终提示词",
    )
    spark_text = models.TextField(
        blank=True,
        default="",
        verbose_name="原始灵感切片",
    )
    is_verbatim = models.BooleanField(
        default=False,
        verbose_name="手改原样保留标记",
    )
    tags_json = models.TextField(
        default="[]",
        verbose_name="激活标签快照 JSON",
    )
    source_id = models.CharField(
        max_length=24,
        blank=True,
        default="",
        verbose_name="来源标识",
    )
    source_label = models.CharField(
        max_length=64,
        blank=True,
        default="",
        verbose_name="来源名称",
    )
    source_detail = models.CharField(
        max_length=240,
        blank=True,
        default="",
        verbose_name="出处详情",
    )
    source_url = models.URLField(
        max_length=512,
        blank=True,
        default="",
        verbose_name="词条署名链接",
    )
    sort_ts_us = models.PositiveBigIntegerField(
        default=0,
        verbose_name="单调排序微秒戳",
    )
    created_at = models.DateTimeField(auto_now_add=True, verbose_name="创建时间")
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("-sort_ts_us", "-id")
        verbose_name = "随机灵感历史记录"
        verbose_name_plural = "随机灵感历史记录"
        constraints = (
            models.UniqueConstraint(
                fields=("user", "entry_key"),
                name="creation_unique_user_spark_entry",
            ),
        )
        indexes = (
            models.Index(
                fields=("user", "is_deleted", "-sort_ts_us", "-id"),
                name="creation_spark_active_sort_idx",
            ),
            models.Index(
                fields=("user", "-sort_ts_us", "-id"),
                name="creation_spark_all_sort_idx",
            ),
        )

    def __str__(self) -> str:
        state = "deleted" if self.is_deleted else "active"
        return f"user_id={self.user_id} key={self.entry_key} rev={self.record_rev} ({state})"


class RandomSparkCustomTag(models.Model):
    """Account-scoped persistent custom tag pool (decoupled from history snapshots)."""

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="random_spark_custom_tags",
        verbose_name="所属账号",
    )
    tag = models.CharField(
        max_length=64,
        verbose_name="自定义标签",
    )
    created_at = models.DateTimeField(auto_now_add=True, verbose_name="创建时间")

    class Meta:
        ordering = ("id",)
        verbose_name = "随机灵感常用标签"
        verbose_name_plural = "随机灵感常用标签"
        constraints = (
            models.UniqueConstraint(
                fields=("user", "tag"),
                name="creation_unique_user_spark_tag",
            ),
        )
        indexes = (
            models.Index(
                fields=("user", "id"),
                name="creation_spark_tag_user_idx",
            ),
        )

    def __str__(self) -> str:
        return f"user_id={self.user_id} tag={self.tag}"


class SyncedSessionPasscode(models.Model):
    """Per-session scoped passcode supporting multiple read/write passcodes with O(1) HMAC lookup.

    `session` uses `db_constraint=False` so adding this table never introduces an
    inbound SQLite `NO ACTION` FK against `creation_syncedsession`, preserving
    code-only rollback compatibility (`verify-schema --allow-newer-migrations`).
    """

    session = models.ForeignKey(
        SyncedSession,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="passcodes",
        verbose_name="所属会话",
    )
    key_id = models.CharField(
        max_length=16,
        unique=True,
        db_index=True,
        default=generate_passcode_key_id,
        editable=False,
        verbose_name="授权码标识",
    )
    label = models.CharField(
        max_length=80,
        blank=True,
        default="",
        verbose_name="内部备注",
    )
    scope = models.CharField(
        max_length=16,
        choices=PASSCODE_SCOPE_CHOICES,
        default=PASSCODE_SCOPE_READ,
        verbose_name="权限级别",
    )
    lookup_hmac = models.CharField(
        max_length=64,
        db_index=True,
        verbose_name="O(1) 路由摘要",
    )
    passcode_hash = models.CharField(
        max_length=256,
        verbose_name="授权码哈希",
    )
    version = models.PositiveIntegerField(
        default=1,
        verbose_name="单码版本号",
    )
    is_active = models.BooleanField(
        default=True,
        db_index=True,
        verbose_name="启用中",
    )
    last_used_at = models.DateTimeField(
        null=True,
        blank=True,
        verbose_name="最近使用时间",
    )
    created_at = models.DateTimeField(auto_now_add=True, verbose_name="创建时间")
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("id",)
        verbose_name = "会话分级授权码"
        verbose_name_plural = "会话分级授权码"
        indexes = (
            models.Index(
                fields=("session", "is_active", "lookup_hmac"),
                name="creation_pc_sess_act_hmac_idx",
            ),
            models.Index(
                fields=("session", "is_active", "id"),
                name="creation_pc_sess_act_id_idx",
            ),
        )

    def __str__(self) -> str:
        state = "active" if self.is_active else "revoked"
        return f"session_id={self.session_id} {self.key_id} ({self.scope}, v{self.version}, {state})"


class SyncedSessionAccessScope(models.Model):
    """Per-user write scope and multi-passcode binding extending `SyncedSessionAccess`.

    Uses `db_constraint=False` on both foreign keys to keep code-only rollbacks lossless.
    """

    session = models.ForeignKey(
        SyncedSession,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="access_scopes",
        verbose_name="所属会话",
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="creation_session_access_scopes",
        verbose_name="授权用户",
    )
    can_write_permanent = models.BooleanField(
        default=False,
        verbose_name="永久远程输入权",
    )
    redeemed_passcode_key_id = models.CharField(
        max_length=16,
        blank=True,
        default="",
        verbose_name="已兑现多码标识",
    )
    redeemed_passcode_version = models.PositiveIntegerField(
        null=True,
        blank=True,
        verbose_name="已兑现多码版本",
    )
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("-updated_at",)
        verbose_name = "账号会话输入权限"
        verbose_name_plural = "账号会话输入权限"
        constraints = (
            models.UniqueConstraint(
                fields=("session", "user"),
                name="creation_unique_session_user_scope",
            ),
        )

    def __str__(self) -> str:
        return (
            f"session_id={self.session_id} user_id={self.user_id} "
            f"perm_write={self.can_write_permanent} key={self.redeemed_passcode_key_id or '-'}"
        )


class SyncedSessionInputPolicy(models.Model):
    """Per-session remote web input policy and local input worker heartbeat state.

    `session` uses `db_constraint=False` to preserve code-only rollback compatibility.
    """

    session = models.OneToOneField(
        SyncedSession,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="input_policy",
        verbose_name="所属会话",
    )
    input_enabled = models.BooleanField(
        default=False,
        verbose_name="启用网页远程输入",
    )
    input_ttl_seconds = models.PositiveIntegerField(
        default=600,
        verbose_name="排队超时秒数",
    )
    max_pending_inputs = models.PositiveSmallIntegerField(
        default=5,
        verbose_name="最大活跃排队数",
    )
    last_input_poll_at = models.DateTimeField(
        null=True,
        blank=True,
        verbose_name="本机输入通道最近心跳",
    )
    last_worker_busy = models.BooleanField(
        default=False,
        verbose_name="本机执行器忙碌态",
    )
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("-updated_at",)
        verbose_name = "会话远程输入策略"
        verbose_name_plural = "会话远程输入策略"

    def __str__(self) -> str:
        return f"session_id={self.session_id} enabled={self.input_enabled}"


class SyncedSessionInput(models.Model):
    """Queued/dispatched web remote input command and audit record.

    Uses `db_constraint=False` on all foreign keys to preserve code-only rollback compatibility.
    """

    input_id = models.CharField(
        max_length=32,
        unique=True,
        db_index=True,
        default=generate_input_id,
        editable=False,
        verbose_name="输入任务 ID",
    )
    session = models.ForeignKey(
        SyncedSession,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="remote_inputs",
        verbose_name="所属会话",
    )
    session_generation = models.CharField(
        max_length=16,
        verbose_name="绑定会话代次",
    )
    client_request_id = models.CharField(
        max_length=64,
        verbose_name="客户端幂等键",
    )
    content = models.TextField(verbose_name="输入正文（终态擦除为脱敏预览）")
    content_sha256 = models.CharField(
        max_length=64,
        verbose_name="原始正文 SHA-256",
    )
    content_preview = models.TextField(
        blank=True,
        default="",
        verbose_name="脱敏展示文本",
    )
    base_step_index = models.IntegerField(
        default=-1,
        verbose_name="基线步骤下标",
    )
    status = models.CharField(
        max_length=16,
        choices=INPUT_STATUS_CHOICES,
        default=INPUT_STATUS_QUEUED,
        db_index=True,
        verbose_name="任务状态",
    )
    actor_type = models.CharField(
        max_length=16,
        choices=INPUT_ACTOR_CHOICES,
        verbose_name="提交者类型",
    )
    actor_user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        db_constraint=False,
        related_name="creation_remote_inputs",
        verbose_name="提交账号",
    )
    actor_passcode_key_id = models.CharField(
        max_length=16,
        blank=True,
        default="",
        verbose_name="依赖写权限多码标识",
    )
    actor_label = models.CharField(
        max_length=80,
        blank=True,
        default="",
        verbose_name="内部审计标签",
    )
    client_ip_hash = models.CharField(
        max_length=32,
        blank=True,
        default="",
        verbose_name="脱敏来源哈希",
    )
    claim_token = models.CharField(
        max_length=32,
        blank=True,
        default="",
        verbose_name="本机租约令牌",
    )
    worker_id = models.CharField(
        max_length=64,
        blank=True,
        default="",
        verbose_name="本机执行器标识",
    )
    dispatched_step_index = models.IntegerField(
        null=True,
        blank=True,
        verbose_name="远端映射用户步骤下标",
    )
    error_code = models.CharField(
        max_length=48,
        blank=True,
        default="",
        verbose_name="错误码",
    )
    error_message = models.CharField(
        max_length=240,
        blank=True,
        default="",
        verbose_name="脱敏错误提示",
    )
    expires_at = models.DateTimeField(
        db_index=True,
        verbose_name="排队超时截止时间",
    )
    lease_expires_at = models.DateTimeField(
        null=True,
        blank=True,
        verbose_name="认领/运行租约截止时间",
    )
    created_at = models.DateTimeField(auto_now_add=True, verbose_name="创建时间")
    claimed_at = models.DateTimeField(null=True, blank=True, verbose_name="认领时间")
    dispatched_at = models.DateTimeField(null=True, blank=True, verbose_name="启动时间")
    finished_at = models.DateTimeField(null=True, blank=True, verbose_name="结束时间")
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("id",)
        verbose_name = "会话远程输入任务"
        verbose_name_plural = "会话远程输入任务"
        constraints = (
            models.UniqueConstraint(
                fields=("session", "client_request_id"),
                name="creation_unique_session_input_req",
            ),
        )
        indexes = (
            models.Index(
                fields=("session", "status", "id"),
                name="creation_input_sess_st_id_idx",
            ),
            models.Index(
                fields=("session", "-id"),
                name="creation_input_sess_desc_idx",
            ),
        )

    def __str__(self) -> str:
        return f"{self.input_id} (session_id={self.session_id}, {self.status})"


