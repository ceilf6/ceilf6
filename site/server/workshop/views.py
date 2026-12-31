"""HTTP views for `/api/workshop/*`."""

from __future__ import annotations

from django.http import HttpRequest, HttpResponse
from django.views.decorators.http import require_GET

from config.http import json_no_store
from workshop.ratelimit import consume_git_wrapped_rate_limit
from workshop.services import (
    GitWrappedError,
    get_git_wrapped_summary,
    is_git_wrapped_disabled,
    validate_username,
    validate_year,
)


@require_GET
def git_wrapped_view(request: HttpRequest) -> HttpResponse:
    """Return annual GitHub summary JSON for a public GitHub username."""
    if is_git_wrapped_disabled():
        return json_no_store(
            {
                "code": "service_unavailable",
                "message": "GitHub 年度总结服务暂时维护中，请稍后再试。",
            },
            status=503,
        )

    allowed, retry_after = consume_git_wrapped_rate_limit(request)
    if not allowed:
        response = json_no_store(
            {
                "code": "rate_limited",
                "message": "请求过于频繁，请稍后再试。",
                "retryAfter": retry_after,
            },
            status=429,
        )
        response["Retry-After"] = str(max(1, retry_after))
        return response

    try:
        username = validate_username(request.GET.get("username", ""))
        year = validate_year(request.GET.get("year"))
        payload = get_git_wrapped_summary(username, year)
    except GitWrappedError as exc:
        return json_no_store(
            {"code": exc.code, "message": exc.message}, status=exc.status
        )

    return json_no_store(payload, status=200)
