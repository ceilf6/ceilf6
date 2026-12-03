/**
 * 首页首幕（.theme-decor--hero）与窗帘（.theme-decor--curtain）交界对齐、
 * clip-path 像素裁剪定位，以及 1920×1080 首张 README 卡片标题对齐的浏览器探针表达式。
 */
import assert from "node:assert/strict";
import { computeAnimationSampleTimes, evaluateViewportSample } from "./theme-decor-geometry.mjs";
import { decodePngRgba, readPngRgbAt } from "./theme-decor-png.mjs";
import { PAGE_GEOMETRY_HELPERS_SOURCE, WAIT_TWO_FRAMES_EXPR } from "./theme-decor-page-helpers.mjs";

/** 构建窗帘交界处首幕与窗帘两份 surface 图元动画同步及包围盒对齐采样表达式。 */
export function buildCollectCurtainSeamExpression({ label, tallHero = false }) {
  return `(() => {
    ${PAGE_GEOMETRY_HELPERS_SOURCE}

    const heroRoot = document.querySelector(".theme-decor--hero");
    const curtainRoot = document.querySelector(".theme-decor--curtain");
    if (!heroRoot || !curtainRoot) {
      throw new Error("首页缺少 .theme-decor--hero 或 .theme-decor--curtain");
    }
    const hasStaticDecor =
      heroRoot.classList.contains("theme-decor--static") ||
      curtainRoot.classList.contains("theme-decor--static");

    const heroSurfaces = [...heroRoot.querySelectorAll('[data-decor-kind="surface"]')];
    const curtainSurfaces = [...curtainRoot.querySelectorAll('[data-decor-kind="surface"]')];
    if (heroSurfaces.length !== curtainSurfaces.length) {
      throw new Error(
        "首幕与窗帘 surface 图元总数不一致: " + heroSurfaces.length + " vs " + curtainSurfaces.length,
      );
    }

    const records = [];
    for (const hPart of heroSurfaces) {
      const partName = hPart.getAttribute("data-decor-part");
      const cPart = curtainRoot.querySelector('[data-decor-part="' + CSS.escape(partName) + '"]');
      if (!cPart) {
        throw new Error("窗帘层缺少同名 surface 图元: " + partName);
      }
      const hAnims = getInfiniteAnims(hPart);
      const cAnims = getInfiniteAnims(cPart);
      if (hAnims.length !== cAnims.length) {
        throw new Error("首幕与窗帘动画数量不一致 (" + partName + "): " + hAnims.length + " vs " + cAnims.length);
      }
      const animMeta = hAnims.map((ha, idx) => {
        const ca = cAnims[idx];
        const ht = ha.effect.getTiming();
        const ct = ca.effect.getTiming();
        return {
          ha,
          ca,
          meta: {
            name: ha.animationName || String(idx),
            hero: {
              startTime: ha.startTime === null ? null : Number(ha.startTime),
              duration: Number(ht.duration),
              delay: Number(ht.delay) || 0,
              direction: ht.direction || "normal",
            },
            curtain: {
              startTime: ca.startTime === null ? null : Number(ca.startTime),
              duration: Number(ct.duration),
              delay: Number(ct.delay) || 0,
              direction: ct.direction || "normal",
            },
          },
        };
      });
      records.push({ partName, hPart, cPart, animMeta });
    }

    const now = Number(document.timeline.currentTime);
    for (const rec of records) {
      for (const item of rec.animMeta) {
        const hStart = item.meta.hero.startTime ?? 0;
        const cStart = item.meta.curtain.startTime ?? 0;
        item.ha.pause();
        item.ca.pause();
        item.ha.currentTime = now - hStart;
        item.ca.currentTime = now - cStart;
      }
    }

    const pairs = records.map((rec) => {
      const hTargets = rec.animMeta.map((x) => x.ha.effect?.target).filter(Boolean);
      const cTargets = rec.animMeta.map((x) => x.ca.effect?.target).filter(Boolean);
      const heroRect = unionRects([rec.hPart.getBoundingClientRect(), ...hTargets.map((t) => t.getBoundingClientRect())]);
      const curtainRect = unionRects([rec.cPart.getBoundingClientRect(), ...cTargets.map((t) => t.getBoundingClientRect())]);
      return {
        part: rec.partName,
        isBand: rec.hPart.classList.contains("decor-band") || rec.partName.endsWith("-band"),
        heroRect,
        curtainRect,
        animations: rec.animMeta.map((x) => x.meta),
      };
    });

    const seamClientWidth = document.documentElement.clientWidth;
    const actHeroHeight = document.querySelector(".act-hero")?.getBoundingClientRect().height ?? 0;

    window.scrollTo(0, document.documentElement.scrollHeight);
    const heroBand = heroRoot.querySelector(".decor-band");
    const curtainBand = curtainRoot.querySelector(".decor-band");
    const bottomScrollBands =
      heroBand && curtainBand
        ? {
            innerHeight: window.innerHeight,
            heroBandBottom: heroBand.getBoundingClientRect().bottom,
            curtainBandBottom: curtainBand.getBoundingClientRect().bottom,
          }
        : undefined;

    document.getElementById("__decor-tall-hero-test")?.remove();

    return {
      label: ${JSON.stringify(label)},
      documentTheme: document.documentElement.dataset.theme || "midnight",
      heroScene: heroRoot.getAttribute("data-scene"),
      curtainScene: curtainRoot.getAttribute("data-scene"),
      clientWidth: seamClientWidth,
      innerHeight: window.innerHeight,
      actHeroHeight,
      expectTallHero: ${JSON.stringify(tallHero)},
      hasStaticDecor,
      pairs,
      bottomScrollBands,
    };
  })()`;
}

