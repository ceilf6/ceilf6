import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { ParticleField } from "./ParticleField";

afterEach(() => {
  vi.restoreAllMocks();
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
