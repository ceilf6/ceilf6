import { render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import {
  AA,
  DECOR_CSS_PATH,
  DECOR_REGIONS,
  FOOTER_LAYERS,
  THEMES,
  buildReport,
  compositeGroup,
  contrast,
  evaluate,
  loadChannelAlphaCaps,
  loadThemeVars,
  numberOf,
  pageBackgroundsAt,
  rgbOf,
} from "../../scripts/decor-contrast.mjs";
import { ThemeDecor } from "../components/ThemeDecor";
import { resetThemeStateForTests, setTheme, type ThemeId } from "../theme/theme";

const decorCss = readFileSync(DECOR_CSS_PATH, "utf8");
const decorTsx = readFileSync(resolve(__dirname, "../components/ThemeDecor.tsx"), "utf8");

/** 提取指定场景组件函数体文本，并扫描其中实际使用的 surface 通道编号（decor-fill/stroke/stop-[1-4]） */
function extractSceneSurfaceChannels(tsxSource: string, fnName: string): number[] {
  const sigIdx = tsxSource.indexOf(`function ${fnName}(`);
  if (sigIdx < 0) throw new Error(`ThemeDecor.tsx 中未找到场景函数 ${fnName}`);
  const openBrace = tsxSource.indexOf("{", tsxSource.indexOf(")", sigIdx));
  if (openBrace < 0) throw new Error(`${fnName} 缺少函数体起始花括号`);
  let depth = 1;
  let i = openBrace + 1;
  while (i < tsxSource.length && depth > 0) {
    if (tsxSource[i] === "{") depth += 1;
    else if (tsxSource[i] === "}") depth -= 1;
    i += 1;
  }
  const body = tsxSource.slice(openBrace, i);
  const channels = new Set<number>();
  for (const m of body.matchAll(/\bdecor-(?:fill|stroke|stop)-([1-4])\b/g)) {
    channels.add(Number(m[1]));
  }
  return [...channels].sort((a, b) => a - b);
}

function findUncoveredSceneChannels(
  tsxSource: string,
  regionsMap = DECOR_REGIONS,
  footerMap = FOOTER_LAYERS,
): string[] {
  const sceneFnByTheme: Record<string, string> = {
    midnight: "MidnightScene",
    forest: "ForestScene",
    shore: "ShoreScene",
  };
  const missing: string[] = [];
  for (const theme of THEMES) {
    const used = extractSceneSurfaceChannels(tsxSource, sceneFnByTheme[theme]);
    const covered = new Set<number>([
      ...regionsMap[theme].flatMap((r) => r.layers),
      ...(footerMap[theme] ?? []),
    ]);
    for (const ch of used) {
      if (!covered.has(ch)) {
        missing.push(`${theme} (${sceneFnByTheme[theme]}) 使用了通道 ${ch}，但未纳入 DECOR_REGIONS/FOOTER_LAYERS`);
      }
    }
  }
  return missing;
}

/** 各取样点各通道对应的代表性挂载主体（[data-decor-part]），从真实渲染 DOM + CSS 规则读取实际有效绘制透明度 */
const REGION_CHANNEL_PARTS: Readonly<Record<string, Readonly<Record<string, Readonly<Record<number, string>>>>>> = {
  midnight: {
    右上: { 1: "midnight-moon", 2: "midnight-moon" },
    "右下（矮视口新月）": { 1: "midnight-moon", 2: "midnight-moon" },
  },
  forest: {
    底边中点: { 1: "forest-band" },
    左下: { 1: "forest-band", 2: "forest-fern", 4: "forest-fern" },
    右下: { 1: "forest-pines", 4: "forest-pines" },
    左下光斑中心: { 2: "forest-fern" },
    右上: { 2: "forest-vine", 4: "forest-vine" },
  },
  shore: {
    底边中点: { 1: "shore-waves", 2: "shore-waves" },
    左下: { 1: "shore-waves", 2: "shore-umbrella", 3: "shore-umbrella", 4: "shore-umbrella" },
    右下: { 1: "shore-waves", 2: "shore-palm", 4: "shore-palm" },
    左下光斑中心: { 2: "shore-umbrella", 3: "shore-umbrella", 4: "shore-umbrella" },
    右上: { 3: "shore-sun" },
    左上海鸥: { 4: "shore-gulls" },
  },
};

interface ParsedCssRule {
  selector: string;
  specificity: [number, number, number];
  order: number;
  decls: Map<string, string>;
}

function selectorSpecificity(sel: string): [number, number, number] {
  const withoutPseudoNot = sel.replace(/:where\([^)]*\)/g, "");
  const ids = (withoutPseudoNot.match(/#[A-Za-z0-9_-]+/g) ?? []).length;
  const classes =
    (withoutPseudoNot.match(/\.[A-Za-z0-9_-]+/g) ?? []).length +
    (withoutPseudoNot.match(/\[[^\]]+\]/g) ?? []).length +
    (withoutPseudoNot.match(/:(?!:)[A-Za-z0-9_-]+/g) ?? []).length;
  const stripped = withoutPseudoNot
    .replace(/#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|\[[^\]]+\]|::?[A-Za-z0-9_-]+/g, " ")
    .trim();
  const tags = stripped
    .split(/[\s>+~]+/)
    .filter((tok) => tok && tok !== "*").length;
  return [ids, classes, tags];
}

function matchesMediaQuery(query: string, vp: { width: number; height: number }): boolean {
  const q = query.trim();
  return q.split(",").some((branch) => {
    const conds = [...branch.matchAll(/\(\s*(min-width|max-width|min-height|max-height|prefers-reduced-motion)\s*:\s*([^)]+)\)/g)];
    if (conds.length === 0) return false;
    return conds.every((c) => {
      const feature = c[1];
      const val = c[2].trim();
      if (feature === "prefers-reduced-motion") return false;
      const px = Number.parseFloat(val);
      if (!Number.isFinite(px)) return false;
      if (feature === "min-width") return vp.width >= px;
      if (feature === "max-width") return vp.width <= px;
      if (feature === "min-height") return vp.height >= px;
      return vp.height <= px;
    });
  });
}

function parseScopedCssRules(
  cssText: string,
  viewport = { width: 1440, height: 900 },
): ParsedCssRule[] {
  const noComments = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: ParsedCssRule[] = [];
  let order = 0;

  const pushRuleList = (blockCss: string) => {
    for (const m of blockCss.matchAll(/(?:^|\}|\n)\s*([^{}@]+?)\s*\{([^{}]*)\}/g)) {
      const decls = new Map<string, string>();
      for (const part of m[2].split(";")) {
        const idx = part.indexOf(":");
        if (idx < 0) continue;
        decls.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
      }
      for (const sel of m[1].split(",").map((s) => s.trim()).filter(Boolean)) {
        rules.push({
          selector: sel,
          specificity: selectorSpecificity(sel),
          order: order++,
          decls,
        });
      }
    }
  };

  let cursor = 0;
  while (cursor < noComments.length) {
    const atIdx = noComments.indexOf("@", cursor);
    if (atIdx < 0) {
      pushRuleList(noComments.slice(cursor));
      break;
    }
    pushRuleList(noComments.slice(cursor, atIdx));
    const braceStart = noComments.indexOf("{", atIdx);
    if (braceStart < 0) break;
    const header = noComments.slice(atIdx, braceStart).trim();
    let depth = 1;
    let i = braceStart + 1;
    while (i < noComments.length && depth > 0) {
      if (noComments[i] === "{") depth += 1;
      else if (noComments[i] === "}") depth -= 1;
      i += 1;
    }
    const innerBody = noComments.slice(braceStart + 1, i - 1);
    if (header.startsWith("@media") && matchesMediaQuery(header.slice(6), viewport)) {
      pushRuleList(innerBody);
    }
    cursor = i;
  }
  return rules;
}

