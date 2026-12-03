import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_DELIVERED_THEMES,
  DEFAULT_PUBLIC_VIEWPORT_NAMES,
  XS_DEGRADATION_RULES,
  evaluateCurtainSeamAlignment,
  evaluateViewportSample,
  parseThemeDecorCliArgs,
  runThemeDecorVerification,
} from "./verify-theme-decor.mjs";
import { buildCollectViewportSampleExpression } from "./theme-decor-probe.mjs";
import {
  assertLowFpsDowngradeResult,
  assertShoreGullsScrollCheck,
} from "./theme-decor-special-checks.mjs";

function makeRect(left, top, width, height) {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  };
}

function makeWaveLayerSpans(bandRect) {
  const span = { ...bandRect, continuousFill: true };
  return [
    {
      layer: "decor-wave decor-wave--far",
      animCount: 1,
      durationMs: 26000,
      maxShiftPx: bandRect.width * 0.75,
      tilePeriodPx: bandRect.width,
      cycleShiftPx: bandRect.width,
      phaseRects: [span, span, span, span],
    },
    {
      layer: "decor-wave decor-wave--near",
      animCount: 1,
      durationMs: 18000,
      maxShiftPx: bandRect.width * 0.75,
      tilePeriodPx: bandRect.width,
      cycleShiftPx: bandRect.width,
      phaseRects: [span, span, span, span],
    },
  ];
}

function makeBaseSample(overrides = {}) {
  const clientWidth = overrides.clientWidth ?? 1440;
  const innerWidth = overrides.innerWidth ?? 1440;
  const innerHeight = overrides.innerHeight ?? 900;
  const gutter = Math.max(0, Math.floor((clientWidth - 1200) / 2 - 16));
  const decorBandHeight = overrides.decorBandHeight ?? 54;
  const bandRect = makeRect(0, innerHeight - decorBandHeight, clientWidth, decorBandHeight);
  const umbrellaRect = makeRect(0, innerHeight - 216, 166, 216);
  const glintRect = makeRect(22, 580, 12, 12);

  return {
    label: "1440x900 / shore / /blog",
    theme: "shore",
    route: "/blog",
    innerWidth,
    innerHeight,
    clientWidth,
    gutter,
    decorBandHeight,
    curtainTop: null,
    siteHeaderRect: makeRect(0, 0, clientWidth, 56),
    heroContentRect: makeRect(380, 240, 680, 320),
    textRects: [makeRect(420, 280, 600, 28)],
    roots: [
      {
        placement: "global",
        scene: "shore",
        gutterCss: `${gutter}px`,
        domPartCount: 3,
      },
    ],
    parts: [
      {
        name: "shore-waves",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: true,
        isSpin: false,
        baseRect: bandRect,
        bandLayerPhaseSpans: makeWaveLayerSpans(bandRect),
        phaseRects: [bandRect],
        hitInsideDecor: false,
      },
      {
        name: "shore-umbrella",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: umbrellaRect,
        phaseRects: [umbrellaRect],
        hitInsideDecor: false,
      },
      {
        name: "shore-glint-1",
        kind: "accent",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: glintRect,
        phaseRects: [glintRect],
        hitInsideDecor: false,
      },
    ],
    ...overrides,
  };
}

