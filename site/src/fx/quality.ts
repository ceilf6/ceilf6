/** 性能红线的执行器：LCP 后采样 ~2s 帧率，不达标全站动效降档一次（full→lite）。
    只降不升——升档会造成可感知的「突然变卡又变好」抖动。 */
import { useEffect, useState } from "react";

export type FxQuality = "full" | "lite";

export function createFpsMeter({
  sampleMs = 2000,
  threshold = 40,
  maxFrameMs = 200,
} = {}) {
  let last: number | null = null;
  let elapsed = 0;
  let frames = 0;
  return {
    frame(now: number): FxQuality | null {
      if (last === null) {
        last = now;
        return null;
      }
      // 单帧间隔按 maxFrameMs 封顶：标签页挂起、shader 编译这类停摆不是稳态帧率。
      // 不封顶的话一次 5s 空档会被算成 0.2fps，而降档只降不升、误判无法回滚。
      // 200ms(=5fps)远低于任何真实帧距，封顶不会遮蔽真卡顿。
      // 已知盲区：周期性长帧(如每 30 帧一次 800ms 停顿)会被判 full。方向偏保守是
      // 有意取舍——误 full 下次进站可自愈，误 lite 只降不升、不可回滚。
      elapsed += Math.min(now - last, maxFrameMs);
      last = now;
      frames++;
      if (elapsed < sampleMs) return null;
      return (frames * 1000) / elapsed < threshold ? "lite" : "full";
    },
  };
}

let quality: FxQuality = "full";
let started = false;
let concluded = false;
let suspendDepth = 0;
/** 每开一轮采样加一；旧轮次的 rAF 回调发现代号不符即自行退出，用来丢弃被打断的样本 */
let generation = 0;
let probeParams = { sampleMs: 2000, threshold: 40 };
const subs = new Set<(q: FxQuality) => void>();

export function getFxQuality(): FxQuality {
  return quality;
}

function runProbeWindow(): void {
  const gen = ++generation;
  const meter = createFpsMeter(probeParams);
  const loop = (now: number) => {
    if (gen !== generation) return; // 本轮已被暂停丢弃
    const verdict = meter.frame(now);
    if (verdict === null) {
      requestAnimationFrame(loop);
      return;
    }
    concluded = true;
    if (verdict === "lite") {
      quality = "lite";
      subs.forEach((s) => s(quality));
    }
  };
  requestAnimationFrame(loop);
}

export function startFxProbe(sampleMs = 2000, threshold = 40): void {
  if (started || typeof requestAnimationFrame === "undefined") return;
  started = true;
  probeParams = { sampleMs, threshold };
  // 暂停期间到点的启动推迟到恢复时，避免把查看器里的大图解码计入样本
  if (suspendDepth === 0) runProbeWindow();
}

/**
 * 暂停帧率采样（如进入证书查看器时大图解码会拖慢帧率，不代表站点动效的稳态表现）。
 * 只影响「已启动且未出结论」的探针：丢弃当前窗口的样本。已有结论不撤销，未启动时不受影响。
 */
export function suspendFxProbe(): void {
  suspendDepth++;
  if (suspendDepth === 1 && started && !concluded) generation++;
}

/** 与 suspendFxProbe 成对调用；全部恢复后，若探针已启动且未出结论，从零开始一轮完整采样 */
export function resumeFxProbe(): void {
  if (suspendDepth === 0) return;
  suspendDepth--;
  if (suspendDepth === 0 && started && !concluded && typeof requestAnimationFrame !== "undefined") {
    runProbeWindow();
  }
}

/**
 * 挂载后延迟启动帧率探针（避开首屏加载与开屏动画）。首页与二级页的装饰层共同调用：
 * 单例的 started 标志保证全站只启动一次，各调用方卸载时只清理自己的定时器。
 */
export function useFxProbeStart(delayMs = 3000): void {
  useEffect(() => {
    const timer = setTimeout(() => startFxProbe(), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);
}

export function useFxQuality(): FxQuality {
  const [q, setQ] = useState<FxQuality>(quality);
  useEffect(() => {
    subs.add(setQ);
    // 订阅是 passive effect，可能被推迟到探针降档之后；补读一次单例免得漏掉那次广播
    setQ(quality);
    return () => {
      subs.delete(setQ);
    };
  }, []);
  return q;
}

/** 仅供测试重置单例状态 */
export function __resetFxQuality(): void {
  quality = "full";
  started = false;
  concluded = false;
  suspendDepth = 0;
  generation++;
  probeParams = { sampleMs: 2000, threshold: 40 };
  subs.clear();
}
