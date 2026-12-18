"""Runtime capability checks for comment image uploads and guest permissions."""

from __future__ import annotations

from pathlib import Path

from django.conf import settings


def is_comment_images_enabled() -> bool:
    """Return True when comment image support is enabled and not hot-disabled."""
    if not bool(getattr(settings, "COMMENT_IMAGES_ENABLED", True)):
        return False
    disable_file = getattr(settings, "COMMENT_IMAGES_DISABLE_FILE", None)
    if disable_file:
        try:
            if Path(disable_file).exists():
                return False
        except OSError:
            return False
    return True


def is_guest_comment_images_allowed() -> bool:
    """Return True when unauthenticated visitors may upload and attach comment images."""
    return (
        bool(getattr(settings, "ALLOW_GUEST_COMMENTS", False))
        and bool(getattr(settings, "ALLOW_GUEST_COMMENT_IMAGES", True))
        and is_comment_images_enabled()
    )
