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
  return {
    base: toVec3(readRgbToken("--aurora-base-rgb", FX_RGB_FALLBACKS["--aurora-base-rgb"])),
    a1: toVec3(readRgbToken("--aurora-1-rgb", FX_RGB_FALLBACKS["--aurora-1-rgb"])),
    a2: toVec3(readRgbToken("--aurora-2-rgb", FX_RGB_FALLBACKS["--aurora-2-rgb"])),
    a3: toVec3(readRgbToken("--aurora-3-rgb", FX_RGB_FALLBACKS["--aurora-3-rgb"])),
    a4: toVec3(readRgbToken("--aurora-4-rgb", FX_RGB_FALLBACKS["--aurora-4-rgb"])),
    sign: 1,
  };
}

/** 与 AURORA_FRAG 数学完全一致的 CPU 采样函数，供 t=0…120s 最坏帧对比度扫描测试复用。 */
export function sampleAuroraColor(
  uv: readonly [number, number],
  timeSec: number,
  aspect: number,
  palette: AuroraPalette,
): RgbTuple {
  const a = aspect;
  const ra = Math.min(a, 1.0);
  const px = uv[0] * a;
  const py = uv[1];
  const blob = (
    cx: number,
    cy: number,
    col: readonly [number, number, number],
    scale: number,
    r: number,
  ): RgbTuple => {
    const dx = px - cx;
    const dy = py - cy;
    const w = Math.exp(-(dx * dx + dy * dy) / (r * r)) * scale;
    return [col[0] * w, col[1] * w, col[2] * w];
  };
  const b1 = blob(
    (0.35 + 0.12 * Math.sin(timeSec * 0.21)) * a,
    0.55 + 0.10 * Math.cos(timeSec * 0.17),
    palette.a1,
    0.5,
    0.34 * ra,
  );
  const b2 = blob(
    (0.95 + 0.15 * Math.cos(timeSec * 0.13)) * a,
    0.45 + 0.12 * Math.sin(timeSec * 0.19),
    palette.a2,
    0.45,
    0.4 * ra,
  );
  const b3 = blob(
    (0.65 + 0.18 * Math.sin(timeSec * 0.11)) * a,
    0.85 + 0.10 * Math.cos(timeSec * 0.23),
    palette.a3,
    0.4,
    0.3 * ra,
  );
  const b4 = blob(
    (1.25 + 0.10 * Math.sin(timeSec * 0.16)) * a,
    0.75,
    palette.a4,
    0.35,
    0.42 * ra,
  );
  const gx = b1[0] + b2[0] + b3[0] + b4[0];
  const gy = b1[1] + b2[1] + b3[1] + b4[1];
  const gz = b1[2] + b2[2] + b3[2] + b4[2];
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  return [
    clamp01(palette.base[0] + palette.sign * (1 - Math.exp(-gx))),
    clamp01(palette.base[1] + palette.sign * (1 - Math.exp(-gy))),
    clamp01(palette.base[2] + palette.sign * (1 - Math.exp(-gz))),
  ];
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
