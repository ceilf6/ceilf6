import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PUBLISHED_THEMES } from "../theme/theme";
import {
  FX_NUMBER_FALLBACKS,
  FX_RGB_FALLBACKS,
  PARTICLE_SPEED_BY_THEME,
  getParticleSpeedScale,
  readAlphaToken,
  readAuroraPalette,
  readRgbToken,
  rgba,
  scaleParticleSpeeds,
  toVec3,
} from "./palette";

function resolveSiteDir(): string {
  const cwd = process.cwd();
  return existsSync(resolve(cwd, "src/styles/tokens.css")) ? cwd : resolve(cwd, "site");
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * 仅提取 CSS 文本中第一个顶层 `:root { ... }` 块的自定义属性声明。
 * 限定首个 `:root` 块以隔离灯箱锁定块及后续 `[data-theme="..."]` 主题覆盖块。
 */
function parseFirstRootBlock(css: string): Map<string, string> {
  const clean = stripCssComments(css);
  const match = /(?:^|[}\s]):root\s*\{([^}]*)\}/.exec(clean);
  if (!match) {
    throw new Error("tokens.css 未找到顶层 :root 块");
  }
  const map = new Map<string, string>();
  for (const segment of match[1].split(";")) {
    const idx = segment.indexOf(":");
    if (idx === -1) continue;
    const prop = segment.slice(0, idx).trim();
    const val = segment.slice(idx + 1).trim();
    if (prop.startsWith("--")) {
      map.set(prop, val);
    }
  }
  return map;
}

afterEach(() => {
  document.documentElement.removeAttribute("style");
  delete document.documentElement.dataset.theme;
});

