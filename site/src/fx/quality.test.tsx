import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetFxQuality,
  createFpsMeter,
  getFxQuality,
  resumeFxProbe,
  startFxProbe,
  suspendFxProbe,
  useFxProbeStart,
} from "./quality";

describe("createFpsMeter", () => {
  it("60fps 采样窗口结束判 full", () => {
    const m = createFpsMeter({ sampleMs: 1000, threshold: 40 });
    let verdict: string | null = null;
    for (let t = 0; t <= 1100 && verdict === null; t += 16.7) verdict = m.frame(t);
    expect(verdict).toBe("full");
  });
  it("20fps 判 lite", () => {
    const m = createFpsMeter({ sampleMs: 1000, threshold: 40 });
    let verdict: string | null = null;
    for (let t = 0; t <= 1100 && verdict === null; t += 50) verdict = m.frame(t);
    expect(verdict).toBe("lite");
  });
  it("采样窗口未满返回 null", () => {
    const m = createFpsMeter({ sampleMs: 1000, threshold: 40 });
    expect(m.frame(0)).toBeNull();
    expect(m.frame(500)).toBeNull();
  });
  it("采样中途标签页挂起不误判 lite", () => {
    const m = createFpsMeter({ sampleMs: 1000, threshold: 40 });
    let verdict: string | null = m.frame(0);
    let t = 0;
    for (let i = 0; i < 20 && verdict === null; i++) verdict = m.frame((t += 16.7));
    verdict = m.frame((t += 5000)); // 挂起 5s
    for (let i = 0; i < 200 && verdict === null; i++) verdict = m.frame((t += 16.7));
    expect(verdict).toBe("full");
  });
  // 帧距 333ms 全程超过 maxFrameMs：封顶只压缩单帧计数，不得让窗口永不填满
  it("灾难级低帧设备(帧距超过封顶)仍判 lite", () => {
    const m = createFpsMeter({ sampleMs: 1000, threshold: 40 });
    let verdict: string | null = null;
    for (let t = 0; t <= 3000 && verdict === null; t += 333) verdict = m.frame(t);
    expect(verdict).toBe("lite");
  });
});

describe("帧率探针单例：启动、暂停与恢复", () => {
  let queue: FrameRequestCallback[] = [];
  let now = 0;
  let rafCalls = 0;

  /** 以固定帧距推进 n 帧（每帧依次执行当前排队的回调） */
  const pump = (frameMs: number, n: number) => {
    for (let i = 0; i < n; i++) {
      now += frameMs;
      const batch = queue;
      queue = [];
      batch.forEach((cb) => cb(now));
    }
  };

  beforeEach(() => {
    __resetFxQuality();
    queue = [];
    now = 0;
    rafCalls = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCalls++;
      queue.push(cb);
      return rafCalls;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    __resetFxQuality();
  });

  it("查看器期间的慢帧被丢弃，返回后按正常帧判 full", () => {
    startFxProbe(1000, 40);
    pump(16.7, 20); // 采样进行中、未出结论
    suspendFxProbe();
    pump(100, 30); // 查看器解码大图：10fps 慢帧
    resumeFxProbe();
    pump(16.7, 80); // 返回画廊后正常帧，凑满新窗口
    expect(getFxQuality()).toBe("full");
  });

  it("恢复后重新累计完整窗口：持续 20fps 在窗口满之前仍为 full，满之后才降 lite", () => {
    startFxProbe(1000, 40);
    pump(16.7, 30);
    suspendFxProbe();
    resumeFxProbe();
    pump(50, 15); // 新窗口累计约 700ms，未满
    expect(getFxQuality()).toBe("full");
    pump(50, 10); // 累计超过 1000ms
    expect(getFxQuality()).toBe("lite");
  });

  it("恢复后不是永久停采：resume 必须重新排队采样帧", () => {
    startFxProbe(1000, 40);
    pump(16.7, 5);
    suspendFxProbe();
    pump(16.7, 5); // 旧轮次回调发现被丢弃后不再续约
    expect(queue).toHaveLength(0);
    resumeFxProbe();
    expect(queue).toHaveLength(1);
  });

  it("已出结论后暂停与恢复不会重采，lite 结论不撤销", () => {
    startFxProbe(1000, 40);
    pump(50, 25);
    expect(getFxQuality()).toBe("lite");
    const before = rafCalls;
    suspendFxProbe();
    resumeFxProbe();
    expect(rafCalls).toBe(before);
    expect(getFxQuality()).toBe("lite");
  });

  it("未启动时暂停不影响后续启动；暂停期间到点的启动推迟到恢复", () => {
    suspendFxProbe();
    startFxProbe(1000, 40);
    expect(queue).toHaveLength(0);
    resumeFxProbe();
    expect(queue).toHaveLength(1);
    pump(50, 25);
    expect(getFxQuality()).toBe("lite");
  });

  it("多处调用 useFxProbeStart 只启动一次，卸载时只清理自己的定时器", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const Probe = () => {
      useFxProbeStart(3000);
      return null;
    };
    const a = render(<Probe />);
    const b = render(<Probe />);
    a.unmount(); // 一处卸载不影响另一处
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(rafCalls).toBe(1);
    b.unmount();
  });

  it("两处调用方都保持挂载、定时器都到期时，也只排入一个采样帧", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const Probe = () => {
      useFxProbeStart(3000);
      return null;
    };
    const a = render(<Probe />);
    const b = render(<Probe />);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(rafCalls).toBe(1);
    expect(queue).toHaveLength(1);
    a.unmount();
    b.unmount();
  });

  it("挂载不足延迟时长即卸载，探针不启动", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const Probe = () => {
      useFxProbeStart(3000);
      return null;
    };
    const a = render(<Probe />);
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    a.unmount();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(rafCalls).toBe(0);
  });
});
