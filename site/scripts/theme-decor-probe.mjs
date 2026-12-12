/**
 * 注入真实浏览器执行的预加载脚本与 DOM/Web Animations 采样表达式构造器。
 * 统一维护页面侧公共几何工具片段（PAGE_GEOMETRY_HELPERS_SOURCE），消除多处注入重复。
 */
import { clipDecorRectByCurtain, computeAnimationSampleTimes } from "./theme-decor-geometry.mjs";
import {
  PAGE_GEOMETRY_HELPERS_SOURCE,
  PAGE_PAINT_HELPERS_SOURCE,
  WAIT_TWO_FRAMES_EXPR,
} from "./theme-decor-page-helpers.mjs";

export { PAGE_GEOMETRY_HELPERS_SOURCE, WAIT_TWO_FRAMES_EXPR };

/**
 * 主矩阵与非降档专项预置脚本：
 * 1. 跳过首次开屏；
 * 2. 对 requestAnimationFrame 时间戳做单帧上限封顶（<= 16ms），防止高频 setDeviceMetricsOverride
 *    视口重排偶发长帧误触发 useFxProbeStart 将页面降档为 lite（真实 ~20fps 降档由专项 5 独立验证）。
 */
export const PRELOAD_SKIP_SPLASH_SCRIPT = `(() => {
  try {
    sessionStorage.setItem("wjh-splash-seen", "1");
  } catch {}
  const origRaf = window.requestAnimationFrame.bind(window);
  let lastRealTs = null;
  let lastSynthTs = 0;
  window.requestAnimationFrame = (cb) =>
    origRaf((realTs) => {
      if (lastRealTs === null) {
        lastRealTs = realTs;
        lastSynthTs = realTs;
      } else if (realTs > lastRealTs) {
        lastSynthTs += Math.min(realTs - lastRealTs, 16);
        lastRealTs = realTs;
      }
      cb(lastSynthTs);
    });
})();`;

/** 若宿主环境默认使用零宽度悬浮滚动条，兜底注入经典占宽滚动条以测试开屏结束宽度跨越 */
export const PRELOAD_CLASSIC_SCROLLBAR_SCRIPT = `(() => {
  const inject = () => {
    if (document.getElementById("__decor-classic-sb")) return;
    const style = document.createElement("style");
    style.id = "__decor-classic-sb";
    style.textContent = "::-webkit-scrollbar { width: 12px !important; height: 12px !important; } ::-webkit-scrollbar-track { background: #000; } ::-webkit-scrollbar-thumb { background: #444; }";
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.documentElement) inject();
  document.addEventListener("DOMContentLoaded", inject, { once: true });
})();`;

/**
 * 在目标窗口上安装 ~20fps requestAnimationFrame 批次节流器（同时供 Node 单测直接验证多回调分发与跨批取消）。
 */
export function install20FpsRafThrottle(
  targetWindow,
  {
    frameMs = 50,
    scheduleTimer = (fn, ms) => targetWindow.setTimeout(fn, ms),
    now = () => targetWindow.performance.now(),
  } = {},
) {
  let queue = [];
  let scheduled = false;
  let nextId = 1;
  const cancelled = new Set();
  targetWindow.requestAnimationFrame = (cb) => {
    const id = nextId++;
    queue.push({ id, cb });
    if (!scheduled) {
      scheduled = true;
      scheduleTimer(() => {
        scheduled = false;
        const ts = now();
        const batch = queue;
        queue = [];
        for (const item of batch) {
          if (cancelled.delete(item.id)) continue;
          item.cb(ts);
        }
      }, frameMs);
    }
    return id;
  };
  targetWindow.cancelAnimationFrame = (id) => {
    cancelled.add(id);
  };
}

/** ~20fps requestAnimationFrame 批次节流预置脚本（低于 quality.ts 40fps 降档阈值，且高于 200ms 单帧封顶） */
export const PRELOAD_20FPS_RAF_THROTTLE_SCRIPT = `(() => {
  try {
    sessionStorage.setItem("wjh-splash-seen", "1");
  } catch {}
  (${install20FpsRafThrottle.toString()})(window, { frameMs: 50 });
})();`;

