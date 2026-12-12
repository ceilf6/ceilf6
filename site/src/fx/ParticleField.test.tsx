import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { resetThemeStateForTests, setTheme } from "../theme/theme";
import * as particlesMod from "./particles";
import { ParticleField } from "./ParticleField";
import { useFxQuality } from "./quality";

vi.mock(import("./quality"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useFxQuality: vi.fn(actual.useFxQuality) };
});

afterEach(() => {
  vi.mocked(useFxQuality).mockReset();
  vi.restoreAllMocks();
  resetThemeStateForTests();
  document.documentElement.removeAttribute("style");
});

describe("ParticleField", () => {
  it("挂载时读取 --particle-dot-rgb / --particle-dot2-rgb / --particle-link-rgb / --particle-link-alpha 绘制", () => {
    document.documentElement.style.setProperty("--particle-dot-rgb", "10, 200, 30");
    document.documentElement.style.setProperty("--particle-dot2-rgb", "40, 50, 220");
    document.documentElement.style.setProperty("--particle-link-rgb", "210, 80, 90");
    document.documentElement.style.setProperty("--particle-link-alpha", "0.8");

    // 2 个粒子各消费 6 次 Math.random()：[x, y, vx, vy, r, gold]
    // 粒子 0 gold=true (0.2 < 0.35)，粒子 1 gold=false (0.8 >= 0.35)；初速设 0（rand=0.5）使首帧步进后距离精确可算
    const seq = [0.1, 0.2, 0.5, 0.5, 0.5, 0.2, 0.4, 0.2, 0.5, 0.5, 0.5, 0.8];
    let idx = 0;
    vi.spyOn(Math, "random").mockImplementation(() => seq[idx++ % seq.length]);

    vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
      toJSON: () => ({}),
    } as DOMRect);

    const fillStyles: string[] = [];
    const strokeStyles: string[] = [];
    let currentFill = "";
    let currentStroke = "";
    const ctxStub = {
      setTransform() {},
      clearRect() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      lineWidth: 1,
      get fillStyle() {
        return currentFill;
      },
      set fillStyle(v: string) {
        currentFill = v;
      },
      get strokeStyle() {
        return currentStroke;
      },
      set strokeStyle(v: string) {
        currentStroke = v;
      },
      fill() {
        fillStyles.push(currentFill);
      },
      stroke() {
        strokeStyles.push(currentStroke);
      },
    } as unknown as CanvasRenderingContext2D;

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) =>
      kind === "2d" ? ctxStub : null) as typeof HTMLCanvasElement.prototype.getContext);

    let rafCb: FrameRequestCallback | null = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCb = cb;
      return 1;
    });

    render(<ParticleField count={2} />);
    expect(rafCb).not.toBeNull();
    rafCb!(performance.now() + 16.7);

    // 两点相距 30px（100px 宽上 x=10 与 x=40），maxDist=110 => a = 1 - 30/110 = 80/110
    // 乘上注入的 linkAlpha=0.8 => (80/110 * 0.8).toFixed(3) = "0.582"（默认 0.45 则为 "0.327"）
    expect(strokeStyles).toContain("rgba(210,80,90,0.582)");
    expect(fillStyles).toContain("rgba(10,200,30,0.95)");
    expect(fillStyles).toContain("rgba(40,50,220,0.9)");
  });

  it("页内切换 midnight -> forest -> midnight 时不重建粒子场，按比值原地缩放 vx/vy/bvx/bvy；lite 档主动补画一帧", () => {
    const createSpy = vi.spyOn(particlesMod, "createField");
    vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
      toJSON: () => ({}),
    } as DOMRect);

    const fillStyles: string[] = [];
    let currentFill = "";
    let clearCalls = 0;
    const ctxStub = {
      setTransform() {},
      clearRect() {
        clearCalls += 1;
      },
      beginPath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      lineWidth: 1,
      get fillStyle() {
        return currentFill;
      },
      set fillStyle(v: string) {
        currentFill = v;
      },
      strokeStyle: "",
      fill() {
        fillStyles.push(currentFill);
      },
      stroke() {},
    } as unknown as CanvasRenderingContext2D;

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) =>
      kind === "2d" ? ctxStub : null) as typeof HTMLCanvasElement.prototype.getContext);
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);

    // 1) full 档：锚定 midnight 起始倍率 1，切换主题原地缩放现有粒子速度，不重新调用 createField
    setTheme("midnight");
    const { unmount } = render(<ParticleField count={3} />);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const createdParticles = createSpy.mock.results[0]!.value as particlesMod.Particle[];
    const p0 = createdParticles[0]!;
    p0.vx = 0.2;
    p0.vy = -0.3;
    p0.bvx = 0.2;
    p0.bvy = -0.3;
    const origX = p0.x;
    const origY = p0.y;

    setTheme("forest");
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(p0.x).toBe(origX);
    expect(p0.y).toBe(origY);
    expect(p0.vx).toBeCloseTo(0.2 * 0.65, 6);
    expect(p0.vy).toBeCloseTo(-0.3 * 0.65, 6);
    expect(p0.bvx).toBeCloseTo(0.2 * 0.65, 6);
    expect(p0.bvy).toBeCloseTo(-0.3 * 0.65, 6);

    setTheme("midnight");
    expect(p0.vx).toBeCloseTo(0.2, 6);
    expect(p0.bvx).toBeCloseTo(0.2, 6);
    unmount();

    // 2) lite 档（无 rAF 循环）：切换主题必须同步主动调 draw() 重画一帧新颜色
    vi.mocked(useFxQuality).mockReturnValue("lite");
    clearCalls = 0;
    fillStyles.length = 0;
    document.documentElement.style.setProperty("--particle-dot-rgb", "255, 192, 105");
    document.documentElement.style.setProperty("--particle-dot2-rgb", "245, 248, 255");

    render(<ParticleField count={4} />);
    expect(clearCalls).toBe(1);

    fillStyles.length = 0;
    document.documentElement.style.setProperty("--particle-dot-rgb", "214, 232, 122");
    document.documentElement.style.setProperty("--particle-dot2-rgb", "228, 244, 218");
    setTheme("forest");
    expect(clearCalls).toBe(2);
    expect(
      fillStyles.some((s) => s === "rgba(214,232,122,0.95)" || s === "rgba(228,244,218,0.9)"),
    ).toBe(true);
  });

  it("prefers-reduced-motion: reduce 下不触碰 2D 画布上下文", () => {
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
    render(<ParticleField />);
    expect(getContext).not.toHaveBeenCalled();
  });
});
