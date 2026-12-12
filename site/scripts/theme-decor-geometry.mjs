/**
 * 主题装饰层（ThemeDecor）纯几何、动画相位采样与视口/窗帘交界判定模块。
 */
import assert from "node:assert/strict";
import {
  DECOR_REGIONS,
  assertMidnightMoonDiskPixels,
  compositeGroup,
  loadThemeVars,
  numberOf,
  pageBackgroundsAt,
  rgbOf,
} from "./decor-contrast.mjs";

const CACHED_THEME_VARS = loadThemeVars();
const PART_DISCERNIBILITY_SPEC = Object.freeze({
  "midnight-horizon": Object.freeze({
    region: () => "底边中点",
    channels: Object.freeze([1, 2]),
    modes: Object.freeze(["fill-1", "fill-2"]),
  }),
  "forest-band": Object.freeze({ region: () => "底边中点", channels: Object.freeze([1]), modes: Object.freeze(["fill-1"]) }),
  "forest-fern": Object.freeze({ region: () => "左下", channels: Object.freeze([2, 4]), modes: Object.freeze(["fill-2", "stroke-4"]) }),
  "forest-pines": Object.freeze({ region: () => "右下", channels: Object.freeze([1, 4]), modes: Object.freeze(["fill-1", "fill-4"]) }),
  "forest-vine": Object.freeze({ region: () => "右上", channels: Object.freeze([2, 4]), modes: Object.freeze(["fill-2", "stroke-4"]) }),
  "shore-waves": Object.freeze({ region: () => "底边中点", channels: Object.freeze([1, 2]), modes: Object.freeze(["fill-1", "fill-2"]) }),
  "shore-umbrella": Object.freeze({
    region: () => "左下",
    channels: Object.freeze([2, 3, 4]),
    modes: Object.freeze(["fill-2", "fill-3", "stroke-3", "fill-4", "stroke-4"]),
  }),
  "shore-palm": Object.freeze({ region: () => "右下", channels: Object.freeze([2, 4]), modes: Object.freeze(["fill-2", "fill-4"]) }),
  "shore-sun": Object.freeze({ region: () => "右上", channels: Object.freeze([3]), modes: Object.freeze(["fill-3"]) }),
  "shore-gulls": Object.freeze({ region: () => "左上海鸥", channels: Object.freeze([4]), modes: Object.freeze(["stroke-4"]) }),
});

export const ALL_THEMES = Object.freeze(["midnight", "forest", "shore"]);
export const DEFAULT_DELIVERED_THEMES = Object.freeze(["midnight", "forest", "shore"]);
const FULL_VIEWPORT_SURFACE_PARTS = Object.freeze({
  midnight: Object.freeze(["midnight-horizon"]),
  forest: Object.freeze(["forest-band", "forest-fern", "forest-pines", "forest-vine"]),
  shore: Object.freeze(["shore-waves", "shore-umbrella", "shore-palm", "shore-sun", "shore-gulls"]),
});

/** <= 400px 窄屏降级表（主方案 §4.4）：已交付场景必须保留专属主体并隐藏次要图元 */
export const XS_DEGRADATION_RULES = Object.freeze({
  forest: Object.freeze({ keep: Object.freeze(["forest-band", "forest-fern"]), hide: Object.freeze(["forest-pines", "forest-vine"]), maxCornerHeightPx: 96 }),
  shore: Object.freeze({ keep: Object.freeze(["shore-waves", "shore-umbrella"]), hide: Object.freeze(["shore-sun", "shore-palm", "shore-gulls"]), maxCornerHeightPx: 96 }),
  midnight: Object.freeze({ keep: Object.freeze(["midnight-horizon"]), hide: Object.freeze([]) }),
});

export const VIEWPORT_MATRIX = Object.freeze([
  Object.freeze({ name: "1920x1080", width: 1920, height: 1080, mobile: false }),
  Object.freeze({ name: "1440x900", width: 1440, height: 900, mobile: false }),
  Object.freeze({
    name: "1328x800_cw",
    width: 1328,
    height: 800,
    mobile: false,
    targetClientWidth: 1328,
  }),
  Object.freeze({
    name: "1327x800_cw",
    width: 1327,
    height: 800,
    mobile: false,
    targetClientWidth: 1327,
  }),
  Object.freeze({ name: "1280x800", width: 1280, height: 800, mobile: false }),
  Object.freeze({ name: "1024x768", width: 1024, height: 768, mobile: false }),
  Object.freeze({ name: "768x1024", width: 768, height: 1024, mobile: false }),
  Object.freeze({ name: "430x932", width: 430, height: 932, mobile: true }),
  Object.freeze({ name: "390x844", width: 390, height: 844, mobile: true }),
  Object.freeze({ name: "844x390", width: 844, height: 390, mobile: true }),
  Object.freeze({ name: "1440x500", width: 1440, height: 500, mobile: false }),
]);

export const ROUTE_MATRIX = Object.freeze([
  Object.freeze({ path: "/", testId: "page-home", scrolls: Object.freeze(["top", "seam60", "bottom"]) }),
  Object.freeze({ path: "/blog", testId: "page-blog", scrolls: Object.freeze(["top"]) }),
  Object.freeze({ path: "/blog/student", testId: "page-note", scrolls: Object.freeze(["top", "mid"]) }),
  Object.freeze({ path: "/awards", testId: "page-awards", scrolls: Object.freeze(["top"]) }),
  Object.freeze({ path: "/vlog", testId: "page-vlog", scrolls: Object.freeze(["top"]) }),
]);

export function validateDeliveredThemes(themes) {
  if (!Array.isArray(themes) || themes.length === 0) {
    throw new Error("deliveredThemes 不能为空");
  }
  for (const t of themes) {
    if (!ALL_THEMES.includes(t)) {
      throw new Error(`未知主题 ${JSON.stringify(t)}，允许值: ${ALL_THEMES.join(", ")}`);
    }
  }
}