test("S3 三主题交付契约：默认 DELIVERED_THEMES 包含三主题，<= 400px 核验 shore-waves/shore-umbrella 与 midnight-moon 包络宽高 <= 48px", () => {
  assert.deepEqual([...DEFAULT_DELIVERED_THEMES], ["midnight", "forest", "shore"]);
  assert.deepEqual([...XS_DEGRADATION_RULES.shore.keep], ["shore-waves", "shore-umbrella"]);
  assert.equal(XS_DEGRADATION_RULES.midnight.maxWidthPx, 48);

  const validShoreXs = makeBaseSample({
    label: "390x844 / shore / /blog/student",
    theme: "shore",
    innerWidth: 390,
    innerHeight: 844,
    clientWidth: 390,
    gutter: 0,
    decorBandHeight: 33.76,
    roots: [{ placement: "global", scene: "shore", gutterCss: "0px", domPartCount: 3 }],
    parts: [
      {
        name: "shore-waves",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: true,
        isSpin: false,
        baseRect: makeRect(0, 844 - 33.76, 390, 33.76),
        bandLayerPhaseSpans: makeWaveLayerSpans(makeRect(0, 844 - 33.76, 390, 33.76)),
        phaseRects: [makeRect(0, 844 - 33.76, 390, 33.76)],
        hitInsideDecor: false,
      },
      {
        name: "shore-umbrella",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: makeRect(0, 844 - 96, 74, 96),
        phaseRects: [makeRect(0, 844 - 96, 74, 96)],
        hitInsideDecor: false,
      },
      {
        name: "shore-sun",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "none",
        isBand: false,
        isSpin: true,
        baseRect: makeRect(0, 0, 0, 0),
        phaseRects: [makeRect(0, 0, 0, 0)],
        hitInsideDecor: false,
      },
    ],
  });
  assert.doesNotThrow(() => evaluateViewportSample(validShoreXs));

  const validMidnightXs = makeBaseSample({
    label: "390x844 / midnight / /blog/student",
    theme: "midnight",
    innerWidth: 390,
    innerHeight: 844,
    clientWidth: 390,
    gutter: 0,
    roots: [{ placement: "global", scene: "midnight", gutterCss: "0px", domPartCount: 1 }],
    parts: [
      {
        name: "midnight-moon",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: makeRect(338, 64, 44, 44),
        phaseRects: [makeRect(338, 64, 44, 44)],
        hitInsideDecor: false,
      },
    ],
  });
  assert.doesNotThrow(() => evaluateViewportSample(validMidnightXs));

  const wideMidnightXs = {
    ...validMidnightXs,
    parts: [
      {
        ...validMidnightXs.parts[0],
        baseRect: makeRect(322, 64, 60, 44),
        phaseRects: [makeRect(322, 64, 60, 44)],
      },
    ],
  };
  assert.throws(() => evaluateViewportSample(wideMidnightXs), /midnight-moon.*宽|48/);
});

test("S3 防假通过反例 1：可见底边带（isBand）横向越出 clientWidth（漏写 .decor-band--clip 200% 溢出）或宽度不足断档均必败", () => {
  const unclippedWaveOverflow = makeBaseSample();
  unclippedWaveOverflow.parts[0] = {
    ...unclippedWaveOverflow.parts[0],
    baseRect: makeRect(0, 846, 2880, 54),
    phaseRects: [makeRect(0, 846, 2880, 54)],
  };
  assert.throws(
    () => evaluateViewportSample(unclippedWaveOverflow),
    /shore-waves.*(?:横向|水平范围|可用宽度)/,
  );

  const negativeLeftWave = makeBaseSample();
  negativeLeftWave.parts[0] = {
    ...negativeLeftWave.parts[0],
    baseRect: makeRect(0, 846, 1440, 54),
    phaseRects: [makeRect(0, 846, 1440, 54), makeRect(-720, 846, 2160, 54)],
  };
  assert.throws(
    () => evaluateViewportSample(negativeLeftWave),
    /shore-waves.*(?:横向|水平范围|可用宽度)/,
  );

  const shortWidthWave = makeBaseSample();
  shortWidthWave.parts[0] = {
    ...shortWidthWave.parts[0],
    baseRect: makeRect(0, 846, 1440, 54),
    phaseRects: [makeRect(0, 846, 1440, 54), makeRect(0, 846, 720, 54)],
  };
  assert.throws(
    () => evaluateViewportSample(shortWidthWave),
    /shore-waves.*(?:横向|可用宽度)/,
  );
});

