import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { parseDeliveredThemesArg } from "./theme-decor-geometry.mjs";
import { decodePngRgba, readPngRgbAt } from "./theme-decor-png.mjs";
import {
  PRELOAD_20FPS_RAF_THROTTLE_SCRIPT,
  PRELOAD_CLASSIC_SCROLLBAR_SCRIPT,
  PRELOAD_SKIP_SPLASH_SCRIPT,
  WAIT_TWO_FRAMES_EXPR,
  buildApplyScrollExpression,
  buildCollectCurtainSeamExpression,
  buildCollectViewportSampleExpression,
  buildReadmeCardTitleAlignExpression,
  buildSetupSeamPaintTestExpression,
  buildWaitForRouteReadyExpression,
  install20FpsRafThrottle,
} from "./theme-decor-probe.mjs";

test("decodePngRgba 与 readPngRgbAt：支持五种扫描线滤波器还原像素并执行坐标夹取读取", () => {
  const mkChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(3, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  // 2x3 RGBA：第 0 行 filter=0，第 1 行 filter=1 Sub，第 2 行 filter=4 Paeth
  const rawScanlines = Buffer.from([
    0, 255, 0, 0, 255, 0, 0, 255, 255,
    1, 0, 220, 0, 255, 10, 0, 10, 0,
    4, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    mkChunk("IHDR", ihdr),
    mkChunk("IDAT", deflateSync(rawScanlines)),
    mkChunk("IEND", Buffer.alloc(0)),
  ]);
  const decoded = decodePngRgba(png);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 3);
  assert.deepEqual(readPngRgbAt(decoded, 0, 0), [255, 0, 0]);
  assert.deepEqual(readPngRgbAt(decoded, 1, 0), [0, 0, 255]);
  assert.deepEqual(readPngRgbAt(decoded, 0, 1), [0, 220, 0]);
  assert.deepEqual(readPngRgbAt(decoded, 1, 1), [10, 220, 10]);
  assert.deepEqual(readPngRgbAt(decoded, 0, 2), [0, 220, 0]);

  // 2x3 RGB（colorType=2 无 alpha）：覆盖 filter=0（None）、filter=2（Up）与 filter=3（Average）
  const ihdrRgb = Buffer.alloc(13);
  ihdrRgb.writeUInt32BE(2, 0);
  ihdrRgb.writeUInt32BE(3, 4);
  ihdrRgb[8] = 8;
  ihdrRgb[9] = 2;
  const rawRgbScanlines = Buffer.from([
    0, 40, 80, 120, 100, 160, 200,
    2, 10, 20, 30, 50, 40, 55,
    3, 5, 10, 15, 10, 20, 8,
  ]);
  const pngRgb = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    mkChunk("IHDR", ihdrRgb),
    mkChunk("IDAT", deflateSync(rawRgbScanlines)),
    mkChunk("IEND", Buffer.alloc(0)),
  ]);
  const decodedRgb = decodePngRgba(pngRgb);
  assert.equal(decodedRgb.width, 2);
  assert.equal(decodedRgb.height, 3);
  assert.deepEqual(readPngRgbAt(decodedRgb, 0, 0), [40, 80, 120]);
  assert.deepEqual(readPngRgbAt(decodedRgb, 1, 0), [100, 160, 200]);
  assert.deepEqual(readPngRgbAt(decodedRgb, 0, 1), [50, 100, 150]);
  assert.deepEqual(readPngRgbAt(decodedRgb, 1, 1), [150, 200, 255]);
  assert.deepEqual(readPngRgbAt(decodedRgb, 0, 2), [30, 60, 90]);
  assert.deepEqual(readPngRgbAt(decodedRgb, 1, 2), [100, 150, 180]);
  // colorType=2 解码后每个像素的 alpha 通道均应补足为 255
  for (let p = 0; p < decodedRgb.width * decodedRgb.height; p += 1) {
    assert.equal(decodedRgb.rgba[p * 4 + 3], 255);
  }
});

