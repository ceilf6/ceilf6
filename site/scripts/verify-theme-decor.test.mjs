import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  clipDecorRectByCurtain,
  computeAnimationSampleTimes,
  decodePngRgba,
  evaluateCurtainSeamAlignment,
  evaluateSeamPaintPixels,
  evaluateViewportSample,
  install20FpsRafThrottle,
  rectsOverlap,
  sweptSpinBoundingRect,
  validateDeliveredThemes,
} from "./verify-theme-decor.mjs";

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

/** 构造一份合法的森林主题桌面视口基线样本，供各反例在此基础上单独注入单一缺陷 */
function makeValidForestSample(overrides = {}) {
  const clientWidth = overrides.clientWidth ?? 1440;
  const innerWidth = overrides.innerWidth ?? 1440;
  const innerHeight = overrides.innerHeight ?? 900;
  const gutter = Math.max(0, Math.floor((clientWidth - 1200) / 2 - 16)); // 104px at 1440
  const decorBandHeight = overrides.decorBandHeight ?? 54;

  const bandRect = makeRect(0, innerHeight - decorBandHeight, clientWidth, decorBandHeight);
  const fernRect = makeRect(0, innerHeight - 216, 166, 216);
  const fireflyRect = makeRect(22, 306, 12, 12);

  return {
    label: "1440x900 / forest / /blog",
    theme: "forest",
    route: "/blog",
    innerWidth,
    innerHeight,
    clientWidth,
    gutter,
    decorBandHeight,
    curtainTop: null,
    siteHeaderRect: makeRect(0, 0, clientWidth, 56),
    heroContentRect: makeRect(380, 240, 680, 320),
    textRects: [makeRect(420, 280, 600, 28), makeRect(320, 620, 800, 24)],
    roots: [
      {
        placement: "global",
        scene: "forest",
        gutterCss: `${gutter}px`,
        domPartCount: 3,
      },
    ],
    parts: [
      {
        name: "forest-band",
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
        name: "forest-fern",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: fernRect,
        phaseRects: [fernRect],
        hitInsideDecor: false,
      },
      {
        name: "forest-firefly-1",
        kind: "accent",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: fireflyRect,
        phaseRects: [
          makeRect(22, 298, 12, 12),
          fireflyRect,
          makeRect(22, 314, 12, 12),
        ],
        hitInsideDecor: false,
      },
    ],
    ...overrides,
  };
}

function makeValidSeamSample(overrides = {}) {
  const innerHeight = overrides.innerHeight ?? 844;
  const bandRect = makeRect(0, innerHeight - 33.76, 390, 33.76);
  const fernRect = makeRect(0, innerHeight - 96, 73.85, 96);
  return {
    label: "390x844 / forest / seam",
    innerHeight,
    pairs: [
      {
        part: "forest-band",
        isBand: true,
        heroRect: { ...bandRect },
        curtainRect: { ...bandRect },
        animations: [],
      },
      {
        part: "forest-fern",
        isBand: false,
        heroRect: { ...fernRect },
        curtainRect: { ...fernRect },
        animations: [
          {
            name: "decorSway",
            hero: { startTime: 120.4, duration: 7000, delay: 0, direction: "alternate" },
            curtain: { startTime: 120.7, duration: 7000, delay: 0, direction: "alternate" },
          },
        ],
      },
    ],
    bottomScrollBands: {
      innerHeight,
      heroBandBottom: innerHeight,
      curtainBandBottom: innerHeight,
    },
    ...overrides,
  };
}

/** 计算 Web Animations 在给定时刻的归一化关键帧进度 [0, 1]，验证采样点是否真正命中两端极值 */
function effectiveKeyframeProgress({ duration, delay = 0, direction = "normal" }, currentTime) {
  const active = currentTime - delay;
  assert.ok(active >= 0, `currentTime (${currentTime}) 早于激活起点 delay (${delay})`);
  const rawIter = active / duration;
  let iterIndex = Math.floor(rawIter + 1e-9);
  let frac = rawIter - iterIndex;
  if (Math.abs(frac) <= 1e-9 && rawIter > 0) {
    // 恰在整数周期边界（如 k=4 即 base + duration）：取前一次正向迭代的终点 1.0
    iterIndex -= 1;
    frac = 1;
  }
  if (direction === "normal") return frac;
  if (direction === "reverse") return 1 - frac;
  const isEven = iterIndex % 2 === 0;
  if (direction === "alternate") return isEven ? frac : 1 - frac;
  if (direction === "alternate-reverse") return isEven ? 1 - frac : frac;
  throw new Error(`unknown direction: ${direction}`);
}

