#!/usr/bin/env node
/** 主题装饰层（ThemeDecor）真实浏览器几何、对齐、公网双视口与交互门禁编排入口。 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DECOR_REGIONS } from "./decor-contrast.mjs";
import { connectCdp, findChromeBinary, launchChromeWithCdp, startStaticDistServer } from "./verify-aurora-contrast.mjs";
import { assertThemeSwitched, buildThemeSwitchExpression } from "./aurora-theme-switch.mjs";
import { captureLiveRegionBackgroundRgbs } from "./theme-decor-page-helpers.mjs";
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
  PRELOAD_PAGE_ERROR_RECORDER_SCRIPT,
  PRELOAD_SKIP_SPLASH_SCRIPT,
  WAIT_TWO_FRAMES_EXPR,
  buildApplyScrollExpression,
  buildCollectViewportSampleExpression,
  buildFirstSessionSplashPollExpression,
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
import { runBlogTocStickyAndGeometryChecks } from "./theme-decor-toc-checks.mjs";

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

export const DEFAULT_PUBLIC_VIEWPORT_NAMES = Object.freeze(["1440x900", "390x844"]);

export function normalizeTargetBaseUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    throw new Error("--url= 不能为空");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的目标地址 --url=${JSON.stringify(rawUrl)}，须为完整 http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--url= 仅支持 http: 或 https: 协议，收到 ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("--url= 不得内嵌账号凭据");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("--url= 不得包含查询参数或 hash，请传入站点根地址");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function resolveSelectedViewports(viewportNames, { minCount = 1 } = {}) {
  if (!Array.isArray(viewportNames) || viewportNames.length < minCount) {
    throw new Error(`验收视口列表至少需要 ${minCount} 个视口，当前 ${viewportNames?.length ?? 0} 个`);
  }
  const byName = new Map(VIEWPORT_MATRIX.map((v) => [v.name, v]));
  const seen = new Set();
  const out = [];
  for (const raw of viewportNames) {
    const name = String(raw ?? "").trim();
    if (!name) continue;
    if (seen.has(name)) {
      throw new Error(`--viewports= 包含重复视口 ${JSON.stringify(name)}`);
    }
    const spec = byName.get(name);
    if (!spec) {
      throw new Error(
        `未知视口 ${JSON.stringify(name)}，可选值: ${VIEWPORT_MATRIX.map((v) => v.name).join(", ")}`,
      );
    }
    seen.add(name);
    out.push(spec);
  }
  if (out.length < minCount) {
    throw new Error(`验收视口列表至少需要 ${minCount} 个有效视口，当前 ${out.length} 个`);
  }
  return out;
}

export function parseThemeDecorCliArgs(argv) {
  const userArgs = argv[0]?.startsWith("--") ? argv : argv.slice(2);
  let headless = false;
  const urlArgs = [];
  const vpArgs = [];
  for (const arg of userArgs) {
    if (arg === "--headless") {
      headless = true;
    } else if (arg.startsWith("--url=")) {
      urlArgs.push(arg.slice("--url=".length));
    } else if (arg.startsWith("--viewports=")) {
      vpArgs.push(arg.slice("--viewports=".length));
    } else if (arg.startsWith("--delivered-themes=")) {
      // 由 parseDeliveredThemesArg 统一解析校验
    } else {
      throw new Error(
        `未知命令行参数 ${JSON.stringify(arg)}（支持 --headless、--url=<http(s)://...>、--viewports=<v1,v2,...>、--delivered-themes=<t1,t2,...>）`,
      );
    }
  }
  if (urlArgs.length > 1) {
    throw new Error("--url= 只能传一次");
  }
  if (vpArgs.length > 1) {
    throw new Error("--viewports= 只能传一次");
  }
  const deliveredThemes = parseDeliveredThemesArg(userArgs);
  const targetUrl = urlArgs.length === 1 ? normalizeTargetBaseUrl(urlArgs[0]) : undefined;
  if (vpArgs.length === 1 && !targetUrl) {
    throw new Error(
      "--viewports= 仅用于配合 --url= 指定远程部署验收视口；本地构建门禁固定扫描全量 11 视口矩阵",
    );
  }
  let viewportNames;
  if (vpArgs.length === 1) {
    const rawNames = vpArgs[0]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawNames.length === 0) {
      throw new Error("--viewports= 不能为空");
    }
    resolveSelectedViewports(rawNames, { minCount: 2 });
    viewportNames = rawNames;
  } else if (targetUrl) {
    viewportNames = [...DEFAULT_PUBLIC_VIEWPORT_NAMES];
  }
  return {
    headless,
    ...(targetUrl ? { targetUrl } : {}),
    ...(viewportNames ? { viewportNames } : {}),
    ...(deliveredThemes ? { deliveredThemes } : {}),
  };
}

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
  await evalInPage(cdp, `${WAIT_TWO_FRAMES_EXPR}.then(() => ${WAIT_TWO_FRAMES_EXPR})`, {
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

async function assertRemoteDocumentState(cdp, baseOrigin, routePath, stepLabel) {
  const expectedUrl = new URL(`${baseOrigin}${routePath}`);
  const navMeta = await evalInPage(
    cdp,
    `(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      const rawStatus = nav && typeof nav.responseStatus === "number" ? nav.responseStatus : null;
      return {
        href: window.location.href,
        status: rawStatus !== null && Number.isFinite(rawStatus) ? Math.round(rawStatus) : null,
        errors: Array.isArray(window.__wjhDecorPageErrors) ? [...window.__wjhDecorPageErrors] : [],
      };
    })()`,
    { step: stepLabel },
  );
  let actualUrl;
  try {
    actualUrl = new URL(navMeta.href);
  } catch {
    throw new Error(`[${stepLabel}] 远程验收当前页面地址非法: ${JSON.stringify(navMeta.href)}`);
  }
  assert.equal(
    actualUrl.origin,
    expectedUrl.origin,
    `[${stepLabel}] 远程验收导航后实际站点 (${actualUrl.origin}) 偏离指定目标站点 (${expectedUrl.origin})`,
  );
  assert.equal(
    actualUrl.pathname,
    expectedUrl.pathname,
    `[${stepLabel}] 远程验收实际路由路径 (${actualUrl.pathname}) 与预期路径 (${expectedUrl.pathname}) 不一致`,
  );
  assert.ok(
    typeof navMeta.status === "number" && navMeta.status >= 200 && navMeta.status < 400,
    `[${stepLabel}] 远程验收路由 ${expectedUrl.href} 主文档 HTTP 状态码缺失或异常: ${JSON.stringify(navMeta.status)}`,
  );
  assert.equal(
    navMeta.errors.length,
    0,
    `[${stepLabel}] 页面出现未捕获异常: ${JSON.stringify(navMeta.errors)}`,
  );
  return { origin: actualUrl.origin, href: actualUrl.href, errorCount: navMeta.errors.length };
}

async function scanRouteThemeViewportMatrix(
  cdp,
  baseOrigin,
  {
    themes,
    viewports,
    deliveredThemes,
    initialViewport = viewports[0],
    evaluateSampleFn = evaluateViewportSample,
    verifyRemoteNav = false,
  },
) {
  let totalSamplesChecked = 0;
  let observedPageExceptions = 0;
  const threshold1327vs1328 = {};
  const verifiedOrigins = new Set();
  const verifiedUrls = new Set();

  for (const routeSpec of ROUTE_MATRIX) {
    await applyViewport(cdp, initialViewport);
    await cdp.send("Network.clearBrowserCookies");
    const firstTheme = themes[0];
    await navigateTo(cdp, `${baseOrigin}${routeSpec.path}`);
    await waitForRouteReady(cdp, routeSpec);
    if (verifyRemoteNav) {
      const initMeta = await assertRemoteDocumentState(
        cdp,
        baseOrigin,
        routeSpec.path,
        `initialNav:${routeSpec.path}`,
      );
      verifiedOrigins.add(initMeta.origin);
      verifiedUrls.add(initMeta.href);
      observedPageExceptions += initMeta.errorCount;
    }
    await evalInPage(
      cdp,
      `window.localStorage.setItem("wjh-theme", ${JSON.stringify(firstTheme)}); document.cookie = "wjh_theme=${firstTheme};path=/";`,
    );
    await reloadPage(cdp);
    await waitForRouteReady(cdp, routeSpec);

    if (verifyRemoteNav) {
      const navMeta = await assertRemoteDocumentState(
        cdp,
        baseOrigin,
        routeSpec.path,
        `reloadNav:${routeSpec.path}`,
      );
      verifiedOrigins.add(navMeta.origin);
      verifiedUrls.add(navMeta.href);
      observedPageExceptions += navMeta.errorCount;
    }

    for (const themeId of themes) {
      const currentTheme = await evalInPage(
        cdp,
        `document.documentElement.dataset.theme || "shore"`,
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

      for (const vp of viewports) {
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
          sample.measuredRegionBgRgbs = await captureLiveRegionBackgroundRgbs(
            cdp,
            evalInPage,
            sample,
            DECOR_REGIONS[themeId] ?? [],
            decodePngRgba,
            readPngRgbAt,
          );
          evaluateSampleFn(sample, { deliveredThemes, requireLiveBg: true });
          if (verifyRemoteNav) {
            const stepMeta = await assertRemoteDocumentState(cdp, baseOrigin, routeSpec.path, label);
            observedPageExceptions += stepMeta.errorCount;
          }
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

  return {
    totalSamplesChecked,
    observedPageExceptions,
    threshold1327vs1328,
    verifiedOrigins,
    verifiedUrls,
  };
}

async function runRemoteThemeDecorAcceptance({
  targetUrl,
  viewportNames = DEFAULT_PUBLIC_VIEWPORT_NAMES,
  headless = false,
  deliveredThemes = DEFAULT_DELIVERED_THEMES,
  _deps = {},
}) {
  const baseOrigin = normalizeTargetBaseUrl(targetUrl);
  const selectedViewports = resolveSelectedViewports(viewportNames, { minCount: 2 });
  const launchChromeFn = _deps.launchChromeWithCdp ?? launchChromeWithCdp;
  const connectCdpFn = _deps.connectCdp ?? connectCdp;
  const evaluateSampleFn = _deps.evaluateViewportSample ?? evaluateViewportSample;
  const runSeamFn = _deps.runSingleSeamCondition ?? runSingleSeamCondition;

  const pageOps = {
    evalInPage,
    applyViewport,
    navigateTo,
    reloadPage,
    waitForRouteReady,
    applyScrollPosition,
  };

  let chrome;
  try {
    chrome = await launchChromeFn({ headless });
    const cdp = await connectCdpFn(chrome.wsUrl, chrome.onExit);
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    const skipSplashScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: PRELOAD_SKIP_SPLASH_SCRIPT,
    });
    const errorRecorderScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: PRELOAD_PAGE_ERROR_RECORDER_SCRIPT,
    });

    const matrixRes = await scanRouteThemeViewportMatrix(cdp, baseOrigin, {
      themes: deliveredThemes,
      viewports: selectedViewports,
      deliveredThemes,
      evaluateSampleFn,
      verifyRemoteNav: true,
    });
    let { observedPageExceptions } = matrixRes;
    const { totalSamplesChecked, verifiedOrigins, verifiedUrls } = matrixRes;

    const curtainSeam = {};
    for (const themeId of deliveredThemes) {
      for (const vp of selectedViewports) {
        const key = `${vp.name}_${themeId}`;
        const seamLabel = `${vp.name} / ${themeId} / seam`;
        curtainSeam[key] = await runSeamFn(cdp, baseOrigin, pageOps, {
          ...vp,
          label: seamLabel,
          theme: themeId,
          tallHero: false,
          onDocumentLoaded: async (subLabel) => {
            const subMeta = await assertRemoteDocumentState(cdp, baseOrigin, "/", subLabel);
            verifiedOrigins.add(subMeta.origin);
            verifiedUrls.add(subMeta.href);
            observedPageExceptions += subMeta.errorCount;
          },
        });
        const seamMeta = await assertRemoteDocumentState(cdp, baseOrigin, "/", seamLabel);
        verifiedOrigins.add(seamMeta.origin);
        verifiedUrls.add(seamMeta.href);
        observedPageExceptions += seamMeta.errorCount;
      }
    }

    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: errorRecorderScript.identifier,
    });
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: skipSplashScript.identifier,
    });
    cdp.close();

    return {
      ok: true,
      mode: "remote",
      targetUrl: baseOrigin,
      verifiedOrigins: [...verifiedOrigins],
      verifiedUrls: [...verifiedUrls],
      viewports: selectedViewports.map((v) => v.name),
      deliveredThemes: [...deliveredThemes],
      totalSamplesChecked,
      pageExceptionCount: observedPageExceptions,
      curtainSeam,
    };
  } finally {
    if (chrome) await chrome.cleanup();
  }
}

export async function runThemeDecorVerification({
  distDir = DIST_DIR,
  targetUrl,
  viewportNames,
  headless = false,
  deliveredThemes = DEFAULT_DELIVERED_THEMES,
  _deps = {},
} = {}) {
  validateDeliveredThemes(deliveredThemes);
  if (targetUrl !== undefined) {
    return runRemoteThemeDecorAcceptance({
      targetUrl,
      viewportNames,
      headless,
      deliveredThemes,
      _deps,
    });
  }
  if (viewportNames !== undefined) {
    throw new Error(
      "viewportNames 仅用于配合 targetUrl 指定远程部署验收视口；本地构建门禁固定扫描全量 11 视口矩阵",
    );
  }
  const existsFn = _deps.existsSync ?? existsSync;
  const startServerFn = _deps.startStaticDistServer ?? startStaticDistServer;
  const launchFn = _deps.launchChromeWithCdp ?? launchChromeWithCdp;
  const connectFn = _deps.connectCdp ?? connectCdp;
  const evaluateSampleFn = _deps.evaluateViewportSample ?? evaluateViewportSample;
  if (!existsFn(join(distDir, "index.html"))) {
    throw new Error(`未找到构建产物 ${distDir}/index.html，请先运行 npm run build`);
  }

  const pageOps = { evalInPage, applyViewport, navigateTo, reloadPage, waitForRouteReady, applyScrollPosition };
  const server = await startServerFn(distDir);
  let chrome;
  try {
    chrome = await launchFn({ headless });
    const cdp = await connectFn(chrome.wsUrl, chrome.onExit);
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });

    let skipSplashScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: PRELOAD_SKIP_SPLASH_SCRIPT,
    });

    // ---------- 1. 主矩阵扫描（5 路由 × 3 主题 × 11 视口） ----------
    const { totalSamplesChecked, threshold1327vs1328 } = await scanRouteThemeViewportMatrix(
      cdp,
      server.origin,
      {
        themes: ALL_THEMES,
        viewports: VIEWPORT_MATRIX,
        deliveredThemes,
        initialViewport: VIEWPORT_MATRIX[1],
        evaluateSampleFn,
      },
    );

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

      firstSessionSplashScrollbar = await evalInPage(cdp, buildFirstSessionSplashPollExpression(), {
        awaitPromise: true,
        timeoutMs: 15000,
      });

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

    // ---------- 专项 7 & 8：S3 宽矮视口/海鸥穿透 + 札记目录 14 视口吸附与装饰正间隙 ----------
    const { wideShortAndConcentricCheck, shoreGullsScrollAt430 } =
      await runS3ViewportAndGullsChecks(cdp, server.origin, pageOps, deliveredThemes);
    const blogTocGeometryAndSticky = await runBlogTocStickyAndGeometryChecks(
      cdp,
      server.origin,
      pageOps,
      deliveredThemes,
    );

    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: skipSplashScript.identifier,
    });
    cdp.close();

    return {
      ok: true,
      mode: "local",
      targetUrl: server.origin,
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
        blogTocGeometryAndSticky,
      },
    };
  } finally {
    if (chrome) await chrome.cleanup();
    await server.close();
  }
}

export async function runThemeDecorCli(
  argv = process.argv,
  {
    run = runThemeDecorVerification,
    log = (s) => console.log(s),
    error = (e) => console.error(e),
  } = {},
) {
  let cliOptions;
  try {
    cliOptions = parseThemeDecorCliArgs(argv);
  } catch (err) {
    error(err.message);
    return 2;
  }
  try {
    const report = await run(cliOptions);
    log(JSON.stringify(report, null, 2));
    return 0;
  } catch (err) {
    error(err);
    return 1;
  }
}

const isDirectCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectCli) {
  runThemeDecorCli(process.argv).then((code) => {
    process.exitCode = code;
  });
}
