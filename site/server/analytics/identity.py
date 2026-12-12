"""Anonymous visitor UUID validation and server-side HMAC-SHA256 hashing."""

from __future__ import annotations

import hashlib
import hmac
import re

from django.conf import settings

CANONICAL_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def parse_visitor_uuid(raw_vid: object) -> str | None:
    """Validate canonical 36-char hyphenated UUID and normalize to lowercase hex."""
    if not isinstance(raw_vid, str):
        return None
    if not CANONICAL_UUID_RE.fullmatch(raw_vid):
        return None
    return raw_vid.lower()


def compute_visitor_key(vid: str, *, salt: str | None = None) -> str:
    """Derive non-reversible 32-hex-char visitor key via HMAC-SHA256(salt, canonical_vid)."""
    canonical = parse_visitor_uuid(vid)
    if canonical is None:
        raise ValueError(f"Invalid visitor UUID: {vid!r}")
    effective_salt = (
        settings.ANALYTICS_VISITOR_SALT if salt is None else salt
    )
    return hmac.new(
        effective_salt.encode("utf-8"),
        canonical.encode("ascii"),
        hashlib.sha256,
    ).hexdigest()[:32]
