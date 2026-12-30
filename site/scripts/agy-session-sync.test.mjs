import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const SERVER_DIR = resolve(SITE_DIR, "server");
const SYNC_SCRIPT = resolve(SCRIPTS_DIR, "agy_session_sync.py");
const DEFAULT_VENV_DIR = resolve(SITE_DIR, ".venv");
const REQUIREMENTS_TXT = resolve(SERVER_DIR, "requirements.txt");

function findStdlibPython() {
  const candidates = [
    process.env.SITE_PYTHON,
    "python3.13",
    "python3.12",
    "python3.11",
    "python3.10",
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
    "python3",
  ].filter(Boolean);

  for (const bin of candidates) {
    const res = spawnSync(
      bin,
      ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)"],
      { encoding: "utf8" },
    );
    if (res.status === 0) {
      return bin;
    }
  }
  throw new Error("未找到 Python >= 3.10 解释器。");
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Resolve a Django-capable Python interpreter without racing `server-verify.test.mjs`
 * when `node --test site/scripts/*.test.mjs` runs files concurrently on fresh CI.
 */
function resolveDjangoPython() {
  const venvPy =
    process.platform === "win32"
      ? resolve(DEFAULT_VENV_DIR, "Scripts", "python.exe")
      : resolve(DEFAULT_VENV_DIR, "bin", "python");
  const stampPath = resolve(DEFAULT_VENV_DIR, ".requirements.sha256");
  const expectedHash = createHash("sha256")
    .update(readFileSync(REQUIREMENTS_TXT))
    .digest("hex");

  // Wait up to 90s when `site/.venv` exists so we never race `server-verify.test.mjs` during concurrent `pip install` on fresh CI
  const deadline = Date.now() + (existsSync(DEFAULT_VENV_DIR) ? 90_000 : 3_000);
  while (Date.now() < deadline) {
    if (
      existsSync(venvPy) &&
      existsSync(stampPath) &&
      readFileSync(stampPath, "utf8").trim() === expectedHash
    ) {
      return { python: venvPy, cleanup: () => {} };
    }
    if (!existsSync(DEFAULT_VENV_DIR) && Date.now() + 1_000 >= deadline) {
      break;
    }
    sleepSync(250);
  }

  if (
    existsSync(venvPy) &&
    existsSync(stampPath) &&
    readFileSync(stampPath, "utf8").trim() === expectedHash
  ) {
    return { python: venvPy, cleanup: () => {} };
  }

  // Standalone fallback on a fresh machine: create a temporary isolated venv in tmpdir
  const basePy = findStdlibPython();
  const tempVenvRoot = mkdtempSync(join(tmpdir(), "agy-sync-django-venv-"));
  const tempVenvDir = join(tempVenvRoot, ".venv");
  runPython(basePy, ["-m", "venv", tempVenvDir]);
  const tempPy =
    process.platform === "win32"
      ? resolve(tempVenvDir, "Scripts", "python.exe")
      : resolve(tempVenvDir, "bin", "python");
  runPython(tempPy, [
    "-m",
    "pip",
    "install",
    "--disable-pip-version-check",
    "-q",
    "-r",
    REQUIREMENTS_TXT,
  ]);
  return {
    python: tempPy,
    cleanup: () => rmSync(tempVenvRoot, { recursive: true, force: true }),
  };
}

