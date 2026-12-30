"""Comprehensive unit tests for `site/scripts/remote_input.py` and daemon integration."""

from __future__ import annotations

import json
import os
from pathlib import Path
import plistlib
import stat
import sys
import tempfile
import threading
import time
import unittest

import agy_session_sync as sync
import remote_input as ri


class FakeInputTransport:
    def __init__(self) -> None:
        self.claims: list[dict] = []
        self.heartbeats: list[dict] = []
        self.claim_responses: list[sync.HttpSyncResponse] = []
        self.heartbeat_responses: list[sync.HttpSyncResponse] = []

    def post_input_claim(self, body_bytes: bytes) -> sync.HttpSyncResponse:
        self.claims.append(json.loads(body_bytes.decode("utf-8")))
        if self.claim_responses:
            return self.claim_responses.pop(0)
        return sync.HttpSyncResponse(status=200, body={"enabled": True, "input": None, "queuedCount": 0})

    def post_input_heartbeat(self, body_bytes: bytes) -> sync.HttpSyncResponse:
        self.heartbeats.append(json.loads(body_bytes.decode("utf-8")))
        if self.heartbeat_responses:
            return self.heartbeat_responses.pop(0)
        return sync.HttpSyncResponse(status=200, body={"ok": True})


def _make_fake_agy_script(directory: Path, body: str) -> Path:
    script = directory / "fake-agy"
    script.write_text("#!/usr/bin/env python3\n" + body, encoding="utf-8")
    script.chmod(script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return script


class RemoteInputTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.cli_root = self.root / "cli_root"
        self.state_dir = self.root / "state"
        self.workspace = self.root / "workspace"
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.conv_id = "00000000-0000-4000-8000-000000000001"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write_transcript(self, lines: list[dict], *, mtime_offset_sec: float = -30.0) -> Path:
        tf = self.cli_root / "brain" / self.conv_id / ".system_generated/logs/transcript_full.jsonl"
        tf.parent.mkdir(parents=True, exist_ok=True)
        tf.write_text(
            "".join(json.dumps(obj, ensure_ascii=False) + "\n" for obj in lines),
            encoding="utf-8",
        )
        t = time.time() + mtime_offset_sec
        os.utime(tf, (t, t))
        return tf

    # ------------------------------------------------------------------
    # 1. Busy detection: dir transcript_path, permanent BG receipts, zombies, orphan grace
    # ------------------------------------------------------------------

    def test_busy_detection_ignores_dir_transcript_path_and_permanent_bg_receipts(self) -> None:
        # Multi-source directory transcript_path MUST be ignored when locating primary transcript_full.jsonl
        paired_dir = self.root / "paired" / "harness-study"
        paired_dir.mkdir(parents=True)
        self._write_transcript(
            [
                {"step_index": 0, "type": "USER_INPUT", "status": "DONE", "content": "start"},
                {"step_index": 1, "type": "PLANNER_RESPONSE", "status": "RUNNING", "content": "working"},
                # Step 1 later transitions to DONE -> merge by step_index MUST see DONE!
                {"step_index": 1, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "done"},
                # Permanently-RUNNING background task launch receipt MUST NOT mark session busy!
                {
                    "step_index": 2,
                    "type": "GENERIC",
                    "status": "RUNNING",
                    "content": "Tool is running as a background task with task id: conv/task-1",
                },
            ],
            mtime_offset_sec=-20.0,
        )
        session_cfg = {
            "slug": "harness-study",
            "source_tool": "agy",
            "source_session_id": self.conv_id,
            "transcript_path": str(paired_dir),
            "workspace_path": str(self.workspace),
        }
        rcfg = ri.RemoteInputConfig.from_raw({"enabled": True, "quiet_grace_sec": 3.0})

        # Zombie process bound to conv_id + --hub daemon MUST NOT mark session busy
        ps_rows = [
            (101, 1, "Z+", "00:10", f"/usr/local/bin/agy --conversation={self.conv_id}"),
            (102, 1, "Ss", "10:00", "/Users/demo/.local/bin/agy --hub"),
            (103, 1, "S+", "01:00", "/Users/demo/.local/bin/agy --conversation=99999999-9999-9999-9999-999999999999"),
        ]
        busy, reason, snap = ri.is_session_busy(
            session_cfg=session_cfg,
            remote_cfg=rcfg,
            cli_root=self.cli_root,
            ps_provider=lambda: ps_rows,
        )
        self.assertFalse(busy, reason)
        self.assertEqual(snap.max_native_step_index, 2)
        self.assertFalse(snap.has_open_running_step)

        # Live non-zombie agy bound to conv_id immediately marks busy
        ps_live = [
            (201, 1, "S+", "00:05", f"/Users/demo/.local/bin/agy --dangerously-skip-permissions --conversation {self.conv_id}"),
        ]
        busy2, reason2, _ = ri.is_session_busy(
            session_cfg=session_cfg,
            remote_cfg=rcfg,
            cli_root=self.cli_root,
            ps_provider=lambda: ps_live,
        )
        self.assertTrue(busy2)
        self.assertEqual(reason2, "ps_bound_process")

        # Unfinished non-BG step within 300s orphan grace -> busy; past 300s without interactive agy -> idle
        self._write_transcript(
            [{"step_index": 3, "type": "PLANNER_RESPONSE", "status": "RUNNING", "content": "thinking"}],
            mtime_offset_sec=-120.0,
        )
        busy3, reason3, _ = ri.is_session_busy(
            session_cfg=session_cfg,
            remote_cfg=rcfg,
            cli_root=self.cli_root,
            ps_provider=lambda: [],
        )
        self.assertTrue(busy3)
        self.assertEqual(reason3, "open_step_within_orphan_grace")

        self._write_transcript(
            [{"step_index": 3, "type": "PLANNER_RESPONSE", "status": "RUNNING", "content": "orphan"}],
            mtime_offset_sec=-400.0,
        )
        busy4, _, _ = ri.is_session_busy(
            session_cfg=session_cfg,
            remote_cfg=rcfg,
            cli_root=self.cli_root,
            ps_provider=lambda: [],
        )
        self.assertFalse(busy4)

    # ------------------------------------------------------------------
    # 2. Two-phase launch barrier, poison-pill guard, env stripping, leading '-'
    # ------------------------------------------------------------------

    def test_launch_barrier_blocks_popen_on_503_and_poison_pill_reports_failed(self) -> None:
        self._write_transcript([{"step_index": 5, "type": "USER_INPUT", "status": "DONE"}], mtime_offset_sec=-30.0)
        marker_file = self.root / "should-not-run.txt"
        fake_agy = _make_fake_agy_script(
            self.root,
            f"from pathlib import Path\nPath({str(marker_file)!r}).write_text('RAN')\n",
        )
        session_cfg = {
            "slug": "barrier-study",
            "source_tool": "agy",
            "source_session_id": self.conv_id,
            "workspace_path": str(self.workspace),
        }
        rcfg = ri.RemoteInputConfig.from_raw({"enabled": True, "agy_bin": str(fake_agy)})
        transport = FakeInputTransport()
        transport.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_0123456789abcdef01234567",
                        "claimToken": "tok_0123456789abcdef",
                        "content": "hello world",
                    },
                    "queuedCount": 0,
                },
            )
        )
        # Barrier returns 503 creation_input_disabled -> MUST NOT call Popen!
        transport.heartbeat_responses.append(
            sync.HttpSyncResponse(status=503, body={"error": "creation_input_disabled"})
        )
        executor = ri.RemoteInputTurnExecutor(
            state_dir=self.state_dir,
            cli_root=self.cli_root,
            ps_provider=lambda: [],
        )
        res = executor.poll_and_execute_once(
            session_cfg=session_cfg,
            remote_cfg=rcfg,
            transport=transport,
            shutdown_event=threading.Event(),
        )
        self.assertEqual(res["status"], "transient")
        self.assertEqual(res["httpStatus"], 503)
        self.assertFalse(marker_file.exists())

        # Poison-pill slash command (with zero-width Cf char) reports failed immediately without running Popen
        transport2 = FakeInputTransport()
        transport2.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_111111111111111111111111",
                        "claimToken": "tok_1111111111111111",
                        "content": "\u200b/compact",
                    },
                },
            )
        )
        res2 = executor.poll_and_execute_once(
            session_cfg=session_cfg,
            remote_cfg=rcfg,
            transport=transport2,
            shutdown_event=threading.Event(),
        )
        self.assertEqual(res2["status"], "failed")
        self.assertEqual(res2["reason"], "slash_command_blocked")
        self.assertEqual(transport2.heartbeats[0]["status"], "failed")
        self.assertEqual(transport2.heartbeats[0]["errorCode"], "slash_command_blocked")
        self.assertFalse(marker_file.exists())

    def test_successful_dispatch_leading_dash_env_strip_stderr_grandchild_and_multisource_slots(self) -> None:
        self._write_transcript([{"step_index": 10, "type": "USER_INPUT", "status": "DONE"}], mtime_offset_sec=-30.0)
        paired_dir = self.root / "paired" / "harness-study"
        paired_dir.mkdir(parents=True)
        # Pre-existing slots.json with high=10 (native step 12 not merged yet; will be written asynchronously!)
        slots_file = paired_dir / "slots.json"
        slots_file.write_text(
            json.dumps(
                {
                    "slug": "harness-study",
                    "source": f"agy:{self.conv_id}",
                    "base": 0,
                    "high": 10,
                    "slots": [["k1", 3], ["k2", 7]],
                }
            ),
            encoding="utf-8",
        )

        captured_file = self.root / "captured.json"
        # Fake agy:
        # 1) Captures argv + env
        # 2) Spawns a short-lived background grandchild inheriting stderr fd (verifies TemporaryFile avoids deadlock!)
        # 3) Emits historical user_input step_index=5 (<= pre_launch=10, MUST ignore) then new step_index=12
        # 4) Emits {"event":"result","result":{"status":"SUCCESS"}} and exits 0
        fake_agy = _make_fake_agy_script(
            self.root,
            f"""
import json, os, subprocess, sys
Path_out = {str(captured_file)!r}
with open(Path_out, 'w', encoding='utf-8') as f:
    json.dump({{
        'argv': sys.argv[1:],
        'cwd': os.getcwd(),
        'conv_env': os.environ.get('ANTIGRAVITY_CONVERSATION_ID'),
        'token_env': os.environ.get('CREATION_SYNC_TOKEN'),
        'bash_env': os.environ.get('BASH_ENV'),
        'custom_proxy': os.environ.get('HTTPS_PROXY'),
    }}, f)
# Spawn grandchild inheriting stderr fd while sleeping 2s
subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(2.0)'], stdout=subprocess.DEVNULL)
sys.stderr.write('some stderr diagnostic\\n')
sys.stderr.flush()
print(json.dumps({{'event': 'step_update', 'step_update': {{'step_type': 'user_input', 'step_index': 5, 'state': 'DONE'}}}}), flush=True)
print(json.dumps({{'event': 'step_update', 'step_update': {{'step_type': 'user_input', 'step_index': 12, 'state': 'DONE'}}}}), flush=True)
print(json.dumps({{'event': 'result', 'result': {{'status': 'SUCCESS'}}}}), flush=True)
""",
        )

        # Background thread updates slots.json 0.8s later to high=12 with 3 slots before 12 (3, 7, 11) -> remote_idx = 12 + 3 = 15!
        def _update_slots_later() -> None:
            time.sleep(0.8)
            slots_file.write_text(
                json.dumps(
                    {
                        "slug": "harness-study",
                        "source": f"agy:{self.conv_id}",
                        "base": 0,
                        "high": 12,
                        "slots": [["k1", 3], ["k2", 7], ["k3", 11]],
                    }
                ),
                encoding="utf-8",
            )

        updater = threading.Thread(target=_update_slots_later, daemon=True)
        updater.start()

        session_cfg = {
            "slug": "harness-study",
            "source_tool": "agy",
            "source_session_id": self.conv_id,
            "transcript_path": str(paired_dir),
            "workspace_path": str(self.workspace),
            "sources": [{"tool": "codex", "id": "codex-1"}],
        }
        rcfg = ri.RemoteInputConfig.from_raw(
            {
                "enabled": True,
                "agy_bin": str(fake_agy),
                "slot_poll_timeout_sec": 4.0,
                "env": {"HTTPS_PROXY": "http://127.0.0.1:7897"},
            }
        )
        transport = FakeInputTransport()
        transport.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_222222222222222222222222",
                        "claimToken": "tok_2222222222222222",
                        "content": "--leading-dash prompt body",
                    },
                },
            )
        )

        old_env = {
            k: os.environ.get(k)
            for k in ("ANTIGRAVITY_CONVERSATION_ID", "CREATION_SYNC_TOKEN", "BASH_ENV")
        }
        os.environ["ANTIGRAVITY_CONVERSATION_ID"] = "parent-conv-should-be-stripped"
        os.environ["CREATION_SYNC_TOKEN"] = "csync_should_never_leak"
        os.environ["BASH_ENV"] = "/tmp/evil.sh"
        try:
            executor = ri.RemoteInputTurnExecutor(
                state_dir=self.state_dir,
                cli_root=self.cli_root,
                ps_provider=lambda: [],
            )
            res = executor.poll_and_execute_once(
                session_cfg=session_cfg,
                remote_cfg=rcfg,
                transport=transport,
                shutdown_event=threading.Event(),
            )
        finally:
            for k, v in old_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

        self.assertEqual(res["status"], "completed")
        self.assertEqual(res["dispatchedStepIndex"], 15)
        captured = json.loads(captured_file.read_text(encoding="utf-8"))
        self.assertIn("--prompt=--leading-dash prompt body", captured["argv"])
        self.assertIsNone(captured["conv_env"])
        self.assertIsNone(captured["token_env"])
        self.assertIsNone(captured["bash_env"])
        self.assertEqual(captured["custom_proxy"], "http://127.0.0.1:7897")
        # First heartbeat was running barrier, last was completed with mapped index 15
        self.assertEqual(transport.heartbeats[0]["status"], "running")
        self.assertEqual(transport.heartbeats[-1]["status"], "completed")
        self.assertEqual(transport.heartbeats[-1]["dispatchedStepIndex"], 15)

    def test_turn_timeout_kills_process_group_and_reports_failed(self) -> None:
        self._write_transcript([{"step_index": 1, "type": "USER_INPUT", "status": "DONE"}], mtime_offset_sec=-30.0)
        fake_agy = _make_fake_agy_script(
            self.root,
            "import time\ntime.sleep(30)\n",
        )
        session_cfg = {
            "slug": "timeout-study",
            "source_tool": "agy",
            "source_session_id": self.conv_id,
            "workspace_path": str(self.workspace),
        }
        rcfg = ri.RemoteInputConfig.from_raw(
            {
                "enabled": True,
                "agy_bin": str(fake_agy),
                "turn_timeout_sec": 5.0,
                "heartbeat_interval_sec": 1.0,
            }
        )
        # Override clamp for fast unit test (< 2s)
        rcfg = ri.RemoteInputConfig(
            enabled=True,
            agy_bin=str(fake_agy),
            turn_timeout_sec=1.2,
            heartbeat_interval_sec=0.5,
            lease_seconds=60,
            worker_id="test-worker",
        )
        transport = FakeInputTransport()
        transport.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_333333333333333333333333",
                        "claimToken": "tok_3333333333333333",
                        "content": "hang forever",
                    },
                },
            )
        )
        executor = ri.RemoteInputTurnExecutor(
            state_dir=self.state_dir,
            cli_root=self.cli_root,
            ps_provider=lambda: [],
        )
        res = executor.poll_and_execute_once(
            session_cfg=session_cfg,
            remote_cfg=rcfg,
            transport=transport,
            shutdown_event=threading.Event(),
        )
        self.assertEqual(res["status"], "failed")
        self.assertEqual(res["reason"], "turn_timeout")
        self.assertEqual(transport.heartbeats[-1]["status"], "failed")
        self.assertEqual(transport.heartbeats[-1]["errorCode"], "turn_timeout")

    # ------------------------------------------------------------------
    # 3. `cmd_add` remote_input preservation & `cmd_install_launchd`
    # ------------------------------------------------------------------

    def test_cmd_add_preserves_remote_input_and_install_launchd_copies_remote_input(self) -> None:
        cfg_path = self.root / "config.json"
        cfg_path.write_text(
            json.dumps(
                {
                    "server_origin": "https://www.wangjinghong.com",
                    "sessions": [
                        {
                            "slug": "study-keep",
                            "source_tool": "agy",
                            "source_session_id": self.conv_id,
                            "enabled": True,
                            "remote_input": {"enabled": True, "agy_bin": "~/.local/bin/agy"},
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        rc = sync.main(
            [
                "add",
                "--config",
                str(cfg_path),
                "--slug",
                "study-keep",
                "--source-tool",
                "agy",
                "--source-id",
                self.conv_id,
                "--title",
                "Updated Title",
            ]
        )
        self.assertEqual(rc, 0)
        saved = json.loads(cfg_path.read_text(encoding="utf-8"))
        self.assertEqual(saved["sessions"][0]["title"], "Updated Title")
        self.assertEqual(
            saved["sessions"][0]["remote_input"],
            {"enabled": True, "agy_bin": "~/.local/bin/agy"},
        )

        # install-launchd copies remote_input.py, honors --keep-multi-source, and adds ~/.local/bin to PATH
        install_dir = self.root / "install_dir"
        install_dir.mkdir()
        custom_multi = install_dir / "multi_source.py"
        custom_multi.write_text("# custom preserved multi_source\n", encoding="utf-8")
        la_dir = self.root / "LaunchAgents"
        rc2 = sync.main(
            [
                "install-launchd",
                "--config",
                str(cfg_path),
                "--state-dir",
                str(self.state_dir),
                "--install-dir",
                str(install_dir),
                "--launch-agents-dir",
                str(la_dir),
                "--no-load",
                "--keep-multi-source",
            ]
        )
        self.assertEqual(rc2, 0)
        self.assertTrue((install_dir / "remote_input.py").is_file())
        self.assertEqual(custom_multi.read_text(encoding="utf-8"), "# custom preserved multi_source\n")
        plist = plistlib.loads((la_dir / f"{sync.LAUNCHD_LABEL}.plist").read_bytes())
        self.assertIn(str(Path.home() / ".local/bin"), plist["EnvironmentVariables"]["PATH"])

    def test_incremental_activity_cache_lease_lost_kill_and_manager_reconcile(self) -> None:
        tf = self._write_transcript(
            [{"step_index": 0, "type": "USER_INPUT", "status": "DONE", "content": "init"}],
            mtime_offset_sec=-30.0,
        )
        reader = ri.IncrementalTranscriptActivityReader()
        snap1 = reader.read(tf)
        self.assertEqual(snap1.max_native_step_index, 0)
        bytes_after_first = reader.bytes_read_total
        self.assertGreater(bytes_after_first, 0)

        # Second read with unchanged stat reads ZERO bytes
        snap2 = reader.read(tf)
        self.assertEqual(reader.bytes_read_total, bytes_after_first)
        self.assertFalse(snap2.has_open_running_step)

        # Appending a new running step reads ONLY newly appended bytes
        with tf.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "status": "RUNNING"}) + "\n")
        snap3 = reader.read(tf)
        self.assertTrue(snap3.has_open_running_step)
        self.assertEqual(snap3.max_native_step_index, 1)
        self.assertGreater(reader.bytes_read_total, bytes_after_first)

        # 409 lease_lost during heartbeat kills process group immediately
        fake_agy = _make_fake_agy_script(self.root, "import time\ntime.sleep(30)\n")
        session_cfg = {
            "slug": "lease-lost-study",
            "source_tool": "agy",
            "source_session_id": self.conv_id,
            "workspace_path": str(self.workspace),
        }
        rcfg = ri.RemoteInputConfig(
            enabled=True,
            agy_bin=str(fake_agy),
            turn_timeout_sec=30.0,
            heartbeat_interval_sec=0.3,
            lease_seconds=60,
            worker_id="test-worker",
        )
        transport = FakeInputTransport()
        transport.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_444444444444444444444444",
                        "claimToken": "tok_4444444444444444",
                        "content": "will lose lease",
                    },
                },
            )
        )
        # First heartbeat (launch barrier) = 200; second heartbeat (renewal) = 409 lease_lost
        transport.heartbeat_responses.append(sync.HttpSyncResponse(status=200, body={"ok": True}))
        transport.heartbeat_responses.append(
            sync.HttpSyncResponse(status=409, body={"error": "lease_lost"})
        )
        self._write_transcript([{"step_index": 1, "type": "USER_INPUT", "status": "DONE"}], mtime_offset_sec=-30.0)
        executor = ri.RemoteInputTurnExecutor(
            state_dir=self.state_dir,
            cli_root=self.cli_root,
            ps_provider=lambda: [],
        )
        res = executor.poll_and_execute_once(
            session_cfg=session_cfg,
            remote_cfg=rcfg,
            transport=transport,
            shutdown_event=threading.Event(),
        )
        self.assertEqual(res["status"], "lease_lost")

        # RemoteInputManager ignores non-agy primary sessions and cleanly reconciles/shuts down
        created_transports: list[FakeInputTransport] = []
        def _tf(_origin: str, _token: str) -> FakeInputTransport:
            t = FakeInputTransport()
            created_transports.append(t)
            return t

        mgr = ri.RemoteInputManager(
            state_dir=self.state_dir,
            transport_factory=_tf,
            executor=executor,
        )
        try:
            mgr.reconcile(
                {
                    "codex-only": (
                        {
                            "slug": "codex-only",
                            "source_tool": "codex",
                            "source_session_id": "codex-1",
                            "remote_input": {"enabled": True},
                        },
                        "https://www.wangjinghong.com",
                        "csync_dummy",
                    ),
                    "agy-live": (
                        {
                            "slug": "agy-live",
                            "source_tool": "agy",
                            "source_session_id": self.conv_id,
                            "workspace_path": str(self.workspace),
                            "remote_input": {"enabled": True, "poll_interval_sec": 0.2},
                        },
                        "https://www.wangjinghong.com",
                        "csync_dummy",
                    ),
                }
            )
            self.assertNotIn("codex-only", mgr._handles)
            self.assertIn("agy-live", mgr._handles)
            # Wait briefly for at least 1 idle claim poll
            time.sleep(0.4)
            self.assertGreaterEqual(len(created_transports[0].claims), 1)
            # Hot-disable
            mgr.reconcile({})
        finally:
            mgr.shutdown(timeout_sec=3.0)

    def test_r1_cr_strict_enabled_bool_result_error_zombie_leader_and_shutdown_race(self) -> None:
        # 1) Fail-closed strict boolean parsing for remote_input.enabled
        for non_true in ("false", "0", "off", "true", 1, None, []):
            self.assertFalse(ri.RemoteInputConfig.from_raw({"enabled": non_true}).enabled, repr(non_true))
        self.assertTrue(ri.RemoteInputConfig.from_raw({"enabled": True}).enabled)

        # 2) Result event missing status + carrying error / rc=1 MUST report failed (never completed!)
        self._write_transcript([{"step_index": 0, "type": "USER_INPUT", "status": "DONE"}], mtime_offset_sec=-30.0)
        fake_err_agy = _make_fake_agy_script(
            self.root,
            """
import json, sys
print(json.dumps({'event': 'result', 'result': {'error': 'quota exceeded'}}), flush=True)
sys.exit(1)
""",
        )
        session_cfg = {
            "slug": "err-result-study",
            "source_tool": "agy",
            "source_session_id": self.conv_id,
            "workspace_path": str(self.workspace),
        }
        rcfg_err = ri.RemoteInputConfig.from_raw({"enabled": True, "agy_bin": str(fake_err_agy)})
        tr_err = FakeInputTransport()
        tr_err.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_555555555555555555555555",
                        "claimToken": "tok_5555555555555555",
                        "content": "trigger error result",
                    },
                },
            )
        )
        executor = ri.RemoteInputTurnExecutor(
            state_dir=self.state_dir, cli_root=self.cli_root, ps_provider=lambda: []
        )
        res_err = executor.poll_and_execute_once(
            session_cfg=session_cfg,
            remote_cfg=rcfg_err,
            transport=tr_err,
            shutdown_event=threading.Event(),
        )
        self.assertEqual(res_err["status"], "failed")
        self.assertEqual(res_err["reason"], "result_error")
        self.assertEqual(tr_err.heartbeats[-1]["status"], "failed")
        self.assertIn("quota exceeded", tr_err.heartbeats[-1]["errorMessage"])

        # 3) Group leader exits early (no result event) while grandchild holds stdout pipe -> timeout kills group without deadlocking!
        fake_zombie_agy = _make_fake_agy_script(
            self.root,
            """
import subprocess, sys
# Grandchild inherits stdout pipe and sleeps 30s, then group leader exits immediately
subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
sys.exit(0)
""",
        )
        rcfg_z = ri.RemoteInputConfig(
            enabled=True,
            agy_bin=str(fake_zombie_agy),
            turn_timeout_sec=1.0,
            heartbeat_interval_sec=0.4,
            lease_seconds=60,
            worker_id="test-worker",
        )
        tr_z = FakeInputTransport()
        tr_z.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_666666666666666666666666",
                        "claimToken": "tok_6666666666666666",
                        "content": "leader dies grandchild holds pipe",
                    },
                },
            )
        )
        t0 = time.monotonic()
        res_z = executor.poll_and_execute_once(
            session_cfg=session_cfg,
            remote_cfg=rcfg_z,
            transport=tr_z,
            shutdown_event=threading.Event(),
        )
        elapsed = time.monotonic() - t0
        self.assertEqual(res_z["status"], "failed")
        self.assertEqual(res_z["reason"], "turn_timeout")
        self.assertLess(elapsed, 8.0)

        # 4) shutdown_event triggered during claim aborts BEFORE crossing running launch barrier!
        shutdown_ev = threading.Event()
        class _ShutdownDuringClaimTransport(FakeInputTransport):
            def post_input_claim(self, body_bytes: bytes) -> sync.HttpSyncResponse:
                shutdown_ev.set()
                return super().post_input_claim(body_bytes)

        tr_sd = _ShutdownDuringClaimTransport()
        tr_sd.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_777777777777777777777777",
                        "claimToken": "tok_7777777777777777",
                        "content": "do not start during shutdown",
                    },
                },
            )
        )
        res_sd = executor.poll_and_execute_once(
            session_cfg=session_cfg,
            remote_cfg=rcfg_err,
            transport=tr_sd,
            shutdown_event=shutdown_ev,
        )
        self.assertEqual(res_sd["status"], "shutdown")
        # Zero heartbeats sent -> task stayed in `claimed` so server can cleanly requeue it!
        self.assertEqual(tr_sd.heartbeats, [])

    def test_r2_cr_http_exception_watchdog_resilience_and_post_result_hang_fast_sigterm(self) -> None:
        import http.client

        self._write_transcript([{"step_index": 0, "type": "USER_INPUT", "status": "DONE"}], mtime_offset_sec=-30.0)
        session_cfg = {
            "slug": "watchdog-resilience",
            "source_tool": "agy",
            "source_session_id": self.conv_id,
            "workspace_path": str(self.workspace),
        }

        # 1) Heartbeat transport raises http.client.IncompleteRead on first renewal -> watchdog survives and enforces turn_timeout!
        fake_hang = _make_fake_agy_script(self.root, "import time\ntime.sleep(30)\n")
        class _FlakyHeartbeatTransport(FakeInputTransport):
            def __init__(self) -> None:
                super().__init__()
                self.calls = 0

            def post_input_heartbeat(self, body_bytes: bytes) -> sync.HttpSyncResponse:
                self.calls += 1
                if self.calls == 2:
                    raise http.client.IncompleteRead(b"partial")
                return super().post_input_heartbeat(body_bytes)

        tr_flaky = _FlakyHeartbeatTransport()
        tr_flaky.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_888888888888888888888888",
                        "claimToken": "tok_8888888888888888",
                        "content": "flaky hb test",
                    },
                },
            )
        )
        rcfg_flaky = ri.RemoteInputConfig(
            enabled=True,
            agy_bin=str(fake_hang),
            turn_timeout_sec=1.2,
            heartbeat_interval_sec=0.3,
            lease_seconds=60,
            worker_id="test-worker",
        )
        executor = ri.RemoteInputTurnExecutor(
            state_dir=self.state_dir, cli_root=self.cli_root, ps_provider=lambda: []
        )
        res_flaky = executor.poll_and_execute_once(
            session_cfg=session_cfg,
            remote_cfg=rcfg_flaky,
            transport=tr_flaky,
            shutdown_event=threading.Event(),
        )
        self.assertEqual(res_flaky["status"], "failed")
        self.assertEqual(res_flaky["reason"], "turn_timeout")
        self.assertGreaterEqual(tr_flaky.calls, 3)

        # 2) post_result_hang with clean SIGTERM handler exits immediately without self-waiting 5s or sending SIGKILL
        sig_log = self.root / "sigterm-clean.txt"
        fake_post_hang = _make_fake_agy_script(
            self.root,
            f"""
import json, signal, sys, time
def _on_term(signum, frame):
    with open({str(sig_log)!r}, 'w', encoding='utf-8') as fh:
        fh.write('TERM')
    sys.exit(0)
signal.signal(signal.SIGTERM, _on_term)
print(json.dumps({{'event': 'result', 'result': {{'status': 'SUCCESS'}}}}), flush=True)
time.sleep(20)
""",
        )
        tr_ph = FakeInputTransport()
        tr_ph.claim_responses.append(
            sync.HttpSyncResponse(
                status=200,
                body={
                    "enabled": True,
                    "input": {
                        "inputId": "cinp_999999999999999999999999",
                        "claimToken": "tok_9999999999999999",
                        "content": "post result hang clean sigterm",
                    },
                },
            )
        )
        rcfg_ph = ri.RemoteInputConfig.from_raw({"enabled": True, "agy_bin": str(fake_post_hang)})
        orig_wait = ri.POST_RESULT_WAIT_SEC
        ri.POST_RESULT_WAIT_SEC = 0.4
        try:
            t0 = time.monotonic()
            res_ph = executor.poll_and_execute_once(
                session_cfg=session_cfg,
                remote_cfg=rcfg_ph,
                transport=tr_ph,
                shutdown_event=threading.Event(),
            )
            elapsed = time.monotonic() - t0
        finally:
            ri.POST_RESULT_WAIT_SEC = orig_wait

        self.assertEqual(res_ph["status"], "completed")
        self.assertEqual(sig_log.read_text(encoding="utf-8"), "TERM")
        # Must NOT block for the 5.0s self-wait timeout!
        self.assertLess(elapsed, 3.0)


if __name__ == "__main__":
    unittest.main()
