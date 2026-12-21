import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  OPAQUE_RAW_ACCENT_RE,
  buildLineStarts,
  collectFiles,
  parseCssRules,
  parseSubjectCompounds,
  splitSelectorBranches,
  stripCssCommentsPreservingLines,
} from "../../scripts/css-rules.mjs";
import { contrast, loadThemeVars, rgbOf } from "../../scripts/decor-contrast.mjs";
import { CSS_BASE_THEME, PUBLISHED_THEMES } from "../theme/theme";

const SITE_DIR = resolve(__dirname, "../..");
const AA_NORMAL_TEXT = 4.5;

/** 按顶层逗号切分 CSS 函数参数（忽略括号嵌套内部的逗号） */
function splitTopLevelArgs(input: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (ch === "," && depth === 0) {
      out.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** 找到起始开括号 `(` 匹配的闭括号下标 */
function findMatchingCloseParen(input: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < input.length; i++) {
    if (input[i] === "(") depth++;
    else if (input[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 将不透明令牌表达式（var(--accent-gold*) 或 rgb(var(--*-rgb))）递归解析为 [R, G, B] */
function resolveOpaqueStopRgb(vars: Map<string, string>, rawExpr: string): number[] {
  const trimmed = rawExpr.trim();
  const varMatch = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(trimmed);
  if (varMatch) {
    const target = vars.get(varMatch[1]);
    if (!target) {
      throw new Error(`未找到自定义属性 ${varMatch[1]}`);
    }
    return resolveOpaqueStopRgb(vars, target);
  }
  const rgbMatch = /^rgb\(\s*var\(\s*--([a-z0-9-]+)-rgb\s*\)\s*\)$/i.exec(trimmed);
  if (rgbMatch) {
    return rgbOf(vars, rgbMatch[1]);
  }
  throw new Error(`主按钮背景只允许不透明令牌或 rgb(var(--*-rgb)) 色标，无法解析: ${rawExpr}`);
}

export interface ParsedPrimaryButtonBackground {
  isGradient: boolean;
  /** 渐变色标（纯色时为单元素数组） */
  stopRgbs: number[][];
  /** 渐变层后的 <'background-color'> 不透明底色兜底（纯色或未声明时为 null） */
  fallbackColorRgb: number[] | null;
}

/**
 * 解析主按钮背景令牌：
 * - 纯色（如 forest / shore 的 `var(--accent-gold)`）：`isGradient = false`；
 * - 线性渐变（如 midnight 的 `linear-gradient(180deg, ...) var(--accent-gold)`）：
 *   用括号平衡提取 `linear-gradient(...)` 内全部色标，同时解析末尾可选的 `<'background-color'>` 兜底色。
 */
export function parsePrimaryButtonBackground(
  vars: Map<string, string>,
  rawBg: string,
): ParsedPrimaryButtonBackground {
  const trimmed = rawBg.replace(/\s+/g, " ").trim();
  const prefixMatch = /^linear-gradient\(/i.exec(trimmed);
  if (!prefixMatch) {
    if (/gradient\s*\(/i.test(trimmed)) {
      throw new Error(`不支持的渐变函数（仅允许 linear-gradient）: ${rawBg}`);
    }
    return {
      isGradient: false,
      stopRgbs: [resolveOpaqueStopRgb(vars, trimmed)],
      fallbackColorRgb: null,
    };
  }

  const openIdx = prefixMatch[0].length - 1;
  const closeIdx = findMatchingCloseParen(trimmed, openIdx);
  if (closeIdx < 0) {
    throw new Error(`linear-gradient 括号未闭合: ${rawBg}`);
  }

  const inner = trimmed.slice(openIdx + 1, closeIdx).trim();
  const tail = trimmed.slice(closeIdx + 1).trim();
  const args = splitTopLevelArgs(inner);
  if (args.length < 2) {
    throw new Error(`linear-gradient 参数不足: ${rawBg}`);
  }
  const firstIsDirection =
    /^(?:-?\d+(?:\.\d+)?(?:deg|rad|grad|turn)|to\s+[a-z\s]+)$/i.test(args[0]);
  const stopTokens = firstIsDirection ? args.slice(1) : args;
  if (stopTokens.length < 2) {
    throw new Error(`linear-gradient 至少需要 2 个色标: ${rawBg}`);
  }

  const stopRgbs = stopTokens.map((token) => {
    const colorExpr = token
      .replace(/(?:\s+-?\d+(?:\.\d+)?(?:%|px|rem|em)){1,2}\s*$/i, "")
      .trim();
    if (!colorExpr) {
      throw new Error(`空的渐变色标: ${token}`);
    }
    return resolveOpaqueStopRgb(vars, colorExpr);
  });

  const fallbackColorRgb = tail ? resolveOpaqueStopRgb(vars, tail) : null;
  return {
    isGradient: true,
    stopRgbs,
    fallbackColorRgb,
  };
}

export function extractPrimaryButtonStopRgbs(vars: Map<string, string>, rawBg: string): number[][] {
  const parsed = parsePrimaryButtonBackground(vars, rawBg);
  return parsed.fallbackColorRgb ? [...parsed.stopRgbs, parsed.fallbackColorRgb] : parsed.stopRgbs;
}

/**
 * 校验三套主题主按钮在静止态（`--btn-primary-bg`）与悬停/键盘聚焦共用态（`--btn-primary-hover-bg`）
 * 下每一个背景色标（含渐变后的不透明底色兜底）与 `--on-accent` 文字的 WCAG 2.1 AA 对比度（>= 4.5:1）。
 */
export function evaluatePrimaryButtonContrast(
  themeVarsByTheme: Record<string, Map<string, string>>,
): string[] {
  const violations: string[] = [];
  // 注：当前 .tokensig-btn-primary 与 .creation-lock-submit 的 :focus-visible 与 :hover 共用 --btn-primary-hover-bg，
  // .creation-primary-play-btn 的 :hover / :focus-visible 保持静止态 --btn-primary-bg，故覆盖以下两项即完整覆盖静止/悬停/键盘聚焦三态。
  const bgTokens = ["--btn-primary-bg", "--btn-primary-hover-bg"] as const;

  for (const theme of PUBLISHED_THEMES) {
    const vars = themeVarsByTheme[theme];
    const onAccentRaw = vars.get("--on-accent");
    if (!onAccentRaw) {
      violations.push(`${theme} 缺少 --on-accent`);
      continue;
    }
    const fgRgb = resolveOpaqueStopRgb(vars, onAccentRaw);

    for (const token of bgTokens) {
      const bgRaw = vars.get(token);
      if (!bgRaw) {
        violations.push(`${theme} 缺少 ${token}`);
        continue;
      }
      const stops = extractPrimaryButtonStopRgbs(vars, bgRaw);
      stops.forEach((stopRgb, idx) => {
        const ratio = contrast(stopRgb, fgRgb);
        if (ratio < AA_NORMAL_TEXT) {
          violations.push(
            `${theme} ${token} 色标#${idx + 1} rgb(${stopRgb.join(", ")}) vs --on-accent rgb(${fgRgb.join(", ")}) 对比度 ${ratio.toFixed(2)} < ${AA_NORMAL_TEXT}`,
          );
        }
      });
    }
  }
  return violations;
}

/**
 * 校验各主题主按钮背景过渡契约：
 * - forest / shore 必须使用纯色令牌（无 gradient）且静止/悬停两态 RGB 不同，保证 `background:` 简写落入
 *   `background-color`，使 `.creation-lock-submit` 与 `.tokensig-btn` 的 `background-color 0.18s ease` 悬停插值过渡真实生效；
 * - midnight 使用 `linear-gradient(...)` 金属渐变（悬停时 `background-image` 直接切换色标），并必须附带不透明
 *   `<'background-color'>` 底色兜底，避免从星夜切往纯色主题时 `background-color` 从透明闪断。
 */
export function evaluatePrimaryButtonTransitionContract(
  themeVarsByTheme: Record<string, Map<string, string>>,
): string[] {
  const violations: string[] = [];
  for (const solidTheme of PUBLISHED_THEMES.filter((t) => t !== CSS_BASE_THEME)) {
    const vars = themeVarsByTheme[solidTheme];
    const rest = parsePrimaryButtonBackground(vars, vars.get("--btn-primary-bg") ?? "");
    const hover = parsePrimaryButtonBackground(vars, vars.get("--btn-primary-hover-bg") ?? "");
    if (rest.isGradient || hover.isGradient) {
      violations.push(
        `${solidTheme} 的 --btn-primary-bg / --btn-primary-hover-bg 必须保持纯色以使 background-color 0.18s 悬停过渡生效`,
      );
      continue;
    }
    if (rest.stopRgbs[0].join(",") === hover.stopRgbs[0].join(",")) {
      violations.push(`${solidTheme} 的 --btn-primary-bg 与 --btn-primary-hover-bg 纯色相同，悬停无颜色过渡`);
    }
  }

  const midnightVars = themeVarsByTheme[CSS_BASE_THEME];
  const parsedByToken = new Map<string, ParsedPrimaryButtonBackground>();
  for (const token of ["--btn-primary-bg", "--btn-primary-hover-bg"] as const) {
    const parsed = parsePrimaryButtonBackground(midnightVars, midnightVars.get(token) ?? "");
    parsedByToken.set(token, parsed);
    if (!parsed.isGradient || parsed.stopRgbs.length < 3) {
      violations.push(`${CSS_BASE_THEME} ${token} 必须为三段式金属 linear-gradient`);
    }
    if (!parsed.fallbackColorRgb) {
      violations.push(`${CSS_BASE_THEME} ${token} 必须附带不透明 <'background-color'> 底色兜底以防切主题闪透明`);
    }
  }
  const midRest = parsedByToken.get("--btn-primary-bg");
  const midHover = parsedByToken.get("--btn-primary-hover-bg");
  if (
    midRest &&
    midHover &&
    JSON.stringify(midRest.stopRgbs) === JSON.stringify(midHover.stopRgbs)
  ) {
    violations.push(`${CSS_BASE_THEME} 的 --btn-primary-bg 与 --btn-primary-hover-bg 渐变色标不得完全相同`);
  }
  return violations;
}

const SPA_ACTION_CLASS_TOKEN_RE =
  /^\.(?:[a-z0-9_-]*-(?:btn(?:-[a-z0-9]+)*|submit(?:-[a-z0-9]+)*|back|back-link|repo-link|netease-link|refresh)|original-link|site-header-login|tokensig-var-pill)$/i;

/**
 * 扫描全站前端 CSS 操作按钮与导航动作控件选择器（对齐 color-tokens.test.ts 操作控件集合并覆盖 `*-submit*`、`button`
 * 以及 `.is-playing` / `.is-active` / `.is-copied` 等复合状态类修饰），禁止绕过 `--btn-primary-*` / `--action-btn-*`
 * 直接手写 `gradient(...)` 或将背景设为不透明 `--accent-gold*` / `--accent-dawn*`（含 alpha=1 的 rgba）。
 */
export function findSpaAdhocPrimaryButtonViolations(
  rulesByFile: ReadonlyMap<string, ReturnType<typeof parseCssRules>>,
): string[] {
  const violations: string[] = [];

  for (const [rel, rules] of rulesByFile.entries()) {
    if (rel === "src/styles/tokens.css") continue;
    for (const rule of rules) {
      const branches = splitSelectorBranches(rule.selector);
      const hitsActionControl = branches.some((b) =>
        parseSubjectCompounds(b).some(
          (subj) =>
            !subj.hasPseudoElement &&
            (subj.tag === "button" ||
              subj.classes.some((cls) => SPA_ACTION_CLASS_TOKEN_RE.test(cls))),
        ),
      );
      if (!hitsActionControl) continue;

      for (const decl of rule.declarations) {
        if (
          decl.prop !== "background" &&
          decl.prop !== "background-color" &&
          decl.prop !== "background-image"
        ) {
          continue;
        }
        const val = decl.value.trim();
        const usesRawGradient = /gradient\s*\(/i.test(val);
        const usesOpaqueRawAccent = OPAQUE_RAW_ACCENT_RE.test(val);
        if (usesRawGradient || usesOpaqueRawAccent) {
          violations.push(
            `${rel}:${decl.line} (${rule.selector}) 操作按钮背景禁止绕过 --btn-primary-* / --action-btn-* 手写渐变或不透明强调色: ${val}`,
          );
        }
      }
    }
  }
  return violations;
}

describe("主操作按钮金属渐变与纯色令牌对比度及过渡契约门禁（--btn-primary-*）", () => {
  it("midnight / forest / shore 三主题的静止态与悬停（含键盘聚焦共用态）所有背景色标及底色兜底对比 --on-accent 均 >= 4.5:1", () => {
    const themeVars = loadThemeVars();
    const midRest = parsePrimaryButtonBackground(themeVars.midnight, themeVars.midnight.get("--btn-primary-bg")!);
    const midHover = parsePrimaryButtonBackground(
      themeVars.midnight,
      themeVars.midnight.get("--btn-primary-hover-bg")!,
    );
    expect(midRest.stopRgbs).toHaveLength(3);
    expect(midRest.fallbackColorRgb).toEqual([236, 200, 120]);
    expect(midHover.stopRgbs).toHaveLength(3);
    expect(midHover.fallbackColorRgb).toEqual([244, 214, 146]);
    expect(extractPrimaryButtonStopRgbs(themeVars.forest, themeVars.forest.get("--btn-primary-bg")!)).toHaveLength(1);
    expect(extractPrimaryButtonStopRgbs(themeVars.shore, themeVars.shore.get("--btn-primary-bg")!)).toHaveLength(1);

    expect(evaluatePrimaryButtonContrast(themeVars)).toEqual([]);
    expect(evaluatePrimaryButtonTransitionContract(themeVars)).toEqual([]);
  });

  it("反例：星夜暗面跌破 4.5:1、混入半透明色标、缺失切主题不透明底色兜底，或纯色主题被误改为渐变导致 0.18s 过渡失效时均报错", () => {
    const themeVars = loadThemeVars();
    const mutatedMidnight = new Map(themeVars.midnight);
    // rgb(92, 74, 36) 与星夜 --on-accent rgb(11, 18, 38) 的对比度约为 2.21:1 < 4.5:1
    mutatedMidnight.set("--accent-gold-deep-rgb", "92, 74, 36");

    const violations = evaluatePrimaryButtonContrast({
      ...themeVars,
      midnight: mutatedMidnight,
    });
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0]).toMatch(/midnight\s+--btn-primary-bg\s+色标#3.*<\s*4\.5/);

    const semiTransparent = new Map(themeVars.midnight);
    semiTransparent.set(
      "--btn-primary-hover-bg",
      "linear-gradient(180deg, rgba(var(--accent-gold-rgb), 0.4) 0%, var(--accent-gold) 100%) var(--accent-gold-light)",
    );
    expect(() =>
      evaluatePrimaryButtonContrast({
        ...themeVars,
        midnight: semiTransparent,
      }),
    ).toThrow(/主按钮背景只允许不透明令牌/);

    const noFallbackMidnight = new Map(themeVars.midnight);
    noFallbackMidnight.set(
      "--btn-primary-bg",
      "linear-gradient(180deg, var(--accent-gold-light) 0%, var(--accent-gold) 52%, rgb(var(--accent-gold-deep-rgb)) 100%)",
    );
    expect(
      evaluatePrimaryButtonTransitionContract({
        ...themeVars,
        midnight: noFallbackMidnight,
      }),
    ).toEqual([expect.stringMatching(/midnight --btn-primary-bg 必须附带不透明/)]);

    const brokenForest = new Map(themeVars.forest);
    brokenForest.set(
      "--btn-primary-bg",
      "linear-gradient(180deg, var(--accent-gold-light) 0%, var(--accent-gold) 100%)",
    );
    expect(
      evaluatePrimaryButtonTransitionContract({
        ...themeVars,
        forest: brokenForest,
      }),
    ).toEqual([expect.stringMatching(/forest.*必须保持纯色以使 background-color 0\.18s 悬停过渡生效/)]);
  });

  it("三个实心主行动按钮接入 --btn-primary-*，且 .creation-lock-submit / .tokensig-btn 保留供 forest 与 shore 纯色主题生效的 background-color 0.18s 过渡声明", () => {
    const tokenSigCss = readFileSync(resolve(SITE_DIR, "src/pages/TokenSig.css"), "utf8");
    const creationWorkCss = readFileSync(resolve(SITE_DIR, "src/pages/CreationWork.css"), "utf8");
    const creationSessionCss = readFileSync(resolve(SITE_DIR, "src/pages/CreationSession.css"), "utf8");
    const creationRandomCss = readFileSync(resolve(SITE_DIR, "src/pages/CreationRandom.css"), "utf8");

    expect(tokenSigCss).toMatch(/\.tokensig-btn\s*\{[^}]*background-color\s+0\.18s\s+ease/);
    expect(tokenSigCss).toMatch(
      /\.tokensig-btn-primary\s*\{[^}]*background:\s*var\(--btn-primary-bg\);[^}]*box-shadow:\s*var\(--btn-primary-shadow\);/,
    );
    expect(tokenSigCss).toMatch(
      /\.tokensig-btn-primary:hover:not\(:disabled\),\s*\.tokensig-btn-primary:focus-visible:not\(:disabled\)\s*\{[^}]*background:\s*var\(--btn-primary-hover-bg\);/,
    );

    expect(creationWorkCss).toMatch(
      /\.creation-primary-play-btn\s*\{[^}]*background:\s*var\(--btn-primary-bg\);[^}]*box-shadow:\s*var\(--btn-primary-shadow\);/,
    );
    expect(creationWorkCss).toMatch(
      /\.creation-primary-play-btn:hover\s*\{[^}]*box-shadow:\s*var\(--btn-primary-play-hover-shadow\);/,
    );

    expect(creationSessionCss).toMatch(
      /\.creation-lock-submit\s*\{[^}]*background:\s*var\(--btn-primary-bg\);[^}]*box-shadow:\s*var\(--btn-primary-shadow\);[^}]*transition:\s*background-color\s+0\.18s\s+ease;/,
    );
    expect(creationSessionCss).toMatch(
      /\.creation-lock-submit:hover:not\(:disabled\),\s*\.creation-lock-submit:focus-visible:not\(:disabled\)\s*\{[^}]*background:\s*var\(--btn-primary-hover-bg\);/,
    );

    expect(creationRandomCss).toMatch(
      /\.creation-random-draw-btn\s*\{[^}]*background:\s*var\(--btn-primary-bg\);[^}]*box-shadow:\s*var\(--btn-primary-shadow\);[^}]*transition:\s*background-color\s+0\.18s\s+ease;/,
    );
    expect(creationRandomCss).toMatch(
      /\.creation-random-draw-btn:hover:not\(:disabled\),\s*\.creation-random-draw-btn:focus-visible:not\(:disabled\)\s*\{[^}]*background:\s*var\(--btn-primary-hover-bg\);/,
    );

    const cssFiles = collectFiles(resolve(SITE_DIR, "src"), (name) => name.endsWith(".css"));
    const rulesByFile = new Map<string, ReturnType<typeof parseCssRules>>();
    for (const file of cssFiles) {
      const rel = relative(SITE_DIR, file).replace(/\\/g, "/");
      const raw = readFileSync(file, "utf8");
      rulesByFile.set(
        rel,
        parseCssRules(stripCssCommentsPreservingLines(raw), 0, rel, null, buildLineStarts(raw)),
      );
    }
    expect(findSpaAdhocPrimaryButtonViolations(rulesByFile)).toEqual([]);

    const fakeCss = [
      ".fake-submit-btn { background: linear-gradient(135deg, var(--accent-gold) 0%, var(--accent-dawn) 100%); }",
      ".fake-cta-submit { background: var(--accent-gold); }",
      ".creation-online-refresh { background: linear-gradient(135deg, var(--accent-gold), var(--accent-dawn)); }",
      ".creation-stage-play-btn:hover { background: rgba(var(--accent-gold-rgb), 1); }",
      ".creation-card-play-btn.is-playing { background: var(--accent-gold); }",
      ".tokensig-btn-secondary.is-copied { background: linear-gradient(180deg, var(--accent-gold), var(--accent-dawn)); }",
      ":is(.creation-card-play-btn, .other):hover { background: var(--accent-gold); }",
      ":is(.creation-card-play-btn > svg):hover { background: var(--accent-gold); }",
      ".creation-stage-play-btn { background: rgba(var(--accent-gold-rgb), 0.12); }",
    ].join(" ");
    const badRules = new Map([
      [
        "src/pages/Fake.css",
        parseCssRules(fakeCss, 0, "src/pages/Fake.css", null, buildLineStarts(fakeCss)),
      ],
    ]);
    expect(findSpaAdhocPrimaryButtonViolations(badRules)).toHaveLength(7);
  });
});
