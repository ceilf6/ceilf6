"""Management command for three-way comment image reconciliation across DB, backups, and disk."""

from __future__ import annotations

import json
from typing import Any

from django.core.management.base import BaseCommand, CommandError, CommandParser

from comments.models import reconcile_comment_images_storage


class Command(BaseCommand):
    help = (
        "Reconcile comment image records and WebP files across active SQLite DB, "
        "retained SQLite backups, and COMMENT_IMAGES_ROOT."
    )

    def add_arguments(self, parser: CommandParser) -> None:
        parser.add_argument(
            "--grace-seconds",
            type=int,
            default=900,
            help="Minimum age in seconds before unreferenced disk files are removed (default: 900).",
        )
        parser.add_argument(
            "--prune-missing-records",
            action="store_true",
            default=False,
            help="Delete attached CommentImage rows whose WebP files are missing on disk.",
        )
        parser.add_argument(
            "--ignore-backups",
            action="store_true",
            default=False,
            help="Do not protect unreferenced disk files still cited in retained SQLite backups.",
        )
        parser.add_argument(
            "--json",
            action="store_true",
            default=False,
            help="Output reconciliation summary as JSON.",
        )

    def handle(self, *args: Any, **options: Any) -> None:
        del args
        grace_seconds = int(options["grace_seconds"])
        if grace_seconds < 0:
            raise CommandError("--grace-seconds must be >= 0.")

        stats = reconcile_comment_images_storage(
            disk_grace_seconds=grace_seconds,
            prune_missing_records=bool(options["prune_missing_records"]),
            ignore_backups=bool(options["ignore_backups"]),
        )
        if options["json"]:
            self.stdout.write(json.dumps(stats, ensure_ascii=False))
            return

        self.stdout.write(
            "Comment image reconciliation complete: "
            f"expired_or_dangling_rows_deleted={stats['expired_or_dangling_rows_deleted']}, "
            f"missing_staged_rows_deleted={stats['missing_staged_rows_deleted']}, "
            f"missing_attached_files={stats['missing_attached_files']}, "
            f"missing_records_pruned={stats['missing_records_pruned']}, "
            f"disk_orphans_deleted={stats['disk_orphans_deleted']}, "
            f"protected_by_backups={stats['protected_by_backups']}"
        )