test("computeAnimationSampleTimes：alternate 负延迟（含落入反向半周期的负延迟）对齐正向起点并完整命中 0 与 1 两端极值", () => {
  // delay = -11000，duration = 8000：period = 16000，t=0 时已处于反向半周期（active=11000）
  const timing = { duration: 8000, delay: -11000, direction: "alternate" };
  const times = computeAnimationSampleTimes(timing);
  assert.equal(times.length, 5);
  assert.ok(times.every((t) => t >= 0));
  assert.equal(times[0], 5000); // -11000 + 16000 = 5000，对齐偶迭代正向起点
  assert.equal(times[4], 13000);

  const progresses = times.map((t) => effectiveKeyframeProgress(timing, t));
  assert.ok(Math.abs(progresses[0] - 0) < 1e-9);
  assert.ok(Math.abs(progresses[2] - 0.5) < 1e-9);
  assert.ok(Math.abs(progresses[4] - 1) < 1e-9);

  // alternate-reverse 同样覆盖 1 -> 0 两端极值
  const revTimes = computeAnimationSampleTimes({
    duration: 7000,
    delay: -4000,
    direction: "alternate-reverse",
  });
  assert.equal(revTimes.length, 5);
  const revProgresses = revTimes.map((t) =>
    effectiveKeyframeProgress({ duration: 7000, delay: -4000, direction: "alternate-reverse" }, t),
  );
  assert.ok(Math.abs(Math.min(...revProgresses) - 0) < 1e-9);
  assert.ok(Math.abs(Math.max(...revProgresses) - 1) < 1e-9);

  // 单向动画返回 k = 0..3 共 4 个时刻
  const normalTimes = computeAnimationSampleTimes({
    duration: 18000,
    delay: -5000,
    direction: "normal",
  });
  assert.deepEqual(normalTimes, [13000, 17500, 22000, 26500]);
});

test("clipDecorRectByCurtain：对称裁剪首幕（hero）与窗帘（curtain），并与视口 [0, innerHeight] 求交", () => {
  const innerHeight = 800;
  const curtainTop = 480;

  // hero：完全在窗帘上方保留、跨交界裁下缘、完全在窗帘下方返回 null
  assert.deepEqual(
    clipDecorRectByCurtain(makeRect(10, 200, 20, 40), "hero", curtainTop, innerHeight),
    makeRect(10, 200, 20, 40),
  );
  assert.deepEqual(
    clipDecorRectByCurtain(makeRect(10, 460, 20, 50), "hero", curtainTop, innerHeight),
    makeRect(10, 460, 20, 20),
  );
  assert.equal(
    clipDecorRectByCurtain(makeRect(10, 480, 20, 50), "hero", curtainTop, innerHeight),
    null,
  );
  assert.equal(
    clipDecorRectByCurtain(makeRect(10, 520, 20, 50), "hero", curtainTop, innerHeight),
    null,
  );

  // curtain：完全在窗帘上方返回 null、跨交界裁上缘、完全在窗帘下方保留
  assert.equal(
    clipDecorRectByCurtain(makeRect(0, 100, 100, 380), "curtain", curtainTop, innerHeight),
    null,
  );
  assert.deepEqual(
    clipDecorRectByCurtain(makeRect(0, 450, 100, 100), "curtain", curtainTop, innerHeight),
    makeRect(0, 480, 100, 70),
  );
  assert.deepEqual(
    clipDecorRectByCurtain(makeRect(0, 600, 100, 200), "curtain", curtainTop, innerHeight),
    makeRect(0, 600, 100, 200),
  );

  // global：不受 curtainTop 影响，但仍与 [0, innerHeight] 求交；越界或 0x0 返回 null
  assert.deepEqual(
    clipDecorRectByCurtain(makeRect(0, 760, 100, 60), "global", curtainTop, innerHeight),
    makeRect(0, 760, 100, 40),
  );
  assert.equal(
    clipDecorRectByCurtain(makeRect(0, 810, 100, 40), "global", null, innerHeight),
    null,
  );
  assert.equal(clipDecorRectByCurtain(makeRect(0, 100, 0, 40), "global", null, innerHeight), null);
});

