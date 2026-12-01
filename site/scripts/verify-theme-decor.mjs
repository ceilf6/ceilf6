#!/usr/bin/env node
/**
 * 主题装饰层（ThemeDecor）真实浏览器几何、对齐与交互门禁。
 *
 * 零新增 npm 依赖：复用 `verify-aurora-contrast.mjs` 的 Chrome CDP 与静态资源服务，
 * 同时导出全部纯几何/相位/像素判定函数供 `verify-theme-decor.test.mjs` 对正例与 8 类反例单测直测。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import {
  connectCdp,
  findChromeBinary,
  launchChromeWithCdp,
  startStaticDistServer,
} from "./verify-aurora-contrast.mjs";
import { assertThemeSwitched, buildThemeSwitchExpression } from "./aurora-theme-switch.mjs";

export { connectCdp, findChromeBinary, launchChromeWithCdp, startStaticDistServer };

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const DIST_DIR = resolve(SITE_DIR, "dist");

export const ALL_THEMES = Object.freeze(["midnight", "forest", "shore"]);
export const DEFAULT_DELIVERED_THEMES = Object.freeze(["forest"]);

/** <= 400px 窄屏降级表（主方案 §4.4）：已交付场景必须保留专属主体并隐藏次要图元 */
export const XS_DEGRADATION_RULES = Object.freeze({
  forest: Object.freeze({
    keep: Object.freeze(["forest-band", "forest-fern"]),
    hide: Object.freeze(["forest-pines", "forest-vine"]),
    maxCornerHeightPx: 96,
  }),
  shore: Object.freeze({
    keep: Object.freeze(["shore-band", "shore-umbrella"]),
    hide: Object.freeze(["shore-sun", "shore-palm", "shore-gulls"]),
    maxCornerHeightPx: 96,
  }),
  midnight: Object.freeze({
    keep: Object.freeze(["midnight-moon"]),
    hide: Object.freeze([]),
    maxCornerHeightPx: 48,
  }),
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

// ---------- 纯几何与相位采样函数（同时序列化进页面探针，保持唯一真值源） ----------

/**
 * 计算循环动画的关键相位采样时刻（单位与 duration/delay 一致，Web Animations 为毫秒）。
 * - alternate / alternate-reverse 的完整周期为 2 * duration；以偶迭代起点对齐正向 0 -> 1 区间，
 *   采样 k = 0..4 共 5 个时刻（覆盖 0、1/4、1/2、3/4、1，确保负延迟下同样命中两端极值）。
 * - 单向动画采样 k = 0..3 共 4 个时刻。
 */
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

/**
 * 按首页首幕/窗帘层叠与裁剪规则求图元在当前视口内的可见矩形：
 * - hero：下缘被不透明 `.acts-curtain` 遮挡，裁到 Math.min(rect.bottom, curtainTop)；
 * - curtain：受 `.acts-curtain { clip-path: inset(0) }` 裁剪，上缘裁到 Math.max(rect.top, curtainTop)；
 * - global：不受窗帘裁剪；
 * 最后统一与当前视口纵向 [0, innerHeight] 求可见交集，宽或高 <= 0 返回 null。
 */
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

  return {
    left,
    top: clippedTop,
    right,
    bottom: clippedBottom,
    width,
    height,
  };
}

/**
 * 针对 transform-origin: 50% 50% 的整圈旋转图元（调用前已将旋转置回 0deg 基准时刻 base），
 * 按中心到四角距离 r = hypot(width / 2, height / 2) 计算旋转扫过的圆外接正方形包围盒。
 */
export function sweptSpinBoundingRect(axisAlignedRect) {
  const left = Number(axisAlignedRect.left);
  const top = Number(axisAlignedRect.top);
  const width =
    axisAlignedRect.width !== undefined
      ? Number(axisAlignedRect.width)
      : Number(axisAlignedRect.right) - left;
  const height =
    axisAlignedRect.height !== undefined
      ? Number(axisAlignedRect.height)
      : Number(axisAlignedRect.bottom) - top;
  const cx = left + width / 2;
  const cy = top + height / 2;
  const r = Math.hypot(width / 2, height / 2);
  return {
    left: cx - r,
    top: cy - r,
    right: cx + r,
    bottom: cy + r,
    width: r * 2,
    height: r * 2,
  };
}

/** 严格面积交集判定（容差 eps 默认为 0.5px，消除边界贴合处亚像素舍入抖动）。 */
export function rectsOverlap(a, b, eps = 0.5) {
  if (!a || !b) return false;
  const aRight = a.right ?? a.left + a.width;
  const aBottom = a.bottom ?? a.top + a.height;
  const bRight = b.right ?? b.left + b.width;
  const bBottom = b.bottom ?? b.top + b.height;
  const ix = Math.min(aRight, bRight) - Math.max(a.left, b.left);
  const iy = Math.min(aBottom, bBottom) - Math.max(a.top, b.top);
  return ix > eps && iy > eps;
}

/**
 * 对单个（视口 × 主题 × 路由 × 滚动位置）采样快照执行全部几何、可见性与交互断言。
 */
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
    if (part.visibility !== "visible" || part.display === "none") continue;

    const rawCandidates = [];
    if (part.isSpin) {
      assert.ok(part.baseRect, `${where} 旋转图元 ${part.name} 缺少 0deg 基准矩形 baseRect`);
      rawCandidates.push(sweptSpinBoundingRect(part.baseRect));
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
      }
    }
  }

  if (visibleAccentCount > 0) {
    assert.ok(
      Array.isArray(sample.textRects) && sample.textRects.length > 0,
      `${where} 存在可见 accent 图元但采集到的可见文本行框 textRects 为空，拒绝空转通过`,
    );
  }

  // 双层非空断言 (b)：整页裁剪后的可见图元集合（首页为 hero ∪ curtain，二级页为 global）至少 1 个可见且宽高 > 0
  assert.ok(
    visiblePartCount > 0,
    `${where} 整页经窗帘与视口裁剪后不存在可见宽高 > 0 的可见图元（可能为空或 0×0 矩形）`,
  );

  // <= 400px 窄屏降级表核验
  if (sample.innerWidth <= 400 && Object.hasOwn(XS_DEGRADATION_RULES, sample.theme)) {
    const rule = XS_DEGRADATION_RULES[sample.theme];
    for (const requiredName of rule.keep) {
      assert.ok(
        visiblePartNames.has(requiredName),
        `${where} <= 400px 窄屏必须保留主体 ${requiredName} 可见，实测可见集合: [${[...visiblePartNames].join(", ")}]`,
      );
      if (!requiredName.endsWith("-band") && rule.maxCornerHeightPx) {
        const matchingParts = sample.parts.filter(
          (p) => p.name === requiredName && p.visibility === "visible" && p.display !== "none",
        );
        for (const mp of matchingParts) {
          if (mp.baseRect) {
            assert.ok(
              mp.baseRect.height <= rule.maxCornerHeightPx + eps,
              `${where} <= 400px 窄屏主体 ${requiredName} 高度 (${mp.baseRect.height}) 超过上限 ${rule.maxCornerHeightPx}px`,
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
      assert.equal(
        anim.hero.duration,
        anim.curtain.duration,
        `${where} 图元 ${pair.part} 首幕与窗帘动画 duration 不一致 (${anim.hero.duration} vs ${anim.curtain.duration})`,
      );
      assert.equal(
        anim.hero.delay,
        anim.curtain.delay,
        `${where} 图元 ${pair.part} 首幕与窗帘动画 delay 不一致 (${anim.hero.delay} vs ${anim.curtain.delay})`,
      );
      if (anim.hero.direction !== undefined || anim.curtain.direction !== undefined) {
        assert.equal(
          anim.hero.direction,
          anim.curtain.direction,
          `${where} 图元 ${pair.part} 首幕与窗帘动画 direction 不一致`,
        );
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

/**
 * 验证在首幕/窗帘同名图元注入异色纯色测试样式后，窗帘交界线上方像素来自首幕图元，下方像素来自窗帘图元
 * （若 `.acts-curtain` 丢失 `clip-path: inset(0)`，窗帘内 fixed 图元会泄漏到交界线上方并在此处立即失败）。
 */
export function evaluateSeamPaintPixels(pixelSample, { tolerance = 35 } = {}) {
  assert.ok(pixelSample && typeof pixelSample === "object", "缺少像素裁剪样本");
  const {
    curtainTop,
    aboveY,
    belowY,
    expectedHeroRgb,
    expectedCurtainRgb,
    aboveRgb,
    belowRgb,
  } = pixelSample;
  assert.ok(
    aboveY < curtainTop && belowY > curtainTop,
    `采样纵坐标必须跨过窗帘交界线: aboveY=${aboveY}, curtainTop=${curtainTop}, belowY=${belowY}`,
  );
  assert.ok(
    maxRgbChannelDiff(expectedHeroRgb, expectedCurtainRgb) > tolerance * 2,
    "测试填充色区分度不足",
  );

  const aboveDiff = maxRgbChannelDiff(aboveRgb, expectedHeroRgb);
  assert.ok(
    aboveDiff <= tolerance,
    `窗帘交界线上方像素 (${JSON.stringify(aboveRgb)}) 未命中首幕测试色 (${JSON.stringify(expectedHeroRgb)})，疑似 .acts-curtain clip-path 失效漏色`,
  );

  const belowDiff = maxRgbChannelDiff(belowRgb, expectedCurtainRgb);
  assert.ok(
    belowDiff <= tolerance,
    `窗帘交界线下方像素 (${JSON.stringify(belowRgb)}) 未命中窗帘测试色 (${JSON.stringify(expectedCurtainRgb)})`,
  );
}

/** 零外部依赖解码 Chromium `Page.captureScreenshot({ format: "png" })` 输出的 8-bit RGB/RGBA PNG。 */
export function decodePngRgba(pngBuffer) {
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("无效的 PNG 字节流签名");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`PNG chunk ${type} 长度越界`);
    const chunk = buf.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(
      `不支持的 PNG 格式参数: ${width}x${height} bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`,
    );
  }
  if (colorType !== 6 && colorType !== 2) {
    throw new Error(`不支持的 PNG colorType=${colorType}（仅支持 RGB=2 / RGBA=6）`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const expectedLen = height * (stride + 1);
  if (raw.length < expectedLen) {
    throw new Error(`解压后 PNG 扫描线长度不足: ${raw.length} < ${expectedLen}`);
  }

  const rgba = new Uint8Array(width * height * 4);
  let prevRow = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const curRow = new Uint8Array(stride);
    for (let i = 0; i < stride; i += 1) {
      const x = raw[rowStart + 1 + i];
      const a = i >= bpp ? curRow[i - bpp] : 0;
      const b = prevRow[i];
      const c = i >= bpp ? prevRow[i - bpp] : 0;
      if (filter === 0) {
        curRow[i] = x;
      } else if (filter === 1) {
        curRow[i] = (x + a) & 0xff;
      } else if (filter === 2) {
        curRow[i] = (x + b) & 0xff;
      } else if (filter === 3) {
        curRow[i] = (x + ((a + b) >> 1)) & 0xff;
      } else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        curRow[i] = (x + pr) & 0xff;
      } else {
        throw new Error(`未知的 PNG 扫描线滤波器类型: ${filter}`);
      }
    }
    for (let px = 0; px < width; px += 1) {
      const src = px * bpp;
      const dst = (y * width + px) * 4;
      rgba[dst] = curRow[src];
      rgba[dst + 1] = curRow[src + 1];
      rgba[dst + 2] = curRow[src + 2];
      rgba[dst + 3] = bpp === 4 ? curRow[src + 3] : 255;
    }
    prevRow = curRow;
  }

  return { width, height, rgba };
}

function readPngRgbAt(decoded, x, y) {
  const ix = Math.max(0, Math.min(decoded.width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(decoded.height - 1, Math.round(y)));
  const idx = (iy * decoded.width + ix) * 4;
  return [decoded.rgba[idx], decoded.rgba[idx + 1], decoded.rgba[idx + 2]];
}

// ---------- 浏览器编排与 CDP 探针 ----------

/**
 * 主矩阵与非降档专项预置脚本：
 * 1. 跳过首次开屏；
 * 2. 对 requestAnimationFrame 时间戳做单帧上限封顶（<= 16ms），防止高频 setDeviceMetricsOverride
 *    视口重排偶发长帧误触发 useFxProbeStart 将页面降档为 lite（真实 ~20fps 降档由专项 5 独立验证）。
 */
const PRELOAD_SKIP_SPLASH_SCRIPT = `(() => {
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
const PRELOAD_CLASSIC_SCROLLBAR_SCRIPT = `(() => {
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
const PRELOAD_20FPS_RAF_THROTTLE_SCRIPT = `(() => {
  try {
    sessionStorage.setItem("wjh-splash-seen", "1");
  } catch {}
  (${install20FpsRafThrottle.toString()})(window, { frameMs: 50 });
})();`;

function parseDeliveredThemesArg(argv) {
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

/**
 * 等待页面完全就绪：
 * 1. 开屏层已卸载；
 * 2. 目标 `[data-testid]` 出现且非 Suspense `.route-loading`；
 * 3. 不存在 `.theme-decor.is-unsettled`、`.theme-decor.is-entering`、`.theme-decor.is-leaving`；
 * 4. 所有 `.page-shell` 的 `computedStyle.transform === "none"`；
 * 5. `/` 额外等待首张 README 卡片 SVG `<text>` 加载完成；`/blog/student` 额外等待引用与链接就绪。
 */
async function waitForRouteReady(cdp, routeSpec, timeoutMs = 15000, step = "") {
  const specJson = JSON.stringify({ path: routeSpec.path, testId: routeSpec.testId });
  await evalInPage(
    cdp,
    `new Promise((resolveReady, rejectReady) => {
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
    })`,
    { awaitPromise: true, timeoutMs: timeoutMs + 3000, step: step || `waitForRouteReady(${routeSpec.path})` },
  );
}

const WAIT_TWO_FRAMES_EXPR = `new Promise((r) => {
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
 * 设置视口尺寸；当指定 `targetClientWidth`（如 1327 / 1328）时，按实测滚动条占宽自动补偿，
 * 直到 `document.documentElement.clientWidth === targetClientWidth`，并等待 ResizeObserver 刷新完成。
 */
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

/** 在页面内按给定滚动模式定位，并等待固定顶栏/GSAP 入场与两帧渲染稳定 */
async function applyScrollPosition(cdp, scrollMode, step = "") {
  await evalInPage(
    cdp,
    `(() => {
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
    })()`,
    { awaitPromise: true, step: step || `applyScroll(${scrollMode})` },
  );
}

/**
 * 构建注入浏览器执行的视口几何采样表达式：
 * 直接注入 Node 端已单测的 `computeAnimationSampleTimes` 与 `clipDecorRectByCurtain`，确保零实现漂移。
 */
function buildCollectViewportSampleExpression({ label, route, theme }) {
  return `(() => {
    const computeAnimationSampleTimes = ${computeAnimationSampleTimes.toString()};
    const clipDecorRectByCurtain = ${clipDecorRectByCurtain.toString()};

    const toPlainRect = (r) => ({
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    });

    const unionRects = (rects) => {
      const nonEmpty = rects.filter((r) => r && r.width > 0 && r.height > 0);
      if (nonEmpty.length === 0) return rects[0] ? toPlainRect(rects[0]) : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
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

    const measureDecorPartRect = (partEl, animTargets) => {
      const boxes = [partEl.getBoundingClientRect()];
      for (const t of animTargets) {
        if (t && t !== partEl && typeof t.getBoundingClientRect === "function") {
          boxes.push(t.getBoundingClientRect());
        }
      }
      return unionRects(boxes);
    };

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

    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const clientWidth = document.documentElement.clientWidth;
    const gutter = Math.max(0, Math.floor((clientWidth - 1200) / 2 - 16));

    // 通过零副作用离屏节点由浏览器自身解析 --decor-band-h 的 clamp() 与媒体查询实测像素值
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

    // 采集页面全部可见文本行框（含 README 卡片内联 SVG <text>，注意 .readme-card-graphic 带 aria-hidden="true"，绝不可按 aria-hidden 过滤）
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

        // 只拨动 .decor-part 子树内 iterations === Infinity 的循环动画
        const infiniteAnims = partEl
          .getAnimations({ subtree: true })
          .filter((a) => a.effect && typeof a.effect.getTiming === "function" && a.effect.getTiming().iterations === Infinity);
        const animTargets = infiniteAnims.map((a) => a.effect?.target).filter(Boolean);
        const isSpin =
          partEl.classList.contains("decor-spin") ||
          Boolean(partEl.querySelector(".decor-spin")) ||
          infiniteAnims.some((a) => a.animationName === "decorSpin");

        // 在拨动动画前先对当前可见区域中心执行 elementFromPoint 穿透校验
        let hitInsideDecor = false;
        if (visibility === "visible" && display !== "none") {
          const liveClipped = clipDecorRectByCurtain(
            measureDecorPartRect(partEl, animTargets),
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
        const phaseRects = [];
        try {
          if (display === "none") {
            baseRect = toPlainRect(partEl.getBoundingClientRect());
            phaseRects.push(baseRect);
          } else if (isSpin && infiniteAnims.length > 0) {
            for (const anim of infiniteAnims) {
              const t = anim.effect.getTiming();
              const [baseTime] = computeAnimationSampleTimes({
                duration: Number(t.duration),
                delay: Number(t.delay) || 0,
                direction: t.direction || "normal",
              });
              anim.pause();
              anim.currentTime = baseTime;
            }
            baseRect = measureDecorPartRect(partEl, animTargets);
            phaseRects.push(baseRect);
          } else if (infiniteAnims.length > 0) {
            // 逐个采样循环动画相位极值
            baseRect = measureDecorPartRect(partEl, animTargets);
            for (const anim of infiniteAnims) {
              const t = anim.effect.getTiming();
              const sampleTimes = computeAnimationSampleTimes({
                duration: Number(t.duration),
                delay: Number(t.delay) || 0,
                direction: t.direction || "normal",
              });
              anim.pause();
              for (const st of sampleTimes) {
                anim.currentTime = st;
                phaseRects.push(measureDecorPartRect(partEl, animTargets));
              }
            }
          } else {
            baseRect = measureDecorPartRect(partEl, animTargets);
            phaseRects.push(baseRect);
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

/**
 * 专项检查 3a：在未经相位拨动的全新重载页面上测量首幕与窗帘交界处的动画同步与矩形对齐。
 */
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
        return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`,
      { awaitPromise: true },
    );
  }

  // 滚到窗帘上缘位于视口 60% 高度处
  await applyScrollPosition(cdp, "seam60");

  const seamSample = await evalInPage(
    cdp,
    `(() => {
      const toPlainRect = (r) => ({
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      });
      const unionRects = (rects) => {
        const nonEmpty = rects.filter((r) => r && r.width > 0 && r.height > 0);
        if (nonEmpty.length === 0) return rects[0] ? toPlainRect(rects[0]) : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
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
          .filter((a) => a.effect && typeof a.effect.getTiming === "function" && a.effect.getTiming().iterations === Infinity);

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
          "首幕与窗帘 surface 图元总数不一致: " +
            heroSurfaces.length +
            " vs " +
            curtainSurfaces.length,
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
        // 在暂停前读取运行态下的 startTime 与 timing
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

      // 用同一个文档时间点 now 暂停全部动画并保留各自真实的 startTime 与 delay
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

      // 继续滚到页面最底部，校验两份底边带布局矩形下缘在底部同样贴紧 innerHeight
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
    })()`,
  );

  evaluateCurtainSeamAlignment(seamSample);
  return {
    label,
    innerHeight: seamSample.innerHeight,
    actHeroHeight: seamSample.actHeroHeight,
    pairCount: seamSample.pairs.length,
  };
}

/**
 * 专项检查 3b：动态二分左下主体（或底边带）并截图采样交界线上下像素，含移除 `.acts-curtain` `clip-path` 的必败反例自检。
 */
async function runSeamPaintPixelCheck(cdp, serverOrigin) {
  await applyViewport(cdp, { name: "1440x900", width: 1440, height: 900, mobile: false });
  await evalInPage(
    cdp,
    `window.localStorage.setItem("wjh-theme", "forest"); document.cookie = "wjh_theme=forest;path=/";`,
  );
  await navigateTo(cdp, `${serverOrigin}/`);
  await reloadPage(cdp);
  await waitForRouteReady(cdp, ROUTE_MATRIX[0]);

  const setupInfo = await evalInPage(
    cdp,
    `(() => {
      // 暂停左下主体与窗帘同名图元的摆动动画在同一时刻，确保上下两半路径严丝合缝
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

        // 从垂直中线 midY 起向两侧微调搜索填充路径连续穿过 [y - dy, y + dy] 的列（优先选 x < 20 避开 .readme-section）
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

      // 动态滚动使 .acts-curtain 上缘精确穿过 targetSeamY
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
    })()`,
    { awaitPromise: true },
  );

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

  // 浏览器实测反例：临时移除 .acts-curtain 的 clip-path，窗帘绿将越过交界线覆盖上方像素，必须触发失败
  await evalInPage(
    cdp,
    `(() => {
      const curtain = document.querySelector(".acts-curtain");
      curtain.style.clipPath = "none";
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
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
 * 执行完整的主题装饰浏览器门禁：
 * - 三主题 × 11 视口 × 5 路由（首页含顶部/60% 窗帘交界/底部三档滚动）全量扫描；
 * - 6 项专项浏览器检查。
 */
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
      await applyViewport(cdp, VIEWPORT_MATRIX[1]); // 1440x900 初始导航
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
            );
            evaluateViewportSample(sample, { deliveredThemes });
            totalSamplesChecked += 1;

            // 记录专项 1：1327 vs 1328 实测 clientWidth 阈值翻转与 --decor-gutter: 48px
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

    // 显式核对专项 1 结果：1327 下三主题均为 0，1328 下已交付主题 > 0 且 --decor-gutter 为 48px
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
    await applyViewport(cdp, VIEWPORT_MATRIX[0]); // 1920x1080
    await evalInPage(
      cdp,
      `window.localStorage.setItem("wjh-theme", "forest"); document.cookie = "wjh_theme=forest;path=/";`,
    );
    await navigateTo(cdp, `${server.origin}/`);
    await reloadPage(cdp);
    await waitForRouteReady(cdp, ROUTE_MATRIX[0]);

    const readmeOverlapInfo = await evalInPage(
      cdp,
      `new Promise((resolveAlign, rejectAlign) => {
        const heroAccent = document.querySelector('.theme-decor--hero [data-decor-kind="accent"]');
        const firstCardSvgText = document.querySelector('.readme-card.is-loaded svg text');
        if (!heroAccent || !firstCardSvgText) {
          rejectAlign(new Error('1920x1080 缺少首幕亮点或已加载 README 卡片 SVG <text>'));
          return;
        }
        const accentRect = heroAccent.getBoundingClientRect();
        const targetY = accentRect.top + accentRect.height / 2;
        const textRect = firstCardSvgText.getBoundingClientRect();
        const textCenterY = textRect.top + textRect.height / 2;
        window.scrollTo(0, Math.max(0, window.scrollY + (textCenterY - targetY)));

        // 等待 .act-cards 的 GSAP ScrollTrigger 0.7s 入场动画彻底结束（opacity=1 且 transform=none）
        const actCards = document.querySelector('.act-cards');
        const deadline = performance.now() + 5000;
        const poll = () => {
          const cs = actCards ? getComputedStyle(actCards) : null;
          if (!cs || (parseFloat(cs.opacity) >= 0.99 && cs.transform === 'none')) {
            // GSAP clearProps 消除初始 y:44 偏移后再精确微调一次，使卡片标题中心与首幕亮点中心严丝合缝同高
            const postGsapRect = firstCardSvgText.getBoundingClientRect();
            const postGsapCenterY = postGsapRect.top + postGsapRect.height / 2;
            if (Math.abs(postGsapCenterY - targetY) > 1) {
              window.scrollTo(0, Math.max(0, window.scrollY + (postGsapCenterY - targetY)));
            }
            let done = false;
            const finishAlign = () => {
              if (done) return;
              done = true;
              const settledTextRect = firstCardSvgText.getBoundingClientRect();
              resolveAlign({
                targetY,
                settledTextCenterY: settledTextRect.top + settledTextRect.height / 2,
                settledTextLeft: settledTextRect.left,
                curtainTop: document.querySelector('.acts-curtain').getBoundingClientRect().top,
              });
            };
            requestAnimationFrame(() => requestAnimationFrame(finishAlign));
            setTimeout(finishAlign, 80);
            return;
          }
          if (performance.now() > deadline) {
            rejectAlign(new Error('等待 .act-cards 入场动画完成超时'));
            return;
          }
          setTimeout(poll, 40);
        };
        poll();
      })`,
      { awaitPromise: true },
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

      // 全程不改窗口尺寸：先观测开屏期间（overflow: hidden，无滚动条）clientWidth >= 1328 且首幕有亮点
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
      skipSplashScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: PRELOAD_SKIP_SPLASH_SCRIPT,
      });
    }

    // ---------- 专项 5：直接进入 /blog/student 的 ~20fps 低帧率自动降档端到端验证 ----------
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: skipSplashScript.identifier,
    });
    await applyViewport(cdp, VIEWPORT_MATRIX[1]); // 1440x900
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
      // 直接打开 /blog/student，不经过首页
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
      // 重载恢复未节流的干净上下文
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

    // 额外核验 prefers-reduced-motion: reduce 下动画全停且 .theme-decor-scene 计算透明度与正常/lite 完全一致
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