/** 构建窗帘交界像素裁剪测试定位与异色纯色填充注入表达式。 */
export function buildSetupSeamPaintTestExpression() {
  return `(() => {
    const now = Number(document.timeline.currentTime);
    for (const anim of document.querySelectorAll(".theme-decor")) {
      for (const a of anim.getAnimations({ subtree: true })) {
        if (a.effect?.getTiming?.().iterations === Infinity) {
          const st = a.startTime === null ? 0 : Number(a.startTime);
          a.pause();
          a.currentTime = now - st;
        }
      }
    }

    const heroRoot = document.querySelector(".theme-decor--hero");
    const candidates = [
      heroRoot?.querySelector('[data-decor-part="forest-fern"]'),
      heroRoot?.querySelector(".decor-corner--left"),
      heroRoot?.querySelector(".decor-band"),
    ].filter(Boolean);

    const dy = 5;
    let chosen = null;

    for (const partEl of candidates) {
      const partName = partEl.getAttribute("data-decor-part");
      const rect = partEl.getBoundingClientRect();
      if (rect.width <= 4 || rect.height <= dy * 3) continue;
      const midY = Math.round(rect.top + rect.height / 2);
      const svg = partEl.tagName.toLowerCase() === "svg" ? partEl : partEl.querySelector("svg");
      if (!svg || typeof svg.createSVGPoint !== "function") continue;
      const paths = [...svg.querySelectorAll("path, circle, rect, polygon")].filter(
        (p) => typeof p.isPointInFill === "function" && getComputedStyle(p).fill !== "none",
      );

      const pt = svg.createSVGPoint();
      const isFilledAt = (screenX, screenY) => {
        for (const p of paths) {
          const ctm = p.getScreenCTM();
          if (!ctm) continue;
          pt.x = screenX;
          pt.y = screenY;
          const local = pt.matrixTransform(ctm.inverse());
          if (p.isPointInFill(local)) return true;
        }
        return false;
      };

      for (let yOffset = 0; yOffset <= Math.floor(rect.height / 2) - dy - 2; yOffset += 2) {
        for (const sign of [0, 1, -1]) {
          if (yOffset === 0 && sign !== 0) continue;
          const y = midY + sign * yOffset;
          for (let x = Math.ceil(rect.left) + 2; x <= Math.floor(rect.right) - 2; x += 1) {
            if (
              isFilledAt(x, y - dy) &&
              isFilledAt(x, y - 2) &&
              isFilledAt(x, y + 2) &&
              isFilledAt(x, y + dy)
            ) {
              chosen = { partName, sampleX: x, targetSeamY: y, dy, midY };
              break;
            }
          }
          if (chosen) break;
        }
        if (chosen) break;
      }
      if (chosen) break;
    }

    if (!chosen) {
      throw new Error("未能在可见左下主体或底边带中找到填充路径覆盖列");
    }

    const curtain = document.querySelector(".acts-curtain");
    const curTop = curtain.getBoundingClientRect().top;
    window.scrollTo(0, Math.max(0, window.scrollY + (curTop - chosen.targetSeamY)));

    const style = document.createElement("style");
    style.id = "__decor-seam-paint-test";
    const esc = CSS.escape(chosen.partName);
    style.textContent = [
      ".theme-decor--hero .theme-decor-scene, .theme-decor--curtain .theme-decor-scene { opacity: 1 !important; }",
      ".theme-decor--hero [data-decor-part=\\"" + esc + "\\"], .theme-decor--hero [data-decor-part=\\"" + esc + "\\"] * { fill: rgb(255, 0, 0) !important; fill-opacity: 1 !important; stroke: none !important; }",
      ".theme-decor--curtain [data-decor-part=\\"" + esc + "\\"], .theme-decor--curtain [data-decor-part=\\"" + esc + "\\"] * { fill: rgb(0, 220, 0) !important; fill-opacity: 1 !important; stroke: none !important; }",
    ].join("\\n");
    document.head.appendChild(style);

    return new Promise((r) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const actualCurtainTop = curtain.getBoundingClientRect().top;
          r({
            ...chosen,
            curtainTop: actualCurtainTop,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
          });
        }),
      ),
    );
  })()`;
}

