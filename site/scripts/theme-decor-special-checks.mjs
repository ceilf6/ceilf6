/** 主题装饰层（ThemeDecor）浏览器专项检查子流程。 */
import assert from "node:assert/strict";
import {
  DECOR_REGIONS,
  compositeGroup,
  loadThemeVars,
  numberOf,
  pageBackgroundsAt,
} from "./decor-contrast.mjs";
import { assertThemeSwitched, buildThemeSwitchExpression } from "./aurora-theme-switch.mjs";
import { decodePngRgba, readPngRgbAt } from "./theme-decor-png.mjs";
import {
  ROUTE_MATRIX,
  VIEWPORT_MATRIX,
  evaluateCurtainSeamAlignment,
  evaluateSeamPaintPixels,
  evaluateViewportSample,
} from "./theme-decor-geometry.mjs";
import {
  PAGE_GEOMETRY_HELPERS_SOURCE,
  PAGE_PAINT_HELPERS_SOURCE,
  runLocalShortViewportBgCamouflageCheck,
  runMidnightMoonPixelChecks,
} from "./theme-decor-page-helpers.mjs";
import {
  PRELOAD_20FPS_RAF_THROTTLE_SCRIPT,
  PRELOAD_SKIP_SPLASH_SCRIPT,
  WAIT_TWO_FRAMES_EXPR,
  buildCollectCurtainSeamExpression,
  buildCollectViewportSampleExpression,
  buildSetupSeamPaintTestExpression,
} from "./theme-decor-probe.mjs";
import {
  runShoreDesktopNegativeChecks,
  runShoreWaveNegativeChecks,
} from "./theme-decor-seam-probe.mjs";

export async function runSingleSeamCondition(
  cdp,
  serverOrigin,
  { evalInPage, applyViewport, navigateTo, reloadPage, waitForRouteReady, applyScrollPosition },
  { label, theme = "forest", width, height, mobile, targetClientWidth, tallHero = false, onDocumentLoaded },
) {
  await applyViewport(cdp, { name: label, width, height, mobile });
  await navigateTo(cdp, `${serverOrigin}/`);
  await waitForRouteReady(cdp, ROUTE_MATRIX[0]);
  if (typeof onDocumentLoaded === "function") {
    await onDocumentLoaded(`${label}#initialNav`);
  }
  await evalInPage(
    cdp,
    `window.localStorage.setItem("wjh-theme", ${JSON.stringify(theme)}); document.cookie = "wjh_theme=${theme};path=/";`,
  );
  await reloadPage(cdp);
  await waitForRouteReady(cdp, ROUTE_MATRIX[0]);
  if (typeof onDocumentLoaded === "function") {
    await onDocumentLoaded(`${label}#reloadNav`);
  }
  if (typeof targetClientWidth === "number") {
    await applyViewport(cdp, { name: label, width, height, mobile, targetClientWidth });
  }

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

  evaluateCurtainSeamAlignment(seamSample, {
    expectedTheme: theme,
    expectedClientWidth: targetClientWidth,
    expectAnimations: theme !== "midnight",
  });
  return {
    label,
    theme,
    clientWidth: seamSample.clientWidth,
    heroScene: seamSample.heroScene,
    curtainScene: seamSample.curtainScene,
    innerHeight: seamSample.innerHeight,
    actHeroHeight: seamSample.actHeroHeight,
    pairCount: seamSample.pairs.length,
  };
}