test("parseDeliveredThemesArg：省略返回 undefined，支持合法逗号列表，并拦截空值、重复传参与未知主题名", () => {
  assert.equal(parseDeliveredThemesArg(["node", "verify-theme-decor.mjs", "--headless"]), undefined);
  assert.deepEqual(
    parseDeliveredThemesArg(["node", "verify-theme-decor.mjs", "--delivered-themes=midnight, shore"]),
    ["midnight", "shore"],
  );
  assert.throws(
    () => parseDeliveredThemesArg(["node", "verify-theme-decor.mjs", "--delivered-themes="]),
    /不能为空/,
  );
  assert.throws(
    () => parseDeliveredThemesArg(["node", "verify-theme-decor.mjs", "--delivered-themes= , "]),
    /不能为空/,
  );
  assert.throws(
    () =>
      parseDeliveredThemesArg([
        "node",
        "verify-theme-decor.mjs",
        "--delivered-themes=forest",
        "--delivered-themes=shore",
      ]),
    /只能传一次/,
  );
  assert.throws(
    () => parseDeliveredThemesArg(["node", "verify-theme-decor.mjs", "--delivered-themes=forest,mars"]),
    /未知主题/,
  );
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

  timers.shift().fn();
  assert.deepEqual(calls, [
    ["cb1", 100],
    ["cb2", 100],
  ]);

  assert.equal(timers.length, 1);
  currentNow = 150;
  timers.shift().fn();
  assert.equal(cancelledNextCalled, false);
  assert.equal(validNextCalled, true);
});

test("theme-decor-probe 表达式与预加载脚本：全部可通过 new Function 语法解析并包含关键采样契约", () => {
  const expressions = [
    ["WAIT_TWO_FRAMES_EXPR", `return (${WAIT_TWO_FRAMES_EXPR});`],
    ["PRELOAD_SKIP_SPLASH_SCRIPT", PRELOAD_SKIP_SPLASH_SCRIPT],
    ["PRELOAD_CLASSIC_SCROLLBAR_SCRIPT", PRELOAD_CLASSIC_SCROLLBAR_SCRIPT],
    ["PRELOAD_20FPS_RAF_THROTTLE_SCRIPT", PRELOAD_20FPS_RAF_THROTTLE_SCRIPT],
    [
      "buildWaitForRouteReadyExpression",
      `return (${buildWaitForRouteReadyExpression({ path: "/blog/student", testId: "page-note" }, 12000)});`,
    ],
    ["buildApplyScrollExpression", `return (${buildApplyScrollExpression("seam60")});`],
    [
      "buildCollectViewportSampleExpression",
      `return (${buildCollectViewportSampleExpression({ label: "t", route: "/", theme: "forest" })});`,
    ],
    [
      "buildCollectCurtainSeamExpression",
      `return (${buildCollectCurtainSeamExpression({ label: "seam", tallHero: true })});`,
    ],
    ["buildSetupSeamPaintTestExpression", `return (${buildSetupSeamPaintTestExpression()});`],
    ["buildReadmeCardTitleAlignExpression", `return (${buildReadmeCardTitleAlignExpression()});`],
  ];

  for (const [name, body] of expressions) {
    assert.doesNotThrow(() => new Function(body), `${name} 生成的 JS 表达式存在语法错误`);
  }

  const viewportExpr = buildCollectViewportSampleExpression({
    label: "1920x1080 / forest / /",
    route: "/",
    theme: "forest",
  });
  assert.match(viewportExpr, /computeAnimationSampleTimes/);
  assert.match(viewportExpr, /clipDecorRectByCurtain/);
  assert.match(viewportExpr, /svg text/);
  assert.match(viewportExpr, /theme-decor--static/);
  assert.match(viewportExpr, /contain/);

  const seamExpr = buildCollectCurtainSeamExpression({ label: "seam", tallHero: false });
  assert.match(seamExpr, /curtainSurfaces\.length/);
  assert.match(seamExpr, /document\.timeline\.currentTime/);

  const alignExpr = buildReadmeCardTitleAlignExpression();
  assert.match(alignExpr, /1\.5/);
});
