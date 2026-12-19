/**
 * 主题装饰对比度门禁的计算核心（零依赖，供 src/styles/decor-contrast.test.ts 与命令行报告共用）。
 *
 * 思路：解析 tokens.css 得到各主题的通道色与页面背景渐变，在装饰所在区域的取样点上合成「页面底色」，
 * 再把可能覆盖该点的装饰图元层逐一组合叠加，比较正文等前景色在加装饰前后的对比度。
 *
 * 命令行：node scripts/decor-contrast.mjs  → 打印各主题 × 取样点 × 前景的基线与最差值。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SITE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const TOKENS_PATH = resolve(SITE_DIR, "src/styles/tokens.css");
export const DECOR_CSS_PATH = resolve(SITE_DIR, "src/components/ThemeDecor.css");
export const ICP_FOOTER_CSS_PATH = resolve(SITE_DIR, "src/components/IcpFooter.css");
export const THEMES = Object.freeze(["midnight", "forest", "shore"]);
export const AA = 4.5;

// ---------- 颜色数学 ----------

function srgbToLinear(c) {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function luminance([r, g, b]) {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** source-over：把带 α 的颜色盖到不透明底色上 */
export function over(bottom, top, alpha) {
  return bottom.map((c, i) => top[i] * alpha + c * (1 - alpha));
}

/**
 * 装饰场景内的多层图元先在组内 source-over 合成（从远到近），再整体乘组透明度盖到底色上，
 * 对应 .theme-decor-scene { opacity: var(--decor-opacity) } 的分组绘制。
 * layers: [{ rgb, alpha }]，按从远到近排列。
 */
export function compositeGroup(base, layers, groupOpacity) {
  if (layers.length === 0) return base;
  let color = [0, 0, 0];
  let alpha = 0;
  for (const { rgb, alpha: a } of layers) {
    const outA = a + alpha * (1 - a);
    color = outA === 0 ? [0, 0, 0] : color.map((c, i) => (rgb[i] * a + c * alpha * (1 - a)) / outA);
    alpha = outA;
  }
  return over(base, color, alpha * groupOpacity);
}

/** 非空子集（含全集），用来枚举可能覆盖同一点的图元组合 */
export function nonEmptySubsets(items) {
  const out = [];
  for (let mask = 1; mask < 1 << items.length; mask++) {
    out.push(items.filter((_, i) => mask & (1 << i)));
  }
  return out;
}

// ---------- tokens.css 解析 ----------

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function blockBody(css, selectorRe) {
  const m = selectorRe.exec(css);
  if (!m) return null;
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  while (i < css.length && depth > 0) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") depth--;
    i++;
  }
  return css.slice(start, i - 1);
}

function parseDecls(body) {
  const decls = new Map();
  if (!body) return decls;
  // 只取顶层声明（tokens.css 的主题块内没有嵌套规则）
  for (const raw of body.split(/;(?![^(]*\))/)) {
    const idx = raw.indexOf(":");
    if (idx < 0) continue;
    const prop = raw.slice(0, idx).trim();
    if (!prop.startsWith("--")) continue;
    decls.set(prop, raw.slice(idx + 1).trim().replace(/\s+/g, " "));
  }
  return decls;
}

/** 返回 { midnight: Map, forest: Map, shore: Map }，主题块覆盖 :root */
export function loadThemeVars(tokensCss = readFileSync(TOKENS_PATH, "utf8")) {
  const css = stripComments(tokensCss);
  const root = parseDecls(blockBody(css, /(^|\n):root\s*\{/));
  const out = { midnight: new Map(root) };
  for (const theme of ["forest", "shore"]) {
    const body = blockBody(css, new RegExp(`:root\\[data-theme="${theme}"\\]\\s*\\{`));
    out[theme] = new Map([...root, ...parseDecls(body)]);
  }
  return out;
}

export function rgbOf(vars, name) {
  const raw = vars.get(`--${name}-rgb`);
  if (!raw) throw new Error(`未定义 --${name}-rgb`);
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`--${name}-rgb 不是 R, G, B 三元组: ${raw}`);
  }
  return parts;
}

export function numberOf(vars, name) {
  const raw = vars.get(`--${name}`);
  if (raw === undefined || raw.trim() === "") {
    throw new Error(`--${name} 不是数值: ${raw}`);
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`--${name} 不是数值: ${raw}`);
  return n;
}

