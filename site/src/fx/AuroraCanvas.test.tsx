import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { resetThemeStateForTests, setTheme } from "../theme/theme";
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
  resetThemeStateForTests();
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

  it("页内连续切换 midnight -> shore -> forest 时在同一个 WebGL program 上原地重传颜色，且 uSign 依次传入 +1 -> -1 -> +1", () => {
    setTheme("midnight");
    document.documentElement.style.setProperty("--aurora-base-rgb", "11, 18, 38");
    document.documentElement.style.setProperty("--aurora-1-rgb", "255, 192, 105");
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);

    const uniform3f = vi.fn();
    const uniform1f = vi.fn();
    const destroy = vi.fn();
    const prog: QuadProgram = {
      gl: {
        viewport() {},
        uniform1f,
        uniform2f() {},
        uniform3f,
      } as unknown as WebGLRenderingContext,
      uniform: (name) => ({ name }) as unknown as WebGLUniformLocation,
      draw() {},
      destroy,
    };
    vi.mocked(initQuadProgram).mockReturnValue(prog);

    render(<AuroraCanvas className="hero-aurora" />);
    expect(initQuadProgram).toHaveBeenCalledTimes(1);

    // 1) 初始挂载 midnight -> uSign = +1
    const getUSignCalls = () =>
      uniform1f.mock.calls
        .filter((call) => (call[0] as { name?: string })?.name === "uSign")
        .map((call) => call[1]);
    expect(getUSignCalls()).toEqual([1]);

    // 2) 切换到浅色 shore -> 同一 program 重传颜色且 uSign = -1
    document.documentElement.style.setProperty("--aurora-base-rgb", "247, 240, 225");
    document.documentElement.style.setProperty("--aurora-1-rgb", "108, 22, 28");
    setTheme("shore");
    expect(initQuadProgram).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
    expect(uniform3f).toHaveBeenCalledWith({ name: "uBase" }, 247 / 255, 240 / 255, 225 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA1" }, 108 / 255, 22 / 255, 28 / 255);
    expect(getUSignCalls()).toEqual([1, -1]);

    // 3) 切回深色 forest -> 同一 program 重传颜色且 uSign 恢复 +1
    document.documentElement.style.setProperty("--aurora-base-rgb", "7, 18, 12");
    document.documentElement.style.setProperty("--aurora-1-rgb", "96, 168, 92");
    setTheme("forest");
    expect(initQuadProgram).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
    expect(uniform3f).toHaveBeenCalledWith({ name: "uBase" }, 7 / 255, 18 / 255, 12 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA1" }, 96 / 255, 168 / 255, 92 / 255);
    expect(getUSignCalls()).toEqual([1, -1, 1]);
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
