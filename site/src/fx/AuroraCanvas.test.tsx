import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { AURORA_FRAG, AuroraCanvas } from "./AuroraCanvas";
import { FX_RGB_FALLBACKS, toVec3 } from "./palette";
import type { AuroraPalette, RgbTuple } from "./palette";
import { useFxQuality } from "./quality";
import { initQuadProgram } from "./webgl";
import type { QuadProgram } from "./webgl";

type GlslVal = number | number[];

const SWIZZLE_INDEX: Readonly<Record<string, number>> = {
  x: 0,
  y: 1,
  z: 2,
  w: 3,
  r: 0,
  g: 1,
  b: 2,
  a: 3,
};

function mapBinary(a: GlslVal, b: GlslVal, op: (x: number, y: number) => number): GlslVal {
  if (typeof a === "number" && typeof b === "number") return op(a, b);
  if (typeof a === "number" && Array.isArray(b)) return b.map((v) => op(a, v));
  if (Array.isArray(a) && typeof b === "number") return a.map((v) => op(v, b));
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    const out = new Array<number>(a.length);
    for (let i = 0; i < a.length; i += 1) out[i] = op(a[i], b[i]);
    return out;
  }
  throw new Error(`GLSL binary type mismatch: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
}

function mapUnary(a: GlslVal, op: (x: number) => number): GlslVal {
  return typeof a === "number" ? op(a) : a.map(op);
}

function makeVec(dim: number, args: GlslVal[]): number[] {
  const flat: number[] = [];
  for (const arg of args) {
    if (typeof arg === "number") flat.push(arg);
    else flat.push(...arg);
  }
  if (flat.length === 1) return Array<number>(dim).fill(flat[0]);
  if (flat.length === dim) return flat;
  throw new Error(`vec${dim} invalid arg count: ${flat.length}`);
}

const GLSL_RUNTIME = {
  add: (a: GlslVal, b: GlslVal) => mapBinary(a, b, (x, y) => x + y),
  sub: (a: GlslVal, b: GlslVal) => mapBinary(a, b, (x, y) => x - y),
  mul: (a: GlslVal, b: GlslVal) => mapBinary(a, b, (x, y) => x * y),
  div: (a: GlslVal, b: GlslVal) => mapBinary(a, b, (x, y) => x / y),
  neg: (a: GlslVal) => mapUnary(a, (x) => -x),
  clone: (a: GlslVal): GlslVal => (Array.isArray(a) ? [...a] : a),
  swz: (a: GlslVal, idx: number): number => {
    if (!Array.isArray(a) || idx >= a.length) throw new Error("Invalid GLSL swizzle");
    return a[idx];
  },
  setSwz: (a: GlslVal, idx: number, val: GlslVal): number[] => {
    if (!Array.isArray(a) || typeof val !== "number") throw new Error("Invalid LHS swizzle");
    const next = [...a];
    next[idx] = val;
    return next;
  },
  vec2: (...args: GlslVal[]) => makeVec(2, args),
  vec3: (...args: GlslVal[]) => makeVec(3, args),
  vec4: (...args: GlslVal[]) => makeVec(4, args),
  sin: (a: GlslVal) => mapUnary(a, Math.sin),
  cos: (a: GlslVal) => mapUnary(a, Math.cos),
  exp: (a: GlslVal) => mapUnary(a, Math.exp),
  sqrt: (a: GlslVal) => mapUnary(a, Math.sqrt),
  abs: (a: GlslVal) => mapUnary(a, Math.abs),
  min: (a: GlslVal, b: GlslVal) => mapBinary(a, b, Math.min),
  max: (a: GlslVal, b: GlslVal) => mapBinary(a, b, Math.max),
  clamp: (x: GlslVal, lo: GlslVal, hi: GlslVal) =>
    mapBinary(mapBinary(x, lo, Math.max), hi, Math.min),
  distance: (a: GlslVal, b: GlslVal) => {
    const diff = mapBinary(a, b, (x, y) => x - y);
    if (typeof diff === "number") return Math.abs(diff);
    let sum = 0;
    for (const c of diff) sum += c * c;
    return Math.sqrt(sum);
  },
};

const BUILTIN_FN_NAMES = new Set([
  "vec2",
  "vec3",
  "vec4",
  "sin",
  "cos",
  "exp",
  "sqrt",
  "abs",
  "min",
  "max",
  "clamp",
  "distance",
]);

function tokenizeGlsl(src: string): string[] {
  const clean = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const tokens: string[] = [];
  const re =
    /\s+|(\+=|-=|\*=|\/=|[+\-*/=.,;(){}]|\d+(?:\.\d*)?|\.\d+|[A-Za-z_][A-Za-z0-9_]*)/gy;
  let idx = 0;
  while (idx < clean.length) {
    re.lastIndex = idx;
    const m = re.exec(clean);
    if (!m) {
      throw new Error(`Unrecognized GLSL token near: ${clean.slice(idx, idx + 24)}`);
    }
    if (m[1]) tokens.push(m[1]);
    idx = re.lastIndex;
  }
  return tokens;
}

/**
 * 直接将 AURORA_FRAG 的真实 GLSL 源码编译成 JIT JS 采样函数（不手工维护第二份着色器公式）。
 * 生产片元着色器的任何公式、光斑系数、色调映射或混合符号改动都会直接改变扫描结果。
 */
export function compileAuroraFragEvaluator(
  fragSrc: string,
): (uv: readonly [number, number], timeSec: number, aspect: number, palette: AuroraPalette) => RgbTuple {
  const tokens = tokenizeGlsl(fragSrc);
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = (expected?: string): string => {
    const tok = tokens[pos];
    if (tok === undefined) throw new Error(`Unexpected EOF (expected ${expected ?? "token"})`);
    if (expected !== undefined && tok !== expected) {
      throw new Error(`Expected "${expected}" but got "${tok}"`);
    }
    pos += 1;
    return tok;
  };

  const userFnNames = new Set<string>();

  const parsePrimary = (): string => {
    const tok = peek();
    if (tok === undefined) throw new Error("Unexpected EOF in expression");
    if (tok === "(") {
      consume("(");
      const inner = parseAddSub();
      consume(")");
      return `(${inner})`;
    }
    if (/^(?:\d|\.\d)/.test(tok)) {
      return String(Number(consume()));
    }
    if (/^[A-Za-z_]/.test(tok)) {
      const name = consume();
      if (peek() === "(") {
        consume("(");
        const args: string[] = [];
        if (peek() !== ")") {
          args.push(parseAddSub());
          while (peek() === ",") {
            consume(",");
            args.push(parseAddSub());
          }
        }
        consume(")");
        if (BUILTIN_FN_NAMES.has(name)) {
          return `rt.${name}(${args.join(", ")})`;
        }
        if (userFnNames.has(name)) {
          return `fn_${name}(${args.join(", ")})`;
        }
        throw new Error(`Unknown GLSL function: ${name}`);
      }
      return `v_${name}`;
    }
    throw new Error(`Unexpected token in primary: "${tok}"`);
  };

  const parsePostfix = (): string => {
    let expr = parsePrimary();
    while (peek() === ".") {
      consume(".");
      const field = consume();
      const swz = SWIZZLE_INDEX[field];
      if (swz === undefined) throw new Error(`Unsupported GLSL swizzle: .${field}`);
      expr = `rt.swz(${expr}, ${swz})`;
    }
    return expr;
  };

  const parseUnary = (): string => {
    if (peek() === "-") {
      consume("-");
      return `rt.neg(${parseUnary()})`;
    }
    if (peek() === "+") {
      consume("+");
      return parseUnary();
    }
    return parsePostfix();
  };

  const parseMulDiv = (): string => {
    let left = parseUnary();
    while (peek() === "*" || peek() === "/") {
      const op = consume();
      const right = parseUnary();
      left = op === "*" ? `rt.mul(${left}, ${right})` : `rt.div(${left}, ${right})`;
    }
    return left;
  };

  const parseAddSub = (): string => {
    let left = parseMulDiv();
    while (peek() === "+" || peek() === "-") {
      const op = consume();
      const right = parseMulDiv();
      left = op === "+" ? `rt.add(${left}, ${right})` : `rt.sub(${left}, ${right})`;
    }
    return left;
  };

  const TYPE_NAMES = new Set(["float", "vec2", "vec3", "vec4", "void"]);
  const PRECISION_NAMES = new Set(["lowp", "mediump", "highp"]);

  const parseStatement = (): string => {
    const tok = peek();
    if (tok === "return") {
      consume("return");
      const expr = parseAddSub();
      consume(";");
      return `return ${expr};`;
    }
    if (tok !== undefined && PRECISION_NAMES.has(tok)) consume();
    if (peek() !== undefined && TYPE_NAMES.has(peek()!)) {
      consume();
      const varName = consume();
      consume("=");
      const expr = parseAddSub();
      consume(";");
      return `let v_${varName} = rt.clone(${expr});`;
    }

    const targetName = consume();
    let swizzleIdx: number | null = null;
    if (peek() === ".") {
      consume(".");
      const field = consume();
      const idx = SWIZZLE_INDEX[field];
      if (idx === undefined) throw new Error(`Unsupported LHS swizzle .${field}`);
      swizzleIdx = idx;
    }
    const assignOp = consume();
    const opFnMap: Record<string, string> = {
      "+=": "add",
      "-=": "sub",
      "*=": "mul",
      "/=": "div",
    };
    if (assignOp !== "=" && !(assignOp in opFnMap)) {
      throw new Error(`Unsupported assignment operator: ${assignOp}`);
    }
    const rhsExpr = parseAddSub();
    consume(";");

    if (swizzleIdx === null) {
      if (assignOp === "=") return `v_${targetName} = rt.clone(${rhsExpr});`;
      return `v_${targetName} = rt.${opFnMap[assignOp]}(v_${targetName}, ${rhsExpr});`;
    }
    const curComp = `rt.swz(v_${targetName}, ${swizzleIdx})`;
    const nextVal = assignOp === "=" ? rhsExpr : `rt.${opFnMap[assignOp]}(${curComp}, ${rhsExpr})`;
    return `v_${targetName} = rt.setSwz(v_${targetName}, ${swizzleIdx}, ${nextVal});`;
  };

  const jsFns: string[] = [];
  let mainStmts: string[] | null = null;

  while (pos < tokens.length) {
    const t = peek()!;
    if (t === "precision" || t === "varying" || t === "uniform") {
      while (peek() !== ";") consume();
      consume(";");
      continue;
    }
    if (PRECISION_NAMES.has(t)) consume();
    const retType = consume();
    if (!TYPE_NAMES.has(retType)) throw new Error(`Unexpected top-level token: ${retType}`);
    const fnName = consume();
    consume("(");
    const params: string[] = [];
    if (peek() !== ")") {
      while (true) {
        if (PRECISION_NAMES.has(peek()!)) consume();
        consume();
        params.push(`v_${consume()}`);
        if (peek() === ",") consume(",");
        else break;
      }
    }
    consume(")");
    consume("{");
    userFnNames.add(fnName);
    const body: string[] = [];
    while (peek() !== "}") {
      body.push(parseStatement());
    }
    consume("}");
    if (fnName === "main") {
      mainStmts = body;
    } else {
      jsFns.push(`function fn_${fnName}(${params.join(", ")}) {\n${body.join("\n")}\n}`);
    }
  }

  if (!mainStmts) throw new Error("AURORA_FRAG missing void main()");

  const code = `
    ${jsFns.join("\n")}
    const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
    return function evalFrag(uv, v_time, aspect, pal) {
      const v_uv = [uv[0], uv[1]];
      const v_res = [aspect, 1];
      const v_uBase = pal.base;
      const v_uA1 = pal.a1;
      const v_uA2 = pal.a2;
      const v_uA3 = pal.a3;
      const v_uA4 = pal.a4;
      const v_uSign = pal.sign;
      let v_gl_FragColor = null;
      ${mainStmts.join("\n")}
      if (!Array.isArray(v_gl_FragColor) || v_gl_FragColor.length !== 4) {
        throw new Error("AURORA_FRAG main() did not write vec4 gl_FragColor");
      }
      return [clamp01(v_gl_FragColor[0]), clamp01(v_gl_FragColor[1]), clamp01(v_gl_FragColor[2])];
    };
  `;
  const factory = new Function("rt", code) as (
    rt: typeof GLSL_RUNTIME,
  ) => (uv: readonly [number, number], timeSec: number, aspect: number, palette: AuroraPalette) => RgbTuple;
  return factory(GLSL_RUNTIME);
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]: readonly [number, number, number]): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function wcagContrastFromLum(fgLum: number, bg: readonly [number, number, number]): number {
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(fgLum, l2);
  const darker = Math.min(fgLum, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function compositeOver(
  scrimRgb: readonly [number, number, number],
  alpha: number,
  backdrop: readonly [number, number, number],
): RgbTuple {
  return [
    scrimRgb[0] * alpha + backdrop[0] * (1 - alpha),
    scrimRgb[1] * alpha + backdrop[1] * (1 - alpha),
    scrimRgb[2] * alpha + backdrop[2] * (1 - alpha),
  ];
}

interface ContrastTarget {
  fg: readonly [number, number, number];
  scrim?: { rgb: readonly [number, number, number]; alpha: number };
}

function scanWorstAuroraContrastBatch(
  fragSrc: string,
  palette: AuroraPalette,
  aspects: readonly number[],
  targets: readonly ContrastTarget[],
): number[] {
  const evaluateFrag = compileAuroraFragEvaluator(fragSrc);
  const fgLums = targets.map((t) => relativeLuminance(t.fg));
  const worsts = targets.map(() => Infinity);

  for (const aspect of aspects) {
    for (let step = 0; step <= 240; step += 1) {
      const t = step * 0.5;
      for (let yi = 0; yi <= 16; yi += 1) {
        const v = yi / 16;
        for (let xi = 0; xi <= 16; xi += 1) {
          const u = xi / 16;
          const rawBg = evaluateFrag([u, v], t, aspect, palette);
          for (let k = 0; k < targets.length; k += 1) {
            const scrim = targets[k].scrim;
            const bg = scrim ? compositeOver(scrim.rgb, scrim.alpha, rawBg) : rawBg;
            const cr = wcagContrastFromLum(fgLums[k], bg);
            if (cr < worsts[k]) worsts[k] = cr;
          }
        }
      }
    }
  }
  return worsts;
}

// 默认透传真实实现，仅特定用例内改返回值
vi.mock(import("./quality"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useFxQuality: vi.fn(actual.useFxQuality) };
});

vi.mock(import("./webgl"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, initQuadProgram: vi.fn(actual.initQuadProgram) };
});

afterEach(() => {
  // restoreAllMocks 只管 spyOn；vi.fn 需 mockReset 才会还原为传入的真实实现
  vi.mocked(useFxQuality).mockReset();
  vi.mocked(initQuadProgram).mockReset();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("style");
});

describe("AuroraCanvas", () => {
  it("着色器源码不含颜色 vec3 字面量（仅保留 vec3(0.0) 累加器初值）", () => {
    const vec3Calls = AURORA_FRAG.match(/\bvec3\s*\([^)]*\)/g) ?? [];
    const nonZeroVec3 = vec3Calls.filter((c) => c.replace(/\s+/g, "") !== "vec3(0.0)");
    expect(nonZeroVec3).toEqual([]);
  });

  it("挂载时从 5 个独立设计变量读取颜色并逐一写入对应 uniform3f，同时传入 uSign = +1", () => {
    document.documentElement.style.setProperty("--aurora-base-rgb", "10, 20, 30");
    document.documentElement.style.setProperty("--aurora-1-rgb", "40, 50, 60");
    document.documentElement.style.setProperty("--aurora-2-rgb", "70, 80, 90");
    document.documentElement.style.setProperty("--aurora-3-rgb", "100, 110, 120");
    document.documentElement.style.setProperty("--aurora-4-rgb", "130, 140, 150");
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);

    const uniform3f = vi.fn();
    const uniform1f = vi.fn();
    const gl = {
      viewport() {},
      uniform1f,
      uniform2f() {},
      uniform3f,
    } as unknown as WebGLRenderingContext;
    const prog: QuadProgram = {
      gl,
      uniform: (name) => ({ name }) as unknown as WebGLUniformLocation,
      draw() {},
      destroy() {},
    };
    vi.mocked(initQuadProgram).mockReturnValue(prog);

    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    expect(container.querySelector("canvas")).not.toBeNull();
    expect(uniform3f).toHaveBeenCalledTimes(5);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uBase" }, 10 / 255, 20 / 255, 30 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA1" }, 40 / 255, 50 / 255, 60 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA2" }, 70 / 255, 80 / 255, 90 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA3" }, 100 / 255, 110 / 255, 120 / 255);
    expect(uniform3f).toHaveBeenCalledWith({ name: "uA4" }, 130 / 255, 140 / 255, 150 / 255);
    expect(uniform1f).toHaveBeenCalledWith({ name: "uSign" }, 1);
  });

  it("直接编译执行 AURORA_FRAG 做 t=0…120s（步长 0.5s）时间扫描：最坏帧对比度满足 WCAG AA 且能检出着色器过曝改动", () => {
    const legacyPalette: AuroraPalette = {
      base: [0.043, 0.071, 0.149],
      a1: [1.0, 0.75, 0.41],
      a2: [0.75, 0.57, 0.95],
      a3: [1.0, 0.6, 0.38],
      a4: [0.31, 0.51, 1.0],
      sign: 1,
    };
    const tokenPalette: AuroraPalette = {
      base: toVec3(FX_RGB_FALLBACKS["--aurora-base-rgb"]),
      a1: toVec3(FX_RGB_FALLBACKS["--aurora-1-rgb"]),
      a2: toVec3(FX_RGB_FALLBACKS["--aurora-2-rgb"]),
      a3: toVec3(FX_RGB_FALLBACKS["--aurora-3-rgb"]),
      a4: toVec3(FX_RGB_FALLBACKS["--aurora-4-rgb"]),
      sign: 1,
    };
    const textMain = toVec3([245, 248, 255]);
    const textMuted = toVec3([194, 210, 234]);
    const heroScrim = { rgb: toVec3([11, 18, 38]), alpha: 0.5 };
    const aspects = [1280 / 800, 375 / 812];
    const targets: ContrastTarget[] = [
      { fg: textMain },
      { fg: textMuted },
      { fg: textMain, scrim: heroScrim },
      { fg: textMuted, scrim: heroScrim },
    ];

    const [legacyRawMainCr, legacyRawMutedCr] = scanWorstAuroraContrastBatch(
      AURORA_FRAG,
      legacyPalette,
      aspects,
      targets.slice(0, 2),
    );
    const [tokenRawMainCr, tokenRawMutedCr, heroMainCr, heroMutedCr] =
      scanWorstAuroraContrastBatch(AURORA_FRAG, tokenPalette, aspects, targets);

    // 裸极光画布（无面板遮罩）最坏帧对比度相对原两位小数着色器常量零退化（差值 < 0.03）
    expect(Math.abs(tokenRawMainCr - legacyRawMainCr)).toBeLessThan(0.03);
    expect(Math.abs(tokenRawMutedCr - legacyRawMutedCr)).toBeLessThan(0.03);

    // Hero 文字承载于 .hero-content（rgba(var(--bg-void-rgb), 0.5) 叠在极光上），全时段满足 WCAG AA ≥ 4.5
    expect(heroMainCr).toBeGreaterThanOrEqual(4.5);
    expect(heroMutedCr).toBeGreaterThanOrEqual(4.5);

    // 防假绿校验：若生产 AURORA_FRAG 软映射被放大为 exp(-8.0 * glow)，同一扫描器会立刻测出对比度跌破 4.5
    const overexposedFrag = AURORA_FRAG.replace("exp(-glow)", "exp(-8.0 * glow)");
    expect(overexposedFrag).not.toBe(AURORA_FRAG);
    const [mutatedHeroMutedCr] = scanWorstAuroraContrastBatch(
      overexposedFrag,
      tokenPalette,
      [1280 / 800],
      [{ fg: textMuted, scrim: heroScrim }],
    );
    expect(mutatedHeroMutedCr).toBeLessThan(2.5);
  });

  it("无 WebGL(jsdom)渲染静态渐变兜底 div", () => {
    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    // effect 里同步判定失败并切换
    expect(container.querySelector(".aurora-fallback")).not.toBeNull();
    expect(container.querySelector("canvas")).toBeNull();
  });

  it("兜底 div 保留传入 className 且对读屏隐藏", () => {
    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    const fallback = container.querySelector(".aurora-fallback");
    expect(fallback).toHaveClass("hero-aurora");
    expect(fallback).toHaveAttribute("aria-hidden", "true");
  });

  it("prefers-reduced-motion: reduce 直接走兜底，不触碰 WebGL", () => {
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query.includes("prefers-reduced-motion"),
          media: query,
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
          onchange: null,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    );
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    expect(container.querySelector(".aurora-fallback")).not.toBeNull();
    expect(getContext).not.toHaveBeenCalled();
  });

  it("lite 档直接走兜底，不触碰 WebGL", () => {
    vi.mocked(useFxQuality).mockReturnValue("lite");
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    const { container } = render(<AuroraCanvas className="hero-aurora" />);
    expect(container.querySelector(".aurora-fallback")).not.toBeNull();
    expect(getContext).not.toHaveBeenCalled();
  });
});
