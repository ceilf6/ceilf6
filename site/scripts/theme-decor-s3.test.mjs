import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DELIVERED_THEMES,
  XS_DEGRADATION_RULES,
  evaluateCurtainSeamAlignment,
  evaluateViewportSample,
} from "./verify-theme-decor.mjs";
import { buildCollectViewportSampleExpression } from "./theme-decor-probe.mjs";
import { assertLowFpsDowngradeResult } from "./theme-decor-special-checks.mjs";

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

  const secondSpinIntruding = {
    ...symmetricSpin,
    parts: symmetricSpin.parts.map((p) =>
      p.name === "shore-sun"
        ? { ...p, spinBaseRects: [safeSunRect, makeRect(1380, 60, 32, 32)] }
        : p,
    ),
  };
  assert.throws(() => evaluateViewportSample(secondSpinIntruding), /site-header/);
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
  assert.match(probeExpr, /spinCenterDriftPx/);
  assert.match(probeExpr, /spinBaseRects/);
  assert.match(probeExpr, /bandLayerPhaseSpans/);
});

test("S3 防假通过反例 3：底边带整体并集满宽，但单层子海浪 SVG 在某相位出现半宽缺口（bandLayerPhaseSpans）必败", () => {
  const sampleWithSingleLayerGap = makeBaseSample();
  const fullBand = makeRect(0, 846, 1440, 54);
  const halfBand = makeRect(0, 846, 720, 54);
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
        phaseRects: [fullBand, makeRect(0, 846, 1080, 54), halfBand, makeRect(0, 846, 360, 54)],
      },
    ],
  };
  assert.throws(
    () => evaluateViewportSample(sampleWithSingleLayerGap),
    /shore-waves.*decor-wave--near.*(?:未铺满|可用宽度)/,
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