test("首幕亮点按窗帘裁剪正反例（主方案 §6.2）：同一组坐标完全被窗帘遮住时通过，露出窗帘碰到文字时失败", () => {
  const overlappingRect = makeRect(40, 410, 12, 12); // x ∈ [40, 52] 落在 1440px 的左留白 [0, 104] 内
  const readmeCardTitleText = makeRect(42, 408, 120, 20); // README 卡片 SVG <text> 伸入留白区

  const buildHomeSample = (curtainTop) => {
    const base = makeValidForestSample({
      route: "/",
      curtainTop,
      textRects: [readmeCardTitleText],
      roots: [
        { placement: "hero", scene: "forest", gutterCss: "104px", domPartCount: 2 },
        { placement: "curtain", scene: "forest", gutterCss: "104px", domPartCount: 2 },
      ],
      parts: [
        {
          name: "forest-band",
          kind: "surface",
          placement: "curtain",
          visibility: "visible",
          display: "block",
          isBand: true,
          isSpin: false,
          baseRect: makeRect(0, 846, 1440, 54),
          phaseRects: [makeRect(0, 846, 1440, 54)],
          hitInsideDecor: false,
        },
        {
          name: "forest-fern",
          kind: "surface",
          placement: "curtain",
          visibility: "visible",
          display: "block",
          isBand: false,
          isSpin: false,
          baseRect: makeRect(0, 684, 166, 216),
          phaseRects: [makeRect(0, 684, 166, 216)],
          hitInsideDecor: false,
        },
        {
          name: "forest-band",
          kind: "surface",
          placement: "hero",
          visibility: "visible",
          display: "block",
          isBand: true,
          isSpin: false,
          baseRect: makeRect(0, 846, 1440, 54),
          phaseRects: [makeRect(0, 846, 1440, 54)],
          hitInsideDecor: false,
        },
        {
          name: "forest-firefly-1",
          kind: "accent",
          placement: "hero",
          visibility: "visible",
          display: "block",
          isBand: false,
          isSpin: false,
          baseRect: overlappingRect,
          phaseRects: [overlappingRect],
          hitInsideDecor: false,
        },
      ],
    });
    return base;
  };

  // 亮点完全位于窗帘上缘（curtainTop = 380 <= 410）之下，被不透明窗帘遮住：判定通过
  assert.doesNotThrow(() => evaluateViewportSample(buildHomeSample(380)));

  // 窗帘下移到 curtainTop = 418，亮点上半截 [410, 418] 露出窗帘并与文字相交：判定失败
  assert.throws(() => evaluateViewportSample(buildHomeSample(418)), /accent.*文本|文字/);
});

test("基线正例：合法森林视口样本与窗帘交界样本通过门禁", () => {
  assert.doesNotThrow(() => evaluateViewportSample(makeValidForestSample()));
  assert.doesNotThrow(() => evaluateCurtainSeamAlignment(makeValidSeamSample()));
});

test("反例 1（主方案 §6.2）：与 .hero-content 相交的合成矩形（非底边带及默认字号底边带）判定失败", () => {
  const sampleSurface = makeValidForestSample({ route: "/" });
  // 将左下蕨叶拉宽拉高使其侵入 .hero-content (x: 380..1060, y: 240..560)
  const intruding = makeRect(0, 500, 420, 400);
  sampleSurface.parts[1] = {
    ...sampleSurface.parts[1],
    baseRect: intruding,
    phaseRects: [intruding],
  };
  assert.throws(() => evaluateViewportSample(sampleSurface), /hero-content/);

  // 默认字号下底边带与 .hero-content 相交同样必须失败
  const sampleBand = makeValidForestSample({
    route: "/",
    heroContentRect: makeRect(380, 200, 680, 660), // 下缘到 860，侵入 [846, 900] 底边带
  });
  assert.throws(() => evaluateViewportSample(sampleBand), /hero-content/);
});

