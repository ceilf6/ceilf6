import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");

/** S1 合入后的主线 dist/static/index-*.js 体积基线（字节）：禁止全量动图描述打入首页入口包。 */
export const TOKENSIG_ENTRY_INDEX_JS_BASELINE_BYTES = 567_358;

test("sync_tokensig_icons.py Python 单元测试套件全绿", () => {
  execFileSync(
    "python3",
    ["-m", "unittest", "discover", "-s", SCRIPTS_DIR, "-p", "test_sync_tokensig_icons.py"],
    { cwd: SCRIPTS_DIR, stdio: "inherit" },
  );
});

test("tokensigIcons.ts 保持紧凑且构建产物主入口 index-*.js 体积不超过基线上限", () => {
  const iconsModulePath = resolve(SITE_DIR, "src", "data", "tokensigIcons.ts");
  const iconsModuleBytes = statSync(iconsModulePath).size;
  assert.ok(
    iconsModuleBytes <= 16_384,
    `tokensigIcons.ts 源码体积 (${iconsModuleBytes} B) 超出 16 KiB 紧凑上限，禁止将全量动图描述硬编码进主入口模块`,
  );

  const distStaticDir = resolve(SITE_DIR, "dist", "static");
  if (existsSync(distStaticDir)) {
    const indexChunks = readdirSync(distStaticDir).filter((name) =>
      /^index-[A-Za-z0-9_-]+\.js$/.test(name),
    );
    assert.equal(
      indexChunks.length,
      1,
      `期望 dist/static/ 下存在唯一主入口 index-*.js，实际发现: ${indexChunks.join(", ") || "无"}`,
    );
    const actualBytes = statSync(resolve(distStaticDir, indexChunks[0])).size;
    assert.ok(
      actualBytes <= TOKENSIG_ENTRY_INDEX_JS_BASELINE_BYTES,
      `主入口 ${indexChunks[0]} 体积 (${actualBytes} B) 超出 S2 基线上限 (${TOKENSIG_ENTRY_INDEX_JS_BASELINE_BYTES} B)`,
    );
  }
});
