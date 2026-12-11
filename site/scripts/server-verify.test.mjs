import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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

test("update-note-slugs.mjs 保持 comments/note_slugs.json 与 content/notes/*.md 及 content/creations/*.json 完全同步", () => {
  assert.equal(updateNoteSlugs({ check: true }), false);
  const repoSlugs = discoverNoteSlugs();
  assert.ok(repoSlugs.length > 0);
  assert.ok(repoSlugs.includes("creation-up-to-the-moon"));

  // 校验仓库内 up-to-the-moon.json 全部必填字段与无冗余 commentSlug 契约
  const upToTheMoonPath = resolve(SITE_DIR, "content", "creations", "up-to-the-moon.json");
  const workRecord = JSON.parse(readFileSync(upToTheMoonPath, "utf8"));
  assert.equal(workRecord.slug, "up-to-the-moon");
  assert.equal("commentSlug" in workRecord, false);
  assert.equal(workRecord.createdAt, "2026-12-11");
  assert.equal(workRecord.title, "Up to the Moon");
  assert.match(workRecord.neteaseUrl, /^https:\/\/music\.163\.com\/song\?id=3472194523$/);
  assert.match(workRecord.coverSrc, /^\/creation-media\/up-to-the-moon\/cover\.v1\.webp$/);
  assert.equal(Array.isArray(workRecord.stages), true);
  assert.equal(workRecord.stages.length, 4);
  for (const stage of workRecord.stages) {
    assert.ok(stage.id && stage.stepLabel && stage.title && stage.meta && stage.verdict && stage.story);
    assert.match(stage.audioSrc, /^\/creation-media\/up-to-the-moon\/stage-\d{2}-.+\.v1\.m4a$/);
    assert.equal(typeof stage.durationSec, "number");
    assert.ok(stage.durationSec > 0);
  }
  assert.equal(Array.isArray(workRecord.lyrics), true);
  assert.equal(workRecord.lyrics.length, 27);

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
    assert.equal(
      updateNoteSlugs({ check: false, notesDir, manifestFile }),
      true,
    );
    assert.deepEqual(JSON.parse(readFileSync(manifestFile, "utf8")), [
      "alpha-post",
      "creation-moon-song",
      "zeta-post",
    ]);

    for (const [badCreationFile, badContent, expectedPattern] of [
      ["UpperCase.json", '{"slug":"UpperCase"}', /Invalid creation slug/],
      ["bad space.json", '{"slug":"bad space"}', /Invalid creation slug/],
      ["bad.dot.json", '{"slug":"bad.dot"}', /Invalid creation slug/],
      [`${"a".repeat(112)}.json`, JSON.stringify({ slug: "a".repeat(112) }), /Invalid creation slug/],
      ["online.json", '{"slug":"online"}', /Reserved creation slug/],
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
