"""Data models for tokenSig user profiles and per-device usage snapshots."""

from __future__ import annotations

from django.conf import settings
from django.db import models

DEFAULT_TEMPLATE = "总计 tokens: {all} · 今日 {today}"
# Keep the historical field default literal stable so Django never emits an AlterField
# migration that triggers SQLite `_remake_table` (which drops `sqlite_sequence`).
# Application code always uses `DEFAULT_REDIRECT_URL`.
_MODEL_FIELD_DEFAULT_REDIRECT_URL = "https://www.wangjinghong.com/tokensig"
DEFAULT_REDIRECT_URL = "https://www.wangjinghong.com/workshop/tokensig"
UNIT_EN = "en"
UNIT_ZH = "zh"
UNIT_CHOICES = (
    (UNIT_EN, "K/M/B"),
    (UNIT_ZH, "万/亿"),
)


class TokenSigProfile(models.Model):
    """Per-user tokenSig configuration and write credential metadata.

    `user` uses `db_constraint=False` so adding this table never introduces a
    SQLite `NO ACTION` inbound foreign key against `accounts_user`, preserving
    code-only rollback compatibility (`verify-schema --allow-newer-migrations`).
    """

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        db_constraint=False,
        related_name="tokensig_profile",
        verbose_name="所属账号",
    )
    public_id = models.CharField(
        max_length=24,
        unique=True,
        db_index=True,
        verbose_name="公开标识",
    )
    write_token_hash = models.CharField(
        max_length=64,
        unique=True,
        db_index=True,
        verbose_name="上报密钥哈希",
    )
    write_token_prefix = models.CharField(
        max_length=24,
        blank=True,
        default="",
        verbose_name="密钥脱敏前缀",
    )
    template = models.CharField(
        max_length=200,
        default=DEFAULT_TEMPLATE,
        verbose_name="签名文案模板",
    )
    unit = models.CharField(
        max_length=8,
        choices=UNIT_CHOICES,
        default=UNIT_EN,
        verbose_name="数字单位",
    )
    icon_key = models.CharField(
        max_length=128,
        blank=True,
        default="",
        verbose_name="飞书图标 Key",
    )
    redirect_url = models.URLField(
        max_length=512,
        blank=True,
        default=_MODEL_FIELD_DEFAULT_REDIRECT_URL,
        verbose_name="点击跳转链接",
    )
    is_suspended = models.BooleanField(
        default=False,
        verbose_name="已停用",
    )
    archived_devices_json = models.TextField(
        default="{}",
        db_default="{}",
        verbose_name="已解绑设备历史高水位 JSON",
    )
    created_at = models.DateTimeField(auto_now_add=True, verbose_name="创建时间")
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("-created_at",)
        verbose_name = "tokenSig 配置"
        verbose_name_plural = "tokenSig 配置"

    def __str__(self) -> str:
        return f"{self.public_id} (user_id={self.user_id})"


class TokenSigDevice(models.Model):
    """Per-device token usage snapshot bucketed in Asia/Shanghai."""

    profile = models.ForeignKey(
        TokenSigProfile,
        on_delete=models.CASCADE,
        related_name="devices",
        verbose_name="所属配置",
    )
    device_id = models.CharField(max_length=64, verbose_name="设备标识")
    device_name = models.CharField(
        max_length=80,
        blank=True,
        default="",
        verbose_name="设备名称",
    )
    today_date = models.CharField(
        max_length=10,
        blank=True,
        default="",
        verbose_name="上报日期 (上海)",
    )
    recent_days_json = models.TextField(
        default="{}",
        verbose_name="近 7 日明细 JSON",
    )
    month_key = models.CharField(
        max_length=7,
        blank=True,
        default="",
        verbose_name="上报月份 (上海)",
    )
    month_tokens = models.PositiveBigIntegerField(
        default=0,
        verbose_name="当月 Tokens",
    )
    all_tokens = models.PositiveBigIntegerField(
        default=0,
        verbose_name="累计 Tokens",
    )
    by_tool_json = models.TextField(
        default="{}",
        verbose_name="各工具累计 JSON",
    )
    collected_at_ms = models.PositiveBigIntegerField(
        default=0,
        verbose_name="采集时间戳 (ms)",
    )
    updated_at = models.DateTimeField(auto_now=True, verbose_name="更新时间")

    class Meta:
        ordering = ("-updated_at", "device_id")
        verbose_name = "tokenSig 设备"
        verbose_name_plural = "tokenSig 设备"
        constraints = (
            models.UniqueConstraint(
                fields=("profile", "device_id"),
                name="tokensig_unique_profile_device",
            ),
        )

    def __str__(self) -> str:
        return f"{self.profile.public_id}:{self.device_id}"