/**
 * 构建 1920×1080 首页首张 README 卡片标题与首幕亮点垂直中心对齐表达式：
 * 若首次对齐后偏差仍 > 1.5px，则按残差再微调滚动重试一次后返回实测坐标。
 */
export function buildReadmeCardTitleAlignExpression() {
  return `new Promise((resolveAlign, rejectAlign) => {
    const heroAccent = document.querySelector('.theme-decor--hero [data-decor-kind="accent"]');
    const firstCardSvgText = document.querySelector('.readme-card.is-loaded svg text');
    if (!heroAccent || !firstCardSvgText) {
      rejectAlign(new Error('1920x1080 缺少首幕亮点或已加载 README 卡片 SVG <text>'));
      return;
    }
    const waitFrames = (cb) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          cb();
        }
      };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 80);
    };
    const accentRect = heroAccent.getBoundingClientRect();
    const targetY = accentRect.top + accentRect.height / 2;
    const textRect = firstCardSvgText.getBoundingClientRect();
    const textCenterY = textRect.top + textRect.height / 2;
    window.scrollTo(0, Math.max(0, window.scrollY + (textCenterY - targetY)));

    const actCards = document.querySelector('.act-cards');
    const deadline = performance.now() + 5000;
    const poll = () => {
      const cs = actCards ? getComputedStyle(actCards) : null;
      if (!cs || (parseFloat(cs.opacity) >= 0.99 && cs.transform === 'none')) {
        const adjustOnce = (retriesLeft) => {
          const curRect = firstCardSvgText.getBoundingClientRect();
          const curCenterY = curRect.top + curRect.height / 2;
          if (Math.abs(curCenterY - targetY) > 1.5 && retriesLeft > 0) {
            window.scrollTo(0, Math.max(0, window.scrollY + (curCenterY - targetY)));
            waitFrames(() => adjustOnce(retriesLeft - 1));
            return;
          }
          resolveAlign({
            targetY,
            settledTextCenterY: curCenterY,
            settledTextLeft: curRect.left,
            curtainTop: document.querySelector('.acts-curtain').getBoundingClientRect().top,
          });
        };
        adjustOnce(2);
        return;
      }
      if (performance.now() > deadline) {
        rejectAlign(new Error('等待 .act-cards 入场动画完成超时'));
        return;
      }
      setTimeout(poll, 40);
    };
    poll();
  })`;
}

/**
 * 隔离单层海浪（远景 / 近景）并在四个动画相位截取底边真实像素条，
 * 验证经 CSS clip-path / overflow / transform 合成后的实际绘制像素全宽连续无断档。
 */
