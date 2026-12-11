"""Creation kill-switch middleware (pre-CSRF) and unlock cookie cleanup middleware (post-auth)."""

from __future__ import annotations

from collections.abc import Callable

from django.http import HttpRequest, HttpResponseBase

from config.http import json_no_store
from creation.services import (
    UNLOCK_COOKIE_NAME,
    delete_unlock_cookie,
    is_creation_disabled,
)


def _is_creation_api_path(path_info: str) -> bool:
    return path_info == "/api/creation" or path_info.startswith("/api/creation/")


class CreationKillSwitchMiddleware:
    """Return uniform 503 JSON for all `/api/creation/*` requests when disabled (runs before CSRF)."""

    def __init__(
        self, get_response: Callable[[HttpRequest], HttpResponseBase]
    ) -> None:
        self.get_response = get_response

    def __call__(self, request: HttpRequest) -> HttpResponseBase:
        if _is_creation_api_path(request.path_info) and is_creation_disabled():
            return json_no_store(
                {
                    "error": "service_unavailable",
                    "message": "研究创作实时同步服务维护中，请稍后再试。",
                },
                status=503,
            )
        return self.get_response(request)


class CreationUnlockCookieMiddleware:
    """Purge `wjh_creation_unlock` on login/logout responses and authenticated `/api/creation/*` calls."""

    def __init__(
        self, get_response: Callable[[HttpRequest], HttpResponseBase]
    ) -> None:
        self.get_response = get_response

    def __call__(self, request: HttpRequest) -> HttpResponseBase:
        response = self.get_response(request)
        should_clear = bool(getattr(request, "_creation_clear_unlock_cookie", False))
        if not should_clear and _is_creation_api_path(request.path_info):
            user = getattr(request, "user", None)
            if (
                user is not None
                and getattr(user, "is_authenticated", False)
                and UNLOCK_COOKIE_NAME in request.COOKIES
            ):
                should_clear = True
        if should_clear:
            delete_unlock_cookie(response)
        return response
