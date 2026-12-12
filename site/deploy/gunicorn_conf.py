"""Shared Gunicorn logging configuration installed at `/opt/wangjinghong/shared/gunicorn_conf.py`.

Suppresses Gunicorn access-log records exclusively for `/api/analytics/collect/` so client IP,
User-Agent, and page Referer are never persisted in journald access logs, while preserving full
access logging for all other business/auth/admin endpoints and all error/warning logs.
"""

from __future__ import annotations

from typing import Any

try:
    from gunicorn.glogging import Logger
except ImportError:  # pragma: no cover - fallback when imported outside gunicorn venv

    class Logger:  # type: ignore[no-redef]
        def access(
            self,
            resp: Any,
            req: Any,
            environ: dict[str, Any] | None,
            request_time: Any,
        ) -> None:
            return None


def is_analytics_collect_path(raw_path: str | None) -> bool:
    """Return True if `raw_path` targets `/api/analytics/collect` (with or without trailing slash)."""
    if not raw_path:
        return False
    cleaned = str(raw_path).split("?", 1)[0].rstrip("/")
    return cleaned == "/api/analytics/collect"


class PrivacySafeGunicornLogger(Logger):
    """Gunicorn logger omitting access log entries for the privacy-preserving analytics beacon."""

    def access(
        self, resp: Any, req: Any, environ: dict[str, Any] | None, request_time: Any
    ) -> None:
        path_info = ""
        if isinstance(environ, dict):
            path_info = str(
                environ.get("PATH_INFO") or environ.get("RAW_URI") or ""
            )
        if not path_info and req is not None:
            path_info = str(getattr(req, "path", "") or "")
        if is_analytics_collect_path(path_info):
            return
        super().access(resp, req, environ, request_time)


logger_class = PrivacySafeGunicornLogger
