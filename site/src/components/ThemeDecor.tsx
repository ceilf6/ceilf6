import { useIsPresent } from "framer-motion";
import { useEffect, useId, useMemo, useState, type CSSProperties, type ReactElement } from "react";
import { useFxProbeStart, useFxQuality } from "../fx/quality";
import { useTheme, type ThemeId } from "../theme/theme";
import { usePageSettled } from "./PageTransition";
import "./ThemeDecor.css";

/**
 * 主题装饰层：按当前主题在视口四角与底边绘制场景图元（方案 §4）。
 * 三处挂载共用同一视口坐标系（position: fixed），由 placement 区分层级与亮点：
 * - global：二级页全局层，位于页面内容之下，负责启动帧率探针；
 * - hero：首页首幕，盖在极光之上、首幕文字之下；
 * - curtain：首页窗帘内，不渲染 accent（窗帘里 README 卡片铺满整行，文字会进入留白区）。
 * 颜色只来自 tokens.css 的 --decor-*-rgb，TSX 中不写任何颜色字面量。
 */
export type DecorPlacement = "global" | "hero" | "curtain";

/** 站内最宽内容列：画廊 max-width 1400px 减去左右各 100px 内边距 */
export const CONTENT_MAX_PX = 1200;
/** 外侧留白不足该宽度时不渲染亮点 */
export const ACCENT_MIN_GUTTER_PX = 48;
/** 海滩右上太阳光芯（28×28，中心距右 78px）零偏移同心且留 8px 内侧余量所需最小留白（78 + 14 + 8） */
export const SHORE_CORE_MIN_GUTTER_PX = 100;
/** 星夜右上白亮圆月（56×56 含柔光晕，right: 6px）完整落入右侧留白带所需最小留白（56 + 6 = 62 -> clientWidth >= 1356） */
export const MIDNIGHT_MOON_MIN_GUTTER_PX = 62;
/** 星夜两侧留白斜拱星河（left/right: 4px，最窄盒宽 W = 52px）挂载所需最小留白（64 -> clientWidth >= 1360） */
export const MIDNIGHT_RIVER_MIN_GUTTER_PX = 64;

const SHORT_VIEWPORT_MAX_HEIGHT_PX = 540;

/** 内容列外侧单边留白（含 16px 安全距离）；clientWidth 不含常驻滚动条 */
export function computeGutter(clientWidth: number): number {
  return (clientWidth - CONTENT_MAX_PX) / 2 - 16;
}

function readClientWidth(): number {
  return typeof document === "undefined" ? 0 : document.documentElement.clientWidth;
}

function readIsShortViewport(): boolean {
  return typeof window !== "undefined" && window.innerHeight <= SHORT_VIEWPORT_MAX_HEIGHT_PX;
}

export interface ViewportMetrics {
  gutter: number;
  isShortViewport: boolean;
}

/** 视口度量：统一监听 resize、根元素 ResizeObserver 与 (max-height: 540px) 媒体查询变化 */
function useViewportMetrics(): ViewportMetrics {
  const [metrics, setMetrics] = useState(() => ({
    width: readClientWidth(),
    isShortViewport: readIsShortViewport(),
  }));
  useEffect(() => {
    const update = () => {
      const width = readClientWidth();
      const isShortViewport = readIsShortViewport();
      setMetrics((prev) =>
        prev.width === width && prev.isShortViewport === isShortViewport
          ? prev
          : { width, isShortViewport },
      );
    };
    update();
    window.addEventListener("resize", update);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(document.documentElement);
    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(max-height: 540px)")
        : null;
    mql?.addEventListener?.("change", update);
    return () => {
      window.removeEventListener("resize", update);
      ro?.disconnect();
      mql?.removeEventListener?.("change", update);
    };
  }, []);
  return {
    gutter: computeGutter(metrics.width),
    isShortViewport: metrics.isShortViewport,
  };
}

function FxProbeStarter() {
  useFxProbeStart();
  return null;
}

// ---------- 森林场景几何（确定性生成，无随机数） ----------

const round = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** 底边草叶带：沿底边排布高低错落的尖叶，viewBox 1200×60，横向随视口拉伸 */
function grassPath(): string {
  const parts = ["M0 60"];
  const heights = [26, 40, 31, 46, 22, 36, 44, 28];
  for (let i = 0, x = 0; x < 1200; i++, x += 15) {
    const h = heights[i % heights.length];
    const lean = (i % 3) - 1;
    parts.push(`L${x} 60 L${round(x + 6 + lean * 3)} ${60 - h} L${x + 15} 60`);
  }
  parts.push("L1200 60 Z");
  return parts.join(" ");
}

interface Frond {
  /** 叶柄起点与终点、二次贝塞尔控制点（viewBox 200×260 坐标） */
  x0: number;
  y0: number;
  cx: number;
  cy: number;
  x1: number;
  y1: number;
  leaflets: number;
  size: number;
}