export async function runSeamPaintPixelCheck(
  cdp,
  serverOrigin,
  { evalInPage, applyViewport, navigateTo, reloadPage, waitForRouteReady },
) {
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

/**
 * 专项检查 5：直接进入 `/blog/student` 的 ~20fps 低帧率自动降档端到端验证。
 * 在 `Page.navigate` 后立即轮询 `.theme-decor--global` 挂载并记录 `elapsedMs`，
 * 确保初始态 `hasStaticClass === false` 采样严格发生在 `3000ms + 2000ms = 5000ms` 探针窗口完成之前。
 */
/**
 * 纯校验函数：校验 ~20fps 自动降档首帧窗口（无条件要求 elapsedMs < maxInitialElapsedMs）与降档终态。
 */
export function assertLowFpsDowngradeResult({
  initial,
  downgraded,
  maxInitialElapsedMs = 4500,
} = {}) {
  assert.ok(
    typeof initial?.elapsedMs === "number" &&
      Number.isFinite(initial.elapsedMs) &&
      initial.elapsedMs >= 0 &&
      initial.elapsedMs < maxInitialElapsedMs,
    `20fps 自动降档初态采样超出探针窗口 (elapsedMs=${initial?.elapsedMs}ms, 上限 ${maxInitialElapsedMs}ms)，拒绝静默跳过初态断言`,
  );
  assert.equal(
    initial.hasStaticClass,
    false,
    `探针采样窗口完成前 (elapsedMs=${initial.elapsedMs}ms < ${maxInitialElapsedMs}ms) 不应提前挂上 .theme-decor--static`,
  );
  assert.ok(
    typeof initial.runningAnimations === "number" && initial.runningAnimations > 0,
    `20fps 节流采样前 (elapsedMs=${initial.elapsedMs}ms) .theme-decor 应有运行中的循环动画 (实测 ${initial.runningAnimations})`,
  );
  assert.ok(downgraded && typeof downgraded === "object", "缺少 20fps 自动降档终态采样结果");
  assert.equal(
    downgraded.hasStaticClass,
    true,
    "20fps 自动降档后 .theme-decor 必须挂上 .theme-decor--static",
  );
  assert.equal(
    downgraded.runningAnimations,
    0,
    `降档为 lite 后装饰子树不应仍有运行中动画 (实测 ${downgraded.runningAnimations})`,
  );
}

export async function runLowFpsAutoDowngradeCheck(
  cdp,
  serverOrigin,
  { evalInPage, applyViewport, navigateTo, reloadPage, waitForRouteReady },
) {
  await applyViewport(cdp, VIEWPORT_MATRIX[1]);
  await cdp.send("Network.clearBrowserCookies");
  await evalInPage(
    cdp,
    `localStorage.removeItem("wjh-theme"); document.cookie = "wjh_theme=forest;path=/";`,
  );

  const throttleScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: PRELOAD_20FPS_RAF_THROTTLE_SCRIPT,
  });
  let skipSplashScript;
  try {
    await navigateTo(cdp, `${serverOrigin}/blog/student`);

    // 导航完成后立即采集 .theme-decor--global 首帧挂载态，不等慢速 20fps waitForRouteReady 消耗采样窗口
    const initialState = await evalInPage(
      cdp,
      `new Promise((resolveInit, rejectInit) => {
        const deadline = performance.now() + 4000;
        const poll = () => {
          const root = document.querySelector(".theme-decor--global");
          if (root) {
            const running = root
              .getAnimations({ subtree: true })
              .filter((a) => a.playState === "running").length;
            resolveInit({
              elapsedMs: Math.round(performance.now()),
              hasStaticClass: root.classList.contains("theme-decor--static"),
              runningAnimations: running,
            });
            return;
          }
          if (performance.now() > deadline) {
            rejectInit(new Error("等待文章页 .theme-decor--global 初始挂载超时"));
            return;
          }
          setTimeout(poll, 15);
        };
        poll();
      })`,
      { awaitPromise: true, timeoutMs: 8000, step: "special5:initialMount" },
    );

    await waitForRouteReady(cdp, ROUTE_MATRIX[2]);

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
              elapsedMs: Math.round(performance.now()),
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
      { awaitPromise: true, timeoutMs: 12000, step: "special5:downgrade" },
    );

    assertLowFpsDowngradeResult({ initial: initialState, downgraded: downgradedState });
    assert.ok(
      downgradedState.visibleSurfaces.length > 0,
      "降档为 lite 后可见 surface 主体必须依然保留可见",
    );

    return {
      lowFpsAutoDowngrade: {
        initial: initialState,
        downgraded: downgradedState,
      },
      getSkipSplashScript: () => skipSplashScript,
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
}

