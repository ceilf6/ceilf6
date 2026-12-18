"""Test runner anchored to site/server regardless of working directory."""

from __future__ import annotations

from collections.abc import Sequence
import shutil
from typing import Any

from django.conf import settings
from django.test.runner import DiscoverRunner


class ServerDiscoverRunner(DiscoverRunner):
    """Ensure `manage.py test` finds all server tests from any cwd."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        if self.top_level is None:
            self.top_level = str(settings.BASE_DIR)

    def build_suite(
        self, test_labels: Sequence[str] | None = None, **kwargs: Any
    ) -> Any:
        effective_labels = (
            list(test_labels) if test_labels else [str(settings.BASE_DIR)]
        )
        return super().build_suite(effective_labels, **kwargs)

    def teardown_test_environment(self, **kwargs: Any) -> None:
        super().teardown_test_environment(**kwargs)
        for attr in ("_TEST_COMMENT_IMAGES_TMPDIR", "_TEST_BACKUPS_TMPDIR"):
            tmp_dir = getattr(settings, attr, None)
            if tmp_dir is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)
