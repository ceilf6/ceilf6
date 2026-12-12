/**
 * 浏览器页面侧注入的共享几何、CSS 裁剪与真实绘制采样点判定脚本片段（单一定义源）。
 * 注意：片段将被拼入外层模板字符串执行，请勿使用会被外层吃掉的单反斜杠转义。
 */
import { assertMidnightMoonDiskPixels } from "./decor-contrast.mjs";

/** 圆月 56×56 盒内避开全部月海子路径的裸月面采样相对坐标（距月心 (28,28) 约 12.1px < r=20） */
export function computeBareMoonDiskSamplePoint(moonRect) {
  return {
    x: moonRect.left + moonRect.width * (33 / 56),
    y: moonRect.top + moonRect.height * (39 / 56),
  };
}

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

export const PAGE_PAINT_HELPERS_SOURCE = `
  const CLIP_OVERFLOWS = new Set(["hidden", "clip", "auto", "scroll"]);
  const SVG_GRAPHIC_SELECTOR = "path, rect, circle, ellipse, polygon, polyline, line";

  let colorCanvasCtx = null;
  const parseCssColorRgba = (val) => {
    if (!val) return { invalid: String(val) };
    const s = val.trim();
    if (s === "none" || s === "transparent") return { rgb: [0, 0, 0], a: 0 };
    if (s.startsWith("rgb(") || s.startsWith("rgba(")) {
      const inner = s.slice(s.indexOf("(") + 1, -1).trim();
      const slash = inner.split("/");
      const nums = slash[0].replaceAll(",", " ").split(" ").filter(Boolean);
      if (nums.length >= 3) {
        const parseChan = (tok) =>
          tok.endsWith("%") ? (Number.parseFloat(tok) / 100) * 255 : Number.parseFloat(tok);
        const r = parseChan(nums[0]);
        const g = parseChan(nums[1]);
        const b = parseChan(nums[2]);
        let a = 1;
        const aTok = slash.length > 1 ? slash[1].trim() : nums[3];
        if (aTok !== undefined) {
          a = aTok.endsWith("%") ? Number.parseFloat(aTok) / 100 : Number.parseFloat(aTok);
        }
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
          return { rgb: [r, g, b], a: Math.max(0, Math.min(1, a)) };
        }
      }
    }
    if (s.startsWith("color(")) {
      const inner = s.slice(6, -1).trim();
      const slash = inner.split("/");
      const toks = slash[0].split(" ").filter(Boolean);
      if (toks[0] === "srgb" && toks.length >= 4) {
        const parseUnit = (tok) =>
          tok.endsWith("%") ? Number.parseFloat(tok) / 100 : Number.parseFloat(tok);
        const r = Math.max(0, Math.min(1, parseUnit(toks[1]))) * 255;
        const g = Math.max(0, Math.min(1, parseUnit(toks[2]))) * 255;
        const b = Math.max(0, Math.min(1, parseUnit(toks[3]))) * 255;
        let a = 1;
        if (slash.length > 1) {
          const aTok = slash[1].trim();
          a = aTok.endsWith("%") ? Number.parseFloat(aTok) / 100 : Number.parseFloat(aTok);
        }
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
          return { rgb: [r, g, b], a: Math.max(0, Math.min(1, a)) };
        }
      }
    }
    if (typeof CSS !== "undefined" && CSS.supports && CSS.supports("color", s)) {
      if (!colorCanvasCtx) {
        const cv = document.createElement("canvas");
        cv.width = 1;
        cv.height = 1;
        colorCanvasCtx = cv.getContext("2d", { willReadFrequently: true });
      }
      if (colorCanvasCtx) {
        colorCanvasCtx.clearRect(0, 0, 1, 1);
        colorCanvasCtx.fillStyle = s;
        colorCanvasCtx.fillRect(0, 0, 1, 1);
        const d = colorCanvasCtx.getImageData(0, 0, 1, 1).data;
        return { rgb: [d[0], d[1], d[2]], a: d[3] / 255 };
      }
    }
    return { invalid: s };
  };

  const evalCssClipLen = (tok, base, span) => {
    const t = tok.trim();
    if (t.endsWith("%")) return base + (Number.parseFloat(t) / 100) * span;
    return base + Number.parseFloat(t);
  };

  const isPointInsideCssClipPath = (clipVal, box, px, py) => {
    if (!clipVal || clipVal === "none") return true;
    if (clipVal.startsWith("polygon(")) {
      const inner = clipVal.slice(8, -1);
      const rawItems = inner.split(",").map((s) => s.trim()).filter(Boolean);
      let evenOdd = false;
      let startIdx = 0;
      if (rawItems[0] === "evenodd" || rawItems[0] === "nonzero") {
        evenOdd = rawItems[0] === "evenodd";
        startIdx = 1;
      }
      const pts = [];
      for (let idx = startIdx; idx < rawItems.length; idx += 1) {
        const xy = rawItems[idx].split(" ").filter(Boolean);
        if (xy.length < 2) continue;
        pts.push([evalCssClipLen(xy[0], box.left, box.width), evalCssClipLen(xy[1], box.top, box.height)]);
      }
      if (pts.length < 3) return false;
      let inside = false;
      let winding = 0;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i];
        const [xj, yj] = pts[j];
        if ((yi > py) !== (yj > py)) {
          const xCross = ((xj - xi) * (py - yi)) / (yj - yi) + xi;
          if (px < xCross) inside = !inside;
          if (yi <= py && yj > py && (xj - xi) * (py - yi) - (px - xi) * (yj - yi) > 0) winding += 1;
          else if (yi > py && yj <= py && (xj - xi) * (py - yi) - (px - xi) * (yj - yi) < 0) winding -= 1;
        }
      }
      return evenOdd ? inside : winding !== 0;
    }
    if (clipVal.startsWith("inset(")) {
      const vals = clipVal.slice(6, -1).split("round")[0].trim().split(" ").filter(Boolean);
      if (vals.length === 0) return false;
      const topIn = evalCssClipLen(vals[0], 0, box.height);
      const rightIn = evalCssClipLen(vals[1] ?? vals[0], 0, box.width);
      const bottomIn = evalCssClipLen(vals[2] ?? vals[0], 0, box.height);
      const leftIn = evalCssClipLen(vals[3] ?? vals[1] ?? vals[0], 0, box.width);
      const xMin = box.left + leftIn;
      const xMax = box.right - rightIn;
      const yMin = box.top + topIn;
      const yMax = box.bottom - bottomIn;
      if (xMax <= xMin + 0.05 || yMax <= yMin + 0.05) return false;
      return px > xMin && px < xMax && py > yMin && py < yMax;
    }
    return false;
  };

  const isPointVisibleUnderAncestors = (shapeEl, stopAtEl, px, py) => {
    let cur = shapeEl;
    while (cur && cur.nodeType === 1) {
      const acs = getComputedStyle(cur);
      if (acs.clip && acs.clip !== "auto") return false;
      if ((acs.maskImage && acs.maskImage !== "none") || (acs.webkitMaskImage && acs.webkitMaskImage !== "none")) {
        return false;
      }
      const cbox = cur.getBoundingClientRect();
      if (cur !== shapeEl) {
        if (CLIP_OVERFLOWS.has(acs.overflowX) && (px < cbox.left || px > cbox.right)) return false;
        if (CLIP_OVERFLOWS.has(acs.overflowY) && (py < cbox.top || py > cbox.bottom)) return false;
      }
      if (!isPointInsideCssClipPath(acs.clipPath, cbox, px, py)) return false;
      if (cur === stopAtEl) break;
      cur = cur.parentElement;
    }
    return true;
  };

  const isPointInVisibleBox = (vb, px, py) =>
    Boolean(vb && px > vb.left && px < vb.right && py > vb.top && py < vb.bottom);

  const findUnclippedPaintedPoint = (shapeEl, stopAtEl, isStroke, visibleBox, preferredX = 0.5) => {
    if (!shapeEl || !visibleBox || typeof shapeEl.getScreenCTM !== "function") return null;
    const ctm = shapeEl.getScreenCTM();
    if (!ctm) return null;
    if (isStroke) {
      if (typeof shapeEl.isPointInStroke !== "function") return null;
      if (typeof shapeEl.getTotalLength === "function" && typeof shapeEl.getPointAtLength === "function") {
        const total = shapeEl.getTotalLength();
        if (!(total > 0)) return null;
        for (let k = 1; k < 64; k += 1) {
          const lp = shapeEl.getPointAtLength((total * k) / 64);
          const pt = new DOMPoint(lp.x, lp.y);
          if (!shapeEl.isPointInStroke(pt)) continue;
          const sp = pt.matrixTransform(ctm);
          if (isPointInVisibleBox(visibleBox, sp.x, sp.y) && isPointVisibleUnderAncestors(shapeEl, stopAtEl, sp.x, sp.y)) {
            return { x: sp.x, y: sp.y };
          }
        }
        return null;
      }
      if (typeof shapeEl.getBBox !== "function") return null;
      const sbox = shapeEl.getBBox();
      if (!(sbox.width > 0 || sbox.height > 0)) return null;
      const slp = new DOMPoint(0, 0);
      const gridOrder = [5, 4, 6, 3, 7, 2, 8, 1, 9, 0, 10];
      for (const iy of gridOrder) {
        slp.y = sbox.y + (sbox.height > 0 ? sbox.height * ((iy + 0.5) / 11) : 0);
        for (const ix of gridOrder) {
          slp.x = sbox.x + (sbox.width > 0 ? sbox.width * ((ix + 0.5) / 11) : 0);
          if (!shapeEl.isPointInStroke(slp)) continue;
          const sp = slp.matrixTransform(ctm);
          if (isPointInVisibleBox(visibleBox, sp.x, sp.y) && isPointVisibleUnderAncestors(shapeEl, stopAtEl, sp.x, sp.y)) {
            return { x: sp.x, y: sp.y };
          }
        }
      }
      return null;
    }
    if (typeof shapeEl.getBBox !== "function" || typeof shapeEl.isPointInFill !== "function") return null;
    const bbox = shapeEl.getBBox();
    if (!(bbox.width > 0 && bbox.height > 0)) return null;
    const lp = new DOMPoint(0, 0);
    const fillGridOrder = [5, 4, 6, 3, 7, 2, 8, 1, 9, 0, 10];
    const xRatios = [preferredX, ...fillGridOrder.map((i) => (i + 0.5) / 11)];
    for (const iy of fillGridOrder) {
      lp.y = bbox.y + bbox.height * ((iy + 0.5) / 11);
      for (const rx of xRatios) {
        lp.x = bbox.x + bbox.width * rx;
        if (!shapeEl.isPointInFill(lp)) continue;
        const sp = lp.matrixTransform(ctm);
        if (isPointInVisibleBox(visibleBox, sp.x, sp.y) && isPointVisibleUnderAncestors(shapeEl, stopAtEl, sp.x, sp.y)) {
          return { x: sp.x, y: sp.y };
        }
      }
    }
    if (typeof shapeEl.getTotalLength === "function" && typeof shapeEl.getPointAtLength === "function") {
      const total = shapeEl.getTotalLength();
      const step = Math.max(0.5, Math.min(2, Math.min(bbox.width, bbox.height) * 0.05));
      const offsets = [[step, 0], [-step, 0], [0, step], [0, -step]];
      for (let k = 1; k <= 15 && total > 0; k += 1) {
        const bp = shapeEl.getPointAtLength((total * k) / 16);
        for (const [dx, dy] of offsets) {
          lp.x = bp.x + dx;
          lp.y = bp.y + dy;
          if (!shapeEl.isPointInFill(lp)) continue;
          const sp = lp.matrixTransform(ctm);
          if (isPointInVisibleBox(visibleBox, sp.x, sp.y) && isPointVisibleUnderAncestors(shapeEl, stopAtEl, sp.x, sp.y)) {
            return { x: sp.x, y: sp.y };
          }
        }
      }
    }
    return null;
  };

  const hasUnclippedPaintedPoint = (shapeEl, stopAtEl, isStroke, visibleBox) =>
    Boolean(findUnclippedPaintedPoint(shapeEl, stopAtEl, isStroke, visibleBox));

  const findVisiblePaintedStrokePointInPart = (partEl, stopAtEl, visibleBox) => {
    if (!partEl || !visibleBox) return null;
    for (const el of [partEl, ...partEl.querySelectorAll(SVG_GRAPHIC_SELECTOR)]) {
      const ecs = getComputedStyle(el);
      const sw = Number.parseFloat(ecs.strokeWidth || "0");
      if (ecs.display === "none" || ecs.visibility === "hidden" || !(sw > 0) || !isVisiblyRendered(el)) {
        continue;
      }
      const parsed = parseCssColorRgba(ecs.stroke);
      if (parsed.invalid || parsed.a <= 0) continue;
      const effAlpha = parsed.a * Number.parseFloat(ecs.strokeOpacity || "1");
      if (!(effAlpha > 0.01)) continue;
      const pt = findUnclippedPaintedPoint(el, stopAtEl, true, visibleBox);
      if (pt) return pt;
    }
    return null;
  };

  const hasVisiblePaintedStrokeInPart = (partEl, stopAtEl, visibleBox) =>
    Boolean(findVisiblePaintedStrokePointInPart(partEl, stopAtEl, visibleBox));

  const extractColorCalls = (cssText) => {
    const out = [];
    const src = String(cssText || "");
    for (const prefix of ["rgba(", "rgb(", "color("]) {
      let idx = src.indexOf(prefix);
      while (idx !== -1) {
        const prev = idx > 0 ? src[idx - 1] : " ";
        if (prev >= "a" && prev <= "z") {
          idx = src.indexOf(prefix, idx + prefix.length);
          continue;
        }
        let depth = 0;
        let end = idx;
        for (; end < src.length; end += 1) {
          if (src[end] === "(") depth += 1;
          else if (src[end] === ")") {
            depth -= 1;
            if (depth === 0) {
              end += 1;
              break;
            }
          }
        }
        if (depth === 0) {
          const parsed = parseCssColorRgba(src.slice(idx, end));
          if (!parsed.invalid && parsed.a > 0.5) {
            out.push(parsed.rgb);
          }
        }
        idx = src.indexOf(prefix, idx + prefix.length);
      }
    }
    return out;
  };

  const collectLivePageBackgroundMeta = (curtainEl) => {
    const rcs = getComputedStyle(document.documentElement);
    const bodyBeforeCs = getComputedStyle(document.body, "::before");
    const bodyAfterCs = getComputedStyle(document.body, "::after");
    const themeVars = {
      "--bg-void-rgb": rcs.getPropertyValue("--bg-void-rgb").trim(),
      "--bg-deep-rgb": rcs.getPropertyValue("--bg-deep-rgb").trim(),
      "--bg-midnight-rgb": rcs.getPropertyValue("--bg-midnight-rgb").trim(),
      "--decor-opacity": rcs.getPropertyValue("--decor-opacity").trim(),
      "--page-background":
        bodyBeforeCs.backgroundImage && bodyBeforeCs.backgroundImage !== "none"
          ? bodyBeforeCs.backgroundImage
          : rcs.getPropertyValue("--page-background").trim(),
      "--page-orbs":
        bodyAfterCs.backgroundImage && bodyAfterCs.backgroundImage !== "none"
          ? bodyAfterCs.backgroundImage
          : rcs.getPropertyValue("--page-orbs").trim(),
    };
    const directBgRgbs = [];
    let hasExternalBgUrl = false;
    for (const [hostEl, pseudo] of [
      [document.documentElement, null],
      [document.body, null],
      [document.body, "::before"],
      ...(curtainEl ? [[curtainEl, null]] : []),
    ]) {
      const hcs = pseudo ? getComputedStyle(hostEl, pseudo) : getComputedStyle(hostEl);
      const bgImg = String(hcs.backgroundImage || "");
      const bgCol = parseCssColorRgba(hcs.backgroundColor);
      if (bgImg === "none" && !bgCol.invalid && bgCol.a > 0.5) {
        directBgRgbs.push(bgCol.rgb);
      }
      if (bgImg.includes("url(")) {
        hasExternalBgUrl = true;
      }
      if (bgImg !== "none" && !bgImg.includes("radial-gradient(")) {
        for (const rgb of extractColorCalls(bgImg)) {
          directBgRgbs.push(rgb);
        }
      }
    }
    return { themeVars, directBgRgbs, hasExternalBgUrl };
  };
`;

