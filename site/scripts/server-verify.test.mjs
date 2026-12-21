import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  discoverNoteSlugs,
  updateNoteSlugs,
} from "./update-note-slugs.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const SERVER_DIR = resolve(SITE_DIR, "server");
const DEFAULT_VENV_DIR = resolve(SITE_DIR, ".venv");
const MANAGE_PY = resolve(SERVER_DIR, "manage.py");
const REQUIREMENTS_TXT = resolve(SERVER_DIR, "requirements.txt");

function venvPythonPath(venvDir = DEFAULT_VENV_DIR) {
  return process.platform === "win32"
    ? resolve(venvDir, "Scripts", "python.exe")
    : resolve(venvDir, "bin", "python");
}

function isVenvPythonCompatible(pythonBin) {
  const probe = spawnSync(
    pythonBin,
    ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)"],
    { encoding: "utf8" },
  );
  return probe.status === 0;
}

function isBasePythonCompatible(pythonBin) {
  const probe = spawnSync(
    pythonBin,
    [
      "-c",
      "import sys, venv, ensurepip; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)",
    ],
    { encoding: "utf8" },
  );
  return probe.status === 0;
}

function findBasePython(env = process.env) {
  const explicitPython = (env.SITE_PYTHON ?? "").trim();
  if (explicitPython) {
    if (!isBasePythonCompatible(explicitPython)) {
      throw new Error(
        `显式指定的 SITE_PYTHON 不可用或低于 Python 3.12（需包含 venv 与 ensurepip 模块）: ${explicitPython}`,
      );
    }
    return explicitPython;
  }

  const candidates = [
    "python3.12",
    "python3.13",
    "python3.14",
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
    "python3",
  ];

  for (const candidate of candidates) {
    if (isBasePythonCompatible(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "未找到可用的 Python >= 3.12（需包含 venv 与 ensurepip 模块）；可通过 SITE_PYTHON 指定解释器路径。",
  );
}

function runChecked(bin, args, options = {}) {
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    ...options,
  });
  if (result.status !== 0) {
    const details = [
      `Command failed (${result.status ?? "signal"}): ${bin} ${args.join(" ")}`,
      result.stdout ? `--- stdout ---\n${result.stdout}` : "",
      result.stderr ? `--- stderr ---\n${result.stderr}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    throw new Error(details);
  }
  return result;
}

function ensureServerVenv({
  venvDir = DEFAULT_VENV_DIR,
  requirementsPath = REQUIREMENTS_TXT,
  env = process.env,
} = {}) {
  const python = venvPythonPath(venvDir);

  if (existsSync(venvDir)) {
    if (!existsSync(python) || !isVenvPythonCompatible(python)) {
      throw new Error(
        `检测到已有虚拟环境不可用或 Python 版本低于 3.12: ${venvDir}。请手动删除该目录后重试，或使用 SITE_PYTHON 指定 Python >= 3.12 重新创建。`,
      );
    }
  } else {
    runChecked(findBasePython(env), ["-m", "venv", venvDir], { cwd: SITE_DIR });
  }

  const stampPath = resolve(venvDir, ".requirements.sha256");
  const expectedHash = createHash("sha256")
    .update(readFileSync(requirementsPath))
    .digest("hex");

  if (
    !existsSync(stampPath) ||
    readFileSync(stampPath, "utf8").trim() !== expectedHash
  ) {
    runChecked(
      python,
      [
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--retries",
        "3",
        "--timeout",
        "30",
        "-r",
        requirementsPath,
      ],
      { cwd: SITE_DIR },
    );
    writeFileSync(stampPath, `${expectedHash}\n`, "utf8");
  }

  return python;
}

test("显式设置不兼容 SITE_PYTHON 时立即报错而不静默回退", () => {
  assert.throws(
    () => findBasePython({ SITE_PYTHON: "/nonexistent/python3.12" }),
    /SITE_PYTHON/,
  );
});

test("已有不兼容虚拟环境时报错提示且绝不删除用户目录", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "site-venv-guard-"));
  const fakeVenv = join(tempRoot, ".venv");
  const binDir = join(
    fakeVenv,
    process.platform === "win32" ? "Scripts" : "bin",
  );
  mkdirSync(binDir, { recursive: true });
  const sentinelFile = join(fakeVenv, "keep-me.txt");
  writeFileSync(sentinelFile, "user data", "utf8");

  if (process.platform !== "win32") {
    const fakePy = join(binDir, "python");
    writeFileSync(fakePy, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(fakePy, 0o755);
  }

  try {
    assert.throws(
      () => ensureServerVenv({ venvDir: fakeVenv }),
      /SITE_PYTHON/,
    );
    assert.equal(existsSync(sentinelFile), true);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

function validateCreationWorkRecord(stem, workRecord) {
  assert.ok(
    workRecord && typeof workRecord === "object" && !Array.isArray(workRecord),
    `Creation record "${stem}" must be a JSON object`,
  );
  assert.equal(workRecord.slug, stem);
  assert.equal("commentSlug" in workRecord, false);
  assert.match(String(workRecord.createdAt ?? ""), /^\d{4}-\d{2}-\d{2}$/);
  for (const requiredStr of ["tag", "title", "summary", "coverAlt", "finalStageId"]) {
    assert.equal(typeof workRecord[requiredStr], "string", `${stem}.${requiredStr} must be string`);
    assert.ok(workRecord[requiredStr].trim().length > 0, `${stem}.${requiredStr} must not be empty`);
  }
  const mediaPrefix = `/creation-media/${stem}/`;
  assert.equal(typeof workRecord.coverSrc, "string");
  assert.ok(
    workRecord.coverSrc.startsWith(mediaPrefix),
    `${stem}.coverSrc must live under ${mediaPrefix}`,
  );
  assert.match(workRecord.coverSrc, /\.v\d+\.(?:webp|png|jpe?g)$/);
  assert.equal(typeof workRecord.neteaseUrl, "string");
  assert.match(workRecord.neteaseUrl, /^https:\/\/music\.163\.com\/song\?id=\d+/);

  assert.ok(Array.isArray(workRecord.highlights) && workRecord.highlights.length > 0);
  for (const hl of workRecord.highlights) {
    assert.ok(typeof hl === "string" && hl.trim().length > 0);
  }

  assert.ok(Array.isArray(workRecord.stages) && workRecord.stages.length > 0);
  const stageIds = new Set();
  let finalStage = null;
  for (const stage of workRecord.stages) {
    assert.ok(stage && typeof stage === "object");
    for (const field of ["id", "stepLabel", "title", "meta", "verdict", "story", "audioSrc"]) {
      assert.ok(typeof stage[field] === "string" && stage[field].trim().length > 0);
    }
    assert.equal(stageIds.has(stage.id), false, `Duplicate stage id "${stage.id}" in ${stem}`);
    stageIds.add(stage.id);
    assert.ok(
      stage.audioSrc.startsWith(mediaPrefix),
      `${stem} stage "${stage.id}" audioSrc must live under ${mediaPrefix}`,
    );
    assert.match(stage.audioSrc, /\.v\d+\.m4a$/);
    assert.equal(typeof stage.durationSec, "number");
    assert.ok(Number.isFinite(stage.durationSec) && stage.durationSec > 0);
    assert.equal(typeof stage.isFinal, "boolean");
    if (stage.id === workRecord.finalStageId) {
      finalStage = stage;
    }
  }
  assert.ok(finalStage !== null, `${stem}.finalStageId "${workRecord.finalStageId}" not found in stages`);
  assert.equal(finalStage.isFinal, true, `${stem} final stage "${finalStage.id}" must have isFinal=true`);

  assert.ok(Array.isArray(workRecord.lyrics));
  let prevTimeSec = -1;
  for (const line of workRecord.lyrics) {
    assert.ok(line && typeof line === "object");
    assert.equal(typeof line.timeSec, "number");
    assert.ok(Number.isFinite(line.timeSec) && line.timeSec >= 0);
    assert.ok(
      line.timeSec > prevTimeSec,
      `${stem} lyrics timeSec must strictly increase (${line.timeSec} <= ${prevTimeSec})`,
    );
    assert.ok(
      line.timeSec <= finalStage.durationSec,
      `${stem} lyric timeSec ${line.timeSec} exceeds finalStage.durationSec ${finalStage.durationSec}`,
    );
    assert.ok(typeof line.en === "string" && line.en.trim().length > 0);
    assert.ok(typeof line.zh === "string" && line.zh.trim().length > 0);
    prevTimeSec = line.timeSec;
  }
}

test("content/creations/*.json 满足作品结构、独立媒体前缀与单调时间轴歌词通用契约", () => {
  const creationsDir = resolve(SITE_DIR, "content", "creations");
  const jsonEntries = readdirSync(creationsDir, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".json"),
  );
  assert.ok(jsonEntries.length > 0, "expected at least one creation JSON under site/content/creations/");

  for (const entry of jsonEntries) {
    const stem = entry.name.slice(0, -5);
    const workRecord = JSON.parse(readFileSync(resolve(creationsDir, entry.name), "utf8"));
    validateCreationWorkRecord(stem, workRecord);
  }

  // 反例校验：缺 finalStageId 匹配、跨 slug 媒体前缀或非递增歌词时间戳均必须拦截
  const sample = JSON.parse(
    readFileSync(resolve(creationsDir, jsonEntries[0].name), "utf8"),
  );
  const sampleStem = jsonEntries[0].name.slice(0, -5);
  assert.throws(() =>
    validateCreationWorkRecord(sampleStem, { ...sample, finalStageId: "no-such-stage" }),
  );
  assert.throws(() =>
    validateCreationWorkRecord(sampleStem, {
      ...sample,
      coverSrc: "/creation-media/other-slug/cover.v1.webp",
    }),
  );
  assert.throws(() =>
    validateCreationWorkRecord(sampleStem, {
      ...sample,
      lyrics: [
        { timeSec: 20, en: "a", zh: "甲" },
        { timeSec: 15, en: "b", zh: "乙" },
      ],
    }),
  );
});

test("update-note-slugs.mjs 保持 comments/note_slugs.json 与 content/notes/*.md 及 content/creations/*.json 完全同步", () => {
  assert.equal(updateNoteSlugs({ check: true }), false);
  const repoSlugs = discoverNoteSlugs();
  assert.ok(repoSlugs.length > 0);
  assert.ok(repoSlugs.includes("creation-up-to-the-moon"));

  const scratch = mkdtempSync(join(tmpdir(), "site-note-slugs-"));
  try {
    const notesDir = join(scratch, "notes");
    const manifestFile = join(scratch, "note_slugs.json");
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(join(notesDir, "zeta-post.md"), "# z\n", "utf8");
    writeFileSync(join(notesDir, "alpha-post.md"), "# a\n", "utf8");

    assert.throws(
      () => updateNoteSlugs({ check: true, notesDir, manifestFile }),
      /node site\/scripts\/update-note-slugs\.mjs/,
    );

    assert.equal(
      updateNoteSlugs({ check: false, notesDir, manifestFile }),
      true,
    );
    assert.deepEqual(JSON.parse(readFileSync(manifestFile, "utf8")), [
      "alpha-post",
      "zeta-post",
    ]);
    assert.equal(
      updateNoteSlugs({ check: true, notesDir, manifestFile }),
      false,
    );

    // 兄弟目录 creations/*.json 自动派生 creation-<slug> 并做严格校验
    const creationsDir = join(scratch, "creations");
    mkdirSync(creationsDir, { recursive: true });
    writeFileSync(
      join(creationsDir, "moon-song.json"),
      JSON.stringify({ slug: "moon-song", title: "Moon Song" }),
      "utf8",
    );
    assert.throws(
      () => updateNoteSlugs({ check: true, notesDir, manifestFile }),
      /site\/content\/creations\/\*\.json/,
    );
    const analyticsManifestFile = join(scratch, "content_manifest.json");
    assert.equal(
      updateNoteSlugs({
        check: false,
        notesDir,
        manifestFile,
        analyticsManifestFile,
      }),
      true,
    );
    assert.deepEqual(JSON.parse(readFileSync(manifestFile, "utf8")), [
      "alpha-post",
      "creation-moon-song",
      "zeta-post",
    ]);
    assert.deepEqual(
      JSON.parse(readFileSync(analyticsManifestFile, "utf8")),
      {
        notes: ["alpha-post", "zeta-post"],
        creations: ["moon-song"],
      },
    );

    for (const [badCreationFile, badContent, expectedPattern] of [
      ["UpperCase.json", '{"slug":"UpperCase"}', /Invalid creation slug/],
      ["bad space.json", '{"slug":"bad space"}', /Invalid creation slug/],
      ["bad.dot.json", '{"slug":"bad.dot"}', /Invalid creation slug/],
      [`${"a".repeat(112)}.json`, JSON.stringify({ slug: "a".repeat(112) }), /Invalid creation slug/],
      ["online.json", '{"slug":"online"}', /Reserved creation slug/],
      ["harness-study.json", '{"slug":"harness-study"}', /Reserved creation slug/],
      ["random.json", '{"slug":"random"}', /Reserved creation slug/],
      ["broken.json", "{not-json", /Invalid JSON/],
      ["mismatch.json", '{"slug":"other-slug"}', /does not match filename/],
    ]) {
      const badCreationPath = join(creationsDir, badCreationFile);
      writeFileSync(badCreationPath, badContent, "utf8");
      try {
        assert.throws(() => discoverNoteSlugs(notesDir), expectedPattern);
      } finally {
        rmSync(badCreationPath, { force: true });
      }
    }

    // 碰撞校验：若札记中已存在同名 creation-moon-song.md，必须报错拦截
    const collidingNote = join(notesDir, "creation-moon-song.md");
    writeFileSync(collidingNote, "# collision\n", "utf8");
    try {
      assert.throws(() => discoverNoteSlugs(notesDir), /Duplicate comment slug/);
    } finally {
      rmSync(collidingNote, { force: true });
    }

    // 显式传入不存在的 creationsDir 时必须报错而不静默忽略
    assert.throws(
      () => discoverNoteSlugs(notesDir, { creationsDir: join(scratch, "missing-creations") }),
      /Creations content directory not found/,
    );

    for (const invalidFile of [
      "bad space.md",
      "bad.dot.md",
      `${"a".repeat(121)}.md`,
    ]) {
      const badPath = join(notesDir, invalidFile);
      writeFileSync(badPath, "# bad\n", "utf8");
      try {
        assert.throws(
          () => discoverNoteSlugs(notesDir),
          /Invalid note slug/,
        );
      } finally {
        rmSync(badPath, { force: true });
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test(
  "site/server Django check、迁移一致性校验与单元测试全部通过",
  { timeout: 180_000 },
  () => {
    const python = ensureServerVenv();
    const scratchDir = mkdtempSync(join(tmpdir(), "site-server-verify-"));

    try {
      const env = {
        ...process.env,
        DJANGO_DOTENV_PATH: join(scratchDir, ".env.isolated"),
        DJANGO_DEBUG: "true",
        SQLITE_PATH: join(scratchDir, "verify.sqlite3"),
        DJANGO_CACHE_PATH: join(scratchDir, "cache"),
        EMAIL_FILE_PATH: join(scratchDir, "mail"),
      };
      delete env.DJANGO_SECRET_KEY;
      delete env.DJANGO_ALLOWED_HOSTS;
      delete env.DJANGO_EMAIL_BACKEND;

      runChecked(python, [MANAGE_PY, "check"], { cwd: SERVER_DIR, env });

      runChecked(
        python,
        [MANAGE_PY, "makemigrations", "--check", "--dry-run"],
        { cwd: SERVER_DIR, env },
      );

      const testRun = runChecked(
        python,
        [MANAGE_PY, "test", "--verbosity", "2"],
        {
          cwd: SERVER_DIR,
          env,
        },
      );
      const countMatch = `${testRun.stdout}\n${testRun.stderr}`.match(
        /Ran (\d+) tests?/,
      );
      assert.ok(
        countMatch && Number(countMatch[1]) > 0,
        "Django manage.py test 未发现或未执行任何测试用例",
      );
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  },
);

test(
  "site/deploy 后端独立发布与回退脚本语法及沙箱单测全部通过",
  { timeout: 240_000 },
  () => {
    const python = ensureServerVenv();
    const publishScript = resolve(SITE_DIR, "deploy", "publish-server.sh");

    runChecked("bash", ["-n", publishScript], { cwd: SITE_DIR });

    const deployTests = runChecked(
      python,
      ["-m", "unittest", "discover", "-s", "deploy/tests", "-t", ".", "-v"],
      { cwd: SITE_DIR },
    );
    const countMatch = `${deployTests.stdout}\n${deployTests.stderr}`.match(
      /Ran (\d+) tests?/,
    );
    assert.ok(
      countMatch && Number(countMatch[1]) > 0,
      "site/deploy unittest 未发现或未执行任何测试用例",
    );
  },
);