test("S3 防假通过反例 2：旋转图元（isSpin）四相位中心偏移 spinCenterDriftPx > 1px 或 spinBaseRects 扫过圆越界必败", () => {
  const safeSunRect = makeRect(1319, 91, 86, 86);
  const driftingSpin = makeBaseSample({
    roots: [{ placement: "global", scene: "shore", gutterCss: "104px", domPartCount: 4 }],
  });
  driftingSpin.parts.push({
    name: "shore-sun",
    kind: "surface",
    placement: "global",
    visibility: "visible",
    display: "block",
    isBand: false,
    isSpin: true,
    baseRect: safeSunRect,
    spinBaseRects: [safeSunRect],
    spinCenterDriftPx: 2.4,
    spinAngleSpanDeg: 270,
    phaseRects: [safeSunRect],
    hitInsideDecor: false,
  });
  assert.throws(() => evaluateViewportSample(driftingSpin), /shore-sun.*漂移|偏心/);

  const symmetricSpin = {
    ...driftingSpin,
    parts: driftingSpin.parts.map((p) =>
      p.name === "shore-sun" ? { ...p, spinCenterDriftPx: 0.1 } : p,
    ),
  };
  assert.doesNotThrow(() => evaluateViewportSample(symmetricSpin));

  // 保留无限动画（spinCenterDriftPx === 0）但实际旋转角度推进为 0（如纯透明度动画）必须失败
  const opacityOnlySpin = {
    ...symmetricSpin,
    parts: symmetricSpin.parts.map((p) =>
      p.name === "shore-sun" ? { ...p, spinAngleSpanDeg: 0 } : p,
    ),
  };
  assert.throws(() => evaluateViewportSample(opacityOnlySpin), /shore-sun.*旋转角度/);

  const secondSpinIntruding = {
    ...symmetricSpin,
    parts: symmetricSpin.parts.map((p) =>
      p.name === "shore-sun"
        ? { ...p, spinBaseRects: [safeSunRect, makeRect(1380, 60, 32, 32)] }
        : p,
    ),
  };
  assert.throws(() => evaluateViewportSample(secondSpinIntruding), /site-header/);

  // 正常动效模式下缺少旋转动画测量（spinCenterDriftPx === undefined）必须失败；减动或 allowStatic 下允许静态几何校验
  const missingSpinAnim = {
    ...symmetricSpin,
    parts: symmetricSpin.parts.map((p) =>
      p.name === "shore-sun" ? { ...p, spinCenterDriftPx: undefined, spinPhaseCount: undefined } : p,
    ),
  };
  assert.throws(() => evaluateViewportSample(missingSpinAnim), /shore-sun.*旋转动画/);
  assert.doesNotThrow(() => evaluateViewportSample({ ...missingSpinAnim, reducedMotion: true }));
  assert.doesNotThrow(() => evaluateViewportSample(missingSpinAnim, { allowStatic: true }));
});

test("S3 静态交界与探针源码契约：星夜纯静态 surface 交界支持 expectAnimations:false，且探针包含 CLIP_OVERFLOWS 与 spinCenterDriftPx", () => {
  const midnightSeam = {
    label: "1440x900 / midnight / seam",
    innerHeight: 900,
    hasStaticDecor: false,
    pairs: [
      {
        part: "midnight-moon",
        isBand: false,
        heroRect: makeRect(1316, 68, 112, 112),
        curtainRect: makeRect(1316, 68, 112, 112),
        animations: [],
      },
    ],
  };
  assert.throws(() => evaluateCurtainSeamAlignment(midnightSeam), /循环动画/);
  assert.doesNotThrow(() => evaluateCurtainSeamAlignment(midnightSeam, { expectAnimations: false }));

  const probeExpr = buildCollectViewportSampleExpression({
    label: "1440x900 / shore / /",
    route: "/",
    theme: "shore",
  });
  assert.match(probeExpr, /CLIP_OVERFLOWS/);
  assert.match(probeExpr, /getScreenCTM/);
  assert.match(probeExpr, /hasUnclippedPaintedPoint/);
  assert.match(probeExpr, /spinCenterDriftPx/);
  assert.match(probeExpr, /spinBaseRects/);
  assert.match(probeExpr, /bandLayerPhaseSpans/);
  assert.match(probeExpr, /Math\.ceil\(availWidth\)/);
});

