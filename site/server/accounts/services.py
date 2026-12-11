"""Shared account provisioning and session invalidation services for CLI management commands."""

from __future__ import annotations

import os
import secrets
import sys
from dataclasses import dataclass
from importlib import import_module
from typing import Any

from allauth.account.models import EmailAddress
from django.conf import settings
from django.contrib.auth import password_validation
from django.contrib.sessions.models import Session
from django.core.exceptions import ValidationError
from django.core.management.base import CommandError
from django.core.validators import validate_email

from accounts.adapter import generate_opaque_username
from accounts.models import (
    User,
    normalize_display_name,
    validate_safe_display_name,
)

DB_BACKED_SESSION_ENGINES = frozenset(
    {
        "django.contrib.sessions.backends.db",
        "django.contrib.sessions.backends.cached_db",
    }
)


@dataclass(frozen=True)
class EnsureUserResult:
    user: User
    created: bool
    should_invalidate_sessions: bool


def invalidate_user_sessions(user_pk: int) -> int:
    """Delete all active DB-backed sessions belonging to user_pk outside any DB write lock."""
    target_uid = str(user_pk)
    keys_to_delete: list[str] = []
    for session in Session.objects.all().iterator():
        try:
            decoded = session.get_decoded()
        except Exception:  # noqa: BLE001
            continue
        if str(decoded.get("_auth_user_id")) == target_uid:
            keys_to_delete.append(session.session_key)
    if not keys_to_delete:
        return 0
    session_store_cls = import_module(settings.SESSION_ENGINE).SessionStore
    for session_key in keys_to_delete:
        session_store_cls(session_key).delete()
    return len(keys_to_delete)


def invalidate_user_sessions_with_warning(user_pk: int, *, stderr: Any, style: Any = None) -> int:
    """Purge DB-backed sessions for user_pk or write an explicit warning on non-DB engines."""
    if settings.SESSION_ENGINE in DB_BACKED_SESSION_ENGINES:
        return invalidate_user_sessions(user_pk)
    msg = (
        f"WARNING: SESSION_ENGINE={settings.SESSION_ENGINE!r} is not "
        "database-backed; active sessions could not be purged."
    )
    if style is not None and hasattr(style, "WARNING"):
        msg = style.WARNING(msg)
    stderr.write(msg)
    return 0


def resolve_password_credential(
    *,
    password_env: str | None = None,
    password_stdin: bool = False,
    generate_password: bool = False,
    stdin_stream: Any = None,
) -> str:
    """Resolve a password from env var, single-line stdin, or strong random generator."""
    if password_env is not None:
        cleaned_name = password_env.strip()
        if not cleaned_name:
            raise CommandError("--password-env variable name must not be empty.")
        value = os.environ.get(cleaned_name, "")
        if not value:
            raise CommandError(
                f"Environment variable {cleaned_name!r} is unset or empty."
            )
        return value

    if password_stdin:
        stream = stdin_stream if stdin_stream is not None else sys.stdin
        raw_line = stream.readline()
        value = raw_line.rstrip("\r\n")
        if not value:
            raise CommandError("No password received on standard input.")
        return value

    if generate_password:
        return f"Auto-{secrets.token_urlsafe(24)}-9!"

    raise CommandError("A credential option is required.")


def normalize_and_validate_email(raw_email: str | None) -> str:
    cleaned = (raw_email or "").strip().lower()
    try:
        validate_email(cleaned)
    except ValidationError as exc:
        raise CommandError(f"Invalid --email value: {exc.messages[0]}") from exc
    return cleaned


def normalize_optional_display_name(raw_display_name: str | None) -> str | None:
    if raw_display_name is None:
        return None
    cleaned = normalize_display_name(raw_display_name)
    if not cleaned:
        raise CommandError("--display-name must not be empty or whitespace.")
    try:
        validate_safe_display_name(cleaned)
    except ValidationError as exc:
        raise CommandError(
            f"Invalid --display-name value: {exc.messages[0]}"
        ) from exc
    return cleaned


