import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { AURORA_FRAG, AuroraCanvas } from "./AuroraCanvas";
import { FX_RGB_FALLBACKS, sampleAuroraColor, toVec3 } from "./palette";
import type { AuroraPalette } from "./palette";
import { useFxQuality } from "./quality";
import { initQuadProgram } from "./webgl";
import type { QuadProgram } from "./webgl";

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]: readonly [number, number, number]): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function wcagContrast(
  fg: readonly [number, number, number],
  bg: readonly [number, number, number],
): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function compositeOver(
  scrimRgb: readonly [number, number, number],
  alpha: number,
  backdrop: readonly [number, number, number],
): [number, number, number] {
  return [
    scrimRgb[0] * alpha + backdrop[0] * (1 - alpha),
    scrimRgb[1] * alpha + backdrop[1] * (1 - alpha),
    scrimRgb[2] * alpha + backdrop[2] * (1 - alpha),
  ];
}

function scanWorstAuroraContrast(
  palette: AuroraPalette,
  fg: readonly [number, number, number],
  aspects: readonly number[],
  scrim?: { rgb: readonly [number, number, number]; alpha: number },
): number {
  let worst = Infinity;
  for (const aspect of aspects) {
    for (let t = 0; t <= 120; t += 1) {
      for (let yi = 0; yi <= 16; yi += 1) {
        const v = yi / 16;
        for (let xi = 0; xi <= 16; xi += 1) {
          const u = xi / 16;
          const rawBg = sampleAuroraColor([u, v], t, aspect, palette);
          const bg = scrim ? compositeOver(scrim.rgb, scrim.alpha, rawBg) : rawBg;
          const cr = wcagContrast(fg, bg);
          if (cr < worst) worst = cr;
        }
      }
    }
  }
  return worst;
}

// 默认透传真实实现，仅特定用例内改返回值
vi.mock(import("./quality"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useFxQuality: vi.fn(actual.useFxQuality) };
});

vi.mock(import("./webgl"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, initQuadProgram: vi.fn(actual.initQuadProgram) };
});

afterEach(() => {
  // restoreAllMocks 只管 spyOn；vi.fn 需 mockReset 才会还原为传入的真实实现
  vi.mocked(useFxQuality).mockReset();
  vi.mocked(initQuadProgram).mockReset();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("style");
});