const RADIAL_VAR_RE =
  /radial-gradient\(\s*([\d.]+)% ([\d.]+)% at ([\d.]+)% ([\d.]+)%,\s*rgba\(var\(--([a-z0-9-]+)-rgb\),\s*([\d.]+)\)\s+0%,\s*transparent\s+([\d.]+)%\s*\)/g;
const RADIAL_RESOLVED_RE =
  /radial-gradient\(\s*([\d.]+)% ([\d.]+)% at ([\d.]+)% ([\d.]+)%,\s*rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)\s+0%,\s*(?:transparent|rgba\(\s*0[,\s]+0[,\s]+0[,\s/]+0\s*\))\s+([\d.]+)%\s*\)/g;

/** 解析 --page-background / --page-orbs 里的径向渐变层（支持源码 var(--*-rgb) 与浏览器计算态 rgba(R,G,B,A)） */
export function parseRadials(value) {
  const layers = [];
  for (const m of value.matchAll(RADIAL_VAR_RE)) {
    layers.push({
      rx: Number(m[1]),
      ry: Number(m[2]),
      cx: Number(m[3]),
      cy: Number(m[4]),
      channel: m[5],
      alpha: Number(m[6]),
      stop: Number(m[7]) / 100,
    });
  }
  if (layers.length > 0) return layers;
  for (const m of value.matchAll(RADIAL_RESOLVED_RE)) {
    layers.push({
      rx: Number(m[1]),
      ry: Number(m[2]),
      cx: Number(m[3]),
      cy: Number(m[4]),
      rgb: [Number(m[5]), Number(m[6]), Number(m[7])],
      alpha: m[8] === undefined ? 1 : Number(m[8]),
      stop: Number(m[9]) / 100,
    });
  }
  return layers;
}

/** 椭圆径向渐变在 (x%, y%) 处的 α；shift 为允许的中心平移量（同为百分比），取最靠近取样点的位置 */
export function radialAlphaAt(layer, x, y, shift = 0) {
  const dx = Math.max(0, Math.abs(x - layer.cx) - shift) / layer.rx;
  const dy = Math.max(0, Math.abs(y - layer.cy) - shift) / layer.ry;
  const d = Math.hypot(dx, dy);
  if (d >= layer.stop) return 0;
  return layer.alpha * (1 - d / layer.stop);
}

/**
 * 页面在 (x%, y%) 处可能呈现的底色集合。
 * - 线性底渐变随宽高比移动，保守取 void / deep / midnight 三个色标；
 * - --page-background 的径向层按位置精确计算；
 * - --page-orbs（body::after，inset -12%、floatOrbs 平移约 3%）按就近峰值保守计入；首页窗帘不透明、
 *   看不到光斑，所以有、无光斑两种都返回，由调用方取最差。
 */
export function pageBackgroundsAt(vars, x, y) {
  const bases = ["bg-void", "bg-deep", "bg-midnight"].map((n) => rgbOf(vars, n));
  const radials = parseRadials(vars.get("--page-background") ?? "");
  const orbs = parseRadials(vars.get("--page-orbs") ?? "");
  // 光斑层坐标系是 inset -12% 的放大盒
  const ox = ((x + 12) / 124) * 100;
  const oy = ((y + 12) / 124) * 100;
  const out = [];
  for (const base of bases) {
    let c = base;
    for (const layer of [...radials].reverse()) {
      c = over(c, layer.rgb ?? rgbOf(vars, layer.channel), radialAlphaAt(layer, x, y));
    }
    out.push(c);
    let withOrbs = c;
    for (const layer of [...orbs].reverse()) {
      withOrbs = over(withOrbs, layer.rgb ?? rgbOf(vars, layer.channel), radialAlphaAt(layer, ox, oy, 4));
    }
    out.push(withOrbs);
  }
  return out;
}

// ---------- ThemeDecor.css 解析 ----------

