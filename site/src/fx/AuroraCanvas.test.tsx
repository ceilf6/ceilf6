import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { AURORA_FRAG, AuroraCanvas } from "./AuroraCanvas";
import { useFxQuality } from "./quality";
import { initQuadProgram } from "./webgl";
import type { QuadProgram } from "./webgl";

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

  it("挂载时从设计变量读取颜色并写入 uniform3f，同时传入 uSign = +1", () => {
    document.documentElement.style.setProperty("--aurora-1-rgb", "0, 255, 0");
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
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA1" }, 0, 1, 0);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uBase" }, 11 / 255, 18 / 255, 38 / 255);
    expect(uniform1f).toHaveBeenCalledWith({ name: "uSign" }, 1);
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