export function parseDeliveredThemesArg(argv) {
  const args = argv.filter((a) => a.startsWith("--delivered-themes="));
  if (args.length === 0) return undefined;
  if (args.length > 1) {
    throw new Error("--delivered-themes= 只能传一次");
  }
  const themes = args[0]
    .slice("--delivered-themes=".length)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  validateDeliveredThemes(themes);
  return themes;
}

/** 计算循环动画关键相位采样时刻（alternate 周期 2*duration 采 0..4 共 5 点；单向采 0..3 共 4 点）。 */
export function computeAnimationSampleTimes({ duration, delay = 0, direction = "normal" }) {
  const dur = Number(duration);
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`无效的动画 duration: ${duration}`);
  }
  const d = Number(delay) || 0;
  const isAlternate = direction === "alternate" || direction === "alternate-reverse";
  const period = isAlternate ? dur * 2 : dur;
  const rawBase = d >= 0 ? d : d + Math.ceil(-d / period) * period;
  const base = rawBase === 0 ? 0 : rawBase;
  const steps = isAlternate ? 4 : 3;
  const out = [];
  for (let k = 0; k <= steps; k += 1) {
    out.push(base + (k * dur) / 4);
  }
  return out;
}

/** 按首幕/窗帘层叠规则裁剪图元可见矩形并与 [0, innerHeight] 求交（宽或高 <= 0 返回 null）。 */
export function clipDecorRectByCurtain(rect, placement, curtainTop, innerHeight) {
  if (!rect || typeof rect !== "object") return null;
  const left = Number(rect.left);
  const top = Number(rect.top);
  const right = rect.right !== undefined ? Number(rect.right) : left + Number(rect.width);
  const bottom = rect.bottom !== undefined ? Number(rect.bottom) : top + Number(rect.height);
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom)
  ) {
    return null;
  }
  const rawWidth = right - left;
  const rawHeight = bottom - top;
  if (rawWidth <= 0 || rawHeight <= 0) return null;

  let clippedTop = top;
  let clippedBottom = bottom;
  const hasCurtain = typeof curtainTop === "number" && Number.isFinite(curtainTop);

  if (placement === "hero") {
    if (hasCurtain) {
      if (clippedTop >= curtainTop) return null;
      clippedBottom = Math.min(clippedBottom, curtainTop);
    }
  } else if (placement === "curtain") {
    if (hasCurtain) {
      if (clippedBottom <= curtainTop) return null;
      clippedTop = Math.max(clippedTop, curtainTop);
    }
  } else if (placement !== "global") {
    throw new Error(`未知的主题装饰 placement: ${String(placement)}`);
  }

  if (typeof innerHeight === "number" && Number.isFinite(innerHeight)) {
    clippedTop = Math.max(0, clippedTop);
    clippedBottom = Math.min(innerHeight, clippedBottom);
  }

  const width = right - left;
  const height = clippedBottom - clippedTop;
  if (width <= 0 || height <= 0) return null;
  return { left, top: clippedTop, right, bottom: clippedBottom, width, height };
}

/** 按中心到四角距离 r = hypot(w/2, h/2) 计算整圈旋转图元扫过的圆外接正方形包围盒。 */
export function sweptSpinBoundingRect(axisAlignedRect) {
  const left = Number(axisAlignedRect.left);
  const top = Number(axisAlignedRect.top);
  const width = axisAlignedRect.width !== undefined ? Number(axisAlignedRect.width) : Number(axisAlignedRect.right) - left;
  const height = axisAlignedRect.height !== undefined ? Number(axisAlignedRect.height) : Number(axisAlignedRect.bottom) - top;
  const cx = left + width / 2;
  const cy = top + height / 2;
  const r = Math.hypot(width / 2, height / 2);
  return { left: cx - r, top: cy - r, right: cx + r, bottom: cy + r, width: r * 2, height: r * 2 };
}

/** 严格面积交集判定（容差 eps 默认为 0.5px，消除边界贴合处亚像素舍入抖动）。 */
export function rectsOverlap(a, b, eps = 0.5) {
  if (!a || !b) return false;
  const ix = Math.min(a.right ?? a.left + a.width, b.right ?? b.left + b.width) - Math.max(a.left, b.left);
  const iy = Math.min(a.bottom ?? a.top + a.height, b.bottom ?? b.top + b.height) - Math.max(a.top, b.top);
  return ix > eps && iy > eps;
}

