import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PUBLISHED_THEMES } from "../theme/theme";
import { contrast, loadThemeVars, over, rgbOf } from "../../scripts/decor-contrast.mjs";
import {
  ALL_COLOR_FN_RE,
  NAMED_COLOR_RE,
  VALID_TOKEN_RGB_CALL_RE,
  buildLineStarts,
  collectFiles,
  extractFunctionCalls,
  findColorLiteralsInValue,
  isNeutralWhiteLiteral,
  isNeutralWhiteOrBlackLiteral,
  parseCssRules,
  stripCssCommentsPreservingLines,
  stripQuotedStrings,
  type CssRule,
} from "../../scripts/css-rules.mjs";

export { findColorLiteralsInValue };

function resolveSiteDir(): string {
  const cwd = process.cwd();
  return existsSync(resolve(cwd, "src/styles/tokens.css"))
    ? cwd
    : resolve(cwd, "site");
}

const SITE_DIR = resolveSiteDir();
const SRC_DIR = resolve(SITE_DIR, "src");
const SCRIPTS_DIR = resolve(SITE_DIR, "scripts");
const TOKENS_REL_PATH = "src/styles/tokens.css";

/** 局部锁定为午夜蓝的灯箱根选择器及 Note.css 灯箱内部扁平子元素类名 */
const LOCKED_ROOT_SELECTORS = [".viewer-screen", ".note-zoom"] as const;
const LOCKED_CHILD_CLASS_PREFIXES = [
  ".viewer-screen",
  ".note-zoom",
  ".note-zoom-toggle",
  ".note-zoom-close",
  ".note-zoom-hint",
] as const;

/** D 类豁免：压在用户自选 8 色深色头像底色上的固定白色文字与半透白边 */
const AVATAR_CUSTOM_COLOR_EXEMPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  "src/components/CommentAvatar.css": new Set([".comment-avatar.has-custom-color"]),
  "src/components/SiteHeader.css": new Set([".account-trigger.has-custom-color"]),
};

/** E 类豁免：仅在 mask 属性声明中用作 alpha 遮罩的纯白字面量 */
const MASK_PROPERTIES = new Set([
  "mask",
  "-webkit-mask",
  "mask-image",
  "-webkit-mask-image",
]);

/** 运行期 / 构建期写入行内样式的 CSS 自定义属性白名单（每项必须能在源码中反向核对到写入处） */
const RUNTIME_WRITTEN: Readonly<Record<string, string>> = {
  "--brand": "src/components/PlatformStage.tsx",
  "--brand-rgb": "src/components/PlatformStage.tsx",
  "--brand-2-rgb": "src/components/PlatformStage.tsx",
  "--tilt-rx": "src/fx/tilt.ts",
  "--tilt-ry": "src/fx/tilt.ts",
  "--gx": "src/fx/tilt.ts",
  "--gy": "src/fx/tilt.ts",
  "--r": "scripts/markdown.mjs",
  "--decor-gutter": "src/components/ThemeDecor.tsx",
};

/** 全局无宿主限定的伪元素选择器（含 :hover 等伪类后缀，会直接作用到灯箱内部节点及其滚动条/选区） */
const GLOBAL_PSEUDO_ELEMENT_RE =
  /^::(?:selection|-webkit-scrollbar(?:-[a-z-]+)?)(?::[a-z-]+(?:\([^)]*\))?)*$/i;

/** :root 必须声明的复合颜色变量集合（防止漏定义复合令牌而在组件中散落硬编码透明度） */
const REQUIRED_ROOT_COMPOSITES = [
  "--panel-bg",
  "--panel-border",
  "--card-shadow",
  "--page-background",
  "--card-index-fg",
  "--status-ok-bg",
  "--status-ok-border",
  "--status-warn-bg",
  "--status-warn-border",
  "--role-researcher-bg",
  "--role-researcher-hover-bg",
  "--role-researcher-border",
  "--role-researcher-hover-border",
  "--role-reader-bg",
  "--role-reader-hover-bg",
  "--role-reader-border",
  "--role-reader-hover-border",
  "--action-btn-bg",
  "--action-btn-border",
  "--action-btn-fg",
  "--action-btn-hover-bg",
  "--action-btn-hover-border",
  "--action-btn-hover-fg",
  "--btn-primary-bg",
  "--btn-primary-hover-bg",
  "--btn-primary-shadow",
  "--btn-primary-play-hover-shadow",
] as const;

/** 允许在 :root[data-theme="..."] 主题覆盖块中覆盖、且必须在 :root 中存在默认定义的复合与语义变量 */
const THEME_OVERRIDABLE_ROOT_COMPOSITES = new Set([
  "--panel-bg",
  "--status-ok-bg",
  "--status-ok-border",
  "--status-warn-bg",
  "--status-warn-border",
  "--role-researcher-bg",
  "--role-researcher-hover-bg",
  "--role-researcher-border",
  "--role-researcher-hover-border",
  "--role-reader-bg",
  "--role-reader-hover-bg",
  "--role-reader-border",
  "--role-reader-hover-border",
  "--action-btn-bg",
  "--action-btn-border",
  "--action-btn-fg",
  "--action-btn-hover-bg",
  "--action-btn-hover-border",
  "--action-btn-hover-fg",
  "--btn-primary-bg",
  "--btn-primary-hover-bg",
  "--btn-primary-shadow",
  "--btn-primary-play-hover-shadow",
  "--card-index-fg",
  "--footer-fg",
  "--footer-opacity",
  "--banner-desc-fg",
  "--banner-desc-hover-fg",
  "--loader-fg",
  "--comment-meta-fg",
  "--placeholder-fg",
  "--page-background",
  "--page-orbs",
  "--decor-opacity",
]);