function compareRulePrecedence(a: ParsedCssRule, b: ParsedCssRule): number {
  for (let i = 0; i < 3; i += 1) {
    if (a.specificity[i] !== b.specificity[i]) return a.specificity[i] - b.specificity[i];
  }
  return a.order - b.order;
}

function evalAlphaExpr(raw: string, caps: ReturnType<typeof loadChannelAlphaCaps>): number {
  const v = raw.replace(/\s*!important\s*$/i, "").trim();
  if (/^(?:\d+\.?\d*|\.\d+)$/.test(v)) return Number(v);
  const varMatch = /^var\(--decor-a([1-4])\)$/.exec(v);
  if (varMatch) return caps[Number(varMatch[1]) as 1 | 2 | 3 | 4];
  const calcMatch = /^calc\(\s*var\(--decor-a([1-4])\)\s*\*\s*(\d+\.?\d*|\.\d+)\s*\)$/.exec(v);
  if (calcMatch) return caps[Number(calcMatch[1]) as 1 | 2 | 3 | 4] * Number(calcMatch[2]);
  throw new Error(`无法解析装饰透明度表达式: ${raw}`);
}

function resolveElementProp(
  el: Element,
  prop: string,
  rules: ParsedCssRule[],
): string | undefined {
  let winningRule: ParsedCssRule | undefined;
  for (const rule of rules) {
    if (!rule.decls.has(prop)) continue;
    let matched = false;
    try {
      matched = el.matches(rule.selector);
    } catch {
      matched = false;
    }
    if (matched && (!winningRule || compareRulePrecedence(rule, winningRule) >= 0)) {
      winningRule = rule;
    }
  }
  return winningRule?.decls.get(prop);
}