test("S3 防假通过反例 3：底边带整体并集满宽，但缺层、半宽缺口或外框满宽内部留空断档（continuousFill: false）均必败", () => {
  const fullBand = { ...makeRect(0, 846, 1440, 54), continuousFill: true };
  const halfBand = { ...makeRect(0, 846, 720, 54), continuousFill: false, missingX: 721 };
  const hollowMiddleBand = { ...makeRect(0, 846, 1440, 54), continuousFill: false, missingX: 720 };

  const sampleWithSingleLayerGap = makeBaseSample();
  sampleWithSingleLayerGap.parts[0] = {
    ...sampleWithSingleLayerGap.parts[0],
    baseRect: fullBand,
    phaseRects: [fullBand, fullBand],
    bandLayerPhaseSpans: [
      {
        layer: "decor-wave decor-wave--far",
        phaseRects: [fullBand, fullBand, fullBand, fullBand],
      },
      {
        layer: "decor-wave decor-wave--near",
        phaseRects: [fullBand, { ...makeRect(0, 846, 1080, 54), continuousFill: false }, halfBand],
      },
    ],
  };
  assert.throws(
    () => evaluateViewportSample(sampleWithSingleLayerGap),
    /shore-waves.*decor-wave--near.*(?:未铺满|可用宽度)/,
  );

  // 外缘包围盒保持 [0, 1440] 满宽但中间挖空（continuousFill: false）必须拦截
  const sampleWithInternalGap = makeBaseSample();
  sampleWithInternalGap.parts[0] = {
    ...sampleWithInternalGap.parts[0],
    bandLayerPhaseSpans: [
      { layer: "decor-wave decor-wave--far", phaseRects: [fullBand] },
      { layer: "decor-wave decor-wave--near", phaseRects: [hollowMiddleBand] },
    ],
  };
  assert.throws(
    () => evaluateViewportSample(sampleWithInternalGap),
    /shore-waves.*decor-wave--near.*内部断档/,
  );

  // 删除近景层或缺失 bandLayerPhaseSpans 必须报错，不得靠远景单层满宽绕过
  const sampleMissingNearLayer = makeBaseSample();
  sampleMissingNearLayer.parts[0] = {
    ...sampleMissingNearLayer.parts[0],
    bandLayerPhaseSpans: [{ layer: "decor-wave decor-wave--far", phaseRects: [fullBand] }],
  };
  assert.throws(
    () => evaluateViewportSample(sampleMissingNearLayer),
    /shore-waves.*(?:双层海浪|decor-wave--near)/,
  );

  const sampleMissingSpans = makeBaseSample();
  delete sampleMissingSpans.parts[0].bandLayerPhaseSpans;
  assert.throws(() => evaluateViewportSample(sampleMissingSpans), /shore-waves.*双层海浪/);

  // 正常动效模式下远/近任一层缺少动画、横向位移不足或两层周期相同必须失败；减动或 allowStatic 下允许静态通过
  const sampleStaticNearInNormalMode = makeBaseSample();
  sampleStaticNearInNormalMode.parts[0] = {
    ...sampleStaticNearInNormalMode.parts[0],
    bandLayerPhaseSpans: [
      { layer: "decor-wave decor-wave--far", animCount: 1, durationMs: 26000, maxShiftPx: 1080, tilePeriodPx: 1440, cycleShiftPx: 1440, phaseRects: [fullBand, fullBand] },
      { layer: "decor-wave decor-wave--near", animCount: 0, durationMs: 0, maxShiftPx: 0, phaseRects: [fullBand] },
    ],
  };
  assert.throws(
    () => evaluateViewportSample(sampleStaticNearInNormalMode),
    /shore-waves.*decor-wave--near.*循环位移动画/,
  );
  assert.doesNotThrow(() => evaluateViewportSample({ ...sampleStaticNearInNormalMode, reducedMotion: true }));
  assert.doesNotThrow(() => evaluateViewportSample(sampleStaticNearInNormalMode, { allowStatic: true }));

  const sampleZeroShiftFar = makeBaseSample();
  sampleZeroShiftFar.parts[0] = {
    ...sampleZeroShiftFar.parts[0],
    bandLayerPhaseSpans: [
      { layer: "decor-wave decor-wave--far", animCount: 1, durationMs: 26000, maxShiftPx: 0, tilePeriodPx: 1440, cycleShiftPx: 1440, phaseRects: [fullBand, fullBand] },
      { layer: "decor-wave decor-wave--near", animCount: 1, durationMs: 18000, maxShiftPx: 1080, tilePeriodPx: 1440, cycleShiftPx: 1440, phaseRects: [fullBand, fullBand] },
    ],
  };
  assert.throws(() => evaluateViewportSample(sampleZeroShiftFar), /shore-waves.*decor-wave--far.*横向位移/);

  const sampleSameParallaxDuration = makeBaseSample();
  sampleSameParallaxDuration.parts[0] = {
    ...sampleSameParallaxDuration.parts[0],
    bandLayerPhaseSpans: [
      { layer: "decor-wave decor-wave--far", animCount: 1, durationMs: 20000, maxShiftPx: 1080, tilePeriodPx: 1440, cycleShiftPx: 1440, phaseRects: [fullBand, fullBand] },
      { layer: "decor-wave decor-wave--near", animCount: 1, durationMs: 20000, maxShiftPx: 1080, tilePeriodPx: 1440, cycleShiftPx: 1440, phaseRects: [fullBand, fullBand] },
    ],
  };
  assert.throws(() => evaluateViewportSample(sampleSameParallaxDuration), /不同周期视差动画/);

  const sampleNonSeamlessWrap = makeBaseSample();
  sampleNonSeamlessWrap.parts[0] = {
    ...sampleNonSeamlessWrap.parts[0],
    bandLayerPhaseSpans: [
      { layer: "decor-wave decor-wave--far", animCount: 1, durationMs: 26000, maxShiftPx: 1080, tilePeriodPx: 1440, cycleShiftPx: 1440, phaseRects: [fullBand, fullBand] },
      { layer: "decor-wave decor-wave--near", animCount: 1, durationMs: 18000, maxShiftPx: 864, tilePeriodPx: 1440, cycleShiftPx: 1152, phaseRects: [fullBand, fullBand] },
    ],
  };
  assert.throws(() => evaluateViewportSample(sampleNonSeamlessWrap), /shore-waves.*decor-wave--near.*(?:周期净位移|波形跳变)/);

  const singleWaveSeam = {
    label: "1440x900 / shore / seam",
    innerHeight: 900,
    hasStaticDecor: false,
    pairs: [
      {
        part: "shore-waves",
        isBand: true,
        heroRect: makeRect(0, 846, 1440, 54),
        curtainRect: makeRect(0, 846, 1440, 54),
        animations: [
          {
            name: "decorDrift",
            hero: { startTime: 10, duration: 26000, delay: 0, direction: "normal" },
            curtain: { startTime: 10.2, duration: 26000, delay: 0, direction: "normal" },
          },
        ],
      },
    ],
  };
  assert.throws(() => evaluateCurtainSeamAlignment(singleWaveSeam), /shore-waves.*双层独立视差/);
});

