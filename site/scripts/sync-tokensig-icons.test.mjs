import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");

/** 全站首页主入口 dist/static/index-*.js 预算上限（字节，较 S1 基线 567,358 B 预留约 8.6 KiB 常规业务余量，拦截几十 KB 动图清单回退打入主包）。 */
export const SITE_ENTRY_INDEX_JS_BUDGET_BYTES = 576_000;

test("sync_tokensig_icons.py Python 单元测试套件全绿", () => {
  execFileSync(
    "python3",
    ["-m", "unittest", "discover", "-s", SCRIPTS_DIR, "-p", "test_sync_tokensig_icons.py"],
    { cwd: SCRIPTS_DIR, stdio: "inherit" },
  );
});

test("tokensigIcons.ts 保持紧凑、存量二进制目录已迁出 Git、目录解析器独立分包且全量 71 组清单未打入全站主入口包", () => {
  const legacyPublicIconsDir = resolve(SITE_DIR, "public", "tokensig-icons");
  assert.equal(
    existsSync(legacyPublicIconsDir),
    false,
    "site/public/tokensig-icons 应已按 ADR-0010 迁出 Git 仓库，由源站 /var/www/wangjinghong-icons/ 与本地代理统一承接",
  );

  const iconsModulePath = resolve(SITE_DIR, "src", "data", "tokensigIcons.ts");
  const iconsModuleBytes = statSync(iconsModulePath).size;
  assert.ok(
    iconsModuleBytes <= 16_384,
    `tokensigIcons.ts 源码体积 (${iconsModuleBytes} B) 超出 16 KiB 紧凑上限，禁止将全量动图描述硬编码进主入口模块`,
  );

  const distStaticDir = resolve(SITE_DIR, "dist", "static");
  if (existsSync(distStaticDir)) {
    const files = readdirSync(distStaticDir);
    const indexChunks = files.filter((name) => /^index-[A-Za-z0-9_-]+\.js$/.test(name));
    assert.equal(
      indexChunks.length,
      1,
      `期望 dist/static/ 下存在唯一主入口 index-*.js，实际发现: ${indexChunks.join(", ") || "无"}`,
    );
    const parserChunks = files.filter((name) =>
      /^tokensigCatalogParser-[A-Za-z0-9_-]+\.js$/.test(name),
    );
    assert.equal(
      parserChunks.length,
      1,
      `期望 tokensigCatalogParser 独立按需拆包，实际发现: ${parserChunks.join(", ") || "无"}`,
    );

    const indexPath = resolve(distStaticDir, indexChunks[0]);
    const actualBytes = statSync(indexPath).size;
    assert.ok(
      actualBytes <= SITE_ENTRY_INDEX_JS_BUDGET_BYTES,
      `全站主入口 ${indexChunks[0]} 体积 (${actualBytes} B) 超出全站入口预算上限 (${SITE_ENTRY_INDEX_JS_BUDGET_BYTES} B)`,
    );

    const indexContent = readFileSync(indexPath, "utf8");
    for (const expandedGroupMarker of ["Chiikawa", "黑神话", "猫猫虫咖波"]) {
      assert.equal(
        indexContent.includes(expandedGroupMarker),
        false,
        `主入口 ${indexChunks[0]} 不应内联扩展分组清单标记 "${expandedGroupMarker}"`,
      );
    }
  }
});
