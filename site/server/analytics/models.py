"""Database models for raw page visits, daily rollups, manifest history, and retention state."""

from __future__ import annotations

from django.db import models
from django.db.models import Q


class PageVisit(models.Model):
    """Raw daily deduplicated page visit row (`day × path × visitor_key`)."""

    day = models.DateField("访问日期")
    path = models.CharField("规范路径", max_length=255)
    visitor_key = models.CharField("访客散列标识", max_length=32)
    views = models.PositiveIntegerField("当日浏览次数", default=1)
    first_seen = models.DateTimeField("当日首次访问")
    last_seen = models.DateTimeField("当日最近访问")
    referrer_host = models.CharField(
        "外部来源域名",
        max_length=253,
        blank=True,
        default="",
    )

    class Meta:
        db_table = "analytics_pagevisit"
        verbose_name = "页面访问明细"
        verbose_name_plural = "页面访问明细"
        indexes = [
            models.Index(
                fields=["day", "path"],
                name="analytics_pv_day_path_idx",
            ),
            models.Index(
                fields=["day", "visitor_key"],
                name="analytics_pv_day_visitor_idx",
            ),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=["day", "path", "visitor_key"],
                name="analytics_pagevisit_day_path_visitor_uniq",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.day} {self.path} ({self.visitor_key[:8]}… x{self.views})"


class DailyPageStat(models.Model):
    """Permanent daily aggregated UV/PV stat (`*` for sitewide, `/blog/*unlisted` for unlisted)."""

    day = models.DateField("统计日期")
    path = models.CharField("规范路径或特殊汇总键", max_length=255)
    uv = models.PositiveIntegerField("当日去重访客数")
    pv = models.PositiveIntegerField("当日浏览次数")

    class Meta:
        db_table = "analytics_dailypagestat"
        verbose_name = "每日页面统计"
        verbose_name_plural = "每日页面统计"
        constraints = [
            models.UniqueConstraint(
                fields=["day", "path"],
                name="analytics_dailypagestat_day_path_uniq",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.day} {self.path}: uv={self.uv}, pv={self.pv}"


class RollupDay(models.Model):
    """Completion marker written atomically in the same transaction as a day's DailyPageStat rows."""

    day = models.DateField("已汇总日期", unique=True)
    completed_at = models.DateTimeField("汇总完成时间")
    page_rows = models.PositiveIntegerField("汇总写入行数")
    manifest_digest = models.CharField("清单摘要 SHA-256", max_length=64)

    class Meta:
        db_table = "analytics_rollupday"
        verbose_name = "每日汇总标记"
        verbose_name_plural = "每日汇总标记"

    def __str__(self) -> str:
        return f"RollupDay({self.day}, rows={self.page_rows})"


class Manifest(models.Model):
    """Deduplicated historical manifest snapshot keyed by SHA-256 digest."""

    digest = models.CharField(
        "清单摘要 SHA-256",
        max_length=64,
        primary_key=True,
    )
    slugs = models.TextField("排序清单 JSON")
    first_seen = models.DateTimeField("首次记录时间")

    class Meta:
        db_table = "analytics_manifest"
        verbose_name = "历史清单快照"
        verbose_name_plural = "历史清单快照"

    def __str__(self) -> str:
        return f"Manifest({self.digest[:12]}…)"


class State(models.Model):
    """Singleton state tracking `raw_floor` (`day < raw_floor` rolled up & purged; `day >= raw_floor` intact)."""

    id = models.PositiveSmallIntegerField(primary_key=True, default=1)
    raw_floor = models.DateField(
        "原始数据保留下界",
        null=True,
        blank=True,
    )

    class Meta:
        db_table = "analytics_state"
        verbose_name = "统计保留水位"
        verbose_name_plural = "统计保留水位"
        constraints = [
            models.CheckConstraint(
                condition=Q(id=1),
                name="analytics_state_singleton_id_chk",
            ),
        ]

    def __str__(self) -> str:
        return f"AnalyticsState(raw_floor={self.raw_floor})"