test("S3 防假通过反例 5：430px 左上海鸥滚动专项拒绝未产生交叠区或仅命中背景（非引用块）", () => {
  const gullsRect = makeRect(12, 72, 64, 30);
  // 引用块尚未滚入海鸥区域
  assert.throws(
    () =>
      assertShoreGullsScrollCheck({
        gullsRect,
        blockquoteRect: makeRect(17, 420, 396, 120),
        hitTag: "p",
        hitInsideDecor: false,
        hitInsideBlockquote: true,
      }),
    /交叠区/,
  );

  // 有交叠区但命中页面背景（非装饰层也非引用块）必须报错
  assert.throws(
    () =>
      assertShoreGullsScrollCheck({
        gullsRect,
        blockquoteRect: makeRect(17, 25, 396, 125),
        hitTag: "body",
        hitInsideDecor: false,
        hitInsideBlockquote: false,
      }),
    /属于引用块/,
  );

  // 有交叠区且命中引用块，但海鸥描边未实际绘制（如 stroke-dasharray: 0 10000）必须报错
  assert.throws(
    () =>
      assertShoreGullsScrollCheck({
        gullsRect,
        blockquoteRect: makeRect(17, 25, 396, 125),
        hitTag: "p",
        hitInsideDecor: false,
        hitInsideBlockquote: true,
        gullsHasPaintedStroke: false,
      }),
    /海鸥描边未实际绘制/,
  );

  // 交叠区有效、命中引用块内部正文且海鸥描边已实际绘制通过
  assert.doesNotThrow(() =>
    assertShoreGullsScrollCheck({
      gullsRect,
      blockquoteRect: makeRect(17, 25, 396, 125),
      hitTag: "p",
      hitInsideDecor: false,
      hitInsideBlockquote: true,
      gullsHasPaintedStroke: true,
    }),
  );
});

test("S3 防假通过反例 4：20fps 自动降档初态采样超时 (elapsedMs >= 4500) 或初态已 static 必须硬性报错而非静默跳过", () => {
  assert.throws(
    () =>
      assertLowFpsDowngradeResult({
        initial: { elapsedMs: 4600, hasStaticClass: true, runningAnimations: 0 },
        downgraded: { hasStaticClass: true, runningAnimations: 0 },
      }),
    /elapsedMs|探针窗口/,
  );

  assert.throws(
    () =>
      assertLowFpsDowngradeResult({
        initial: { elapsedMs: 120, hasStaticClass: true, runningAnimations: 6 },
        downgraded: { hasStaticClass: true, runningAnimations: 0 },
      }),
    /theme-decor--static/,
  );

  assert.throws(
    () =>
      assertLowFpsDowngradeResult({
        initial: { elapsedMs: 120, hasStaticClass: false, runningAnimations: 0 },
        downgraded: { hasStaticClass: true, runningAnimations: 0 },
      }),
    /循环动画/,
  );

  assert.doesNotThrow(() =>
    assertLowFpsDowngradeResult({
      initial: { elapsedMs: 95, hasStaticClass: false, runningAnimations: 9 },
      downgraded: { hasStaticClass: true, runningAnimations: 0 },
    }),
  );
});