function runPython(pythonBin, args, options = {}) {
  const res = spawnSync(pythonBin, args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
  if (res.status !== 0) {
    throw new Error(
      [
        `Python failed (${res.status ?? res.signal}): ${pythonBin}`,
        res.stdout ? `--- stdout ---\n${res.stdout}` : "",
        res.stderr ? `--- stderr ---\n${res.stderr}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return res;
}

function runInlinePython(pythonBin, code, extraEnv = {}) {
  return runPython(pythonBin, ["-c", code], {
    cwd: SITE_DIR,
    env: {
      ...process.env,
      SCRIPTS_DIR,
      SERVER_DIR,
      SYNC_SCRIPT,
      ...extraEnv,
    },
  });
}

test(
  "跨端 compute_step_payload_hash 黄金向量与多 fixture 逐字节一致性（creation.services vs agy_session_sync）",
  { timeout: 120_000 },
  () => {
    const { python, cleanup } = resolveDjangoPython();
    try {
      runInlinePython(
        python,
        `
import os, sys
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")
os.environ.setdefault("DJANGO_DEBUG", "true")
sys.path.insert(0, os.environ["SCRIPTS_DIR"])
sys.path.insert(0, os.environ["SERVER_DIR"])
import django
django.setup()

import agy_session_sync as sync_mod
from creation.services import (
    compute_step_payload_hash as server_hash,
    _normalize_and_validate_step as server_validate_step,
)

GOLDEN_EXPECTED = "b206f1ce18f60ecc43ccf0386c028768e46c781d78725e62ee15d8d1fe4dfca8"
golden_input = {
    "kind": "assistant",
    "status": "done",
    "createdAtSource": "2026-12-10T08:00:00Z",
    "modelName": "gemini-4-carbon-high",
    "thinkingText": "先检查实验指标",
    "toolCalls": [
        {"name": "run_command", "status": "done", "summary": "pytest -q"}
    ],
    "contentMd": "评测通过。",
    "inputTokens": 120,
    "outputTokens": 45,
    "cacheReadTokens": 80,
}

assert sync_mod.compute_step_payload_hash(golden_input) == GOLDEN_EXPECTED
assert server_hash(golden_input) == GOLDEN_EXPECTED

for fn in (sync_mod.compute_step_payload_hash, server_hash):
    try:
        fn({**golden_input, "toolCalls": "[]"})
    except TypeError:
        pass
    else:
        raise AssertionError("Expected TypeError for unparsed string toolCalls")

raw_fixtures = [
    {
        "stepIndex": 0,
        "sourceUpdatedNs": 1001,
        "kind": "user",
        "status": "done",
        "createdAtSource": "2026-12-11T01:00:00Z",
        "modelName": "",
        "thinkingText": "",
        "toolCalls": [],
        "contentMd": "老师说的「Master-Slave」是什么意思？\\x85\\x9f",
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
    },
    {
        "stepIndex": 1,
        "sourceUpdatedNs": 1002,
        "kind": "assistant",
        "status": "running",
        "createdAtSource": "2026-12-11T01:00:05Z",
        "modelName": "gemini-4-carbon-high",
        "thinkingText": "分析对比表与超参 codebook=\\"vqvae_8192\\" pass_at_1=0.65 " * 220,
        "toolCalls": [
            {
                "name": "run_command",
                "status": "running",
                "args": {"CommandLine": "python3 eval.py --max-tokens 4096 " + "--" + "token " + (" Fixture" + "Tok" + "99").strip()},
            },
            *[
                {"name": f"tool_{i}", "status": "done", "summary": "读取快照 " * 90}
                for i in range(14)
            ],
        ],
        "contentMd": ("| 模式 | 说明 |\\n|---|---|\\n| Master-Slave | 主从架构 |\\n") * 400,
        "inputTokens": 4096,
        "outputTokens": 512,
        "cacheReadTokens": 2048,
    },
]

for raw in raw_fixtures:
    sanitized = sync_mod.sanitize_and_truncate_step(raw)
    daemon_digest = sync_mod.compute_step_payload_hash(sanitized)
    srv_digest = server_hash(sanitized)
    assert daemon_digest == srv_digest, f"Hash mismatch: {daemon_digest} != {srv_digest}"
    validated = server_validate_step(sanitized, sanitized["stepIndex"])
    assert validated["payload_hash"] == daemon_digest
`,
      );
    } finally {
      cleanup();
    }
  },
);

test("出站三阶段脱敏全矩阵（零明文残留）、分批时序裸赋值、先脱敏后裁剪左锚定 PEM 与研究超参 100% 保留", () => {
  const py = findStdlibPython();
  runInlinePython(
    py,
    `
import http.server, json, os, socketserver, sys, tempfile, threading
from pathlib import Path
sys.path.insert(0, os.environ["SCRIPTS_DIR"])
import agy_session_sync as sync_mod

received_post_bodies = []

class CaptureSyncHandler(http.server.BaseHTTPRequestHandler):
    server_ack = -1
    open_indices = []
    def log_message(self, fmt, *args):
        pass
    def do_GET(self):
        body = json.dumps({
            "exists": CaptureSyncHandler.server_ack >= 0,
            "slug": "redaction-e2e",
            "ackStepIndex": CaptureSyncHandler.server_ack,
            "maxSourceUpdatedNs": 0,
            "runtimeUpdatedNs": 0,
            "openStepIndices": list(CaptureSyncHandler.open_indices),
            "hasMoreOpen": False,
            "nextOpenAfter": None,
            "currentRevision": 0,
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        ln = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(ln)
        assert len(raw) <= sync_mod.MAX_WIRE_BODY_BYTES
        text = raw.decode("utf-8")
        received_post_bodies.append(text)
        env = json.loads(text)
        if "batchEndStepIndex" in env and env["batchEndStepIndex"] is not None:
            CaptureSyncHandler.server_ack = int(env["batchEndStepIndex"])
        out = json.dumps({
            "ok": True,
            "slug": env["session"]["slug"],
            "generation": "0123456789abcdef",
            "ackStepIndex": CaptureSyncHandler.server_ack,
            "currentRevision": len(received_post_bodies),
            "maxSourceUpdatedNs": 100,
            "runtimeUpdatedNs": 100,
            "insertedCount": len(env.get("steps", [])),
            "updatedCount": 0,
        }).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(out)

httpd = socketserver.TCPServer(("127.0.0.1", 0), CaptureSyncHandler)
port = httpd.server_address[1]
t = threading.Thread(target=httpd.serve_forever, daemon=True)
t.start()

try:
    secrets = [f"SynthSecretVal{i:02d}Xz9" for i in range(60)]
    num_sec_auth = "918273645519"
    num_sec_tok = "827364519283"

    positive_lines = [
        f"Authorization: Bearer {secrets[0]}",
        f"Proxy-Authorization: Basic {secrets[1]}",
        f"X-Auth-Token: Bearer {secrets[2]}",
        f'curl -H "Authorization: Bearer {secrets[3]}" https://api.example.com',
        f"git clone https://alice:{secrets[4]}@example.com/repo.git",
        f'args = [\\n  "--token",\\n  "{secrets[5]}"\\n]',
        f"printf '{secrets[6]}' |\\n  manage.py provision-viewer --password-stdin",
        f'printf "{secrets[7]}"\\n  | manage.py provision-viewer --password-stdin',
        f'cat <<"EOF" | manage.py provision-viewer --password-stdin\\n{secrets[8]}\\nEOF',
        f"cat <<'EOF' |\\n{secrets[9]}\\nEOF\\n  manage.py provision-viewer --password-stdin",
        f"行内反引号测试 \x60printf '{secrets[10]}' | manage.py provision-viewer --password-stdin\x60 结束",
        f"manage.py provision-viewer --password-stdin <<'EOF'\\n{secrets[11]}\\nEOF",
        f"授权码: {secrets[12]}",
        f"授权码：{secrets[13]}",
        f"- **授权码**: \x60{secrets[14]}\x60",
        f"口令: {secrets[15]}",
        f"密码: {secrets[16]}",
        f"同步密钥: {secrets[17]}",
        f"运行命令：把授权码 {secrets[18]} 交给协作者",
        f"api_key: {secrets[19]}",
        f"X-Api-Key: {secrets[20]}",
        f"password: {secrets[21]}",
        f"--auth-tokens {secrets[22]}",
        f"auth_tokens={num_sec_auth}",
        f"https://x.example.com/v1?api_tokens={secrets[23]}",
        f"aws configure set aws_session_tokens {secrets[24]}",
        f'args = ["--token={secrets[25]}"]',
        f'run(["curl","--token={secrets[26]}"])',
        f'run(["curl", "--token", "{secrets[27]}"])',
        f"sh -c 'curl --token {secrets[28]}'",
        f"api-key={secrets[29]}",
        f"x-auth-token={secrets[30]}",
        f"access-key={secrets[31]}",
        f"PASS = '{secrets[32]}'",
        f'PASSPHRASE = "{secrets[33]}"',
        f"cfg.token={secrets[34]}",
        f"self.api_key={secrets[35]}",
        f'api_key = "{secrets[36]}"',
        f'passcode = "{secrets[37]}"',
        f"mysql -p{secrets[38]} -h localhost",
        f"docker login -u deploy -p{secrets[39]}",
        f"aws configure set aws_secret_access_key {secrets[40]}",
        f"aws configure \\\\\\n  set aws_secret_access_key \\\\\\n  {secrets[41]}",
        f"huggingface-cli login --token {secrets[42]}",
        f"huggingface-cli login \\\\\\n  --token \\\\\\n  {secrets[43]}",
        f"mysql --password={secrets[44]}",
        f"wandb login --key {secrets[45]}",
        f"npm config set //registry.npmjs.org/:_authToken={secrets[46]}",
        f'curl "https://x/api?api_key={secrets[47]}"',
        f"TOKEN={num_sec_tok}",
        f"Minted sync token (shown once): csync_{secrets[48]}123456",
        f"Generated passcode (shown once): {secrets[49]}",
        f"Generated password (shown once): {secrets[50]}",
        f"DJANGO_EMAIL_HOST_PASSWORD={secrets[51]}\\nDJANGO_SECRET_KEY={secrets[52]}",
        f"SESS={secrets[55]}",
        f'curl -b "sess={secrets[56]}" https://api.example.com',
        # >700B prefix command before trailing --password-stdin continuation
        ("echo " + ("padding_arg_" * 70) + " && printf '" + secrets[53] + "' \\\\\\n  | manage.py provision-viewer --password-stdin"),
    ]

    research_structured_args = {
        "max_tokens": 4096,
        "input_tokens": 12,
        "output_tokens": 64,
        "cache_read_tokens": 128,
        "tokenizer": "org/DemoModel-7B",
        "codebook": "vqvae_8192",
        "codec": "utf-8",
        "codepoint": 19968,
        "codebase": "site",
        "keyboard": "us",
        "keyframe": 24,
        "monkey": "patch",
        "sketch": "cms",
        "spinner": "dots",
        "passthrough": True,
        "keypoint": "nose",
    }

    research_text_lines = [
        'codebook="vqvae_8192" keypoint="nose" keyboard="us" monkey="patch" spinner="dots" passthrough=True codepoint=19968 --codebook vqvae_8192 --passthrough',
        'pass_at_1=0.65, pass_at_2=0.31, pass_at_100=0.07, pass_rate=0.80, num_passes=3',
        'token_count=4096, token_ids=[1,2,3], tokens_per_second=118.4, token_budget=8192, token_type="input"',
        '注意: 实验完成 https://example.com:8080/path input_tokens: 12 结论: 通过 解码: greedy',
        '校验授权码 passcode_version、60-bit 熵与 CreationSession.tsx',
        'model="org/DemoModel-7B", ckpt="runs/exp1/best.pt", dtype="torch.float16", name="eval", optimizer="AdamW", dataset="webarena", output_dir="runs/exp1"',
        '超参 lr=1e-4, batch_size=32; ckpt=runs/exp1/best.pt. 以及 (dtype=torch.float16, device=cuda:0)',
        'MAX_TOKENS=4096 TOKENIZERS_PARALLELISM=false NUM_TOKENS=512 python3 eval.py',
        'mysql -u root -p -h localhost',
        'aws configure set region us-west-2',
        '--per_device_train_batch_size=4 --max-tokens 4096',
        'requires_passcode=True',
        'session_name="wb_no_80g_chain_123" session_tag=80g_leg1 slot=1',
        'tokenizer = AutoTokenizer.from_pretrained("org/DemoModel-7B")',
    ]

    # Build 7168 B exact ASCII/UTF-8 research prose for PEM left-anchored preservation test
    prose_unit = "Research eval metric: pass_at_1=0.72, batch_size=32, DemoModel-7B harness line.\\n"
    prose_7168 = ((prose_unit * 140).encode("utf-8")[:7168]).decode("utf-8", errors="ignore")
    assert len(prose_7168.encode("utf-8")) == 7168
    b64_line = "AbCdEfGh12345678" * 4
    pem_begin = "-----" + "BEGIN " + "RSA PRIVATE KEY" + "-----"
    pem_end = "-----" + "END " + "RSA PRIVATE KEY" + "-----"

    with tempfile.TemporaryDirectory() as tmp:
        tmp_p = Path(tmp)
        tf = tmp_p / "transcript_full.jsonl"
        lines = [
            json.dumps({
                "step_index": 0,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "thinking": "\\n\\n".join(positive_lines[:20]),
                "tool_calls": [
                    {"name": "auth_probe", "args": {"auth_tokens": secrets[54]}},
                    {"name": "eval_cfg", "args": research_structured_args},
                ],
                "content": "\\n\\n".join(positive_lines[20:]) + "\\n\\n" + "\\n".join(research_text_lines),
            }, ensure_ascii=False),
            # Full PEM after 7168 B prose
            json.dumps({
                "step_index": 1,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "content": prose_7168 + "\\n" + pem_begin + "\\n" + "\\n".join([b64_line] * 80) + "\\n" + pem_end,
            }, ensure_ascii=False),
            # Headerless tail PEM (64-char last line) after 7168 B prose
            json.dumps({
                "step_index": 2,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "content": prose_7168 + "\\n" + "\\n".join([b64_line] * 80) + "\\n" + pem_end,
            }, ensure_ascii=False),
            # Headerless tail PEM (4-char Qw== last line) after 7168 B prose
            json.dumps({
                "step_index": 3,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "content": prose_7168 + "\\n" + "\\n".join([b64_line] * 80) + "\\nQw==\\n" + pem_end,
            }, ensure_ascii=False),
        ]
        tf.write_text("\\n".join(lines) + "\\n", encoding="utf-8")

        adapter = sync_mod.AgyTranscriptAdapter(ps_provider=lambda: [])
        transport = sync_mod.UrllibSyncTransport(f"http://127.0.0.1:{port}", "csync_testtoken1234567890")
        worker = sync_mod.SessionSyncWorker(
            session_cfg={
                "slug": "redaction-e2e",
                "source_tool": "agy",
                "source_session_id": "conv-redaction",
                "transcript_path": str(tf),
            },
            adapter=adapter,
            transport=transport,
            state_dir=tmp_p / "state",
        )
        res = worker.sync_once(now_sec=1000.0)
        assert res["status"] == "ok" and res["ackStepIndex"] == 3

        wire_joined = "\\n".join(received_post_bodies)
        for idx in range(57):
            assert secrets[idx] not in wire_joined, f"Leaked secrets[{idx}] = {secrets[idx]}"
        assert num_sec_auth not in wire_joined, "Leaked numeric auth_tokens"
        assert num_sec_tok not in wire_joined, "Leaked numeric TOKEN"
        assert "AbCdEfGh12345678" not in wire_joined, "Leaked PEM base64 body"
        assert "Qw==" not in wire_joined, "Leaked short PEM tail remainder Qw=="

        # Collect synced steps from wire bodies
        synced_steps = {}
        for body in received_post_bodies:
            for st in json.loads(body).get("steps", []):
                synced_steps[st["stepIndex"]] = st

        # Assert 100% preservation of 7168 B research prose across all 3 PEM variants
        for pem_step_idx in (1, 2, 3):
            assert prose_7168 in synced_steps[pem_step_idx]["contentMd"], f"Prose truncated in PEM step {pem_step_idx}"

        # Assert 100% preservation of structured research args & research prose lines
        step0 = synced_steps[0]
        parsed_eval_cfg = json.loads(step0["toolCalls"][1]["summary"])
        assert parsed_eval_cfg == research_structured_args
        for expected_line in research_text_lines:
            assert expected_line in step0["contentMd"], f"False-positive redaction on: {expected_line}"

        # Two-batch temporal bare assignment tests (both with later --password-env and never adding --password-env)
        for add_later_env in (True, False):
            received_post_bodies.clear()
            CaptureSyncHandler.server_ack = -1
            sub_dir = tmp_p / f"temporal_{add_later_env}"
            sub_dir.mkdir(parents=True, exist_ok=True)
            t_path = sub_dir / "transcript_full.jsonl"
            pw_val = f"TemporalPwSecret_{add_later_env}_1"
            foo_inline = f"TemporalFooInline_{add_later_env}_2"
            foo_line = f"TemporalFooLine_{add_later_env}_3"
            spaced_later = f"TemporalSpacedEnv_{add_later_env}_4"

            batch1 = [
                json.dumps({"step_index": i, "type": "USER_INPUT", "status": "DONE", "content": f"step {i}"})
                for i in range(5)
            ]
            batch1.append(json.dumps({
                "step_index": 5,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "thinking": f"先设 PW='{pw_val}' 与 FOO='{foo_inline}' 再跑评测\\nFOO='{foo_line}'\\n" + (f"CUSTOM_VAR = '{spaced_later}'" if add_later_env else ""),
                "content": "准备执行命令",
            }, ensure_ascii=False))
            t_path.write_text("\\n".join(batch1) + "\\n", encoding="utf-8")

            w_temp = sync_mod.SessionSyncWorker(
                session_cfg={
                    "slug": "redaction-e2e",
                    "source_tool": "agy",
                    "source_session_id": f"conv-temp-{add_later_env}",
                    "transcript_path": str(t_path),
                },
                adapter=adapter,
                transport=transport,
                state_dir=sub_dir / "state",
            )
            r1 = w_temp.sync_once(now_sec=2000.0)
            assert r1["status"] == "ok" and r1["ackStepIndex"] == 5
            b1_wire = "\\n".join(received_post_bodies)
            assert pw_val not in b1_wire
            assert foo_inline not in b1_wire
            assert foo_line not in b1_wire

            if add_later_env:
                received_post_bodies.clear()
                batch2 = [
                    json.dumps({"step_index": i, "type": "USER_INPUT", "status": "DONE", "content": f"step {i}"})
                    for i in range(6, 20)
                ]
                batch2.append(json.dumps({
                    "step_index": 20,
                    "type": "PLANNER_RESPONSE",
                    "status": "DONE",
                    "content": "manage.py provision-viewer --password-env PW --passcode-env CUSTOM_VAR",
                }))
                with t_path.open("a", encoding="utf-8") as fh:
                    fh.write("\\n".join(batch2) + "\\n")
                r2 = w_temp.sync_once(now_sec=2010.0)
                assert r2["status"] == "ok" and r2["ackStepIndex"] == 20
                b2_wire = "\\n".join(received_post_bodies)
                assert pw_val not in b2_wire
                assert foo_inline not in b2_wire
                assert foo_line not in b2_wire
                assert spaced_later not in b2_wire
                # Confirm retroactive cursorless patch updated step 5
                patched_5 = [
                    st for body in received_post_bodies
                    for st in json.loads(body).get("steps", [])
                    if st["stepIndex"] == 5
                ]
                assert len(patched_5) == 1 and "CUSTOM_VAR = [REDACTED]" in patched_5[0]["thinkingText"]
finally:
    httpd.shutdown()
    httpd.server_close()
`,
  );
});

test("15 项工具调用 <= 6144 B、200 KiB 超大单步 <= 24576 B 零占位降级与超大任务列表 <= 12288 B 裁剪", () => {
  const py = findStdlibPython();
  runInlinePython(
    py,
    `
import json, os, sys
sys.path.insert(0, os.environ["SCRIPTS_DIR"])
import agy_session_sync as sync_mod

# 1. 15 full tool calls -> serialized JSON <= 6144 B
huge_calls = [
    {"name": f"tool_call_{i}", "status": "done", "summary": ("中文输出摘要_" + "X" * 60) * 15}
    for i in range(15)
]
trunc_calls = sync_mod.truncate_tool_calls_utf8(huge_calls)
calls_bytes = len(json.dumps(trunc_calls, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
assert calls_bytes <= 6144, f"toolCalls exceeded 6144 B: {calls_bytes}"
assert trunc_calls[-1]["name"] == "more"
assert "已省略" in trunc_calls[-1]["summary"]

# 2. Single >200 KiB raw step -> <= 24576 B step JSON, <= 32768 B wire batch, 0 placeholder degradation
raw_200k = {
    "stepIndex": 0,
    "sourceUpdatedNs": 9999,
    "kind": "assistant",
    "status": "done",
    "createdAtSource": "2026-12-11T02:00:00Z",
    "modelName": "gemini-4-carbon-high",
    "thinkingText": ("深度推理分析实验矩阵与消融结果\\n" + '"' * 20) * 1500,
    "toolCalls": huge_calls,
    "contentMd": ("## 实验详表\\n" + "正文多字节段落与换行转义 \\"quoted\\" 内容\\n") * 2600,
    "inputTokens": 32000,
    "outputTokens": 8192,
    "cacheReadTokens": 16000,
}
raw_total = len(json.dumps(raw_200k, ensure_ascii=False).encode("utf-8"))
assert raw_total > 200 * 1024, f"Fixture must exceed 200 KiB, got {raw_total}"

sanitized = sync_mod.sanitize_and_truncate_step(raw_200k)
step_bytes = len(json.dumps(sanitized, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
assert step_bytes <= 24576, f"Step exceeded 24576 B: {step_bytes}"

envelope_bytes = sync_mod.encode_sync_payload({
    "session": {"slug": "harness-study", "sourceTool": "agy", "sourceSessionId": "00000000-0000-0000-0000-000000000001"},
    "prevAckStepIndex": -1,
    "batchEndStepIndex": 0,
    "steps": [sanitized],
})
assert len(envelope_bytes) <= 32768

# 3. Oversized runtime task list -> <= 12288 B with exact omittedTaskCount
forty_tasks = [
    {
        "id": f"pid-{10000 + i}",
        "title": ("python3 orchestrate_gpu.py --slot " + str(i) + " " + "A" * 500),
        "startedAt": "03:45:12",
        "status": "running",
    }
    for i in range(40)
]
rt = sync_mod.sanitize_and_truncate_runtime({
    "runtimeUpdatedNs": 123456,
    "workspaceLabel": "/Users/alice/Desktop/workspace/demo-project",
    "gitBranch": "main",
    "activeModel": "gemini-4-carbon-high",
    "reportedState": "running",
    "agentCount": 5,
    "runningTasks": forty_tasks,
    "omittedTaskCount": 0,
})
rt_bytes = len(json.dumps(rt, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
assert rt_bytes <= 12288, f"runtime exceeded 12288 B: {rt_bytes}"
assert rt["workspaceLabel"] == "~/Desktop/workspace/demo-project"
assert len(rt["runningTasks"]) + rt["omittedTaskCount"] == 40
assert rt["omittedTaskCount"] >= 24
`,
  );
});

test("服务端全错误码表驱动分流、250 条未完成 open_after 两页拉取、5000 跳号推进、损坏行与空号崩溃恢复及多会话热加载", () => {
  const py = findStdlibPython();
  runInlinePython(
    py,
    `
import json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, os.environ["SCRIPTS_DIR"])
import agy_session_sync as sync_mod

# 1. Table-driven exhaustive classify_sync_error verification
table = [
    (sync_mod.HttpSyncResponse(status=200, body={"ok": True}), "ok"),
    (sync_mod.HttpSyncResponse(status=0, body={}, network_error="URLError"), "transient"),
    (sync_mod.HttpSyncResponse(status=429, body={"error": "rate_limited"}, retry_after_sec=12.0), "transient"),
    (sync_mod.HttpSyncResponse(status=500, body={}), "transient"),
    (sync_mod.HttpSyncResponse(status=502, body={}), "transient"),
    (sync_mod.HttpSyncResponse(status=503, body={"error": "service_unavailable"}), "transient"),
    (sync_mod.HttpSyncResponse(status=504, body={}), "transient"),
    (sync_mod.HttpSyncResponse(status=409, body={"error": "cursor_mismatch"}), "realign"),
    (sync_mod.HttpSyncResponse(status=400, body={"error": "non_contiguous_batch"}), "realign"),
    (sync_mod.HttpSyncResponse(status=413, body={"error": "payload_too_large"}), "split"),
    (sync_mod.HttpSyncResponse(status=400, body={"error": "invalid_step"}), "split"),
    (sync_mod.HttpSyncResponse(status=401, body={"error": "unauthorized"}), "halt"),
    (sync_mod.HttpSyncResponse(status=403, body={"error": "forbidden"}), "halt"),
    (sync_mod.HttpSyncResponse(status=405, body={"error": "method_not_allowed"}), "halt"),
    (sync_mod.HttpSyncResponse(status=410, body={"error": "session_deleted"}), "halt"),
    (sync_mod.HttpSyncResponse(status=409, body={"error": "source_mismatch"}), "halt"),
    *[
        (sync_mod.HttpSyncResponse(status=400, body={"error": code}), "halt")
        for code in (
            "invalid_payload",
            "invalid_slug",
            "invalid_session_meta",
            "invalid_runtime",
            "runtime_too_large",
            "invalid_step_index",
            "duplicate_step_index",
            "invalid_patch_step",
            "future_unknown_code",
        )
    ],
]
for resp, expected in table:
    actual = sync_mod.classify_sync_error(resp)
    assert actual == expected, f"status={resp.status} body={resp.body} -> {actual} != {expected}"

# 2. Invalid slug rejected BEFORE creating any state/lock file
with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    try:
        sync_mod.session_state_paths(tmp_p / "state", "lab/weekly", "agy", "id-1")
    except ValueError:
        pass
    else:
        raise AssertionError("Expected ValueError for multi-segment slug lab/weekly")
    assert not (tmp_p / "state").exists()

# 3. read_git_branch_readonly: normal .git dir, relative linked worktree, detached 40-hex SHA
with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    repo_a = tmp_p / "repo_a"
    (repo_a / ".git").mkdir(parents=True)
    (repo_a / ".git/HEAD").write_text("ref: refs/heads/feat/creation-sync\\n", encoding="utf-8")
    assert sync_mod.read_git_branch_readonly(repo_a) == "feat/creation-sync"

    main_git = tmp_p / "main_repo/.git/worktrees/wt1"
    main_git.mkdir(parents=True)
    (main_git / "HEAD").write_text("ref: refs/heads/wt-branch\\n", encoding="utf-8")
    wt_dir = tmp_p / "main_repo/.worktrees/wt1"
    wt_dir.mkdir(parents=True)
    (wt_dir / ".git").write_text("gitdir: ../../.git/worktrees/wt1\\n", encoding="utf-8")
    assert sync_mod.read_git_branch_readonly(wt_dir) == "wt-branch"

    repo_det = tmp_p / "repo_det"
    (repo_det / ".git").mkdir(parents=True)
    (repo_det / ".git/HEAD").write_text("DEADBEEF0123456789ABCDEF0123456789ABCDEF\\n", encoding="utf-8")
    assert sync_mod.read_git_branch_readonly(repo_det) == "detached@deadbee"

# 4. 250 running open steps across 2 open_after pages -> step 249 transitions running -> done
class MockTransport250:
    def __init__(self):
        self.cursor_calls = []
        self.posts = []
    def get_cursor(self, *, slug, source_tool, source_session_id, open_after=-1):
        self.cursor_calls.append(open_after)
        if open_after == -1:
            return sync_mod.HttpSyncResponse(200, {
                "exists": True,
                "slug": slug,
                "ackStepIndex": 249,
                "maxSourceUpdatedNs": 5_000_000_000_000_000_000,
                "runtimeUpdatedNs": 0,
                "openStepIndices": list(range(0, 200)),
                "hasMoreOpen": True,
                "nextOpenAfter": 199,
                "currentRevision": 250,
            })
        assert open_after == 199
        return sync_mod.HttpSyncResponse(200, {
            "exists": True,
            "slug": slug,
            "ackStepIndex": 249,
            "maxSourceUpdatedNs": 5_000_000_000_000_000_000,
            "runtimeUpdatedNs": 0,
            "openStepIndices": list(range(200, 250)),
            "hasMoreOpen": False,
            "nextOpenAfter": None,
            "currentRevision": 250,
        })
    def post_sync(self, body_bytes):
        payload = json.loads(body_bytes.decode("utf-8"))
        self.posts.append(payload)
        return sync_mod.HttpSyncResponse(200, {"ok": True, "ackStepIndex": 249})

with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    tf250 = tmp_p / "t250.jsonl"
    rows250 = [
        json.dumps({"step_index": i, "type": "PLANNER_RESPONSE", "status": "RUNNING" if i < 249 else "DONE", "content": f"step-{i}"})
        for i in range(250)
    ]
    tf250.write_text("\\n".join(rows250) + "\\n", encoding="utf-8")
    tr250 = MockTransport250()
    w250 = sync_mod.SessionSyncWorker(
        session_cfg={"slug": "open-250", "source_tool": "agy", "source_session_id": "c-250", "transcript_path": str(tf250)},
        adapter=sync_mod.AgyTranscriptAdapter(ps_provider=lambda: []),
        transport=tr250,
        state_dir=tmp_p / "state250",
    )
    res250 = w250.sync_once(now_sec=100.0)
    assert res250["status"] == "ok"
    assert tr250.cursor_calls == [-1, 199], f"Expected 2 open_after pages [-1, 199], got {tr250.cursor_calls}"
    step249_updates = [
        st for p in tr250.posts for st in p.get("steps", []) if st["stepIndex"] == 249
    ]
    assert len(step249_updates) == 1 and step249_updates[0]["status"] == "done"
    assert step249_updates[0]["sourceUpdatedNs"] > 5_000_000_000_000_000_000

# 5. Binary split & single-step placeholder preserving running status + sourceUpdatedNs on invalid_step
class SplitMockTransport:
    def __init__(self):
        self.ack = -1
        self.accepted_steps = {}
    def get_cursor(self, **kw):
        return sync_mod.HttpSyncResponse(200, {"exists": False, "ackStepIndex": -1, "openStepIndices": [], "hasMoreOpen": False})
    def post_sync(self, body_bytes):
        env = json.loads(body_bytes.decode("utf-8"))
        for st in env.get("steps", []):
            if st["stepIndex"] == 1 and "TRIGGER_INVALID" in st["contentMd"]:
                return sync_mod.HttpSyncResponse(400, {"error": "invalid_step", "stepIndex": 1})
        for st in env.get("steps", []):
            self.accepted_steps[st["stepIndex"]] = st
        if "batchEndStepIndex" in env:
            self.ack = env["batchEndStepIndex"]
        return sync_mod.HttpSyncResponse(200, {"ok": True, "ackStepIndex": self.ack})

with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    t_split = tmp_p / "split.jsonl"
    t_split.write_text(
        json.dumps({"step_index": 0, "type": "USER_INPUT", "status": "DONE", "content": "good 0"}) + "\\n" +
        json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "status": "RUNNING", "content": "TRIGGER_INVALID"}) + "\\n" +
        json.dumps({"step_index": 2, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "good 2"}) + "\\n",
        encoding="utf-8",
    )
    tr_sp = SplitMockTransport()
    w_sp = sync_mod.SessionSyncWorker(
        session_cfg={"slug": "split-test", "source_tool": "agy", "source_session_id": "c-sp", "transcript_path": str(t_split)},
        adapter=sync_mod.AgyTranscriptAdapter(ps_provider=lambda: []),
        transport=tr_sp,
        state_dir=tmp_p / "state_sp",
    )
    r_sp = w_sp.sync_once(now_sec=100.0)
    assert r_sp["status"] == "ok" and r_sp["ackStepIndex"] == 2 and r_sp["placeholderDegradedCount"] == 1
    assert tr_sp.accepted_steps[0]["contentMd"] == "good 0"
    assert tr_sp.accepted_steps[2]["contentMd"] == "good 2"
    # Step 1 degraded to placeholder BUT kept status == "running" in openCount so it refreshes when done!
    assert tr_sp.accepted_steps[1]["status"] == "running"
    assert r_sp["openCount"] == 1
    # Now step 1 completes cleanly -> refreshes from placeholder to real done step!
    t_split.write_text(
        json.dumps({"step_index": 0, "type": "USER_INPUT", "status": "DONE", "content": "good 0"}) + "\\n" +
        json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "clean finished 1"}) + "\\n" +
        json.dumps({"step_index": 2, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "good 2"}) + "\\n",
        encoding="utf-8",
    )
    r_sp2 = w_sp.sync_once(now_sec=105.0)
    assert r_sp2["status"] == "ok" and r_sp2["openCount"] == 0
    assert tr_sp.accepted_steps[1]["status"] == "done" and tr_sp.accepted_steps[1]["contentMd"] == "clean finished 1"

# 6. Zero-step 5000-gap bounded sub-interval advance + 10/corrupt/12/late-running(11) + crash recovery + trailing incomplete line
class StatefulMockServer:
    def __init__(self, *, crash_on_first_skip=False):
        self.ack = -1
        self.steps = {}
        self.skipped = set()
        self.crash_on_first_skip = crash_on_first_skip
        self.crashed_once = False
    def get_cursor(self, **kw):
        open_idx = sorted(i for i, s in self.steps.items() if s["status"] == "running")
        return sync_mod.HttpSyncResponse(200, {
            "exists": self.ack >= 0,
            "ackStepIndex": self.ack,
            "maxSourceUpdatedNs": 0,
            "runtimeUpdatedNs": 0,
            "openStepIndices": open_idx,
            "hasMoreOpen": False,
        })
    def post_sync(self, body_bytes):
        assert len(body_bytes) <= sync_mod.MAX_WIRE_BODY_BYTES
        env = json.loads(body_bytes.decode("utf-8"))
        skips = env.get("skippedStepIndices") or []
        assert len(skips) <= 500
        if skips and self.crash_on_first_skip and not self.crashed_once:
            self.crashed_once = True
            raise RuntimeError("SIMULATED_CRASH_DURING_SKIP_POST")
        if "prevAckStepIndex" in env and env["prevAckStepIndex"] is not None:
            assert env["prevAckStepIndex"] == self.ack
            new_ids = {s["stepIndex"] for s in env.get("steps", []) if s["stepIndex"] > self.ack}
            skip_ids = set(skips)
            assert new_ids.isdisjoint(skip_ids)
            assert len(new_ids) + len(skip_ids) == env["batchEndStepIndex"] - self.ack
            self.skipped.update(skip_ids)
            self.ack = env["batchEndStepIndex"]
        for s in env.get("steps", []):
            self.steps[s["stepIndex"]] = s
            self.skipped.discard(s["stepIndex"])
        return sync_mod.HttpSyncResponse(200, {"ok": True, "ackStepIndex": self.ack})

with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    # 6a. 5000 skipped indices (0 -> 5001)
    t_gap5k = tmp_p / "gap5k.jsonl"
    t_gap5k.write_text(
        json.dumps({"step_index": 0, "type": "USER_INPUT", "status": "DONE", "content": "s0"}) + "\\n" +
        json.dumps({"step_index": 5001, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "s5001"}) + "\\n",
        encoding="utf-8",
    )
    srv_5k = StatefulMockServer()
    w_5k = sync_mod.SessionSyncWorker(
        session_cfg={"slug": "gap-5000", "source_tool": "agy", "source_session_id": "c-5k", "transcript_path": str(t_gap5k)},
        adapter=sync_mod.AgyTranscriptAdapter(ps_provider=lambda: []),
        transport=srv_5k,
        state_dir=tmp_p / "st_5k",
        gap_grace_sec=60.0,
    )
    # At t=100, stops at 0 waiting for 60s gap grace
    r_5k_a = w_5k.sync_once(now_sec=100.0)
    assert r_5k_a["ackStepIndex"] == 0
    # At t=165, advances across 1..5000 in 500-entry sub-batches + step 5001
    r_5k_b = w_5k.sync_once(now_sec=165.0)
    assert r_5k_b["ackStepIndex"] == 5001
    assert len(srv_5k.skipped) == 5000 and 5001 in srv_5k.steps

    # 6b. 10 + middle corrupt line + 12 + trailing incomplete line + write-ahead crash recovery + late running(11) -> done(11)
    t_cor = tmp_p / "corrupt.jsonl"
    t_cor.write_text(
        json.dumps({"step_index": 10, "type": "USER_INPUT", "status": "DONE", "content": "s10"}) + "\\n" +
        "{corrupt_middle_json_without_valid_syntax\\n" +
        json.dumps({"step_index": 12, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "s12"}) + "\\n" +
        '{"step_index": 13, "type": "PLANNER_RESPONSE", "content": "half_written_no_newline"',
        encoding="utf-8",
    )
    srv_cor = StatefulMockServer(crash_on_first_skip=True)
    st_cor_dir = tmp_p / "st_cor"

    def make_cor_worker():
        return sync_mod.SessionSyncWorker(
            session_cfg={"slug": "corrupt-gap", "source_tool": "agy", "source_session_id": "c-cor", "transcript_path": str(t_cor)},
            adapter=sync_mod.AgyTranscriptAdapter(ps_provider=lambda: []),
            transport=srv_cor,
            state_dir=st_cor_dir,
            corrupt_grace_sec=30.0,
            gap_grace_sec=60.0,
        )

    w_cor = make_cor_worker()
    # t=100: corrupt line blocks at 10 (0..9 enter gap grace)
    w_cor.sync_once(now_sec=100.0)
    assert srv_cor.ack == -1
    # t=165: corrupt grace (30s) & 0..9 gap grace (60s) expired -> simulates crash AFTER write-ahead persistence!
    try:
        w_cor.sync_once(now_sec=165.0)
    except RuntimeError as exc:
        assert "SIMULATED_CRASH_DURING_SKIP_POST" in str(exc)
    else:
        raise AssertionError("Expected simulated crash")

    # Verify write-ahead state file ALREADY persisted pending_gap_indices on disk before POST!
    st_file, _ = sync_mod.session_state_paths(st_cor_dir, "corrupt-gap", "agy", "c-cor")
    persisted_before_crash = json.loads(st_file.read_text(encoding="utf-8"))
    assert list(range(0, 10)) == persisted_before_crash["pending_gap_indices"]
    assert 11 not in srv_cor.steps  # ZERO fabricated error step for 11!

    # Restart fresh worker -> advances to 10, starts gap grace on 11, then at t=230 skips 11 -> ack=12 (trailing incomplete 13 ignored!)
    w_cor2 = make_cor_worker()
    w_cor2.sync_once(now_sec=166.0)
    assert srv_cor.ack == 10
    r_after_11_grace = w_cor2.sync_once(now_sec=230.0)
    assert r_after_11_grace["ackStepIndex"] == 12
    assert 11 in r_after_11_grace["pendingGaps"]
    assert 11 not in srv_cor.steps and 13 not in srv_cor.steps

    # Now late running(11) arrives AND trailing step 13 finishes its newline!
    t_cor.write_text(
        json.dumps({"step_index": 10, "type": "USER_INPUT", "status": "DONE", "content": "s10"}) + "\\n" +
        "{corrupt_middle_json_without_valid_syntax\\n" +
        json.dumps({"step_index": 12, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "s12"}) + "\\n" +
        json.dumps({"step_index": 13, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "completed s13"}) + "\\n" +
        json.dumps({"step_index": 11, "type": "PLANNER_RESPONSE", "status": "RUNNING", "content": "late running 11"}) + "\\n",
        encoding="utf-8",
    )
    r_late = w_cor2.sync_once(now_sec=235.0)
    assert r_late["ackStepIndex"] == 13
    assert 11 not in r_late["pendingGaps"]
    assert srv_cor.steps[11]["status"] == "running" and srv_cor.steps[11]["contentMd"] == "late running 11"
    assert srv_cor.steps[13]["contentMd"] == "completed s13"

    # Finally step 11 finishes -> updates cleanly to done!
    with t_cor.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({"step_index": 11, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "final done 11"}) + "\\n")
    r_done11 = w_cor2.sync_once(now_sec=240.0)
    assert r_done11["openCount"] == 0
    assert srv_cor.steps[11]["status"] == "done" and srv_cor.steps[11]["contentMd"] == "final done 11"

# 7. Multi-session isolated state files, 410 tombstone per-session halt isolation, config.json mtime hot-reload & install-launchd --no-load
with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    cfg_path = tmp_p / "config.json"
    state_dir = tmp_p / "daemon_state"
    tf_dead = tmp_p / "dead.jsonl"
    tf_live = tmp_p / "live.jsonl"
    tf_hot = tmp_p / "hot.jsonl"
    for p, txt in ((tf_dead, "dead"), (tf_live, "live"), (tf_hot, "hot")):
        p.write_text(json.dumps({"step_index": 0, "type": "USER_INPUT", "status": "DONE", "content": txt}) + "\\n", encoding="utf-8")

    cfg_path.write_text(json.dumps({
        "server_origin": "http://127.0.0.1:9",
        "sync_token": "csync_daemon_tok_123456",
        "sessions": [
            {"slug": "deleted-sess", "source_tool": "agy", "source_session_id": "id-dead", "transcript_path": str(tf_dead)},
            {"slug": "healthy-sess", "source_tool": "agy", "source_session_id": "id-live", "transcript_path": str(tf_live)},
        ],
    }), encoding="utf-8")

    servers = {
        "deleted-sess": "410",
        "healthy-sess": StatefulMockServer(),
        "hot-added-sess": StatefulMockServer(),
    }
    tombstone_calls = {"count": 0}

    class TombstoneTransport:
        def get_cursor(self, **kw):
            tombstone_calls["count"] += 1
            return sync_mod.HttpSyncResponse(410, {"error": "session_deleted"})
        def post_sync(self, body_bytes):
            tombstone_calls["count"] += 1
            return sync_mod.HttpSyncResponse(410, {"error": "session_deleted"})

    def make_transport(_origin, _tok):
        raise AssertionError("Overridden per worker below")

    class RoutingTransport:
        def __init__(self):
            pass
        def get_cursor(self, *, slug, **kw):
            if slug == "deleted-sess":
                return TombstoneTransport().get_cursor(slug=slug, **kw)
            return servers[slug].get_cursor(slug=slug, **kw)
        def post_sync(self, body_bytes):
            slug = json.loads(body_bytes.decode("utf-8"))["session"]["slug"]
            if slug == "deleted-sess":
                return TombstoneTransport().post_sync(body_bytes)
            return servers[slug].post_sync(body_bytes)

    daemon = sync_mod.MultiSessionSyncDaemon(
        config_path=cfg_path,
        state_dir=state_dir,
        adapter_factory=lambda _c: sync_mod.AgyTranscriptAdapter(ps_provider=lambda: []),
        transport_factory=lambda _o, _t: RoutingTransport(),
    )
    tick1 = daemon.tick(now_sec=500.0)
    assert tick1["deleted-sess"]["status"] == "halt" and tick1["deleted-sess"]["reason"] == "session_deleted"
    assert tick1["healthy-sess"]["status"] == "ok" and tick1["healthy-sess"]["ackStepIndex"] == 0
    assert tombstone_calls["count"] == 1

    # Second tick: 410 session stays halted with ZERO further network calls!
    tick2 = daemon.tick(now_sec=505.0)
    assert tick2["deleted-sess"]["status"] == "halted"
    assert tombstone_calls["count"] == 1

    # Hot-reload: use cmd_add CLI to add a 3rd session & verify distinct per-session state files
    os.environ["TEST_SYNC_TOK"] = "csync_daemon_tok_123456"
    rc_add = sync_mod.main([
        "add",
        "--config", str(cfg_path),
        "--slug", "hot-added-sess",
        "--source-tool", "agy",
        "--source-id", "id-hot",
        "--sync-token-env", "TEST_SYNC_TOK",
    ])
    assert rc_add == 0
    # Inject transcript_path for hot-added-sess and bump mtime
    loaded_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    for s in loaded_cfg["sessions"]:
        if s["slug"] == "hot-added-sess":
            s["transcript_path"] = str(tf_hot)
    cfg_path.write_text(json.dumps(loaded_cfg), encoding="utf-8")
    st_now = cfg_path.stat()
    os.utime(cfg_path, ns=(st_now.st_atime_ns, st_now.st_mtime_ns + 5_000_000))

    tick3 = daemon.tick(now_sec=510.0)
    assert tick3["hot-added-sess"]["status"] == "ok" and tick3["hot-added-sess"]["ackStepIndex"] == 0
    state_files = sorted(p.name for p in (state_dir / "sessions").glob("*.json"))
    assert len(state_files) == 3, f"Expected 3 isolated state files, got {state_files}"

    # Verify install-launchd --no-load deploys copy outside Desktop with 0755 & valid plist
    install_dir = tmp_p / "local_share_sync"
    agents_dir = tmp_p / "LaunchAgents"
    rc_ld = sync_mod.main([
        "install-launchd",
        "--config", str(cfg_path),
        "--state-dir", str(state_dir),
        "--install-dir", str(install_dir),
        "--launch-agents-dir", str(agents_dir),
        "--no-load",
    ])
    assert rc_ld == 0
    assert (install_dir / "agy_session_sync.py").is_file()
    assert (install_dir / "multi_source.py").is_file()
    assert (agents_dir / "com.wangjinghong.agy-session-sync.plist").is_file()
`,
  );
});
test("R1..R5 回归：replace-session/--restore-db 游标回退自动对账与 reset CLI、增量扫描与脱敏缓存、etime 心跳节流、HTTPS/禁重定向与异常容错", () => {
  const py = findStdlibPython();
  runInlinePython(
    py,
    `
import http.server, json, os, socketserver, subprocess, sys, tempfile, threading
from pathlib import Path
from unittest import mock
sys.path.insert(0, os.environ["SCRIPTS_DIR"])
import agy_session_sync as sync_mod

# 1. Verify classify_sync_error: invalid_patch_step is 'halt' on forward requests, 'realign' on patch requests (R1)
resp_ips = sync_mod.HttpSyncResponse(400, {"error": "invalid_patch_step"})
assert sync_mod.classify_sync_error(resp_ips, is_patch_request=False) == "halt"
assert sync_mod.classify_sync_error(resp_ips, is_patch_request=True) == "realign"

# 2. R1 end-to-end: server replace-session (ack -> -1) while local step 2 transitions RUNNING -> DONE,
#    AND worker restart after --restore-db (ack 4 -> 1), PLUS 'reset --slug' unhalt CLI!
class ReplaceableMockServer:
    def __init__(self):
        self.exists = False
        self.ack = -1
        self.rev = 0
        self.steps = {}
        self.force_source_mismatch = False
    def replace_session(self):
        self.exists = True
        self.ack = -1
        self.rev = 0
        self.steps = {}
    def restore_db_to_ack(self, target_ack):
        self.ack = target_ack
        self.rev = target_ack + 1
        self.steps = {k: v for k, v in self.steps.items() if k <= target_ack}
    def get_cursor(self, **kw):
        if self.force_source_mismatch:
            return sync_mod.HttpSyncResponse(409, {"error": "source_mismatch"})
        open_idx = sorted(i for i, s in self.steps.items() if s["status"] == "running")
        return sync_mod.HttpSyncResponse(200, {
            "exists": self.exists,
            "ackStepIndex": self.ack,
            "maxSourceUpdatedNs": max((s["sourceUpdatedNs"] for s in self.steps.values()), default=0),
            "runtimeUpdatedNs": 0,
            "openStepIndices": open_idx,
            "hasMoreOpen": False,
            "currentRevision": self.rev,
        })
    def post_sync(self, body_bytes):
        if self.force_source_mismatch:
            return sync_mod.HttpSyncResponse(409, {"error": "source_mismatch"})
        env = json.loads(body_bytes.decode("utf-8"))
        steps = env.get("steps") or []
        if "prevAckStepIndex" not in env or env["prevAckStepIndex"] is None:
            # Server rule (services.py:1020): cursorless patch rejected with 400 invalid_patch_step if any idx > ack
            if not self.exists or any(not (0 <= s["stepIndex"] <= self.ack) for s in steps):
                return sync_mod.HttpSyncResponse(400, {"error": "invalid_patch_step"})
        else:
            if env["prevAckStepIndex"] != self.ack:
                return sync_mod.HttpSyncResponse(409, {"error": "cursor_mismatch", "ackStepIndex": self.ack})
            self.exists = True
            self.ack = env["batchEndStepIndex"]
        for s in steps:
            self.rev += 1
            self.steps[s["stepIndex"]] = s
        return sync_mod.HttpSyncResponse(200, {
            "ok": True,
            "ackStepIndex": self.ack,
            "currentRevision": self.rev,
            "maxSourceUpdatedNs": max((s["sourceUpdatedNs"] for s in self.steps.values()), default=0),
        })

with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    tf = tmp_p / "r1.jsonl"
    state_dir = tmp_p / "state_r1"
    srv = ReplaceableMockServer()

    def write_steps(step2_status):
        rows = [
            json.dumps({"step_index": i, "type": "PLANNER_RESPONSE", "status": step2_status if i == 2 else "DONE", "content": f"msg-{i}-{step2_status if i == 2 else 'ok'}"})
            for i in range(5)
        ]
        tf.write_text("\\n".join(rows) + "\\n", encoding="utf-8")

    write_steps("RUNNING")
    adapter = sync_mod.AgyTranscriptAdapter(ps_provider=lambda: [])
    w1 = sync_mod.SessionSyncWorker(
        session_cfg={"slug": "r1-sess", "source_tool": "agy", "source_session_id": "id-r1", "transcript_path": str(tf)},
        adapter=adapter,
        transport=srv,
        state_dir=state_dir,
    )
    res_init = w1.sync_once(now_sec=100.0)
    assert res_init["status"] == "ok" and res_init["ackStepIndex"] == 4 and srv.steps[2]["status"] == "running"

    # Simulate station owner running 'replace-session' (ack -> -1) while local step 2 transitions RUNNING -> DONE!
    srv.replace_session()
    write_steps("DONE")
    res_after_replace = w1.sync_once(now_sec=110.0)
    assert res_after_replace["status"] == "ok", f"Expected auto-realign recovery, got {res_after_replace}"
    assert res_after_replace["ackStepIndex"] == 4
    assert sorted(srv.steps.keys()) == [0, 1, 2, 3, 4]
    assert srv.steps[2]["status"] == "done"

    # Simulate '--restore-db' back to ack=1 AND daemon process restart (new SessionSyncWorker instance)
    srv.restore_db_to_ack(1)
    w_restarted = sync_mod.SessionSyncWorker(
        session_cfg={"slug": "r1-sess", "source_tool": "agy", "source_session_id": "id-r1", "transcript_path": str(tf)},
        adapter=adapter,
        transport=srv,
        state_dir=state_dir,
    )
    res_restarted = w_restarted.sync_once(now_sec=120.0)
    assert res_restarted["status"] == "ok" and res_restarted["ackStepIndex"] == 4
    assert sorted(srv.steps.keys()) == [0, 1, 2, 3, 4]

    # Trigger halt ('source_mismatch'), then verify 'reset --slug r1-sess' CLI clears halt and resumes syncing
    srv.force_source_mismatch = True
    w_halt = sync_mod.SessionSyncWorker(
        session_cfg={"slug": "r1-sess", "source_tool": "agy", "source_session_id": "id-r1", "transcript_path": str(tf)},
        adapter=adapter,
        transport=srv,
        state_dir=state_dir,
    )
    res_h = w_halt.sync_once(now_sec=130.0)
    assert res_h["status"] == "halt" and res_h["reason"] == "source_mismatch"

    cfg_file = tmp_p / "cfg_r1.json"
    cfg_file.write_text(json.dumps({
        "server_origin": "https://www.wangjinghong.com",
        "sync_token": "csync_test1234567890",
        "sessions": [{"slug": "r1-sess", "source_tool": "agy", "source_session_id": "id-r1", "transcript_path": str(tf)}],
    }), encoding="utf-8")
    assert sync_mod.main(["reset", "--config", str(cfg_file), "--state-dir", str(state_dir), "--slug", "r1-sess"]) == 0

    srv.force_source_mismatch = False
    res_unhalted = w_halt.sync_once(now_sec=135.0)
    assert res_unhalted["status"] == "ok" and res_unhalted["ackStepIndex"] == 4

# 3. R2 + R3: Incremental tail scan + per-step sanitization cache + runtime fingerprint ignoring volatile ps etime
with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    tf_inc = tmp_p / "inc.jsonl"
    initial_30 = [
        json.dumps({"step_index": i, "type": "PLANNER_RESPONSE", "status": "DONE", "content": ("研究记录段落 " * 30) + str(i)}, ensure_ascii=False)
        for i in range(30)
    ]
    tf_inc.write_text("\\n".join(initial_30) + "\\n", encoding="utf-8")
    initial_file_size = tf_inc.stat().st_size

    etime_box = ["00:10"]
    def dynamic_ps():
        return [
            (500, 1, "01:00:00", "agy --conversation=id-inc"),
            (501, 500, etime_box[0], "python3 train.py --epochs 10"),
        ]

    class CountingServer(ReplaceableMockServer):
        def __init__(self):
            super().__init__()
            self.runtime_posts = 0
        def post_sync(self, body_bytes):
            env = json.loads(body_bytes.decode("utf-8"))
            if "runtime" in env and env["runtime"] is not None:
                self.runtime_posts += 1
            return super().post_sync(body_bytes)

    srv_inc = CountingServer()
    ad_inc = sync_mod.AgyTranscriptAdapter(ps_provider=dynamic_ps)
    w_inc = sync_mod.SessionSyncWorker(
        session_cfg={"slug": "inc-sess", "source_tool": "agy", "source_session_id": "id-inc", "transcript_path": str(tf_inc)},
        adapter=ad_inc,
        transport=srv_inc,
        state_dir=tmp_p / "st_inc",
        heartbeat_interval_sec=60.0,
    )

    # Tick 1 (t=100): reads full file once, sanitizes 30 steps, sends 1 runtime packet
    w_inc.sync_once(now_sec=100.0)
    bytes_after_t1 = ad_inc.bytes_read_total
    assert bytes_after_t1 == initial_file_size
    assert w_inc.sanitize_call_count == 30
    assert srv_inc.runtime_posts == 1

    # Tick 2 (t=105): unchanged file, ps etime advanced to 00:15 -> 0 bytes read, 0 sanitize calls, 0 runtime posts!
    etime_box[0] = "00:15"
    w_inc.sync_once(now_sec=105.0)
    assert ad_inc.bytes_read_total == bytes_after_t1, "Expected 0 disk read when transcript unchanged"
    assert w_inc.sanitize_call_count == 30, "Expected 0 re-sanitization of cached steps"
    assert srv_inc.runtime_posts == 1, "Volatile ps etime must not trigger runtime POST before 60s heartbeat"

    # Tick 3 (t=110): append 1 new line -> reads ONLY 64B guard + new line (<< initial_file_size) and sanitizes ONLY 1 step!
    appended_line = json.dumps({"step_index": 30, "type": "PLANNER_RESPONSE", "status": "DONE", "content": "new step 30"}) + "\\n"
    with tf_inc.open("a", encoding="utf-8") as fh:
        fh.write(appended_line)
    st_inc = tf_inc.stat()
    os.utime(tf_inc, ns=(st_inc.st_atime_ns, st_inc.st_mtime_ns + 5_000_000))
    etime_box[0] = "00:20"
    r_t3 = w_inc.sync_once(now_sec=110.0)
    delta_read = ad_inc.bytes_read_total - bytes_after_t1
    assert delta_read <= len(appended_line.encode("utf-8")) + 64
    assert delta_read < initial_file_size // 5
    assert w_inc.sanitize_call_count == 31
    assert r_t3["ackStepIndex"] == 30
    assert srv_inc.runtime_posts == 1

    # Tick 4 (t=161): 60s heartbeat elapsed -> sends scheduled heartbeat runtime packet
    etime_box[0] = "01:11"
    w_inc.sync_once(now_sec=161.0)
    assert srv_inc.runtime_posts == 2

# 4. R4: Non-loopback HTTPS enforcement & 3xx redirect blocking (zero Authorization header leak)
for bad_origin in ("http://www.wangjinghong.com", "http://example.com:8000", "ftp://localhost", "https://example.com/subpath"):
    try:
        sync_mod.validate_server_origin(bad_origin)
    except ValueError:
        pass
    else:
        raise AssertionError(f"Expected ValueError for {bad_origin}")

assert sync_mod.validate_server_origin("https://www.wangjinghong.com/") == "https://www.wangjinghong.com"
assert sync_mod.validate_server_origin("http://127.0.0.1:8000/") == "http://127.0.0.1:8000"
assert sync_mod.validate_server_origin("http://localhost:8000") == "http://localhost:8000"

leak_hits = []
class LeakTargetHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args): pass
    def do_GET(self):
        leak_hits.append(self.headers.get("Authorization"))
        self.send_response(200)
        self.end_headers()

class RedirectOriginHandler(http.server.BaseHTTPRequestHandler):
    target_url = ""
    def log_message(self, fmt, *args): pass
    def do_GET(self):
        self.send_response(302)
        self.send_header("Location", RedirectOriginHandler.target_url)
        self.end_headers()

srv_leak = socketserver.TCPServer(("127.0.0.1", 0), LeakTargetHandler)
srv_redir = socketserver.TCPServer(("127.0.0.1", 0), RedirectOriginHandler)
RedirectOriginHandler.target_url = f"http://127.0.0.1:{srv_leak.server_address[1]}/steal"
threading.Thread(target=srv_leak.serve_forever, daemon=True).start()
threading.Thread(target=srv_redir.serve_forever, daemon=True).start()
try:
    tr_redir = sync_mod.UrllibSyncTransport(f"http://127.0.0.1:{srv_redir.server_address[1]}", "csync_secret_do_not_redirect")
    resp_302 = tr_redir.get_cursor(slug="s", source_tool="agy", source_session_id="1")
    assert resp_302.status == 302
    assert sync_mod.classify_sync_error(resp_302) == "halt"
    assert leak_hits == [], f"Redirect target must NEVER receive Authorization header, got {leak_hits}"
finally:
    srv_redir.shutdown(); srv_redir.server_close()
    srv_leak.shutdown(); srv_leak.server_close()

# 5. R5: ps TimeoutExpired & malformed config.json hot-reload survival
with mock.patch("subprocess.run", side_effect=subprocess.TimeoutExpired(cmd="ps", timeout=5)):
    assert sync_mod.AgyTranscriptAdapter._default_ps_snapshot() == []

with tempfile.TemporaryDirectory() as tmp:
    tmp_p = Path(tmp)
    cfg_p = tmp_p / "config.json"
    tf_ok = tmp_p / "ok.jsonl"
    tf_ok.write_text(json.dumps({"step_index": 0, "type": "USER_INPUT", "status": "DONE", "content": "hi"}) + "\\n", encoding="utf-8")
    cfg_p.write_text(json.dumps({
        "server_origin": "http://127.0.0.1:8000",
        "sync_token": "csync_tok123",
        "sessions": [{"slug": "survive-sess", "source_tool": "agy", "source_session_id": "id-s", "transcript_path": str(tf_ok)}],
    }), encoding="utf-8")
    srv_s = ReplaceableMockServer()
    dm = sync_mod.MultiSessionSyncDaemon(
        config_path=cfg_p,
        state_dir=tmp_p / "st_dm",
        adapter_factory=lambda _c: sync_mod.AgyTranscriptAdapter(ps_provider=lambda: []),
        transport_factory=lambda _o, _t: srv_s,
    )
    assert dm.tick(now_sec=100.0)["survive-sess"]["status"] == "ok"

    # Half-written invalid JSON on disk -> daemon logs warning and retains active worker without crashing!
    cfg_p.write_text("{half_saved_invalid_json", encoding="utf-8")
    st_c = cfg_p.stat()
    os.utime(cfg_p, ns=(st_c.st_atime_ns, st_c.st_mtime_ns + 5_000_000))
    res_survive = dm.tick(now_sec=105.0)
    assert res_survive["survive-sess"]["status"] == "ok"

    # 6. macOS TLS CA fallback + malformed token ints + runtime heartbeat invalid_patch_step realign + 2-chunk patch 502 no false rollback
    ctx = sync_mod._build_verified_ssl_context()
    assert ctx.verify_mode != 0 and ctx.cert_store_stats().get("x509_ca", 0) > 0
    assert sync_mod._safe_nonneg_int("not-an-int") == 0
    assert sync_mod._safe_nonneg_int(True) == 0
    assert sync_mod._safe_nonneg_int("128") == 128

    with tempfile.TemporaryDirectory() as tmp2:
        t2_p = Path(tmp2)
        tf_mal = t2_p / "mal_tok.jsonl"
        tf_mal.write_text(json.dumps({
            "step_index": 0,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "content": "ok",
            "input_tokens": "bad_str",
            "output_tokens": {"bad": 1},
            "cache_read_tokens": -5,
        }) + "\\n", encoding="utf-8")
        srv_mal = ReplaceableMockServer()
        w_mal = sync_mod.SessionSyncWorker(
            session_cfg={"slug": "mal-tok", "source_tool": "agy", "source_session_id": "id-m", "transcript_path": str(tf_mal)},
            adapter=sync_mod.AgyTranscriptAdapter(ps_provider=lambda: []),
            transport=srv_mal,
            state_dir=t2_p / "st_m",
            heartbeat_interval_sec=60.0,
        )
        assert w_mal.sync_once(now_sec=100.0)["status"] == "ok"
        assert srv_mal.steps[0]["inputTokens"] == 0

        # Idle session server row vanished (exists=False, ack=-1) -> 60s cursorless runtime heartbeat triggers auto-realign!
        srv_mal.exists = False
        srv_mal.ack = -1
        srv_mal.steps = {}
        r_hb_realign = w_mal.sync_once(now_sec=170.0)
        assert r_hb_realign["status"] == "ok" and r_hb_realign["ackStepIndex"] == 0 and 0 in srv_mal.steps

        # 7. Multi-session PID isolation: generic set -euo pipefail or explicit --conversation=<other_id> never bleeds tasks across sessions
        tf_pid = t2_p / "pid_iso.jsonl"
        tf_pid.write_text(
            json.dumps({
                "step_index": 0,
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "content": "launching slot",
                "tool_calls": [{
                    "name": "run_command",
                    "args": {"CommandLine": "set -euo pipefail\\npython3 -u benchmarks/run_benchmark_suite.py --session-tag slot_1"},
                }],
            }) + "\\n" +
            json.dumps({
                "step_index": 1,
                "type": "GENERIC",
                "status": "RUNNING",
                "content": "Tool is running as a background task with task id: conv-target/task-1",
            }) + "\\n",
            encoding="utf-8",
        )
        fake_ps = [
            (100, 1, "10:00", "agy --dangerously-skip-permissions --conversation=7eabb690-6324-404a-83b6-8f8aedf1f15f"),
            (101, 100, "00:15", "zsh -c set -euo pipefail\\\\012deploy_other_project.sh"),
            (200, 1, "20:00", "agy --dangerously-skip-permissions -c"),
            (201, 200, "05:00", "zsh -c set -euo pipefail\\\\012python3 -u benchmarks/run_benchmark_suite.py --session-tag slot_1"),
        ]
        iso_adapter = sync_mod.AgyTranscriptAdapter(ps_provider=lambda: fake_ps)
        iso_res = iso_adapter.scan(
            {
                "slug": "harness-study",
                "source_tool": "agy",
                "source_session_id": "00000000-0000-0000-0000-000000000001",
                "transcript_path": str(tf_pid),
            },
            corrupt_first_seen={},
            ignored_corrupt_offsets=set(),
            corrupt_grace_sec=3.0,
            now_sec=100.0,
        )
        task_ids = [t["id"] for t in iso_res.raw_runtime["runningTasks"]]
        assert task_ids == ["pid-201"], f"Cross-session PID bleed detected: {iso_res.raw_runtime['runningTasks']}"
`,
  );
});

test("同页合并任意数量的 agy / Codex / Claude Code 会话：固定位置、重试重启、编号表保护与采集范围", () => {
  const res = spawnSync(findStdlibPython(), ["-B", "-m", "unittest", "test_multi_source"], {
    cwd: SCRIPTS_DIR,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
});

test("本机远程输入执行器：四层忙检测、两阶段启动屏障、防毒丸、环境变量剥离、超时终止与多源下标映射", () => {
  const res = spawnSync(findStdlibPython(), ["-B", "-m", "unittest", "test_remote_input"], {
    cwd: SCRIPTS_DIR,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
});
