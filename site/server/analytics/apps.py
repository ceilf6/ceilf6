"""AppConfig and manifest startup checks for privacy-preserving page UV/PV analytics."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from django.apps import AppConfig
from django.core.checks import CheckMessage, Error, register
from django.core.exceptions import ImproperlyConfigured


def check_analytics_content_manifest(
    app_configs: Sequence[AppConfig] | None,
    **kwargs: Any,
) -> list[CheckMessage]:
    """Verify `analytics/content_manifest.json` is loadable and has non-empty notes on `manage.py check`."""
    del app_configs, kwargs
    from analytics.paths import load_analytics_content_manifest

    try:
        notes, _ = load_analytics_content_manifest()
    except ImproperlyConfigured as exc:
        return [
            Error(
                str(exc),
                hint="Run `node site/scripts/update-note-slugs.mjs` to regenerate `analytics/content_manifest.json`.",
                id="analytics.E001",
            )
        ]
    if not notes:
        return [
            Error(
                "Analytics content manifest `analytics/content_manifest.json` contains no blog notes.",
                hint="Ensure `site/content/notes/*.md` has notes and run `node site/scripts/update-note-slugs.mjs`.",
                id="analytics.E002",
            )
        ]
    return []


class AnalyticsConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "analytics"
    verbose_name = "访问统计"

    def ready(self) -> None:
        register(check_analytics_content_manifest)