/**
 * 隐藏前景内容、噪点遮罩与装饰层，截取当前视口与滚动位置下目标页面真实渲染底色，
 * 同时读取 DECOR_REGIONS 区域表坐标以及样本内各可见主体通道实际可绘制点（samplePoint）的像素底色。
 */
export async function captureLiveRegionBackgroundRgbs(
  cdp,
  evalInPage,
  sample,
  regions,
  decodePngRgba,
  readPngRgbAt,
) {
  const vpInfo = await evalInPage(
    cdp,
    `(() => {
      const s = document.createElement("style");
      s.id = "__wjh-pure-bg-probe";
      s.textContent = "html::after, .theme-decor, .site-header, .hero-bg > canvas, .hero-content, .acts-curtain > *, .page-shell > *:not(.long-scroll) { visibility: hidden !important; }";
      document.head.appendChild(s);
      return ${WAIT_TWO_FRAMES_EXPR}.then(() => ({
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        clientWidth: document.documentElement.clientWidth,
      }));
    })()`,
    { awaitPromise: true },
  );
  let shot;
  try {
    shot = await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true }, 15000);
  } finally {
    await evalInPage(cdp, `document.getElementById("__wjh-pure-bg-probe")?.remove();`);
  }
  const png = decodePngRgba(Buffer.from(shot.data, "base64"));
  const dprX = vpInfo.innerWidth > 0 ? png.width / vpInfo.innerWidth : 1;
  const dprY = vpInfo.innerHeight > 0 ? png.height / vpInfo.innerHeight : 1;
  const samplePngAtCssPoint = (img, xCss, yCss) => {
    const px = Math.min(img.width - 1, Math.max(0, Math.round(xCss * (vpInfo.innerWidth > 0 ? img.width / vpInfo.innerWidth : 1))));
    const py = Math.min(img.height - 1, Math.max(0, Math.round(yCss * (vpInfo.innerHeight > 0 ? img.height / vpInfo.innerHeight : 1))));
    return readPngRgbAt(img, px, py);
  };
  const out = {};
  for (const r of regions) {
    const px = Math.min(png.width - 1, Math.max(0, Math.round((r.x / 100) * vpInfo.clientWidth * dprX)));
    const py = Math.min(png.height - 1, Math.max(0, Math.round((r.y / 100) * vpInfo.innerHeight * dprY)));
    out[r.id] = readPngRgbAt(png, px, py);
  }
  for (const part of sample?.parts ?? []) {
    if (part.kind !== "surface" || !part.channelAlphas || typeof part.channelAlphas !== "object") {
      continue;
    }
    const entries = [
      ...Object.values(part.channelAlphas),
      ...(part.paintModes && typeof part.paintModes === "object" ? Object.values(part.paintModes) : []),
    ];
    for (const entry of entries) {
      const pt = entry?.samplePoint;
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        entry.measuredBgRgb = samplePngAtCssPoint(png, pt.x, pt.y);
      }
    }
  }
  if (sample?.theme === "midnight" && sample?.route === "/blog") {
    const moonPart = (sample.parts ?? []).find(
      (p) =>
        p.name === "midnight-moon" &&
        p.placement === "global" &&
        p.visibility === "visible" &&
        p.display !== "none" &&
        (p.baseRect?.width ?? 0) > 0 &&
        (p.baseRect?.height ?? 0) > 0,
    );
    if (moonPart) {
      const diskPt = computeBareMoonDiskSamplePoint(moonPart.baseRect);
      moonPart.measuredDiskBgRgb = samplePngAtCssPoint(png, diskPt.x, diskPt.y);
      await evalInPage(
        cdp,
        `(() => {
          const s = document.createElement("style");
          s.id = "__wjh-moon-only-probe";
          s.textContent = "html::after, .site-header, .hero-bg > canvas, .hero-content, .acts-curtain > *:not(.theme-decor), .page-shell > *:not(.long-scroll) { visibility: hidden !important; }";
          document.head.appendChild(s);
          return ${WAIT_TWO_FRAMES_EXPR};
        })()`,
        { awaitPromise: true },
      );
      let moonShot;
      try {
        moonShot = await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true }, 15000);
      } finally {
        await evalInPage(cdp, `document.getElementById("__wjh-moon-only-probe")?.remove();`);
      }
      const pngMoon = decodePngRgba(Buffer.from(moonShot.data, "base64"));
      moonPart.measuredDiskRgb = samplePngAtCssPoint(pngMoon, diskPt.x, diskPt.y);
    }
  }
  return out;
}

