import test from "node:test";
import assert from "node:assert/strict";
import {
  PRE_REFACTOR_WEBGL_BASELINE,
  assertContrastReport,
  contrastWithAlphaFg,
  createCdpRpc,
} from "./verify-aurora-contrast.mjs";

class FakeWebSocket extends EventTarget {
  sent = [];
  closed = false;

  send(payload) {
    if (this.closed) throw new Error("socket closed");
    this.sent.push(JSON.parse(payload));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const ev = new Event("close");
    ev.code = 1006;
    this.dispatchEvent(ev);
  }
}

test("contrastWithAlphaFg 将半透明前景色与背景合成后再计算对比度，拒绝把 alpha=0.05 当作不透明文字", () => {
  const bg = [11 / 255, 18 / 255, 38 / 255];
  const opaqueCr = contrastWithAlphaFg({ rgb: [194 / 255, 210 / 255, 234 / 255], alpha: 1 }, bg);
  const translucentCr = contrastWithAlphaFg(
    { rgb: [194 / 255, 210 / 255, 234 / 255], alpha: 0.05 },
    bg,
  );
  assert.ok(opaqueCr > 12);
  assert.ok(translucentCr < 1.2);
});

test("createCdpRpc 在 WebSocket 中途关闭或命令超时时立即拒绝所有挂起 Promise，不阻塞退出清理", async () => {
  const ws = new FakeWebSocket();
  const rpc = createCdpRpc(ws, { defaultTimeoutMs: 5000 });

  const pendingSend = rpc.send("Runtime.evaluate", { expression: "1+1" });
  const pendingEvent = rpc.onceEvent("Page.loadEventFired");
  ws.close();

  await assert.rejects(pendingSend, /CDP WebSocket 已关闭/);
  await assert.rejects(pendingEvent, /CDP WebSocket 已关闭/);

  const wsTimeout = new FakeWebSocket();
  const rpcShort = createCdpRpc(wsTimeout, { defaultTimeoutMs: 25 });
  await assert.rejects(rpcShort.send("Page.navigate", { url: "about:blank" }), /CDP 命令超时/);
  await assert.rejects(rpcShort.onceEvent("Page.loadEventFired"), /等待 CDP 事件超时/);
});

test("assertContrastReport 对未舍入的 4.4996 严格判定未达 4.5，且在首页静态兜底时直接失败", () => {
  const makeValidEntry = (b) => ({
    liveHeroAuroraMounted: true,
    heroTitleFontSizePx: 64,
    grid: {
      rawBodyText: b.gridRawBodyText,
      rawSecondary: b.gridRawSecondary,
      panelBodyText: 7.868,
      panelSecondary: 5.457,
      panelMention: 5.7,
      panelHeroTitleGradient: 4.35,
    },
    fullResAtWorstT: {
      rawBodyText: b.fullRawBodyText,
      rawSecondary: b.fullRawSecondary,
      panelBodyText: 7.868,
      panelSecondary: 5.457,
      panelMention: 5.7,
      panelHeroTitleGradient: 4.35,
    },
    mutations: {
      fallbackDetectedAsFailure: true,
      panelAlpha005Secondary: 3.9,
      semiTransparentBioSecondary: 1.8,
      darkMutedTokenSecondary: 1.8,
      overexposedShaderSecondary: 2.3,
      overexposedShaderRawBodyText: 1.0,
      glowScale125RawBodyText: b.gridRawBodyText - 0.6,
    },
  });

  const nearMiss = {
    desktop_1280x800: makeValidEntry(PRE_REFACTOR_WEBGL_BASELINE.desktop_1280x800),
    mobile_375x812: makeValidEntry(PRE_REFACTOR_WEBGL_BASELINE.mobile_375x812),
  };
  assertContrastReport(nearMiss);

  // 4.4996 四舍五入到三位小数会变成 4.500，但未舍入判定必须拦截
  nearMiss.desktop_1280x800.grid.panelSecondary = 4.4996;
  assert.throws(() => assertContrastReport(nearMiss), /未达 WCAG AA 4\.5/);

  nearMiss.desktop_1280x800.grid.panelSecondary = 5.457;
  nearMiss.desktop_1280x800.liveHeroAuroraMounted = false;
  assert.throws(() => assertContrastReport(nearMiss), /canvas\.hero-aurora 未挂载/);
});