function resolveElementPropAlpha(
  el: Element,
  prop: string,
  rules: ParsedCssRule[],
  caps: ReturnType<typeof loadChannelAlphaCaps>,
  required = false,
): number {
  let raw: string | undefined;
  // SVG 2 §6.5 层叠顺序：presentation attribute < 样式表规则（含 @media 与组合选择器特异性） < 内联 style
  const attrVal = el.getAttribute(prop);
  if (attrVal !== null && attrVal.trim() !== "") raw = attrVal;
  const cssVal = resolveElementProp(el, prop, rules);
  if (cssVal !== undefined) raw = cssVal;
  const inlineVal = (el as HTMLElement).style?.getPropertyValue?.(prop) ?? "";
  if (inlineVal.trim() !== "") raw = inlineVal;
  if (raw === undefined) {
    if (required) throw new Error(`元素 .${[...el.classList].join(".")} 缺少显式 ${prop} 声明`);
    return 1;
  }
  return evalAlphaExpr(raw, caps);
}

/** 扫描已挂载 DOM 树内各可见 surface 主体每个通道的有效绘制透明度（含 @media、组合选择器、属性与内联样式） */
function collectRenderedPartChannelAlphas(
  rootContainer: ParentNode,
  cssText: string,
  caps: ReturnType<typeof loadChannelAlphaCaps>,
  viewport = { width: 1440, height: 900 },
): Map<string, Map<number, number>> {
  const rules = parseScopedCssRules(cssText, viewport);
  const result = new Map<string, Map<number, number>>();
  for (const partEl of rootContainer.querySelectorAll('[data-decor-part][data-decor-kind="surface"]')) {
    if (resolveElementProp(partEl, "display", rules)?.trim() === "none") continue;
    const partName = partEl.getAttribute("data-decor-part") ?? "";
    const chMap = new Map<number, number>();
    const candidates = [partEl, ...partEl.querySelectorAll("*")];
    for (const el of candidates) {
      for (const cls of el.classList) {
        const m = /^decor-(fill|stroke|stop)-([1-4])$/.exec(cls);
        if (!m) continue;
        const kindProp = `${m[1]}-opacity`;
        const ch = Number(m[2]) as 1 | 2 | 3 | 4;
        let alpha = resolveElementPropAlpha(el, kindProp, rules, caps, true);
        let cur: Element | null = el;
        while (cur) {
          alpha *= resolveElementPropAlpha(cur, "opacity", rules, caps, false);
          if (cur === partEl) break;
          cur = cur.parentElement;
        }
        if (alpha > caps[ch] + 1e-9) {
          throw new Error(`${partName} 通道 ${ch} 有效透明度 ${alpha} 超出上限 --decor-a${ch}=${caps[ch]}`);
        }
        chMap.set(ch, Math.max(chMap.get(ch) ?? 0, alpha));
      }
    }
    result.set(partName, chMap);
  }
  return result;
}