const FERN_FRONDS: readonly Frond[] = [
  { x0: 18, y0: 260, cx: 30, cy: 150, x1: 92, y1: 30, leaflets: 16, size: 30 },
  { x0: 24, y0: 260, cx: 80, cy: 190, x1: 180, y1: 116, leaflets: 14, size: 28 },
  { x0: 12, y0: 260, cx: 2, cy: 170, x1: 30, y1: 56, leaflets: 13, size: 24 },
  { x0: 22, y0: 260, cx: 70, cy: 230, x1: 150, y1: 214, leaflets: 9, size: 20 },
];

function bezier(f: Frond, t: number): [number, number] {
  const u = 1 - t;
  return [u * u * f.x0 + 2 * u * t * f.cx + t * t * f.x1, u * u * f.y0 + 2 * u * t * f.cy + t * t * f.y1];
}

function frondStem(f: Frond): string {
  return `M${f.x0} ${f.y0} Q${f.cx} ${f.cy} ${f.x1} ${f.y1}`;
}

/** 沿叶柄两侧交替排布的小叶（每片为一个尖叶形三角），越靠近叶尖越小 */
function frondLeaflets(f: Frond): string {
  const parts: string[] = [];
  for (let i = 1; i <= f.leaflets; i++) {
    const t = 0.12 + (0.86 * i) / f.leaflets;
    const [x, y] = bezier(f, t);
    const [nx, ny] = bezier(f, Math.min(1, t + 0.01));
    const len = Math.hypot(nx - x, ny - y) || 1;
    // 叶柄切线的法向
    const px = -(ny - y) / len;
    const py = (nx - x) / len;
    const s = f.size * (1 - t * 0.7);
    for (const side of [1, -1]) {
      const tipX = x + px * s * side + ((nx - x) / len) * s * 0.5;
      const tipY = y + py * s * side + ((ny - y) / len) * s * 0.5;
      const baseX = x + ((nx - x) / len) * s * 0.35;
      const baseY = y + ((ny - y) / len) * s * 0.35;
      parts.push(`M${round(x)} ${round(y)} L${round(tipX)} ${round(tipY)} L${round(baseX)} ${round(baseY)} Z`);
    }
  }
  return parts.join(" ");
}

/** 松树剪影：多层三角树冠 + 树干，(x, 底边 y, 宽, 高) */
function pinePath(x: number, base: number, w: number, h: number): string {
  const tiers = 4;
  const parts: string[] = [];
  for (let i = 0; i < tiers; i++) {
    const top = base - h + (h * 0.78 * i) / tiers;
    const bottom = top + h * 0.38;
    const half = (w / 2) * (0.45 + (0.55 * (i + 1)) / tiers);
    parts.push(`M${round(x)} ${round(top)} L${round(x + half)} ${round(bottom)} L${round(x - half)} ${round(bottom)} Z`);
  }
  return parts.join(" ");
}

function trunkPath(x: number, base: number, h: number, w: number): string {
  return `M${round(x - w / 2)} ${base} L${round(x - w / 2)} ${round(base - h)} L${round(x + w / 2)} ${round(base - h)} L${round(x + w / 2)} ${base} Z`;
}

/** 垂藤：自右上角垂下的藤茎与互生叶，viewBox 160×200 */
function vineStem(): string {
  return "M150 0 C142 40 156 70 138 104 C124 132 132 162 116 196";
}

function vineLeaves(): string {
  const leaves: [number, number, number][] = [
    [148, 26, -1],
    [146, 52, 1],
    [140, 80, -1],
    [134, 108, 1],
    [128, 134, -1],
    [126, 160, 1],
    [118, 186, -1],
  ];
  return leaves
    .map(([x, y, side]) => {
      const tx = x + side * 18;
      return `M${x} ${y} Q${tx} ${y - 10} ${tx + side * 4} ${y + 6} Q${x + side * 8} ${y + 12} ${x} ${y} Z`;
    })
    .join(" ");
}

const GRASS_D = grassPath();
const FERN_STEMS = FERN_FRONDS.map(frondStem);
const FERN_LEAVES = FERN_FRONDS.map(frondLeaflets);
const PINES = [
  { x: 150, w: 120, h: 250, far: true },
  { x: 70, w: 92, h: 190, far: false },
  { x: 196, w: 70, h: 150, far: false },
];
const VINE_STEM = vineStem();
const VINE_LEAVES = vineLeaves();

/** 萤火（accent）：side 决定左右留白带，along 为留白宽度内的相对位置，周期与相位错开 */
const FIREFLIES = [
  { side: "left", along: 0.22, top: 34, dur: 7, delay: -1 },
  { side: "left", along: 0.5, top: 52, dur: 9, delay: -4 },
  { side: "left", along: 0.3, top: 68, dur: 11, delay: -2 },
  { side: "left", along: 0.55, top: 82, dur: 8, delay: -6 },
  { side: "right", along: 0.25, top: 40, dur: 10, delay: -3 },
  { side: "right", along: 0.52, top: 58, dur: 6, delay: -5 },
  { side: "right", along: 0.35, top: 72, dur: 9, delay: -7 },
  { side: "right", along: 0.18, top: 86, dur: 7, delay: -2 },
] as const;

// ---------- 海滩场景几何（确定性生成，无随机数） ----------

