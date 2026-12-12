"""Server-side staff, crawler UA, same-origin, and external referrer hostname filters."""

from __future__ import annotations

import ipaddress
import logging
import re
from urllib.parse import urlsplit

from django.conf import settings
from django.http import HttpRequest

logger = logging.getLogger(__name__)

BOT_UA_RE = re.compile(
    r"bot|spider|crawl|slurp|headless|lighthouse|pagespeed|preview|"
    r"python-requests|curl|wget|httpclient|go-http-client|java/",
    re.IGNORECASE,
)
LDH_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
FORBIDDEN_REF_CHARS_RE = re.compile(r"[\s/:?#@\[\]\\]")
MAX_HOSTNAME_LENGTH = 253


def is_filtered_visitor(request: HttpRequest) -> bool:
    """Return True if the request should be silently ignored with HTTP 204."""
    user = getattr(request, "user", None)
    if (
        user is not None
        and getattr(user, "is_authenticated", False)
        and getattr(user, "is_staff", False)
    ):
        return True

    ua = str(request.META.get("HTTP_USER_AGENT", "") or "").strip()
    if not ua or BOT_UA_RE.search(ua) is not None:
        return True

    allowed_origins = frozenset(
        getattr(settings, "ANALYTICS_ALLOWED_ORIGINS", ())
    )
    if "HTTP_ORIGIN" in request.META:
        origin = str(request.META.get("HTTP_ORIGIN") or "").strip()
        if origin not in allowed_origins:
            return True

    if "HTTP_SEC_FETCH_SITE" in request.META:
        sec_fetch_site = str(
            request.META.get("HTTP_SEC_FETCH_SITE") or ""
        ).strip()
        if sec_fetch_site != "same-origin":
            return True

    return False


def _allowed_origin_hostnames() -> frozenset[str]:
    hosts: set[str] = set()
    for origin in getattr(settings, "ANALYTICS_ALLOWED_ORIGINS", ()):
        parsed = urlsplit(str(origin))
        if parsed.hostname:
            hosts.add(parsed.hostname.lower())
    return frozenset(hosts)


def normalize_referrer_host(raw_ref: str | None) -> str:
    """Canonicalize external referrer hostname to ASCII LDH or return `''` on invalid/self/IP input."""
    if raw_ref is None:
        return ""
    candidate = raw_ref.strip()
    if candidate.endswith("."):
        candidate = candidate[:-1]
    if not candidate:
        return ""
    if FORBIDDEN_REF_CHARS_RE.search(candidate) is not None:
        logger.warning(
            "Analytics referrer degraded to empty: wire contract requires bare hostname without URI delimiters (len=%d)",
            len(candidate),
        )
        return ""

    lowered = candidate.lower()
    try:
        ascii_host = lowered.encode("idna").decode("ascii").lower()
    except UnicodeError:
        return ""

    if (
        not ascii_host
        or len(ascii_host) > MAX_HOSTNAME_LENGTH
        or "." not in ascii_host
    ):
        return ""

    labels = ascii_host.split(".")
    if any(LDH_LABEL_RE.fullmatch(label) is None for label in labels):
        return ""

    # Reject IPv4 literals and numeric-only TLDs (e.g. 127.0.0.1 or 999.999.999.999)
    if labels[-1].isdigit():
        return ""
    try:
        ipaddress.ip_address(ascii_host)
        return ""
    except ValueError:
        pass

    if ascii_host in _allowed_origin_hostnames():
        return ""

    return ascii_host
