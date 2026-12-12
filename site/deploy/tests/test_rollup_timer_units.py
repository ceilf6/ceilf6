"""Unit tests for `wangjinghong-analytics-rollup.service` and `.timer` systemd units."""

from __future__ import annotations

import configparser
from pathlib import Path
import unittest

DEPLOY_DIR = Path(__file__).resolve().parents[1]
ROLLUP_SERVICE_PATH = DEPLOY_DIR / "wangjinghong-analytics-rollup.service"
ROLLUP_TIMER_PATH = DEPLOY_DIR / "wangjinghong-analytics-rollup.timer"


def _parse_unit_file(path: Path) -> configparser.ConfigParser:
    parser = configparser.ConfigParser(interpolation=None, strict=False)
    parser.optionxform = str  # type: ignore[assignment]
    parser.read_string(path.read_text(encoding="utf-8"))
    return parser


def _non_comment_lines(path: Path) -> str:
    return "\n".join(
        line
        for line in path.read_text(encoding="utf-8").splitlines()
        if not line.lstrip().startswith(("#", ";"))
    )


class AnalyticsRollupSystemdUnitsTests(unittest.TestCase):
    def test_rollup_service_and_timer_contract(self) -> None:
        self.assertTrue(ROLLUP_SERVICE_PATH.is_file())
        self.assertTrue(ROLLUP_TIMER_PATH.is_file())

        self.assertNotIn("ANALYTICS_MANAGE_", _non_comment_lines(ROLLUP_SERVICE_PATH))
        self.assertNotIn("ANALYTICS_MANAGE_", _non_comment_lines(ROLLUP_TIMER_PATH))

        svc = _parse_unit_file(ROLLUP_SERVICE_PATH)
        self.assertEqual(svc.get("Service", "Type"), "oneshot")
        self.assertEqual(
            svc.get("Service", "ExecStart"),
            "/opt/wangjinghong/shared/analytics-manage analytics_rollup",
        )
        # Wrapper itself acquires root-owned deploy lock and drops privileges to www-data via systemd-run
        self.assertFalse(svc.has_option("Service", "User"))
        self.assertFalse(svc.has_option("Service", "Group"))
        self.assertFalse(svc.has_option("Service", "NoNewPrivileges"))
        self.assertFalse(svc.has_option("Service", "Environment"))
        self.assertFalse(svc.has_option("Service", "EnvironmentFile"))

        tmr = _parse_unit_file(ROLLUP_TIMER_PATH)
        self.assertEqual(
            tmr.get("Timer", "OnCalendar"), "*-*-* 03:30:00 Asia/Shanghai"
        )
        self.assertEqual(tmr.get("Timer", "Persistent"), "true")
        self.assertEqual(
            tmr.get("Timer", "Unit"), "wangjinghong-analytics-rollup.service"
        )
        self.assertEqual(tmr.get("Install", "WantedBy"), "timers.target")


if __name__ == "__main__":
    unittest.main()