/**
 * 1440×900 星夜圆月（accent）裸月面实测渲染像素及三类退化反例校验：
 * 1) 裸月面点相对夜空底色满足 dRGB >= 150 且暖亮红通道增量 ΔR >= 100；
 * 2) 整月透明（.decor-moon { opacity: 0 }）必因 dRGB < 150 失败；
 * 3) 仅月面圆盘透明（circle[r="20"] { fill-opacity: 0 }，保留月晕与月海）同样必因 dRGB < 150 失败；
 * 4) 月面改为冷蓝青色（dRGB >= 150 但 ΔR < 100）必因暖亮红通道增量不足失败。
 */
export async function runMidnightMoonPixelChecks(
  cdp,
  { evalInPage, moonRect, decodePngRgba, readPngRgbAt },
) {
  const diskPt = computeBareMoonDiskSamplePoint(moonRect);
  const measureDiskVsBg = async () => {
    const vpInfo = await evalInPage(
      cdp,
      `(() => {
        const s = document.createElement("style");
        s.id = "__wjh-moon-fg-hide";
        s.textContent = "html::after, .site-header, .hero-bg > canvas, .hero-content, .acts-curtain > *:not(.theme-decor), .page-shell > *:not(.long-scroll) { visibility: hidden !important; }";
        document.head.appendChild(s);
        return ${WAIT_TWO_FRAMES_EXPR}.then(() => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight }));
      })()`,
      { awaitPromise: true },
    );
    let withMoonShot;
    let bgOnlyShot;
    try {
      withMoonShot = await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true }, 15000);
      await evalInPage(
        cdp,
        `(() => {
          const s = document.getElementById("__wjh-moon-fg-hide");
          if (s) s.textContent += " .theme-decor { visibility: hidden !important; }";
          return ${WAIT_TWO_FRAMES_EXPR};
        })()`,
        { awaitPromise: true },
      );
      bgOnlyShot = await cdp.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true }, 15000);
    } finally {
      await evalInPage(cdp, `document.getElementById("__wjh-moon-fg-hide")?.remove();`);
    }
    const readAtDisk = (b64) => {
      const img = decodePngRgba(Buffer.from(b64, "base64"));
      const px = Math.min(img.width - 1, Math.max(0, Math.round(diskPt.x * (vpInfo.innerWidth > 0 ? img.width / vpInfo.innerWidth : 1))));
      const py = Math.min(img.height - 1, Math.max(0, Math.round(diskPt.y * (vpInfo.innerHeight > 0 ? img.height / vpInfo.innerHeight : 1))));
      return readPngRgbAt(img, px, py);
    };
    const renderedRgb = readAtDisk(withMoonShot.data);
    const bgRgb = readAtDisk(bgOnlyShot.data);
    const metrics = assertMidnightMoonDiskPixels(renderedRgb, bgRgb, "1440x900 / midnight / /blog");
    return { renderedRgb, bgRgb, ...metrics };
  };

  const positive = await measureDiskVsBg();

  for (const [negId, cssText, expectedRe] of [
    ["__wjh-neg-zero-moon", ".decor-moon { opacity: 0 !important; }", /midnight-moon 裸月面实测渲染像素.*色差不足 dRGB=.*< 150/],
    [
      "__wjh-neg-zero-disk",
      '[data-decor-part="midnight-moon"] circle[r="20"] { fill-opacity: 0 !important; }',
      /midnight-moon 裸月面实测渲染像素.*色差不足 dRGB=.*< 150/,
    ],
    [
      "__wjh-neg-cold-disk",
      ".decor-glow--moon-disk, .decor-glow--moon-limb { stop-color: rgb(30, 210, 255) !important; }",
      /midnight-moon 裸月面实测渲染像素.*暖亮红通道增量不足 ΔR=.*< 100/,
    ],
  ]) {
    await evalInPage(
      cdp,
      `(() => {
        const s = document.createElement("style");
        s.id = ${JSON.stringify(negId)};
        s.textContent = ${JSON.stringify(cssText)};
        document.head.appendChild(s);
        return ${WAIT_TWO_FRAMES_EXPR};
      })()`,
      { awaitPromise: true },
    );
    let caught = null;
    try {
      await measureDiskVsBg();
    } catch (err) {
      caught = err;
    } finally {
      await evalInPage(cdp, `document.getElementById(${JSON.stringify(negId)})?.remove();`);
    }
    if (!caught || !expectedRe.test(String(caught.message))) {
      throw new Error(`圆月像素反例 (${negId}) 未按预期拦截: ${caught?.message ?? "no error"}`);
    }
  }
  return {
    ...positive,
    transparentMoonOpacityDetectedAsFailure: true,
    transparentDiskOnlyDetectedAsFailure: true,
    coldMoonDiskDetectedAsFailure: true,
  };
}