export async function runLightboxAndOpacityChecks(
  cdp,
  { evalInPage, waitForRouteReady },
  { deliveredThemes, liteSceneOpacity },
) {
  const runLightboxOnce = async (stepName) => {
    const res = await evalInPage(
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
                scene: root.getAttribute("data-scene"),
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
      { awaitPromise: true, step: stepName },
    );
    assert.equal(res.beforeVisibility, "visible");
    assert.equal(res.hasHtmlClass, true);
    assert.equal(
      res.duringVisibility,
      "hidden",
      `${stepName}: 配图灯箱打开期间 .theme-decor 的 visibility 必须为 hidden`,
    );
    assert.equal(res.afterDialogPresent, false);
    assert.equal(res.afterHtmlClass, false);
    assert.equal(
      res.afterVisibility,
      "visible",
      `${stepName}: 配图灯箱关闭后 .theme-decor 的 visibility 必须恢复 visible`,
    );
    return res;
  };

  const lightboxCheck = await runLightboxOnce("special6:lightbox:forest");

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
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  assert.equal(reducedMotionState.runningAnimations, 0);
  assert.ok(
    lightboxCheck.normalSceneOpacity > 0 && lightboxCheck.normalSceneOpacity < 1,
    `森林主题 .theme-decor-scene 预期透明度 < 1 (实测 ${lightboxCheck.normalSceneOpacity})`,
  );
  assert.ok(
    Math.abs(lightboxCheck.normalSceneOpacity - reducedMotionState.sceneOpacity) < 1e-4 &&
      Math.abs(lightboxCheck.normalSceneOpacity - liteSceneOpacity) < 1e-4,
    `正常 (${lightboxCheck.normalSceneOpacity})、减动 (${reducedMotionState.sceneOpacity})、lite (${liteSceneOpacity}) 三态内层计算透明度不一致`,
  );

  let shoreLightboxCheck = null;
  if (deliveredThemes.includes("shore")) {
    const switchShore = await cdp.send(
      "Runtime.evaluate",
      {
        expression: buildThemeSwitchExpression("shore"),
        awaitPromise: true,
        returnByValue: true,
      },
      10000,
    );
    assertThemeSwitched(switchShore, "shore", "/blog/student");
    await waitForRouteReady(cdp, ROUTE_MATRIX[2]);
    shoreLightboxCheck = await runLightboxOnce("special6:lightbox:shore");
    assert.equal(shoreLightboxCheck.scene, "shore");
  }

  return {
    ...lightboxCheck,
    shoreLightbox: shoreLightboxCheck,
    reducedMotionSceneOpacity: reducedMotionState.sceneOpacity,
    liteSceneOpacity,
  };
}