test("反例 2（主方案 §6.2）：一组差 2px 的首幕与窗帘对齐矩形判定失败", () => {
  const seam = makeValidSeamSample();
  seam.pairs[1].curtainRect = {
    ...seam.pairs[1].curtainRect,
    top: seam.pairs[1].heroRect.top + 2,
    bottom: seam.pairs[1].heroRect.bottom + 2,
  };
  assert.throws(() => evaluateCurtainSeamAlignment(seam), /forest-fern.*top|对齐/);
});

test("反例 3（主方案 §6.2）：两份底边带同时偏移 2px（彼此相等但未贴住视口底部 innerHeight）判定失败", () => {
  const seam = makeValidSeamSample({ innerHeight: 844 });
  const shiftedBand = makeRect(0, 844 - 33.76 - 2, 390, 33.76); // bottom = 842 !== 844
  seam.pairs[0].heroRect = { ...shiftedBand };
  seam.pairs[0].curtainRect = { ...shiftedBand };
  assert.throws(() => evaluateCurtainSeamAlignment(seam), /innerHeight|底边带/);
});

test("反例 4（主方案 §6.2）：已交付主题出现空图元列表（DOM 空或裁剪后全不可见）判定失败", () => {
  const emptyDom = makeValidForestSample({
    roots: [{ placement: "global", scene: "forest", gutterCss: "104px", domPartCount: 0 }],
    parts: [],
  });
  assert.throws(() => evaluateViewportSample(emptyDom), /空|图元/);

  // 虽有 DOM 节点但全部处于 hidden / 被裁空
  const allHidden = makeValidForestSample();
  allHidden.parts = allHidden.parts.map((p) => ({ ...p, visibility: "hidden" }));
  assert.throws(() => evaluateViewportSample(allHidden), /可见图元/);
});

test("反例 5（主方案 §6.2）：已交付主题图元退化为 0×0 矩形判定失败", () => {
  const zeroRect = makeRect(0, 900, 0, 0);
  const sample = makeValidForestSample();
  sample.parts = sample.parts.map((p) => ({
    ...p,
    baseRect: zeroRect,
    phaseRects: [zeroRect],
  }));
  assert.throws(() => evaluateViewportSample(sample), /可见图元|0/);
});

test("反例 6（主方案 §6.2）：越出 gutter 1px 的 accent 矩形判定失败", () => {
  // clientWidth = 1328 时 gutter 恰为 48px；左留白 [0, 48]，右缘到 49px（越界 1px）必须失败
  const sampleLeftOverflow = makeValidForestSample({
    innerWidth: 1338,
    clientWidth: 1328,
    gutter: 48,
    roots: [{ placement: "global", scene: "forest", gutterCss: "48px", domPartCount: 3 }],
  });
  const badLeft = makeRect(37, 300, 12, 12); // right = 49 = gutter + 1
  sampleLeftOverflow.parts[2] = {
    ...sampleLeftOverflow.parts[2],
    baseRect: badLeft,
    phaseRects: [badLeft],
  };
  assert.throws(() => evaluateViewportSample(sampleLeftOverflow), /gutter|留白/);

  // 右留白 [1280, 1328]，左缘到 1279px（越界 1px）同样必须失败
  const sampleRightOverflow = makeValidForestSample({
    innerWidth: 1338,
    clientWidth: 1328,
    gutter: 48,
    roots: [{ placement: "global", scene: "forest", gutterCss: "48px", domPartCount: 3 }],
  });
  const badRight = makeRect(1279, 300, 12, 12); // left = 1279 = 1328 - 48 - 1
  sampleRightOverflow.parts[2] = {
    ...sampleRightOverflow.parts[2],
    baseRect: badRight,
    phaseRects: [badRight],
  };
  assert.throws(() => evaluateViewportSample(sampleRightOverflow), /gutter|留白/);
});

