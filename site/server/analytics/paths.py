"""Isomorphic path normalization, route whitelist, and listed/unlisted dynamic path classification."""

from __future__ import annotations

from collections.abc import Collection, Iterable
from functools import lru_cache
import hashlib
import json
from pathlib import Path
import re
from typing import Literal

from django.apps import apps
from django.conf import settings
from django.core.exceptions import ImproperlyConfigured, ValidationError
from django.core.validators import validate_slug

from comments.models import MAX_NOTE_SLUG_LENGTH
from comments.slugs import (
    CREATION_COMMENT_SLUG_PREFIX,
    MAX_CREATION_STEM_LENGTH,
    RESERVED_CREATION_SLUGS,
    VALID_CREATION_STEM_RE,
)

try:
    from creation.models import SESSION_SLUG_RE
except ImportError:
    SESSION_SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")

CONTENT_MANIFEST_PATH = Path(__file__).resolve().with_name(
    "content_manifest.json"
)

STATIC_WHITELIST_PATHS: frozenset[str] = frozenset(
    {
        "/",
        "/awards",
        "/awards/viewer",
        "/albums",
        "/albums/viewer",
        "/blog",
        "/vlog",
        "/workshop",
        "/workshop/tokensig",
        "/workshop/git-wrapped",
        "/creation",
        "/creation/online",
        "/creation/harness-study",
        "/creation/random",
    }
)

SITEWIDE_ROLLUP_PATH = "*"
UNLISTED_ROLLUP_PATH = "/blog/*unlisted"

NOTE_PATH_RE = re.compile(rf"^/blog/([-a-zA-Z0-9_]{{1,{MAX_NOTE_SLUG_LENGTH}}})$")
CREATION_WORK_PATH_RE = re.compile(r"^/creation/([^/]+)$")
CREATION_ONLINE_PATH_RE = re.compile(r"^/creation/online/([^/]+)$")

PathKind = Literal["static", "listed", "unlisted"]


@lru_cache(maxsize=4)
def load_analytics_content_manifest(
    manifest_path: Path = CONTENT_MANIFEST_PATH,
) -> tuple[frozenset[str], frozenset[str]]:
    """Load separated `(note_slugs, creation_stems)` from committed `content_manifest.json`."""
    try:
        raw_text = manifest_path.read_text(encoding="utf-8")
        parsed = json.loads(raw_text)
    except (OSError, json.JSONDecodeError) as exc:
        raise ImproperlyConfigured(
            f"Failed to load analytics content manifest from {manifest_path}: {exc}"
        ) from exc

    if not isinstance(parsed, dict) or set(parsed.keys()) != {
        "notes",
        "creations",
    }:
        raise ImproperlyConfigured(
            f"Analytics content manifest must be a JSON object with 'notes' and 'creations' arrays: {manifest_path}"
        )

    raw_notes = parsed.get("notes")
    raw_creations = parsed.get("creations")
    if not isinstance(raw_notes, list) or not isinstance(raw_creations, list):
        raise ImproperlyConfigured(
            f"Analytics content manifest 'notes' and 'creations' must be JSON arrays: {manifest_path}"
        )

    note_slugs: list[str] = []
    for item in raw_notes:
        if (
            not isinstance(item, str)
            or not item.strip()
            or item != item.strip()
            or len(item) > MAX_NOTE_SLUG_LENGTH
        ):
            raise ImproperlyConfigured(
                f"Invalid note slug entry in {manifest_path}: {item!r}"
            )
        try:
            validate_slug(item)
        except ValidationError as exc:
            raise ImproperlyConfigured(
                f"Note slug failed validation in {manifest_path}: {item!r}"
            ) from exc
        note_slugs.append(item)

    creation_stems: list[str] = []
    for item in raw_creations:
        if (
            not isinstance(item, str)
            or not item
            or len(item) > MAX_CREATION_STEM_LENGTH
            or item in RESERVED_CREATION_SLUGS
            or VALID_CREATION_STEM_RE.fullmatch(item) is None
        ):
            raise ImproperlyConfigured(
                f"Invalid creation stem entry in {manifest_path}: {item!r}"
            )
        creation_stems.append(item)

    return frozenset(note_slugs), frozenset(creation_stems)


def get_valid_analytics_note_slugs() -> frozenset[str]:
    """Return active listed blog note slugs (honoring `@override_settings(VALID_NOTE_SLUGS=...)`)."""
    override = getattr(settings, "VALID_NOTE_SLUGS", None)
    if override is not None:
        return frozenset(
            str(slug)
            for slug in override
            if not str(slug).startswith(CREATION_COMMENT_SLUG_PREFIX)
        )
    notes, _ = load_analytics_content_manifest()
    return notes


def get_valid_analytics_creation_slugs() -> frozenset[str]:
    """Return active listed creation work stems (honoring `VALID_CREATION_SLUGS` or `VALID_NOTE_SLUGS`)."""
    override_creations = getattr(settings, "VALID_CREATION_SLUGS", None)
    if override_creations is not None:
        return frozenset(str(stem) for stem in override_creations)

    override_notes = getattr(settings, "VALID_NOTE_SLUGS", None)
    if override_notes is not None:
        derived: set[str] = set()
        for item in override_notes:
            s = str(item)
            if s.startswith(CREATION_COMMENT_SLUG_PREFIX):
                stem = s[len(CREATION_COMMENT_SLUG_PREFIX) :]
                if (
                    stem
                    and len(stem) <= MAX_CREATION_STEM_LENGTH
                    and stem not in RESERVED_CREATION_SLUGS
                    and VALID_CREATION_STEM_RE.fullmatch(stem) is not None
                ):
                    derived.add(stem)
        return frozenset(derived)

    _, creations = load_analytics_content_manifest()
    return creations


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
            if second.lower() in ("online", "harness-study", "random"):
                return f"/creation/{second.lower()}"
            return f"/creation/{second}"
        return f"/{first}/{second.lower()}"
    if (
        len(segments) == 3
        and first == "creation"
        and segments[1].lower() == "online"
    ):
        return f"/creation/online/{segments[2]}"
    return "/" + "/".join(seg.lower() for seg in segments)