export async function runShoreWaveIsolatedPixelCheck(cdp, { evalInPage }, extraCss = "") {
  for (const [layerClass, otherClass] of [
    ["decor-wave--far", "decor-wave--near"],
    ["decor-wave--near", "decor-wave--far"],
  ]) {
    const setupInfo = await evalInPage(
      cdp,
      `(() => {
        let style = document.getElementById("__decor-wave-isolated-px");
        if (!style) {
          style = document.createElement("style");
          style.id = "__decor-wave-isolated-px";
          document.head.appendChild(style);
        }
        style.textContent = [
          "html { background: rgb(0, 0, 0) !important; background-image: none !important; }",
          "body { background: transparent !important; background-image: none !important; }",
          "body::before, body::after { display: none !important; }",
          "#root > *:not(.theme-decor) { visibility: hidden !important; }",
          ".theme-decor, .theme-decor-scene { opacity: 1 !important; }",
          '.theme-decor [data-decor-part]:not([data-decor-part="shore-waves"]) { visibility: hidden !important; }',
          '[data-decor-part="shore-waves"] svg.${otherClass} { visibility: hidden !important; }',
          '[data-decor-part="shore-waves"] svg.${layerClass} path { fill: rgb(0, 220, 0) !important; fill-opacity: 1 !important; }',
          ${JSON.stringify(extraCss)},
        ].join("\\n");
        return ${WAIT_TWO_FRAMES_EXPR}.then(() => {
          const band = document.querySelector('.theme-decor--global [data-decor-part="shore-waves"]');
          const svg = band && band.querySelector('svg.${layerClass}');
          if (!band || !svg) throw new Error('缺少 shore-waves 或 svg.${layerClass}');
          const svgAps = String(getComputedStyle(svg).animationPlayState || "");
          const cssPaused = svgAps.split(",").some((s) => s.trim() === "paused");
          const anims = cssPaused
            ? []
            : svg
                .getAnimations()
                .filter((a) => a.effect?.getTiming?.().iterations === Infinity && a.playState === "running");
          const timing = anims[0] ? anims[0].effect.getTiming() : null;
          for (const a of anims) a.pause();
          const bandRect = band.getBoundingClientRect();
          return {
            animCount: anims.length,
            duration: timing ? Number(timing.duration) || 0 : 0,
            delay: timing ? Number(timing.delay) || 0 : 0,
            direction: timing ? timing.direction || "normal" : "normal",
            clientWidth: document.documentElement.clientWidth,
            innerWidth: window.innerWidth,
            bandTop: bandRect.top,
            bandHeight: bandRect.height,
          };
        });
      })()`,
      { awaitPromise: true },
    );

    try {
      assert.ok(
        setupInfo.animCount > 0 && setupInfo.duration > 0,
        `shore-waves 隔离层 (${layerClass}) 在正常动效模式下缺少循环位移动画`,
      );
      const sampleTimes = computeAnimationSampleTimes({
        duration: setupInfo.duration,
        delay: setupInfo.delay,
        direction: setupInfo.direction,
      });
      const fullPeriodMs =
        setupInfo.direction === "alternate" || setupInfo.direction === "alternate-reverse"
          ? setupInfo.duration * 2
          : setupInfo.duration;
      const wrapTime = sampleTimes[0] + fullPeriodMs * 0.9999;
      const profileYFracs = [0.18, 0.26, 0.34, 0.42, 0.5, 0.58, 0.66, 0.74, 0.82];
      const sampleWaveMask = (pngImg, dprScale, contentRightPx) => {
        const mask = [];
        for (const yf of profileYFracs) {
          const row = Math.min(
            pngImg.height - 1,
            Math.max(0, Math.round((setupInfo.bandTop + setupInfo.bandHeight * yf) * dprScale)),
          );
          for (let x = dprScale * 2; x < contentRightPx - dprScale * 2; x += dprScale * 3) {
            const [, g] = readPngRgbAt(pngImg, x, row);
            mask.push(g >= 100);
          }
        }
        return mask;
      };
      const phaseLefts = [];
      let startBox = null;
      let startWaveMask = null;
      for (const st of sampleTimes) {
        const curBox = await evalInPage(
          cdp,
          `(() => {
            const svg = document.querySelector('.theme-decor--global [data-decor-part="shore-waves"] svg.${layerClass}');
            for (const a of svg.getAnimations()) {
              if (a.effect?.getTiming?.().iterations === Infinity) {
                a.pause();
                a.currentTime = ${st};
              }
            }
            return ${WAIT_TWO_FRAMES_EXPR}.then(() => {
              const r = svg.getBoundingClientRect();
              return { left: r.left, width: r.width };
            });
          })()`,
          { awaitPromise: true },
        );
        if (!startBox) startBox = curBox;
        phaseLefts.push(curBox.left);
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, 15000);
        const png = decodePngRgba(Buffer.from(shot.data, "base64"));
        const dpr = Math.max(1, Math.round(png.width / Math.max(1, setupInfo.innerWidth)));
        const contentRightPx = Math.min(png.width, setupInfo.clientWidth * dpr);
        const sampleRow = Math.max(0, png.height - 2 * dpr);
        for (let x = dpr; x < contentRightPx - dpr; x += dpr) {
          const [r, g] = readPngRgbAt(png, x, sampleRow);
          assert.ok(
            g >= 140 && r <= 40,
            `shore-waves 隔离层 (${layerClass}) 时刻 ${st}ms 真实屏幕像素在 x=${Math.round(x / dpr)}px 处出现断档 rgb=(${r},${g})`,
          );
        }
        if (!startWaveMask) {
          startWaveMask = sampleWaveMask(png, dpr, contentRightPx);
        }
      }
      const maxShiftPx = Math.max(...phaseLefts) - Math.min(...phaseLefts);
      assert.ok(
        maxShiftPx >= Math.max(20, setupInfo.clientWidth * 0.4),
        `shore-waves 隔离层 (${layerClass}) 四相位未产生有效横向位移 (maxShiftPx=${maxShiftPx.toFixed(2)})`,
      );
      const wrapLeft = await evalInPage(
        cdp,
        `(() => {
          const svg = document.querySelector('.theme-decor--global [data-decor-part="shore-waves"] svg.${layerClass}');
          for (const a of svg.getAnimations()) {
            if (a.effect?.getTiming?.().iterations === Infinity) {
              a.pause();
              a.currentTime = ${wrapTime};
            }
          }
          return ${WAIT_TWO_FRAMES_EXPR}.then(() => svg.getBoundingClientRect().left);
        })()`,
        { awaitPromise: true },
      );
      const tilePeriodPx = startBox.width / 2;
      const cycleShiftPx = Math.abs(startBox.left - wrapLeft);
      assert.ok(
        Math.abs(tilePeriodPx - setupInfo.clientWidth) <= 1.5 &&
          Math.abs(cycleShiftPx - tilePeriodPx) <= 1.5,
        `shore-waves 隔离层 (${layerClass}) 周期净位移 (${cycleShiftPx.toFixed(2)}px) 未对齐单周期平铺宽度 (${tilePeriodPx.toFixed(2)}px)，循环边界将发生波形跳变`,
      );
      const wrapShot = await cdp.send("Page.captureScreenshot", { format: "png" }, 15000);
      const wrapPng = decodePngRgba(Buffer.from(wrapShot.data, "base64"));
      const dpr = Math.max(1, Math.round(wrapPng.width / Math.max(1, setupInfo.innerWidth)));
      const contentRightPx = Math.min(wrapPng.width, setupInfo.clientWidth * dpr);
      const wrapWaveMask = sampleWaveMask(wrapPng, dpr, contentRightPx);
      let mismatch = 0;
      const len = Math.min(startWaveMask.length, wrapWaveMask.length);
      for (let i = 0; i < len; i += 1) {
        if (wrapWaveMask[i] !== startWaveMask[i]) mismatch += 1;
      }
      assert.ok(
        mismatch / Math.max(1, len) <= 0.03,
        `shore-waves 隔离层 (${layerClass}) 循环终点多行像素波形与起点不一致 (mismatch=${mismatch}/${len})，存在周期回跳`,
      );
    } finally {
      await evalInPage(
        cdp,
        `(() => {
          document.getElementById("__decor-wave-isolated-px")?.remove();
          for (const root of document.querySelectorAll(".theme-decor")) {
            for (const a of root.getAnimations({ subtree: true })) {
              if (a.effect?.getTiming?.().iterations === Infinity) a.play();
            }
          }
          return ${WAIT_TWO_FRAMES_EXPR};
        })()`,
        { awaitPromise: true },
      );
    }
  }
}