/** 双周期无缝拼接海浪路径：两个完全相同的 1200 宽周期拼成 2400 宽，translateX(-50%) 无缝循环 */
function dualWavePath(yBase: number, wavesPerPeriod: number, amp: number): string {
  const segW = 1200 / wavesPerPeriod;
  const c1 = segW * 0.25;
  const c2 = segW * 0.75;
  const cmds = [`M0 ${yBase}`];
  for (let period = 0; period < 2; period++) {
    const ox = period * 1200;
    for (let i = 0; i < wavesPerPeriod; i++) {
      const sx = ox + i * segW;
      const a = i % 2 === 0 ? amp : round(amp * 0.82);
      cmds.push(
        `C${round(sx + c1)} ${round(yBase - a)} ${round(sx + c2)} ${round(yBase + a)} ${round(sx + segW)} ${yBase}`,
      );
    }
  }
  cmds.push("L2400 60 L0 60 Z");
  return cmds.join(" ");
}

const FAR_WAVE_D = dualWavePath(23, 4, 13);
const NEAR_WAVE_D = dualWavePath(35, 3, 12);

/** 左下遮阳伞与沙丘（viewBox 200×260）：浪沫沙丘弧 + 倾斜伞杆 + 四瓣交替条纹伞面 */
const UMBRELLA_DUNE_D = "M0 260 L0 226 Q68 206 168 260 Z";
const UMBRELLA_POLE_D = "M54 240 L89 68";
const UMBRELLA_STRIPE_A_D =
  "M87 76 Q36 62 7 99 Q26 96 43 106 Q58 76 87 76 Z M87 76 Q83 92 79 114 Q98 111 115 122 Q108 87 87 76 Z";
const UMBRELLA_STRIPE_B_D =
  "M87 76 Q58 76 43 106 Q62 103 79 114 Q83 92 87 76 Z M87 76 Q108 87 115 122 Q134 118 151 129 Q134 83 87 76 Z";
const UMBRELLA_RIB_D = "M87 76 Q58 76 43 106 M87 76 Q83 92 79 114 M87 76 Q108 87 115 122";

/** 右下棕榈树（viewBox 220×260）：向内倾斜树干 + 5 片羽状裂叶 */
const PALM_TRUNK_D = "M186 260 Q160 176 112 88 L121 85 Q172 174 206 260 Z";

interface PalmLeafSpec {
  cx: number;
  cy: number;
  x1: number;
  y1: number;
  droop: number;
}

const PALM_LEAF_SPECS: readonly PalmLeafSpec[] = [
  { cx: 66, cy: 76, x1: 20, y1: 118, droop: 16 },
  { cx: 74, cy: 42, x1: 30, y1: 60, droop: 15 },
  { cx: 112, cy: 26, x1: 96, y1: 22, droop: 13 },
  { cx: 158, cy: 36, x1: 196, y1: 54, droop: -15 },
  { cx: 168, cy: 70, x1: 210, y1: 112, droop: -16 },
];

function palmLeafPath(spec: PalmLeafSpec): string {
  const x0 = 116;
  const y0 = 86;
  const qPt = (t: number): [number, number] => {
    const u = 1 - t;
    return [
      u * u * x0 + 2 * u * t * spec.cx + t * t * spec.x1,
      u * u * y0 + 2 * u * t * spec.cy + t * t * spec.y1,
    ];
  };
  const segs = [`M${x0} ${y0} Q${spec.cx} ${spec.cy} ${spec.x1} ${spec.y1}`];
  const notches = 5;
  for (let k = notches - 1; k >= 1; k--) {
    const tTip = (k + 0.35) / notches;
    const tNotch = k / notches;
    const [tx, ty] = qPt(tTip);
    const [nx, ny] = qPt(tNotch);
    const scale = Math.sin(Math.PI * tTip);
    const barbY = Math.abs(spec.droop) * scale;
    const barbX = (spec.droop >= 0 ? 5 : -5) * scale;
    segs.push(`L${round(tx + barbX)} ${round(ty + barbY)} L${round(nx)} ${round(ny + 3.5 * scale)}`);
  }
  segs.push("Z");
  return segs.join(" ");
}

const PALM_LEAVES_D = PALM_LEAF_SPECS.map(palmLeafPath);

/**
 * 右上太阳（viewBox 160×160）：中心 (80, 80) 半径 30 圆面 + 8 条等角短射线（尖端半径 52）。
 * k = 4..7 由 k = 0..3 关于 (80, 80) 精确中心反射 (160 - x, 160 - y) 生成，
 * 保证未旋转 fill-box 严格为 [28, 28, 132, 132]，绕 50% 50% 旋转零偏心摆动。
 */