export function buildWaitForRouteReadyExpression(routeSpec, timeoutMs = 15000) {
  const specJson = JSON.stringify({ path: routeSpec.path, testId: routeSpec.testId });
  return `new Promise((resolveReady, rejectReady) => {
    const spec = ${specJson};
    const start = Date.now();
    const check = () => {
      const splash = document.querySelector('[data-testid="splash"]');
      const pageEl = document.querySelector('[data-testid="' + spec.testId + '"]');
      const routeLoading = document.querySelector('.route-loading');
      const unsettled = document.querySelector('.theme-decor.is-unsettled, .theme-decor.is-entering, .theme-decor.is-leaving');
      const shells = [...document.querySelectorAll('.page-shell')];
      const shellsSettled = shells.length > 0 && shells.every((el) => getComputedStyle(el).transform === 'none');
      let extraReady = true;
      if (spec.path === '/') {
        extraReady = Boolean(
          document.querySelector('.act-hero .hero-content') &&
            document.querySelector('.acts-curtain') &&
            document.querySelector('.readme-card.is-loaded svg text')
        );
      } else if (spec.path === '/blog/student') {
        extraReady = Boolean(
          document.querySelector('.note-body blockquote') &&
            document.querySelector('.note-body a[href]') &&
            document.querySelector('.note-body img[role="button"]')
        );
      }
      if (!splash && pageEl && !routeLoading && !unsettled && shellsSettled && extraReady) {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolveReady(true);
          }
        };
        requestAnimationFrame(() => requestAnimationFrame(finish));
        setTimeout(finish, 120);
        return;
      }
      if (Date.now() - start > ${timeoutMs}) {
        rejectReady(new Error('等待路由就绪超时 (' + spec.path + '): ' + JSON.stringify({
          hasSplash: Boolean(splash),
          hasPage: Boolean(pageEl),
          hasRouteLoading: Boolean(routeLoading),
          unsettledClasses: unsettled ? unsettled.className : null,
          shellTransforms: shells.map((el) => getComputedStyle(el).transform),
          extraReady,
        })));
        return;
      }
      setTimeout(check, 40);
    };
    check();
  })`;
}

export function buildApplyScrollExpression(scrollMode) {
  return `(() => {
    const mode = ${JSON.stringify(scrollMode)};
    if (mode === "top") {
      window.scrollTo(0, 0);
    } else if (mode === "seam60") {
      const curtain = document.querySelector(".acts-curtain");
      if (curtain) {
        const curTop = curtain.getBoundingClientRect().top;
        const targetTop = Math.round(window.innerHeight * 0.6);
        window.scrollTo(0, Math.max(0, window.scrollY + (curTop - targetTop)));
      }
    } else if (mode === "mid") {
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      window.scrollTo(0, Math.round(maxScroll * 0.45));
    } else if (mode === "bottom") {
      window.scrollTo(0, document.documentElement.scrollHeight);
    }
    return ${WAIT_TWO_FRAMES_EXPR};
  })()`;
}

/**
 * 构建视口几何采样表达式：
 * - `partEl` 自身布局盒不裁剪（确保任何越界定位如 `left: -20px` 被原样捕获）；
 * - 子级动画节点（如 SVG 内部 `<g class="decor-sway">`）若处于 `.theme-decor` 的 `contain: paint`
 *   绘制裁剪下，按根节点真实 paint 盒求交后再并入，精确反映屏幕实际绘制区域。
 */
