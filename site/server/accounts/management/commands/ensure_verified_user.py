"""Idempotently create or update an active user with a verified primary email."""

from __future__ import annotations

from typing import Any

from django.core.management.base import BaseCommand, CommandParser
from django.db import transaction

from accounts.services import (
    ensure_verified_user_in_transaction,
     normalize_and_validate_email,
    normalize_optional_display_name,
    resolve_password_credential,
)


class Command(BaseCommand):
    help = (
        "Idempotently ensure an active user with a verified primary EmailAddress "
        "without passing raw credentials on the command line."
    )

    def add_arguments(self, parser: CommandParser) -> None:
        parser.add_argument(
            "--email",
            type=str,
            required=True,
            help="Login email address for the account.",
        )
        parser.add_argument(
            "--display-name",
            type=str,
            required=True,
            help="Public display nickname (1-64 safe characters).",
        )
        cred_group = parser.add_mutually_exclusive_group(required=True)
        cred_group.add_argument(
            "--password-env",
            type=str,
            help="Environment variable name containing the account password.",
        )
        cred_group.add_argument(
            "--password-stdin",
            action="store_true",
            help="Read the account password from standard input (single line).",
        )
        cred_group.add_argument(
            "--generate-password",
            action="store_true",
            help="Generate a strong random password (printed once to stderr).",
        )
        parser.add_argument(
            "--reset-password",
            action="store_true",
            help="Allow --generate-password to overwrite an existing user's password.",
        )
        parser.add_argument(
            "--reactivate",
            action="store_true",
            help="Explicitly re-enable an existing inactive (is_active=False) account.",
        )

    def handle(self, *args: Any, **options: Any) -> None:
        del args
        raw_email = normalize_and_validate_email(options.get("email"))
        cleaned_display_name = normalize_optional_display_name(
            options.get("display_name")
        )
        generated_mode = bool(options.get("generate_password"))
        reset_password = bool(options.get("reset_password"))
        reactivate = bool(options.get("reactivate"))
        credential = resolve_password_credential(
            password_env=options.get("password_env"),
            password_stdin=bool(options.get("password_stdin")),
            generate_password=generated_mode,
            stdin_stream=getattr(self, "stdin", None),
        )

        with transaction.atomic():
            result = ensure_verified_user_in_transaction(
                email=raw_email,
                display_name=cleaned_display_name,
                credential=credential,
                generated_mode=generated_mode,
                reset_password=reset_password,
                reactivate=reactivate,
            )

        action = "Created" if result.created else "Updated"
        self.stdout.write(
            self.style.SUCCESS(
                f"{action} verified user id={result.user.pk} ({result.user})."
            )
        )
        if generated_mode:
            self.stderr.write(f"Generated password (shown once): {credential}")
