import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  PRE_REFACTOR_WEBGL_BASELINE,
  assertContrastReport,
  assertProductionUniformWiring,
  runAuroraContrastVerification,
  contrastWithAlphaFg,
  createCdpRpc,
  trackChildProcessLifecycle,
} from "./verify-aurora-contrast.mjs";
import {
  assertThemeSwitched,
  buildThemeSwitchExpression,
  parseThemesArg,
} from "./aurora-theme-switch.mjs";
import { fileURLToPath } from "node:url";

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

const SAMPLE_EXPECTED_AURORA = {
  base: [11 / 255, 18 / 255, 38 / 255],
  a1: [255 / 255, 192 / 255, 105 / 255],
  a2: [191 / 255, 145 / 255, 243 / 255],
  a3: [255 / 255, 154 / 255, 98 / 255],
  a4: [79 / 255, 130 / 255, 255 / 255],
  sign: 1.0,
};

const SAMPLE_CAPTURED_UNIFORMS = {
  uBase: [...SAMPLE_EXPECTED_AURORA.base],
  uA1: [...SAMPLE_EXPECTED_AURORA.a1],
  uA2: [...SAMPLE_EXPECTED_AURORA.a2],
  uA3: [...SAMPLE_EXPECTED_AURORA.a3],
  uA4: [...SAMPLE_EXPECTED_AURORA.a4],
  uSign: [1.0],
};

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

test("trackChildProcessLifecycle 在子进程已被 SIGKILL 信号终止（exitCode===null, signalCode==='SIGKILL'）时不会挂起清理", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
    stdio: "ignore",
  });
  let unexpectedErr = null;
  const lifecycle = trackChildProcessLifecycle(child, (err) => {
    unexpectedErr = err;
  });

  child.kill("SIGKILL");
  await lifecycle.exitPromise;
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, "SIGKILL");
  assert.ok(unexpectedErr instanceof Error);

  // 即使在进程因信号退出之后再进入 finally 调用 terminate()，也必须立即返回不挂起
  const res = await Promise.race([
    lifecycle.terminate().then(() => "done"),
    new Promise((_, rej) => setTimeout(() => rej(new Error("terminate hung")), 500)),
  ]);
  assert.equal(res, "done");
});

test("assertProductionUniformWiring 拦截过期构建产物（缺 uBase）或错误的 uniform 通道接线（uA2/uA3 接反）", () => {
  assertProductionUniformWiring(SAMPLE_CAPTURED_UNIFORMS, SAMPLE_EXPECTED_AURORA);

  // 过期 dist（未上传 uBase / uA1..uA4）
  assert.throws(
    () => assertProductionUniformWiring({ time: [0.1], res: [1280, 800] }, SAMPLE_EXPECTED_AURORA),
    /未向生产画布上传 3 分量 uBase/,
  );

  // 生产代码把 uA2 与 uA3 接反
  const swapped = {
    ...SAMPLE_CAPTURED_UNIFORMS,
    uA2: [...SAMPLE_EXPECTED_AURORA.a3],
    uA3: [...SAMPLE_EXPECTED_AURORA.a2],
  };
  assert.throws(
    () => assertProductionUniformWiring(swapped, SAMPLE_EXPECTED_AURORA),
    /uA2\[0\].*不一致/,
  );
});

test("assertContrastReport 对未舍入的 4.4996 严格判定未达 4.5，且在首页静态兜底时直接失败", () => {
  const makeValidEntry = (b) => ({
    liveHeroAuroraMounted: true,
    productionUniforms: SAMPLE_CAPTURED_UNIFORMS,
    expectedAuroraFromCss: SAMPLE_EXPECTED_AURORA,
    heroTitleFontSizePx: 64,
    grid: {
      rawBodyText: b.gridRawBodyText,
      rawSecondary: b.gridRawSecondary,
      panelBodyText: 7.868,
      panelSecondary: 5.457,
      panelMention: 5.17,
      panelHeroTitleGradient: 4.0,
    },
    fullResAtWorstT: {
      rawBodyText: b.fullRawBodyText,
      rawSecondary: b.fullRawSecondary,
      panelBodyText: 7.868,
      panelSecondary: 5.457,
      panelMention: 5.17,
      panelHeroTitleGradient: 4.0,
    },
    mutations: {
      fallbackDetectedAsFailure: true,
      panelAlpha005Secondary: 2.4,
      semiTransparentBioSecondary: 1.5,
      darkMutedTokenSecondary: 1.4,
      wrongUniformWiringRawBodyText: 1.1,
    },
  });

  const nearMiss = {
    desktop_1280x800: makeValidEntry(PRE_REFACTOR_WEBGL_BASELINE.desktop_1280x800),
    mobile_375x812: makeValidEntry(PRE_REFACTOR_WEBGL_BASELINE.mobile_375x812),
  };
  assertContrastReport(nearMiss);

  nearMiss.desktop_1280x800.grid.panelSecondary = 4.4996;
  assert.throws(() => assertContrastReport(nearMiss), /未达 WCAG AA 4\.5/);

  nearMiss.desktop_1280x800.grid.panelSecondary = 5.457;
  nearMiss.desktop_1280x800.liveHeroAuroraMounted = false;
  assert.throws(() => assertContrastReport(nearMiss), /canvas\.hero-aurora 未挂载/);
});