/**
 * 1440×500 本地矩阵专属矮视口局部底色回归反例：仅在底部 midnight-horizon 实际首选绘制点（水平 25%，约 x=360px）下方注入局部近黑圆斑，保持固定区域坐标「底边中点」(50%, 100%) 正常底色。
 */
export async function runLocalShortViewportBgCamouflageCheck(
  cdp,
  { evalInPage, buildCollectViewportSampleExpression, evaluateViewportSample, regions, decodePngRgba, readPngRgbAt, deliveredThemes },
) {
  await evalInPage(
    cdp,
    `(() => {
      const s = document.createElement("style");
      s.id = "__wjh-neg-local-spot";
      s.textContent = "body::before { background: radial-gradient(circle 60px at 25% calc(100% - 12px), rgb(2, 4, 10) 0%, rgb(2, 4, 10) 100%, transparent 100%), var(--page-background) !important; }";
      document.head.appendChild(s);
      return ${WAIT_TWO_FRAMES_EXPR};
    })()`,
    { awaitPromise: true },
  );
  let negSample;
  try {
    negSample = await evalInPage(
      cdp,
      buildCollectViewportSampleExpression({
        label: "1440x500 / midnight / /blog#local-short-spot-camouflage",
        route: "/blog",
        theme: "midnight",
      }),
    );
    negSample.measuredRegionBgRgbs = await captureLiveRegionBackgroundRgbs(
      cdp,
      evalInPage,
      negSample,
      regions,
      decodePngRgba,
      readPngRgbAt,
    );
  } finally {
    await evalInPage(cdp, `document.getElementById("__wjh-neg-local-spot")?.remove();`);
  }
  const fixedBg = negSample.measuredRegionBgRgbs["底边中点"];
  if (!fixedBg || fixedBg[2] < 40) {
    throw new Error(`1440×500 局部底色反例意外污染了固定区域坐标「底边中点」(50%, 100%): ${JSON.stringify(fixedBg)}`);
  }
  let caught = null;
  try {
    evaluateViewportSample(negSample, { deliveredThemes, requireLiveBg: true });
  } catch (err) {
    caught = err;
  }
  if (!caught || !/1440x500.*midnight-horizon.*dRGB=.*< 24/.test(String(caught.message))) {
    throw new Error(`1440×500 本地视口仅篡改主体可绘制点下方底色时未被拦截: ${caught?.message ?? "no error"}`);
  }
  return true;
}