def is_syntactically_trackable_path(normalized_path: str) -> bool:
    """Pure syntax/static-whitelist check without any database access (safe before rate limiting)."""
    if normalized_path in STATIC_WHITELIST_PATHS:
        return True
    if NOTE_PATH_RE.fullmatch(normalized_path) is not None:
        return True
    creation_match = CREATION_WORK_PATH_RE.fullmatch(normalized_path)
    if creation_match is not None:
        stem = creation_match.group(1)
        return (
            bool(stem)
            and len(stem) <= MAX_CREATION_STEM_LENGTH
            and stem not in RESERVED_CREATION_SLUGS
            and VALID_CREATION_STEM_RE.fullmatch(stem) is not None
        )
    online_match = CREATION_ONLINE_PATH_RE.fullmatch(normalized_path)
    if online_match is not None:
        return SESSION_SLUG_RE.fullmatch(online_match.group(1)) is not None
    return False


def get_listed_dynamic_paths(
    *,
    valid_note_slugs: Collection[str] | None = None,
    valid_creation_slugs: Collection[str] | None = None,
    using: str = "default",
) -> frozenset[str]:
    """Return all currently listed dynamic paths across blog notes, creation works, and public listed sessions."""
    note_slugs = (
        frozenset(valid_note_slugs)
        if valid_note_slugs is not None
        else get_valid_analytics_note_slugs()
    )
    creation_slugs = (
        frozenset(valid_creation_slugs)
        if valid_creation_slugs is not None
        else get_valid_analytics_creation_slugs()
    )

    paths: set[str] = {f"/blog/{slug}" for slug in note_slugs}
    for stem in creation_slugs:
        if (
            stem
            and len(stem) <= MAX_CREATION_STEM_LENGTH
            and stem not in RESERVED_CREATION_SLUGS
            and VALID_CREATION_STEM_RE.fullmatch(stem) is not None
        ):
            paths.add(f"/creation/{stem}")

    if apps.is_installed("creation"):
        synced_session_model = apps.get_model("creation", "SyncedSession")
        for session_slug in (
            synced_session_model.objects.using(using)
            .filter(is_published=True, is_listed=True)
            .values_list("slug", flat=True)
        ):
            if SESSION_SLUG_RE.fullmatch(session_slug):
                paths.add(f"/creation/online/{session_slug}")
    return frozenset(paths)


def classify_trackable_path(
    normalized_path: str,
    *,
    valid_note_slugs: Collection[str] | None = None,
    valid_creation_slugs: Collection[str] | None = None,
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
            else get_valid_analytics_note_slugs()
        )
        return "listed" if slug in slugs else "unlisted"

    creation_match = CREATION_WORK_PATH_RE.fullmatch(normalized_path)
    if creation_match is not None:
        stem = creation_match.group(1)
        if (
            not stem
            or len(stem) > MAX_CREATION_STEM_LENGTH
            or stem in RESERVED_CREATION_SLUGS
            or VALID_CREATION_STEM_RE.fullmatch(stem) is None
        ):
            return None
        creations = (
            frozenset(valid_creation_slugs)
            if valid_creation_slugs is not None
            else get_valid_analytics_creation_slugs()
        )
        return "listed" if stem in creations else "unlisted"

    online_match = CREATION_ONLINE_PATH_RE.fullmatch(normalized_path)
    if online_match is not None:
        session_slug = online_match.group(1)
        if SESSION_SLUG_RE.fullmatch(session_slug) is None:
            return None
        if not apps.is_installed("creation"):
            return "unlisted"
        synced_session_model = apps.get_model("creation", "SyncedSession")
        exists = (
            synced_session_model.objects.using(using)
            .filter(slug=session_slug, is_published=True, is_listed=True)
            .exists()
        )
        return "listed" if exists else "unlisted"

    return None


def serialize_manifest_paths(
    listed_dynamic_paths: Iterable[str],
) -> tuple[str, str]:
    """Return `(sha256_hex_digest, canonical_sorted_json)` for active listed dynamic paths."""
    ordered = sorted(set(listed_dynamic_paths))
    payload = json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    return digest, payload


def parse_manifest_paths(raw_json: str) -> frozenset[str]:
    """Decode `Manifest.slugs` JSON back into normalized listed dynamic paths."""
    try:
        parsed = json.loads(raw_json)
    except (TypeError, ValueError):
        return frozenset()
    if not isinstance(parsed, list):
        return frozenset()
    paths: set[str] = set()
    for item in parsed:
        if not isinstance(item, str) or not item:
            continue
        paths.add(item if item.startswith("/") else f"/blog/{item}")
    return frozenset(paths)


def verify_manifest_payload(
    expected_digest: str, raw_json: str
) -> frozenset[str] | None:
    """Verify `raw_json` is canonical manifest JSON whose SHA-256 equals `expected_digest`."""
    if not expected_digest or not isinstance(raw_json, str):
        return None
    try:
        parsed = json.loads(raw_json)
    except (TypeError, ValueError):
        return None
    if not isinstance(parsed, list):
        return None
    paths: set[str] = set()
    for item in parsed:
        if not isinstance(item, str) or not item:
            return None
        paths.add(item if item.startswith("/") else f"/blog/{item}")
    computed_digest, canonical_payload = serialize_manifest_paths(paths)
    if computed_digest != expected_digest or raw_json != canonical_payload:
        return None
    return frozenset(paths)