const DISCERNIBILITY_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
  { width: 1440, height: 500 },
] as const;

function renderAllThemesPartAlphas(
  cssText = decorCss,
  caps = loadChannelAlphaCaps(cssText),
  mutateDom?: (theme: ThemeId, container: HTMLElement) => void,
): Record<ThemeId, Map<string, Map<number, number>>> {
  const byTheme = {} as Record<ThemeId, Map<string, Map<number, number>>>;
  try {
    for (const theme of THEMES as readonly ThemeId[]) {
      const mergedParts = new Map<string, Map<number, number>>();
      for (const vp of DISCERNIBILITY_VIEWPORTS) {
        Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: vp.width });
        Object.defineProperty(window, "innerWidth", { configurable: true, value: vp.width });
        Object.defineProperty(window, "innerHeight", { configurable: true, value: vp.height });
        setTheme(theme);
        const view = render(createElement(ThemeDecor, { placement: "global" }));
        mutateDom?.(theme, view.container);
        const vpAlphas = collectRenderedPartChannelAlphas(view.container, cssText, caps, vp);
        for (const [partName, chMap] of vpAlphas) {
          const acc = mergedParts.get(partName) ?? new Map<number, number>();
          for (const [ch, alpha] of chMap) {
            acc.set(ch, acc.has(ch) ? Math.min(acc.get(ch)!, alpha) : alpha);
          }
          mergedParts.set(partName, acc);
        }
        view.unmount();
      }
      byTheme[theme] = mergedParts;
    }
  } finally {
    resetThemeStateForTests();
  }
  return byTheme;
}

function resolveRegionEffectiveAlpha(
  partAlphasByTheme: Record<ThemeId, Map<string, Map<number, number>>>,
  theme: ThemeId,
  regionId: string,
  channel: number,
): number {
  const partName = REGION_CHANNEL_PARTS[theme]?.[regionId]?.[channel];
  if (!partName) {
    throw new Error(`REGION_CHANNEL_PARTS 缺少 ${theme} / ${regionId} / decor-${channel} 代表性主体映射`);
  }
  const alpha = partAlphasByTheme[theme]?.get(partName)?.get(channel);
  return alpha ?? 0;
}