describe("AuroraCanvas", () => {
  it("着色器源码不含颜色 vec3 字面量（仅保留 vec3(0.0) 累加器初值）", () => {
    const vec3Calls = AURORA_FRAG.match(/\bvec3\s*\([^)]*\)/g) ?? [];
    const nonZeroVec3 = vec3Calls.filter((c) => c.replace(/\s+/g, "") !== "vec3(0.0)");
    expect(nonZeroVec3).toEqual([]);
  });

  it("挂载时从 5 个独立设计变量读取颜色并逐一写入对应 uniform3f，同时传入 uSign = +1", () => {
    document.documentElement.style.setProperty("--aurora-base-rgb", "10, 20, 30");
    document.documentElement.style.setProperty("--aurora-1-rgb", "40, 50, 60");
    document.documentElement.style.setProperty("--aurora-2-rgb", "70, 80, 90");
    document.documentElement.style.setProperty("--aurora-3-rgb", "100, 110, 120");
    document.documentElement.style.setProperty("--aurora-4-rgb", "130, 140, 150");
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);

    const uniform3f = vi.fn();
    const uniform1f = vi.fn();
    const gl = {
      viewport() {},
      uniform1f,
      uniform2f() {},
      uniform3f,
    } as unknown as WebGLRenderingContext;
    const prog: QuadProgram = {
      gl,
      uniform: (name) => ({ name }) as unknown as WebGLUniformLocation,
      draw() {},
      destroy() {},
    };
    vi.mocked(initQuadProgram).mockReturnValue(prog);

    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    expect(container.querySelector("canvas")).not.toBeNull();
    expect(uniform3f).toHaveBeenCalledTimes(5);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uBase" }, 10 / 255, 20 / 255, 30 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA1" }, 40 / 255, 50 / 255, 60 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA2" }, 70 / 255, 80 / 255, 90 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA3" }, 100 / 255, 110 / 255, 120 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA4" }, 130 / 255, 140 / 255, 150 / 255);
    expect(uniform1f).toHaveBeenCalledWith({ name: "uSign" }, 1);
  });

  it("午夜蓝默认极光 t=0…120s 时间扫描最坏帧文字对比度与原近似常量一致且不退化", () => {
    const legacyPalette: AuroraPalette = {
      base: [0.043, 0.071, 0.149],
      a1: [1.0, 0.75, 0.41],
      a2: [0.75, 0.57, 0.95],
      a3: [1.0, 0.6, 0.38],
      a4: [0.31, 0.51, 1.0],
      sign: 1,
    };
    const tokenPalette: AuroraPalette = {
      base: toVec3(FX_RGB_FALLBACKS["--aurora-base-rgb"]),
      a1: toVec3(FX_RGB_FALLBACKS["--aurora-1-rgb"]),
      a2: toVec3(FX_RGB_FALLBACKS["--aurora-2-rgb"]),
      a3: toVec3(FX_RGB_FALLBACKS["--aurora-3-rgb"]),
      a4: toVec3(FX_RGB_FALLBACKS["--aurora-4-rgb"]),
      sign: 1,
    };
    const textMain = toVec3([245, 248, 255]);
    const textMuted = toVec3([194, 210, 234]);
    const heroScrim = { rgb: toVec3([11, 18, 38]), alpha: 0.5 };
    const aspects = [1280 / 800, 375 / 812];

    const legacyRawMainCr = scanWorstAuroraContrast(legacyPalette, textMain, aspects);
    const tokenRawMainCr = scanWorstAuroraContrast(tokenPalette, textMain, aspects);
    const legacyRawMutedCr = scanWorstAuroraContrast(legacyPalette, textMuted, aspects);
    const tokenRawMutedCr = scanWorstAuroraContrast(tokenPalette, textMuted, aspects);

    // 裸极光画布（无面板遮罩）最坏帧对比度相对原两位小数着色器常量零退化（差值 < 0.03）
    expect(Math.abs(tokenRawMainCr - legacyRawMainCr)).toBeLessThan(0.03);
    expect(Math.abs(tokenRawMutedCr - legacyRawMutedCr)).toBeLessThan(0.03);

    // Hero 文字承载于 .hero-content（rgba(var(--bg-void-rgb), 0.5) 叠在极光上），全时段满足 WCAG AA ≥ 4.5
    const heroMainCr = scanWorstAuroraContrast(tokenPalette, textMain, aspects, heroScrim);
    const heroMutedCr = scanWorstAuroraContrast(tokenPalette, textMuted, aspects, heroScrim);
    expect(heroMainCr).toBeGreaterThanOrEqual(4.5);
    expect(heroMutedCr).toBeGreaterThanOrEqual(4.5);
  });

  it("无 WebGL(jsdom)渲染静态渐变兜底 div", () => {
    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    // effect 里同步判定失败并切换
    expect(container.querySelector(".aurora-fallback")).not.toBeNull();
    expect(container.querySelector("canvas")).toBeNull();
  });

  it("兜底 div 保留传入 className 且对读屏隐藏", () => {
    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    const fallback = container.querySelector(".aurora-fallback");
    expect(fallback).toHaveClass("hero-aurora");
    expect(fallback).toHaveAttribute("aria-hidden", "true");
  });

  it("prefers-reduced-motion: reduce 直接走兜底，不触碰 WebGL", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
          onchange: null,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    expect(container.querySelector(".aurora-fallback")).not.toBeNull();
    expect(getContext).not.toHaveBeenCalled();
  });

  it("lite 档直接走兜底，不触碰 WebGL", () => {
    vi.mocked(useFxQuality).mockReturnValue("lite");
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    expect(container.querySelector(".aurora-fallback")).not.toBeNull();
    expect(getContext).not.toHaveBeenCalled();
  });
});
