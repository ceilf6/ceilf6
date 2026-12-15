"""Staff-only Django Admin dashboard view for privacy-preserving page analytics."""

from __future__ import annotations

from typing import Any
from urllib.parse import urlencode

from django.contrib.admin import AdminSite
from django.http import (
    HttpRequest,
    HttpResponse,
    HttpResponseBadRequest,
    HttpResponseNotAllowed,
)
from django.shortcuts import render

from analytics.paths import SITEWIDE_ROLLUP_PATH, UNLISTED_ROLLUP_PATH
from analytics.stats import (
    StatsQueryValidationError,
    build_analytics_report,
    validate_date_range,
    validate_selected_path,
    validate_unlisted_page,
)


def _build_query_href(
    *,
    range_key: str,
    start_iso: str,
    end_iso: str,
    selected_path: str,
    unlisted_page: int = 1,
    explicit_unlisted_page: bool = False,
) -> str:
    params: dict[str, str] = {"range": range_key}
    if range_key == "custom":
        params["start"] = start_iso
        params["end"] = end_iso
    if selected_path and selected_path != SITEWIDE_ROLLUP_PATH:
        params["path"] = selected_path
    if unlisted_page > 1 or explicit_unlisted_page:
        params["unlisted_page"] = str(unlisted_page)
    return f"?{urlencode(params)}"


def analytics_dashboard_view(
    request: HttpRequest, *, admin_site: AdminSite
) -> HttpResponse:
    """Render the page UV/PV analytics report for staff administrators."""
    if request.method not in {"GET", "HEAD"}:
        return HttpResponseNotAllowed(["GET", "HEAD"])

    try:
        range_key, start, end = validate_date_range(
            range_key=request.GET.get("range"),
            start_raw=request.GET.get("start"),
            end_raw=request.GET.get("end"),
        )
        selected_path = validate_selected_path(request.GET.get("path"))
        unlisted_page = validate_unlisted_page(request.GET.get("unlisted_page"))
    except StatsQueryValidationError as exc:
        return HttpResponseBadRequest(
            f"Invalid analytics query parameter: {exc}",
            content_type="text/plain; charset=utf-8",
        )

    report = build_analytics_report(
        start=start,
        end=end,
        selected_path=selected_path,
        unlisted_page=unlisted_page,
        range_key=range_key,
    )

    start_iso = report.start.isoformat()
    end_iso = report.end.isoformat()
    trend_start_iso = report.trend_start.isoformat()
    trend_span_days = (report.end - report.trend_start).days + 1
    custom_form_start_iso = trend_start_iso

    preset_links = [
        (
            "today",
            "今天",
            _build_query_href(
                range_key="today",
                start_iso=start_iso,
                end_iso=end_iso,
                selected_path=report.selected_path,
            ),
        ),
        (
            "7d",
            "近 7 天",
            _build_query_href(
                range_key="7d",
                start_iso=start_iso,
                end_iso=end_iso,
                selected_path=report.selected_path,
            ),
        ),
        (
            "30d",
            "近 30 天",
            _build_query_href(
                range_key="30d",
                start_iso=start_iso,
                end_iso=end_iso,
                selected_path=report.selected_path,
            ),
        ),
        (
            "all",
            "历史总计",
            _build_query_href(
                range_key="all",
                start_iso=start_iso,
                end_iso=end_iso,
                selected_path=report.selected_path,
            ),
        ),
    ]

    page_rows_display = [
        {
            "row": row,
            "trend_href": _build_query_href(
                range_key=report.range_key,
                start_iso=start_iso,
                end_iso=end_iso,
                selected_path=row.path,
            ),
        }
        for row in report.page_rows
    ]

    unlisted_trend_href = _build_query_href(
        range_key=report.range_key,
        start_iso=start_iso,
        end_iso=end_iso,
        selected_path=UNLISTED_ROLLUP_PATH,
    )
    sitewide_trend_href = _build_query_href(
        range_key=report.range_key,
        start_iso=start_iso,
        end_iso=end_iso,
        selected_path=SITEWIDE_ROLLUP_PATH,
    )
    unlisted_prev_href = (
        _build_query_href(
            range_key=report.range_key,
            start_iso=start_iso,
            end_iso=end_iso,
            selected_path=report.selected_path,
            unlisted_page=report.unlisted.page - 1,
            explicit_unlisted_page=True,
        )
        if report.unlisted.page > 1
        else None
    )
    unlisted_next_href = (
        _build_query_href(
            range_key=report.range_key,
            start_iso=start_iso,
            end_iso=end_iso,
            selected_path=report.selected_path,
            unlisted_page=report.unlisted.page + 1,
        )
        if report.unlisted.page < report.unlisted.total_pages
        else None
    )

    context: dict[str, Any] = {
        **admin_site.each_context(request),
        "title": "页面访问统计（UV / PV）",
        "report": report,
        "start_iso": start_iso,
        "end_iso": end_iso,
        "trend_start_iso": trend_start_iso,
        "trend_span_days": trend_span_days,
        "custom_form_start_iso": custom_form_start_iso,
        "span_days": (report.end - report.start).days + 1,
        "preset_links": preset_links,
        "page_rows_display": page_rows_display,
        "sitewide_path_const": SITEWIDE_ROLLUP_PATH,
        "unlisted_path_const": UNLISTED_ROLLUP_PATH,
        "sitewide_trend_href": sitewide_trend_href,
        "unlisted_trend_href": unlisted_trend_href,
        "unlisted_prev_href": unlisted_prev_href,
        "unlisted_next_href": unlisted_next_href,
        "unlisted_default_open": request.GET.get("unlisted_page") is not None,
    }
    return render(request, "admin/analytics/dashboard.html", context)