export async function runS3ViewportAndGullsChecks(
  cdp,
  serverOrigin,
  { evalInPage, applyViewport, navigateTo, reloadPage, waitForRouteReady },
  deliveredThemes,
) {
  let wideShortAndConcentricCheck = null;
  if (deliveredThemes.includes("midnight") && deliveredThemes.includes("shore")) {
    await applyViewport(cdp, {
      name: "1440x900_cw",
      width: 1440,
      height: 900,
      mobile: false,
      targetClientWidth: 1440,
    });
    await navigateTo(cdp, `${serverOrigin}/blog`);
    await evalInPage(
      cdp,
      `window.localStorage.setItem("wjh-theme", "midnight"); document.cookie = "wjh_theme=midnight;path=/";`,
    );
    await reloadPage(cdp);
    await waitForRouteReady(cdp, ROUTE_MATRIX[1]);

    const readMoonAndSunState = () =>
      evalInPage(
        cdp,
        `(() => {
          const rectOf = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return {
              display: cs.display,
              visibility: cs.visibility,
              left: r.left,
              top: r.top,
              right: r.right,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
              cx: r.left + r.width / 2,
              cy: r.top + r.height / 2,
            };
          };
          return {
            clientWidth: document.documentElement.clientWidth,
            innerHeight: window.innerHeight,
            moon: rectOf('[data-decor-part="midnight-moon"]'),
            moonKind: document.querySelector('[data-decor-part="midnight-moon"]')?.getAttribute("data-decor-kind") ?? null,
            moonCore: rectOf('[data-decor-part="midnight-moon-core"]'),
            horizon: rectOf('[data-decor-part="midnight-horizon"]'),
            starCount: document.querySelectorAll('[data-decor-part^="midnight-star-"]').length,
            sun: rectOf('[data-decor-part="shore-sun"]'),
            sunCore: rectOf('[data-decor-part="shore-sun-core"]'),
            gulls: rectOf('[data-decor-part="shore-gulls"]'),
            palm: rectOf('[data-decor-part="shore-palm"]'),
            umbrella: rectOf('[data-decor-part="shore-umbrella"]'),
            waves: rectOf('[data-decor-part="shore-waves"]'),
            glintCount: document.querySelectorAll('[data-decor-part^="shore-glint-"]').length,
          };
        })()`,
      );

    const midnightTall = await readMoonAndSunState();
    const tallGutter = Math.max(0, Math.floor((midnightTall.clientWidth - 1200) / 2 - 16));
    assert.ok(midnightTall.moon && midnightTall.moonKind === "accent", "1440×900 星夜应挂载 accent 圆月 midnight-moon");
    assert.ok(
      Math.abs(midnightTall.moon.width - 56) < 0.5 &&
        Math.abs(midnightTall.moon.height - 56) < 0.5 &&
        midnightTall.moon.left >= midnightTall.clientWidth - tallGutter - 0.5 &&
        midnightTall.moon.right <= midnightTall.clientWidth + 0.5,
      `1440×900 星夜圆月应为 56×56 且完整落在右侧 gutter 内: ${JSON.stringify(midnightTall.moon)}`,
    );
    assert.equal(midnightTall.moonCore, null, "旧零件 midnight-moon-core 已移除");
    assert.ok(
      midnightTall.horizon?.display === "block" &&
        midnightTall.horizon.visibility === "visible" &&
        Math.abs(midnightTall.horizon.width - midnightTall.clientWidth) < 0.5 &&
        Math.abs(midnightTall.horizon.bottom - midnightTall.innerHeight) < 0.5,
      `1440×900 星夜底部地平线 midnight-horizon 必须全宽贴底可见: ${JSON.stringify(midnightTall.horizon)}`,
    );
    assert.equal(midnightTall.starCount, 10);
    midnightTall.moonPixels = await runMidnightMoonPixelChecks(cdp, {
      evalInPage,
      moonRect: midnightTall.moon,
      decodePngRgba,
      readPngRgbAt,
    });

    const midnightVars = loadThemeVars().midnight;
    const horizonBgNoOrb = pageBackgroundsAt(midnightVars, 50, 100)[2];
    const camouflageRgb = horizonBgNoOrb.map((v) => Math.round(v));
    const camAfter = compositeGroup(horizonBgNoOrb, [{ rgb: camouflageRgb, alpha: 0.7 }], numberOf(midnightVars, "decor-opacity"));
    const camDrgb = Math.hypot(camAfter[0] - horizonBgNoOrb[0], camAfter[1] - horizonBgNoOrb[1], camAfter[2] - horizonBgNoOrb[2]);
    assert.ok(camDrgb < 24, `星夜底边中点伪装色 rgb(${camouflageRgb.join(",")}) 自身 dRGB (${camDrgb.toFixed(2)}) 必须 < 24`);

    // 真实浏览器防假通过反例：通过 @media 覆盖近山透明度为 0、填充色改为底边中点底色，或以 clip-path: inset(50%) 完全裁掉近山路径，门禁均必须拦截
    for (const [negName, cssRule] of [
      ["mq-zero-horizon", '@media (min-width: 900px) { [data-decor-part="midnight-horizon"] .decor-fill-2 { fill-opacity: 0; } }'],
      ["mq-bgcolor-horizon", `@media (min-width: 900px) { [data-decor-part="midnight-horizon"] .decor-fill-2 { fill: rgb(${camouflageRgb.join(", ")}); } }`],
      ["clipped-horizon-path", '[data-decor-part="midnight-horizon"] path.decor-fill-2 { clip-path: inset(50%) !important; }'],
    ]) {
      const negSample = await evalInPage(
        cdp,
        `(() => {
          const style = document.createElement("style");
          style.textContent = ${JSON.stringify(cssRule)};
          document.head.appendChild(style);
          try {
            return ${buildCollectViewportSampleExpression({ label: `1440x900 / midnight / /blog#${negName}`, route: "/blog", theme: "midnight" })};
          } finally {
            style.remove();
          }
        })()`,
      );
      assert.throws(
        () => evaluateViewportSample(negSample, { deliveredThemes }),
        /midnight-horizon.*decor-2.*dRGB=.*< 24/,
        `当 @media 规则注入 (${negName}) 使星夜地平线近山失去可辨识度时，真实浏览器门禁必须报错拦截`,
      );
    }
    midnightTall.mediaQueryZeroHorizonOpacityDetectedAsFailure = true;
    midnightTall.mediaQueryBgColorHorizonDetectedAsFailure = true;
    midnightTall.clippedHorizonPathDetectedAsFailure = true;

    // 真实浏览器防假通过反例：运行时移除 midnight-horizon 近山 <path> 的 decor-fill-2 类名（仅剩远山通道 1），必选通道契约必须拦截
    const missingHorizonFillClassSample = await evalInPage(
      cdp,
      `(() => {
        const nearPath = document.querySelector('[data-decor-part="midnight-horizon"] path.decor-fill-2');
        if (!nearPath) throw new Error("midnight-horizon 缺少 path.decor-fill-2");
        nearPath.classList.remove("decor-fill-2");
        try {
          return ${buildCollectViewportSampleExpression({ label: "1440x900 / midnight / /blog#missing-horizon-fill", route: "/blog", theme: "midnight" })};
        } finally {
          nearPath.classList.add("decor-fill-2");
        }
      })()`,
    );
    assert.throws(
      () => evaluateViewportSample(missingHorizonFillClassSample, { deliveredThemes }),
      /midnight-horizon.*缺失必选着色通道 decor-2/,
      "当 midnight-horizon 近山 <path> 运行时丢失 decor-fill-2 类名（仅剩远山通道 1）时，门禁必须报错拦截",
    );
    midnightTall.missingHorizonChannel2ClassDetectedAsFailure = true;

    await applyViewport(cdp, { name: "1440x500_cw", width: 1440, height: 500, mobile: false, targetClientWidth: 1440 });
    const midnightShort = await readMoonAndSunState();
    assert.ok(
      midnightShort.moon?.display === "block" &&
        midnightShort.moon.visibility === "visible" &&
        Math.abs(midnightShort.moon.top - 84) < 0.5 &&
        Math.abs(midnightShort.moon.right - (midnightShort.clientWidth - 6)) < 0.5 &&
        Math.abs(midnightShort.moon.width - 56) < 0.5 &&
        Math.abs(midnightShort.moon.height - 56) < 0.5,
      `1440×500 星夜圆月应继续固定在右上角 56×56: ${JSON.stringify(midnightShort.moon)}`,
    );
    assert.equal(midnightShort.moonCore, null);
    assert.ok(
      midnightShort.horizon?.display === "block" &&
        midnightShort.horizon.visibility === "visible" &&
        Math.abs(midnightShort.horizon.bottom - midnightShort.innerHeight) < 0.5 &&
        Math.abs(midnightShort.horizon.width - midnightShort.clientWidth) < 0.5,
      `1440×500 星夜地平线应保持贴底全宽可见: ${JSON.stringify(midnightShort.horizon)}`,
    );
    assert.equal(midnightShort.starCount, 10, "1440×500 宽矮视口下左右留白星点应保留");
    midnightShort.localShortSpotCamouflageDetectedAsFailure = await runLocalShortViewportBgCamouflageCheck(cdp, {
      evalInPage,
      buildCollectViewportSampleExpression,
      evaluateViewportSample,
      regions: DECOR_REGIONS.midnight,
      decodePngRgba,
      readPngRgbAt,
      deliveredThemes,
    });

    const switchToShore = await cdp.send(
      "Runtime.evaluate",
      { expression: buildThemeSwitchExpression("shore"), awaitPromise: true, returnByValue: true },
      10000,
    );
    assertThemeSwitched(switchToShore, "shore", "/blog");
    await waitForRouteReady(cdp, ROUTE_MATRIX[1]);

    const shoreShort = await readMoonAndSunState();
    assert.equal(shoreShort.sun?.display, "none", "1440×500 海滩 shore-sun 应隐藏");
    assert.equal(shoreShort.gulls?.display, "none", "1440×500 海滩 shore-gulls 应隐藏");
    assert.equal(shoreShort.sunCore, null, "1440×500 海滩 shore-sun-core 必须卸载");
    assert.equal(shoreShort.glintCount, 4, "1440×500 宽矮视口下海滩竖带浪尖高光应保留");

    await applyViewport(cdp, { name: "1440x900_cw", width: 1440, height: 900, mobile: false, targetClientWidth: 1440 });
    const shoreTall = await readMoonAndSunState();
    assert.ok(shoreTall.sun && shoreTall.sunCore, "1440×900 海滩应同时挂载太阳与同心光芯");
    assert.ok(
      Math.abs(shoreTall.sun.cx - shoreTall.sunCore.cx) < 0.5 && Math.abs(shoreTall.sun.cy - shoreTall.sunCore.cy) < 0.5,
      `1440×900 海滩太阳与光芯不同心: sun=(${shoreTall.sun.cx},${shoreTall.sun.cy}) core=(${shoreTall.sunCore.cx},${shoreTall.sunCore.cy})`,
    );
    assert.equal(shoreTall.gulls?.display, "block");
    assert.ok(
      shoreTall.palm && shoreTall.palm.display === "block" && shoreTall.palm.visibility === "visible" && shoreTall.palm.width > 0 && shoreTall.palm.height > 0,
      `1440×900 海滩右下棕榈树 shore-palm 必须可见且尺寸有效: ${JSON.stringify(shoreTall.palm)}`,
    );

    const desktopNegFlags = await runShoreDesktopNegativeChecks(cdp, { evalInPage, buildCollectViewportSampleExpression, deliveredThemes });
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    const reducedShoreSample = await evalInPage(
      cdp,
      buildCollectViewportSampleExpression({ label: "1440x900 / shore / /blog#reduced-motion-sun", route: "/blog", theme: "shore" }),
    );
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
    evaluateViewportSample(reducedShoreSample, { deliveredThemes });
    Object.assign(shoreTall, desktopNegFlags);

    wideShortAndConcentricCheck = { midnightTall, midnightShort, shoreShort, shoreTall };
  }

  let shoreGullsScrollAt430 = null;
  if (deliveredThemes.includes("shore")) {
    await applyViewport(cdp, { name: "430x932", width: 430, height: 932, mobile: true });
    await evalInPage(
      cdp,
      `window.localStorage.setItem("wjh-theme", "shore"); document.cookie = "wjh_theme=shore;path=/";`,
    );
    await navigateTo(cdp, `${serverOrigin}/blog/student`);
    await reloadPage(cdp);
    await waitForRouteReady(cdp, ROUTE_MATRIX[2]);

    shoreGullsScrollAt430 = await evalInPage(
      cdp,
      `(() => {
        ${PAGE_GEOMETRY_HELPERS_SOURCE}
        ${PAGE_PAINT_HELPERS_SOURCE}
        const gulls = document.querySelector('[data-decor-part="shore-gulls"]');
        const blockquote = document.querySelector(".note-body blockquote");
        if (!gulls || !blockquote) {
          throw new Error("430x932 /blog/student 缺少 shore-gulls 或引用块");
        }
        const gRect = gulls.getBoundingClientRect();
        const bqRect = blockquote.getBoundingClientRect();
        const measureGullsOverlapHit = () => {
          const gCur = gulls.getBoundingClientRect();
          const bqCur = blockquote.getBoundingClientRect();
          const oLeft = Math.max(gCur.left, bqCur.left);
          const oRight = Math.min(gCur.right, bqCur.right);
          const oTop = Math.max(gCur.top, bqCur.top);
          const oBottom = Math.min(gCur.bottom, bqCur.bottom);
          const gullRoot = gulls.closest(".theme-decor") || gulls;
          const overlapBox =
            oRight > oLeft && oBottom > oTop
              ? { left: oLeft, top: oTop, right: oRight, bottom: oBottom, width: oRight - oLeft, height: oBottom - oTop }
              : null;
          const strokePt = overlapBox ? findVisiblePaintedStrokePointInPart(gulls, gullRoot, overlapBox) : null;
          const probeX = strokePt ? strokePt.x : (gCur.left + gCur.right) / 2;
          const probeY = strokePt ? strokePt.y : (gCur.top + gCur.bottom) / 2;
          const hit = document.elementFromPoint(probeX, probeY);
          const stackHitsDecor = document
            .elementsFromPoint(probeX, probeY)
            .some((el) => Boolean(el.closest(".theme-decor")));
          return {
            gullsRect: toPlainRect(gCur),
            blockquoteRect: toPlainRect(bqCur),
            overlapRect: overlapBox || { left: oLeft, top: oTop, right: oRight, bottom: oBottom, width: 0, height: 0 },
            probePoint: { x: probeX, y: probeY },
            hitTag: hit ? hit.tagName.toLowerCase() : null,
            hitInsideDecor: !hit || Boolean(hit.closest(".theme-decor")) || stackHitsDecor,
            hitInsideBlockquote: Boolean(hit && hit.closest("blockquote")),
            gullsHasPaintedStroke: Boolean(strokePt),
          };
        };
        const beforeScroll = measureGullsOverlapHit();
        const targetY = (gRect.top + gRect.bottom) / 2;
        const curBqCenter = (bqRect.top + bqRect.bottom) / 2;
        window.scrollTo(0, Math.max(0, window.scrollY + (curBqCenter - targetY)));
        return ${WAIT_TWO_FRAMES_EXPR}.then(() => {
          const afterScroll = measureGullsOverlapHit();
          const style = document.createElement("style");
          style.textContent = '[data-decor-part="shore-gulls"] path { stroke-dasharray: 0 10000 !important; stroke-linecap: butt !important; }';
          document.head.appendChild(style);
          return ${WAIT_TWO_FRAMES_EXPR}.then(() => {
            const zeroDashOverlap = measureGullsOverlapHit();
            const zeroDashSample = ${buildCollectViewportSampleExpression({
              label: "430x932 / shore / /blog/student#zero-dash-gulls",
              route: "/blog/student",
              theme: "shore",
            })};
            style.textContent = '[data-decor-part="shore-gulls"] path { pointer-events: visibleStroke !important; }';
            return ${WAIT_TWO_FRAMES_EXPR}.then(() => {
              try {
                return {
                  beforeScroll,
                  afterScroll,
                  zeroDashOverlap,
                  zeroDashSample,
                  strokePointerOverlap: measureGullsOverlapHit(),
                };
              } finally {
                style.remove();
              }
            });
          });
        });
      })()`,
      { awaitPromise: true, step: "special7:shoreGulls430" },
    );

    assert.throws(
      () => assertShoreGullsScrollCheck(shoreGullsScrollAt430.beforeScroll),
      /交叠区|引用块|描边/,
      "引用块未滚入左上海鸥交叠区时必须判定失败",
    );
    assert.throws(
      () => assertShoreGullsScrollCheck(shoreGullsScrollAt430.zeroDashOverlap),
      /海鸥描边未实际绘制/,
      "430×932 海鸥通过 stroke-dasharray 消除描边时，穿透专项必须拦截",
    );
    assert.throws(
      () => assertShoreGullsScrollCheck(shoreGullsScrollAt430.strokePointerOverlap),
      /不得命中装饰层/,
      "430×932 仅对海鸥描边开启 pointer-events: visibleStroke 时，同一点命中检测必须拦截",
    );
    assert.throws(
      () => evaluateViewportSample(shoreGullsScrollAt430.zeroDashSample, { deliveredThemes }),
      /shore-gulls.*decor-4.*dRGB=0\.00 < 24/,
      "430×932 海鸥通过 stroke-dasharray 消除描边时，主矩阵可辨识度门禁必须拒绝 decor-4",
    );
    assertShoreGullsScrollCheck(shoreGullsScrollAt430.afterScroll);
    shoreGullsScrollAt430 = {
      ...shoreGullsScrollAt430.afterScroll,
      unscrolledNonOverlapDetectedAsFailure: true,
      zeroDashGullsDetectedAsFailureAt430: true,
      strokePointerInterceptDetectedAsFailureAt430: true,
    };

    const gullsSample = await evalInPage(
      cdp,
      buildCollectViewportSampleExpression({
        label: "430x932 / shore / /blog/student#gulls-over-blockquote",
        route: "/blog/student",
        theme: "shore",
      }),
    );
    evaluateViewportSample(gullsSample, { deliveredThemes });

    const waveCheckFlags = await runShoreWaveNegativeChecks(cdp, {
      evalInPage,
      buildCollectViewportSampleExpression,
      deliveredThemes,
    });
    Object.assign(shoreGullsScrollAt430, waveCheckFlags);
  }

  return { wideShortAndConcentricCheck, shoreGullsScrollAt430 };
}

export function assertShoreGullsScrollCheck(result) {
  assert.ok(result && result.gullsRect && result.blockquoteRect, "缺少 430×932 海鸥或引用块采样结果");
  const { gullsRect: g, blockquoteRect: bq } = result;
  assert.ok(
    g.top >= 64 && g.width > 0 && g.height > 0,
    `430×932 海滩左上海鸥位置或尺寸异常: ${JSON.stringify(g)}`,
  );
  const overlapLeft = Math.max(g.left, bq.left);
  const overlapRight = Math.min(g.right, bq.right);
  const overlapTop = Math.max(g.top, bq.top);
  const overlapBottom = Math.min(g.bottom, bq.bottom);
  assert.ok(
    overlapRight - overlapLeft > 2 && overlapBottom - overlapTop > 2,
    `430×932 滚动后引用块未与左上海鸥产生有效交叠区: gulls=${JSON.stringify(g)}, blockquote=${JSON.stringify(bq)}`,
  );
  assert.equal(
    result.hitInsideDecor,
    false,
    "430×932 正文滚过左上海鸥时交叠区 elementFromPoint 不得命中装饰层",
  );
  assert.equal(
    result.hitInsideBlockquote,
    true,
    `430×932 左上海鸥与引用块交叠区命中元素必须属于引用块（实测 hitTag=${result.hitTag}）`,
  );
  assert.equal(
    result.gullsHasPaintedStroke,
    true,
    "430×932 左上海鸥描边未实际绘制（gullsHasPaintedStroke !== true），不得将无描边空框视为穿透通过",
  );
}