export function buildCollectViewportSampleExpression({ label, route, theme }) {
  return `(() => {
    const computeAnimationSampleTimes = ${computeAnimationSampleTimes.toString()};
    const clipDecorRectByCurtain = ${clipDecorRectByCurtain.toString()};
    ${PAGE_GEOMETRY_HELPERS_SOURCE}
    ${PAGE_PAINT_HELPERS_SOURCE}

    const clipBoxToPart = (tb, partBox, clipsX, clipsY) => {
      const left = clipsX ? Math.max(partBox.left, tb.left) : tb.left;
      const right = clipsX ? Math.min(partBox.right, tb.right) : tb.right;
      const top = clipsY ? Math.max(partBox.top, tb.top) : tb.top;
      const bottom = clipsY ? Math.min(partBox.bottom, tb.bottom) : tb.bottom;
      if (right <= left || bottom <= top) return null;
      return { left, top, right, bottom, width: right - left, height: bottom - top };
    };

    const measureRawTargetBox = (el) => {
      if (el.tagName && el.tagName.toLowerCase() === "svg") {
        const rawShapes = [...el.querySelectorAll(SVG_GRAPHIC_SELECTOR)].filter(
          (s) => !s.closest("defs"),
        );
        if (rawShapes.length > 0) {
          const visRects = rawShapes
            .filter((s) => isVisiblyRendered(s))
            .map((s) => s.getBoundingClientRect());
          return visRects.length > 0
            ? unionRects(visRects)
            : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        }
      }
      return el.getBoundingClientRect();
    };

    const measureChildTargetInPart = (partEl, targetEl) => {
      if (!isVisiblyRendered(targetEl)) {
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      }
      const partBox = partEl.getBoundingClientRect();
      const partCs = getComputedStyle(partEl);
      const clipsX = CLIP_OVERFLOWS.has(partCs.overflowX);
      const clipsY = CLIP_OVERFLOWS.has(partCs.overflowY);
      const clipped = clipBoxToPart(measureRawTargetBox(targetEl), partBox, clipsX, clipsY);
      return clipped ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    };

    const measureBandLayerSpan = (partEl, svgEl, availWidth) => {
      const rect = measureChildTargetInPart(partEl, svgEl);
      if (!rect || rect.width <= 0 || rect.height <= 0 || availWidth <= 0) {
        return { ...rect, continuousFill: false, missingX: 0 };
      }
      const partBox = partEl.getBoundingClientRect();
      const svgBox = svgEl.getBoundingClientRect();
      if (svgBox.width <= 0 || svgBox.height <= 0 || partBox.height <= 0) {
        return { ...rect, continuousFill: false, missingX: 0 };
      }
      const fillShapes = [...svgEl.querySelectorAll("path, rect, circle, ellipse, polygon")].filter(
        (s) => {
          if (s.closest("defs") || !isVisiblyRendered(s)) return false;
          const scs = getComputedStyle(s);
          const parsedFill = parseCssColorRgba(scs.fill);
          if (parsedFill.invalid || !(parsedFill.a * Number.parseFloat(scs.fillOpacity || "1") > 0.02)) {
            return false;
          }
          return true;
        },
      );
      const shapeEntries = fillShapes
        .map((s) => {
          if (typeof s.isPointInFill !== "function" || typeof s.getScreenCTM !== "function") return null;
          const ctm = s.getScreenCTM();
          if (!ctm) return null;
          try {
            return { s, invCtm: ctm.inverse() };
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      if (shapeEntries.length === 0) {
        return { ...rect, continuousFill: false, missingX: 0 };
      }
      const sampleY = partBox.bottom - Math.max(1, Math.min(3, partBox.height * 0.08));
      const cols = Math.max(2, Math.ceil(availWidth));
      const screenPt = new DOMPoint(0, sampleY);
      for (let col = 0; col < cols; col += 1) {
        const xScreen = Math.min(availWidth - 0.5, Math.max(0.5, col + 0.5));
        if (xScreen < svgBox.left || xScreen > svgBox.right) {
          return { ...rect, continuousFill: false, missingX: Math.round(xScreen) };
        }
        screenPt.x = xScreen;
        const hitFill = shapeEntries.some(
          ({ s, invCtm }) =>
            s.isPointInFill(screenPt.matrixTransform(invCtm)) &&
            isPointVisibleUnderAncestors(s, partEl, xScreen, sampleY),
        );
        if (!hitFill) {
          return { ...rect, continuousFill: false, missingX: Math.round(xScreen) };
        }
      }
      return { ...rect, continuousFill: true };
    };

    const measureDecorPartRect = (partEl, animTargets, rootPaintClipRect) => {
      const partBox = partEl.getBoundingClientRect();
      const partCs = getComputedStyle(partEl);
      const clipsX = CLIP_OVERFLOWS.has(partCs.overflowX);
      const clipsY = CLIP_OVERFLOWS.has(partCs.overflowY);
      const isSvgRoot = partEl.tagName.toLowerCase() === "svg";

      if (!isSvgRoot) {
        const candidates = new Set([...partEl.querySelectorAll("svg"), ...animTargets]);
        candidates.delete(partEl);
        const childBoxes = [];
        for (const t of candidates) {
          if (t && typeof t.getBoundingClientRect === "function" && isVisiblyRendered(t)) {
            const clipped = clipBoxToPart(measureRawTargetBox(t), partBox, clipsX, clipsY);
            if (clipped) childBoxes.push(clipped);
          }
        }
        if (childBoxes.length === 0) {
          return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        }
        return unionRects(childBoxes);
      }

      const boxes = [toPlainRect(partBox)];
      for (const t of animTargets) {
        if (t && t !== partEl && typeof t.getBoundingClientRect === "function" && isVisiblyRendered(t)) {
          const partClipped = clipBoxToPart(t.getBoundingClientRect(), partBox, clipsX, clipsY);
          const paintedTargetRect =
            partClipped && rootPaintClipRect
              ? intersectRect(partClipped, rootPaintClipRect)
              : partClipped;
          if (paintedTargetRect) boxes.push(paintedTargetRect);
        }
      }
      return unionRects(boxes);
    };

    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const clientWidth = document.documentElement.clientWidth;
    const gutter = Math.max(0, Math.floor((clientWidth - 1200) / 2 - 16));

    const bandProbe = document.createElement("div");
    bandProbe.style.cssText = "position:fixed;top:0;left:0;width:0;height:var(--decor-band-h);visibility:hidden;pointer-events:none;";
    document.body.appendChild(bandProbe);
    const decorBandHeight = bandProbe.getBoundingClientRect().height;
    bandProbe.remove();

    const curtainEl = document.querySelector(".acts-curtain");
    const curtainTop = curtainEl ? curtainEl.getBoundingClientRect().top : null;
    const siteHeaderEl = document.querySelector(".site-header");
    const siteHeaderRect = siteHeaderEl && isVisiblyRendered(siteHeaderEl)
      ? toPlainRect(siteHeaderEl.getBoundingClientRect())
      : null;
    const heroContentEl = document.querySelector(".hero-content");
    const heroContentRect = heroContentEl && isVisiblyRendered(heroContentEl)
      ? toPlainRect(heroContentEl.getBoundingClientRect())
      : null;

    const textRects = [];
    let svgTextRectCount = 0;
    const range = document.createRange();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let textNode;
    while ((textNode = walker.nextNode())) {
      if (!textNode.nodeValue || !textNode.nodeValue.trim()) continue;
      const parent = textNode.parentElement;
      if (!parent) continue;
      if (parent.closest("script, style, noscript, template, .theme-decor, [hidden]")) continue;
      if (!isVisiblyRendered(parent)) continue;
      const inStickyHero = Boolean(parent.closest(".act-hero"));
      range.selectNodeContents(textNode);
      for (const r of range.getClientRects()) {
        if (r.width <= 0.5 || r.height <= 0.5) continue;
        const clipped = clipDecorRectByCurtain(
          toPlainRect(r),
          inStickyHero ? "hero" : "global",
          curtainTop,
          innerHeight,
        );
        if (clipped && clipped.right > 0 && clipped.left < clientWidth) {
          textRects.push(clipped);
        }
      }
    }

    for (const svgText of document.querySelectorAll("svg text")) {
      if (svgText.closest(".theme-decor, [hidden]")) continue;
      if (!svgText.textContent || !svgText.textContent.trim()) continue;
      if (!isVisiblyRendered(svgText)) continue;
      const r = svgText.getBoundingClientRect();
      if (r.width <= 0.5 || r.height <= 0.5) continue;
      const inStickyHero = Boolean(svgText.closest(".act-hero"));
      const clipped = clipDecorRectByCurtain(
        toPlainRect(r),
        inStickyHero ? "hero" : "global",
        curtainTop,
        innerHeight,
      );
      if (clipped && clipped.right > 0 && clipped.left < clientWidth) {
        textRects.push(clipped);
        svgTextRectCount += 1;
      }
    }

    const measurePartComputedChannelAlphas = (partEl, rootEl, visibleBox) => {
      const out = {};
      const modes = {};
      const preferredX = partEl.dataset.decorPart === "midnight-horizon" ? 0.25 : 0.5;
      for (const el of [partEl, ...partEl.querySelectorAll("*")]) {
        for (const cls of el.classList) {
          if (
            cls !== "decor-fill-1" &&
            cls !== "decor-fill-2" &&
            cls !== "decor-fill-3" &&
            cls !== "decor-fill-4" &&
            cls !== "decor-stroke-3" &&
            cls !== "decor-stroke-4" &&
            cls !== "decor-stop-1"
          ) {
            continue;
          }
          const ch = Number(cls.slice(-1));
          const isStroke = cls.startsWith("decor-stroke-");
          const isStop = cls.startsWith("decor-stop-");
          const modeKey = cls.slice("decor-".length);
          const ecs = getComputedStyle(el);
          const elBox = !isStop ? el.getBoundingClientRect() : null;
          const strokeW = isStroke ? Number.parseFloat(ecs.strokeWidth || "0") : 1;
          const paintedPt =
            !isStop &&
            ecs.display !== "none" &&
            ecs.visibility !== "hidden" &&
            (!isStroke || strokeW > 0) &&
            isVisiblyRendered(el) &&
            (elBox.width > 0 || elBox.height > 0)
              ? findUnclippedPaintedPoint(el, rootEl, isStroke, visibleBox, preferredX)
              : null;
          if (!isStop && !paintedPt) {
            if (!(ch in out)) out[ch] = { alpha: 0, rgb: [0, 0, 0], samplePoint: null };
            if (!(modeKey in modes)) modes[modeKey] = { alpha: 0, rgb: [0, 0, 0], samplePoint: null };
            continue;
          }
          if (isStop && (ecs.display === "none" || ecs.visibility === "hidden")) {
            if (!(ch in out)) out[ch] = { alpha: 0, rgb: [0, 0, 0], samplePoint: null };
            if (!(modeKey in modes)) modes[modeKey] = { alpha: 0, rgb: [0, 0, 0], samplePoint: null };
            continue;
          }
          const paintVal = isStroke ? ecs.stroke : isStop ? ecs.stopColor : ecs.fill;
          const parsedPaint = parseCssColorRgba(paintVal);
          if (parsedPaint.invalid) {
            out[ch] = { alpha: 0, rgb: null, invalidPaint: parsedPaint.invalid, samplePoint: null };
            modes[modeKey] = { alpha: 0, rgb: null, invalidPaint: parsedPaint.invalid, samplePoint: null };
            continue;
          }
          if (parsedPaint.a <= 0) {
            if (!(ch in out)) out[ch] = { alpha: 0, rgb: parsedPaint.rgb, samplePoint: null };
            if (!(modeKey in modes)) modes[modeKey] = { alpha: 0, rgb: parsedPaint.rgb, samplePoint: null };
            continue;
          }
          let paintAlpha =
            parsedPaint.a *
            Number.parseFloat(
              (isStroke ? ecs.strokeOpacity : isStop ? ecs.stopOpacity : ecs.fillOpacity) || "1",
            );
          let samplePoint = paintedPt;
          if (isStop) {
            const gradEl = el.closest("radialGradient, linearGradient");
            const gradRef = gradEl && gradEl.id ? "#" + gradEl.id : "";
            const userEntries = gradRef
              ? [...partEl.querySelectorAll("path, circle, ellipse, rect, polygon")]
                  .filter(
                    (u) =>
                      !u.closest("defs") &&
                      isVisiblyRendered(u) &&
                      getComputedStyle(u).fill.includes(gradRef),
                  )
                  .map((u) => ({ u, pt: findUnclippedPaintedPoint(u, rootEl, false, visibleBox, preferredX) }))
                  .filter((item) => Boolean(item.pt))
              : [];
            if (userEntries.length === 0) {
              paintAlpha = 0;
              samplePoint = null;
            } else {
              let bestUserAlpha = 0;
              let bestPt = userEntries[0].pt;
              for (const { u, pt } of userEntries) {
                let ua = Number.parseFloat(getComputedStyle(u).fillOpacity || "1");
                let cur = u;
                while (cur && cur.nodeType === 1) {
                  ua *= Number.parseFloat(getComputedStyle(cur).opacity || "1");
                  if (cur === partEl) break;
                  cur = cur.parentElement;
                }
                if (ua > bestUserAlpha) {
                  bestUserAlpha = ua;
                  bestPt = pt;
                }
              }
              paintAlpha *= bestUserAlpha;
              samplePoint = bestPt;
            }
          } else {
            let cur = el;
            while (cur && cur.nodeType === 1) {
              paintAlpha *= Number.parseFloat(getComputedStyle(cur).opacity || "1");
              if (cur === partEl) break;
              cur = cur.parentElement;
            }
          }
          const rec = {
            alpha: paintAlpha,
            rgb: parsedPaint.rgb,
            samplePoint: paintAlpha > 0 ? samplePoint : null,
            ...(isStop ? { isGradientStop: true } : {}),
          };
          const prev = out[ch];
          if (!prev || (!prev.invalidPaint && paintAlpha > prev.alpha)) out[ch] = { ...rec };
          const prevMode = modes[modeKey];
          if (!prevMode || (!prevMode.invalidPaint && paintAlpha > prevMode.alpha)) modes[modeKey] = { ...rec };
        }
      }
      return { channelAlphas: out, paintModes: modes };
    };

    const roots = [];
    const parts = [];
    for (const rootEl of document.querySelectorAll(".theme-decor")) {
      const placement = rootEl.getAttribute("data-placement") || "global";
      const scene = rootEl.getAttribute("data-scene") || "";
      const gutterCss = rootEl.style.getPropertyValue("--decor-gutter").trim();
      const rootCs = getComputedStyle(rootEl);
      const rootContain = rootCs.contain || "";
      const rootPaintClipRect = /\\b(?:paint|content|strict)\\b/.test(rootContain)
        ? toPlainRect(rootEl.getBoundingClientRect())
        : null;
      const sceneEl = rootEl.querySelector(".theme-decor-scene");
      const sceneOpacity =
        Number.parseFloat(rootCs.opacity || "1") *
        (sceneEl ? Number.parseFloat(getComputedStyle(sceneEl).opacity || "1") : 1);
      const partEls = [...rootEl.querySelectorAll("[data-decor-part]")];
      roots.push({
        placement,
        scene,
        gutterCss,
        domPartCount: partEls.length,
        hasStaticClass: rootEl.classList.contains("theme-decor--static"),
        sceneOpacity,
      });

      for (const partEl of partEls) {
        const name = partEl.getAttribute("data-decor-part") || "";
        const kind = partEl.getAttribute("data-decor-kind") || "surface";
        const cs = getComputedStyle(partEl);
        const visibility = cs.visibility;
        const display = cs.display;
        const isBand = partEl.classList.contains("decor-band") || name.endsWith("-band");

        const infiniteAnims = getInfiniteAnims(partEl);
        const animTargets = infiniteAnims.map((a) => a.effect?.target).filter(Boolean);
        const isSpin =
          partEl.classList.contains("decor-spin") ||
          Boolean(partEl.querySelector(".decor-spin")) ||
          infiniteAnims.some((a) => a.animationName === "decorSpin");

        let hitInsideDecor = false;
        if (visibility === "visible" && display !== "none") {
          const liveClipped = clipDecorRectByCurtain(
            measureDecorPartRect(partEl, animTargets, rootPaintClipRect),
            placement,
            curtainTop,
            innerHeight,
          );
          if (liveClipped) {
            const visLeft = Math.max(0, liveClipped.left);
            const visRight = Math.min(clientWidth, liveClipped.right);
            if (visRight - visLeft > 1 && liveClipped.height > 1) {
              const cx = (visLeft + visRight) / 2;
              const cy = (liveClipped.top + liveClipped.bottom) / 2;
              const hit = document.elementFromPoint(cx, cy);
              hitInsideDecor = !hit || Boolean(hit.closest(".theme-decor"));
            }
          }
        }

        const isAnimActivelyRunning = (a) => {
          if (a.playState !== "running") return false;
          const tgt = a.effect?.target;
          if (tgt && tgt.nodeType === 1) {
            const aps = String(getComputedStyle(tgt).animationPlayState || "");
            if (aps.split(",").some((s) => s.trim() === "paused")) return false;
          }
          return true;
        };
        const saved = infiniteAnims.map((a) => ({
          anim: a,
          wasPlaying: isAnimActivelyRunning(a),
          currentTime: a.currentTime,
          startTime: a.startTime,
        }));
        const wasPlayingSet = new Set(saved.filter((s) => s.wasPlaying).map((s) => s.anim));

        let baseRect;
        let spinBaseRects;
        let spinCenterDriftPx;
        let spinPhaseCount;
        let spinAngleSpanDeg;
        let bandLayerPhaseSpans;
        const phaseRects = [];
        try {
          if (display === "none") {
            baseRect = toPlainRect(partEl.getBoundingClientRect());
            phaseRects.push(baseRect);
          } else if (isSpin) {
            const spinAnims = infiniteAnims.filter(
              (a) =>
                wasPlayingSet.has(a) &&
                (a.animationName === "decorSpin" || a.effect?.target?.classList?.contains("decor-spin")),
            );
            const targetAnims = spinAnims.length > 0 ? spinAnims : infiniteAnims;
            const animSampleLists = targetAnims.map((anim) => {
              const t = anim.effect.getTiming();
              const times = computeAnimationSampleTimes({ duration: Number(t.duration), delay: Number(t.delay) || 0, direction: t.direction || "normal" });
              anim.pause();
              anim.currentTime = times[0];
              return { anim, times };
            });

            const rawSpinTargets = partEl.classList.contains("decor-spin") ? [partEl] : [...partEl.querySelectorAll(".decor-spin")];
            const spinTargets = (rawSpinTargets.length > 0 ? rawSpinTargets : animTargets).filter(
              (t) => t && typeof t.getBoundingClientRect === "function" && isVisiblyRendered(t),
            );
            spinBaseRects = spinTargets.map((t) => toPlainRect(t.getBoundingClientRect()));
            const baseCenters = spinBaseRects.map((r) => ({ cx: r.left + r.width / 2, cy: r.top + r.height / 2 }));

            const staticLeafRects = [];
            if (!partEl.classList.contains("decor-spin")) {
              for (const leaf of partEl.querySelectorAll("path, circle, ellipse, rect, polygon, polyline, line")) {
                if (leaf.closest(".decor-spin, defs") || !isVisiblyRendered(leaf)) continue;
                const lr = toPlainRect(leaf.getBoundingClientRect());
                const paintedLr = rootPaintClipRect ? intersectRect(lr, rootPaintClipRect) : lr;
                if (paintedLr && paintedLr.width > 0 && paintedLr.height > 0) staticLeafRects.push(paintedLr);
              }
            }

            baseRect =
              spinBaseRects.length > 0 || staticLeafRects.length > 0
                ? unionRects([...spinBaseRects, ...staticLeafRects])
                : measureDecorPartRect(partEl, animTargets, rootPaintClipRect);
            phaseRects.push(...staticLeafRects);

            if (spinAnims.length > 0 && spinTargets.length > 0) {
              spinCenterDriftPx = 0;
              spinPhaseCount = 0;
              const phaseAngles = [];
              for (const { anim, times } of animSampleLists) {
                for (const st of times) {
                  anim.currentTime = st;
                  spinPhaseCount += 1;
                  for (let idx = 0; idx < spinTargets.length; idx += 1) {
                    const pr = toPlainRect(spinTargets[idx].getBoundingClientRect());
                    const paintedPr = rootPaintClipRect ? intersectRect(pr, rootPaintClipRect) : pr;
                    if (paintedPr) phaseRects.push(paintedPr);
                    const drift = Math.hypot(pr.left + pr.width / 2 - baseCenters[idx].cx, pr.top + pr.height / 2 - baseCenters[idx].cy);
                    if (drift > spinCenterDriftPx) spinCenterDriftPx = drift;
                    const tf = getComputedStyle(spinTargets[idx]).transform;
                    const mat = tf && tf !== "none" ? new DOMMatrixReadOnly(tf) : null;
                    const deg = mat ? ((((Math.atan2(mat.b, mat.a) * 180) / Math.PI) % 360) + 360) % 360 : 0;
                    phaseAngles.push(deg);
                  }
                }
                anim.currentTime = times[0];
              }
              if (phaseAngles.length >= 2) {
                const sorted = [...phaseAngles].sort((a, b) => a - b);
                let maxGap = 0;
                for (let i = 0; i < sorted.length; i += 1) {
                  const gap = i + 1 < sorted.length ? sorted[i + 1] - sorted[i] : sorted[0] + 360 - sorted[i];
                  if (gap > maxGap) maxGap = gap;
                }
                spinAngleSpanDeg = 360 - maxGap;
              } else {
                spinAngleSpanDeg = 0;
              }
            }
            if (phaseRects.length === 0) phaseRects.push(baseRect);
          } else if (infiniteAnims.length > 0) {
            baseRect = measureDecorPartRect(partEl, animTargets, rootPaintClipRect);
            const isContainerBand = isBand && partEl.tagName.toLowerCase() !== "svg";
            for (const anim of infiniteAnims) {
              const t = anim.effect.getTiming();
              const sampleTimes = computeAnimationSampleTimes({
                duration: Number(t.duration),
                delay: Number(t.delay) || 0,
                direction: t.direction || "normal",
              });
              const targetEl = anim.effect?.target;
              anim.pause();
              for (const st of sampleTimes) {
                anim.currentTime = st;
                phaseRects.push(measureDecorPartRect(partEl, animTargets, rootPaintClipRect));
                if (isContainerBand && targetEl && targetEl !== partEl) {
                  phaseRects.push(measureChildTargetInPart(partEl, targetEl));
                }
              }
            }
          } else {
            baseRect = measureDecorPartRect(partEl, animTargets, rootPaintClipRect);
            phaseRects.push(baseRect);
          }

          if (display !== "none" && isBand && partEl.tagName.toLowerCase() !== "svg") {
            bandLayerPhaseSpans = [...partEl.querySelectorAll(":scope > svg")].map((svgEl, svgIdx) => {
              const layer = svgEl.getAttribute("class") || ("svg-" + svgIdx);
              const svgAnim = infiniteAnims.find((a) => a.effect?.target === svgEl && wasPlayingSet.has(a));
              if (!svgAnim) {
                return { layer, animCount: 0, durationMs: 0, maxShiftPx: 0, phaseRects: [measureBandLayerSpan(partEl, svgEl, clientWidth)] };
              }
              const t = svgAnim.effect.getTiming();
              const durationMs = Number(t.duration) || 0;
              const dir = t.direction || "normal";
              const times = computeAnimationSampleTimes({ duration: durationMs, delay: Number(t.delay) || 0, direction: dir });
              svgAnim.pause();
              svgAnim.currentTime = times[0];
              const startBox = svgEl.getBoundingClientRect();
              const tilePeriodPx = startBox.width / 2;
              const fullPeriodMs = dir === "alternate" || dir === "alternate-reverse" ? durationMs * 2 : durationMs;
              svgAnim.currentTime = times[0] + fullPeriodMs * 0.9999;
              const cycleShiftPx = Math.abs(startBox.left - svgEl.getBoundingClientRect().left);
              const rawLefts = [];
              const phaseRects = times.map((st) => {
                svgAnim.currentTime = st;
                rawLefts.push(svgEl.getBoundingClientRect().left);
                return measureBandLayerSpan(partEl, svgEl, clientWidth);
              });
              const maxShiftPx = rawLefts.length >= 2 ? Math.max(...rawLefts) - Math.min(...rawLefts) : 0;
              return { layer, animCount: 1, durationMs, maxShiftPx, tilePeriodPx, cycleShiftPx, phaseRects };
            });
          }
        } finally {
          for (const item of saved) {
            if (item.wasPlaying) {
              if (item.startTime !== null) {
                item.anim.play();
                item.anim.startTime = item.startTime;
              } else {
                item.anim.play();
              }
            } else if (item.currentTime !== null) {
              item.anim.currentTime = item.currentTime;
            }
          }
        }

        const visibleBox = clipDecorRectByCurtain(
          { left: 0, top: 0, right: clientWidth, bottom: innerHeight, width: clientWidth, height: innerHeight },
          placement,
          curtainTop,
          innerHeight,
        );
        const paintMetrics =
          kind === "surface" && visibility === "visible" && display !== "none" && visibleBox
            ? measurePartComputedChannelAlphas(partEl, rootEl, visibleBox)
            : undefined;
        const channelAlphas = paintMetrics?.channelAlphas;
        const paintModes = paintMetrics?.paintModes;

        parts.push({
          name,
          kind,
          placement,
          visibility,
          display,
          isBand,
          isSpin,
          baseRect,
          ...(spinBaseRects !== undefined ? { spinBaseRects } : {}),
          ...(spinCenterDriftPx !== undefined ? { spinCenterDriftPx } : {}),
          ...(spinPhaseCount !== undefined ? { spinPhaseCount } : {}),
          ...(spinAngleSpanDeg !== undefined ? { spinAngleSpanDeg } : {}),
          ...(bandLayerPhaseSpans !== undefined ? { bandLayerPhaseSpans } : {}),
          ...(channelAlphas !== undefined ? { channelAlphas } : {}),
          ...(paintModes !== undefined ? { paintModes } : {}),
          phaseRects,
          hitInsideDecor,
        });
      }
    }

    const reducedMotion = Boolean(
      window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );

    return {
      label: ${JSON.stringify(label)},
      theme: ${JSON.stringify(theme)},
      route: ${JSON.stringify(route)},
      innerWidth,
      innerHeight,
      clientWidth,
      gutter,
      decorBandHeight,
      curtainTop,
      reducedMotion,
      siteHeaderRect,
      heroContentRect,
      liveBgMeta: collectLivePageBackgroundMeta(curtainEl),
      textRects,
      svgTextRectCount,
      roots,
      parts,
    };
  })()`;
}

export const PRELOAD_PAGE_ERROR_RECORDER_SCRIPT = `(() => {
  window.__wjhDecorPageErrors = [];
  window.addEventListener("error", (e) => {
    const msg = String((e && (e.message || e.error)) || "window.error");
    if (msg.includes("ResizeObserver loop")) return;
    window.__wjhDecorPageErrors.push(msg);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e && e.reason;
    window.__wjhDecorPageErrors.push(String((r && r.message) || r || "unhandledrejection"));
  });
})();`;

export function buildFirstSessionSplashPollExpression() {
  return `new Promise((resolveSplash, rejectSplash) => {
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
  })`;
}

export {
  buildCollectCurtainSeamExpression,
  buildReadmeCardTitleAlignExpression,
  buildSetupSeamPaintTestExpression,
} from "./theme-decor-seam-probe.mjs";
