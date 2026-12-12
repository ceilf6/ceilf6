"""Isomorphic path normalization, route whitelist, and listed/unlisted dynamic path classification."""

from __future__ import annotations

from collections.abc import Collection
import re
from typing import Literal

from django.apps import apps

from comments.slugs import get_valid_note_slugs

SESSION_SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")

CREATION_COMMENT_SLUG_PREFIX = "creation-"
MAX_CREATION_STEM_LENGTH = 120 - len(CREATION_COMMENT_SLUG_PREFIX)
RESERVED_CREATION_SLUGS = frozenset({"online"})

STATIC_WHITELIST_PATHS: frozenset[str] = frozenset(
    {
        "/",
        "/awards",
        "/awards/viewer",
        "/blog",
        "/vlog",
        "/workshop",
        "/workshop/tokensig",
        "/creation",
        "/creation/online",
    }
)

SITEWIDE_ROLLUP_PATH = "*"
UNLISTED_ROLLUP_PATH = "/blog/*unlisted"

NOTE_PATH_RE = re.compile(r"^/blog/([-a-zA-Z0-9_]{1,120})$")
CREATION_WORK_PATH_RE = re.compile(r"^/creation/([a-z0-9]+(?:-[a-z0-9]+)*)$")
CREATION_ONLINE_PATH_RE = re.compile(r"^/creation/online/([^/]+)$")

PathKind = Literal["static", "listed", "unlisted"]


def normalize_path(raw_path: str) -> str:
    """Strip query/hash and trailing slash (except root), lowercase static segments, preserve slug case."""
    if not isinstance(raw_path, str):
        return ""
    stripped = raw_path.split("#", 1)[0].split("?", 1)[0]
    if not stripped.startswith("/"):
        return ""
    cleaned = re.sub(r"/+$", "", stripped) or "/"
    if cleaned == "/":
        return "/"

    segments = cleaned[1:].split("/")
    first = segments[0].lower()
    if len(segments) == 1:
        return f"/{first}"
    if len(segments) == 2:
        second = segments[1]
        if first == "blog":
            return f"/blog/{second}"
        if first == "creation":
            if second.lower() == "online":
                return "/creation/online"
            return f"/creation/{second}"
        return f"/{first}/{second.lower()}"
    if len(segments) == 3 and first == "creation" and segments[1].lower() == "online":
        return f"/creation/online/{segments[2]}"
    return "/" + "/".join(seg.lower() for seg in segments)


def get_listed_dynamic_paths(
    *,
    valid_note_slugs: Collection[str] | None = None,
    using: str = "default",
) -> frozenset[str]:
    """Return all currently listed dynamic content paths across notes, creation works, and synced sessions."""
    slugs = (
        frozenset(valid_note_slugs)
        if valid_note_slugs is not None
        else get_valid_note_slugs()
    )
    paths: set[str] = set()
    for slug in slugs:
        paths.add(f"/blog/{slug}")
        if slug.startswith(CREATION_COMMENT_SLUG_PREFIX):
            stem = slug[len(CREATION_COMMENT_SLUG_PREFIX) :]
            if (
                stem
                and len(stem) <= MAX_CREATION_STEM_LENGTH
                and stem not in RESERVED_CREATION_SLUGS
                and CREATION_WORK_PATH_RE.fullmatch(f"/creation/{stem}")
            ):
                paths.add(f"/creation/{stem}")

    if apps.is_installed("creation"):
        synced_session_model = apps.get_model("creation", "SyncedSession")
        for session_slug in synced_session_model.objects.using(
            using
        ).values_list("slug", flat=True):
            if SESSION_SLUG_RE.fullmatch(session_slug):
                paths.add(f"/creation/online/{session_slug}")
    return frozenset(paths)


def classify_trackable_path(
    normalized_path: str,
    *,
    valid_note_slugs: Collection[str] | None = None,
    using: str = "default",
) -> PathKind | None:
    """Classify a normalized path into `'static'`, `'listed'`, `'unlisted'`, or `None` (untrackable)."""
    if normalized_path in STATIC_WHITELIST_PATHS:
        return "static"

    note_match = NOTE_PATH_RE.fullmatch(normalized_path)
    if note_match is not None:
        slug = note_match.group(1)
        slugs = (
            frozenset(valid_note_slugs)
            if valid_note_slugs is not None
            else get_valid_note_slugs()
        )
        return "listed" if slug in slugs else "unlisted"

    creation_match = CREATION_WORK_PATH_RE.fullmatch(normalized_path)
    if creation_match is not None:
        stem = creation_match.group(1)
        if (
            len(stem) > MAX_CREATION_STEM_LENGTH
            or stem in RESERVED_CREATION_SLUGS
        ):
            return None
        slugs = (
            frozenset(valid_note_slugs)
            if valid_note_slugs is not None
            else get_valid_note_slugs()
        )
        comment_slug = f"{CREATION_COMMENT_SLUG_PREFIX}{stem}"
        return "listed" if comment_slug in slugs else "unlisted"

    online_match = CREATION_ONLINE_PATH_RE.fullmatch(normalized_path)
    if online_match is not None:
        session_slug = online_match.group(1)
        if not SESSION_SLUG_RE.fullmatch(session_slug):
            return None
        if not apps.is_installed("creation"):
            return "unlisted"
        synced_session_model = apps.get_model("creation", "SyncedSession")
        exists = (
            synced_session_model.objects.using(using)
            .filter(slug=session_slug)
            .exists()
        )
        return "listed" if exists else "unlisted"

    return None
