"""Site-owner CLI for managing creation sync tokens, synced sessions, and viewer grants."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Any

from django.core.exceptions import ValidationError
from django.core.management.base import BaseCommand, CommandError, CommandParser
from django.db import transaction

from accounts.models import User
from accounts.services import (
    ensure_verified_user_in_transaction,
    invalidate_user_sessions_with_warning,
    normalize_and_validate_email,
    normalize_optional_display_name,
    resolve_password_credential,
)
from creation.models import (
    CreationSyncToken,
    SyncedSession,
    SyncedSessionAccess,
    SyncedSessionReport,
    SyncedSessionTombstone,
    validate_session_slug,
)
from creation.reports import (
    ENVELOPE_KEYS,
    soft_delete_session_report_in_transaction,
    upsert_session_report_in_transaction,
)
from creation.services import (
    SyncRejectError,
    delete_sessions_with_tombstone,
    generate_passcode,
    generate_sync_token,
    has_illegal_text_control_chars,
    set_session_passcode,
    validate_source_identity,
)


def _validate_cli_slug(raw_slug: str | None) -> str:
    cleaned = (raw_slug or "").strip()
    try:
        return validate_session_slug(cleaned)
    except ValidationError as exc:
        raise CommandError(f"Invalid --slug {raw_slug!r}: {exc.messages[0]}") from exc


class Command(BaseCommand):
    help = "Manage creation sync tokens, synced AI coding sessions, and viewer grants."

    def add_arguments(self, parser: CommandParser) -> None:
        subparsers = parser.add_subparsers(
            dest="subcommand",
            required=True,
            parser_class=CommandParser,
        )

        # 1. mint-token
        mint_p = subparsers.add_parser(
            "mint-token",
            help="Mint a new machine sync token (raw token printed once to stderr).",
        )
        mint_p.add_argument("--name", type=str, required=True, help="Token label.")

        # 2. upsert-session
        upsert_p = subparsers.add_parser(
            "upsert-session",
            help="Create a new synced session or update title/visibility/passcode on an existing one.",
        )
        self._add_common_session_args(upsert_p, require_access_group=False, require_source=False)
        upsert_p.add_argument(
            "--rename-to",
            type=str,
            default=None,
            help="Atomically rename an existing session's slug while preserving steps and grants.",
        )

        # 3. replace-session
        replace_p = subparsers.add_parser(
            "replace-session",
            help="Atomically replace a session with a brand-new row/generation/nonce.",
        )
        self._add_common_session_args(replace_p, require_access_group=True, require_source=True)
        replace_p.add_argument(
            "--confirm-replace",
            action="store_true",
            required=True,
            help="Required confirmation flag to replace any existing session row and steps.",
        )

        # 4. delete-session
        del_p = subparsers.add_parser(
            "delete-session",
            help="Delete a synced session and write a tombstone (410 Gone to stale daemons).",
        )
        del_p.add_argument("--slug", type=str, required=True, help="Session slug.")

        # 5. provision-viewer
        prov_p = subparsers.add_parser(
            "provision-viewer",
            help="Provision or verify a viewer account and grant permanent session access.",
        )
        prov_p.add_argument("--email", type=str, required=True, help="Viewer login email.")
        prov_p.add_argument(
            "--grant-slug",
            dest="grant_slugs",
            action="append",
            required=True,
            help="Target session slug to grant permanent access (repeatable).",
        )
        prov_p.add_argument(
            "--display-name",
            type=str,
            default=None,
            help="Display nickname (required when creating a new account; preserved if omitted on existing).",
        )
        cred_group = prov_p.add_mutually_exclusive_group(required=True)
        cred_group.add_argument(
            "--grant-only",
            action="store_true",
            help="Grant permanent access to an existing verified account without changing its password.",
        )
        cred_group.add_argument(
            "--generate-password",
            action="store_true",
            help="Generate a strong random password (printed once to stderr).",
        )
        cred_group.add_argument(
            "--password-stdin",
            action="store_true",
            help="Read viewer password from single-line stdin.",
        )
        cred_group.add_argument(
            "--password-env",
            type=str,
            help="Environment variable containing viewer password.",
        )
        prov_p.add_argument(
            "--reset-password",
            action="store_true",
            help="Allow --generate-password to rotate an existing user's password.",
        )
        prov_p.add_argument(
            "--reactivate",
            action="store_true",
            help="Explicitly re-enable an inactive account.",
        )
        prov_p.add_argument(
            "--note",
            type=str,
            default="",
            help="Optional grant note.",
        )

        # 6. revoke-viewer
        rev_p = subparsers.add_parser(
            "revoke-viewer",
            help="Revoke a viewer's grant, rotate session passcode by default, and purge active sessions.",
        )
        rev_p.add_argument("--email", type=str, required=True, help="Viewer email.")
        rev_p.add_argument("--slug", type=str, required=True, help="Target session slug.")
        rev_p.add_argument(
            "--keep-passcode",
            action="store_true",
            help="Skip automatic passcode rotation on passcode-protected sessions.",
        )

        # 7. upsert-report
        rep_up_p = subparsers.add_parser(
            "upsert-report",
            help="Validate and atomically persist a protected study report JSON (envelope or raw report with explicit binding flags).",
        )
        rep_up_p.add_argument("--slug", type=str, required=True, help="Target session slug.")
        rep_up_p.add_argument(
            "--file",
            type=str,
            required=True,
            help="Path to report JSON file, or '-' to read UTF-8 JSON from stdin.",
        )
        rep_up_p.add_argument("--source-tool", type=str, default=None, help="Expected source_tool (required if file is raw report JSON).")
        rep_up_p.add_argument("--source-id", type=str, default=None, help="Expected source_session_id (required if file is raw report JSON).")
        rep_up_p.add_argument("--expected-generation", type=str, default=None, help="Expected 16-hex session generation (required if file is raw report JSON).")
        rep_up_p.add_argument("--expected-delete-epoch", type=int, default=None, help="Expected delete_epoch watermark (defaults to 0 when omitted on raw report JSON).")
        rep_up_p.add_argument("--revision", type=int, default=None, help="Monotonic reportRevision (required if file is raw report JSON).")

        # 8. delete-report
        rep_del_p = subparsers.add_parser(
            "delete-report",
            help="Withdraw a session's study report while preserving revision floor and incrementing delete_epoch.",
        )
        rep_del_p.add_argument("--slug", type=str, required=True, help="Target session slug.")

    def _add_common_session_args(
        self,
        parser: CommandParser,
        *,
        require_access_group: bool,
        require_source: bool,
    ) -> None:
        parser.add_argument("--slug", type=str, required=True, help="Session slug.")
        parser.add_argument(
            "--source-tool",
            type=str,
            required=require_source,
            default=None,
            help="Source tool identifier (e.g. agy, claude, codex).",
        )
        parser.add_argument(
            "--source-id",
            type=str,
            required=require_source,
            default=None,
            help="Source session/conversation ID.",
        )
        parser.add_argument("--title", type=str, default=None, help="Session title.")
        parser.add_argument("--subtitle", type=str, default=None, help="Session subtitle.")
        parser.add_argument(
            "--workspace-label",
            type=str,
            default=None,
            help="Optional workspace label override (pass empty string to clear).",
        )
        parser.add_argument("--sort-order", type=int, default=None, help="Sort weight.")

        pub_group = parser.add_mutually_exclusive_group(required=False)
        pub_group.add_argument(
            "--published",
            dest="published_flag",
            action="store_const",
            const=True,
            default=None,
        )
        pub_group.add_argument(
            "--unpublished",
            dest="published_flag",
            action="store_const",
            const=False,
        )

        list_group = parser.add_mutually_exclusive_group(required=False)
        list_group.add_argument(
            "--listed",
            dest="listed_flag",
            action="store_const",
            const=True,
            default=None,
        )
        list_group.add_argument(
            "--unlisted",
            dest="listed_flag",
            action="store_const",
            const=False,
        )

        access_group = parser.add_mutually_exclusive_group(required=require_access_group)
        access_group.add_argument(
            "--public",
            action="store_true",
            help="Make session publicly readable without a passcode.",
        )
        access_group.add_argument(
            "--generate-passcode",
            action="store_true",
            help="Generate a 12-char 60-bit passcode (printed once to stderr).",
        )
        access_group.add_argument(
            "--passcode-stdin",
            action="store_true",
            help="Read passcode from single-line stdin.",
        )
        access_group.add_argument(
            "--passcode-env",
            type=str,
            default=None,
            help="Environment variable containing passcode.",
        )

    def _resolve_access_option(
        self, options: dict[str, Any]
    ) -> tuple[str | None, str | None, bool]:
        """Return `(mode, raw_passcode, generated)` where mode in {None, 'public', 'passcode'}."""
        if options.get("public"):
            return "public", None, False
        if options.get("generate_passcode"):
            return "passcode", generate_passcode(), True
        if options.get("passcode_stdin"):
            stream = getattr(self, "stdin", None) or sys.stdin
            raw_line = stream.readline().rstrip("\r\n").strip()
            if not raw_line:
                raise CommandError("No passcode received on standard input.")
            return "passcode", raw_line, False
        env_var = options.get("passcode_env")
        if env_var is not None:
            var_name = env_var.strip()
            if not var_name:
                raise CommandError("--passcode-env variable name must not be empty.")
            raw_val = os.environ.get(var_name, "").strip()
            if not raw_val:
                raise CommandError(f"Environment variable {var_name!r} is unset or empty.")
            return "passcode", raw_val, False
        return None, None, False

    def handle(self, *args: Any, **options: Any) -> None:
        del args
        sub = options["subcommand"]
        if sub == "mint-token":
            self._handle_mint_token(options)
        elif sub == "upsert-session":
            self._handle_upsert_session(options)
        elif sub == "replace-session":
            self._handle_replace_session(options)
        elif sub == "delete-session":
            self._handle_delete_session(options)
        elif sub == "provision-viewer":
            self._handle_provision_viewer(options)
        elif sub == "revoke-viewer":
            self._handle_revoke_viewer(options)
        elif sub == "upsert-report":
            self._handle_upsert_report(options)
        elif sub == "delete-report":
            self._handle_delete_report(options)
        else:  # pragma: no cover
            raise CommandError(f"Unknown subcommand: {sub}")

    def _handle_mint_token(self, options: dict[str, Any]) -> None:
        name = (options.get("name") or "").strip()
        if not name or len(name) > 80 or has_illegal_text_control_chars(name, allow_newlines=False):
            raise CommandError("--name must be 1-80 safe characters.")
        plaintext, token_hash, token_prefix = generate_sync_token()
        row = CreationSyncToken.objects.create(
            name=name,
            token_hash=token_hash,
            token_prefix=token_prefix,
            is_active=True,
        )
        self.stdout.write(
            self.style.SUCCESS(
                f"Created sync token id={row.pk} name={row.name!r} prefix={row.token_prefix!r}."
            )
        )
        self.stderr.write(f"Minted sync token (shown once): {plaintext}")

    def _validate_optional_title_fields(
        self, title: str | None, subtitle: str | None
    ) -> tuple[str | None, str | None]:
        cleaned_title: str | None = None
        if title is not None:
            cleaned_title = title.strip()
            if (
                not cleaned_title
                or len(cleaned_title) > 160
                or has_illegal_text_control_chars(cleaned_title, allow_newlines=False)
            ):
                raise CommandError("--title must be 1-160 non-empty safe characters.")
        cleaned_subtitle: str | None = None
        if subtitle is not None:
            cleaned_subtitle = subtitle.strip()
            if len(cleaned_subtitle) > 240 or has_illegal_text_control_chars(
                cleaned_subtitle, allow_newlines=False
            ):
                raise CommandError("--subtitle must be at most 240 safe characters.")
        return cleaned_title, cleaned_subtitle

    def _handle_upsert_session(self, options: dict[str, Any]) -> None:
        slug = _validate_cli_slug(options.get("slug"))
        cleaned_title, cleaned_subtitle = self._validate_optional_title_fields(
            options.get("title"), options.get("subtitle")
        )
        raw_rename_to = options.get("rename_to")
        rename_to_slug = _validate_cli_slug(raw_rename_to) if raw_rename_to is not None else None
        raw_ws_label = options.get("workspace_label")
        cleaned_ws_label: str | None = None
        if raw_ws_label is not None:
            cleaned_ws_label = raw_ws_label.strip()
            if len(cleaned_ws_label) > 160 or has_illegal_text_control_chars(
                cleaned_ws_label, allow_newlines=False
            ):
                raise CommandError("--workspace-label must be at most 160 safe characters.")
        raw_source_tool = options.get("source_tool")
        raw_source_id = options.get("source_id")
        published_flag: bool | None = options.get("published_flag")
        listed_flag: bool | None = options.get("listed_flag")
        sort_order: int | None = options.get("sort_order")
        access_mode, raw_passcode, generated_passcode = self._resolve_access_option(
            options
        )

        with transaction.atomic():
            existing = (
                SyncedSession.objects.select_for_update().filter(slug=slug).first()
            )
            if existing is None:
                if rename_to_slug is not None:
                    raise CommandError(f"Cannot --rename-to because session {slug!r} does not exist.")
                if raw_source_tool is None or raw_source_id is None:
                    raise CommandError(
                        "Creating a new session requires both --source-tool and --source-id."
                    )
                try:
                    source_tool, source_id = validate_source_identity(
                        raw_source_tool.strip(), raw_source_id.strip()
                    )
                except ValueError as exc:
                    raise CommandError(
                        "Invalid --source-tool or --source-id format."
                    ) from exc
                if access_mode is None:
                    raise CommandError(
                        "Creating a new session requires an explicit access option "
                        "(--public, --generate-passcode, --passcode-stdin, or --passcode-env)."
                    )
                SyncedSessionTombstone.objects.filter(slug=slug).delete()
                session = SyncedSession(
                    slug=slug,
                    title=cleaned_title or slug,
                    subtitle=cleaned_subtitle or "",
                    workspace_label=cleaned_ws_label or "",
                    source_tool=source_tool,
                    source_session_id=source_id,
                    is_published=bool(published_flag) if published_flag is not None else False,
                    is_listed=bool(listed_flag) if listed_flag is not None else False,
                    sort_order=sort_order if sort_order is not None else 0,
                )
                if access_mode == "public":
                    set_session_passcode(session, make_public=True)
                else:
                    set_session_passcode(session, raw_passcode=raw_passcode)
                session.save()
                action = "Created"
            else:
                # Frontmost source identity conflict check before mutating ANY field
                if (
                    raw_source_tool is not None
                    and raw_source_tool.strip() != existing.source_tool
                ) or (
                    raw_source_id is not None
                    and raw_source_id.strip() != existing.source_session_id
                ):
                    raise CommandError(
                        f"Slug {slug!r} is already bound to "
                        f"{existing.source_tool}:{existing.source_session_id}; "
                        "use a different slug or run `replace-session --confirm-replace`."
                    )

                if rename_to_slug is not None and rename_to_slug != existing.slug:
                    if SyncedSession.objects.select_for_update().filter(slug=rename_to_slug).exists():
                        raise CommandError(
                            f"Target slug {rename_to_slug!r} already exists; delete or replace it first."
                        )
                    SyncedSessionTombstone.objects.filter(slug=rename_to_slug).delete()
                    existing.slug = rename_to_slug
                if cleaned_title is not None:
                    existing.title = cleaned_title
                if cleaned_subtitle is not None:
                    existing.subtitle = cleaned_subtitle
                if cleaned_ws_label is not None:
                    existing.workspace_label = cleaned_ws_label
                if published_flag is not None:
                    existing.is_published = published_flag
                if listed_flag is not None:
                    existing.is_listed = listed_flag
                if sort_order is not None:
                    existing.sort_order = sort_order
                existing.save()

                if access_mode == "public":
                    try:
                        set_session_passcode(existing, make_public=True)
                    except ValidationError as exc:
                        raise CommandError(exc.messages[0]) from exc
                elif access_mode == "passcode":
                    set_session_passcode(existing, raw_passcode=raw_passcode)
                session = existing
                action = "Updated"

        self.stdout.write(
            self.style.SUCCESS(
                f"{action} synced session slug={session.slug!r} "
                f"(published={session.is_published}, listed={session.is_listed}, "
                f"requires_passcode={session.requires_passcode}, v={session.passcode_version})."
            )
        )
        if generated_passcode and raw_passcode:
            self.stderr.write(f"Generated passcode (shown once): {raw_passcode}")

    def _handle_replace_session(self, options: dict[str, Any]) -> None:
        if not options.get("confirm_replace"):
            raise CommandError("--confirm-replace is required for replace-session.")
        slug = _validate_cli_slug(options.get("slug"))
        cleaned_title, cleaned_subtitle = self._validate_optional_title_fields(
            options.get("title"), options.get("subtitle")
        )
        try:
            source_tool, source_id = validate_source_identity(
                (options.get("source_tool") or "").strip(),
                (options.get("source_id") or "").strip(),
            )
        except ValueError as exc:
            raise CommandError("Invalid --source-tool or --source-id format.") from exc

        access_mode, raw_passcode, generated_passcode = self._resolve_access_option(
            options
        )
        if access_mode is None:
            raise CommandError("An explicit access option is required.")

        published_flag: bool | None = options.get("published_flag")
        listed_flag: bool | None = options.get("listed_flag")
        sort_order: int | None = options.get("sort_order")

        with transaction.atomic():
            old_row = (
                SyncedSession.objects.select_for_update().filter(slug=slug).first()
            )
            inherit_pub = old_row.is_published if old_row is not None else False
            inherit_list = old_row.is_listed if old_row is not None else False
            inherit_title = old_row.title if old_row is not None else slug
            inherit_subtitle = old_row.subtitle if old_row is not None else ""
            inherit_sort = old_row.sort_order if old_row is not None else 0

            if old_row is not None:
                SyncedSessionReport.objects.filter(session_id=old_row.pk).delete()
                old_row.delete()
            SyncedSessionTombstone.objects.filter(slug=slug).delete()

            new_session = SyncedSession(
                slug=slug,
                title=cleaned_title if cleaned_title is not None else inherit_title,
                subtitle=(
                    cleaned_subtitle if cleaned_subtitle is not None else inherit_subtitle
                ),
                source_tool=source_tool,
                source_session_id=source_id,
                is_published=published_flag if published_flag is not None else inherit_pub,
                is_listed=listed_flag if listed_flag is not None else inherit_list,
                sort_order=sort_order if sort_order is not None else inherit_sort,
            )
            if access_mode == "public":
                set_session_passcode(new_session, make_public=True)
            else:
                set_session_passcode(new_session, raw_passcode=raw_passcode)
            new_session.save()

        self.stdout.write(
            self.style.SUCCESS(
                f"Replaced synced session slug={new_session.slug!r} "
                f"generation={new_session.generation} "
                f"(published={new_session.is_published}, listed={new_session.is_listed})."
            )
        )
        if generated_passcode and raw_passcode:
            self.stderr.write(f"Generated passcode (shown once): {raw_passcode}")

    def _handle_delete_session(self, options: dict[str, Any]) -> None:
        slug = _validate_cli_slug(options.get("slug"))
        with transaction.atomic():
            session = (
                SyncedSession.objects.select_for_update().filter(slug=slug).first()
            )
            if session is None:
                raise CommandError(f"Synced session slug={slug!r} does not exist.")
            delete_sessions_with_tombstone([session])
        self.stdout.write(
            self.style.SUCCESS(
                f"Deleted synced session slug={slug!r} and recorded tombstone."
            )
        )

    def _handle_provision_viewer(self, options: dict[str, Any]) -> None:
        raw_email = normalize_and_validate_email(options.get("email"))
        cleaned_display_name = normalize_optional_display_name(
            options.get("display_name")
        )
        raw_slugs: list[str] = options.get("grant_slugs") or []
        ordered_slugs: list[str] = []
        seen_slugs: set[str] = set()
        for s in raw_slugs:
            validated = _validate_cli_slug(s)
            if validated not in seen_slugs:
                seen_slugs.add(validated)
                ordered_slugs.append(validated)
        if not ordered_slugs:
            raise CommandError("At least one --grant-slug is required.")

        note = (options.get("note") or "").strip()
        if len(note) > 160 or has_illegal_text_control_chars(note, allow_newlines=False):
            raise CommandError("--note must be at most 160 safe characters.")

        grant_only = bool(options.get("grant_only"))
        generated_mode = bool(options.get("generate_password"))
        reset_password = bool(options.get("reset_password"))
        reactivate = bool(options.get("reactivate"))

        credential: str | None = None
        if not grant_only:
            credential = resolve_password_credential(
                password_env=options.get("password_env"),
                password_stdin=bool(options.get("password_stdin")),
                generate_password=generated_mode,
                stdin_stream=getattr(self, "stdin", None),
            )

        with transaction.atomic():
            # 1. Lock and verify ALL target sessions exist before creating/updating any user!
            locked_sessions = {
                sess.slug: sess
                for sess in SyncedSession.objects.select_for_update()
                .filter(slug__in=ordered_slugs)
                .order_by("slug")
            }
            missing = [s for s in ordered_slugs if s not in locked_sessions]
            if missing:
                raise CommandError(
                    f"Target session slug(s) do not exist: {', '.join(missing)}"
                )

            # 2. Provision / update / validate verified user inside the same transaction
            user_res = ensure_verified_user_in_transaction(
                email=raw_email,
                display_name=cleaned_display_name,
                credential=credential,
                generated_mode=generated_mode,
                reset_password=reset_password,
                reactivate=reactivate,
                grant_only=grant_only,
            )

            # 3. Upsert permanent access grants for all requested sessions
            for s in ordered_slugs:
                sess = locked_sessions[s]
                defaults: dict[str, Any] = {"is_permanent": True}
                if note:
                    defaults["note"] = note
                SyncedSessionAccess.objects.update_or_create(
                    session=sess,
                    user=user_res.user,
                    defaults=defaults,
                )

        # 4. Outside write lock: invalidate active DB sessions if an existing account's password changed
        invalidated = 0
        if user_res.should_invalidate_sessions:
            invalidated = invalidate_user_sessions_with_warning(
                user_res.user.pk, stderr=self.stderr, style=self.style
            )

        action = "Created" if user_res.created else ("Granted" if grant_only else "Updated")
        self.stdout.write(
            self.style.SUCCESS(
                f"{action} viewer id={user_res.user.pk} ({user_res.user}) "
                f"permanent access to {ordered_slugs}; invalidated {invalidated} session(s)."
            )
        )
        if generated_mode and credential:
            self.stderr.write(f"Generated password (shown once): {credential}")

    def _handle_revoke_viewer(self, options: dict[str, Any]) -> None:
        raw_email = normalize_and_validate_email(options.get("email"))
        slug = _validate_cli_slug(options.get("slug"))
        keep_passcode = bool(options.get("keep_passcode"))

        rotated_passcode: str | None = None
        with transaction.atomic():
            session = (
                SyncedSession.objects.select_for_update().filter(slug=slug).first()
            )
            if session is None:
                raise CommandError(f"Synced session slug={slug!r} does not exist.")
            user = (
                User.objects.select_for_update().filter(email__iexact=raw_email).first()
            )
            if user is None:
                raise CommandError("Target viewer account does not exist.")
            user_pk = user.pk
            user_label = str(user)

            deleted_grants, _ = SyncedSessionAccess.objects.filter(
                session=session, user=user
            ).delete()
            if session.requires_passcode and not keep_passcode:
                rotated_passcode = generate_passcode()
                set_session_passcode(session, raw_passcode=rotated_passcode)

        invalidated = invalidate_user_sessions_with_warning(
            user_pk, stderr=self.stderr, style=self.style
        )
        self.stdout.write(
            self.style.SUCCESS(
                f"Revoked {deleted_grants} grant(s) for user id={user_pk} ({user_label}) "
                f"on slug={slug!r}; invalidated {invalidated} session(s)."
            )
        )
        if rotated_passcode:
            self.stderr.write(f"Generated passcode (shown once): {rotated_passcode}")

    def _handle_upsert_report(self, options: dict[str, Any]) -> None:
        slug = _validate_cli_slug(options.get("slug"))
        file_arg = (options.get("file") or "").strip()
        if not file_arg:
            raise CommandError("--file is required.")

        try:
            if file_arg == "-":
                stream = getattr(self, "stdin", None) or sys.stdin
                raw_text = stream.read()
            else:
                raw_text = Path(file_arg).read_text(encoding="utf-8")
            parsed = json.loads(raw_text)
        except (OSError, ValueError) as exc:
            raise CommandError(f"Failed to read valid UTF-8 JSON from {file_arg!r}: {exc}") from exc

        if not isinstance(parsed, dict):
            raise CommandError("Report input must be a JSON object.")

        if set(parsed.keys()) == ENVELOPE_KEYS:
            envelope = dict(parsed)
            if options.get("source_tool") is not None:
                envelope["sourceTool"] = options["source_tool"].strip()
            if options.get("source_id") is not None:
                envelope["sourceSessionId"] = options["source_id"].strip()
            if options.get("expected_generation") is not None:
                envelope["expectedGeneration"] = options["expected_generation"].strip()
            if options.get("expected_delete_epoch") is not None:
                envelope["expectedDeleteEpoch"] = options["expected_delete_epoch"]
            if options.get("revision") is not None:
                envelope["reportRevision"] = options["revision"]
        else:
            if (
                options.get("source_tool") is None
                or options.get("source_id") is None
                or options.get("expected_generation") is None
                or options.get("revision") is None
            ):
                raise CommandError(
                    "Raw StudyReportV1 input requires --source-tool, --source-id, "
                    "--expected-generation, and --revision (or pass a full wire envelope JSON)."
                )
            envelope = {
                "sourceTool": options["source_tool"].strip(),
                "sourceSessionId": options["source_id"].strip(),
                "expectedGeneration": options["expected_generation"].strip(),
                "expectedDeleteEpoch": (
                    options["expected_delete_epoch"]
                    if options.get("expected_delete_epoch") is not None
                    else 0
                ),
                "reportRevision": options["revision"],
                "report": parsed,
            }

        try:
            res = upsert_session_report_in_transaction(slug=slug, envelope=envelope)
        except SyncRejectError as exc:
            raise CommandError(f"[{exc.code}] {exc.message}") from exc

        self.stdout.write(
            self.style.SUCCESS(
                f"Upserted study report slug={res['slug']!r} generation={res['generation']} "
                f"revision={res['reportRevision']} delete_epoch={res['deleteEpoch']}."
            )
        )

    def _handle_delete_report(self, options: dict[str, Any]) -> None:
        slug = _validate_cli_slug(options.get("slug"))
        try:
            res = soft_delete_session_report_in_transaction(slug=slug)
        except ValidationError as exc:
            raise CommandError(exc.messages[0]) from exc

        self.stdout.write(
            self.style.SUCCESS(
                f"Withdrew study report slug={res['slug']!r} "
                f"(had_active={res['hadActiveReport']}, revision_floor={res['reportRevision']}, "
                f"delete_epoch={res['deleteEpoch']})."
            )
        )