/** 对单个（视口 × 主题 × 路由 × 滚动位置）采样快照执行全部几何、可见性与交互断言。 */
export function evaluateViewportSample(sample, options = {}) {
  const deliveredThemes = options.deliveredThemes ?? DEFAULT_DELIVERED_THEMES;
  const defaultFontSize = options.defaultFontSize !== false;
  const eps = options.eps ?? 0.5;
  const where = sample?.label ?? `${sample?.innerWidth}x${sample?.innerHeight} / ${sample?.theme} / ${sample?.route}`;

  assert.ok(sample && typeof sample === "object", `无效的视口采样对象 (${where})`);
  assert.ok(Array.isArray(sample.roots) && sample.roots.length > 0, `${where} 未挂载任何 .theme-decor 根节点`);
  assert.ok(Array.isArray(sample.parts), `${where} 缺少 parts 数组`);

  for (const root of sample.roots) {
    assert.equal(
      root.scene,
      sample.theme,
      `${where} .theme-decor[data-placement="${root.placement}"] data-scene (${root.scene}) 与当前主题 (${sample.theme}) 不一致`,
    );
    if (options.allowStatic !== true) {
      assert.equal(
        Boolean(root.hasStaticClass),
        false,
        `${where} .theme-decor--${root.placement} 意外挂上 .theme-decor--static 静态降档类，循环动画相位极值采样将被跳过`,
      );
    }
  }

  const isDelivered = deliveredThemes.includes(sample.theme);
  const expectedGutter = Math.max(0, Math.floor((sample.clientWidth - 1200) / 2 - 16));

  // 窗帘层任何时候都不得渲染 accent
  for (const part of sample.parts) {
    assert.ok(
      !(part.placement === "curtain" && part.kind === "accent"),
      `${where} 窗帘层禁止渲染 accent 图元: ${part.name}`,
    );
  }

  if (!isDelivered) {
    assert.equal(
      sample.parts.length,
      0,
      `${where} 尚未交付的占位场景 (${sample.theme}) 不应含 [data-decor-part] 图元`,
    );
    return;
  }

  // 双层非空断言 (a)：每个已挂载 .theme-decor 实例的 DOM [data-decor-part] 数量 > 0
  assert.ok(sample.parts.length > 0, `${where} 已交付主题 (${sample.theme}) 图元列表为空`);
  for (const root of sample.roots) {
    assert.ok(
      root.domPartCount > 0,
      `${where} .theme-decor--${root.placement} 内 DOM [data-decor-part] 图元数量为 0`,
    );
  }

  // clientWidth < 1328 vs >= 1328 的亮点阈值与 --decor-gutter 契约
  const accentParts = sample.parts.filter((p) => p.kind === "accent");
  if (sample.clientWidth < 1328) {
    assert.equal(
      accentParts.length,
      0,
      `${where} clientWidth=${sample.clientWidth} < 1328 时不应渲染任何 accent 图元 (实测 ${accentParts.length})`,
    );
  } else {
    for (const root of sample.roots) {
      assert.equal(
        root.gutterCss,
        `${expectedGutter}px`,
        `${where} .theme-decor--${root.placement} 的 --decor-gutter (${root.gutterCss}) 与期望值 (${expectedGutter}px) 不一致`,
      );
      if (root.placement !== "curtain") {
        const rootAccents = accentParts.filter((p) => p.placement === root.placement);
        assert.ok(
          rootAccents.length > 0,
          `${where} clientWidth=${sample.clientWidth} >= 1328 时 .theme-decor--${root.placement} 必须渲染 accent 图元`,
        );
        if (sample.theme === "midnight" && expectedGutter >= 62) {
          const moonPart = rootAccents.find(
            (p) => p.name === "midnight-moon" && p.visibility === "visible" && p.display !== "none" && (p.baseRect?.width ?? 0) > 0 && (p.baseRect?.height ?? 0) > 0,
          );
          assert.ok(moonPart, `${where} 星夜 gutter=${expectedGutter}px >= 62px 时 .theme-decor--${root.placement} 必须挂载可见圆月 midnight-moon`);
          for (const starPart of rootAccents) {
            if (starPart !== moonPart && starPart.baseRect && moonPart.baseRect) {
              assert.equal(rectsOverlap(moonPart.baseRect, starPart.baseRect, eps), false, `${where} 星夜圆月与 ${starPart.name} 包围盒相交`);
            }
          }
          if (options.requireLiveBg === true && sample.route === "/blog" && root.placement === "global") {
            assertMidnightMoonDiskPixels(moonPart.measuredDiskRgb, moonPart.measuredDiskBgRgb, where);
          }
        }
      }
    }
  }

  // 首幕 .hero-content 位于 sticky .act-hero (z-index: 0) 内，窗帘滑过其下半截时被不透明窗帘遮住
  const visibleHeroContentRect = sample.heroContentRect
    ? clipDecorRectByCurtain(sample.heroContentRect, "hero", sample.curtainTop, sample.innerHeight)
    : null;

  const visiblePartNames = new Set();
  let visiblePartCount = 0;
  let visibleAccentCount = 0;
  const innerWidth = Number(sample.innerWidth);

  for (const part of sample.parts) {
    if (isDelivered && part.kind === "surface" && sample.innerWidth > 400 && sample.innerHeight > 540) {
      assert.notEqual(
        part.display,
        "none",
        `${where} 标准视口 (>400×540) 下必交付 surface 主体 ${part.name} 不得被 display:none 隐藏`,
      );
    }
    if (part.visibility !== "visible" || part.display === "none") continue;

    if (part.name === "shore-sun") {
      assert.equal(
        Boolean(part.isSpin),
        true,
        `${where} 海滩太阳 shore-sun 必须保持旋转图元标记 isSpin=true`,
      );
    }

    const rawCandidates = [];
    if (part.isSpin) {
      const spinBases =
        Array.isArray(part.spinBaseRects) && part.spinBaseRects.length > 0
          ? part.spinBaseRects
          : part.baseRect
            ? [part.baseRect]
            : [];
      assert.ok(
        spinBases.length > 0,
        `${where} 旋转图元 ${part.name} 缺少 0deg 基准矩形 spinBaseRects/baseRect`,
      );
      assert.ok(
        (part.spinCenterDriftPx ?? 0) <= 1,
        `${where} 旋转图元 ${part.name} 四相位实测中心相对 0deg 基准中心漂移过大 (${Number(part.spinCenterDriftPx).toFixed(2)}px > 1px)，疑似偏心旋转或缺失 transform-box: fill-box`,
      );
      for (const sb of spinBases) {
        rawCandidates.push(sweptSpinBoundingRect(sb));
      }
    }
    if (Array.isArray(part.phaseRects) && part.phaseRects.length > 0) {
      rawCandidates.push(...part.phaseRects);
    } else if (part.baseRect) {
      rawCandidates.push(part.baseRect);
    }

    const clippedRects = [];
    const inViewportRects = [];
    for (const raw of rawCandidates) {
      const clipped = clipDecorRectByCurtain(
        raw,
        part.placement,
        sample.curtainTop,
        sample.innerHeight,
      );
      if (clipped && clipped.width > 0 && clipped.height > 0) {
        clippedRects.push(clipped);
        const horizWidth = Number.isFinite(innerWidth)
          ? Math.min(clipped.right, innerWidth) - Math.max(clipped.left, 0)
          : clipped.width;
        if (horizWidth > 0) {
          inViewportRects.push(clipped);
        }
      }
    }

    if (clippedRects.length === 0) continue;

    if (inViewportRects.length > 0) {
      visiblePartCount += 1;
      visiblePartNames.add(part.name);
      if (part.kind === "accent") {
        visibleAccentCount += 1;
      }

      // pointer-events: none 命中穿透检查
      assert.equal(
        Boolean(part.hitInsideDecor),
        false,
        `${where} elementFromPoint 在可见图元 ${part.name} (${part.placement}) 中心命中了 .theme-decor 子树或返回空节点，pointer-events: none 校验未通过`,
      );
    }

    const gutter = expectedGutter;
    for (const rect of clippedRects) {
      // 所有图元（含 surface 与 accent）均不得越出水平视口边界 [0, clientWidth]
      assert.ok(
        rect.left >= -eps && rect.right <= sample.clientWidth + eps,
        `${where} 图元 ${part.name} (${part.kind}/${part.placement}) 水平范围 [${rect.left.toFixed(2)}, ${rect.right.toFixed(2)}] 越出视口水平边界 [0, ${sample.clientWidth}]`,
      );

      if (part.kind === "accent") {
        const inLeftGutter = rect.left >= -eps && rect.right <= gutter + eps;
        const inRightGutter =
          rect.left >= sample.clientWidth - gutter - eps && rect.right <= sample.clientWidth + eps;
        assert.ok(
          inLeftGutter || inRightGutter,
          `${where} accent 图元 ${part.name} 水平范围 [${rect.left.toFixed(2)}, ${rect.right.toFixed(2)}] 越出外侧留白区 ([0, ${gutter}] 或 [${sample.clientWidth - gutter}, ${sample.clientWidth}])`,
        );

        for (const textRect of sample.textRects ?? []) {
          assert.equal(
            rectsOverlap(rect, textRect, eps),
            false,
            `${where} accent 图元 ${part.name} [${rect.left.toFixed(1)},${rect.top.toFixed(1)},${rect.right.toFixed(1)},${rect.bottom.toFixed(1)}] 与可见文本行框 [${textRect.left.toFixed(1)},${textRect.top.toFixed(1)},${textRect.right.toFixed(1)},${textRect.bottom.toFixed(1)}] 相交`,
          );
        }
      }

      if (!part.isBand) {
        if (visibleHeroContentRect) {
          assert.equal(
            rectsOverlap(rect, visibleHeroContentRect, eps),
            false,
            `${where} 非底边带图元 ${part.name} (${part.placement}) 与 .hero-content 相交`,
          );
        }
        if (sample.siteHeaderRect) {
          assert.equal(
            rectsOverlap(rect, sample.siteHeaderRect, eps),
            false,
            `${where} 非底边带图元 ${part.name} (${part.placement}) 与 .site-header 相交`,
          );
        }
      } else {
        if (defaultFontSize && visibleHeroContentRect) {
          assert.equal(
            rectsOverlap(rect, visibleHeroContentRect, eps),
            false,
            `${where} 默认字号下底边带 ${part.name} (${part.placement}) 与 .hero-content 相交`,
          );
        }
        assert.ok(
          typeof sample.decorBandHeight === "number" && sample.decorBandHeight > 0,
          `${where} 缺少有效的 --decor-band-h 像素高度`,
        );
        const bandMinTop = sample.innerHeight - sample.decorBandHeight - eps;
        assert.ok(
          rect.top >= bandMinTop && rect.bottom <= sample.innerHeight + eps,
          `${where} 底边带 ${part.name} 纵向范围 [${rect.top.toFixed(2)}, ${rect.bottom.toFixed(2)}] 超出视口底部 --decor-band-h 区间 [${(sample.innerHeight - sample.decorBandHeight).toFixed(2)}, ${sample.innerHeight}]`,
        );
        if (part.placement === "global") {
          assert.ok(Math.abs(rect.bottom - sample.innerHeight) <= eps, `${where} 全局底边带 ${part.name} 下缘 (${rect.bottom.toFixed(2)}) 未贴紧视口底部 innerHeight (${sample.innerHeight})`);
        }
        if (inViewportRects.length > 0) {
          assert.ok(
            rect.left >= -eps &&
              rect.right <= sample.clientWidth + eps &&
              rect.width >= sample.clientWidth - eps * 2,
            `${where} 底边带 ${part.name} 横向范围 [${rect.left.toFixed(2)}, ${rect.right.toFixed(2)}]（宽 ${rect.width.toFixed(2)}）未贴齐视口可用宽度 [0, ${sample.clientWidth}]`,
          );
        }
      }
    }

    if (part.isSpin && inViewportRects.length > 0) {
      const rootForPart = sample.roots.find((r) => r.placement === part.placement);
      const staticMode =
        options.allowStatic === true ||
        Boolean(sample.reducedMotion) ||
        Boolean(rootForPart?.hasStaticClass);
      if (!staticMode) {
        assert.ok(
          typeof part.spinCenterDriftPx === "number" && (part.spinPhaseCount ?? 4) >= 4,
          `${where} 正常动效模式下可见旋转图元 ${part.name} 缺少实际旋转动画与四相位测量（spinCenterDriftPx=${part.spinCenterDriftPx}, spinPhaseCount=${part.spinPhaseCount}）`,
        );
        assert.ok(
          typeof part.spinAngleSpanDeg === "number" && part.spinAngleSpanDeg >= 180,
          `${where} 正常动效模式下可见旋转图元 ${part.name} 四相位变换未产生有效整圈旋转角度推进（spinAngleSpanDeg=${part.spinAngleSpanDeg}）`,
        );
      }
    }

    if (part.isBand && inViewportRects.length > 0) {
      let matchedWaveLayers = null;
      if (part.name === "shore-waves") {
        assert.ok(
          Array.isArray(part.bandLayerPhaseSpans) && part.bandLayerPhaseSpans.length >= 2,
          `${where} 底边带 shore-waves 必须提交远、近双层海浪采样 bandLayerPhaseSpans`,
        );
        matchedWaveLayers = ["decor-wave--far", "decor-wave--near"].map((requiredClass) => {
          const matched = part.bandLayerPhaseSpans.find((entry) =>
            String(entry?.layer ?? "")
              .split(/\s+/)
              .includes(requiredClass),
          );
          assert.ok(
            matched && Array.isArray(matched.phaseRects) && matched.phaseRects.length > 0,
            `${where} 底边带 shore-waves 缺少必选海浪子层 (${requiredClass}) 的有效相位采样`,
          );
          return { requiredClass, matched };
        });
      }
      if (Array.isArray(part.bandLayerPhaseSpans)) {
        for (const layerEntry of part.bandLayerPhaseSpans) {
          const layerName = layerEntry?.layer ?? "wave-layer";
          const spans = Array.isArray(layerEntry?.phaseRects) ? layerEntry.phaseRects : [];
          assert.ok(
            spans.length > 0,
            `${where} 底边带 ${part.name} 子层 (${layerName}) 缺少动画相位跨度采样`,
          );
          for (const span of spans) {
            assert.ok(
              span &&
                span.width > 0 &&
                span.height > 0 &&
                span.left >= -eps &&
                span.right <= sample.clientWidth + eps &&
                span.width >= sample.clientWidth - eps * 2,
              `${where} 底边带 ${part.name} 子层 (${layerName}) 相位绘制跨度 [${Number(span?.left ?? 0).toFixed(2)}, ${Number(span?.right ?? 0).toFixed(2)}]（宽 ${Number(span?.width ?? 0).toFixed(2)}）未铺满视口可用宽度 [0, ${sample.clientWidth}]`,
            );
            assert.equal(
              span.continuousFill,
              true,
              `${where} 底边带 ${part.name} 子层 (${layerName}) 相位横向绘制存在内部断档（x=${span?.missingX ?? "?"}px 处未连续填充）`,
            );
          }
        }
      }
      if (matchedWaveLayers) {
        const rootForBand = sample.roots.find((r) => r.placement === part.placement);
        const staticBandMode =
          options.allowStatic === true ||
          Boolean(sample.reducedMotion) ||
          Boolean(rootForBand?.hasStaticClass);
        if (!staticBandMode) {
          for (const { requiredClass, matched } of matchedWaveLayers) {
            assert.ok(
              (matched.animCount ?? 0) > 0 && matched.phaseRects.length >= 2,
              `${where} 正常动效模式下底边带 shore-waves 子层 (${requiredClass}) 缺少循环位移动画与多相位采样`,
            );
            assert.ok(
              typeof matched.maxShiftPx === "number" &&
                matched.maxShiftPx >= Math.max(20, sample.clientWidth * 0.25),
              `${where} 正常动效模式下底边带 shore-waves 子层 (${requiredClass}) 跨相位横向位移不足 (maxShiftPx=${matched.maxShiftPx})`,
            );
            assert.ok(
              typeof matched.tilePeriodPx === "number" &&
                typeof matched.cycleShiftPx === "number" &&
                Math.abs(matched.tilePeriodPx - sample.clientWidth) <= 1.5 &&
                Math.abs(matched.cycleShiftPx - matched.tilePeriodPx) <= 1.5,
              `${where} 正常动效模式下底边带 shore-waves 子层 (${requiredClass}) 完整周期净位移 (${Number(matched.cycleShiftPx ?? 0).toFixed(2)}px) 未对齐单周期平铺宽度 (${Number(matched.tilePeriodPx ?? 0).toFixed(2)}px / 视口 ${sample.clientWidth}px)，循环边界将发生波形跳变`,
            );
          }
          const [farEntry, nearEntry] = matchedWaveLayers;
          assert.ok(
            farEntry.matched.durationMs > 0 &&
              nearEntry.matched.durationMs > 0 &&
              farEntry.matched.durationMs !== nearEntry.matched.durationMs,
            `${where} 正常动效模式下 shore-waves 远近双层海浪必须具备不同周期视差动画 (${farEntry.matched.durationMs}ms vs ${nearEntry.matched.durationMs}ms)`,
          );
        }
      }
    }

    if (part.kind === "surface" && inViewportRects.length > 0 && part.channelAlphas !== undefined) {
      const spec = PART_DISCERNIBILITY_SPEC[part.name];
      assert.ok(spec, `${where} 未知的 surface 主体 ${part.name} 缺少 PART_DISCERNIBILITY_SPEC 契约`);
      for (const reqCh of spec.channels) {
        assert.ok(
          Object.hasOwn(part.channelAlphas, String(reqCh)),
          `${where} 主体 ${part.name} 运行时缺失必选着色通道 decor-${reqCh}（实测通道: [${Object.keys(part.channelAlphas).join(", ")}]）`,
        );
      }
      const chKeys = Object.keys(part.channelAlphas);
      assert.ok(
        chKeys.length > 0,
        `${where} 可见 surface 主体 ${part.name} 未采集到任何有效着色通道透明度`,
      );
      const regionId = spec.region(sample);
      const region = DECOR_REGIONS[sample.theme]?.find((r) => r.id === regionId);
      if (options.requireLiveBg === true) {
        assert.ok(
          sample.liveBgMeta && sample.liveBgMeta.themeVars && sample.measuredRegionBgRgbs?.[regionId],
          `${where} 远程/实测背景门禁缺少目标文档实时底色采样 (${regionId})`,
        );
      }
      if (sample.liveBgMeta) {
        assert.equal(
          Boolean(sample.liveBgMeta.hasExternalBgUrl),
          false,
          `${where} 页面底色包含未授权的外部背景图 url(...) 覆盖，无法保证装饰可辨识度`,
        );
      }
      const fallbackVars = CACHED_THEME_VARS[sample.theme];
      const vars =
        sample.liveBgMeta?.themeVars && fallbackVars
          ? new Map([...fallbackVars, ...Object.entries(sample.liveBgMeta.themeVars).filter(([, v]) => v !== "")])
          : fallbackVars;
      assert.ok(region && vars, `${where} 主体 ${part.name} 缺少取样区域 (${regionId}) 或主题变量`);
      {
        const rootEntry = sample.roots.find((r) => r.placement === part.placement);
        const groupOpacity =
          typeof rootEntry?.sceneOpacity === "number"
            ? rootEntry.sceneOpacity
            : numberOf(vars, "decor-opacity");
        const bgs = pageBackgroundsAt(vars, region.x, region.y);
        const extraBgs = [
          ...(Array.isArray(sample.liveBgMeta?.directBgRgbs) ? sample.liveBgMeta.directBgRgbs : []),
          ...(Array.isArray(sample.measuredRegionBgRgbs?.[regionId]) ? [sample.measuredRegionBgRgbs[regionId]] : []),
        ];
        const bgNoOrb = bgs[2];
        const assertPaintDiscernible = (tag, ch, entry) => {
          const isObj = typeof entry === "object" && entry !== null;
          const effAlpha = isObj ? Number(entry.alpha ?? 0) : Number(entry ?? 0);
          assert.ok(!isObj || !entry.invalidPaint, `${where} 主体 ${part.name} ${tag} 计算着色格式不受支持或无法解析: ${entry?.invalidPaint}`);
          if (isObj) {
            assert.ok(Array.isArray(entry.rgb) && entry.rgb.length === 3, `${where} 主体 ${part.name} ${tag} 缺少解析后的绘制 RGB`);
          }
          if (options.requireLiveBg === true && effAlpha > 0) {
            assert.ok(
              isObj && entry.samplePoint && Number.isFinite(entry.samplePoint.x) && Number.isFinite(entry.samplePoint.y) && Array.isArray(entry.measuredBgRgb) && entry.measuredBgRgb.length === 3,
              `${where} 实测背景门禁缺少主体 ${part.name} ${tag} 可绘制点底色采样`,
            );
          }
          const paintRgb = isObj && Array.isArray(entry.rgb) ? entry.rgb : rgbOf(vars, `decor-${ch}`);
          const chCandidateBgs = [bgNoOrb, ...(region.y > 15 && region.y < 90 ? [bgs[3]] : []), ...extraBgs, ...(isObj && Array.isArray(entry.measuredBgRgb) ? [entry.measuredBgRgb] : [])];
          for (const candidateBg of chCandidateBgs) {
            const afterBg = compositeGroup(candidateBg, [{ rgb: paintRgb, alpha: effAlpha }], groupOpacity);
            const dBg = Math.hypot(afterBg[0] - candidateBg[0], afterBg[1] - candidateBg[1], afterBg[2] - candidateBg[2]);
            assert.ok(dBg >= 24, `${where} 主体 ${part.name} ${tag} 真实浏览器计算着色 rgb(${paintRgb.map((v) => Math.round(v)).join(",")}) × (${effAlpha.toFixed(2)} × ${groupOpacity.toFixed(2)}) 相对底色 rgb(${candidateBg.map((v) => Math.round(v)).join(",")}) 色差 dRGB=${dBg.toFixed(2)} < 24`);
          }
        };
        for (const chKey of chKeys) {
          assertPaintDiscernible(`通道 decor-${Number(chKey)}`, Number(chKey), part.channelAlphas[chKey]);
        }
        if (part.paintModes && typeof part.paintModes === "object") {
          for (const reqMode of spec.modes ?? []) {
            assert.ok(Object.hasOwn(part.paintModes, reqMode), `${where} 主体 ${part.name} 运行时缺失必选绘制方式 decor-${reqMode}`);
          }
          for (const [modeKey, modeEntry] of Object.entries(part.paintModes)) {
            assertPaintDiscernible(`绘制方式 decor-${modeKey}`, Number(modeKey.slice(-1)), modeEntry);
          }
        }
      }
    }
  }

  if (visibleAccentCount > 0) {
    assert.ok(
      Array.isArray(sample.textRects) && sample.textRects.length > 0,
      `${where} 存在可见 accent 图元但采集到的可见文本行框 textRects 为空，拒绝空转通过`,
    );
  }

  assert.ok(
    visiblePartCount > 0,
    `${where} 整页经窗帘与视口裁剪后不存在可见宽高 > 0 的可见图元（可能为空或 0×0 矩形）`,
  );

  if (
    isDelivered &&
    sample.innerWidth > 400 &&
    sample.innerHeight > 540 &&
    sample.svgTextRectCount !== undefined
  ) {
    for (const reqPart of FULL_VIEWPORT_SURFACE_PARTS[sample.theme] ?? []) {
      assert.ok(
        visiblePartNames.has(reqPart),
        `${where} 标准视口 (>400×540) 必须呈现必交付主体 ${reqPart}，实测可见集合: [${[...visiblePartNames].join(", ")}]`,
      );
    }
  }

  // <= 400px 窄屏降级表核验（主体高度同时覆盖 baseRect 与全部 phaseRects 包络极值）
  if (sample.innerWidth <= 400 && Object.hasOwn(XS_DEGRADATION_RULES, sample.theme)) {
    const rule = XS_DEGRADATION_RULES[sample.theme];
    for (const requiredName of rule.keep) {
      assert.ok(
        visiblePartNames.has(requiredName),
        `${where} <= 400px 窄屏必须保留主体 ${requiredName} 可见，实测可见集合: [${[...visiblePartNames].join(", ")}]`,
      );
      if (!requiredName.endsWith("-band")) {
        const matchingParts = sample.parts.filter(
          (p) =>
            p.name === requiredName &&
            !p.isBand &&
            p.visibility === "visible" &&
            p.display !== "none",
        );
        for (const mp of matchingParts) {
          const envelopeRects = [
            ...(mp.baseRect ? [mp.baseRect] : []),
            ...(Array.isArray(mp.phaseRects) ? mp.phaseRects : []),
          ];
          if (rule.maxCornerHeightPx) {
            const maxHeight = envelopeRects.reduce(
              (acc, r) => Math.max(acc, Number(r?.height) || 0),
              0,
            );
            assert.ok(
              maxHeight <= rule.maxCornerHeightPx + eps,
              `${where} <= 400px 窄屏主体 ${requiredName} 包络最大高度 (${maxHeight}) 超过上限 ${rule.maxCornerHeightPx}px`,
            );
          }
          if (rule.maxWidthPx) {
            const maxWidth = envelopeRects.reduce(
              (acc, r) => Math.max(acc, Number(r?.width) || 0),
              0,
            );
            assert.ok(
              maxWidth <= rule.maxWidthPx + eps,
              `${where} <= 400px 窄屏主体 ${requiredName} 包络最大宽度 (${maxWidth}) 超过上限 ${rule.maxWidthPx}px`,
            );
          }
        }
      }
    }
    for (const hiddenName of rule.hide) {
      assert.equal(
        visiblePartNames.has(hiddenName),
        false,
        `${where} <= 400px 窄屏应隐藏图元 ${hiddenName}，但实测仍可见`,
      );
    }
  }
}

