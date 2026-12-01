import { useIsPresent } from "framer-motion";
import { useEffect, useState, type CSSProperties, type ReactElement } from "react";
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

/** 内容列外侧单边留白（含 16px 安全距离）；clientWidth 不含常驻滚动条 */
export function computeGutter(clientWidth: number): number {
  return (clientWidth - CONTENT_MAX_PX) / 2 - 16;
}

function readClientWidth(): number {
  return typeof document === "undefined" ? 0 : document.documentElement.clientWidth;
}

/** 根元素可用宽度：挂载时读取，之后在窗口尺寸或根元素宽度（如开屏结束恢复滚动条）变化时重读 */
function useViewportGutter(): number {
  const [width, setWidth] = useState(readClientWidth);
  useEffect(() => {
    const update = () => setWidth(readClientWidth());
    update();
    window.addEventListener("resize", update);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(document.documentElement);
    return () => {
      window.removeEventListener("resize", update);
      ro?.disconnect();
    };
  }, []);
  return computeGutter(width);
}

function FxProbeStarter() {
  useFxProbeStart();
  return null;
}

// ---------- 森林场景几何（确定性生成，无随机数） ----------

const round = (n: number) => Math.round(n * 10) / 10;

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

interface SceneProps {
  accents: boolean;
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

/** 星夜与海滩场景在 S3 交付，此前为空场景占位 */
function EmptyScene(): ReactElement {
  return <svg className="decor-part decor-empty" />;
}

const SCENES: Readonly<Record<ThemeId, (props: SceneProps) => ReactElement>> = {
  midnight: EmptyScene,
  forest: ForestScene,
  shore: EmptyScene,
};

export function ThemeDecor({ placement }: { placement: DecorPlacement }): ReactElement {
  const { theme } = useTheme();
  const quality = useFxQuality();
  const settled = usePageSettled();
  const isPresent = useIsPresent();
  const gutter = useViewportGutter();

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
        <Scene accents={accents} />
      </div>
    </div>
  );
}
