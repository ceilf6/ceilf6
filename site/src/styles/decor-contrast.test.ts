import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AA,
  DECOR_CSS_PATH,
  buildReport,
  compositeGroup,
  contrast,
  evaluate,
  loadChannelAlphaCaps,
} from "../../scripts/decor-contrast.mjs";

const decorCss = readFileSync(DECOR_CSS_PATH, "utf8");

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
});