/**
 * 核对首页首幕（hero）与窗帘（curtain）两份同名 surface 图元在窗帘交界处的动画同步、包围盒对齐与视口底基准。
 */
export function evaluateCurtainSeamAlignment(seamSample, options = {}) {
  const where = seamSample?.label ?? "curtain-seam";
  assert.ok(seamSample && typeof seamSample === "object", `无效的窗帘交界样本 (${where})`);
  assert.equal(
    Boolean(seamSample.hasStaticDecor),
    false,
    `${where} 窗帘交界检查期间 .theme-decor 意外处于 .theme-decor--static 静态降档态`,
  );
  assert.ok(
    typeof seamSample.innerHeight === "number" && seamSample.innerHeight > 0,
    `${where} 缺少有效的 innerHeight`,
  );
  if (seamSample.expectTallHero) {
    assert.ok(
      typeof seamSample.actHeroHeight === "number" &&
        seamSample.actHeroHeight > seamSample.innerHeight,
      `${where} 超高首幕前置条件未满足: actHeroHeight=${seamSample.actHeroHeight}, innerHeight=${seamSample.innerHeight}`,
    );
  }
  assert.ok(
    Array.isArray(seamSample.pairs) && seamSample.pairs.length > 0,
    `${where} 缺少首幕/窗帘 surface 图元配对列表`,
  );
  if (seamSample.heroScene !== undefined || seamSample.curtainScene !== undefined) {
    assert.equal(
      seamSample.heroScene,
      seamSample.curtainScene,
      `${where} 首幕 (${seamSample.heroScene}) 与窗帘 (${seamSample.curtainScene}) data-scene 不一致`,
    );
  }
  if (typeof options.expectedClientWidth === "number") {
    assert.equal(
      seamSample.clientWidth,
      options.expectedClientWidth,
      `${where} 窗帘交界实测 clientWidth (${seamSample.clientWidth}) 与目标内容宽度 (${options.expectedClientWidth}) 不一致`,
    );
  }
  if (options.expectedTheme) {
    assert.ok(
      seamSample.documentTheme === options.expectedTheme &&
        seamSample.heroScene === options.expectedTheme &&
        seamSample.curtainScene === options.expectedTheme,
      `${where} 窗帘交界实际渲染主题 (doc=${seamSample.documentTheme}, hero=${seamSample.heroScene}, curtain=${seamSample.curtainScene}) 与请求主题 (${options.expectedTheme}) 不一致`,
    );
    for (const pair of seamSample.pairs) {
      assert.ok(
        String(pair.part).startsWith(`${options.expectedTheme}-`),
        `${where} 请求主题 (${options.expectedTheme}) 下采到其他主题图元: ${pair.part}`,
      );
    }
  }

  let visiblePairCount = 0;
  let totalAnimationsChecked = 0;
  for (const pair of seamSample.pairs) {
    const heroEmpty = pair.heroRect.width <= 0 || pair.heroRect.height <= 0;
    const curtainEmpty = pair.curtainRect.width <= 0 || pair.curtainRect.height <= 0;
    assert.equal(
      heroEmpty,
      curtainEmpty,
      `${where} 图元 ${pair.part} 在首幕与窗帘的显隐状态不一致`,
    );

    assert.ok(Array.isArray(pair.animations), `${where} 图元 ${pair.part} 缺少 animations 列表`);
    for (const anim of pair.animations) {
      totalAnimationsChecked += 1;
      assert.ok(
        anim.hero &&
          anim.curtain &&
          anim.hero.startTime !== null &&
          anim.curtain.startTime !== null &&
          Number.isFinite(anim.hero.startTime) &&
          Number.isFinite(anim.curtain.startTime),
        `${where} 图元 ${pair.part} 循环动画 startTime 为空: ${JSON.stringify(anim)}`,
      );
      assert.ok(
        Math.abs(anim.hero.startTime - anim.curtain.startTime) < 1,
        `${where} 图元 ${pair.part} 首幕与窗帘动画 startTime 差值 >= 1ms (${anim.hero.startTime} vs ${anim.curtain.startTime})`,
      );
      assert.equal(anim.hero.duration, anim.curtain.duration, `${where} 图元 ${pair.part} 首幕与窗帘动画 duration 不一致`);
      assert.equal(anim.hero.delay, anim.curtain.delay, `${where} 图元 ${pair.part} 首幕与窗帘动画 delay 不一致`);
      if (anim.hero.direction !== undefined || anim.curtain.direction !== undefined) {
        assert.equal(anim.hero.direction, anim.curtain.direction, `${where} 图元 ${pair.part} 首幕与窗帘动画 direction 不一致`);
      }
    }

    if (heroEmpty) continue;
    visiblePairCount += 1;

    for (const key of ["top", "left", "width", "height"]) {
      const diff = Math.abs(pair.heroRect[key] - pair.curtainRect[key]);
      assert.ok(
        diff < 0.5,
        `${where} 图元 ${pair.part} 首幕与窗帘对齐偏差超标: ${key} 差 ${diff.toFixed(3)}px (hero=${pair.heroRect[key]}, curtain=${pair.curtainRect[key]})`,
      );
    }

    if (pair.isBand || String(pair.part).endsWith("-band")) {
      const heroBottom = pair.heroRect.bottom ?? pair.heroRect.top + pair.heroRect.height;
      const curtainBottom =
        pair.curtainRect.bottom ?? pair.curtainRect.top + pair.curtainRect.height;
      assert.ok(
        Math.abs(heroBottom - seamSample.innerHeight) < 0.5,
        `${where} 首幕底边带 ${pair.part} 下缘 (${heroBottom}) 未贴紧视口底部 innerHeight (${seamSample.innerHeight})`,
      );
      assert.ok(
        Math.abs(curtainBottom - seamSample.innerHeight) < 0.5,
        `${where} 窗帘底边带 ${pair.part} 下缘 (${curtainBottom}) 未贴紧视口底部 innerHeight (${seamSample.innerHeight})`,
      );
    }
  }

  assert.ok(visiblePairCount > 0, `${where} 首幕与窗帘没有任何可见的对齐 surface 图元对`);

  const expectAnimations = options.expectAnimations ?? seamSample.expectAnimations ?? true;
  if (expectAnimations) {
    assert.ok(
      totalAnimationsChecked > 0,
      `${where} 首幕与窗帘未检出任何运行态循环动画（可能意外触发了 static/减动降档或动画丢失）`,
    );
    for (const pair of seamSample.pairs) {
      const heroEmpty = pair.heroRect.width <= 0 || pair.heroRect.height <= 0;
      if (!heroEmpty && pair.part === "shore-waves") {
        assert.ok(
          pair.animations.length >= 2 &&
            pair.animations[0]?.hero?.duration !== pair.animations[1]?.hero?.duration,
          `${where} 首幕/窗帘底边带 shore-waves 在正常动效模式下必须具备远近双层独立视差循环动画（实测 ${pair.animations.length} 个）`,
        );
      }
    }
  }

  if (seamSample.bottomScrollBands) {
    const b = seamSample.bottomScrollBands;
    assert.ok(
      Math.abs(b.heroBandBottom - b.innerHeight) < 0.5,
      `${where} 页面滚到底部时首幕底边带下缘 (${b.heroBandBottom}) 偏离 innerHeight (${b.innerHeight})`,
    );
    assert.ok(
      Math.abs(b.curtainBandBottom - b.innerHeight) < 0.5,
      `${where} 页面滚到底部时窗帘底边带下缘 (${b.curtainBandBottom}) 偏离 innerHeight (${b.innerHeight})`,
    );
  }
}

