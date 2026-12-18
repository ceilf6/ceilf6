"""HTTP middleware enforcing private no-store cache headers on dynamic routes."""

from __future__ import annotations

from collections.abc import Callable

from django.conf import settings
from django.http import HttpRequest, HttpResponseBase
from django.utils.cache import patch_vary_headers

NO_STORE_CACHE_CONTROL = "private, no-store, no-cache, must-revalidate"


def is_dynamic_route(path_info: str) -> bool:
    """Return True for auth, API, and admin paths that must never be CDN-cached."""
    admin_prefix = f"/{settings.DJANGO_ADMIN_PATH.strip('/')}"
    for prefix in ("/accounts", "/api", admin_prefix):
        if path_info == prefix or path_info.startswith(f"{prefix}/"):
            return True
    return False


def _has_strict_private_cache_control(raw_header: str) -> bool:
    directives = {
        part.split("=", 1)[0].strip().lower()
        for part in raw_header.split(",")
        if part.strip()
    }
    return "private" in directives and "public" not in directives


class DynamicRouteNoStoreMiddleware:
    """Ensure /accounts/*, /api/*, and admin responses bypass shared/CDN caches."""

    def __init__(
        self, get_response: Callable[[HttpRequest], HttpResponseBase]
    ) -> None:
        self.get_response = get_response

    def __call__(self, request: HttpRequest) -> HttpResponseBase:
        response = self.get_response(request)
        if is_dynamic_route(request.path_info):
            preserve_private = (
                getattr(response, "_preserve_private_cache_control", False) is True
                and response.status_code in (200, 304)
                and _has_strict_private_cache_control(
                    response.get("Cache-Control", "")
                )
            )
            if not preserve_private:
                response["Cache-Control"] = NO_STORE_CACHE_CONTROL
                patch_vary_headers(response, ("Cookie",))
        return response