/**
 * 仅允许在特定主题块声明、且严禁写入 :root 的局部回落覆盖变量（方案 §4.6、§5.2）：
 * 键为自定义属性名，包含使用处必须提供的 var(...) 回退表达式与必须声明它的主题块及取值。
 */
const THEME_SCOPED_FALLBACK_OVERRIDES: Readonly<
  Record<string, { fallback: string; requiredThemeValues: Readonly<Record<string, string>> }>
> = {
  "--card-action-fg": {
    fallback: "var(--brand)",
    requiredThemeValues: { shore: "var(--text-main)" },
  },
};

function isThemeParameterProp(prop: string): boolean {
  return prop.endsWith("-rgb") || prop === "--particle-link-alpha";
}

function toPosixRel(fullPath: string): string {
  return relative(SITE_DIR, fullPath).replace(/\\/g, "/");
}

function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") inQuote = ch;
    else if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(selector.slice(start).trim());
  return parts.filter(Boolean);
}

function hasTopLevelSiblingCombinator(branch: string): boolean {
  let depth = 0;
  let inQuote: string | null = null;
  for (let i = 0; i < branch.length; i += 1) {
    const ch = branch[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < branch.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") inQuote = ch;
    else if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    else if (depth === 0 && (ch === "+" || ch === "~")) return true;
  }
  return false;
}

export function isBranchInLockedScope(branch: string): boolean {
  if (hasTopLevelSiblingCombinator(branch)) return false;
  return LOCKED_CHILD_CLASS_PREFIXES.some((prefix) => {
    if (!branch.startsWith(prefix)) return false;
    const next = branch[prefix.length];
    return next === undefined || /[\s.:[>]/.test(next);
  });
}

export function allBranchesInLockedScope(selector: string): boolean {
  const branches = splitSelectorList(selector);
  return branches.length > 0 && branches.every(isBranchInLockedScope);
}

export function anyBranchAffectsLockedScope(selector: string): boolean {
  const branches = splitSelectorList(selector);
  return (
    branches.length > 0 &&
    branches.some((b) => isBranchInLockedScope(b) || GLOBAL_PSEUDO_ELEMENT_RE.test(b))
  );
}

describe("前端颜色令牌完整性与单点定义守卫（color-tokens）", () => {
  const cssFiles = collectFiles(SRC_DIR, (n) => n.endsWith(".css"));
  const parsedByFile = new Map<
    string,
    { clean: string; lineStarts: number[]; rules: CssRule[] }
  >();

  for (const fullPath of cssFiles) {
    const rel = toPosixRel(fullPath);
    const raw = readFileSync(fullPath, "utf8");
    const clean = stripCssCommentsPreservingLines(raw);
    const lineStarts = buildLineStarts(clean);
    const rules = parseCssRules(clean, 0, rel, null, lineStarts);
    parsedByFile.set(rel, { clean, lineStarts, rules });
  }

  it("1) 除 tokens.css 外无未豁免的颜色字面量（仅放行 D 类自定义头像白字、E 类 mask 遮罩、灯箱锁定作用域内的中性白/黑）", () => {
    expect(parsedByFile.has(TOKENS_REL_PATH)).toBe(true);
    const violations: string[] = [];

    for (const [rel, { rules }] of parsedByFile.entries()) {
      if (rel === TOKENS_REL_PATH) continue;

      for (const rule of rules) {
        const inLockedScope = allBranchesInLockedScope(rule.selector);
        const avatarExemptSelectors = AVATAR_CUSTOM_COLOR_EXEMPTIONS[rel];
        const isAvatarCustomRule =
          avatarExemptSelectors !== undefined &&
          avatarExemptSelectors.has(rule.selector);

        for (const decl of rule.declarations) {
          const literals = findColorLiteralsInValue(decl.value);
          for (const lit of literals) {
            if (isAvatarCustomRule && isNeutralWhiteLiteral(lit)) {
              continue;
            }
            if (
              MASK_PROPERTIES.has(decl.prop.toLowerCase()) &&
              isNeutralWhiteOrBlackLiteral(lit)
            ) {
              continue;
            }
            if (inLockedScope && isNeutralWhiteOrBlackLiteral(lit)) {
              continue;
            }
            violations.push(
              `${decl.file}:${decl.line} (${rule.selector} -> ${decl.prop}) 匹配到未豁免字面量: ${lit}`,
            );
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("2) 除 tokens.css 外不存在裸 RGB 三元组（--x: R, G, B）声明", () => {
    const violations: string[] = [];
    const bareTripletRe = /^\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}$/;

    for (const [rel, { rules }] of parsedByFile.entries()) {
      if (rel === TOKENS_REL_PATH) continue;
      for (const rule of rules) {
        for (const decl of rule.declarations) {
          if (decl.prop.startsWith("--") && bareTripletRe.test(decl.value)) {
            violations.push(
              `${decl.file}:${decl.line} (${rule.selector}) 存在裸 RGB 三元组: ${decl.prop}: ${decl.value}`,
            );
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("3) tokens.css 自身零十六进制/非 rgb 颜色函数、rgb/rgba 首参均为 var(--*-rgb)、且 :root 的 --*-rgb 为 >=26 个 0–255 三元组", () => {
    const tokensEntry = parsedByFile.get(TOKENS_REL_PATH)!;
    const violations: string[] = [];
    let rootChannelCount = 0;

    for (const rule of tokensEntry.rules) {
      const isRootRule = rule.selector === ":root" && rule.atRule === null;

      for (const decl of rule.declarations) {
        const unquoted = stripQuotedStrings(decl.value);

        for (const m of unquoted.matchAll(/#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])/g)) {
          violations.push(
            `${decl.file}:${decl.line} (${decl.prop}) 出现十六进制颜色字面量: ${m[0]}`,
          );
        }

        for (const m of unquoted.matchAll(NAMED_COLOR_RE)) {
          violations.push(
            `${decl.file}:${decl.line} (${decl.prop}) 出现关键字颜色字面量: ${m[1]}`,
          );
        }

        for (const call of extractFunctionCalls(unquoted, ALL_COLOR_FN_RE)) {
          if (!VALID_TOKEN_RGB_CALL_RE.test(call)) {
            violations.push(
              `${decl.file}:${decl.line} (${decl.prop}) 出现非法颜色函数调用（仅允许 rgb/rgba(var(--*-rgb), α)）: ${call}`,
            );
          }
        }

        if (decl.prop.endsWith("-rgb")) {
          if (isRootRule) rootChannelCount += 1;
          const tripletMatch = /^(\d{1,3}), (\d{1,3}), (\d{1,3})$/.exec(decl.value);
          if (!tripletMatch) {
            violations.push(
              `${decl.file}:${decl.line} (${decl.prop}) 不符合 "R, G, B" 严格格式: "${decl.value}"`,
            );
          } else {
            const nums = [
              Number(tripletMatch[1]),
              Number(tripletMatch[2]),
              Number(tripletMatch[3]),
            ];
            if (nums.some((n) => n < 0 || n > 255)) {
              violations.push(
                `${decl.file}:${decl.line} (${decl.prop}) 通道数值越出 0–255: "${decl.value}"`,
              );
            }
          }
        }
      }
    }

    const rootRule = tokensEntry.rules.find(
      (r) => r.selector === ":root" && r.atRule === null,
    );
    expect(rootRule).toBeDefined();
    const rootDefinedNames = new Set(rootRule!.declarations.map((d) => d.prop));
    for (const reqName of REQUIRED_ROOT_COMPOSITES) {
      if (!rootDefinedNames.has(reqName)) {
        violations.push(`${TOKENS_REL_PATH} 的 :root 缺少必需的复合变量声明: ${reqName}`);
      }
    }

    expect(rootChannelCount).toBeGreaterThanOrEqual(26);
    expect(violations).toEqual([]);
  });

  it("4) 所有 CSS var(--name) 引用均有全局或同文件定义（或登记于 RUNTIME_WRITTEN），且反向校验白名单真实写入", () => {
    const globalVars = new Set<string>();
    const fileScopedVars = new Map<string, Set<string>>();
    const varReferences: Array<{ file: string; line: number; name: string }> = [];

    for (const [rel, { rules }] of parsedByFile.entries()) {
      const localSet = new Set<string>();
      fileScopedVars.set(rel, localSet);
      for (const rule of rules) {
        const isRootScope =
          rel === TOKENS_REL_PATH ||
          rule.selector === ":root" ||
          rule.selector === "html";
        for (const decl of rule.declarations) {
          if (decl.prop.startsWith("--")) {
            if (isRootScope) {
              globalVars.add(decl.prop);
            } else {
              localSet.add(decl.prop);
            }
          }
          for (const m of stripQuotedStrings(decl.value).matchAll(
            /var\(\s*(--[a-zA-Z0-9-]+)/g,
          )) {
            varReferences.push({
              file: decl.file,
              line: decl.line,
              name: m[1],
            });
          }
        }
      }
    }

    const missingRefs = varReferences
      .filter(({ file, name }) => {
        if (globalVars.has(name)) return false;
        if (fileScopedVars.get(file)?.has(name)) return false;
        return !(name in RUNTIME_WRITTEN);
      })
      .map(({ file, line, name }) => `${file}:${line} 引用了未定义的变量 ${name}`);
    expect(missingRefs).toEqual([]);

    const discoveredRuntimeWrites = new Map<string, Set<string>>();
    const recordWrite = (varName: string, relFile: string) => {
      if (!discoveredRuntimeWrites.has(varName)) {
        discoveredRuntimeWrites.set(varName, new Set());
      }
      discoveredRuntimeWrites.get(varName)!.add(relFile);
    };

    for (const fullPath of collectFiles(
      SRC_DIR,
      (n) => n.endsWith(".tsx") && !n.endsWith(".test.tsx") && !n.endsWith(".spec.tsx"),
    )) {
      const rel = toPosixRel(fullPath);
      const content = readFileSync(fullPath, "utf8");
      for (const m of content.matchAll(/["'](--[a-zA-Z0-9-]+)["']\s*:/g)) {
        recordWrite(m[1], rel);
      }
      for (const m of content.matchAll(/\.setProperty\(\s*["'](--[a-zA-Z0-9-]+)["']/g)) {
        recordWrite(m[1], rel);
      }
    }

    for (const fullPath of collectFiles(
      SRC_DIR,
      (n) => n.endsWith(".ts") && !n.endsWith(".test.ts") && !n.endsWith(".spec.ts"),
    )) {
      const rel = toPosixRel(fullPath);
      const content = readFileSync(fullPath, "utf8");
      for (const m of content.matchAll(/\.setProperty\(\s*["'](--[a-zA-Z0-9-]+)["']/g)) {
        recordWrite(m[1], rel);
      }
    }

    for (const fullPath of collectFiles(
      SCRIPTS_DIR,
      (n) => n.endsWith(".mjs") && !n.endsWith(".test.mjs"),
    )) {
      const rel = toPosixRel(fullPath);
      const content = readFileSync(fullPath, "utf8");
      for (const m of content.matchAll(/style="[^"]*?(--[a-zA-Z0-9-]+)\s*:/g)) {
        recordWrite(m[1], rel);
      }
    }

    const staleWhitelist: string[] = [];
    for (const [varName, expectedFile] of Object.entries(RUNTIME_WRITTEN)) {
      const actualFiles = discoveredRuntimeWrites.get(varName);
      if (!actualFiles || !actualFiles.has(expectedFile)) {
        staleWhitelist.push(
          `${varName} 声明写入处为 ${expectedFile}，但实际扫描结果: ${
            actualFiles ? [...actualFiles].join(", ") : "未找到任何写入处"
          }`,
        );
      }
    }
    expect(staleWhitelist).toEqual([]);
  });

  it("5) PlatformStage.css 不再在组件内私自定义 --accent-cyan 或 --accent-amber", () => {
    const platformCss = parsedByFile.get("src/components/PlatformStage.css");
    expect(platformCss).toBeDefined();
    expect(platformCss!.clean).not.toMatch(/--accent-cyan\s*:/);
    expect(platformCss!.clean).not.toMatch(/--accent-amber\s*:/);
  });

  it("6) 灯箱锁定块（.viewer-screen, .note-zoom）完整覆盖作用域及全局伪元素引用的通道/派生变量并阻断 body 文字色继承", () => {
    const tokensEntry = parsedByFile.get(TOKENS_REL_PATH)!;
    const rootRule = tokensEntry.rules.find(
      (r) => r.selector === ":root" && r.atRule === null,
    );
    expect(rootRule).toBeDefined();

    const rootMap = new Map<string, string>();
    for (const d of rootRule!.declarations) {
      if (d.prop.startsWith("--")) rootMap.set(d.prop, d.value);
    }

    const lockRule = tokensEntry.rules.find((r) => {
      if (r.atRule !== null) return false;
      const branches = splitSelectorList(r.selector);
      return (
        branches.length === LOCKED_ROOT_SELECTORS.length &&
        LOCKED_ROOT_SELECTORS.every((p) => branches.includes(p))
      );
    });
    expect(lockRule).toBeDefined();

    const lockMap = new Map<string, string>();
    let hasExplicitTextMainColor = false;
    for (const d of lockRule!.declarations) {
      if (d.prop.startsWith("--")) lockMap.set(d.prop, d.value);
      if (d.prop === "color" && d.value === "var(--text-main)") {
        hasExplicitTextMainColor = true;
      }
    }
    expect(hasExplicitTextMainColor).toBe(true);

    const lockErrors: string[] = [];

    for (const [prop, val] of lockMap.entries()) {
      if (!rootMap.has(prop)) {
        lockErrors.push(`锁定块声明了 :root 中不存在的变量 ${prop}`);
        continue;
      }
      if (rootMap.get(prop) !== val) {
        lockErrors.push(
          `锁定块 ${prop} 的值 (${val}) 与 :root 默认午夜蓝值 (${rootMap.get(prop)}) 不一致`,
        );
      }
      if (!prop.endsWith("-rgb")) {
        for (const m of val.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
          if (!lockMap.has(m[1])) {
            lockErrors.push(
              `锁定块派生变量 ${prop} 依赖 ${m[1]}，但 ${m[1]} 未在同一个锁定块内重新声明`,
            );
          }
        }
      }
    }

    const allTokensVars = new Set<string>();
    for (const r of tokensEntry.rules) {
      if (r.atRule === null && (r.selector === ":root" || r.selector.startsWith(":root[data-theme="))) {
        for (const d of r.declarations) {
          if (d.prop.startsWith("--")) allTokensVars.add(d.prop);
        }
      }
    }

    let matchedNoteZoomClose = false;
    for (const [, { rules }] of parsedByFile.entries()) {
      for (const rule of rules) {
        if (!anyBranchAffectsLockedScope(rule.selector)) continue;
        if (rule.selector === ".note-zoom-close") matchedNoteZoomClose = true;

        for (const decl of rule.declarations) {
          for (const m of stripQuotedStrings(decl.value).matchAll(
            /var\(\s*(--[a-zA-Z0-9-]+)/g,
          )) {
            const varName = m[1];
            if (allTokensVars.has(varName) && !lockMap.has(varName)) {
              lockErrors.push(
                `${decl.file}:${decl.line} (${rule.selector}) 使用了 ${varName}，但 tokens.css 灯箱锁定块未重新声明它`,
              );
            }
          }
        }
      }
    }

    expect(matchedNoteZoomClose).toBe(true);
    expect(lockErrors).toEqual([]);
  });

  it("7) 守卫自检：防止 var() 字面量回退、完整 148 命名色（含 darkorange）、非 rgb 颜色函数、兄弟组合器与多分支选择器绕过", () => {
    expect(findColorLiteralsInValue("rgba(var(--accent-gold-rgb, 255, 192, 105), 0.5)")).toHaveLength(1);
    expect(findColorLiteralsInValue("hsl(var(--h), 100%, 50%)")).toHaveLength(1);
    expect(findColorLiteralsInValue("color-mix(in srgb, var(--accent-gold) 50%, transparent)")).toHaveLength(1);
    expect(findColorLiteralsInValue("1px solid crimson")).toEqual(["crimson"]);
    expect(findColorLiteralsInValue("color: darkorange")).toEqual(["darkorange"]);
    expect(findColorLiteralsInValue("rgba(var(--accent-gold-rgb), 0.5)")).toEqual([]);
    expect(findColorLiteralsInValue("rgb(var(--accent-gold-rgb))")).toEqual([]);

    expect(isBranchInLockedScope(".note-zoom-close")).toBe(true);
    expect(isBranchInLockedScope(".note-zoom-toggle:focus-visible")).toBe(true);
    expect(isBranchInLockedScope(".viewer-screen + .outside")).toBe(false);
    expect(isBranchInLockedScope(".note-zoom ~ footer")).toBe(false);
    expect(allBranchesInLockedScope(".outside, .viewer-screen .nav-btn")).toBe(false);
    expect(anyBranchAffectsLockedScope(".outside, .viewer-screen .nav-btn")).toBe(true);
    expect(anyBranchAffectsLockedScope("::-webkit-scrollbar-thumb")).toBe(true);
    expect(anyBranchAffectsLockedScope("::-webkit-scrollbar-thumb:hover")).toBe(true);
  });

  it("8) 已发布主题（PUBLISHED_THEMES）的主题参数键集合（--*-rgb + --particle-link-alpha）完全一致，且仅允许覆盖 THEME_OVERRIDABLE 派生变量", () => {
    const tokensEntry = parsedByFile.get(TOKENS_REL_PATH)!;
    const rootIdx = tokensEntry.rules.findIndex(
      (r) => r.selector === ":root" && r.atRule === null,
    );
    expect(rootIdx).toBeGreaterThanOrEqual(0);
    const rootRule = tokensEntry.rules[rootIdx];

    const rootDefinedProps = new Set(rootRule.declarations.map((d) => d.prop));
    const rootParams = new Set(
      rootRule.declarations
        .map((d) => d.prop)
        .filter((prop) => isThemeParameterProp(prop)),
    );
    expect(rootParams.has("--particle-link-alpha")).toBe(true);
    expect(rootParams.size).toBeGreaterThanOrEqual(40);

    const expectedNonDefaultThemes = PUBLISHED_THEMES.filter((t) => t !== "midnight");
    const themeRuleRegex = /^:root\[data-theme="([a-z0-9-]+)"\]$/;
    const discoveredThemes: string[] = [];
    const violations: string[] = [];

    // 禁止除 tokens.css 外的任何组件/全局 CSS 文件私自书写 [data-theme] 选择器
    for (const [rel, { rules }] of parsedByFile.entries()) {
      if (rel === TOKENS_REL_PATH) continue;
      for (const r of rules) {
        if (/data-theme/i.test(r.selector)) {
          violations.push(
            `${r.file}:${r.line} 禁止在 tokens.css 之外私自声明主题选择器（请改用 tokens.css 语义变量）: ${r.selector}`,
          );
        }
      }
    }

    for (const overridable of THEME_OVERRIDABLE_ROOT_COMPOSITES) {
      if (!rootDefinedProps.has(overridable)) {
        violations.push(`THEME_OVERRIDABLE_ROOT_COMPOSITES 包含 :root 未定义的派生变量: ${overridable}`);
      }
    }
    for (const [scopedProp, spec] of Object.entries(
      THEME_SCOPED_FALLBACK_OVERRIDES,
    )) {
      if (rootDefinedProps.has(scopedProp)) {
        violations.push(
          `${scopedProp} 严禁写入 :root（会导致深色主题 ${spec.fallback} 回落失效，见方案 §5.2）`,
        );
      }
      const expectedCall = `var(${scopedProp}, ${spec.fallback})`;
      let foundConsumer = false;
      for (const [rel, { rules }] of parsedByFile.entries()) {
        if (rel === TOKENS_REL_PATH) continue;
        for (const r of rules) {
          for (const d of r.declarations) {
            if (d.value.includes(scopedProp)) {
              foundConsumer = true;
              if (!d.value.replace(/\s+/g, " ").includes(expectedCall)) {
                violations.push(
                  `${d.file}:${d.line} 引用 ${scopedProp} 时必须提供回退 ${expectedCall}: ${d.value}`,
                );
              }
            }
          }
        }
      }
      if (!foundConsumer) {
        violations.push(`THEME_SCOPED_FALLBACK_OVERRIDES 中的 ${scopedProp} 未被任何组件 CSS 消费`);
      }
      for (const [reqTheme, reqVal] of Object.entries(spec.requiredThemeValues)) {
        const tRule = tokensEntry.rules.find(
          (r) => r.atRule === null && r.selector === `:root[data-theme="${reqTheme}"]`,
        );
        const foundDecl = tRule?.declarations.find((d) => d.prop === scopedProp);
        if (!foundDecl || foundDecl.value.trim() !== reqVal) {
          violations.push(
            `:root[data-theme="${reqTheme}"] 必须声明 ${scopedProp}: ${reqVal}（实际: ${foundDecl?.value ?? "缺失"}）`,
          );
        }
      }
    }

    const lockIdx = tokensEntry.rules.findIndex((r) => {
      if (r.atRule !== null) return false;
      const branches = splitSelectorList(r.selector);
      return (
        branches.length === LOCKED_ROOT_SELECTORS.length &&
        LOCKED_ROOT_SELECTORS.every((p) => branches.includes(p))
      );
    });
    expect(lockIdx).toBeGreaterThan(rootIdx);

    for (let i = 0; i < tokensEntry.rules.length; i += 1) {
      const rule = tokensEntry.rules[i];
      if (!/data-theme/i.test(rule.selector)) continue;
      const m = rule.atRule === null ? themeRuleRegex.exec(rule.selector) : null;
      if (!m) {
        violations.push(
          `${rule.file}:${rule.line} 主题块必须写成顶层 :root[data-theme="<id>"]: ${rule.selector}`,
        );
        continue;
      }
      const themeId = m[1];
      discoveredThemes.push(themeId);
      if (i > lockIdx) {
        violations.push(
          `${rule.file}:${rule.line} 主题块 ${rule.selector} 必须位于灯箱锁定块之前`,
        );
      }

      const themeParams = new Set<string>();
      for (const decl of rule.declarations) {
        if (isThemeParameterProp(decl.prop)) {
          themeParams.add(decl.prop);
          if (decl.prop === "--particle-link-alpha") {
            const alpha = Number(decl.value);
            if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
              violations.push(
                `${decl.file}:${decl.line} (${rule.selector}) --particle-link-alpha 越出 [0, 1]: ${decl.value}`,
              );
            }
          }
        } else if (
          !THEME_OVERRIDABLE_ROOT_COMPOSITES.has(decl.prop) &&
          !(decl.prop in THEME_SCOPED_FALLBACK_OVERRIDES)
        ) {
          violations.push(
            `${decl.file}:${decl.line} (${rule.selector}) 声明了未授权的非参数变量: ${decl.prop}`,
          );
        }
      }

      for (const req of rootParams) {
        if (!themeParams.has(req)) {
          violations.push(`${rule.selector} 缺少主题参数 ${req}`);
        }
      }
      for (const extra of themeParams) {
        if (!rootParams.has(extra)) {
          violations.push(`${rule.selector} 多出 :root 未定义的主题参数 ${extra}`);
        }
      }
    }

    expect(discoveredThemes.sort()).toEqual([...expectedNonDefaultThemes].sort());
    expect(violations).toEqual([]);
  });
  it("9) 三主题语义状态色（绿/黄）与操作按钮令牌在页面底/面板底/账户面板底均满足 WCAG AA (>=4.5:1)，且自动发现的操作按钮静止态禁止置灰", () => {
    const themeVars = loadThemeVars();
    const resolveTokenRgba = (
      vars: Map<string, string>,
      expr: string,
    ): { rgb: number[]; alpha: number } => {
      const trimmed = expr.trim();
      const varOnly = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(trimmed);
      if (varOnly) {
        const next = vars.get(varOnly[1]);
        if (!next) throw new Error(`未找到变量 ${varOnly[1]}`);
        return resolveTokenRgba(vars, next);
      }
      const rgbCall = /^rgb\(\s*var\(\s*--([a-z0-9-]+)-rgb\s*\)\s*\)$/i.exec(trimmed);
      if (rgbCall) {
        return { rgb: rgbOf(vars, rgbCall[1]), alpha: 1 };
      }
      const rgbaCall =
        /^rgba\(\s*var\(\s*--([a-z0-9-]+)-rgb\s*\)\s*,\s*([0-9.]+)\s*\)$/i.exec(
          trimmed,
        );
      if (rgbaCall) {
        return { rgb: rgbOf(vars, rgbaCall[1]), alpha: Number(rgbaCall[2]) };
      }
      throw new Error(`无法解析语义令牌颜色表达式: ${expr}`);
    };

    const contrastViolations: string[] = [];
    for (const theme of PUBLISHED_THEMES) {
      const vars = themeVars[theme];
      const panelSpec = resolveTokenRgba(vars, vars.get("--panel-bg")!);
      const accountPanelRgb = rgbOf(vars, "panel");
      const checks: ReadonlyArray<{
        label: string;
        fg: string;
        bg: string | null;
      }> = [
        { label: "status-ok", fg: "--status-ok", bg: "--status-ok-bg" },
        { label: "status-warn", fg: "--status-warn", bg: "--status-warn-bg" },
        {
          label: "role-researcher",
          fg: "--role-researcher-fg",
          bg: "--role-researcher-bg",
        },
        {
          label: "role-researcher-hover",
          fg: "--role-researcher-fg",
          bg: "--role-researcher-hover-bg",
        },
        {
          label: "role-researcher-text-only",
          fg: "--role-researcher-fg",
          bg: null,
        },
        {
          label: "role-reader",
          fg: "--role-reader-fg",
          bg: "--role-reader-bg",
        },
        {
          label: "role-reader-hover",
          fg: "--role-reader-fg",
          bg: "--role-reader-hover-bg",
        },
        {
          label: "role-reader-text-only",
          fg: "--role-reader-fg",
          bg: null,
        },
        { label: "action-btn", fg: "--action-btn-fg", bg: "--action-btn-bg" },
        { label: "action-btn-text-only", fg: "--action-btn-fg", bg: null },
        {
          label: "action-btn-hover",
          fg: "--action-btn-hover-fg",
          bg: "--action-btn-hover-bg",
        },
      ];

      for (const pageStop of ["bg-void", "bg-deep", "bg-midnight"] as const) {
        const pageBg = rgbOf(vars, pageStop);
        const cardBg = over(pageBg, panelSpec.rgb, panelSpec.alpha);
        const accountCardBg = over(pageBg, accountPanelRgb, 0.76);
        for (const item of checks) {
          const fgSpec = resolveTokenRgba(vars, vars.get(item.fg)!);
          const bgSpec = item.bg ? resolveTokenRgba(vars, vars.get(item.bg)!) : null;
          for (const [surfaceName, baseBg] of [
            ["页面底", pageBg],
            ["面板底", cardBg],
            ["账户面板底", accountCardBg],
          ] as const) {
            const compositedBg = bgSpec
              ? over(baseBg, bgSpec.rgb, bgSpec.alpha)
              : baseBg;
            const ratio = contrast(
              over(compositedBg, fgSpec.rgb, fgSpec.alpha),
              compositedBg,
            );
            if (ratio < 4.5) {
              contrastViolations.push(
                `${theme} (${pageStop} ${surfaceName}) ${item.label} 对比度 ${ratio.toFixed(2)} < 4.5`,
              );
            }
          }
        }
      }
    }
    expect(contrastViolations).toEqual([]);

    // 校验专职研究员紫罗兰与空白阅读员晴空钴蓝在三套主题下与用户输入青绿、顶层中枢琥珀金及彼此之间均保持清晰色差
    const roleDistinctViolations: string[] = [];
    for (const theme of PUBLISHED_THEMES) {
      const vars = themeVars[theme];
      const resRgb = rgbOf(vars, "role-researcher-fg");
      const readerRgb = rgbOf(vars, "role-reader-fg");
      const cyanRgb = rgbOf(vars, "accent-cyan");
      const goldRgb = rgbOf(vars, "accent-gold-light");
      const pairs: ReadonlyArray<[string, number[], string, number[]]> = [
        ["--role-researcher-fg", resRgb, "--accent-cyan", cyanRgb],
        ["--role-researcher-fg", resRgb, "--accent-gold-light", goldRgb],
        ["--role-reader-fg", readerRgb, "--accent-cyan", cyanRgb],
        ["--role-reader-fg", readerRgb, "--accent-gold-light", goldRgb],
        ["--role-reader-fg", readerRgb, "--role-researcher-fg", resRgb],
      ];
      for (const [nameA, rgbA, nameB, rgbB] of pairs) {
        const dist = Math.hypot(
          rgbA[0] - rgbB[0],
          rgbA[1] - rgbB[1],
          rgbA[2] - rgbB[2],
        );
        if (dist < 80) {
          roleDistinctViolations.push(
            `${theme} ${nameA} 与 ${nameB} 色差过近 (${dist.toFixed(1)} < 80)`,
          );
        }
      }
    }
    expect(roleDistinctViolations).toEqual([]);

    // 禁止在同一条规则中混搭静止前景色 (--action-btn-fg) 与加深悬停背景 (--action-btn-hover-bg)
    const mismatchedPairViolations: string[] = [];
    for (const [rel, { rules }] of parsedByFile.entries()) {
      if (rel === TOKENS_REL_PATH) continue;
      for (const rule of rules) {
        const hasBaseFg = rule.declarations.some(
          (d) => d.prop === "color" && d.value.includes("--action-btn-fg"),
        );
        const hasHoverBg = rule.declarations.some(
          (d) =>
            (d.prop === "background" || d.prop === "background-color") &&
            d.value.includes("--action-btn-hover-bg"),
        );
        if (hasBaseFg && hasHoverBg) {
          mismatchedPairViolations.push(
            `${rel}:${rule.line} (${rule.selector}) 禁止将 --action-btn-fg 与 --action-btn-hover-bg 混搭（请改用 --action-btn-hover-fg）`,
          );
        }
      }
    }
    expect(mismatchedPairViolations).toEqual([]);

    // 自动发现全站操作按钮与导航胶囊选择器（排除 AGENTS.md 明确列出的四类低强调外壳控件豁免）
    const actionSelectorRe =
      /(?:-(?:btn(?:-[a-z0-9]+)*|back|back-link|repo-link|netease-link|refresh)|\.original-link|\.site-header-login|\.tokensig-var-pill)$/;
    const requiredCoveredSelectors = [
      ".tokensig-btn-primary",
      ".tokensig-btn-secondary",
      ".tokensig-btn-ghost",
      ".tokensig-btn-danger",
      ".workshop-subpage-back-link",
      ".tokensig-repo-link",
      ".gitwrapped-submit-btn",
      ".gitwrapped-action-btn",
      ".tokensig-seg-btn",
      ".tokensig-tab-btn",
      ".tokensig-clear-btn",
      ".tokensig-var-pill",
      ".creation-online-back",
      ".creation-online-refresh",
      ".creation-online-retry-btn",
      ".creation-session-back",
      ".creation-session-action-btn",
      ".creation-side-follow-btn",
      ".creation-fold-btn",
      ".creation-step-toggle-btn",
      ".creation-work-back",
      ".creation-netease-link",
      ".creation-lyric-btn",
      ".creation-random-draw-btn",
      ".creation-random-tag-btn",
      ".creation-random-custom-remove-btn",
      ".creation-random-add-btn",
      ".creation-random-clear-btn",
      ".creation-random-recompose-btn",
      ".creation-random-copy-btn",
      ".creation-random-suno-btn",
      ".creation-random-source-btn",
      ".creation-random-history-btn",
      ".creation-random-history-del-btn",
      ".creation-random-history-retry-btn",
      ".creation-random-history-refresh-btn",
      ".creation-random-history-clear-btn",
      ".creation-random-history-more-btn",
      ".creation-random-login-btn",
      ".site-header-login",
      ".note-comments-btn",
      ".note-comment-reply-btn",
      ".note-back",
      ".note-toc-mobile-top-btn",
      ".viewer-screen .original-link",
    ];
    // 阅读页行内文字导航及已嵌在毛玻璃胶囊内的紧凑回顶动作：静止态必须为透明底 + var(--action-btn-fg)
    const textOnlyActionSelectors = new Set([
      ".note-back",
      ".note-toc-mobile-top-btn",
    ]);
    const textOnlyActionFound = new Map<string, { hasFg: boolean; badBg: string | null }>();
    const lowEmphasisChromeExemptions = new Set([
      ".note-comment-delete-trigger",
      ".account-logout-btn",
    ]);
    const grayButtonViolations: string[] = [];
    const discoveredActionSelectors = new Set<string>();

    for (const [rel, { rules }] of parsedByFile.entries()) {
      if (rel === TOKENS_REL_PATH) continue;
      for (const rule of rules) {
        const branches = splitSelectorList(rule.selector);
        const hitBranches = branches.filter((b) => {
          if (b.includes(":") || b.includes("[")) return false;
          if (lowEmphasisChromeExemptions.has(b)) return false;
          if (/-close$/.test(b)) return false;
          return actionSelectorRe.test(b);
        });
        if (hitBranches.length === 0) continue;
        for (const b of hitBranches) {
          discoveredActionSelectors.add(b);
          if (textOnlyActionSelectors.has(b)) {
            const prev = textOnlyActionFound.get(b) ?? { hasFg: false, badBg: null };
            for (const decl of rule.declarations) {
              if (decl.prop === "color" && decl.value.includes("var(--action-btn-fg)")) {
                prev.hasFg = true;
              }
              if (
                (decl.prop === "background" || decl.prop === "background-color") &&
                decl.value.trim() !== "transparent" &&
                decl.value.trim() !== "none"
              ) {
                prev.badBg = decl.value.trim();
              }
            }
            textOnlyActionFound.set(b, prev);
          }
        }

        for (const decl of rule.declarations) {
          if (
            decl.prop === "color" &&
            /var\(\s*--(?:text-muted|text-muted-rgb|text-faint|text-faint-rgb|comment-meta-fg)\b/.test(
              decl.value,
            )
          ) {
            grayButtonViolations.push(
              `${decl.file}:${decl.line} (${rule.selector}) 操作按钮静止态禁止使用置灰文字色: ${decl.value}`,
            );
          }
          if (
            (decl.prop === "background" || decl.prop === "background-color") &&
            /var\(\s*--(?:sheen-rgb|text-muted-rgb|text-faint-rgb)\b/.test(decl.value)
          ) {
            grayButtonViolations.push(
              `${decl.file}:${decl.line} (${rule.selector}) 操作按钮静止态禁止使用中性灰蒙层底色: ${decl.value}`,
            );
          }
        }
      }
    }

    const missingCovered = requiredCoveredSelectors.filter(
      (sel) => !discoveredActionSelectors.has(sel),
    );
    expect(missingCovered).toEqual([]);
    for (const sel of textOnlyActionSelectors) {
      const state = textOnlyActionFound.get(sel);
      expect(state?.hasFg, `${sel} 静止态必须绑定 color: var(--action-btn-fg)`).toBe(true);
      expect(state?.badBg, `${sel} 静止态必须保持透明底色，实际: ${state?.badBg}`).toBeNull();
    }
    expect(discoveredActionSelectors.size).toBeGreaterThanOrEqual(26);
    expect(grayButtonViolations).toEqual([]);
  });
});