function maxRgbChannelDiff(a, b) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

/** 验证首幕/窗帘异色测试下，窗帘交界线上方像素来自首幕图元，下方像素来自窗帘图元。 */
export function evaluateSeamPaintPixels(pixelSample, { tolerance = 35 } = {}) {
  assert.ok(pixelSample && typeof pixelSample === "object", "缺少像素裁剪样本");
  const { curtainTop, aboveY, belowY, expectedHeroRgb, expectedCurtainRgb, aboveRgb, belowRgb } = pixelSample;
  assert.ok(
    aboveY < curtainTop && belowY > curtainTop,
    `采样纵坐标必须跨过窗帘交界线: aboveY=${aboveY}, curtainTop=${curtainTop}, belowY=${belowY}`,
  );
  assert.ok(maxRgbChannelDiff(expectedHeroRgb, expectedCurtainRgb) > tolerance * 2, "测试填充色区分度不足");
  assert.ok(
    maxRgbChannelDiff(aboveRgb, expectedHeroRgb) <= tolerance,
    `窗帘交界线上方像素 (${JSON.stringify(aboveRgb)}) 未命中首幕测试色 (${JSON.stringify(expectedHeroRgb)})，疑似 .acts-curtain clip-path 失效漏色`,
  );
  assert.ok(
    maxRgbChannelDiff(belowRgb, expectedCurtainRgb) <= tolerance,
    `窗帘交界线下方像素 (${JSON.stringify(belowRgb)}) 未命中窗帘测试色 (${JSON.stringify(expectedCurtainRgb)})`,
  );
}
