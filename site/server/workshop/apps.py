"""Django application config for `/api/workshop/*` utilities."""

from __future__ import annotations

from django.apps import AppConfig


class WorkshopConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "workshop"
    verbose_name = "数字工坊"