/**
 * 430×932 海滩双层波浪真实浏览器正例像素光栅化与防假通过反例套件：
 * 覆盖单周期截断、窄断档、缺子层、透明绘制、clip-path 中段挖空，以及远/近单层动画独立丢失。
 */
export async function runShoreWaveNegativeChecks(
  cdp,
  { evalInPage, buildCollectViewportSampleExpression, deliveredThemes },
) {
  const truncatedWaveSample = await evalInPage(
    cdp,
    `(() => {
      const wavePath = document.querySelector('[data-decor-part="shore-waves"] svg path');
      if (!wavePath) throw new Error("shore-waves 缺少子 svg path");
      const origD = wavePath.getAttribute("d") || "";
      try {
        wavePath.setAttribute("d", "M0 60 L0 20 L1200 20 L1200 60 Z");
        return ${buildCollectViewportSampleExpression({
          label: "430x932 / shore / /blog/student#single-period-wave-negative",
          route: "/blog/student",
          theme: "shore",
        })};
      } finally {
        wavePath.setAttribute("d", origD);
      }
    })()`,
  );
  assert.throws(
    () => evaluateViewportSample(truncatedWaveSample, { deliveredThemes }),
    /shore-waves.*(?:未铺满|可用宽度|内部断档)/,
    "当海浪 <svg> 外框仍为 200% 宽但内部 <path> 缺失第二周期时，真实浏览器门禁必须报错拦截",
  );

  const narrowGapWaveSample = await evalInPage(
    cdp,
    `(() => {
      const wavePath = document.querySelector('[data-decor-part="shore-waves"] svg.decor-wave--near path');
      if (!wavePath) throw new Error("shore-waves 缺少近景 svg path");
      const origD = wavePath.getAttribute("d") || "";
      try {
        wavePath.setAttribute("d", "M0 60 L0 20 L122 20 L122 60 Z M130 60 L130 20 L2400 20 L2400 60 Z");
        return ${buildCollectViewportSampleExpression({
          label: "430x932 / shore / /blog/student#narrow-gap-wave-negative",
          route: "/blog/student",
          theme: "shore",
        })};
      } finally {
        wavePath.setAttribute("d", origD);
      }
    })()`,
  );
  assert.throws(
    () => evaluateViewportSample(narrowGapWaveSample, { deliveredThemes }),
    /shore-waves.*decor-wave--near.*内部断档/,
    "当海浪路径保留 [0, 2400] 外缘包围盒但存在约 3px 宽的窄断档时，1 CSS px 步长采样必须报错拦截",
  );

  const missingNearWaveSample = await evalInPage(
    cdp,
    `(() => {
      const band = document.querySelector('[data-decor-part="shore-waves"]');
      const nearSvg = band && band.querySelector("svg.decor-wave--near");
      if (!band || !nearSvg) throw new Error("shore-waves 缺少 svg.decor-wave--near");
      const nextSibling = nearSvg.nextSibling;
      nearSvg.remove();
      try {
        return ${buildCollectViewportSampleExpression({
          label: "430x932 / shore / /blog/student#missing-near-wave-negative",
          route: "/blog/student",
          theme: "shore",
        })};
      } finally {
        band.insertBefore(nearSvg, nextSibling);
      }
    })()`,
  );
  assert.throws(
    () => evaluateViewportSample(missingNearWaveSample, { deliveredThemes }),
    /shore-waves.*(?:双层海浪|decor-wave--near)/,
    "删除任一海浪子层时真实浏览器门禁必须报错拦截",
  );

  await runShoreWaveIsolatedPixelCheck(cdp, { evalInPage });

  const clipGapCss =
    '[data-decor-part="shore-waves"] svg.decor-wave--near { clip-path: polygon(0% 0%, 35% 0%, 35% 100%, 0% 100%, 0% 0%, 65% 0%, 65% 100%, 100% 100%, 100% 0%, 0% 0%) !important; }';
  for (const [negTag, cssRule] of [
    ["transparent-near", '[data-decor-part="shore-waves"] svg.decor-wave--near path { fill-opacity: 0 !important; }'],
    ["rgba-zero-near", '[data-decor-part="shore-waves"] svg.decor-wave--near path { fill: rgba(0, 0, 0, 0) !important; }'],
    ["clip-gap-near", clipGapCss],
  ]) {
    const negWaveSample = await evalInPage(
      cdp,
      `(() => {
        const style = document.createElement("style");
        style.textContent = ${JSON.stringify(cssRule)};
        document.head.appendChild(style);
        try {
          return ${buildCollectViewportSampleExpression({
            label: `430x932 / shore / /blog/student#${negTag}`,
            route: "/blog/student",
            theme: "shore",
          })};
        } finally {
          style.remove();
        }
      })()`,
    );
    assert.throws(
      () => evaluateViewportSample(negWaveSample, { deliveredThemes }),
      /shore-waves.*decor-wave--near.*内部断档/,
      `当近景海浪注入 (${negTag}) 导致实际绘制断档时，真实浏览器门禁必须报错拦截`,
    );
  }
  await assert.rejects(
    () => runShoreWaveIsolatedPixelCheck(cdp, { evalInPage }, clipGapCss),
    /断档/,
    "当子层 clip-path 在中间截出缺口时，单层截图取色也必须拦截断档",
  );

  // 分别单独禁用远景层或近景层动画（另一层动画正常）：几何门禁与隔离像素门禁均必须拦截，不得静默退回单帧通过
  for (const disabledLayer of ["decor-wave--far", "decor-wave--near"]) {
    const disableRule = `[data-decor-part="shore-waves"] svg.${disabledLayer} { animation: none !important; }`;
    const disabledLayerSample = await evalInPage(
      cdp,
      `(() => {
        const style = document.createElement("style");
        style.textContent = ${JSON.stringify(disableRule)};
        document.head.appendChild(style);
        try {
          return ${buildCollectViewportSampleExpression({
            label: `430x932 / shore / /blog/student#disabled-${disabledLayer}`,
            route: "/blog/student",
            theme: "shore",
          })};
        } finally {
          style.remove();
        }
      })()`,
    );
    assert.throws(
      () => evaluateViewportSample(disabledLayerSample, { deliveredThemes }),
      new RegExp(`shore-waves.*${disabledLayer}.*(?:循环位移动画|横向位移)`),
      `正常动效模式下单独禁用 ${disabledLayer} 位移动画时，evaluateViewportSample 必须拦截`,
    );
    await assert.rejects(
      () => runShoreWaveIsolatedPixelCheck(cdp, { evalInPage }, disableRule),
      new RegExp(`${disabledLayer}.*(?:循环位移动画|横向位移)`),
      `正常动效模式下单独禁用 ${disabledLayer} 位移动画时，runShoreWaveIsolatedPixelCheck 必须拦截`,
    );
  }

  // 非整周期回跳反例：200% 宽图层终点改为 -40%（仍全宽填充且横向位移超过四分之一视口），几何与像素门禁均必须拦截波形跳变
  const nonSeamlessRule = [
    "@keyframes __nonSeamlessWave { from { transform: translateX(0); } to { transform: translateX(-40%); } }",
    '[data-decor-part="shore-waves"] svg.decor-wave--near { animation: __nonSeamlessWave 18s linear infinite !important; }',
  ].join("\n");
  const nonSeamlessSample = await evalInPage(
    cdp,
    `(() => {
      const style = document.createElement("style");
      style.textContent = ${JSON.stringify(nonSeamlessRule)};
      document.head.appendChild(style);
      try {
        return ${buildCollectViewportSampleExpression({
          label: "430x932 / shore / /blog/student#non-seamless-40pct-wave",
          route: "/blog/student",
          theme: "shore",
        })};
      } finally {
        style.remove();
      }
    })()`,
  );
  assert.throws(
    () => evaluateViewportSample(nonSeamlessSample, { deliveredThemes }),
    /shore-waves.*decor-wave--near.*(?:周期净位移|波形跳变)/,
    "当海浪动画终点改为 -40% 造成循环边界非整周期回跳时，evaluateViewportSample 必须拦截",
  );
  await assert.rejects(
    () => runShoreWaveIsolatedPixelCheck(cdp, { evalInPage }, nonSeamlessRule),
    /(?:周期净位移|波形跳变|周期回跳)/,
    "当海浪动画终点改为 -40% 造成循环边界非整周期回跳时，runShoreWaveIsolatedPixelCheck 必须拦截",
  );

  // 单层暂停动画反例：animation-play-state: paused（动画对象仍在但处于暂停态），几何门禁与隔离像素门禁均必须拦截
  const pausedNearRule = '[data-decor-part="shore-waves"] svg.decor-wave--near { animation-play-state: paused !important; }';
  const pausedNearSample = await evalInPage(
    cdp,
    `(() => {
      const style = document.createElement("style");
      style.textContent = ${JSON.stringify(pausedNearRule)};
      document.head.appendChild(style);
      return ${WAIT_TWO_FRAMES_EXPR}.then(() => {
        try {
          return ${buildCollectViewportSampleExpression({
            label: "430x932 / shore / /blog/student#paused-near-wave",
            route: "/blog/student",
            theme: "shore",
          })};
        } finally {
          style.remove();
        }
      });
    })()`,
    { awaitPromise: true },
  );
  assert.throws(
    () => evaluateViewportSample(pausedNearSample, { deliveredThemes }),
    /shore-waves.*decor-wave--near.*(?:循环位移动画|横向位移)/,
    "正常动效模式下将近景海浪设为 animation-play-state: paused 时，evaluateViewportSample 必须拦截",
  );
  await assert.rejects(
    () => runShoreWaveIsolatedPixelCheck(cdp, { evalInPage }, pausedNearRule),
    /decor-wave--near.*(?:循环位移动画|横向位移)/,
    "正常动效模式下将近景海浪设为 animation-play-state: paused 时，runShoreWaveIsolatedPixelCheck 必须拦截",
  );

  // 第二周期波幅不一致反例：保留 200% 外框、-50% 整周期平移与相同的 y=35 基线零交点，仅压平第二周期 [1200, 2400] 波幅
  const mismatchedAmpD = [
    "M0 35 C100 17 300 53 400 35 C500 17 700 53 800 35 C900 17 1100 53 1200 35",
    "C1300 34 1500 36 1600 35 C1700 34 1900 36 2000 35 C2100 34 2300 36 2400 35 L2400 60 L0 60 Z",
  ].join(" ");
  const origNearD = await evalInPage(
    cdp,
    `(() => {
      const p = document.querySelector('[data-decor-part="shore-waves"] svg.decor-wave--near path');
      const prev = p.getAttribute("d") || "";
      p.setAttribute("d", ${JSON.stringify(mismatchedAmpD)});
      return prev;
    })()`,
  );
  try {
    await assert.rejects(
      () => runShoreWaveIsolatedPixelCheck(cdp, { evalInPage }),
      /多行像素波形与起点不一致.*周期回跳/,
      "当仅改变第二平铺周期波幅（基线交点与底边满宽不变）造成回跳时，多行像素探针必须拦截",
    );
  } finally {
    await evalInPage(
      cdp,
      `document.querySelector('[data-decor-part="shore-waves"] svg.decor-wave--near path')?.setAttribute("d", ${JSON.stringify(origNearD)})`,
    );
  }

  return {
    singlePeriodWaveDetectedAsFailure: true,
    internalGapWaveDetectedAsFailure: true,
    missingNearLayerDetectedAsFailure: true,
    isolatedWavePixelsVerified: true,
    transparentNearWaveDetectedAsFailure: true,
    clipPathGapWaveDetectedAsFailure: true,
    disabledFarWaveAnimDetectedAsFailure: true,
    disabledNearWaveAnimDetectedAsFailure: true,
    pausedNearWaveAnimDetectedAsFailure: true,
    nonSeamlessWaveWrapDetectedAsFailure: true,
    secondPeriodAmplitudeJumpDetectedAsFailure: true,
  };
}

/**
 * 1440×900 桌面海滩正反例回归校验：
 * 覆盖太阳动画禁用/暂停/纯透明度无旋转、海鸥零宽描边（stroke-width: 0），以及桌面断点海浪路径斜切变换断档。
 */
export async function runShoreDesktopNegativeChecks(
  cdp,
  { evalInPage, buildCollectViewportSampleExpression, deliveredThemes },
) {
  for (const [negTag, cssRule, expectedRe] of [
    ["disabled-sun-spin", ".decor-sun-surface .decor-spin { animation: none !important; }", /shore-sun.*旋转动画/],
    ["paused-sun-spin", ".decor-sun-surface .decor-spin { animation-play-state: paused !important; }", /shore-sun.*旋转动画/],
    [
      "opacity-only-sun-spin",
      "@keyframes __fakeSpinOpacity { from { opacity: 0.65; } to { opacity: 1; } } .decor-sun-surface .decor-spin { animation: __fakeSpinOpacity 6s linear infinite !important; }",
      /shore-sun.*旋转角度/,
    ],
    [
      "zero-stroke-gulls",
      '[data-decor-part="shore-gulls"] path { stroke-width: 0 !important; }',
      /shore-gulls.*decor-4.*dRGB=0\.00 < 24/,
    ],
    [
      "srgb-zero-alpha-gulls",
      '[data-decor-part="shore-gulls"] path { stroke: color(srgb 0 0 0 / 0) !important; }',
      /shore-gulls.*decor-4.*dRGB=0\.00 < 24/,
    ],
    [
      "zero-dash-gulls",
      '[data-decor-part="shore-gulls"] path { stroke-dasharray: 0 10000 !important; stroke-linecap: butt !important; }',
      /shore-gulls.*decor-4.*dRGB=0\.00 < 24/,
    ],
    [
      "desktop-path-transform-gap",
      '@media (min-width: 900px) { [data-decor-part="shore-waves"] svg.decor-wave--near path { transform: skewY(-1.2deg); transform-origin: 0 100%; } }',
      /shore-waves.*decor-wave--near.*内部断档/,
    ],
    [
      "desktop-hidden-palm",
      '@media (min-width: 900px) { [data-decor-part="shore-palm"] { display: none !important; } }',
      /shore-palm.*(?:不得.*隐藏|必交付主体)/,
    ],
    [
      "offscreen-umbrella-ch3",
      '[data-decor-part="shore-umbrella"] .decor-fill-3, [data-decor-part="shore-umbrella"] .decor-stroke-3 { transform: translateX(-600px) !important; }',
      /shore-umbrella.*decor-3.*dRGB=0\.00 < 24/,
    ],
    [
      "hidden-umbrella-rib-stroke3",
      '[data-decor-part="shore-umbrella"] .decor-stroke-3 { stroke-opacity: 0 !important; }',
      /shore-umbrella.*decor-stroke-3.*dRGB=0\.00 < 24/,
    ],
    [
      "hidden-umbrella-pole-stroke4",
      '[data-decor-part="shore-umbrella"] .decor-stroke-4 { stroke-width: 0 !important; }',
      /shore-umbrella.*decor-stroke-4.*dRGB=0\.00 < 24/,
    ],
    [
      "page-bg-token-override-sun",
      ':root[data-theme="shore"] { --bg-void-rgb: 255, 248, 186 !important; --bg-deep-rgb: 255, 248, 186 !important; --bg-midnight-rgb: 255, 248, 186 !important; --page-background: none !important; --page-orbs: none !important; }',
      /(?:shore-umbrella|shore-sun).*decor-3.*dRGB=0\.00 < 24/,
    ],
    [
      "page-direct-bg-override-sun",
      "html, body, body::before { background: rgb(255, 248, 186) !important; } body::after { background: none !important; }",
      /(?:shore-umbrella|shore-sun).*decor-3.*dRGB=0\.00 < 24/,
    ],
  ]) {
    const negSample = await evalInPage(
      cdp,
      `(() => {
        const style = document.createElement("style");
        style.textContent = ${JSON.stringify(cssRule)};
        document.head.appendChild(style);
        return ${WAIT_TWO_FRAMES_EXPR}.then(() => {
          try {
            return ${buildCollectViewportSampleExpression({
              label: `1440x900 / shore / /blog#${negTag}`,
              route: "/blog",
              theme: "shore",
            })};
          } finally {
            style.remove();
          }
        });
      })()`,
      { awaitPromise: true },
    );
    assert.throws(
      () => evaluateViewportSample(negSample, { deliveredThemes }),
      expectedRe,
      `1440×900 桌面海滩浏览器反例 (${negTag}) 必须被门禁拦截`,
    );
  }
  // 1440×900 桌面断点下同样执行远/近双层海浪隔离多行像素轮廓与整周期无缝回跳校验，并验证仅桌面生效的第二段波幅变异反例
  await runShoreWaveIsolatedPixelCheck(cdp, { evalInPage });
  const desktopOnlyAmpJumpCss = [
    "@media (min-width: 900px) {",
    '  [data-decor-part="shore-waves"] svg.decor-wave--near path {',
    '    d: path("M0 35 C100 17 300 53 400 35 C500 17 700 53 800 35 C900 17 1100 53 1200 35 C1300 34 1500 36 1600 35 C1700 34 1900 36 2000 35 C2100 34 2300 36 2400 35 L2400 60 L0 60 Z") !important;',
    "  }",
    "}",
  ].join("\n");
  await assert.rejects(
    () => runShoreWaveIsolatedPixelCheck(cdp, { evalInPage }, desktopOnlyAmpJumpCss),
    /多行像素波形与起点不一致.*周期回跳/,
    "1440×900 桌面断点下仅改变第二平铺周期波幅造成循环回跳时，桌面隔离像素探针必须拦截",
  );

  return {
    disabledSunSpinDetectedAsFailure: true,
    pausedSunSpinDetectedAsFailure: true,
    opacityOnlySunAnimDetectedAsFailure: true,
    zeroStrokeWidthGullsDetectedAsFailure: true,
    srgbZeroAlphaGullsDetectedAsFailure: true,
    zeroDashGullsDetectedAsFailure: true,
    desktopWavePathTransformGapDetectedAsFailure: true,
    desktopHiddenPalmDetectedAsFailure: true,
    offscreenUmbrellaCh3DetectedAsFailure: true,
    pageBgTokenOverrideDetectedAsFailure: true,
    pageDirectBgOverrideDetectedAsFailure: true,
    desktopIsolatedWavePixelsVerified: true,
    desktopSecondPeriodAmpJumpDetectedAsFailure: true,
  };
}
