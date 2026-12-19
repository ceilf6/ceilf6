import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AA,
  DECOR_CSS_PATH,
  DECOR_REGIONS,
  FOOTER_LAYERS,
  ICP_FOOTER_CSS_PATH,
  THEMES,
  TOKENS_PATH,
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

const decorCss = readFileSync(DECOR_CSS_PATH, "utf8");
const tokensCss = readFileSync(TOKENS_PATH, "utf8");
const footerCss = readFileSync(ICP_FOOTER_CSS_PATH, "utf8");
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

/**
 * 静态令牌级单通道可辨识度校验（真实样式层叠、@media 与计算后绘制色/透明度由 verify-theme-decor.mjs 浏览器门禁校验）。
 */
function findSingleChannelDiscernibilityViolations({
  themes,
  caps,
  regionsMap = DECOR_REGIONS,
}: {
  themes: ReturnType<typeof loadThemeVars>;
  caps: ReturnType<typeof loadChannelAlphaCaps>;
  regionsMap?: typeof DECOR_REGIONS;
}): string[] {
  const sceneFnByTheme: Record<string, string> = {
    midnight: "MidnightScene",
    forest: "ForestScene",
    shore: "ShoreScene",
  };
  const violations: string[] = [];
  for (const theme of THEMES) {
    const vars = themes[theme];
    const groupOpacity = numberOf(vars, "decor-opacity");
    const usedChannels = new Set(extractSceneSurfaceChannels(decorTsx, sceneFnByTheme[theme]));
    for (const region of regionsMap[theme]) {
      const bgs = pageBackgroundsAt(vars, region.x, region.y);
      const bgNoOrb = bgs[2];
      for (const n of new Set(region.layers)) {
        usedChannels.delete(n);
        const singleLayer = [{ rgb: rgbOf(vars, `decor-${n}`), alpha: caps[n as 1 | 2 | 3 | 4] }];
        const afterNoOrb = compositeGroup(bgNoOrb, singleLayer, groupOpacity);
        const dNoOrb = Math.hypot(
          afterNoOrb[0] - bgNoOrb[0],
          afterNoOrb[1] - bgNoOrb[1],
          afterNoOrb[2] - bgNoOrb[2],
        );
        if (!(dNoOrb >= 24)) {
          violations.push(
            `${theme} ${region.id} 单通道 decor-${n}: 无光斑 bg-deep dRGB=${dNoOrb.toFixed(2)} < 24`,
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
              `${theme} ${region.id} 单通道 decor-${n}: 含光斑 bg-deep dRGB=${dWithOrb.toFixed(2)} < 24`,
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
      expect(rows.filter((r) => r.theme === theme && !r.region.startsWith("页脚")).length).toBeGreaterThanOrEqual(8);
    }
  });

  it("三套主题的页脚备案链接在静止态与悬浮态下的无装饰基线与加装饰最差情况均满足 WCAG AA（>= 4.5:1）且 pass 为 true", () => {
    const rows = buildReport();
    const violations: string[] = [];
    for (const theme of THEMES) {
      for (const region of ["页脚", "页脚悬浮"] as const) {
        const row = rows.find((r) => r.theme === theme && r.region === region);
        if (!row) {
          violations.push(`${theme}: 缺少 ${region} 行`);
          continue;
        }
        if (!row.pass || row.baseline < AA || row.after < AA) {
          violations.push(
            `${theme} ${region}: pass=${row.pass}, 基线 ${row.baseline.toFixed(2)}，加装饰最差 ${row.after.toFixed(2)}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("反例：--footer-fg 引用 var(--text-soft) 但 :root 缺失 --text-soft 派生定义（仅存 --text-soft-rgb）时必须报错", () => {
    const withoutDerivedDef = tokensCss
      .replace(/(--footer-fg:\s*)var\(--text-[a-z]+\);/, "$1var(--text-soft);")
      .replace(/^\s*--text-soft\s*:\s*[^;]+;\r?\n?/gm, "");
    expect(withoutDerivedDef).toMatch(/--text-soft-rgb\s*:/);
    expect(withoutDerivedDef).toMatch(/--footer-fg:\s*var\(--text-soft\);/);
    expect(withoutDerivedDef).not.toMatch(/--text-soft\s*:/);
    expect(() => buildReport({ tokensCss: withoutDerivedDef })).toThrow(/未定义.*--text-soft/);
  });

  it("反例：--footer-fg 引用的派生变量不是同通道不透明 rgb(var(--*-rgb))（如半透明 rgba 或错通道）时必须报错", () => {
    const withRgbaDerived = tokensCss.replace(
      /--text-soft:\s*rgb\(var\(--text-soft-rgb\)\);/,
      "--text-soft: rgba(var(--text-soft-rgb), 0.2);",
    );
    expect(withRgbaDerived).toContain("--text-soft: rgba(var(--text-soft-rgb), 0.2);");
    expect(() => buildReport({ tokensCss: withRgbaDerived })).toThrow(
      /--text-soft 必须为同通道不透明 rgb\(var\(--text-soft-rgb\)\)/,
    );

    const withWrongChannel = tokensCss.replace(
      /--text-soft:\s*rgb\(var\(--text-soft-rgb\)\);/,
      "--text-soft: rgb(var(--text-faint-rgb));",
    );
    expect(withWrongChannel).toContain("--text-soft: rgb(var(--text-faint-rgb));");
    expect(() => buildReport({ tokensCss: withWrongChannel })).toThrow(
      /--text-soft 必须为同通道不透明 rgb\(var\(--text-soft-rgb\)\)/,
    );
  });

  it("反例：--footer-opacity 为空串、0、超出 1（如 1.5）时必须报错；合法但跌破 AA（如 0.70）时 pass 必须为 false", () => {
    const withEmptyOpacity = tokensCss.replace(/--footer-opacity:\s*0\.78;/, "--footer-opacity: ;");
    expect(withEmptyOpacity).toContain("--footer-opacity: ;");
    expect(() => buildReport({ tokensCss: withEmptyOpacity })).toThrow(/--footer-opacity 不是数值/);

    const withZeroOpacity = tokensCss.replace(/--footer-opacity:\s*0\.78;/, "--footer-opacity: 0;");
    expect(withZeroOpacity).toContain("--footer-opacity: 0;");
    expect(() => buildReport({ tokensCss: withZeroOpacity })).toThrow(/0 < --footer-opacity <= 1/);

    const withOverOneOpacity = tokensCss.replace(/--footer-opacity:\s*0\.78;/, "--footer-opacity: 1.5;");
    expect(withOverOneOpacity).toContain("--footer-opacity: 1.5;");
    expect(() => buildReport({ tokensCss: withOverOneOpacity })).toThrow(/0 < --footer-opacity <= 1/);

    const withSubAaOpacity = tokensCss.replace(/--footer-opacity:\s*0\.78;/, "--footer-opacity: 0.70;");
    expect(withSubAaOpacity).toContain("--footer-opacity: 0.70;");
    const midnightResting = buildReport({ tokensCss: withSubAaOpacity }).find(
      (r) => r.theme === "midnight" && r.region === "页脚",
    );
    expect(midnightResting?.baseline).toBeLessThan(AA);
    expect(midnightResting?.pass).toBe(false);
  });

  it("反例：.icp-footer-link 或 .icp-footer-sep 静止态脱离 --footer-fg / --footer-opacity 令牌（如硬编码低透明度）时必须报错", () => {
    const detachedLinkOpacity = footerCss.replace(
      /(\.icp-footer-link\s*\{[\s\S]*?opacity:\s*)var\(--footer-opacity\)/,
      "$10.2",
    );
    expect(detachedLinkOpacity).not.toBe(footerCss);
    expect(() => buildReport({ footerCss: detachedLinkOpacity })).toThrow(
      /\.icp-footer-link 必须声明 opacity:\s*var\(--footer-opacity\)/,
    );

    const detachedSepColor = footerCss.replace(
      /(\.icp-footer-sep\s*\{[\s\S]*?color:\s*)var\(--footer-fg\)/,
      "$1var(--text-faint)",
    );
    expect(detachedSepColor).not.toBe(footerCss);
    expect(() => buildReport({ footerCss: detachedSepColor })).toThrow(
      /\.icp-footer-sep 必须声明 color:\s*var\(--footer-fg\)/,
    );
  });

  it("反例：.icp-footer-link:hover 退回低对比度颜色/透明度（如 --accent-gold × 0.9）时 pass 必须为 false，缺失规则时必须报错", () => {
    const legacyHoverCss = footerCss.replace(
      /\.icp-footer-link:hover\s*\{[^}]*\}/,
      ".icp-footer-link:hover { color: var(--accent-gold); opacity: 0.9; }",
    );
    const legacyHoverRows = buildReport({ footerCss: legacyHoverCss }).filter(
      (r) => r.region === "页脚悬浮",
    );
    expect(legacyHoverRows).toHaveLength(3);
    for (const row of legacyHoverRows) {
      expect(row.baseline).toBeLessThan(AA);
      expect(row.pass).toBe(false);
    }

    const withoutHoverRule = footerCss.replace(/\.icp-footer-link:hover\s*\{[^}]*\}/, "");
    expect(() => buildReport({ footerCss: withoutHoverRule })).toThrow(/\.icp-footer-link:hover/);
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

  it("静态令牌可辨识度门禁：三主题各取样点合成装饰色相对页面底色具备显著欧氏色差（dRGB >= 24）", () => {
    const themes = loadThemeVars();
    const caps = loadChannelAlphaCaps();
    const violations: string[] = [];
    let cornerAndBandCount = 0;

    for (const theme of THEMES) {
      const vars = themes[theme];
      const groupOpacity = numberOf(vars, "decor-opacity");
      for (const region of DECOR_REGIONS[theme]) {
        const bgs = pageBackgroundsAt(vars, region.x, region.y);
        const layerRgbs = region.layers.map((n) => ({
          rgb: rgbOf(vars, `decor-${n}`),
          alpha: caps[n as 1 | 2 | 3 | 4],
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

    expect(cornerAndBandCount).toBe(12);
    expect(violations).toEqual([]);
  });

  it("单通道独立令牌可辨识度门禁与反例：逐个 surface 通道独立合成满足色差下限，拒绝单通道退化靠叠层蒙混过关", () => {
    const themes = loadThemeVars();
    const caps = loadChannelAlphaCaps();
    expect(findSingleChannelDiscernibilityViolations({ themes, caps })).toEqual([]);

    // 反例：构造通道 1 颜色退化至接近底色（单通道 dRGB < 24），但通道 2 足够亮使 [1, 2] 叠层仍满足 dRGB >= 24
    const bgNoOrb = pageBackgroundsAt(themes.midnight, 50, 100)[2];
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
    });
    expect(counterViolations.length).toBeGreaterThan(0);
    expect(counterViolations.every((msg) => msg.includes("midnight") && msg.includes("decor-1"))).toBe(true);
  });

  it("场景通道自动对账与 .decor-stroke-3 样式契约：全部 surface 通道均纳入构图表，且通道 3 填充/描边均绑定 --decor-3-rgb 与 --decor-a3", () => {
    const stroke3Block = /\.decor-stroke-3\s*\{([^}]*)\}/.exec(decorCss)?.[1] ?? "";
    expect(stroke3Block).toMatch(/stroke:\s*rgb\(var\(--decor-3-rgb\)\)/);
    expect(stroke3Block).toMatch(/stroke-opacity:\s*var\(--decor-a3\)/);

    expect(extractSceneSurfaceChannels(decorTsx, "MidnightScene")).toEqual([1, 2]);
    expect(extractSceneSurfaceChannels(decorTsx, "ForestScene")).toEqual([1, 2, 4]);
    expect(extractSceneSurfaceChannels(decorTsx, "ShoreScene")).toEqual([1, 2, 3, 4]);
    expect(findUncoveredSceneChannels(decorTsx)).toEqual([]);

    // 反例自检：若某场景新增了未登记在构图表中的通道（如 MidnightScene 使用 decor-fill-3），必须报错
    const mutatedTsx = decorTsx.replace(
      'className="decor-fill-2" d={HORIZON_NEAR_D}',
      'className="decor-fill-3" d={HORIZON_NEAR_D}',
    );
    expect(mutatedTsx).not.toBe(decorTsx);
    expect(findUncoveredSceneChannels(mutatedTsx)).toEqual([
      "midnight (MidnightScene) 使用了通道 3，但未纳入 DECOR_REGIONS/FOOTER_LAYERS",
    ]);
  });
});
