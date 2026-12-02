/**
 * 注入真实浏览器执行的预加载脚本与 DOM/Web Animations 采样表达式构造器。
 * 统一维护页面侧公共几何工具片段（PAGE_GEOMETRY_HELPERS_SOURCE），消除多处注入重复。
 */
import { clipDecorRectByCurtain, computeAnimationSampleTimes } from "./theme-decor-geometry.mjs";

export const WAIT_TWO_FRAMES_EXPR = `new Promise((r) => {
  let done = false;
  const finish = () => {
    if (!done) {
      done = true;
      r(true);
    }
  };
  requestAnimationFrame(() => requestAnimationFrame(finish));
  setTimeout(finish, 80);
})`;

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

/** 页面侧共享几何与动画辅助片段（单一定义源，供视口采样与窗帘交界采样共用） */
export const PAGE_GEOMETRY_HELPERS_SOURCE = `
  const toPlainRect = (r) => ({
    left: r.left,
    top: r.top,
    right: r.right,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  });

  const intersectRect = (a, b) => {
    if (!a || !b) return null;
    const left = Math.max(a.left, b.left);
    const top = Math.max(a.top, b.top);
    const right = Math.min(a.right, b.right);
    const bottom = Math.min(a.bottom, b.bottom);
    if (right <= left || bottom <= top) return null;
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  };

  const unionRects = (rects) => {
    const nonEmpty = rects.filter((r) => r && r.width > 0 && r.height > 0);
    if (nonEmpty.length === 0) {
      return rects[0]
        ? toPlainRect(rects[0])
        : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    for (const r of nonEmpty) {
      left = Math.min(left, r.left);
      top = Math.min(top, r.top);
      right = Math.max(right, r.right);
      bottom = Math.max(bottom, r.bottom);
    }
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  };

  const getInfiniteAnims = (el) =>
    el
      .getAnimations({ subtree: true })
      .filter(
        (a) =>
          a.effect &&
          typeof a.effect.getTiming === "function" &&
          a.effect.getTiming().iterations === Infinity,
      );

  const isVisiblyRendered = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) <= 0.01) {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  };
`;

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

    const CLIP_OVERFLOWS = new Set(["hidden", "clip", "auto", "scroll"]);
    const SVG_GRAPHIC_SELECTOR = "path, rect, circle, ellipse, polygon, polyline, line";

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
      const vb =
        svgEl.viewBox && svgEl.viewBox.baseVal && svgEl.viewBox.baseVal.width > 0
          ? svgEl.viewBox.baseVal
          : { x: 0, y: 0, width: svgBox.width, height: svgBox.height };
      const fillShapes = [...svgEl.querySelectorAll("path, rect, circle, ellipse, polygon")].filter(
        (s) => {
          if (s.closest("defs") || !isVisiblyRendered(s)) return false;
          const scs = getComputedStyle(s);
          if (scs.fill === "none" || scs.fill === "transparent" || !(Number.parseFloat(scs.fillOpacity || "1") > 0.02)) {
            return false;
          }
          if (scs.fill.startsWith("rgba(")) {
            const parts = scs.fill.slice(5, -1).split(",");
            if (parts.length >= 4 && !(Number.parseFloat(parts[3]) > 0.02)) return false;
          }
          return true;
        },
      );
      if (fillShapes.length === 0) {
        return { ...rect, continuousFill: false, missingX: 0 };
      }
      const sampleY = partBox.bottom - Math.max(1, Math.min(3, partBox.height * 0.08));
      const v = vb.y + ((sampleY - svgBox.top) / svgBox.height) * vb.height;
      const cols = Math.max(2, Math.ceil(availWidth));
      const pt = new DOMPoint(0, v);
      for (let col = 0; col < cols; col += 1) {
        const xScreen = Math.min(availWidth - 0.5, Math.max(0.5, col + 0.5));
        if (xScreen < svgBox.left || xScreen > svgBox.right) {
          return { ...rect, continuousFill: false, missingX: Math.round(xScreen) };
        }
        pt.x = vb.x + ((xScreen - svgBox.left) / svgBox.width) * vb.width;
        const hitFill = fillShapes.some(
          (s) => typeof s.isPointInFill === "function" && s.isPointInFill(pt),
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

    const roots = [];
    const parts = [];
    for (const rootEl of document.querySelectorAll(".theme-decor")) {
      const placement = rootEl.getAttribute("data-placement") || "global";
      const scene = rootEl.getAttribute("data-scene") || "";
      const gutterCss = rootEl.style.getPropertyValue("--decor-gutter").trim();
      const rootContain = getComputedStyle(rootEl).contain || "";
      const rootPaintClipRect = /\\b(?:paint|content|strict)\\b/.test(rootContain)
        ? toPlainRect(rootEl.getBoundingClientRect())
        : null;
      const partEls = [...rootEl.querySelectorAll("[data-decor-part]")];
      roots.push({
        placement,
        scene,
        gutterCss,
        domPartCount: partEls.length,
        hasStaticClass: rootEl.classList.contains("theme-decor--static"),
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

        const saved = infiniteAnims.map((a) => ({
          anim: a,
          wasPlaying: a.playState === "running",
          currentTime: a.currentTime,
          startTime: a.startTime,
        }));

        let baseRect;
        let spinBaseRects;
        let spinCenterDriftPx;
        let bandLayerPhaseSpans;
        const phaseRects = [];
        try {
          if (display === "none") {
            baseRect = toPlainRect(partEl.getBoundingClientRect());
            phaseRects.push(baseRect);
          } else if (isSpin && infiniteAnims.length > 0) {
            const animSampleLists = infiniteAnims.map((anim) => {
              const t = anim.effect.getTiming();
              const times = computeAnimationSampleTimes({
                duration: Number(t.duration),
                delay: Number(t.delay) || 0,
                direction: t.direction || "normal",
              });
              anim.pause();
              anim.currentTime = times[0];
              return { anim, times };
            });

            const rawSpinTargets = partEl.classList.contains("decor-spin")
              ? [partEl]
              : [...partEl.querySelectorAll(".decor-spin")];
            const spinTargets = (rawSpinTargets.length > 0 ? rawSpinTargets : animTargets).filter(
              (t) => t && typeof t.getBoundingClientRect === "function" && isVisiblyRendered(t),
            );

            spinBaseRects = spinTargets.map((t) => toPlainRect(t.getBoundingClientRect()));
            const baseCenters = spinBaseRects.map((r) => ({
              cx: r.left + r.width / 2,
              cy: r.top + r.height / 2,
            }));

            const staticLeafRects = [];
            if (!partEl.classList.contains("decor-spin")) {
              for (const leaf of partEl.querySelectorAll(
                "path, circle, ellipse, rect, polygon, polyline, line",
              )) {
                if (leaf.closest(".decor-spin, defs")) continue;
                if (!isVisiblyRendered(leaf)) continue;
                const lr = toPlainRect(leaf.getBoundingClientRect());
                const paintedLr = rootPaintClipRect ? intersectRect(lr, rootPaintClipRect) : lr;
                if (paintedLr && paintedLr.width > 0 && paintedLr.height > 0) {
                  staticLeafRects.push(paintedLr);
                }
              }
            }

            baseRect =
              spinBaseRects.length > 0 || staticLeafRects.length > 0
                ? unionRects([...spinBaseRects, ...staticLeafRects])
                : measureDecorPartRect(partEl, animTargets, rootPaintClipRect);
            phaseRects.push(...staticLeafRects);

            spinCenterDriftPx = 0;
            for (const { anim, times } of animSampleLists) {
              for (const st of times) {
                anim.currentTime = st;
                for (let idx = 0; idx < spinTargets.length; idx += 1) {
                  const pr = toPlainRect(spinTargets[idx].getBoundingClientRect());
                  const paintedPr = rootPaintClipRect ? intersectRect(pr, rootPaintClipRect) : pr;
                  if (paintedPr) phaseRects.push(paintedPr);
                  const cx = pr.left + pr.width / 2;
                  const cy = pr.top + pr.height / 2;
                  const drift = Math.hypot(cx - baseCenters[idx].cx, cy - baseCenters[idx].cy);
                  if (drift > spinCenterDriftPx) {
                    spinCenterDriftPx = drift;
                  }
                }
              }
              anim.currentTime = times[0];
            }
            if (phaseRects.length === 0) {
              phaseRects.push(baseRect);
            }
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
            const childSvgs = [...partEl.querySelectorAll(":scope > svg")];
            bandLayerPhaseSpans = childSvgs.map((svgEl, svgIdx) => {
              const svgAnim = infiniteAnims.find((a) => a.effect?.target === svgEl);
              if (svgAnim) {
                const t = svgAnim.effect.getTiming();
                const times = computeAnimationSampleTimes({
                  duration: Number(t.duration),
                  delay: Number(t.delay) || 0,
                  direction: t.direction || "normal",
                });
                svgAnim.pause();
                const spans = times.map((st) => {
                  svgAnim.currentTime = st;
                  return measureBandLayerSpan(partEl, svgEl, clientWidth);
                });
                return { layer: svgEl.getAttribute("class") || ("svg-" + svgIdx), phaseRects: spans };
              }
              return {
                layer: svgEl.getAttribute("class") || ("svg-" + svgIdx),
                phaseRects: [measureBandLayerSpan(partEl, svgEl, clientWidth)],
              };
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
          ...(bandLayerPhaseSpans !== undefined ? { bandLayerPhaseSpans } : {}),
          phaseRects,
          hitInsideDecor,
        });
      }
    }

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
      siteHeaderRect,
      heroContentRect,
      textRects,
      svgTextRectCount,
      roots,
      parts,
    };
  })()`;
}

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