test("反例 7（主方案 §6.2）：只给窗帘那份蕨叶增加半个周期的 animation-delay，交界检查必须失败", () => {
  // decorSway 为 7000ms alternate（完整往返周期 14000ms，半周期 7000ms）
  const seamDelayOnly = makeValidSeamSample();
  seamDelayOnly.pairs[1].animations = [
    {
      name: "decorSway",
      hero: { startTime: 100.2, duration: 7000, delay: 0, direction: "alternate" },
      curtain: { startTime: 100.2, duration: 7000, delay: -7000, direction: "alternate" },
    },
  ];
  assert.throws(() => evaluateCurtainSeamAlignment(seamDelayOnly), /delay/);

  // 同时模拟暂停在同一文档时刻后因反相摆动（-2deg vs +2deg）造成的包围盒差异，同样被拦截
  const seamOppositeSway = makeValidSeamSample();
  seamOppositeSway.pairs[1].animations = [
    {
      name: "decorSway",
      hero: { startTime: 100.2, duration: 7000, delay: 0, direction: "alternate" },
      curtain: { startTime: 100.2, duration: 7000, delay: -3500, direction: "alternate" },
    },
  ];
  seamOppositeSway.pairs[1].curtainRect = makeRect(0, 745.2, 76.4, 98.8);
  assert.throws(() => evaluateCurtainSeamAlignment(seamOppositeSway), /delay|forest-fern/);
});

test("反例 8（主方案 §6.2）：32×32px 整圈旋转图元上缘距顶栏 4px，四等分时刻不交但扫过圆形外接盒判定失败", () => {
  const headerRect = makeRect(0, 0, 1440, 56);
  // 0deg 轴对齐盒：上缘 y = 60（距顶栏下缘 56px 恰为 4px）
  // 0°、90°、180°、270° 四个等分时刻下，正方形绕中心旋转后的轴对齐外接盒完全不变，均与顶栏不相交
  const axisAlignedSpinRect = makeRect(1380, 60, 32, 32);
  for (let k = 0; k < 4; k += 1) {
    assert.equal(rectsOverlap(axisAlignedSpinRect, headerRect), false);
  }

  // 45° 时中心 (1396, 76) 到角点距离 r = hypot(16, 16) ≈ 22.627px，上缘延伸到 53.373px（向上多出约 6.63px）
  const swept = sweptSpinBoundingRect(axisAlignedSpinRect);
  assert.ok(Math.abs(swept.top - (76 - Math.hypot(16, 16))) < 1e-6);
  assert.equal(rectsOverlap(swept, headerRect), true);

  const sample = makeValidForestSample({ siteHeaderRect: headerRect });
  sample.parts.push({
    name: "shore-sun",
    kind: "surface",
    placement: "global",
    visibility: "visible",
    display: "block",
    isBand: false,
    isSpin: true,
    baseRect: axisAlignedSpinRect,
    phaseRects: [axisAlignedSpinRect],
    hitInsideDecor: false,
  });
  assert.throws(() => evaluateViewportSample(sample), /site-header/);
});