def ensure_verified_user_in_transaction(
    *,
    email: str,
    display_name: str | None,
    credential: str | None = None,
    generated_mode: bool = False,
    reset_password: bool = False,
    reactivate: bool = False,
    grant_only: bool = False,
) -> EnsureUserResult:
    """Provision, update, or validate an active verified user inside an active atomic block."""
    raw_email = normalize_and_validate_email(email)
    cleaned_display_name = normalize_optional_display_name(display_name)

    conflicting_email = (
        EmailAddress.objects.select_for_update()
        .filter(email__iexact=raw_email)
        .first()
    )
    user = (
        User.objects.select_for_update()
        .filter(email__iexact=raw_email)
        .first()
    )
    if (
        conflicting_email is not None
        and user is not None
        and conflicting_email.user_id != user.pk
    ):
        raise CommandError(
            "EmailAddress row belongs to a different user record."
        )
    if conflicting_email is not None and user is None:
        user = (
            User.objects.select_for_update()
            .filter(pk=conflicting_email.user_id)
            .first()
        )

    if grant_only:
        if user is None:
            raise CommandError(
                "Target user does not exist; pass a password option instead of --grant-only."
            )
        has_verified_primary = (
            EmailAddress.objects.select_for_update()
            .filter(
                user=user,
                email__iexact=raw_email,
                verified=True,
                primary=True,
            )
            .exists()
        )
        if not has_verified_primary:
            raise CommandError(
                f"Target user id={user.pk} does not have a verified primary EmailAddress; "
                "pass a password option to verify and claim the account."
            )
        if not user.is_active and not reactivate:
            raise CommandError(
                f"Target user id={user.pk} is inactive; pass --reactivate to re-enable it explicitly."
            )
        dirty_user = False
        if reactivate and not user.is_active:
            user.is_active = True
            dirty_user = True
        if cleaned_display_name is not None and user.display_name != cleaned_display_name:
            user.display_name = cleaned_display_name
            dirty_user = True
        if dirty_user:
            user.full_clean()
            user.save()
        return EnsureUserResult(
            user=user,
            created=False,
            should_invalidate_sessions=False,
        )

    if not credential:
        raise CommandError("A non-empty password credential is required.")

    created = user is None
    if user is None:
        if cleaned_display_name is None:
            raise CommandError(
                "--display-name is required when creating a new user account."
            )
        user = User(
            username=generate_opaque_username(),
            email=raw_email,
            display_name=cleaned_display_name,
            is_active=True,
        )
        should_invalidate_sessions = False
    else:
        if not user.is_active and not reactivate:
            raise CommandError(
                f"Target user id={user.pk} is inactive; pass --reactivate to re-enable it explicitly."
            )
        if generated_mode and not reset_password:
            raise CommandError(
                f"Target user id={user.pk} already exists; pass --reset-password alongside --generate-password to rotate their password."
            )
        if not user.username or "@" in user.username:
            user.username = generate_opaque_username()
        user.email = raw_email
        if cleaned_display_name is not None:
            user.display_name = cleaned_display_name
        if reactivate:
            user.is_active = True
        should_invalidate_sessions = True

    try:
        password_validation.validate_password(credential, user)
    except ValidationError as exc:
        joined = "; ".join(exc.messages)
        raise CommandError(f"Password validation failed: {joined}") from exc

    user.set_password(credential)
    user.full_clean()
    user.save()

    EmailAddress.objects.filter(user=user).exclude(
        email__iexact=raw_email
    ).delete()
    email_row = (
        EmailAddress.objects.select_for_update()
        .filter(user=user, email__iexact=raw_email)
        .first()
    )
    if email_row is None:
        EmailAddress.objects.create(
            user=user,
            email=raw_email,
            verified=True,
            primary=True,
        )
    else:
        dirty_email_fields: list[str] = []
        if email_row.email != raw_email:
            email_row.email = raw_email
            dirty_email_fields.append("email")
        if not email_row.verified:
            email_row.verified = True
            dirty_email_fields.append("verified")
        if not email_row.primary:
            email_row.primary = True
            dirty_email_fields.append("primary")
        if dirty_email_fields:
            email_row.save(update_fields=dirty_email_fields)

    return EnsureUserResult(
        user=user,
        created=created,
        should_invalidate_sessions=should_invalidate_sessions,
    )
