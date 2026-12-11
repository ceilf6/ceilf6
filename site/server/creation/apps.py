"""AppConfig for creation module connecting auth login/logout cookie-cleanup signals."""

from __future__ import annotations

from typing import Any

from django.apps import AppConfig
from django.contrib.auth.signals import user_logged_in, user_logged_out


def _mark_clear_unlock_cookie(sender: Any, request: Any, **kwargs: Any) -> None:
    del sender, kwargs
    if request is not None:
        setattr(request, "_creation_clear_unlock_cookie", True)


class CreationConfig(AppConfig):
    default_auto_field = "django.db.models.BigAutoField"
    name = "creation"
    verbose_name = "研究创作 · 实时同步"

    def ready(self) -> None:
        user_logged_in.connect(
            _mark_clear_unlock_cookie,
            dispatch_uid="creation.clear_unlock_cookie_on_login",
        )
        user_logged_out.connect(
            _mark_clear_unlock_cookie,
            dispatch_uid="creation.clear_unlock_cookie_on_logout",
        )