test("pointer-events 与 <= 400px 降级表反例：elementFromPoint 命中装饰子树或 390px 丢失保留主体时失败", () => {
  const hitDecorSample = makeValidForestSample();
  hitDecorSample.parts[1] = { ...hitDecorSample.parts[1], hitInsideDecor: true };
  assert.throws(() => evaluateViewportSample(hitDecorSample), /pointer-events|命中/);

  // 390x844 (<= 400px) 森林必须保留 forest-band + forest-fern，且隐藏 forest-pines / forest-vine
  const xsMissingFern = makeValidForestSample({
    innerWidth: 390,
    innerHeight: 844,
    clientWidth: 390,
    gutter: 0,
    decorBandHeight: 33.76,
    roots: [{ placement: "global", scene: "forest", gutterCss: "0px", domPartCount: 1 }],
    parts: [
      {
        name: "forest-band",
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
    ],
  });
  assert.throws(() => evaluateViewportSample(xsMissingFern), /forest-fern|400px/);
});

test("evaluateSeamPaintPixels：交界线上方属首幕色、下方属窗帘色时通过；移除 clip-path 漏色到交界上方必败", () => {
  const validPixels = {
    curtainTop: 792,
    sampleX: 14,
    aboveY: 788,
    belowY: 796,
    expectedHeroRgb: [255, 0, 0],
    expectedCurtainRgb: [0, 220, 0],
    aboveRgb: [252, 4, 4],
    belowRgb: [3, 217, 5],
  };
  assert.doesNotThrow(() => evaluateSeamPaintPixels(validPixels));

  // 移除 .acts-curtain 的 clip-path 后，窗帘内 fixed 图元越过窗帘上缘画到上方，导致上方像素变成窗帘绿
  const leakedPixels = {
    ...validPixels,
    aboveRgb: [3, 218, 4],
  };
  assert.throws(() => evaluateSeamPaintPixels(leakedPixels), /交界线上方|clip-path/);
});

test("decodePngRgba 与 validateDeliveredThemes：还原 PNG 扫描线像素并在启动浏览器前拦截非法主题列表", () => {
  const mkChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4); // 解码器不依赖 CRC 即可还原，但块尾保留标准 4 字节 CRC 位
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  // 2x2 RGBA：第 0 行 filter=0 (红、蓝)，第 1 行 filter=2 Up (绿、白)
  const rawScanlines = Buffer.from([
    0, 255, 0, 0, 255, 0, 0, 255, 255,
    2, 1, 220, 0, 0, 255, 255, 0, 0,
  ]);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    mkChunk("IHDR", ihdr),
    mkChunk("IDAT", deflateSync(rawScanlines)),
    mkChunk("IEND", Buffer.alloc(0)),
  ]);
  const decoded = decodePngRgba(png);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);
  assert.deepEqual([...decoded.rgba.slice(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...decoded.rgba.slice(8, 12)], [0, 220, 0, 255]);

  assert.doesNotThrow(() => validateDeliveredThemes(["forest"]));
  assert.throws(() => validateDeliveredThemes([]), /不能为空/);
  assert.throws(() => validateDeliveredThemes(["mars"]), /未知主题/);
});

test("install20FpsRafThrottle：同批注册多个回调逐一触发各自 item.cb，且回调内跨批入队并立即取消的 id 不会被误清空", () => {
  const timers = [];
  let currentNow = 100;
  const fakeWin = {};
  install20FpsRafThrottle(fakeWin, {
    frameMs: 50,
    scheduleTimer: (fn, ms) => timers.push({ fn, ms }),
    now: () => currentNow,
  });

  const calls = [];
  let cancelledNextCalled = false;
  let validNextCalled = false;

  fakeWin.requestAnimationFrame((ts) => {
    calls.push(["cb1", ts]);
    // 在第 1 批回调执行期间注册第 2 批回调并立即取消其中一个
    const cancelledId = fakeWin.requestAnimationFrame(() => {
      cancelledNextCalled = true;
    });
    fakeWin.cancelAnimationFrame(cancelledId);
    fakeWin.requestAnimationFrame((ts2) => {
      validNextCalled = ts2 === 150;
    });
  });
  fakeWin.requestAnimationFrame((ts) => {
    calls.push(["cb2", ts]);
  });

  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 50);

  // 执行第 1 批：cb1 与 cb2 都必须收到 ts=100 各执行一次
  timers.shift().fn();
  assert.deepEqual(calls, [
    ["cb1", 100],
    ["cb2", 100],
  ]);

  // 执行第 2 批：已取消的 cancelledId 绝不能因第 1 批尾部的 clear() 而死灰复燃
  assert.equal(timers.length, 1);
  currentNow = 150;
  timers.shift().fn();
  assert.equal(cancelledNextCalled, false);
  assert.equal(validNextCalled, true);
});