function findSingleChannelDiscernibilityViolations({
  themes,
  cssText = decorCss,
  caps = loadChannelAlphaCaps(cssText),
  partAlphasByTheme = renderAllThemesPartAlphas(cssText, caps),
  regionsMap = DECOR_REGIONS,
}: {
  themes: ReturnType<typeof loadThemeVars>;
  cssText?: string;
  caps?: ReturnType<typeof loadChannelAlphaCaps>;
  partAlphasByTheme?: Record<ThemeId, Map<string, Map<number, number>>>;
  regionsMap?: typeof DECOR_REGIONS;
}): string[] {
  const sceneFnByTheme: Record<string, string> = {
    midnight: "MidnightScene",
    forest: "ForestScene",
    shore: "ShoreScene",
  };
  const violations: string[] = [];
  for (const theme of THEMES as readonly ThemeId[]) {
    const vars = themes[theme];
    const groupOpacity = numberOf(vars, "decor-opacity");
    const usedChannels = new Set(extractSceneSurfaceChannels(decorTsx, sceneFnByTheme[theme]));
    for (const region of regionsMap[theme]) {
      const bgs = pageBackgroundsAt(vars, region.x, region.y);
      const bgNoOrb = bgs[2];
      for (const n of new Set(region.layers)) {
        usedChannels.delete(n);
        const effAlpha = resolveRegionEffectiveAlpha(partAlphasByTheme, theme, region.id, n);
        const singleLayer = [{ rgb: rgbOf(vars, `decor-${n}`), alpha: effAlpha }];
        const afterNoOrb = compositeGroup(bgNoOrb, singleLayer, groupOpacity);
        const dNoOrb = Math.hypot(
          afterNoOrb[0] - bgNoOrb[0],
          afterNoOrb[1] - bgNoOrb[1],
          afterNoOrb[2] - bgNoOrb[2],
        );
        if (!(dNoOrb >= 24)) {
          violations.push(
            `${theme} ${region.id} 单通道 decor-${n} (effAlpha=${effAlpha.toFixed(2)}): 无光斑 bg-deep dRGB=${dNoOrb.toFixed(2)} < 24`,
          );
        }
        if (region.y > 15 && region.y < 90) {
          const bgWithOrb = bgs[3];
          const afterWithOrb = compositeGroup(bgWithOrb, singleLayer, groupOpacity);
          const dWithOrb = Math.hypot(
            afterWithOrb[0] - bgWithOrb[0],
            afterWithOrb[1] - bgWithOrb[1],
            afterWithOrb[2] - bgWithOrb[2],
          );
          if (!(dWithOrb >= 24)) {
            violations.push(
              `${theme} ${region.id} 单通道 decor-${n} (effAlpha=${effAlpha.toFixed(2)}): 含光斑 bg-deep dRGB=${dWithOrb.toFixed(2)} < 24`,
            );
          }
        }
      }
    }
    for (const unregioned of usedChannels) {
      violations.push(`${theme} 使用了通道 decor-${unregioned}，但未出现在任何 DECOR_REGIONS 取样点中`);
    }
  }
  return violations;
}