test("S3 防假通过反例 6：真实浏览器采样计算透明度退化（如 @media 覆盖月面 fill-opacity=0）及模块化文件行数上限（< 950 行）", () => {
  const zeroMoonSample = makeBaseSample({
    label: "1440x900 / midnight / /blog",
    theme: "midnight",
    roots: [{ placement: "global", scene: "midnight", gutterCss: "104px", domPartCount: 2, sceneOpacity: 0.92 }],
    parts: [
      {
        name: "midnight-moon",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: makeRect(1316, 68, 112, 112),
        channelAlphas: { 1: 0.55, 2: 0 },
        phaseRects: [makeRect(1316, 68, 112, 112)],
        hitInsideDecor: false,
      },
      {
        name: "midnight-star-1",
        kind: "accent",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: makeRect(22, 580, 10, 10),
        phaseRects: [makeRect(22, 580, 10, 10)],
        hitInsideDecor: false,
      },
    ],
  });
  assert.throws(() => evaluateViewportSample(zeroMoonSample), /midnight-moon.*decor-2.*dRGB=0\.00 < 24/);

  // 保留 0.7 透明度与完整几何，但真实计算填充色退化为页面底色 rgb(48,52,101) 时同样必败
  const bgColoredMoonSample = {
    ...zeroMoonSample,
    parts: [
      { ...zeroMoonSample.parts[0], channelAlphas: { 1: { alpha: 0.55, rgb: [2, 5, 14] }, 2: { alpha: 0.7, rgb: [48, 52, 101] } } },
      zeroMoonSample.parts[1],
    ],
  };
  assert.throws(() => evaluateViewportSample(bgColoredMoonSample), /midnight-moon.*decor-2.*dRGB=.*< 24/);

  // 运行时月面 <path> 丢失 decor-fill-2 类名（仅剩月晕通道 1）时，必选着色通道契约必须拦截
  const missingMoonCh2Sample = {
    ...zeroMoonSample,
    parts: [
      { ...zeroMoonSample.parts[0], channelAlphas: { 1: { alpha: 0.55, rgb: [2, 5, 14] } } },
      zeroMoonSample.parts[1],
    ],
  };
  assert.throws(() => evaluateViewportSample(missingMoonCh2Sample), /midnight-moon.*缺失必选着色通道 decor-2/);

  // 标准桌面视口 (>400×540) 下隐藏 shore-palm (display: none) 必须失败
  const hiddenDesktopPalmSample = makeBaseSample();
  hiddenDesktopPalmSample.parts.push({
    name: "shore-palm",
    kind: "surface",
    placement: "global",
    visibility: "visible",
    display: "none",
    isBand: false,
    isSpin: false,
    baseRect: makeRect(0, 0, 0, 0),
    phaseRects: [makeRect(0, 0, 0, 0)],
    hitInsideDecor: false,
  });
  assert.throws(() => evaluateViewportSample(hiddenDesktopPalmSample), /shore-palm.*不得被 display:none 隐藏/);

  // 无法解析的着色字符串（invalidPaint）必须明确报错而非回退为黑色
  const invalidPaintSample = {
    ...zeroMoonSample,
    parts: [
      {
        ...zeroMoonSample.parts[0],
        channelAlphas: {
          1: { alpha: 0.55, rgb: [2, 5, 14] },
          2: { alpha: 0, rgb: null, invalidPaint: "url(#broken)" },
        },
      },
      zeroMoonSample.parts[1],
    ],
  };
  assert.throws(() => evaluateViewportSample(invalidPaintSample), /不受支持或无法解析.*url\(#broken\)/);

  const guardedFiles = [
    "theme-decor-geometry.mjs",
    "theme-decor-page-helpers.mjs",
    "theme-decor-probe.mjs",
    "theme-decor-seam-probe.mjs",
    "theme-decor-special-checks.mjs",
    "verify-theme-decor.mjs",
  ];
  for (const rel of guardedFiles) {
    const lines = readFileSync(resolve(import.meta.dirname, rel), "utf8").split("\n").length - 1;
    assert.ok(lines < 900, `${rel} 行数 (${lines}) 必须严格小于 900`);
  }

  // 共享绘制 helper 必须通过 isPointInStroke() 校验描边实际像素覆盖（拦截 stroke-dasharray: 0 10000 等无覆盖描边）
  const helpersSrc = readFileSync(resolve(import.meta.dirname, "theme-decor-page-helpers.mjs"), "utf8");
  assert.match(helpersSrc, /shapeEl\.isPointInStroke\(/);
  assert.match(helpersSrc, /hasVisiblePaintedStrokeInPart/);
});

test("公网双视口验收入口契约：CLI 参数校验、无需本地 dist/ 访问指定目标地址并输出三主题双视口报告", async () => {
  assert.deepEqual(parseThemeDecorCliArgs(["node", "verify-theme-decor.mjs", "--headless"]), {
    headless: true,
  });
  assert.deepEqual(
    parseThemeDecorCliArgs([
      "node",
      "verify-theme-decor.mjs",
      "--headless",
      "--url=https://www.wangjinghong.com/",
    ]),
    {
      headless: true,
      targetUrl: "https://www.wangjinghong.com",
      viewportNames: [...DEFAULT_PUBLIC_VIEWPORT_NAMES],
    },
  );
  assert.deepEqual(
    parseThemeDecorCliArgs([
      "--url=https://www.wangjinghong.com",
      "--viewports=1920x1080, 390x844",
      "--delivered-themes=midnight,shore",
    ]),
    {
      headless: false,
      targetUrl: "https://www.wangjinghong.com",
      viewportNames: ["1920x1080", "390x844"],
      deliveredThemes: ["midnight", "shore"],
    },
  );

  assert.throws(() => parseThemeDecorCliArgs(["--url="]), /不能为空/);
  assert.throws(() => parseThemeDecorCliArgs(["--url=ftp://example.com"]), /http: 或 https:/);
  assert.throws(() => parseThemeDecorCliArgs(["--url=https://example.com?x=1"]), /查询参数或 hash/);
  assert.throws(
    () => parseThemeDecorCliArgs(["--url=https://a.test", "--url=https://b.test"]),
    /只能传一次/,
  );
  assert.throws(
    () => parseThemeDecorCliArgs(["--viewports=1440x900,390x844"]),
    /仅用于配合 --url=/,
  );
  assert.throws(
    () => parseThemeDecorCliArgs(["--url=https://a.test", "--viewports=1440x900"]),
    /至少需要 2 个视口/,
  );
  assert.throws(
    () => parseThemeDecorCliArgs(["--url=https://a.test", "--viewports=1440x900,unknown_vp"]),
    /未知视口/,
  );
  assert.throws(() => parseThemeDecorCliArgs(["--unknown-flag"]), /未知命令行参数/);

  // CLI 非法 --url= 在启动浏览器前以状态码 2 退出
  const badCli = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, "verify-theme-decor.mjs"), "--url=ftp://bad.test"],
    { encoding: "utf8" },
  );
  assert.equal(badCli.status, 2);
  assert.match(badCli.stderr, /http: 或 https:/);

  // 远程验收编排：即使 distDir 不存在也能直接访问指定地址，复用主题切换、路由就绪、几何与窗帘交界断言
  const createMockRemoteCdp = ({
    status = 200,
    hrefHost = "https://www.wangjinghong.com",
    overridePath = null,
    pageErrors = [],
  } = {}) => {
    let curUrl = `${hrefHost}/`;
    let curTheme = "midnight";
    let curVp = { width: 1440, height: 900 };
    const switchedThemes = [];
    const activeErrors = [...pageErrors];
    return {
      switchedThemes,
      pushError(msg) {
        activeErrors.push(msg);
      },
      cdp: {
        async onceEvent() {
          return {};
        },
        async send(method, params = {}) {
          if (method === "Page.addScriptToEvaluateOnNewDocument") {
            return { identifier: "mock-script" };
          }
          if (method === "Page.navigate") {
            const reqPath = new URL(params.url).pathname;
            const nextPath = typeof overridePath === "function" ? overridePath(reqPath) : reqPath;
            curUrl = `${hrefHost}${nextPath}`;
            return {};
          }
          if (method === "Emulation.setDeviceMetricsOverride") {
            curVp = { width: params.width, height: params.height };
            return {};
          }
          if (method === "Runtime.evaluate") {
            const expr = String(params.expression || "");
            if (expr.includes('localStorage.setItem("wjh-theme"')) {
              const m = expr.match(/wjh_theme=([a-z]+)/);
              if (m) curTheme = m[1];
              return { result: { value: undefined } };
            }
            if (expr.includes("data-theme-id=")) {
              const m = expr.match(/data-theme-id=\\"([a-z]+)\\"/) || expr.match(/"(midnight|forest|shore)"/);
              curTheme = m ? m[1] : curTheme;
              switchedThemes.push(curTheme);
              return { result: { value: curTheme } };
            }
            if (expr.includes("performance.getEntriesByType")) {
              return {
                result: {
                  value: {
                    href: curUrl,
                    origin: new URL(curUrl).origin,
                    status,
                    errors: [...activeErrors],
                  },
                },
              };
            }
            if (expr === "document.documentElement.dataset.theme || \"midnight\"") {
              return { result: { value: curTheme } };
            }
            if (expr === "document.documentElement.clientWidth") {
              return { result: { value: curVp.width } };
            }
            if (expr.includes("computeAnimationSampleTimes")) {
              return {
                result: {
                  value: {
                    route: new URL(curUrl).pathname,
                    theme: curTheme,
                    clientWidth: curVp.width,
                    innerHeight: curVp.height,
                  },
                },
              };
            }
            return { result: { value: true } };
          }
          return {};
        },
        close() {},
      },
    };
  };

  const mockDepsFor = (mockObj, onSeam = async () => {}) => ({
    launchChromeWithCdp: async () => ({ wsUrl: "ws://mock", onExit: () => {}, cleanup: async () => {} }),
    connectCdp: async () => mockObj.cdp,
    evaluateViewportSample: (sample) => evaluatedSamples.push(sample),
    runSingleSeamCondition: async (cdp, origin, ops, opts) => {
      await ops.navigateTo(cdp, `${origin}/`);
      await onSeam(opts);
      return { ok: true };
    },
  });

  const evaluatedSamples = [];
  const seamCalls = [];
  const mock = createMockRemoteCdp();
  const remoteReport = await runThemeDecorVerification({
    distDir: "/nonexistent-dist-should-not-be-checked",
    targetUrl: "https://www.wangjinghong.com/",
    headless: true,
    _deps: mockDepsFor(mock, async (opts) => {
      seamCalls.push({ theme: opts.theme, width: opts.width, height: opts.height });
    }),
  });

  assert.equal(remoteReport.ok, true);
  assert.equal(remoteReport.mode, "remote");
  assert.equal(remoteReport.targetUrl, "https://www.wangjinghong.com");
  assert.deepEqual(remoteReport.verifiedOrigins, ["https://www.wangjinghong.com"]);
  assert.deepEqual(remoteReport.viewports, ["1440x900", "390x844"]);
  assert.deepEqual(remoteReport.deliveredThemes, ["midnight", "forest", "shore"]);
  assert.equal(remoteReport.totalSamplesChecked, 48);
  assert.equal(remoteReport.pageExceptionCount, 0);
  assert.equal(evaluatedSamples.length, 48);
  assert.equal(seamCalls.length, 6);
  assert.ok(mock.switchedThemes.includes("forest") && mock.switchedThemes.includes("shore"));

  // HTTP >= 400、同前缀欺骗域名重定向、同源错误路由、以及仅在窗帘交界专项期间发生的未捕获异常均必须失败
  const mock502 = createMockRemoteCdp({ status: 502 });
  await assert.rejects(
    () => runThemeDecorVerification({ distDir: "/no", targetUrl: "https://www.wangjinghong.com", _deps: mockDepsFor(mock502) }),
    /异常 HTTP 状态码 502/,
  );

  const mockSamePrefixDomain = createMockRemoteCdp({ hrefHost: "https://www.wangjinghong.com.example.org" });
  await assert.rejects(
    () =>
      runThemeDecorVerification({
        distDir: "/no",
        targetUrl: "https://www.wangjinghong.com",
        _deps: mockDepsFor(mockSamePrefixDomain),
      }),
    /偏离指定目标站点/,
  );

  const mockWrongPathname = createMockRemoteCdp({
    overridePath: (reqPath) => (reqPath === "/blog/student" ? "/blog" : reqPath),
  });
  await assert.rejects(
    () =>
      runThemeDecorVerification({
        distDir: "/no",
        targetUrl: "https://www.wangjinghong.com",
        _deps: mockDepsFor(mockWrongPathname),
      }),
    /实际路由路径 \(\/blog\) 与预期路径 \(\/blog\/student\) 不一致/,
  );

  const mockSeamOnlyError = createMockRemoteCdp();
  await assert.rejects(
    () =>
      runThemeDecorVerification({
        distDir: "/no",
        targetUrl: "https://www.wangjinghong.com",
        _deps: mockDepsFor(mockSeamOnlyError, async () => {
          mockSeamOnlyError.pushError("Uncaught TypeError: seam crash");
        }),
      }),
    /seam.*页面出现未捕获异常.*seam crash/,
  );
});