/** 从 ThemeDecor.css 的 .theme-decor 规则读出通道 α 上限 --decor-a1..a4 */
export function loadChannelAlphaCaps(decorCss = readFileSync(DECOR_CSS_PATH, "utf8")) {
  const css = stripComments(decorCss);
  const body = blockBody(css, /(^|\n)\.theme-decor\s*\{/);
  const decls = parseDecls(body);
  const caps = {};
  for (const n of [1, 2, 3, 4]) {
    const v = Number(decls.get(`--decor-a${n}`));
    if (!Number.isFinite(v) || v <= 0 || v > 1) {
      throw new Error(`.theme-decor 必须声明 0 < --decor-a${n} <= 1，实际为 ${decls.get(`--decor-a${n}`)}`);
    }
    caps[n] = v;
  }
  return caps;
}

// ---------- 构图：各主题在各取样点可能叠加的图元层 ----------

/**
 * 取样点（视口百分比）与可能覆盖它的图元层（通道号，按从远到近）。
 * 依据方案 §4.4 的构图；新增或调整图元时必须同步这里，门禁才覆盖得到。
 * accent（--decor-glow-rgb）不进入对比度门禁，由几何检测保证不与文字重叠。
 */
export const DECOR_REGIONS = Object.freeze({
  forest: [
    { id: "底边中点", x: 50, y: 100, layers: [1] }, // 草叶带
    { id: "左下", x: 8, y: 92, layers: [1, 2, 4] }, // 草叶带 + 蕨叶 + 叶柄
    { id: "右下", x: 92, y: 92, layers: [1, 1, 4] }, // 草叶带 + 远近两层松树剪影 + 树干
    { id: "左下光斑中心", x: 14, y: 72, layers: [2] }, // 蕨叶上部
    { id: "右上", x: 90, y: 12, layers: [2, 4] }, // 垂藤叶 + 藤茎
  ],
  shore: [
    { id: "底边中点", x: 50, y: 100, layers: [1, 2] }, // 远浪 + 近浪
    { id: "左下", x: 8, y: 92, layers: [1, 2, 4, 3, 2] }, // 海浪 + 沙丘 + 伞面条纹两色
    { id: "右下", x: 92, y: 92, layers: [1, 2, 4, 2] }, // 海浪 + 棕榈树干 + 棕榈叶
    { id: "左下光斑中心", x: 14, y: 72, layers: [3, 2, 4] }, // 伞面 + 伞杆
    { id: "右上", x: 90, y: 12, layers: [3] }, // 日面与射线
    { id: "左上海鸥", x: 8, y: 6, layers: [4] }, // 海鸥细线
  ],
  midnight: [
    // 右上圆月已改为留白区 accent，不进对比度门禁；星夜 surface 主体为全宽底边远近山地平线（桌面带高 clamp(28px,6vh,64px)，<=900px 窄屏带高 clamp(20px,4vh,36px)，保守枚举两层通道与四角底部底色组合）
    { id: "底边中点", x: 50, y: 100, layers: [1, 2] }, // 远山 + 近山
    { id: "左下", x: 8, y: 97, layers: [1, 2] },
    { id: "右下", x: 92, y: 97, layers: [1, 2] },
  ],
});

/** 有底边带的主题会在页脚处叠加装饰（森林草叶带、海滩海浪、星夜远近山地平线） */
export const FOOTER_LAYERS = Object.freeze({ forest: [1], shore: [1, 2], midnight: [1, 2] });

// ---------- 前景 ----------

/** 返回 [{ id, rgb, alpha }]：正文、次级、链接、引用（组透明度 0.9） */
export function foregrounds(vars) {
  return [
    { id: "正文 --text-main", rgb: rgbOf(vars, "text-main"), alpha: 1 },
    { id: "次级 --text-muted", rgb: rgbOf(vars, "text-muted"), alpha: 1 },
    { id: "链接 --accent-gold", rgb: rgbOf(vars, "accent-gold"), alpha: 1 },
    { id: "引用（--text-muted × 0.9）", rgb: rgbOf(vars, "text-muted"), alpha: 0.9 },
  ];
}

function resolveVerifiedDerivedToken(vars, tokenVarName, where) {
  const derived = vars.get(`--${tokenVarName}`);
  if (derived === undefined) {
    throw new Error(`${where} 引用了未定义的派生变量 --${tokenVarName}`);
  }
  if (!new RegExp(`^rgb\\(\\s*var\\(--${tokenVarName}-rgb\\)\\s*\\)$`).test(derived.trim())) {
    throw new Error(`--${tokenVarName} 必须为同通道不透明 rgb(var(--${tokenVarName}-rgb))，实际为 ${derived}`);
  }
  return rgbOf(vars, tokenVarName);
}

function footerForeground(vars) {
  const fg = vars.get("--footer-fg") ?? "";
  const m = /^var\(--(text-main|text-soft|text-muted)\)$/.exec(fg.trim());
  if (!m) throw new Error(`无法解析 --footer-fg: ${fg}`);
  const rgb = resolveVerifiedDerivedToken(vars, m[1], "--footer-fg");
  const alpha = numberOf(vars, "footer-opacity");
  if (!(alpha > 0 && alpha <= 1)) {
    throw new Error(`--footer-opacity 必须满足 0 < --footer-opacity <= 1，实际为 ${alpha}`);
  }
  return { id: "页脚", rgb, alpha };
}

function parseRuleProps(body) {
  const props = new Map();
  for (const raw of body.split(/;(?![^(]*\))/)) {
    const idx = raw.indexOf(":");
    if (idx < 0) continue;
    props.set(raw.slice(0, idx).trim(), raw.slice(idx + 1).trim().replace(/\s+/g, " "));
  }
  return props;
}

function assertFooterRestingRules(footerCss) {
  const css = stripComments(footerCss);
  for (const [sel, re] of [
    [".icp-footer-link", /(?:^|\n)\s*\.icp-footer-link\s*\{/],
    [".icp-footer-sep", /(?:^|\n)\s*\.icp-footer-sep\s*\{/],
  ]) {
    const body = blockBody(css, re);
    if (body === null) {
      throw new Error(`IcpFooter.css 缺少 ${sel} 规则`);
    }
    const props = parseRuleProps(body);
    if (props.get("color") !== "var(--footer-fg)") {
      throw new Error(`${sel} 必须声明 color: var(--footer-fg)，实际为 ${props.get("color")}`);
    }
    if (props.get("opacity") !== "var(--footer-opacity)") {
      throw new Error(`${sel} 必须声明 opacity: var(--footer-opacity)，实际为 ${props.get("opacity")}`);
    }
  }
}

function parseFooterHoverSpec(footerCss) {
  const css = stripComments(footerCss);
  const body = blockBody(css, /(?:^|\n)\s*\.icp-footer-link:hover\s*\{/);
  if (body === null) {
    throw new Error("IcpFooter.css 缺少 .icp-footer-link:hover 规则");
  }
  const props = parseRuleProps(body);
  const colorRaw = props.get("color") ?? "";
  const m = /^var\(--([a-z0-9-]+)\)$/.exec(colorRaw);
  if (!m) {
    throw new Error(`.icp-footer-link:hover 的 color 必须为 var(--<token>)，实际为 ${colorRaw}`);
  }
  const opacityRaw = props.get("opacity") ?? "";
  if (opacityRaw === "") {
    throw new Error(".icp-footer-link:hover 必须显式声明数值 opacity");
  }
  const alpha = Number(opacityRaw);
  if (!Number.isFinite(alpha) || !(alpha > 0 && alpha <= 1)) {
    throw new Error(`.icp-footer-link:hover 的 opacity 必须满足 0 < opacity <= 1，实际为 ${opacityRaw}`);
  }
  return { colorToken: m[1], alpha };
}

function footerHoverForeground(vars, hoverSpec) {
  const rgb = resolveVerifiedDerivedToken(vars, hoverSpec.colorToken, ".icp-footer-link:hover");
  return { id: "页脚悬浮", rgb, alpha: hoverSpec.alpha };
}

function contrastOn(bg, fg) {
  return contrast(over(bg, fg.rgb, fg.alpha), bg);
}

/**
 * 对一个取样点的一个前景：在所有可能底色、所有图元覆盖组合下，返回最低的「基线」与最低的「加装饰后」对比度，
 * 以及是否通过判定（requireBaselineAA 为 true 时要求基线与加装饰后均 >= 4.5；否则采用分流规则）。
 * 判定逐个底色进行，保证比较的是同一位置、同一底色上有无装饰的差异。
 */
export function evaluate({ backgrounds, fg, layerRgbs, groupOpacity, requireBaselineAA = false }) {
  let worstBaseline = Infinity;
  let worstAfter = Infinity;
  let pass = true;
  // 没有图元覆盖时，加装饰后与基线相同
  const combos = layerRgbs.length ? nonEmptySubsets(layerRgbs) : [[]];
  for (const bg of backgrounds) {
    const baseline = contrastOn(bg, fg);
    worstBaseline = Math.min(worstBaseline, baseline);
    for (const combo of combos) {
      const after = contrastOn(compositeGroup(bg, combo, groupOpacity), fg);
      worstAfter = Math.min(worstAfter, after);
      const ok = requireBaselineAA
        ? baseline >= AA && after >= AA
        : baseline >= AA
          ? after >= AA
          : after >= baseline - 1e-9;
      if (!ok) pass = false;
    }
  }
  return { baseline: worstBaseline, after: worstAfter, pass };
}

/**
 * 校验星夜右上圆月（midnight-moon）避开月海区域的裸月面采样点实测像素：
 * - dRGB >= 150：区分实体象牙白月面（dRGB ≈ 240+）与仅剩柔光晕/透明退化（dRGB <= 80）；
 * - ΔR >= 100：保证暖象牙白主调，独立报错文案避免与 dRGB 混用。
 */
export function assertMidnightMoonDiskPixels(renderedRgb, bgRgb, where = "midnight-moon") {
  if (
    !Array.isArray(renderedRgb) ||
    renderedRgb.length !== 3 ||
    !Array.isArray(bgRgb) ||
    bgRgb.length !== 3
  ) {
    throw new Error(`${where} 实测像素门禁缺少 midnight-moon 裸月面渲染像素或同点底色采样`);
  }
  const dRgb = Math.hypot(
    renderedRgb[0] - bgRgb[0],
    renderedRgb[1] - bgRgb[1],
    renderedRgb[2] - bgRgb[2],
  );
  if (!(dRgb >= 150)) {
    throw new Error(
      `${where} midnight-moon 裸月面实测渲染像素 rgb(${renderedRgb.join(",")}) 相对同点底色 rgb(${bgRgb.join(",")}) 色差不足 dRGB=${dRgb.toFixed(2)} < 150`,
    );
  }
  const deltaR = renderedRgb[0] - bgRgb[0];
  if (!(deltaR >= 100)) {
    throw new Error(
      `${where} midnight-moon 裸月面实测渲染像素 rgb(${renderedRgb.join(",")}) 相对同点底色 rgb(${bgRgb.join(",")}) 暖亮红通道增量不足 ΔR=${deltaR.toFixed(2)} < 100`,
    );
  }
  return { dRgb: Number(dRgb.toFixed(2)), deltaR: Number(deltaR.toFixed(2)) };
}

/** 生成整份报告：[{ theme, region, fg, baseline, after, pass }] */
export function buildReport({
  tokensCss,
  decorCss,
  footerCss = readFileSync(ICP_FOOTER_CSS_PATH, "utf8"),
} = {}) {
  const themes = loadThemeVars(tokensCss);
  const caps = loadChannelAlphaCaps(decorCss);
  assertFooterRestingRules(footerCss);
  const hoverSpec = parseFooterHoverSpec(footerCss);
  const rows = [];
  for (const theme of THEMES) {
    const vars = themes[theme];
    const groupOpacity = numberOf(vars, "decor-opacity");
    const layerOf = (n) => ({ rgb: rgbOf(vars, `decor-${n}`), alpha: caps[n] });
    for (const region of DECOR_REGIONS[theme]) {
      const backgrounds = pageBackgroundsAt(vars, region.x, region.y);
      const layerRgbs = region.layers.map(layerOf);
      for (const fg of foregrounds(vars)) {
        rows.push({ theme, region: region.id, fg: fg.id, ...evaluate({ backgrounds, fg, layerRgbs, groupOpacity }) });
      }
    }
    const footerBgs = pageBackgroundsAt(vars, 50, 100);
    const footerLayers = FOOTER_LAYERS[theme].map(layerOf);
    rows.push({
      theme,
      region: "页脚",
      fg: "页脚 --footer-fg × --footer-opacity",
      ...evaluate({
        backgrounds: footerBgs,
        fg: footerForeground(vars),
        layerRgbs: footerLayers,
        groupOpacity,
        requireBaselineAA: true,
      }),
    });
    rows.push({
      theme,
      region: "页脚悬浮",
      fg: `页脚悬浮 .icp-footer-link:hover (--${hoverSpec.colorToken} × ${hoverSpec.alpha})`,
      ...evaluate({
        backgrounds: footerBgs,
        fg: footerHoverForeground(vars, hoverSpec),
        layerRgbs: footerLayers,
        groupOpacity,
        requireBaselineAA: true,
      }),
    });
  }
  return rows;
}

const isDirectCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectCli) {
  const rows = buildReport();
  for (const r of rows) {
    const flag = r.pass ? "  " : "✗ ";
    console.log(
      `${flag}${r.theme.padEnd(9)} ${r.region.padEnd(12)} ${r.fg.padEnd(34)} 基线 ${r.baseline.toFixed(2)}  加装饰最差 ${r.after.toFixed(2)}`,
    );
  }
  const failed = rows.filter((r) => !r.pass);
  if (failed.length) {
    console.error(`\n${failed.length} 项未通过`);
    process.exit(1);
  }
}