function sunSymmetricPath(): string {
  const cx = 80;
  const cy = 80;
  const rDisc = 30;
  const rBase = 36;
  const rTip = 52;
  const halfAngle = 0.14;

  const halfRays: Array<[[number, number], [number, number], [number, number]]> = [];
  for (let k = 0; k < 4; k++) {
    const theta = (k * Math.PI) / 4;
    const b1: [number, number] = [
      round2(cx + rBase * Math.cos(theta - halfAngle)),
      round2(cy + rBase * Math.sin(theta - halfAngle)),
    ];
    const tip: [number, number] =
      k === 0
        ? [cx + rTip, cy]
        : k === 2
          ? [cx, cy + rTip]
          : [round2(cx + rTip * Math.cos(theta)), round2(cy + rTip * Math.sin(theta))];
    const b2: [number, number] = [
      round2(cx + rBase * Math.cos(theta + halfAngle)),
      round2(cy + rBase * Math.sin(theta + halfAngle)),
    ];
    halfRays.push([b1, tip, b2]);
  }

  const allRays = [
    ...halfRays,
    ...halfRays.map(
      ([b1, tip, b2]): [[number, number], [number, number], [number, number]] => [
        [round2(160 - b1[0]), round2(160 - b1[1])],
        [round2(160 - tip[0]), round2(160 - tip[1])],
        [round2(160 - b2[0]), round2(160 - b2[1])],
      ],
    ),
  ];

  const disc = `M${cx - rDisc} ${cy} A${rDisc} ${rDisc} 0 1 0 ${cx + rDisc} ${cy} A${rDisc} ${rDisc} 0 1 0 ${cx - rDisc} ${cy} Z`;
  const rays = allRays
    .map(([b1, tip, b2]) => `M${b1[0]} ${b1[1]} L${tip[0]} ${tip[1]} L${b2[0]} ${b2[1]} Z`)
    .join(" ");
  return `${disc} ${rays}`;
}

const SUN_D = sunSymmetricPath();

/** 左上 3 只简洁弧线海鸥（viewBox 120×56） */
const GULLS_D =
  "M6 26 Q18 12 30 24 Q42 12 54 26 M62 16 Q72 5 82 15 Q92 5 102 16 M38 44 Q46 35 54 43 Q62 35 70 44";

const GLINT_STAR_D = "M6 0 L7.4 4.6 L12 6 L7.4 7.4 L6 12 L4.6 7.4 L0 6 L4.6 4.6 Z";

const SHORE_GLINTS = [
  { side: "left", along: 0.28, top: 64, dur: 5, delay: -1 },
  { side: "left", along: 0.62, top: 82, dur: 7, delay: -4 },
  { side: "right", along: 0.34, top: 68, dur: 6, delay: -2.5 },
  { side: "right", along: 0.58, top: 85, dur: 8, delay: -5 },
] as const;

// ---------- 星夜场景几何（确定性生成，无随机数） ----------

/** 满月月海单条复合路径（viewBox 56×56，月心 (28, 28) r=20：左上雨海/风暴洋、中部澄海/静海、右侧危海、左下云海） */
const MOON_MARE_D =
  "M16.5 21.5 C15.2 17.8 18.8 14.2 23.2 15 C26.8 15.6 28 19.2 25.8 22.4 C24.2 24.8 21.8 26.8 18.6 26.2 C16.4 25.7 17.4 23.6 16.5 21.5 Z " +
  "M28.4 21.2 C31.6 19.6 35.8 21 37 24.4 C38.2 27.6 36.4 31.8 33 32.6 C30.2 33.2 28.6 30.6 27.2 28.4 C25.8 26.2 25.8 22.5 28.4 21.2 Z " +
  "M39.6 23 C41.4 22.4 43 24.2 42.6 26.4 C42.2 28.2 40.4 28.8 39.2 27.4 C38.2 26.2 38.2 23.5 39.6 23 Z " +
  "M20.2 32.2 C22.4 30.6 26.2 31.6 27 34.2 C27.8 36.6 25 38.8 22 38.2 C19.4 37.6 18.4 33.5 20.2 32.2 Z";

/** 星夜底边远山山脊（viewBox 1200×60，多正弦确定性叠加，峰高约 34–46） */
function horizonFarPath(): string {
  const steps = 60;
  const cmds = ["M0 60"];
  for (let i = 0; i <= steps; i++) {
    const x = (1200 * i) / steps;
    const t = i / steps;
    const h =
      33 +
      6.5 * Math.sin(2 * Math.PI * t * 1.6 + 0.4) +
      4.2 * Math.sin(2 * Math.PI * t * 3.3 + 1.7) +
      2.3 * Math.cos(2 * Math.PI * t * 5.1 - 0.6);
    cmds.push(`L${round(x)} ${round(60 - h)}`);
  }
  cmds.push("L1200 60 Z");
  return cmds.join(" ");
}

/** 星夜底边近山丘陵（viewBox 1200×60，峰高约 18–30，左右两端略高向中间收拢） */
function horizonNearPath(): string {
  const steps = 60;
  const cmds = ["M0 60"];
  for (let i = 0; i <= steps; i++) {
    const x = (1200 * i) / steps;
    const t = i / steps;
    const cornerLift = 7 * (2 * t - 1) * (2 * t - 1);
    const h =
      17 +
      cornerLift +
      3.6 * Math.sin(2 * Math.PI * t * 2.2 - 0.4) +
      2.1 * Math.cos(2 * Math.PI * t * 4.4 - 0.5);
    cmds.push(`L${round(x)} ${round(60 - h)}`);
  }
  cmds.push("L1200 60 Z");
  return cmds.join(" ");
}

