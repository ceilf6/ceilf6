#!/usr/bin/env node
/**
 * 主题装饰层（ThemeDecor）真实浏览器几何、对齐与交互门禁编排入口。
 *
 * 模块分工：
 * - `theme-decor-png.mjs`：零依赖 PNG RGBA 解码与像素读取；
 * - `theme-decor-geometry.mjs`：纯几何、相位采样与视口/窗帘交界判定；
 * - `theme-decor-probe.mjs`：注入浏览器执行的表达式构造器与预置脚本；
 * - `theme-decor-special-checks.mjs`：交界对齐、像素裁剪、双主题灯箱、宽矮视口与海鸥穿透专项；
 * - 本文件：Chrome CDP 会话编排、主矩阵扫描、CLI 入口与向后兼容统一导出。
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
  PRELOAD_CLASSIC_SCROLLBAR_SCRIPT,
  PRELOAD_SKIP_SPLASH_SCRIPT,
  WAIT_TWO_FRAMES_EXPR,
  buildApplyScrollExpression,
  buildCollectViewportSampleExpression,
  buildReadmeCardTitleAlignExpression,
  buildWaitForRouteReadyExpression,
  install20FpsRafThrottle,
} from "./theme-decor-probe.mjs";
import {
  runLightboxAndOpacityChecks,
  runLowFpsAutoDowngradeCheck,
  runS3ViewportAndGullsChecks,
  runSeamPaintPixelCheck,
  runSingleSeamCondition,
} from "./theme-decor-special-checks.mjs";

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

export async function runThemeDecorVerification({
  distDir = DIST_DIR,
  headless = false,
  deliveredThemes = DEFAULT_DELIVERED_THEMES,
} = {}) {
  validateDeliveredThemes(deliveredThemes);
  if (!existsSync(join(distDir, "index.html"))) {
    throw new Error(`未找到构建产物 ${distDir}/index.html，请先运行 npm run build`);
  }

  const pageOps = {
    evalInPage,
    applyViewport,
    navigateTo,
    reloadPage,
    waitForRouteReady,
    applyScrollPosition,
  };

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

    // ---------- 专项 3：窗帘交界对齐（三主题多视口）与动态像素裁剪 ----------
    const seam390x844 = await runSingleSeamCondition(cdp, server.origin, pageOps, {
      label: "390x844 / forest / seam",
      theme: "forest",
      width: 390,
      height: 844,
      mobile: true,
      tallHero: false,
    });
    const seam844x390 = await runSingleSeamCondition(cdp, server.origin, pageOps, {
      label: "844x390 / forest / seam",
      theme: "forest",
      width: 844,
      height: 390,
      mobile: true,
      tallHero: false,
    });
    const seamTallHero = await runSingleSeamCondition(cdp, server.origin, pageOps, {
      label: "1440x900-tallHero140vh / forest / seam",
      theme: "forest",
      width: 1440,
      height: 900,
      mobile: false,
      tallHero: true,
    });
    const seamShore = deliveredThemes.includes("shore")
      ? await runSingleSeamCondition(cdp, server.origin, pageOps, {
          label: "1440x900 / shore / seam",
          theme: "shore",
          width: 1440,
          height: 900,
          mobile: false,
          tallHero: false,
        })
      : null;
    const seamMidnight = deliveredThemes.includes("midnight")
      ? await runSingleSeamCondition(cdp, server.origin, pageOps, {
          label: "1440x900 / midnight / seam",
          theme: "midnight",
          width: 1440,
          height: 900,
          mobile: false,
          tallHero: false,
        })
      : null;
    const seamMidnightShort = deliveredThemes.includes("midnight")
      ? await runSingleSeamCondition(cdp, server.origin, pageOps, {
          label: "844x390 / midnight / seam",
          theme: "midnight",
          width: 844,
          height: 390,
          mobile: true,
          tallHero: false,
        })
      : null;
    const seamPaintPixels = await runSeamPaintPixelCheck(cdp, server.origin, pageOps);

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
    const { lowFpsAutoDowngrade, getSkipSplashScript } = await runLowFpsAutoDowngradeCheck(
      cdp,
      server.origin,
      pageOps,
    );
    skipSplashScript = getSkipSplashScript();

    // ---------- 专项 6：/blog/student 配图灯箱遮挡隐藏（森林 + 海滩）与三态透明度一致性 ----------
    const lightboxAndOpacity = await runLightboxAndOpacityChecks(cdp, pageOps, {
      deliveredThemes,
      liteSceneOpacity: lowFpsAutoDowngrade.downgraded.sceneOpacity,
    });

    // ---------- 专项 7：S3 宽矮视口降级与同心光芯 + 430×932 左上海鸥滚动穿透 ----------
    const { wideShortAndConcentricCheck, shoreGullsScrollAt430 } =
      await runS3ViewportAndGullsChecks(cdp, server.origin, pageOps, deliveredThemes);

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
          seamShore,
          seamMidnight,
          seamMidnightShort,
          seamPaintPixels,
        },
        firstSessionSplashScrollbar: {
          sbWidth,
          splashTestWidth,
          ...firstSessionSplashScrollbar,
        },
        lowFpsAutoDowngrade,
        lightboxAndOpacity,
        wideShortAndConcentricCheck,
        shoreGullsScrollAt430,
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