describe("主题装饰对比度门禁（decor-contrast）", () => {
  it("三主题全部取样点、全部图元覆盖组合下，正文 / 次级 / 链接 / 引用 / 页脚都满足分流判定", () => {
    const rows = buildReport();
    const failed = rows
      .filter((r) => !r.pass)
      .map((r) => `${r.theme} ${r.region} ${r.fg}: 基线 ${r.baseline.toFixed(2)}，加装饰最差 ${r.after.toFixed(2)}`);
    expect(failed).toEqual([]);
    // 门禁确实覆盖了三主题与页脚，避免构图表被误删后恒真
    for (const theme of ["midnight", "forest", "shore"]) {
      expect(rows.some((r) => r.theme === theme && r.region === "页脚")).toBe(true);
      expect(rows.filter((r) => r.theme === theme && r.region !== "页脚").length).toBeGreaterThanOrEqual(8);
    }
  });

  it("通道 α 上限从 ThemeDecor.css 的 .theme-decor 读取，与契约一致", () => {
    expect(loadChannelAlphaCaps(decorCss)).toEqual({ 1: 0.55, 2: 0.7, 3: 0.8, 4: 0.7 });
  });

  it("缺少或越界的 α 上限会让门禁报错，而不是静默按默认值计算", () => {
    expect(() => loadChannelAlphaCaps(".theme-decor { --decor-a1: 0.5; }")).toThrow(/--decor-a2/);
    expect(() =>
      loadChannelAlphaCaps(".theme-decor { --decor-a1: 1.5; --decor-a2: 0.7; --decor-a3: 0.8; --decor-a4: 0.7; }"),
    ).toThrow(/--decor-a1/);
  });

  it("组合枚举反例：两层重叠能过 AA、单层近浪却跌破，枚举后必须判定失败", () => {
    const bg = [247, 240, 225];
    const fg = { rgb: [64, 86, 98], alpha: 1 };
    const wave = { rgb: [100, 155, 157], alpha: 0.7 };
    const dune = { rgb: [230, 214, 189], alpha: 0.7 };
    const onBg = (b: number[]) => contrast(fg.rgb, b);
    expect(onBg(bg)).toBeCloseTo(6.79, 2);
    expect(onBg(compositeGroup(bg, [wave, dune], 0.9))).toBeCloseTo(4.92, 2);
    expect(onBg(compositeGroup(bg, [wave], 0.9))).toBeCloseTo(3.71, 2);
    // 只算全部重叠会误判通过
    expect(onBg(compositeGroup(bg, [wave, dune], 0.9))).toBeGreaterThanOrEqual(AA);
    const result = evaluate({ backgrounds: [bg], fg, layerRgbs: [wave, dune], groupOpacity: 0.9 });
    expect(result.pass).toBe(false);
    expect(result.after).toBeCloseTo(3.71, 2);
  });

  it("基线本身低于 4.5 时，加装饰后不得低于基线", () => {
    const bg = [20, 48, 31];
    const fg = { rgb: [120, 135, 125], alpha: 1 };
    const baseline = contrast(fg.rgb, bg);
    expect(baseline).toBeLessThan(AA);
    const lighter = evaluate({ backgrounds: [bg], fg, layerRgbs: [{ rgb: [60, 90, 70], alpha: 0.5 }], groupOpacity: 1 });
    expect(lighter.pass).toBe(false);
    const darker = evaluate({ backgrounds: [bg], fg, layerRgbs: [{ rgb: [4, 12, 8], alpha: 0.5 }], groupOpacity: 1 });
    expect(darker.pass).toBe(true);
  });

  it("ThemeDecor.css 颜色与透明度分开写：没有带 α 的 rgba(var(--decor-…))", () => {
    expect(decorCss).not.toMatch(/rgba\(\s*var\(--decor-/);
  });

  it("非亮点图元的透明度只引用 --decor-aN 或其不超过 1 倍的 calc", () => {
    const rules = [...decorCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const violations: string[] = [];
    for (const [, selector, body] of rules) {
      if (/glow/.test(selector)) continue; // accent 不进对比度门禁
      for (const m of body.matchAll(/\b(fill|stroke|stop)-opacity:\s*([^;]+);/g)) {
        const value = m[2].trim();
        const direct = /^var\(--decor-a[1-4]\)$/.test(value);
        const scaled = /^calc\(var\(--decor-a[1-4]\) \* (0(?:\.\d+)?|1(?:\.0+)?)\)$/.exec(value);
        if (!direct && !scaled) violations.push(`${selector.trim()} ${m[1]}-opacity: ${value}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("客观可辨识度门禁：三主题各取样点按代表性主体有效绘制透明度合成装饰色相对页面底色具备显著欧氏色差（dRGB >= 24）", () => {
    const themes = loadThemeVars();
    const caps = loadChannelAlphaCaps();
    const partAlphasByTheme = renderAllThemesPartAlphas(decorCss, caps);
    const violations: string[] = [];
    let cornerAndBandCount = 0;

    for (const theme of THEMES as readonly ThemeId[]) {
      const vars = themes[theme];
      const groupOpacity = numberOf(vars, "decor-opacity");
      for (const region of DECOR_REGIONS[theme]) {
        const bgs = pageBackgroundsAt(vars, region.x, region.y);
        const layerRgbs = region.layers.map((n) => ({
          rgb: rgbOf(vars, `decor-${n}`),
          alpha: resolveRegionEffectiveAlpha(partAlphasByTheme, theme, region.id, n),
        }));
        const bgNoOrb = bgs[2];
        const afterNoOrb = compositeGroup(bgNoOrb, layerRgbs, groupOpacity);
        const dNoOrb = Math.hypot(
          afterNoOrb[0] - bgNoOrb[0],
          afterNoOrb[1] - bgNoOrb[1],
          afterNoOrb[2] - bgNoOrb[2],
        );

        if (region.y <= 15 || region.y >= 90) {
          cornerAndBandCount += 1;
        }
        if (!(dNoOrb >= 24)) {
          violations.push(`${theme} ${region.id}: 无光斑 bg-deep dRGB=${dNoOrb.toFixed(2)} < 24`);
        }
        if (region.y > 15 && region.y < 90) {
          const bgWithOrb = bgs[3];
          const afterWithOrb = compositeGroup(bgWithOrb, layerRgbs, groupOpacity);
          const dWithOrb = Math.hypot(
            afterWithOrb[0] - bgWithOrb[0],
            afterWithOrb[1] - bgWithOrb[1],
            afterWithOrb[2] - bgWithOrb[2],
          );
          if (!(dWithOrb >= 24)) {
            violations.push(`${theme} ${region.id}: 含光斑 bg-deep dRGB=${dWithOrb.toFixed(2)} < 24`);
          }
        }
      }
    }

    expect(cornerAndBandCount).toBe(11);
    expect(violations).toEqual([]);
  });

  it("单通道独立可辨识度门禁与反例：逐个主体通道读取有效绘制透明度满足色差下限，拦截叠层掩盖与实际绘制透明度退化", () => {
    const themes = loadThemeVars();
    const caps = loadChannelAlphaCaps();
    const partAlphasByTheme = renderAllThemesPartAlphas(decorCss, caps);
    expect(findSingleChannelDiscernibilityViolations({ themes, caps, partAlphasByTheme })).toEqual([]);

    // 反例 1：构造通道 1 颜色退化至接近底色（单通道 dRGB < 24），但通道 2 足够亮使 [1, 2] 叠层仍满足 dRGB >= 24
    const bgNoOrb = pageBackgroundsAt(themes.midnight, 90, 12)[2];
    const mutatedMidnight = new Map(themes.midnight);
    mutatedMidnight.set(
      "--decor-1-rgb",
      bgNoOrb.map((v) => Math.round(v)).join(", "),
    );
    mutatedMidnight.set("--decor-2-rgb", "210, 225, 250");
    const groupOpacity = numberOf(mutatedMidnight, "decor-opacity");
    const ch1Only = compositeGroup(
      bgNoOrb,
      [{ rgb: rgbOf(mutatedMidnight, "decor-1"), alpha: caps[1] }],
      groupOpacity,
    );
    const stacked12 = compositeGroup(
      bgNoOrb,
      [
        { rgb: rgbOf(mutatedMidnight, "decor-1"), alpha: caps[1] },
        { rgb: rgbOf(mutatedMidnight, "decor-2"), alpha: caps[2] },
      ],
      groupOpacity,
    );
    const dCh1 = Math.hypot(ch1Only[0] - bgNoOrb[0], ch1Only[1] - bgNoOrb[1], ch1Only[2] - bgNoOrb[2]);
    const dStacked = Math.hypot(
      stacked12[0] - bgNoOrb[0],
      stacked12[1] - bgNoOrb[1],
      stacked12[2] - bgNoOrb[2],
    );
    expect(dCh1).toBeLessThan(24);
    expect(dStacked).toBeGreaterThanOrEqual(24);

    const counterViolations = findSingleChannelDiscernibilityViolations({
      themes: { ...themes, midnight: mutatedMidnight },
      caps,
      partAlphasByTheme,
    });
    expect(counterViolations.length).toBeGreaterThan(0);
    expect(counterViolations.every((msg) => msg.includes("midnight") && msg.includes("decor-1"))).toBe(true);

    // 反例 2：保留全部颜色 token 与 .theme-decor 上限 --decor-a2 不变，仅将 CSS 规则 .decor-fill-2 的 fill-opacity 降为 0
    const degradedCss = decorCss.replace(
      /(\.decor-fill-2\s*\{[\s\S]*?fill-opacity:\s*)var\(--decor-a2\)/,
      "$1calc(var(--decor-a2) * 0)",
    );
    expect(loadChannelAlphaCaps(degradedCss)).toEqual(caps);
    const cssDegradedViolations = findSingleChannelDiscernibilityViolations({
      themes,
      cssText: degradedCss,
      caps,
    });
    expect(cssDegradedViolations.some((msg) => msg.includes("decor-2") && msg.includes("effAlpha=0.00"))).toBe(true);

    // 层叠契约校验：SVG presentation attribute 优先级低于类规则 .decor-fill-3，不得误把 presentation attribute=0 当作实际生效值
    const attrConflictAlphas = renderAllThemesPartAlphas(decorCss, caps, (theme, container) => {
      if (theme === "shore") {
        const sunPath = container.querySelector('[data-decor-part="shore-sun"] path.decor-fill-3');
        sunPath?.setAttribute("fill-opacity", "0");
      }
    });
    expect(resolveRegionEffectiveAlpha(attrConflictAlphas, "shore", "右上", 3)).toBe(caps[3]);
    expect(findSingleChannelDiscernibilityViolations({ themes, caps, partAlphasByTheme: attrConflictAlphas })).toEqual(
      [],
    );

    // 反例 3：保留全部 token 与 ThemeDecor.css 不变，通过内联样式将单个代表性主体 shore-sun 的 fill-opacity 降为 0（shore-umbrella 仍保持 0.8）
    const singlePartDegradedAlphas = renderAllThemesPartAlphas(decorCss, caps, (theme, container) => {
      if (theme === "shore") {
        const sunPath = container.querySelector<SVGPathElement>('[data-decor-part="shore-sun"] path.decor-fill-3');
        sunPath?.style.setProperty("fill-opacity", "0");
      }
    });
    const partDegradedViolations = findSingleChannelDiscernibilityViolations({
      themes,
      caps,
      partAlphasByTheme: singlePartDegradedAlphas,
    });
    expect(
      partDegradedViolations.some((msg) => msg.includes("shore 右上 单通道 decor-3") && msg.includes("effAlpha=0.00")),
    ).toBe(true);

    // 反例 4：通过桌面 @media 规则与组合选择器将星夜月面 fill-opacity 覆盖为 0，必须被可辨识度门禁拦截
    const mqZeroMoonCss = `${decorCss}\n@media (min-width: 900px) { .decor-moon-surface .decor-fill-2 { fill-opacity: 0; } }`;
    const mqViolations = findSingleChannelDiscernibilityViolations({
      themes,
      cssText: mqZeroMoonCss,
      caps,
    });
    expect(mqViolations.some((msg) => msg.includes("midnight 右上 单通道 decor-2") && msg.includes("effAlpha=0.00"))).toBe(
      true,
    );
  });

  it("场景通道自动对账与 .decor-stroke-3 样式契约：全部 surface 通道均纳入构图表，且通道 3 填充/描边均绑定 --decor-3-rgb 与 --decor-a3", () => {
    const classRules = parseScopedCssRules(decorCss);
    const stroke3 = classRules.find((r) => r.selector === ".decor-stroke-3")?.decls;
    expect(stroke3?.get("stroke")).toBe("rgb(var(--decor-3-rgb))");
    expect(stroke3?.get("stroke-opacity")).toBe("var(--decor-a3)");

    expect(extractSceneSurfaceChannels(decorTsx, "MidnightScene")).toEqual([1, 2]);
    expect(extractSceneSurfaceChannels(decorTsx, "ForestScene")).toEqual([1, 2, 4]);
    expect(extractSceneSurfaceChannels(decorTsx, "ShoreScene")).toEqual([1, 2, 3, 4]);
    expect(findUncoveredSceneChannels(decorTsx)).toEqual([]);

    // 反例自检：若某场景新增了未登记在构图表中的通道（如 MidnightScene 使用 decor-fill-3），必须报错
    const mutatedTsx = decorTsx.replace(
      'className="decor-fill-2" d={MOON_SURFACE_D}',
      'className="decor-fill-3" d={MOON_SURFACE_D}',
    );
    expect(findUncoveredSceneChannels(mutatedTsx)).toEqual([
      "midnight (MidnightScene) 使用了通道 3，但未纳入 DECOR_REGIONS/FOOTER_LAYERS",
    ]);
  });
});