export const HORIZON_FAR_D = horizonFarPath();
export const HORIZON_NEAR_D = horizonNearPath();

/** 星夜左右星点的纵向定位表达式：右侧 5 颗星下限 156px（避让月亮盒底 140px + 16px），左侧保持 76px */
export function midnightStarTopCss(side: "left" | "right", topPct: number): string {
  return side === "right" ? `max(156px, ${topPct}%)` : `max(76px, ${topPct}%)`;
}
const MIDNIGHT_STAR_D = "M5 0 L6.2 3.8 L10 5 L6.2 6.2 L5 10 L3.8 6.2 L0 5 L3.8 3.8 Z";

const MIDNIGHT_STARS = [
  { side: "left", along: 0.24, top: 18, dur: 5, delay: -1 },
  { side: "left", along: 0.64, top: 32, dur: 7, delay: -3.5 },
  { side: "left", along: 0.36, top: 48, dur: 4, delay: -2 },
  { side: "left", along: 0.72, top: 66, dur: 8, delay: -5.5 },
  { side: "left", along: 0.3, top: 82, dur: 6, delay: -4 },
  { side: "right", along: 0.66, top: 24, dur: 9, delay: -6 },
  { side: "right", along: 0.28, top: 40, dur: 5, delay: -2.5 },
  { side: "right", along: 0.58, top: 56, dur: 7, delay: -1.5 },
  { side: "right", along: 0.34, top: 72, dur: 6, delay: -4.5 },
  { side: "right", along: 0.62, top: 84, dur: 8, delay: -3 },
] as const;

const MIDNIGHT_RIVER_VIEW_H = 480;
const MIDNIGHT_RIVER_MAX_W = 280;
const MIDNIGHT_RIVER_MIN_W = MIDNIGHT_RIVER_MIN_GUTTER_PX - 12;
const MIDNIGHT_RIVER_DUST_COUNT = 50;
const MIDNIGHT_RIVER_TWINKLE_COUNT = 6;

export interface MidnightRiverEllipseSpec {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  transform: string;
}

export interface MidnightRiverSideGeometry {
  width: number;
  ellipses: readonly [MidnightRiverEllipseSpec, MidnightRiverEllipseSpec];
  dustD: string;
  twinkleAD: string;
  twinkleBD: string;
}

export function computeMidnightRiverWidth(gutter: number): number {
  return Math.min(Math.max(MIDNIGHT_RIVER_MIN_W, Math.floor(gutter) - 12), MIDNIGHT_RIVER_MAX_W);
}