test("evaluateViewportSample 防假通过反例：横向越出视口、visibility=collapse、空 textRects、篡改 sample.gutter 与意外 static 均失败", () => {
  // 1. 图元纵向在视口内但横向整体位于视口外（如 left: -300, width: 100），不得计入可见图元
  const offscreenHoriz = makeValidForestSample({
    clientWidth: 1200,
    innerWidth: 1200,
    gutter: 0,
    roots: [{ placement: "global", scene: "forest", gutterCss: "0px", domPartCount: 2 }],
    parts: [
      {
        name: "forest-band",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: true,
        isSpin: false,
        baseRect: makeRect(-1500, 846, 1200, 54),
        phaseRects: [makeRect(-1500, 846, 1200, 54)],
        hitInsideDecor: false,
      },
      {
        name: "forest-fern",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: makeRect(-300, 684, 100, 216),
        phaseRects: [makeRect(-300, 684, 100, 216)],
        hitInsideDecor: false,
      },
    ],
  });
  assert.throws(() => evaluateViewportSample(offscreenHoriz), /可见图元/);

  // 390x844 下若保留主体 forest-fern 横向移出视口，<= 400px 降级断言同样必须拦截
  const xsOffscreenFern = makeValidForestSample({
    innerWidth: 390,
    innerHeight: 844,
    clientWidth: 390,
    gutter: 0,
    decorBandHeight: 33.76,
    roots: [{ placement: "global", scene: "forest", gutterCss: "0px", domPartCount: 2 }],
    parts: [
      {
        name: "forest-band",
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
        name: "forest-fern",
        kind: "surface",
        placement: "global",
        visibility: "visible",
        display: "block",
        isBand: false,
        isSpin: false,
        baseRect: makeRect(-200, 748, 80, 96),
        phaseRects: [makeRect(-200, 748, 80, 96)],
        hitInsideDecor: false,
      },
    ],
  });
  assert.throws(() => evaluateViewportSample(xsOffscreenFern), /forest-fern/);

  // 2. visibility: "collapse" 等非 "visible" 值不得被当作可见图元放行
  const collapsed = makeValidForestSample();
  collapsed.parts = collapsed.parts.map((p) => ({ ...p, visibility: "collapse" }));
  assert.throws(() => evaluateViewportSample(collapsed), /可见图元/);

  // 3. 存在可见 accent 图元但 textRects 为空数组时，拒绝空转通过
  const emptyTextRects = makeValidForestSample({ textRects: [] });
  assert.throws(() => evaluateViewportSample(emptyTextRects), /textRects/);

  // 4. 即使传入伪造放大的 sample.gutter，仍按 clientWidth 推导的 expectedGutter 严格拦截越界 accent
  const spoofedGutter = makeValidForestSample({
    innerWidth: 1338,
    clientWidth: 1328,
    gutter: 200,
    roots: [{ placement: "global", scene: "forest", gutterCss: "48px", domPartCount: 3 }],
  });
  const over48 = makeRect(37, 300, 12, 12); // right = 49 > expectedGutter (48)
  spoofedGutter.parts[2] = { ...spoofedGutter.parts[2], baseRect: over48, phaseRects: [over48] };
  assert.throws(() => evaluateViewportSample(spoofedGutter), /留白/);

  // 5. 主矩阵采样中若根节点意外挂上 .theme-decor--static，必须立即报错防跳过相位极值检查
  const accidentalStatic = makeValidForestSample({
    roots: [
      {
        placement: "global",
        scene: "forest",
        gutterCss: "104px",
        domPartCount: 3,
        hasStaticClass: true,
      },
    ],
  });
  assert.throws(() => evaluateViewportSample(accidentalStatic), /theme-decor--static/);
});

test("evaluateCurtainSeamAlignment 防假通过反例：空动画列表、单维退化 0 高矩形及意外 static 均失败", () => {
  // 1. 森林等动态场景若所有配对图元的 animations 为空数组，不得空转通过
  const noAnims = makeValidSeamSample();
  noAnims.pairs = noAnims.pairs.map((p) => ({ ...p, animations: [] }));
  assert.throws(() => evaluateCurtainSeamAlignment(noAnims), /循环动画/);
  // 显式声明 expectAnimations: false（供未来无动画静态场景复用）时可放行
  assert.doesNotThrow(() => evaluateCurtainSeamAlignment(noAnims, { expectAnimations: false }));

  // 2. 单维退化（width > 0 但 height === 0）必须识别为空矩形并拦截不一致
  const oneDimZero = makeValidSeamSample();
  oneDimZero.pairs[1].heroRect = makeRect(0, 748, 73.85, 0);
  assert.throws(() => evaluateCurtainSeamAlignment(oneDimZero), /显隐状态不一致|对齐/);

  // 3. 窗帘交界采样时意外处于 .theme-decor--static 降档态必须失败
  const staticSeam = makeValidSeamSample({ hasStaticDecor: true });
  assert.throws(() => evaluateCurtainSeamAlignment(staticSeam), /theme-decor--static/);
});