describe("fx/palette", () => {
  describe("readRgbToken", () => {
    const fallback: [number, number, number] = [11, 18, 38];

    it("从 document.documentElement 读取合法 R, G, B 三元组", () => {
      document.documentElement.style.setProperty("--aurora-1-rgb", "0, 255, 128");
      expect(readRgbToken("--aurora-1-rgb", fallback)).toEqual([0, 255, 128]);

      document.documentElement.style.setProperty("--aurora-1-rgb", "  79 , 130 , 255 ");
      expect(readRgbToken("--aurora-1-rgb", fallback)).toEqual([79, 130, 255]);
    });

    it("变量缺失、空串、缺/多分量、非整数、NaN、<0 或 >255 时返回 fallback 副本", () => {
      const resMissing = readRgbToken("--aurora-1-rgb", fallback);
      expect(resMissing).toEqual([11, 18, 38]);
      expect(resMissing).not.toBe(fallback);

      const invalidCases = [
        "",
        "   ",
        "255, 192",
        "255, 192, 105, 1",
        "255, , 105",
        "12.5, 20, 30",
        "NaN, 20, 30",
        "abc, 20, 30",
        "-1, 20, 30",
        "256, 20, 30",
        "10, 999, 30",
      ];
      for (const bad of invalidCases) {
        document.documentElement.style.setProperty("--test-bad-rgb", bad);
        expect(readRgbToken("--test-bad-rgb", fallback), `case: "${bad}"`).toEqual([11, 18, 38]);
      }
    });
  });

  describe("readAlphaToken", () => {
    it("读取 [0, 1] 合法浮点数值", () => {
      document.documentElement.style.setProperty("--particle-link-alpha", "0.8");
      expect(readAlphaToken("--particle-link-alpha", 0.45)).toBe(0.8);

      document.documentElement.style.setProperty("--particle-link-alpha", "0");
      expect(readAlphaToken("--particle-link-alpha", 0.45)).toBe(0);

      document.documentElement.style.setProperty("--particle-link-alpha", "1");
      expect(readAlphaToken("--particle-link-alpha", 0.45)).toBe(1);

      document.documentElement.style.setProperty("--particle-link-alpha", ".35");
      expect(readAlphaToken("--particle-link-alpha", 0.45)).toBe(0.35);

      document.documentElement.style.setProperty("--particle-link-alpha", "5e-1");
      expect(readAlphaToken("--particle-link-alpha", 0.45)).toBe(0.5);

      document.documentElement.style.setProperty("--particle-link-alpha", "2.5E-1");
      expect(readAlphaToken("--particle-link-alpha", 0.45)).toBe(0.25);
    });

    it("缺失、空串、非法 CSS 数值（含尾随小数点 0.）、<0 或 >1 时回落 0.45", () => {
      expect(readAlphaToken("--particle-link-alpha", 0.45)).toBe(0.45);

      for (const bad of [
        "",
        "   ",
        "abc",
        "NaN",
        "0.",
        "1.",
        "+.",
        "1e",
        "1e2",
        "0.5px",
        "0x1",
        "-0.01",
        "1.01",
      ]) {
        document.documentElement.style.setProperty("--test-bad-alpha", bad);
        expect(readAlphaToken("--test-bad-alpha", 0.45), `case: "${bad}"`).toBe(0.45);
      }
    });
  });

  describe("rgba 与 toVec3", () => {
    it("rgba 正确拼接数值与字符串透明度", () => {
      expect(rgba([255, 192, 105], 0.95)).toBe("rgba(255,192,105,0.95)");
      expect(rgba([245, 248, 255], "0.225")).toBe("rgba(245,248,255,0.225)");
    });

    it("toVec3 精确换算到 [0, 1] 浮点分量", () => {
      const [r, g, b] = toVec3([0, 255, 98]);
      expect(r).toBe(0);
      expect(g).toBe(1);
      expect(b).toBeCloseTo(98 / 255, 7);
    });
  });

  describe("粒子速度倍率与极光混合符号辅助函数", () => {
    it("PARTICLE_SPEED_BY_THEME 覆盖全部已发布主题：midnight 为 1、forest 为更慢的 0.65、shore 为 0.85，未知主题安全回落 1", () => {
      expect(Object.keys(PARTICLE_SPEED_BY_THEME).sort()).toEqual([...PUBLISHED_THEMES].sort());
      expect(PARTICLE_SPEED_BY_THEME.midnight).toBe(1);
      expect(PARTICLE_SPEED_BY_THEME.forest).toBe(0.65);
      expect(PARTICLE_SPEED_BY_THEME.shore).toBe(0.85);
      expect(PARTICLE_SPEED_BY_THEME.forest).toBeLessThan(PARTICLE_SPEED_BY_THEME.shore);
      expect(PARTICLE_SPEED_BY_THEME.shore).toBeLessThan(PARTICLE_SPEED_BY_THEME.midnight);
      expect(getParticleSpeedScale("midnight")).toBe(1);
      expect(getParticleSpeedScale("forest")).toBe(0.65);
      expect(getParticleSpeedScale("shore")).toBe(0.85);
      expect(getParticleSpeedScale("unknown-theme")).toBe(1);
      expect(getParticleSpeedScale("__proto__")).toBe(1);
    });

    it("readAuroraPalette 在 midnight/forest 下返回 sign = +1，在 shore 下返回减色合成 sign = -1", () => {
      expect(readAuroraPalette().sign).toBe(1);
      document.documentElement.dataset.theme = "forest";
      expect(readAuroraPalette().sign).toBe(1);
      document.documentElement.dataset.theme = "shore";
      expect(readAuroraPalette().sign).toBe(-1);
    });

    it("scaleParticleSpeeds 原地等比缩放 vx/vy/bvx/bvy 且不改动坐标", () => {
      const ps = [{ x: 12, y: 34, vx: 0.2, vy: -0.4, bvx: 0.2, bvy: -0.4 }];
      scaleParticleSpeeds(ps, 1);
      expect(ps[0]).toEqual({ x: 12, y: 34, vx: 0.2, vy: -0.4, bvx: 0.2, bvy: -0.4 });

      scaleParticleSpeeds(ps, 0.5);
      expect(ps[0].x).toBe(12);
      expect(ps[0].y).toBe(34);
      expect(ps[0].vx).toBeCloseTo(0.1, 6);
      expect(ps[0].vy).toBeCloseTo(-0.2, 6);
      expect(ps[0].bvx).toBeCloseTo(0.1, 6);
      expect(ps[0].bvy).toBeCloseTo(-0.2, 6);
    });
  });

  describe("回退常量与 tokens.css 首个 :root 块 1:1 对账", () => {
    it("parseFirstRootBlock 严格只读取第一个 :root 块，忽略后续锁定块与主题块", () => {
      const sample = `
        /* comment :root { --aurora-1-rgb: 0, 0, 0; } */
        :root {
          --aurora-1-rgb: 255, 192, 105;
        }
        :root[data-theme="forest"] {
          --aurora-1-rgb: 1, 2, 3;
        }
        .viewer-screen {
          --aurora-1-rgb: 9, 9, 9;
        }
      `;
      expect(parseFirstRootBlock(sample).get("--aurora-1-rgb")).toBe("255, 192, 105");
    });

    it("FX_RGB_FALLBACKS（9 项）与 FX_NUMBER_FALLBACKS 与 tokens.css 首个 :root 完全一致", () => {
      const tokensPath = resolve(resolveSiteDir(), "src/styles/tokens.css");
      const rootVars = parseFirstRootBlock(readFileSync(tokensPath, "utf8"));

      const rgbKeys = Object.keys(FX_RGB_FALLBACKS) as Array<keyof typeof FX_RGB_FALLBACKS>;
      expect(rgbKeys).toHaveLength(9);

      for (const key of rgbKeys) {
        const raw = rootVars.get(key);
        expect(raw, `tokens.css :root 缺少 ${key}`).toBeDefined();
        const parsed = raw!.split(",").map((s) => Number(s.trim()));
        expect(parsed, `${key} 值与 tokens.css 不一致`).toEqual([...FX_RGB_FALLBACKS[key]]);
      }

      const numKeys = Object.keys(FX_NUMBER_FALLBACKS) as Array<keyof typeof FX_NUMBER_FALLBACKS>;
      expect(numKeys).toContain("--particle-link-alpha");
      for (const key of numKeys) {
        const raw = rootVars.get(key);
        expect(raw, `tokens.css :root 缺少 ${key}`).toBeDefined();
        expect(Number(raw), `${key} 值与 tokens.css 不一致`).toBe(FX_NUMBER_FALLBACKS[key]);
      }
    });
  });
});
