import type { Particle } from "./particles";

export type RgbTuple = [number, number, number];

/**
 * 画布特效（AuroraCanvas / ParticleField / NameParticles / RippleOverlay）消费的
 * 9 个 RGB 通道令牌回退表。键集合与值须与 tokens.css 首个 :root 块 1:1 对齐（由 palette.test.ts 校验）。
 */
export const FX_RGB_FALLBACKS = {
  "--aurora-base-rgb": [11, 18, 38],
  "--aurora-1-rgb": [255, 192, 105],
  "--aurora-2-rgb": [191, 145, 243],
  "--aurora-3-rgb": [255, 154, 98],
  "--aurora-4-rgb": [79, 130, 255],
  "--particle-dot-rgb": [255, 192, 105],
  "--particle-dot2-rgb": [245, 248, 255],
  "--particle-link-rgb": [255, 192, 105],
  "--accent-gold-rgb": [255, 192, 105],
} as const satisfies Readonly<Record<string, readonly [number, number, number]>>;

/** 画布特效消费的非颜色数值参数回退表（与 tokens.css 首个 :root 块保持一致）。 */
export const FX_NUMBER_FALLBACKS = {
  "--particle-link-alpha": 0.45,
} as const satisfies Readonly<Record<string, number>>;

/** 星座粒子（ParticleField）按主题名取值的漂移速度倍率表；开屏 NameParticles 固定时序不适用。 */
export const PARTICLE_SPEED_BY_THEME: Readonly<Record<string, number>> = {
  midnight: 1,
  forest: 0.65,
  shore: 0.85,
};

export function getParticleSpeedScale(theme = "midnight"): number {
  return Object.hasOwn(PARTICLE_SPEED_BY_THEME, theme)
    ? PARTICLE_SPEED_BY_THEME[theme]
    : PARTICLE_SPEED_BY_THEME.midnight;
}

/**
 * 按倍率原地等比缩放粒子当前速度与环境基速（vx/vy/bvx/bvy），
 * 不碰 particles.ts 且不重置粒子坐标，供首次挂载与后续页内切主题共用。
 */
export function scaleParticleSpeeds(
  ps: Array<Pick<Particle, "vx" | "vy" | "bvx" | "bvy">>,
  ratio: number,
): void {
  if (!Number.isFinite(ratio) || ratio < 0 || ratio === 1) return;
  for (const p of ps) {
    p.vx *= ratio;
    p.vy *= ratio;
    p.bvx *= ratio;
    p.bvy *= ratio;
  }
}

/**
 * 从 document.documentElement 计算样式读取 "R, G, B" 三元组（0–255 整数）。
 * 缺失、空串、分量数不对、非整数或越界时一律返回 fallback 副本（覆盖 jsdom 与样式加载异常）。
 */
export function readRgbToken(
  name: string,
  fallback: readonly [number, number, number],
): RgbTuple {
  const copyFallback = (): RgbTuple => [fallback[0], fallback[1], fallback[2]];
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return copyFallback();
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw) return copyFallback();
  const parts = raw.split(",");
  if (parts.length !== 3) return copyFallback();
  const out: number[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!/^\d+$/.test(trimmed)) return copyFallback();
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 0 || n > 255) return copyFallback();
    out.push(n);
  }
  return [out[0], out[1], out[2]];
}

/**
 * 从 document.documentElement 计算样式读取 [0, 1] 闭区间浮点透明度参数。
 * 缺失、空串、非数字或越出 [0, 1] 时返回 fallback。
 */
export function readAlphaToken(name: string, fallback: number): number {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return fallback;
  }
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!raw || !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) return fallback;
  return n;
}

export function rgba([r, g, b]: readonly [number, number, number], a: number | string): string {
  return `rgba(${r},${g},${b},${a})`;
}

export function toVec3([r, g, b]: readonly [number, number, number]): RgbTuple {
  return [r / 255, g / 255, b / 255];
}

export interface AuroraPalette {
  base: RgbTuple;
  a1: RgbTuple;
  a2: RgbTuple;
  a3: RgbTuple;
  a4: RgbTuple;
  sign: 1 | -1;
}

export function readAuroraPalette(): AuroraPalette {
  const isShore =
    typeof document !== "undefined" &&
    document.documentElement.dataset.theme === "shore";
  return {
    base: toVec3(readRgbToken("--aurora-base-rgb", FX_RGB_FALLBACKS["--aurora-base-rgb"])),
    a1: toVec3(readRgbToken("--aurora-1-rgb", FX_RGB_FALLBACKS["--aurora-1-rgb"])),
    a2: toVec3(readRgbToken("--aurora-2-rgb", FX_RGB_FALLBACKS["--aurora-2-rgb"])),
    a3: toVec3(readRgbToken("--aurora-3-rgb", FX_RGB_FALLBACKS["--aurora-3-rgb"])),
    a4: toVec3(readRgbToken("--aurora-4-rgb", FX_RGB_FALLBACKS["--aurora-4-rgb"])),
    sign: isShore ? -1 : 1,
  };
}

export interface ParticlePalette {
  dot: RgbTuple;
  dot2: RgbTuple;
  link: RgbTuple;
  linkAlpha: number;
}

export function readParticlePalette(): ParticlePalette {
  return {
    dot: readRgbToken("--particle-dot-rgb", FX_RGB_FALLBACKS["--particle-dot-rgb"]),
    dot2: readRgbToken("--particle-dot2-rgb", FX_RGB_FALLBACKS["--particle-dot2-rgb"]),
    link: readRgbToken("--particle-link-rgb", FX_RGB_FALLBACKS["--particle-link-rgb"]),
    linkAlpha: readAlphaToken(
      "--particle-link-alpha",
      FX_NUMBER_FALLBACKS["--particle-link-alpha"],
    ),
  };
}

export interface NameParticlePalette {
  dot: RgbTuple;
  dot2: RgbTuple;
}

export function readNameParticlePalette(): NameParticlePalette {
  return {
    dot: readRgbToken("--particle-dot-rgb", FX_RGB_FALLBACKS["--particle-dot-rgb"]),
    dot2: readRgbToken("--particle-dot2-rgb", FX_RGB_FALLBACKS["--particle-dot2-rgb"]),
  };
}

export function readRippleGoldVec3(): RgbTuple {
  return toVec3(readRgbToken("--accent-gold-rgb", FX_RGB_FALLBACKS["--accent-gold-rgb"]));
}
