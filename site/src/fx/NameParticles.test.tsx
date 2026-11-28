import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { NameParticles } from "./NameParticles";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("style");
});

describe("NameParticles", () => {
  it("读取 --particle-dot-rgb 与 --particle-dot2-rgb 绘制姓名粒子，离屏采样遮罩保持 #fff", () => {
    vi.useFakeTimers();
    document.documentElement.style.setProperty("--particle-dot-rgb", "12, 234, 56");
    document.documentElement.style.setProperty("--particle-dot2-rgb", "78, 90, 210");

    // 2 个采样点各消费 4 次 Math.random()：[x, y, gold, jit]
    // 点 0 gold=true (0.2 < 0.45)，点 1 gold=false (0.8 >= 0.45)
    const seq = [0.3, 0.3, 0.2, 0.1, 0.6, 0.6, 0.8, 0.2];
    let idx = 0;
    vi.spyOn(Math, "random").mockImplementation(() => seq[idx++ % seq.length]);

    const mainFillStyles: string[] = [];
    const offMaskFillStyles: string[] = [];
    let mainFill = "";
    let offFill = "";

    const mainCtx = {
      setTransform() {},
      clearRect() {},
      get fillStyle() {
        return mainFill;
      },
      set fillStyle(v: string) {
        mainFill = v;
      },
      fillRect() {
        mainFillStyles.push(mainFill);
      },
    } as unknown as CanvasRenderingContext2D;

    const offCtx = {
      font: "",
      textAlign: "start",
      textBaseline: "alphabetic",
      get fillStyle() {
        return offFill;
      },
      set fillStyle(v: string) {
        offFill = v;
      },
      fillText() {
        offMaskFillStyles.push(offFill);
      },
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        const width = Math.max(4, w);
        const height = Math.max(4, h);
        const data = new Uint8ClampedArray(width * height * 4);
        // gap=3 采样：在 (0, 0) 与 (3, 0) 放置两个不透明像素
        data[3] = 255;
        data[3 * 4 + 3] = 255;
        return { width, height, data } as ImageData;
      },
    } as unknown as CanvasRenderingContext2D;

    let ctxCall = 0;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) => {
      if (kind !== "2d") return null;
      ctxCall += 1;
      return ctxCall === 1 ? mainCtx : offCtx;
    }) as typeof HTMLCanvasElement.prototype.getContext);

    let rafCb: FrameRequestCallback | null = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCb = cb;
      return 1;
    });

    const onDone = vi.fn();
    const onUnsupported = vi.fn();
    render(<NameParticles text="王景宏" onDone={onDone} onUnsupported={onUnsupported} />);

    // 推进 800ms 兜底定时器触发采样与首帧挂载
    vi.advanceTimersByTime(800);
    expect(onUnsupported).not.toHaveBeenCalled();
    expect(offMaskFillStyles).toEqual(["#fff"]);
    expect(rafCb).not.toBeNull();

    // 首帧 t=0 处于 ASSEMBLE 阶段：alpha = 0.9 => dot "0.900"，dot2 (0.9 * 0.85).toFixed(3) = "0.765"
    rafCb!(100);
    expect(mainFillStyles).toContain("rgba(12,234,56,0.900)");
    expect(mainFillStyles).toContain("rgba(78,90,210,0.765)");
  });
});
