/**
 * 浏览器页面侧注入的共享几何、CSS 裁剪与真实绘制采样点判定脚本片段（单一定义源）。
 * 注意：片段将被拼入外层模板字符串执行，请勿使用会被外层吃掉的单反斜杠转义。
 */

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

  const hasUnclippedPaintedPoint = (shapeEl, stopAtEl, isStroke, visibleBox) => {
    if (!shapeEl || !visibleBox || typeof shapeEl.getScreenCTM !== "function") return false;
    const ctm = shapeEl.getScreenCTM();
    if (!ctm) return false;
    if (isStroke) {
      if (typeof shapeEl.getTotalLength === "function" && typeof shapeEl.getPointAtLength === "function") {
        const total = shapeEl.getTotalLength();
        if (!(total > 0)) return false;
        for (let k = 1; k <= 7; k += 1) {
          const lp = shapeEl.getPointAtLength((total * k) / 8);
          const sp = new DOMPoint(lp.x, lp.y).matrixTransform(ctm);
          if (isPointInVisibleBox(visibleBox, sp.x, sp.y) && isPointVisibleUnderAncestors(shapeEl, stopAtEl, sp.x, sp.y)) {
            return true;
          }
        }
        return false;
      }
      const r = shapeEl.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      return r.width + r.height > 0 && isPointInVisibleBox(visibleBox, cx, cy) && isPointVisibleUnderAncestors(shapeEl, stopAtEl, cx, cy);
    }
    if (typeof shapeEl.getBBox !== "function" || typeof shapeEl.isPointInFill !== "function") return false;
    const bbox = shapeEl.getBBox();
    if (!(bbox.width > 0 && bbox.height > 0)) return false;
    const lp = new DOMPoint(0, 0);
    for (let iy = 0; iy < 11; iy += 1) {
      lp.y = bbox.y + bbox.height * ((iy + 0.5) / 11);
      for (let ix = 0; ix < 11; ix += 1) {
        lp.x = bbox.x + bbox.width * ((ix + 0.5) / 11);
        if (!shapeEl.isPointInFill(lp)) continue;
        const sp = lp.matrixTransform(ctm);
        if (isPointInVisibleBox(visibleBox, sp.x, sp.y) && isPointVisibleUnderAncestors(shapeEl, stopAtEl, sp.x, sp.y)) {
          return true;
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
            return true;
          }
        }
      }
    }
    return false;
  };
`;