function riverHash01(seed: number): number {
  let h = (seed + 0x9e3779b9) | 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function circleArcSubpath(cx: number, cy: number, r: number): string {
  const x = round2(cx);
  const y = round2(cy);
  const rad = round2(r);
  const d = round2(rad * 2);
  return `M ${x} ${y} m -${rad} 0 a ${rad} ${rad} 0 1 0 ${d} 0 a ${rad} ${rad} 0 1 0 -${d} 0`;
}

function buildRiverSide(width: number, side: "left" | "right"): MidnightRiverSideGeometry {
  const W = clampNum(Math.floor(width), MIDNIGHT_RIVER_MIN_W, MIDNIGHT_RIVER_MAX_W);
  const H = MIDNIGHT_RIVER_VIEW_H;
  const x0 = side === "left" ? 0.2 * W : 0.8 * W;
  const x1 = side === "left" ? 0.8 * W : 0.2 * W;
  const dx = x1 - x0;
  const dy = -H;
  const spineLen = Math.hypot(dx, dy);
  const nx = -dy / spineLen;
  const ny = dx / spineLen;

  const tiltDeg = round2(
    ((side === "left" ? 1 : -1) * Math.atan2(0.6 * W, H) * 180) / Math.PI,
  );
  const cx1 = round2(side === "left" ? 0.404 * W : (1 - 0.404) * W);
  const cy1 = 316.8;
  const rx1 = round2(Math.min(0.32 * W, 56));
  const ry1 = 155;
  const cx2 = round2(side === "left" ? 0.596 * W : (1 - 0.596) * W);
  const cy2 = 163.2;
  const rx2 = round2(Math.min(0.28 * W, 48));
  const ry2 = 145;

  const seedBase = side === "left" ? 173 : 977;
  const mapDot = (u: number, g: number, spreadFactor: number, maxSpread: number, r: number) => {
    const spread = Math.min(spreadFactor * W, maxSpread) * (1 - 0.25 * u * u);
    const v = g * 2 * spread;
    const rad = round2(r);
    const pad = rad + 2.05;
    const cx = clampNum(x0 + dx * u + nx * v, pad, W - pad);
    const cy = clampNum(H + dy * u + ny * v, pad, H - pad);
    return circleArcSubpath(cx, cy, rad);
  };

  const dustParts: string[] = [];
  for (let i = 0; i < MIDNIGHT_RIVER_DUST_COUNT; i++) {
    const s = seedBase + i * 17;
    const u = clampNum(
      0.03 + ((i + 0.15 + 0.7 * riverHash01(s + 1)) / MIDNIGHT_RIVER_DUST_COUNT) * 0.93,
      0.03,
      0.96,
    );
    const g = (riverHash01(s + 2) + riverHash01(s + 3) + riverHash01(s + 4)) / 3 - 0.5;
    const r = 0.6 + 0.72 * Math.pow(riverHash01(s + 5), 1.35);
    dustParts.push(mapDot(u, g, 0.32, 58, r));
  }

  const twinkleAParts: string[] = [];
  const twinkleBParts: string[] = [];
  for (let k = 0; k < MIDNIGHT_RIVER_TWINKLE_COUNT; k++) {
    const s = seedBase + 2000 + k * 23;
    const u = clampNum(
      0.08 + ((k + 0.2 + 0.6 * riverHash01(s + 1)) / MIDNIGHT_RIVER_TWINKLE_COUNT) * 0.82,
      0.08,
      0.9,
    );
    const g = (riverHash01(s + 2) + riverHash01(s + 3) + riverHash01(s + 4)) / 3 - 0.5;
    const r = 1.35 + 0.25 * riverHash01(s + 5);
    const subpath = mapDot(u, g, 0.22, 38, r);
    if (k % 2 === 0) {
      twinkleAParts.push(subpath);
    } else {
      twinkleBParts.push(subpath);
    }
  }

  return {
    width: W,
    ellipses: [
      { cx: cx1, cy: cy1, rx: rx1, ry: ry1, transform: `rotate(${tiltDeg} ${cx1} ${cy1})` },
      { cx: cx2, cy: cy2, rx: rx2, ry: ry2, transform: `rotate(${tiltDeg} ${cx2} ${cy2})` },
    ],
    dustD: dustParts.join(" "),
    twinkleAD: twinkleAParts.join(" "),
    twinkleBD: twinkleBParts.join(" "),
  };
}

export function buildMidnightRiverGeometry(width: number): {
  left: MidnightRiverSideGeometry;
  right: MidnightRiverSideGeometry;
} {
  return {
    left: buildRiverSide(width, "left"),
    right: buildRiverSide(width, "right"),
  };
}

interface SceneProps {
  accents: boolean;
  gutter: number;
  isShortViewport: boolean;
}

function ForestScene({ accents }: SceneProps): ReactElement {
  return (
    <>
      <svg
        className="decor-part decor-band"
        data-decor-part="forest-band"
        data-decor-kind="surface"
        viewBox="0 0 1200 60"
        preserveAspectRatio="none"
      >
        <path className="decor-fill-1" d={GRASS_D} />
      </svg>
      <svg
        className="decor-part decor-corner decor-corner--left"
        data-decor-part="forest-fern"
        data-decor-kind="surface"
        viewBox="0 0 200 260"
        preserveAspectRatio="xMinYMax meet"
      >
        <g className="decor-sway">
          {FERN_STEMS.map((d, i) => (
            <g key={d}>
              <path className="decor-stroke-4" d={d} />
              <path className="decor-fill-2" d={FERN_LEAVES[i]} />
            </g>
          ))}
        </g>
      </svg>
      <svg
        className="decor-part decor-corner decor-corner--right decor-hide-xs"
        data-decor-part="forest-pines"
        data-decor-kind="surface"
        viewBox="0 0 240 280"
        preserveAspectRatio="xMaxYMax meet"
      >
        {PINES.map((p) => (
          <g key={p.x}>
            <path className="decor-fill-4" d={trunkPath(p.x, 280, p.h * 0.2, p.w * 0.1)} />
            <path className={p.far ? "decor-fill-1 decor-faint" : "decor-fill-1"} d={pinePath(p.x, 280 - p.h * 0.12, p.w, p.h * 0.88)} />
          </g>
        ))}
      </svg>
      <svg
        className="decor-part decor-top decor-hide-xs"
        data-decor-part="forest-vine"
        data-decor-kind="surface"
        viewBox="0 0 160 200"
        preserveAspectRatio="xMaxYMin meet"
      >
        <path className="decor-stroke-4" d={VINE_STEM} />
        <path className="decor-fill-2" d={VINE_LEAVES} />
      </svg>
      {accents &&
        FIREFLIES.map((f, i) => (
          <svg
            key={i}
            className="decor-part decor-firefly"
            data-decor-part={`forest-firefly-${i + 1}`}
            data-decor-kind="accent"
            viewBox="0 0 12 12"
            style={{
              [f.side]: `calc(var(--decor-gutter) * ${f.along})`,
              top: `${f.top}%`,
              animationDuration: `${f.dur}s`,
              animationDelay: `${f.delay}s`,
            }}
          >
            <circle className="decor-glow decor-glow--halo" cx="6" cy="6" r="6" />
            <circle className="decor-glow" cx="6" cy="6" r="2.4" />
          </svg>
        ))}
    </>
  );
}

function ShoreScene({ accents, gutter, isShortViewport }: SceneProps): ReactElement {
  return (
    <>
      <div
        className="decor-part decor-band decor-band--clip"
        data-decor-part="shore-waves"
        data-decor-kind="surface"
      >
        <svg className="decor-wave decor-wave--far" viewBox="0 0 2400 60" preserveAspectRatio="none">
          <path className="decor-fill-1" d={FAR_WAVE_D} />
        </svg>
        <svg className="decor-wave decor-wave--near" viewBox="0 0 2400 60" preserveAspectRatio="none">
          <path className="decor-fill-2" d={NEAR_WAVE_D} />
        </svg>
      </div>
      <svg
        className="decor-part decor-corner decor-corner--left"
        data-decor-part="shore-umbrella"
        data-decor-kind="surface"
        viewBox="0 0 200 260"
        preserveAspectRatio="xMinYMax meet"
      >
        <path className="decor-fill-4" d={UMBRELLA_DUNE_D} />
        <path className="decor-stroke-4" d={UMBRELLA_POLE_D} />
        <path className="decor-fill-3" d={UMBRELLA_STRIPE_A_D} />
        <path className="decor-fill-2" d={UMBRELLA_STRIPE_B_D} />
        <path className="decor-stroke-3" d={UMBRELLA_RIB_D} />
      </svg>
      <svg
        className="decor-part decor-corner decor-corner--right decor-hide-xs"
        data-decor-part="shore-palm"
        data-decor-kind="surface"
        viewBox="0 0 220 260"
        preserveAspectRatio="xMaxYMax meet"
      >
        <path className="decor-fill-4" d={PALM_TRUNK_D} />
        <g className="decor-palm-sway">
          {PALM_LEAVES_D.map((d) => (
            <path key={d} className="decor-fill-2" d={d} />
          ))}
        </g>
      </svg>
      <svg
        className="decor-part decor-sun-surface decor-hide-xs"
        data-decor-part="shore-sun"
        data-decor-kind="surface"
        viewBox="0 0 160 160"
      >
        <g className="decor-spin" data-decor-spin="true">
          <path className="decor-fill-3" d={SUN_D} />
        </g>
      </svg>
      {accents && !isShortViewport && gutter >= SHORE_CORE_MIN_GUTTER_PX && (
        <svg
          className="decor-part decor-sun-core"
          data-decor-part="shore-sun-core"
          data-decor-kind="accent"
          viewBox="0 0 28 28"
        >
          <circle className="decor-glow decor-glow--halo" cx="14" cy="14" r="14" />
          <circle className="decor-glow" cx="14" cy="14" r="9" />
        </svg>
      )}
      <svg
        className="decor-part decor-top-left decor-hide-xs"
        data-decor-part="shore-gulls"
        data-decor-kind="surface"
        viewBox="0 0 120 56"
      >
        <path className="decor-stroke-4" d={GULLS_D} />
      </svg>
      {accents &&
        SHORE_GLINTS.map((g, i) => (
          <svg
            key={i}
            className="decor-part decor-glint"
            data-decor-part={`shore-glint-${i + 1}`}
            data-decor-kind="accent"
            viewBox="0 0 12 12"
            style={{
              [g.side]: `clamp(8px, calc((var(--decor-gutter) - 12px) * ${g.along}), calc(var(--decor-gutter) - 20px))`,
              top: `max(76px, ${g.top}%)`,
              animationDuration: `${g.dur}s`,
              animationDelay: `${g.delay}s`,
            }}
          >
            <path className="decor-glow" d={GLINT_STAR_D} />
          </svg>
        ))}
    </>
  );
}

function MidnightScene({ accents, gutter }: SceneProps): ReactElement {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const haloId = `decor-moon-${uid}-halo`;
  const diskId = `decor-moon-${uid}-disk`;
  const riverLeftId = `decor-${uid}-river-left`;
  const riverRightId = `decor-${uid}-river-right`;
  const showRiver = accents && gutter >= MIDNIGHT_RIVER_MIN_GUTTER_PX;
  const riverWidth = showRiver ? computeMidnightRiverWidth(gutter) : MIDNIGHT_RIVER_MIN_W;
  const river = useMemo(
    () => (showRiver ? buildMidnightRiverGeometry(riverWidth) : null),
    [showRiver, riverWidth],
  );

  return (
    <>
      {accents && gutter >= MIDNIGHT_MOON_MIN_GUTTER_PX && (
        <svg
          className="decor-part decor-moon"
          data-decor-part="midnight-moon"
          data-decor-kind="accent"
          viewBox="0 0 56 56"
        >
          <defs>
            <radialGradient id={haloId} cx="50%" cy="50%" r="50%">
              <stop offset="70%" className="decor-glow--moon-halo" />
              <stop offset="100%" className="decor-glow--moon-halo-fade" />
            </radialGradient>
            <radialGradient id={diskId} cx="38%" cy="36%" r="68%">
              <stop offset="0%" className="decor-glow--moon-disk" />
              <stop offset="100%" className="decor-glow--moon-limb" />
            </radialGradient>
          </defs>
          <circle cx="28" cy="28" r="28" fill={`url(#${haloId})`} />
          <circle cx="28" cy="28" r="20" fill={`url(#${diskId})`} />
          <path className="decor-glow--mare" d={MOON_MARE_D} />
        </svg>
      )}
      {accents &&
        MIDNIGHT_STARS.map((s, i) => (
          <svg
            key={i}
            className="decor-part decor-star"
            data-decor-part={`midnight-star-${i + 1}`}
            data-decor-kind="accent"
            viewBox="0 0 10 10"
            style={{
              [s.side]: `clamp(8px, calc((var(--decor-gutter) - 10px) * ${s.along}), calc(var(--decor-gutter) - 18px))`,
              top: midnightStarTopCss(s.side, s.top),
              animationDuration: `${s.dur}s`,
              animationDelay: `${s.delay}s`,
            }}
          >
            <path className="decor-glow" d={MIDNIGHT_STAR_D} />
          </svg>
        ))}
      {river &&
        (
          [
            {
              part: "midnight-river-left",
              cls: "decor-part decor-river decor-river--left",
              gradId: riverLeftId,
              par: "xMinYMax meet",
              geom: river.left,
            },
            {
              part: "midnight-river-right",
              cls: "decor-part decor-river decor-river--right",
              gradId: riverRightId,
              par: "xMaxYMax meet",
              geom: river.right,
            },
          ] as const
        ).map((side) => (
          <svg
            key={side.part}
            className={side.cls}
            data-decor-part={side.part}
            data-decor-kind="accent"
            viewBox={`0 0 ${side.geom.width} ${MIDNIGHT_RIVER_VIEW_H}`}
            preserveAspectRatio={side.par}
            style={{ width: `${side.geom.width}px` }}
          >
            <defs>
              <radialGradient id={side.gradId} cx="50%" cy="50%" r="50%">
                <stop offset="0%" className="decor-glow--river-haze" />
                <stop offset="100%" className="decor-glow--river-haze-fade" />
              </radialGradient>
            </defs>
            <ellipse
              cx={side.geom.ellipses[0].cx}
              cy={side.geom.ellipses[0].cy}
              rx={side.geom.ellipses[0].rx}
              ry={side.geom.ellipses[0].ry}
              transform={side.geom.ellipses[0].transform}
              fill={`url(#${side.gradId})`}
            />
            <ellipse
              cx={side.geom.ellipses[1].cx}
              cy={side.geom.ellipses[1].cy}
              rx={side.geom.ellipses[1].rx}
              ry={side.geom.ellipses[1].ry}
              transform={side.geom.ellipses[1].transform}
              fill={`url(#${side.gradId})`}
            />
            <path className="decor-glow--river-dust" d={side.geom.dustD} />
            <path className="decor-glow--river-twinkle" d={side.geom.twinkleAD} />
            <path
              className="decor-glow--river-twinkle decor-glow--river-twinkle-b"
              d={side.geom.twinkleBD}
            />
          </svg>
        ))}
      <svg
        className="decor-part decor-band"
        data-decor-part="midnight-horizon"
        data-decor-kind="surface"
        viewBox="0 0 1200 60"
        preserveAspectRatio="none"
      >
        <path className="decor-fill-1" d={HORIZON_FAR_D} />
        <path className="decor-fill-2" d={HORIZON_NEAR_D} />
      </svg>
    </>
  );
}

const SCENES: Readonly<Record<ThemeId, (props: SceneProps) => ReactElement>> = {
  midnight: MidnightScene,
  forest: ForestScene,
  shore: ShoreScene,
};

export function ThemeDecor({ placement }: { placement: DecorPlacement }): ReactElement {
  const { theme } = useTheme();
  const quality = useFxQuality();
  const settled = usePageSettled();
  const isPresent = useIsPresent();
  const { gutter, isShortViewport } = useViewportMetrics();

  // 只有用户切换主题时才淡入：首屏与路由切换直接呈现终态；lite 质量下不播放
  const [shownTheme, setShownTheme] = useState(theme);
  const [entering, setEntering] = useState(false);
  if (shownTheme !== theme) {
    setShownTheme(theme);
    setEntering(quality !== "lite");
  }

  const accents = placement !== "curtain" && gutter >= ACCENT_MIN_GUTTER_PX;
  const className = [
    "theme-decor",
    `theme-decor--${placement}`,
    quality === "lite" && "theme-decor--static",
    entering && "is-entering",
    !settled && "is-unsettled",
    !isPresent && "is-leaving",
  ]
    .filter(Boolean)
    .join(" ");
  const Scene = SCENES[theme];

  return (
    <div
      className={className}
      data-scene={theme}
      data-placement={placement}
      aria-hidden="true"
      style={{ "--decor-gutter": `${Math.max(0, Math.floor(gutter))}px` } as CSSProperties}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget) setEntering(false);
      }}
    >
      {placement === "global" && <FxProbeStarter />}
      <div className="theme-decor-scene">
        <Scene accents={accents} gutter={gutter} isShortViewport={isShortViewport} />
      </div>
    </div>
  );
}
