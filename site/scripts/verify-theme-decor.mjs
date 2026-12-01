#!/usr/bin/env node
/**
 * 主题装饰层（ThemeDecor）真实浏览器几何、对齐与交互门禁编排入口。
 *
 * 模块分工：
 * - `theme-decor-png.mjs`：零依赖 PNG RGBA 解码与像素读取；
 * - `theme-decor-geometry.mjs`：纯几何、相位采样与视口/窗帘交界判定；
 * - `theme-decor-probe.mjs`：注入浏览器执行的表达式构造器与预置脚本；
 * - 本文件：Chrome CDP 会话编排、6 项专项检查流程、CLI 入口与向后兼容统一导出。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  connectCdp,
  findChromeBinary,
  launchChromeWithCdp,
  startStaticDistServer,
} from "./verify-aurora-contrast.mjs";
import { assertThemeSwitched, buildThemeSwitchExpression } from "./aurora-theme-switch.mjs";
import { decodePngRgba, readPngRgbAt } from "./theme-decor-png.mjs";
import {
  ALL_THEMES,
  DEFAULT_DELIVERED_THEMES,
  ROUTE_MATRIX,
  VIEWPORT_MATRIX,
  XS_DEGRADATION_RULES,
  clipDecorRectByCurtain,
  computeAnimationSampleTimes,
  evaluateCurtainSeamAlignment,
  evaluateSeamPaintPixels,
  evaluateViewportSample,
  parseDeliveredThemesArg,
  rectsOverlap,
  sweptSpinBoundingRect,
  validateDeliveredThemes,
} from "./theme-decor-geometry.mjs";
import {
  PRELOAD_20FPS_RAF_THROTTLE_SCRIPT,
  PRELOAD_CLASSIC_SCROLLBAR_SCRIPT,
  PRELOAD_SKIP_SPLASH_SCRIPT,
  WAIT_TWO_FRAMES_EXPR,
  buildApplyScrollExpression,
  buildCollectCurtainSeamExpression,
  buildCollectViewportSampleExpression,
  buildReadmeCardTitleAlignExpression,
  buildSetupSeamPaintTestExpression,
  buildWaitForRouteReadyExpression,
  install20FpsRafThrottle,
} from "./theme-decor-probe.mjs";

export {
  ALL_THEMES,
  DEFAULT_DELIVERED_THEMES,
  ROUTE_MATRIX,
  VIEWPORT_MATRIX,
  XS_DEGRADATION_RULES,
  clipDecorRectByCurtain,
  computeAnimationSampleTimes,
  connectCdp,
  decodePngRgba,
  evaluateCurtainSeamAlignment,
  evaluateSeamPaintPixels,
  evaluateViewportSample,
  findChromeBinary,
  install20FpsRafThrottle,
  launchChromeWithCdp,
  readPngRgbAt,
  rectsOverlap,
  startStaticDistServer,
  sweptSpinBoundingRect,
  validateDeliveredThemes,
};

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const DIST_DIR = resolve(SITE_DIR, "dist");

async function evalInPage(cdp, expression, { awaitPromise = false, timeoutMs = 20000, step = "" } = {}) {
  let res;
  try {
    res = await cdp.send(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise,
        returnByValue: true,
      },
      timeoutMs,
    );
  } catch (err) {
    throw new Error(`${step ? `[${step}] ` : ""}${err.message}`);
  }
  if (res.exceptionDetails) {
    throw new Error(
      `${step ? `[${step}] ` : ""}浏览器脚本执行异常: ${res.exceptionDetails.text ?? "Error"} ${JSON.stringify(res.exceptionDetails.exception ?? res.exceptionDetails)}`,
    );
  }
  return res.result?.value;
}

async function navigateTo(cdp, url) {
  const loadDone = cdp.onceEvent("Page.loadEventFired", 15000);
  await cdp.send("Page.navigate", { url }, 15000);
  await loadDone;
}

async function reloadPage(cdp) {
  const loadDone = cdp.onceEvent("Page.loadEventFired", 15000);
  await cdp.send("Page.reload", {}, 15000);
  await loadDone;
}

async function waitForRouteReady(cdp, routeSpec, timeoutMs = 15000, step = "") {
  await evalInPage(cdp, buildWaitForRouteReadyExpression(routeSpec, timeoutMs), {
    awaitPromise: true,
    timeoutMs: timeoutMs + 3000,
    step: step || `waitForRouteReady(${routeSpec.path})`,
  });
}

async function applyViewport(cdp, vp, step = "") {
  let emulatedWidth = vp.width;
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: emulatedWidth,
    height: vp.height,
    deviceScaleFactor: 1,
    mobile: vp.mobile,
  });
  await evalInPage(cdp, WAIT_TWO_FRAMES_EXPR, {
    awaitPromise: true,
    step: step || `applyViewport(${vp.name})`,
  });

  if (typeof vp.targetClientWidth === "number") {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const actualCw = await evalInPage(cdp, `document.documentElement.clientWidth`);
      if (actualCw === vp.targetClientWidth) break;
      emulatedWidth += vp.targetClientWidth - actualCw;
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: emulatedWidth,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.mobile,
      });
      await evalInPage(cdp, WAIT_TWO_FRAMES_EXPR, {
        awaitPromise: true,
        step: step || `applyViewport(${vp.name}#${attempt})`,
      });
    }
    const finalCw = await evalInPage(cdp, `document.documentElement.clientWidth`);
    assert.equal(
      finalCw,
      vp.targetClientWidth,
      `视口 ${vp.name} 补偿后 clientWidth (${finalCw}) 未精确命中目标 ${vp.targetClientWidth}`,
    );
  }
  return emulatedWidth;
}

async function applyScrollPosition(cdp, scrollMode, step = "") {
  await evalInPage(cdp, buildApplyScrollExpression(scrollMode), {
    awaitPromise: true,
    step: step || `applyScroll(${scrollMode})`,
  });
}

async function runSingleSeamCondition(cdp, serverOrigin, { label, width, height, mobile, tallHero = false }) {
  await applyViewport(cdp, { name: label, width, height, mobile });
  await evalInPage(
    cdp,
    `window.localStorage.setItem("wjh-theme", "forest"); document.cookie = "wjh_theme=forest;path=/";`,
  );
  await navigateTo(cdp, `${serverOrigin}/`);
  await reloadPage(cdp);
  await waitForRouteReady(cdp, ROUTE_MATRIX[0]);

  if (tallHero) {
    await evalInPage(
      cdp,
      `(() => {
        const s = document.createElement("style");
        s.id = "__decor-tall-hero-test";
        s.textContent = ".hero-content { min-height: 140vh !important; }";
        document.head.appendChild(s);
        return ${WAIT_TWO_FRAMES_EXPR};
      })()`,
      { awaitPromise: true },
    );
  }

  await applyScrollPosition(cdp, "seam60");
  const seamSample = await evalInPage(
    cdp,
    buildCollectCurtainSeamExpression({ label, tallHero }),
    { step: `seam:${label}` },
  );

  evaluateCurtainSeamAlignment(seamSample);
  return {
    label,
    innerHeight: seamSample.innerHeight,
    actHeroHeight: seamSample.actHeroHeight,
    pairCount: seamSample.pairs.length,
  };
}

async function runSeamPaintPixelCheck(cdp, serverOrigin) {
  await applyViewport(cdp, { name: "1440x900", width: 1440, height: 900, mobile: false });
  await evalInPage(
    cdp,
    `window.localStorage.setItem("wjh-theme", "forest"); document.cookie = "wjh_theme=forest;path=/";`,
  );
  await navigateTo(cdp, `${serverOrigin}/`);
  await reloadPage(cdp);
  await waitForRouteReady(cdp, ROUTE_MATRIX[0]);

  const setupInfo = await evalInPage(cdp, buildSetupSeamPaintTestExpression(), {
    awaitPromise: true,
    step: "seamPaint:setup",
  });

  assert.ok(
    Math.abs(setupInfo.curtainTop - setupInfo.targetSeamY) <= 1,
    `窗帘上缘 (${setupInfo.curtainTop}) 未对齐目标二分线 (${setupInfo.targetSeamY})`,
  );

  const aboveY = setupInfo.curtainTop - setupInfo.dy;
  const belowY = setupInfo.curtainTop + setupInfo.dy;
  const expectedHeroRgb = [255, 0, 0];
  const expectedCurtainRgb = [0, 220, 0];

  const shotNormal = await cdp.send("Page.captureScreenshot", { format: "png" }, 15000);
  const pngNormal = decodePngRgba(Buffer.from(shotNormal.data, "base64"));
  const aboveRgb = readPngRgbAt(pngNormal, setupInfo.sampleX, aboveY);
  const belowRgb = readPngRgbAt(pngNormal, setupInfo.sampleX, belowY);

  evaluateSeamPaintPixels({
    curtainTop: setupInfo.curtainTop,
    sampleX: setupInfo.sampleX,
    aboveY,
    belowY,
    expectedHeroRgb,
    expectedCurtainRgb,
    aboveRgb,
    belowRgb,
  });

  await evalInPage(
    cdp,
    `(() => {
      const curtain = document.querySelector(".acts-curtain");
      curtain.style.clipPath = "none";
      return ${WAIT_TWO_FRAMES_EXPR};
    })()`,
    { awaitPromise: true },
  );
  const shotNoClip = await cdp.send("Page.captureScreenshot", { format: "png" }, 15000);
  const pngNoClip = decodePngRgba(Buffer.from(shotNoClip.data, "base64"));
  const leakedAboveRgb = readPngRgbAt(pngNoClip, setupInfo.sampleX, aboveY);
  const leakedBelowRgb = readPngRgbAt(pngNoClip, setupInfo.sampleX, belowY);

  let clipRemovalDetectedAsFailure = false;
  try {
    evaluateSeamPaintPixels({
      curtainTop: setupInfo.curtainTop,
      sampleX: setupInfo.sampleX,
      aboveY,
      belowY,
      expectedHeroRgb,
      expectedCurtainRgb,
      aboveRgb: leakedAboveRgb,
      belowRgb: leakedBelowRgb,
    });
  } catch {
    clipRemovalDetectedAsFailure = true;
  } finally {
    await evalInPage(
      cdp,
      `(() => {
        const curtain = document.querySelector(".acts-curtain");
        if (curtain) {
          curtain.style.removeProperty("clip-path");
          if (!curtain.getAttribute("style")) curtain.removeAttribute("style");
        }
        document.getElementById("__decor-seam-paint-test")?.remove();
      })()`,
    );
  }
  assert.equal(
    clipRemovalDetectedAsFailure,
    true,
    "移除 .acts-curtain clip-path 后未检测到窗帘装饰越界漏色",
  );

  return {
    partName: setupInfo.partName,
    curtainTop: setupInfo.curtainTop,
    sampleX: setupInfo.sampleX,
    aboveRgb,
    belowRgb,
    leakedAboveRgb,
    clipRemovalDetectedAsFailure,
  };
}

export async function runThemeDecorVerification({
  distDir = DIST_DIR,
  headless = false,
  deliveredThemes = DEFAULT_DELIVERED_THEMES,
} = {}) {
  validateDeliveredThemes(deliveredThemes);
  if (!existsSync(join(distDir, "index.html"))) {
    throw new Error(`未找到构建产物 ${distDir}/index.html，请先运行 npm run build`);
  }

  const server = await startStaticDistServer(distDir);
  let chrome;
  try {
    chrome = await launchChromeWithCdp({ headless });
    const cdp = await connectCdp(chrome.wsUrl, chrome.onExit);
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });

    let skipSplashScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: PRELOAD_SKIP_SPLASH_SCRIPT,
    });

    // ---------- 1. 主矩阵扫描（5 路由 × 3 主题 × 11 视口） ----------
    let totalSamplesChecked = 0;
    const threshold1327vs1328 = {};

    for (const routeSpec of ROUTE_MATRIX) {
      await applyViewport(cdp, VIEWPORT_MATRIX[1]);
      await cdp.send("Network.clearBrowserCookies");
      await navigateTo(cdp, `${server.origin}${routeSpec.path}`);
      await evalInPage(
        cdp,
        `window.localStorage.setItem("wjh-theme", "midnight"); document.cookie = "wjh_theme=midnight;path=/";`,
      );
      await reloadPage(cdp);
      await waitForRouteReady(cdp, routeSpec);

      for (const themeId of ALL_THEMES) {
        const currentTheme = await evalInPage(
          cdp,
          `document.documentElement.dataset.theme || "midnight"`,
        );
        if (currentTheme !== themeId) {
          const switchRes = await cdp.send(
            "Runtime.evaluate",
            {
              expression: buildThemeSwitchExpression(themeId),
              awaitPromise: true,
              returnByValue: true,
            },
            10000,
          );
          assertThemeSwitched(switchRes, themeId, routeSpec.path);
          await waitForRouteReady(cdp, routeSpec);
        }

        for (const vp of VIEWPORT_MATRIX) {
          const emulatedWidth = await applyViewport(cdp, vp);
          for (const scrollMode of routeSpec.scrolls) {
            await applyScrollPosition(cdp, scrollMode);
            await waitForRouteReady(cdp, routeSpec);

            const label = `${vp.name} / ${themeId} / ${routeSpec.path}#${scrollMode}`;
            const sample = await evalInPage(
              cdp,
              buildCollectViewportSampleExpression({
                label,
                route: routeSpec.path,
                theme: themeId,
              }),
              { step: label },
            );
            evaluateViewportSample(sample, { deliveredThemes });
            totalSamplesChecked += 1;

            if (
              (vp.targetClientWidth === 1327 || vp.targetClientWidth === 1328) &&
              scrollMode === "top" &&
              (routeSpec.path === "/" || routeSpec.path === "/blog")
            ) {
              const key = `${routeSpec.path}_${vp.targetClientWidth}_${themeId}`;
              threshold1327vs1328[key] = {
                emulatedWidth,
                clientWidth: sample.clientWidth,
                gutterCss: sample.roots[0]?.gutterCss ?? null,
                accentCount: sample.parts.filter((p) => p.kind === "accent").length,
              };
            }
          }
        }
      }
    }

    for (const themeId of ALL_THEMES) {
      for (const p of ["/", "/blog"]) {
        const r1327 = threshold1327vs1328[`${p}_1327_${themeId}`];
        const r1328 = threshold1327vs1328[`${p}_1328_${themeId}`];
        assert.equal(r1327.clientWidth, 1327);
        assert.equal(r1327.accentCount, 0);
        assert.equal(r1328.clientWidth, 1328);
        if (deliveredThemes.includes(themeId)) {
          assert.ok(r1328.accentCount > 0, `${p} ${themeId} 在 clientWidth=1328 下必须渲染亮点`);
          assert.equal(r1328.gutterCss, "48px");
        } else {
          assert.equal(r1328.accentCount, 0);
        }
      }
    }

    // ---------- 专项 2：首页 1920×1080 滚至首张 README 卡片标题与首幕亮点同高处 ----------
    await applyViewport(cdp, VIEWPORT_MATRIX[0]);
    await evalInPage(
      cdp,
      `window.localStorage.setItem("wjh-theme", "forest"); document.cookie = "wjh_theme=forest;path=/";`,
    );
    await navigateTo(cdp, `${server.origin}/`);
    await reloadPage(cdp);
    await waitForRouteReady(cdp, ROUTE_MATRIX[0]);

    const readmeOverlapInfo = await evalInPage(cdp, buildReadmeCardTitleAlignExpression(), {
      awaitPromise: true,
      step: "special2:readmeAlign",
    });
    assert.ok(
      Math.abs(readmeOverlapInfo.settledTextCenterY - readmeOverlapInfo.targetY) <= 1.5,
      `1920×1080 首张 README 卡片标题中心 (${readmeOverlapInfo.settledTextCenterY}) 与首幕亮点中心 (${readmeOverlapInfo.targetY}) 对齐偏差超过 1.5px`,
    );

    const readmeSample = await evalInPage(
      cdp,
      buildCollectViewportSampleExpression({
        label: "1920x1080 / forest / /#readme-card-title-at-firefly",
        route: "/",
        theme: "forest",
      }),
    );
    assert.ok(
      readmeSample.svgTextRectCount > 0,
      "1920×1080 README 卡片对齐检查未采集到可见 SVG <text> 行框",
    );
    evaluateViewportSample(readmeSample, { deliveredThemes });

    // ---------- 专项 3：窗帘交界对齐（390×844 / 844×390 / 140vh 超高首幕）与动态像素裁剪 ----------
    const seam390x844 = await runSingleSeamCondition(cdp, server.origin, {
      label: "390x844 / forest / seam",
      width: 390,
      height: 844,
      mobile: true,
      tallHero: false,
    });
    const seam844x390 = await runSingleSeamCondition(cdp, server.origin, {
      label: "844x390 / forest / seam",
      width: 844,
      height: 390,
      mobile: true,
      tallHero: false,
    });
    const seamTallHero = await runSingleSeamCondition(cdp, server.origin, {
      label: "1440x900-tallHero140vh / forest / seam",
      width: 1440,
      height: 900,
      mobile: false,
      tallHero: true,
    });
    const seamPaintPixels = await runSeamPaintPixelCheck(cdp, server.origin);

    // ---------- 专项 4：首次会话开屏滚动条恢复宽度跨越测试 ----------
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: skipSplashScript.identifier,
    });

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1340,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await navigateTo(cdp, `${server.origin}/blog`);
    let sbWidth = await evalInPage(
      cdp,
      `(() => {
        document.documentElement.style.overflow = "";
        return window.innerWidth - document.documentElement.clientWidth;
      })()`,
    );
    let fallbackScrollbarScript = null;
    if (sbWidth <= 0) {
      fallbackScrollbarScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: PRELOAD_CLASSIC_SCROLLBAR_SCRIPT,
      });
      await reloadPage(cdp);
      sbWidth = await evalInPage(
        cdp,
        `(() => {
          document.documentElement.style.overflow = "";
          return window.innerWidth - document.documentElement.clientWidth;
        })()`,
      );
    }
    assert.ok(sbWidth >= 2, `未能获得占宽滚动条以执行开屏宽度跨越测试 (sbWidth=${sbWidth})`);

    const splashTestWidth = 1328 + Math.floor(sbWidth / 2);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: splashTestWidth,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    let firstSessionSplashScrollbar;
    try {
      await cdp.send("Network.clearBrowserCookies");
      await evalInPage(
        cdp,
        `(() => {
          sessionStorage.removeItem("wjh-splash-seen");
          localStorage.removeItem("wjh-theme");
          document.cookie = "wjh_theme=forest;path=/";
        })()`,
      );
      await navigateTo(cdp, `${server.origin}/`);

      firstSessionSplashScrollbar = await evalInPage(
        cdp,
        `new Promise((resolveSplash, rejectSplash) => {
          let duringSplash = null;
          const deadline = performance.now() + 12000;
          const pollDuring = () => {
            const splashEl = document.querySelector('[data-testid="splash"]');
            const heroRoot = document.querySelector('.theme-decor--hero');
            if (splashEl && heroRoot && document.documentElement.style.overflow === 'hidden') {
              const cw = document.documentElement.clientWidth;
              const accents = heroRoot.querySelectorAll('[data-decor-kind="accent"]').length;
              if (cw >= 1328 && accents > 0) {
                duringSplash = { clientWidth: cw, heroAccentCount: accents };
                pollAfter();
                return;
              }
            }
            if (performance.now() > deadline) {
              rejectSplash(new Error('未能在开屏期间观测到 clientWidth >= 1328 且存在亮点'));
              return;
            }
            setTimeout(pollDuring, 25);
          };

          const pollAfter = () => {
            const splashEl = document.querySelector('[data-testid="splash"]');
            if (!splashEl && document.documentElement.style.overflow !== 'hidden') {
              let done = false;
              const finishAfter = () => {
                if (done) return;
                done = true;
                const heroRoot = document.querySelector('.theme-decor--hero');
                const afterSplash = {
                  clientWidth: document.documentElement.clientWidth,
                  heroAccentCount: heroRoot
                    ? heroRoot.querySelectorAll('[data-decor-kind="accent"]').length
                    : -1,
                };
                resolveSplash({ duringSplash, afterSplash });
              };
              requestAnimationFrame(() => requestAnimationFrame(finishAfter));
              setTimeout(finishAfter, 100);
              return;
            }
            if (performance.now() > deadline) {
              rejectSplash(new Error('等待开屏退场结束超时'));
              return;
            }
            setTimeout(pollAfter, 50);
          };

          pollDuring();
        })`,
        { awaitPromise: true, timeoutMs: 15000 },
      );

      assert.ok(
        firstSessionSplashScrollbar.duringSplash.clientWidth >= 1328 &&
          firstSessionSplashScrollbar.duringSplash.heroAccentCount > 0,
        `开屏期间预期 clientWidth >= 1328 且有亮点: ${JSON.stringify(firstSessionSplashScrollbar)}`,
      );
      assert.ok(
        firstSessionSplashScrollbar.afterSplash.clientWidth < 1328 &&
          firstSessionSplashScrollbar.afterSplash.heroAccentCount === 0,
        `开屏结束恢复滚动条后预期 clientWidth < 1328 且亮点消失: ${JSON.stringify(firstSessionSplashScrollbar)}`,
      );
    } finally {
      if (fallbackScrollbarScript) {
        await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
          identifier: fallbackScrollbarScript.identifier,
        });
      }
    }

    // ---------- 专项 5：直接进入 /blog/student 的 ~20fps 低帧率自动降档端到端验证 ----------
    await applyViewport(cdp, VIEWPORT_MATRIX[1]);
    await cdp.send("Network.clearBrowserCookies");
    await evalInPage(
      cdp,
      `localStorage.removeItem("wjh-theme"); document.cookie = "wjh_theme=forest;path=/";`,
    );

    const throttleScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: PRELOAD_20FPS_RAF_THROTTLE_SCRIPT,
    });
    let lowFpsAutoDowngrade;
    try {
      await navigateTo(cdp, `${server.origin}/blog/student`);
      await waitForRouteReady(cdp, ROUTE_MATRIX[2]);

      const initialState = await evalInPage(
        cdp,
        `(() => {
          const root = document.querySelector(".theme-decor--global");
          if (!root) throw new Error("文章页未挂载 .theme-decor--global");
          const running = root
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === "running").length;
          return {
            hasStaticClass: root.classList.contains("theme-decor--static"),
            runningAnimations: running,
          };
        })()`,
      );
      assert.equal(
        initialState.hasStaticClass,
        false,
        "探针采样尚未完成前不应提前挂上 .theme-decor--static",
      );
      assert.ok(
        initialState.runningAnimations > 0,
        "20fps 节流采样前 .theme-decor 应有运行中的循环动画",
      );

      const downgradedState = await evalInPage(
        cdp,
        `new Promise((resolveLite, rejectLite) => {
          const deadline = performance.now() + 9000;
          const check = () => {
            const root = document.querySelector(".theme-decor--global");
            if (root && root.classList.contains("theme-decor--static")) {
              const running = root
                .getAnimations({ subtree: true })
                .filter((a) => a.playState === "running").length;
              const sceneOpacity = parseFloat(
                getComputedStyle(root.querySelector(".theme-decor-scene")).opacity,
              );
              const visibleSurfaces = [...root.querySelectorAll('[data-decor-kind="surface"]')]
                .filter((el) => {
                  const cs = getComputedStyle(el);
                  const r = el.getBoundingClientRect();
                  return cs.visibility === "visible" && cs.display !== "none" && r.width > 0 && r.height > 0;
                })
                .map((el) => el.getAttribute("data-decor-part"));
              resolveLite({
                hasStaticClass: true,
                runningAnimations: running,
                sceneOpacity,
                visibleSurfaces,
              });
              return;
            }
            if (performance.now() > deadline) {
              rejectLite(new Error("等待 /blog/student 低帧率自动降档 (.theme-decor--static) 超时"));
              return;
            }
            setTimeout(check, 80);
          };
          check();
        })`,
        { awaitPromise: true, timeoutMs: 12000 },
      );

      assert.equal(downgradedState.hasStaticClass, true);
      assert.equal(
        downgradedState.runningAnimations,
        0,
        `降档为 lite 后装饰子树不应仍有运行中动画 (实测 ${downgradedState.runningAnimations})`,
      );
      assert.ok(
        downgradedState.visibleSurfaces.length > 0,
        "降档为 lite 后可见 surface 主体必须依然保留可见",
      );

      lowFpsAutoDowngrade = {
        initial: initialState,
        downgraded: downgradedState,
      };
    } finally {
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: throttleScript.identifier,
      });
      skipSplashScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: PRELOAD_SKIP_SPLASH_SCRIPT,
      });
      await reloadPage(cdp);
      await waitForRouteReady(cdp, ROUTE_MATRIX[2]);
    }

    // ---------- 专项 6：/blog/student 配图灯箱遮挡隐藏 + 正常/减动/lite 内层透明度一致性 ----------
    const lightboxCheck = await evalInPage(
      cdp,
      `new Promise((resolveLightbox, rejectLightbox) => {
        const waitFrames = (cb) => {
          let done = false;
          const run = () => {
            if (!done) {
              done = true;
              cb();
            }
          };
          requestAnimationFrame(() => requestAnimationFrame(run));
          setTimeout(run, 100);
        };
        try {
          const root = document.querySelector(".theme-decor--global");
          const scene = root?.querySelector(".theme-decor-scene");
          const imgBtn = document.querySelector('.note-body img[role="button"]');
          if (!root || !scene || !imgBtn) {
            throw new Error("/blog/student 缺少装饰层或可点击配图");
          }
          const beforeVisibility = getComputedStyle(root).visibility;
          const normalSceneOpacity = parseFloat(getComputedStyle(scene).opacity);

          imgBtn.click();
          waitFrames(() => {
            const dialog = document.querySelector('.note-zoom[role="dialog"]');
            const closeBtn = document.querySelector(".note-zoom-close");
            const hasHtmlClass = document.documentElement.classList.contains("is-lightbox-open");
            const duringVisibility = getComputedStyle(root).visibility;
            if (!dialog || !closeBtn) {
              rejectLightbox(new Error("点击配图后未打开 .note-zoom 灯箱"));
              return;
            }
            closeBtn.click();
            waitFrames(() => {
              const afterDialog = document.querySelector('.note-zoom[role="dialog"]');
              const afterHtmlClass = document.documentElement.classList.contains("is-lightbox-open");
              const afterVisibility = getComputedStyle(root).visibility;
              resolveLightbox({
                beforeVisibility,
                hasHtmlClass,
                duringVisibility,
                afterDialogPresent: Boolean(afterDialog),
                afterHtmlClass,
                afterVisibility,
                normalSceneOpacity,
              });
            });
          });
        } catch (err) {
          rejectLightbox(err);
        }
      })`,
      { awaitPromise: true, step: "special6:lightbox" },
    );

    assert.equal(lightboxCheck.beforeVisibility, "visible");
    assert.equal(lightboxCheck.hasHtmlClass, true);
    assert.equal(
      lightboxCheck.duringVisibility,
      "hidden",
      "配图灯箱打开期间 .theme-decor 的 visibility 必须为 hidden",
    );
    assert.equal(lightboxCheck.afterDialogPresent, false);
    assert.equal(lightboxCheck.afterHtmlClass, false);
    assert.equal(
      lightboxCheck.afterVisibility,
      "visible",
      "配图灯箱关闭后 .theme-decor 的 visibility 必须恢复 visible",
    );

    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    const reducedMotionState = await evalInPage(
      cdp,
      `new Promise((r) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          const root = document.querySelector(".theme-decor--global");
          const scene = root.querySelector(".theme-decor-scene");
          const running = root
            .getAnimations({ subtree: true })
            .filter((a) => a.playState === "running").length;
          r({
            runningAnimations: running,
            sceneOpacity: parseFloat(getComputedStyle(scene).opacity),
          });
        };
        requestAnimationFrame(() => requestAnimationFrame(finish));
        setTimeout(finish, 100);
      })`,
      { awaitPromise: true, step: "special6:reducedMotion" },
    );
    assert.equal(reducedMotionState.runningAnimations, 0);
    assert.ok(
      lightboxCheck.normalSceneOpacity > 0 && lightboxCheck.normalSceneOpacity < 1,
      `森林主题 .theme-decor-scene 预期透明度 < 1 (实测 ${lightboxCheck.normalSceneOpacity})`,
    );
    assert.ok(
      Math.abs(lightboxCheck.normalSceneOpacity - reducedMotionState.sceneOpacity) < 1e-4 &&
        Math.abs(lightboxCheck.normalSceneOpacity - lowFpsAutoDowngrade.downgraded.sceneOpacity) <
          1e-4,
      `正常 (${lightboxCheck.normalSceneOpacity})、减动 (${reducedMotionState.sceneOpacity})、lite (${lowFpsAutoDowngrade.downgraded.sceneOpacity}) 三态内层计算透明度不一致`,
    );

    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: skipSplashScript.identifier,
    });
    cdp.close();

    return {
      ok: true,
      deliveredThemes: [...deliveredThemes],
      totalSamplesChecked,
      specialChecks: {
        threshold1327vs1328,
        readmeCardSvgTextAt1920: {
          ...readmeOverlapInfo,
          svgTextRectCount: readmeSample.svgTextRectCount,
        },
        curtainSeam: {
          seam390x844,
          seam844x390,
          seamTallHero,
          seamPaintPixels,
        },
        firstSessionSplashScrollbar: {
          sbWidth,
          splashTestWidth,
          ...firstSessionSplashScrollbar,
        },
        lowFpsAutoDowngrade,
        lightboxAndOpacity: {
          ...lightboxCheck,
          reducedMotionSceneOpacity: reducedMotionState.sceneOpacity,
          liteSceneOpacity: lowFpsAutoDowngrade.downgraded.sceneOpacity,
        },
      },
    };
  } finally {
    if (chrome) await chrome.cleanup();
    await server.close();
  }
}

const isDirectCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectCli) {
  let deliveredThemes;
  try {
    deliveredThemes = parseDeliveredThemesArg(process.argv);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  runThemeDecorVerification({
    headless: process.argv.includes("--headless"),
    ...(deliveredThemes ? { deliveredThemes } : {}),
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
