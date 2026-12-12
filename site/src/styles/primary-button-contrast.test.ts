import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { contrast, loadThemeVars, rgbOf } from "../../scripts/decor-contrast.mjs";
import { PUBLISHED_THEMES } from "../theme/theme";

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

/**
 * 提取主按钮背景令牌中的全部色标 RGB：
 * - 纯色（如 forest / shore 的 `var(--accent-gold)`）返回单元素数组；
 * - 线性渐变（如 midnight 的 `linear-gradient(180deg, ... 0%, ... 52%, ... 100%)`）解析每一个色标并返回全部 RGB。
 */
export function extractPrimaryButtonStopRgbs(vars: Map<string, string>, rawBg: string): number[][] {
  const trimmed = rawBg.replace(/\s+/g, " ").trim();
  const gradMatch = /^linear-gradient\(\s*([\s\S]+)\s*\)$/i.exec(trimmed);
  if (!gradMatch) {
    return [resolveOpaqueStopRgb(vars, trimmed)];
  }

  const args = splitTopLevelArgs(gradMatch[1]);
  if (args.length < 2) {
    throw new Error(`linear-gradient 参数不足: ${rawBg}`);
  }
  const firstIsDirection =
    /^(?:-?\d+(?:\.\d+)?(?:deg|rad|grad|turn)|to\s+[a-z\s]+)$/i.test(args[0]);
  const stopTokens = firstIsDirection ? args.slice(1) : args;
  if (stopTokens.length < 2) {
    throw new Error(`linear-gradient 至少需要 2 个色标: ${rawBg}`);
  }

  return stopTokens.map((token) => {
    // 剥离尾部位置百分比或长度（如 `0%`, `52%`, `100%`, `12px`）
    const colorExpr = token
      .replace(/(?:\s+-?\d+(?:\.\d+)?(?:%|px|rem|em)){1,2}\s*$/i, "")
      .trim();
    if (!colorExpr) {
      throw new Error(`空的渐变色标: ${token}`);
    }
    return resolveOpaqueStopRgb(vars, colorExpr);
  });
}

/**
 * 校验三套主题主按钮在静止态（`--btn-primary-bg`）与悬停/键盘聚焦共用态（`--btn-primary-hover-bg`）
 * 下每一个背景色标与 `--on-accent` 文字的 WCAG 2.1 AA 对比度（>= 4.5:1）。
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

describe("主操作按钮金属渐变与纯色令牌对比度门禁（--btn-primary-*）", () => {
  it("midnight / forest / shore 三主题的静止态与悬停（含键盘聚焦共用态）所有背景色标对比 --on-accent 均 >= 4.5:1", () => {
    const themeVars = loadThemeVars();
    expect(extractPrimaryButtonStopRgbs(themeVars.midnight, themeVars.midnight.get("--btn-primary-bg")!)).toHaveLength(3);
    expect(extractPrimaryButtonStopRgbs(themeVars.midnight, themeVars.midnight.get("--btn-primary-hover-bg")!)).toHaveLength(3);
    expect(extractPrimaryButtonStopRgbs(themeVars.forest, themeVars.forest.get("--btn-primary-bg")!)).toHaveLength(1);
    expect(extractPrimaryButtonStopRgbs(themeVars.shore, themeVars.shore.get("--btn-primary-bg")!)).toHaveLength(1);

    expect(evaluatePrimaryButtonContrast(themeVars)).toEqual([]);
  });

  it("反例：将星夜金属渐变暗面 --accent-gold-deep-rgb 调暗至跌破 4.5:1（或混入半透明色标）时门禁必须报错", () => {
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
      "linear-gradient(180deg, rgba(var(--accent-gold-rgb), 0.4) 0%, var(--accent-gold) 100%)",
    );
    expect(() =>
      evaluatePrimaryButtonContrast({
        ...themeVars,
        midnight: semiTransparent,
      }),
    ).toThrow(/主按钮背景只允许不透明令牌/);
  });

  it("三个实心主行动按钮（.tokensig-btn-primary / .creation-primary-play-btn / .creation-lock-submit）均接入 --btn-primary-* 且保留解锁按钮颜色过渡", () => {
    const tokenSigCss = readFileSync(resolve(SITE_DIR, "src/pages/TokenSig.css"), "utf8");
    const creationWorkCss = readFileSync(resolve(SITE_DIR, "src/pages/CreationWork.css"), "utf8");
    const creationSessionCss = readFileSync(resolve(SITE_DIR, "src/pages/CreationSession.css"), "utf8");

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
  });
});
