"""Core operational endpoints for site/server."""

from __future__ import annotations

import logging

from django.db import DatabaseError, connection
from django.http import (
    HttpRequest,
    HttpResponse,
    HttpResponseServerError,
    JsonResponse,
)
from django.template import Context, engines
from django.utils.cache import patch_vary_headers
from django.views.decorators.csrf import csrf_exempt

from accounts.context_processors import resolve_site_theme
from config.middleware import NO_STORE_CACHE_CONTROL

logger = logging.getLogger(__name__)

ALLOWED_HEALTH_METHODS = ("GET", "HEAD")


def _json_no_store(payload: dict[str, str], *, status: int) -> JsonResponse:
    response = JsonResponse(payload, status=status)
    response["Cache-Control"] = NO_STORE_CACHE_CONTROL
    return response


@csrf_exempt
def health_check(request: HttpRequest) -> HttpResponse:
    """Database liveness/readiness probe for local dev, Nginx, and smoke checks."""
    if request.method not in ALLOWED_HEALTH_METHODS:
        response = _json_no_store(
            {
                "code": "method_not_allowed",
                "message": "Method not allowed.",
            },
            status=405,
        )
        response["Allow"] = ", ".join(ALLOWED_HEALTH_METHODS)
        return response

    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            row = cursor.fetchone()
        if row != (1,):
            raise DatabaseError("Unexpected SELECT 1 result from database")
    except DatabaseError:
        logger.exception("Database connectivity probe failed")
        try:
            connection.close()
        except DatabaseError:
            logger.warning("Closing broken database connection failed")
        return _json_no_store({"status": "unavailable"}, status=503)

    return _json_no_store({"status": "ok"}, status=200)


def server_error_view(
    request: HttpRequest, template_name: str = "500.html"
) -> HttpResponse:
    """Render zero-DB 500 HTML page honoring whitelisted `wjh_theme` cookie."""
    theme = resolve_site_theme(request)
    try:
        tpl = engines["django"].engine.get_template(template_name)
        body = tpl.render(Context({"site_theme": theme}))
    except Exception:
        logger.exception(
            "Rendering %s failed; falling back to minimal themed 500 HTML",
            template_name,
        )
        body = (
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
            '<link rel="icon" href="/favicon.ico" sizes="32x32">'
            f'<link rel="icon" id="favicon" type="image/svg+xml" sizes="any" href="/favicon-{theme}.svg">'
            "<title>500 · 服务暂时异常</title></head>"
            "<body><h1>500 · 服务暂时异常</h1></body></html>"
        )
    response = HttpResponseServerError(
        body, content_type="text/html; charset=utf-8"
    )
    response["Cache-Control"] = NO_STORE_CACHE_CONTROL
    patch_vary_headers(response, ("Cookie",))
    return response
