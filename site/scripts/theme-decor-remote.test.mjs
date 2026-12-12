import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  DEFAULT_PUBLIC_VIEWPORT_NAMES,
  evaluateViewportSample,
  parseThemeDecorCliArgs,
  runThemeDecorCli,
  runThemeDecorVerification,
} from "./verify-theme-decor.mjs";
import { runSingleSeamCondition } from "./theme-decor-special-checks.mjs";

function makeRect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function makePngBase64(width, height, pixelAt) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelAt(x, y);
      const off = rowOff + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

test("公网与本地统一截图底色门禁契约：CLI 校验、双阶段核对与局部底色伪装反例", async () => {
  assert.deepEqual(parseThemeDecorCliArgs(["node", "verify-theme-decor.mjs", "--headless"]), {
    headless: true,
  });
  assert.deepEqual(
    parseThemeDecorCliArgs([
      "node",
      "verify-theme-decor.mjs",
      "--headless",
      "--url=https://www.wangjinghong.com/",
    ]),
    {
      headless: true,
      targetUrl: "https://www.wangjinghong.com",
      viewportNames: [...DEFAULT_PUBLIC_VIEWPORT_NAMES],
    },
  );
  assert.deepEqual(
    parseThemeDecorCliArgs([
      "--url=https://www.wangjinghong.com",
      "--viewports=1920x1080, 390x844",
      "--delivered-themes=midnight,shore",
    ]),
    {
      headless: false,
      targetUrl: "https://www.wangjinghong.com",
      viewportNames: ["1920x1080", "390x844"],
      deliveredThemes: ["midnight", "shore"],
    },
  );

  assert.throws(() => parseThemeDecorCliArgs(["--url="]), /不能为空/);
  assert.throws(() => parseThemeDecorCliArgs(["--url=ftp://example.com"]), /http: 或 https:/);
  assert.throws(() => parseThemeDecorCliArgs(["--url=https://example.com?x=1"]), /查询参数或 hash/);
  assert.throws(
    () => parseThemeDecorCliArgs(["--url=https://a.test", "--url=https://b.test"]),
    /只能传一次/,
  );
  assert.throws(
    () => parseThemeDecorCliArgs(["--viewports=1440x900,390x844"]),
    /仅用于配合 --url=/,
  );
  assert.throws(
    () => parseThemeDecorCliArgs(["--url=https://a.test", "--viewports=1440x900"]),
    /至少需要 2 个视口/,
  );
  assert.throws(
    () => parseThemeDecorCliArgs(["--url=https://a.test", "--viewports=1440x900,unknown_vp"]),
    /未知视口/,
  );
  assert.throws(() => parseThemeDecorCliArgs(["--unknown-flag"]), /未知命令行参数/);

  const cliErrors = [];
  let ranCalled = false;
  const badCliCode = await runThemeDecorCli(
    ["node", "verify-theme-decor.mjs", "--url=ftp://bad.test"],
    {
      run: async () => {
        ranCalled = true;
        return { ok: true };
      },
      error: (msg) => cliErrors.push(String(msg)),
    },
  );
  assert.equal(badCliCode, 2);
  assert.equal(ranCalled, false);
  assert.match(cliErrors.join("\n"), /http: 或 https:/);

  const createMockRemoteCdp = ({
    status = 200,
    hrefHost = "https://www.wangjinghong.com",
    overridePath = null,
    firstNavOnlyError = null,
    seamThemeOverride = null,
    bgPixelRgb = [48, 52, 101],
    bgPixelAt = null,
    moonPixelRgb = [217, 211, 196],
    scrollbarWidth = 0,
  } = {}) => {
    let curUrl = `${hrefHost}/`;
    let curTheme = "midnight";
    let curVp = { width: 1440, height: 900, mobile: false };
    let isMoonOnlyProbe = false;
    const switchedThemes = [];
    let activeErrors = [];
    return {
      switchedThemes,
      pushError(msg) {
        activeErrors.push(msg);
      },
      cdp: {
        async onceEvent() {
          return {};
        },
        async send(method, params = {}) {
          if (method === "Page.addScriptToEvaluateOnNewDocument") {
            return { identifier: "mock-script" };
          }
          if (method === "Page.captureScreenshot") {
            if (isMoonOnlyProbe) {
              return { data: makePngBase64(100, 100, () => moonPixelRgb) };
            }
            if (typeof bgPixelAt === "function") {
              return { data: makePngBase64(100, 100, (x, y) => bgPixelAt(x, y, curVp)) };
            }
            return { data: makePngBase64(1, 1, () => bgPixelRgb) };
          }
          if (method === "Page.navigate") {
            const reqPath = new URL(params.url).pathname;
            const nextPath = typeof overridePath === "function" ? overridePath(reqPath) : reqPath;
            curUrl = `${hrefHost}${nextPath}`;
            activeErrors = firstNavOnlyError ? [firstNavOnlyError] : [];
            return {};
          }
          if (method === "Page.reload") {
            activeErrors = [];
            return {};
          }
          if (method === "Emulation.setDeviceMetricsOverride") {
            curVp = { width: params.width, height: params.height, mobile: Boolean(params.mobile) };
            return {};
          }
          if (method === "Runtime.evaluate") {
            const expr = String(params.expression || "");
            if (expr.includes('s.id = "__wjh-moon-only-probe"')) {
              isMoonOnlyProbe = true;
              return { result: { value: true } };
            }
            if (expr.includes('document.getElementById("__wjh-moon-only-probe")?.remove()')) {
              isMoonOnlyProbe = false;
              return { result: { value: true } };
            }
            if (expr.includes('localStorage.setItem("wjh-theme"')) {
              const m = expr.match(/wjh_theme=([a-z]+)/);
              if (m) curTheme = m[1];
              return { result: { value: undefined } };
            }
            if (expr.includes("data-theme-id=")) {
              const m =
                expr.match(/data-theme-id=\\"([a-z]+)\\"/) ||
                expr.match(/"(midnight|forest|shore)"/);
              curTheme = m ? m[1] : curTheme;
              switchedThemes.push(curTheme);
              return { result: { value: curTheme } };
            }
            if (expr.includes("performance.getEntriesByType")) {
              return {
                result: {
                  value: {
                    href: curUrl,
                    status,
                    errors: [...activeErrors],
                  },
                },
              };
            }
            if (expr === 'document.documentElement.dataset.theme || "midnight"') {
              return { result: { value: curTheme } };
            }
            const effectiveClientWidth = curVp.width - (curVp.mobile ? 0 : scrollbarWidth);
            if (expr === "document.documentElement.clientWidth") {
              return { result: { value: effectiveClientWidth } };
            }
            if (expr.includes("curtainSurfaces.length")) {
              const renderedTheme = seamThemeOverride ?? curTheme;
              const isStaticScene = renderedTheme === "midnight";
              return {
                result: {
                  value: {
                    label: "mock-seam",
                    documentTheme: renderedTheme,
                    heroScene: renderedTheme,
                    curtainScene: renderedTheme,
                    clientWidth: effectiveClientWidth,
                    innerHeight: curVp.height,
                    actHeroHeight: curVp.height,
                    expectTallHero: false,
                    hasStaticDecor: false,
                    pairs: [
                      {
                        part: isStaticScene
                          ? "midnight-horizon"
                          : renderedTheme === "shore"
                            ? "shore-waves"
                            : "forest-band",
                        isBand: true,
                        heroRect: makeRect(0, curVp.height - 54, curVp.width, 54),
                        curtainRect: makeRect(0, curVp.height - 54, curVp.width, 54),
                        animations: isStaticScene
                          ? []
                          : renderedTheme === "shore"
                            ? [
                                {
                                  name: "waveFar",
                                  hero: { startTime: 0, duration: 24000, delay: 0, direction: "normal" },
                                  curtain: { startTime: 0, duration: 24000, delay: 0, direction: "normal" },
                                },
                                {
                                  name: "waveNear",
                                  hero: { startTime: 0, duration: 16000, delay: 0, direction: "normal" },
                                  curtain: { startTime: 0, duration: 16000, delay: 0, direction: "normal" },
                                },
                              ]
                            : [
                                {
                                  name: "sway",
                                  hero: { startTime: 0, duration: 8000, delay: 0, direction: "alternate" },
                                  curtain: { startTime: 0, duration: 8000, delay: 0, direction: "alternate" },
                                },
                              ],
                      },
                    ],
                  },
                },
              };
            }
            if (expr.includes("__wjh-pure-bg-probe") && expr.includes("clientWidth")) {
              return {
                result: {
                  value: { innerWidth: curVp.width, innerHeight: curVp.height, clientWidth: effectiveClientWidth },
                },
              };
            }
            if (expr.includes("computeAnimationSampleTimes")) {
              const bandHeight = 54;
              const horizonRect = makeRect(0, curVp.height - bandHeight, effectiveClientWidth, bandHeight);
              const horizonSamplePt = { x: Math.round(effectiveClientWidth * 0.25), y: curVp.height - 12 };
              return {
                result: {
                  value: {
                    label: `${curVp.width}x${curVp.height} / ${curTheme} / ${new URL(curUrl).pathname}`,
                    route: new URL(curUrl).pathname,
                    theme: curTheme,
                    innerWidth: curVp.width,
                    innerHeight: curVp.height,
                    clientWidth: effectiveClientWidth,
                    gutter: Math.max(0, Math.floor((effectiveClientWidth - 1200) / 2 - 16)),
                    decorBandHeight: bandHeight,
                    curtainTop: null,
                    reducedMotion: false,
                    siteHeaderRect: makeRect(0, 0, effectiveClientWidth, 56),
                    heroContentRect: null,
                    liveBgMeta: {
                      themeVars: {
                        "--bg-void-rgb": "11, 18, 38",
                        "--bg-deep-rgb": "20, 34, 74",
                        "--bg-midnight-rgb": "29, 48, 87",
                        "--decor-opacity": "0.92",
                        "--page-background": "",
                        "--page-orbs": "",
                      },
                      directBgRgbs: [],
                      hasExternalBgUrl: false,
                    },
                    textRects: [makeRect(320, 120, 200, 28)],
                    svgTextRectCount: 1,
                    roots: [
                      {
                        placement: "global",
                        scene: curTheme,
                        gutterCss: `${Math.max(0, Math.floor((effectiveClientWidth - 1200) / 2 - 16))}px`,
                        domPartCount: effectiveClientWidth >= 1356 ? 3 : effectiveClientWidth >= 1328 ? 2 : 1,
                        sceneOpacity: 0.92,
                      },
                    ],
                    parts: [
                      {
                        name: "midnight-horizon",
                        kind: "surface",
                        placement: "global",
                        visibility: "visible",
                        display: "block",
                        isBand: true,
                        isSpin: false,
                        baseRect: horizonRect,
                        channelAlphas: {
                          1: { alpha: 0.55, rgb: [2, 5, 14], samplePoint: horizonSamplePt },
                          2: { alpha: 0.7, rgb: [1, 3, 10], samplePoint: horizonSamplePt },
                        },
                        phaseRects: [horizonRect],
                        hitInsideDecor: false,
                      },
                      ...(curTheme === "midnight" && effectiveClientWidth >= 1356
                        ? [
                            {
                              name: "midnight-moon",
                              kind: "accent",
                              placement: "global",
                              visibility: "visible",
                              display: "block",
                              isBand: false,
                              isSpin: false,
                              baseRect: makeRect(effectiveClientWidth - 62, 84, 56, 56),
                              phaseRects: [makeRect(effectiveClientWidth - 62, 84, 56, 56)],
                              hitInsideDecor: false,
                            },
                          ]
                        : []),
                      ...(effectiveClientWidth >= 1328
                        ? [
                            {
                              name: "midnight-star-1",
                              kind: "accent",
                              placement: "global",
                              visibility: "visible",
                              display: "block",
                              isBand: false,
                              isSpin: false,
                              baseRect: makeRect(20, Math.min(420, curVp.height - 40), 10, 10),
                              phaseRects: [makeRect(20, Math.min(420, curVp.height - 40), 10, 10)],
                              hitInsideDecor: false,
                            },
                          ]
                        : []),
                    ],
                  },
                },
              };
            }
            return { result: { value: true } };
          }
          return {};
        },
        close() {},
      },
    };
  };

  const evaluatedSamples = [];
  const mock = createMockRemoteCdp();
  const remoteReport = await runThemeDecorVerification({
    distDir: "/nonexistent-dist-should-not-be-checked",
    targetUrl: "https://www.wangjinghong.com/",
    headless: true,
    _deps: {
      launchChromeWithCdp: async () => ({ wsUrl: "ws://mock", onExit: () => {}, cleanup: async () => {} }),
      connectCdp: async () => mock.cdp,
      evaluateViewportSample: (sample, opts) => {
        assert.equal(opts.requireLiveBg, true);
        assert.ok(sample.measuredRegionBgRgbs);
        assert.deepEqual(sample.parts[0].channelAlphas[1].measuredBgRgb, [48, 52, 101]);
        evaluatedSamples.push(sample);
      },
    },
  });

  assert.equal(remoteReport.ok, true);
  assert.equal(remoteReport.mode, "remote");
  assert.equal(remoteReport.targetUrl, "https://www.wangjinghong.com");
  assert.deepEqual(remoteReport.verifiedOrigins, ["https://www.wangjinghong.com"]);
  assert.deepEqual(remoteReport.viewports, ["1440x900", "390x844"]);
  assert.deepEqual(remoteReport.deliveredThemes, ["midnight", "forest", "shore"]);
  assert.equal(remoteReport.totalSamplesChecked, 48);
  assert.equal(remoteReport.pageExceptionCount, 0);
  assert.equal(evaluatedSamples.length, 48);
  assert.equal(Object.keys(remoteReport.curtainSeam).length, 6);

  const runWithMock = (mockObj, extraDeps = {}) =>
    runThemeDecorVerification({
      distDir: "/no",
      targetUrl: "https://www.wangjinghong.com",
      _deps: {
        launchChromeWithCdp: async () => ({ wsUrl: "ws://mock", onExit: () => {}, cleanup: async () => {} }),
        connectCdp: async () => mockObj.cdp,
        evaluateViewportSample: () => {},
        ...extraDeps,
      },
    });

  // 1) 首次导航发生未捕获异常、但 reload 后恢复时，initialNav 检查必须在 reload 冲刷前拦截
  await assert.rejects(
    () => runWithMock(createMockRemoteCdp({ firstNavOnlyError: "Uncaught ReferenceError: bootBoom" })),
    /initialNav.*页面出现未捕获异常.*bootBoom/,
  );

  // 2) 无法取得主文档 HTTP 状态（null / 0）或 >= 400 时必须失败，不得回退填 200
  await assert.rejects(() => runWithMock(createMockRemoteCdp({ status: null })), /HTTP 状态码缺失或异常: null/);
  await assert.rejects(() => runWithMock(createMockRemoteCdp({ status: 0 })), /HTTP 状态码缺失或异常: 0/);
  await assert.rejects(() => runWithMock(createMockRemoteCdp({ status: 502 })), /HTTP 状态码缺失或异常: 502/);

  // 3) 同前缀欺骗域名重定向与同源错误路由均必须失败
  await assert.rejects(
    () => runWithMock(createMockRemoteCdp({ hrefHost: "https://www.wangjinghong.com.example.org" })),
    /偏离指定目标站点/,
  );
  await assert.rejects(
    () =>
      runWithMock(
        createMockRemoteCdp({ overridePath: (p) => (p === "/blog/student" ? "/blog" : p) }),
      ),
    /实际路由路径 \(\/blog\) 与预期路径 \(\/blog\/student\) 不一致/,
  );

  // 4) 仅在窗帘交界专项期间发生未捕获异常时必须失败
  const mockSeamErr = createMockRemoteCdp();
  await assert.rejects(
    () =>
      runWithMock(mockSeamErr, {
        runSingleSeamCondition: async (cdp, origin, ops) => {
          await ops.navigateTo(cdp, `${origin}/`);
          mockSeamErr.pushError("Uncaught TypeError: seam crash");
          return { ok: true };
        },
      }),
    /seam.*页面出现未捕获异常.*seam crash/,
  );

  // 5) 真实 runSingleSeamCondition 路径：请求 midnight 时即使两层 forest 图元完全对齐，也必须因实际渲染主题不符而失败
  const mockWrongSeamTheme = createMockRemoteCdp({ seamThemeOverride: "forest" });
  await assert.rejects(
    () => runWithMock(mockWrongSeamTheme),
    /窗帘交界实际渲染主题.*doc=forest.*与请求主题 \(midnight\) 不一致/,
  );

  await assert.rejects(
    () =>
      runSingleSeamCondition(
        {},
        "https://www.wangjinghong.com",
        {
          applyViewport: async () => {},
          navigateTo: async () => {},
          reloadPage: async () => {},
          waitForRouteReady: async () => {},
          applyScrollPosition: async () => {},
          evalInPage: async (_cdp, expr) => {
            if (String(expr).includes("curtainSurfaces.length")) {
              return {
                label: "spoofed-scene-seam",
                documentTheme: "midnight",
                heroScene: "midnight",
                curtainScene: "midnight",
                innerHeight: 900,
                actHeroHeight: 900,
                expectTallHero: false,
                hasStaticDecor: false,
                pairs: [
                  {
                    part: "forest-fern",
                    isBand: false,
                    heroRect: makeRect(0, 740, 140, 160),
                    curtainRect: makeRect(0, 740, 140, 160),
                    animations: [],
                  },
                ],
              };
            }
            return true;
          },
        },
        { label: "spoofed", theme: "midnight", width: 1440, height: 900, mobile: false },
      ),
    /请求主题 \(midnight\) 下采到其他主题图元: forest-fern/,
  );

  // 6) 公网模式局部底色回归反例：固定区域坐标「底边中点」(50%, 100%) 及「左下」「右下」保持 [48, 52, 101]，仅篡改主体 samplePoint (px≈25, py>=96) 局部像素为 [2, 4, 10]
  const seenLocalizedRegionBgs = [];
  const mockLocalizedCamouflage = createMockRemoteCdp({
    bgPixelAt: (px, py) => (px >= 22 && px <= 28 && py >= 96 ? [2, 4, 10] : [48, 52, 101]),
  });
  await assert.rejects(
    () =>
      runThemeDecorVerification({
        distDir: "/no",
        targetUrl: "https://www.wangjinghong.com",
        deliveredThemes: ["midnight"],
        _deps: {
          launchChromeWithCdp: async () => ({ wsUrl: "ws://mock", onExit: () => {}, cleanup: async () => {} }),
          connectCdp: async () => mockLocalizedCamouflage.cdp,
          evaluateViewportSample: (sample, opts) => {
            seenLocalizedRegionBgs.push({ ...sample.measuredRegionBgRgbs });
            return evaluateViewportSample(sample, opts);
          },
        },
      }),
    /midnight-horizon.*decor-(?:1|2).*相对底色 rgb\(2,4,10\) 色差 dRGB=.*< 24/,
  );
  assert.deepEqual(seenLocalizedRegionBgs[0]["底边中点"], [48, 52, 101]);
  assert.deepEqual(seenLocalizedRegionBgs[0]["左下"], [48, 52, 101]);
  assert.deepEqual(seenLocalizedRegionBgs[0]["右下"], [48, 52, 101]);

  // 7) 默认本地 CLI 模式（无 --url=）：仅在本地矩阵专属视口 1024×768 修改主体取样点下方背景（固定区域坐标与其他视口均正常），CLI 验收必败
  const seenLocal1024RegionBgs = [];
  const mockLocalOnlyCamouflage = createMockRemoteCdp({
    hrefHost: "http://127.0.0.1:43210",
    bgPixelAt: (px, py, vp) =>
      vp.width === 1024 && vp.height === 768 && px >= 22 && px <= 28 && py >= 96 ? [2, 4, 10] : [48, 52, 101],
  });
  const localCliErrors = [];
  const localCliExit = await runThemeDecorCli(
    ["node", "verify-theme-decor.mjs", "--headless", "--delivered-themes=midnight"],
    {
      run: (opts) =>
        runThemeDecorVerification({
          ...opts,
          _deps: {
            existsSync: () => true,
            startStaticDistServer: async () => ({ origin: "http://127.0.0.1:43210", close: async () => {} }),
            launchChromeWithCdp: async () => ({ wsUrl: "ws://mock", onExit: () => {}, cleanup: async () => {} }),
            connectCdp: async () => mockLocalOnlyCamouflage.cdp,
            evaluateViewportSample: (sample, evalOpts) => {
              if (sample.innerWidth === 1024 && sample.innerHeight === 768) {
                seenLocal1024RegionBgs.push({ ...sample.measuredRegionBgRgbs });
              }
              return evaluateViewportSample(sample, evalOpts);
            },
          },
        }),
      error: (err) => localCliErrors.push(String(err?.message ?? err)),
    },
  );
  assert.equal(localCliExit, 1);
  assert.match(localCliErrors.join("\n"), /1024x768.*midnight-horizon.*相对底色 rgb\(2,4,10\) 色差 dRGB=.*< 24/);
  assert.ok(seenLocal1024RegionBgs.length > 0);
  assert.deepEqual(seenLocal1024RegionBgs[0]["底边中点"], [48, 52, 101]);
  assert.deepEqual(seenLocal1024RegionBgs[0]["左下"], [48, 52, 101]);
  assert.deepEqual(seenLocal1024RegionBgs[0]["右下"], [48, 52, 101]);

  // 8) 公网模式宽屏圆月透明或仅剩柔光晕回归反例：midnight-moon 虽挂载且尺寸合规，但裸月面实测像素与底色相同或仅剩光晕亮度时，门禁必须拒绝
  for (const degradedMoonRgb of [
    [48, 52, 101], // 整月完全透明（opacity: 0）
    [99, 101, 133], // 仅月面圆盘透明、残余柔光晕
  ]) {
    const mockTransparentMoon = createMockRemoteCdp({ moonPixelRgb: degradedMoonRgb });
    await assert.rejects(
      () =>
        runThemeDecorVerification({
          distDir: "/no",
          targetUrl: "https://www.wangjinghong.com",
          deliveredThemes: ["midnight"],
          _deps: {
            launchChromeWithCdp: async () => ({ wsUrl: "ws://mock", onExit: () => {}, cleanup: async () => {} }),
            connectCdp: async () => mockTransparentMoon.cdp,
            evaluateViewportSample,
          },
        }),
      /1440x900 \/ midnight \/ \/blog(?:#top)? midnight-moon 裸月面实测渲染像素.*色差不足 dRGB=.*< 150/,
    );
  }
  const mockColdMoon = createMockRemoteCdp({ moonPixelRgb: [60, 210, 250] });
  await assert.rejects(
    () =>
      runThemeDecorVerification({
        distDir: "/no",
        targetUrl: "https://www.wangjinghong.com",
        deliveredThemes: ["midnight"],
        _deps: {
          launchChromeWithCdp: async () => ({ wsUrl: "ws://mock", onExit: () => {}, cleanup: async () => {} }),
          connectCdp: async () => mockColdMoon.cdp,
          evaluateViewportSample,
        },
      }),
    /1440x900 \/ midnight \/ \/blog(?:#top)? midnight-moon 裸月面实测渲染像素.*暖亮红通道增量不足 ΔR=.*< 100/,
  );

  // 9) 公网 _cw 视口（含 10px 占布局宽度滚动条）：主矩阵与窗帘交界专项均补偿并断言实测 clientWidth === 1328
  const cwSeenWidths = [];
  const mockCwScrollbar = createMockRemoteCdp({ scrollbarWidth: 10 });
  const cwReport = await runThemeDecorVerification({
    distDir: "/no",
    targetUrl: "https://www.wangjinghong.com",
    viewportNames: ["1328x800_cw", "390x844"],
    deliveredThemes: ["midnight"],
    _deps: {
      launchChromeWithCdp: async () => ({ wsUrl: "ws://mock", onExit: () => {}, cleanup: async () => {} }),
      connectCdp: async () => mockCwScrollbar.cdp,
      evaluateViewportSample: (sample, opts) => {
        if (sample.innerHeight === 800) cwSeenWidths.push(sample.clientWidth);
        return evaluateViewportSample(sample, opts);
      },
    },
  });
  assert.ok(cwSeenWidths.length > 0 && cwSeenWidths.every((w) => w === 1328));
  assert.equal(cwReport.curtainSeam["1328x800_cw_midnight"].clientWidth, 1328);

  // 10) 共用通道填充与描边独立校验反例：shore-umbrella 的 fill-3 达标但 stroke-3 透明度退化为 0 时，evaluateViewportSample 必须拒绝
  assert.throws(
    () =>
      evaluateViewportSample({
        label: "1024x768 / shore / /blog#rib-stroke-zero",
        route: "/blog",
        theme: "shore",
        innerWidth: 1024,
        innerHeight: 768,
        clientWidth: 1024,
        gutter: 0,
        decorBandHeight: 46,
        curtainTop: null,
        reducedMotion: true,
        siteHeaderRect: makeRect(0, 0, 1024, 56),
        heroContentRect: null,
        textRects: [makeRect(320, 120, 400, 28)],
        roots: [{ placement: "global", scene: "shore", gutterCss: "0px", domPartCount: 1, sceneOpacity: 0.9 }],
        parts: [
          {
            name: "shore-umbrella",
            kind: "surface",
            placement: "global",
            visibility: "visible",
            display: "block",
            isBand: false,
            isSpin: false,
            baseRect: makeRect(0, 568, 150, 200),
            phaseRects: [makeRect(0, 568, 150, 200)],
            hitInsideDecor: false,
            channelAlphas: {
              2: { alpha: 0.7, rgb: [186, 252, 244] },
              3: { alpha: 0.8, rgb: [255, 248, 186] },
              4: { alpha: 0.7, rgb: [255, 255, 255] },
            },
            paintModes: {
              "fill-2": { alpha: 0.7, rgb: [186, 252, 244] },
              "fill-3": { alpha: 0.8, rgb: [255, 248, 186] },
              "stroke-3": { alpha: 0, rgb: [255, 248, 186] },
              "fill-4": { alpha: 0.7, rgb: [255, 255, 255] },
              "stroke-4": { alpha: 0.7, rgb: [255, 255, 255] },
            },
          },
        ],
      }),
    /shore-umbrella.*decor-stroke-3.*dRGB=0\.00 < 24/,
  );
});