test("主题切换断言：求值抛错或实际主题不符时在采样前失败", () => {
  assert.throws(
    () =>
      assertThemeSwitched(
        { exceptionDetails: { text: "Uncaught Error: 未找到主题选项: forest-x" } },
        "forest-x",
      ),
    /主题切换执行异常/,
  );
  assert.throws(
    () => assertThemeSwitched({ result: { value: "midnight" } }, "forest"),
    /主题切换未生效.*期望 forest/,
  );
  assert.throws(() => assertThemeSwitched(undefined, "forest"), /主题切换执行异常/);
  assert.doesNotThrow(() => assertThemeSwitched({ result: { value: "shore" } }, "shore"));
});

test("主题切换表达式按 data-theme-id 选择，不依赖展示名", () => {
  const expr = buildThemeSwitchExpression("forest");
  assert.match(expr, /data-theme-id=/);
  assert.match(expr, /"forest"/);
  assert.doesNotMatch(expr, /aria-label="(?:森林|海滩|星夜|午夜蓝|沙滩海洋)"/);
  assert.match(expr, /dataset\.theme/);
});

test("--themes= 为空、含未知主题或 midnight 时在启动浏览器前报错，省略时沿用默认主题", async () => {
  assert.equal(parseThemesArg(["node", "x.mjs", "--headless"]), undefined);
  assert.deepEqual(parseThemesArg(["--themes=forest, shore"]), ["forest", "shore"]);
  assert.throws(() => parseThemesArg(["--themes="]), /不能为空/);
  assert.throws(() => parseThemesArg(["--themes=,,"]), /不能为空/);
  // 主题 ID 在启动浏览器前校验：未知主题、基线 midnight 和重复项都直接报错
  assert.throws(() => parseThemesArg(["--themes=forest-x"]), /未知主题 "forest-x"/);
  assert.throws(() => parseThemesArg(["--themes=midnight,forest,shore"]), /midnight 是基线主题/);
  assert.throws(() => parseThemesArg(["--themes=forest,forest"]), /重复/);
  assert.throws(() => parseThemesArg(["--themes=forest", "--themes=shore"]), /只能传一次/);
  await assert.rejects(
    runAuroraContrastVerification({ distDir: "/nonexistent-dist", themes: ["forest-x"] }),
    /未知主题/,
  );
  // 入口函数在启动静态服务和浏览器之前就拒绝空列表
  await assert.rejects(
    runAuroraContrastVerification({ distDir: "/nonexistent-dist", themes: [] }),
    /至少包含一个/,
  );
});

test("CLI 传入空的 --themes= 以非零状态退出，不进入采样", () => {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./verify-aurora-contrast.mjs", import.meta.url)), "--themes="], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("exit", (code) => {
      try {
        assert.equal(code, 2);
        assert.match(stderr, /不能为空/);
        resolvePromise();
      } catch (err) {
        reject(err);
      }
    });
  });
});

test("CLI 重复传入 --themes= 时在启动浏览器前以状态码 2 退出", () => {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./verify-aurora-contrast.mjs", import.meta.url)), "--themes=forest", "--themes=shore"],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("exit", (code) => {
      try {
        assert.equal(code, 2);
        assert.match(stderr, /只能传一次/);
        resolvePromise();
      } catch (err) {
        reject(err);
      }
    });
  });
});
