import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const TOKENS_CSS_PATH = resolve(SITE_DIR, "src/styles/tokens.css");
const TEMPLATES_DIR = resolve(SITE_DIR, "server/templates");
const BASE_HTML_REL = "server/templates/account/base.html";
const SETTINGS_HTML_REL = "server/templates/account/settings.html";

/**
 * 账号页与前端同名变量中唯一允许取值不同的复合变量白名单（按变量名在 :root 与各主题覆盖块中统一适用）。
 */
export const ACCOUNT_OVERRIDES = Object.freeze({
  "--panel-bg": "账号页有意加深面板不透明度（0.76 vs 前端 0.56）",
  "--panel-border": "账号页有意加深面板描边不透明度（0.22 vs 前端 0.2）",
  "--card-shadow": "账号页有意加深卡片外阴影不透明度（0.42 vs 前端 0.36）",
});

/**
 * 允许在 `account/base.html` 的 `:root` 与 `:root[data-theme="..."]` 块中声明裸 RGB 三元组的 17 个通道变量完整清单。
 */
export const ALLOWED_ACCOUNT_RGB_CHANNELS = new Set([
  "--bg-void-rgb",
  "--bg-deep-rgb",
  "--bg-midnight-rgb",
  "--bg-ink-rgb",
  "--panel-rgb",
  "--shadow-rgb",
  "--text-main-rgb",
  "--text-muted-rgb",
  "--accent-gold-rgb",
  "--accent-gold-pale-rgb",
  "--accent-dawn-rgb",
  "--accent-violet-rgb",
  "--sheen-rgb",
  "--on-accent-rgb",
  "--danger-bg-rgb",
  "--danger-border-rgb",
  "--danger-text-rgb",
]);

/** D 类豁免：仅允许 `account/settings.html` 的 `.settings-avatar-preview` 保留压在用户 8 色深色头像底色上的纯白字面量 */
const AVATAR_PREVIEW_EXEMPT_SELECTORS = new Set([".settings-avatar-preview"]);

const VALID_TOKEN_RGB_CALL_RE =
  /^rgba?\(\s*var\(--[a-z0-9-]+-rgb\)\s*(?:,\s*(?:0|1|0?\.\d+|1\.0+)\s*)?\)$/i;
const ALL_COLOR_FN_RE =
  /\b(?:rgba?|hsla?|hwb|lab|lch|oklch|oklab|color|color-mix)\s*\(/gi;
const NAMED_COLOR_RE =
  /(?:^|[\s,(/:])(white|black|red|green|blue|yellow|orange|purple|pink|cyan|magenta|gold|gray|grey|silver|maroon|olive|lime|aqua|teal|navy|fuchsia|crimson|coral|salmon|khaki|violet|indigo|ivory|beige|wheat|tan|peru|chocolate|firebrick|darkred|darkblue|darkgreen|darkslategray|slategray|lightgray|dimgray|rebeccapurple|hotpink|tomato|dodgerblue|skyblue|steelblue|royalblue|midnightblue|forestgreen|seagreen|turquoise|aquamarine|lavender|plum|orchid|sienna|brown)(?=$|[\s,!);\n])/gi;
const ACCOUNT_THEME_SELECTOR_RE = /^(?::root|:root\[data-theme="[^"]+"\])$/;

function collectFiles(dir, predicate) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, predicate));
    else if (entry.isFile() && predicate(entry.name)) out.push(full);
  }
  return out.sort();
}

function stripCssCommentsPreservingLines(css) {
  let out = "";
  let i = 0;
  let inQuote = null;
  while (i < css.length) {
    const ch = css[i];
    if (inQuote) {
      out += ch;
      if (ch === "\\" && i + 1 < css.length) {
        out += css[i + 1];
        i += 2;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const sliceEnd = end === -1 ? css.length : end + 2;
      out += css.slice(i, sliceEnd).replace(/[^\n]/g, " ");
      i = sliceEnd;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripQuotedStrings(value) {
  let out = "";
  let i = 0;
  let inQuote = null;
  while (i < value.length) {
    const ch = value[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < value.length) {
        i += 2;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      out += '""';
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function findNextRuleBoundary(css, fromIdx) {
  let inQuote = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = fromIdx; i < css.length; i += 1) {
    const ch = css[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < css.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") inQuote = ch;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === "{") return { kind: "block", index: i };
      if (ch === ";") return { kind: "statement", index: i };
    }
  }
  return null;
}

function parseDeclarations(body, bodyOffset, file, selector, atRule, lineStarts) {
  const decls = [];
  let start = 0;
  let inQuote = null;
  let parenDepth = 0;

  const pushSegment = (segStart, segEnd) => {
    const raw = body.slice(segStart, segEnd);
    if (!raw.trim()) return;
    const unquoted = stripQuotedStrings(raw);
    if (unquoted.includes("{") || unquoted.includes("}")) {
      const line = lineNumberAt(lineStarts, bodyOffset + segStart);
      throw new Error(`${file}:${line} (${selector}) 出现未预期的嵌套块`);
    }
    const colonIdx = raw.indexOf(":");
    if (colonIdx === -1) return;
    const prop = raw.slice(0, colonIdx).trim();
    const valueSlice = raw.slice(colonIdx + 1);
    const leadingWs = valueSlice.length - valueSlice.trimStart().length;
    const valueOffset = bodyOffset + segStart + colonIdx + 1 + leadingWs;
    decls.push({
      file,
      line: lineNumberAt(lineStarts, valueOffset),
      selector,
      atRule,
      prop,
      value: valueSlice.trim(),
    });
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < body.length) i += 1;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") inQuote = ch;
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === ";" && parenDepth === 0) {
      pushSegment(start, i);
      start = i + 1;
    }
  }
  pushSegment(start, body.length);
  return decls;
}

export function parseCssRules(css, baseOffset, file, atRule, lineStarts) {
  const rules = [];
  let i = 0;
  while (i < css.length) {
    const boundary = findNextRuleBoundary(css, i);
    if (!boundary) break;
    if (boundary.kind === "statement") {
      i = boundary.index + 1;
      continue;
    }
    const openIdx = boundary.index;
    const rawPrelude = css.slice(i, openIdx);
    const leadWs = rawPrelude.length - rawPrelude.trimStart().length;
    const preludeOffset = baseOffset + i + leadWs;
    const prelude = rawPrelude.trim().replace(/\s+/g, " ");

    let depth = 1;
    let j = openIdx + 1;
    let inQuote = null;
    while (j < css.length && depth > 0) {
      const ch = css[j];
      if (inQuote) {
        if (ch === "\\" && j + 1 < css.length) {
          j += 2;
          continue;
        }
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") inQuote = ch;
      else if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      j += 1;
    }

    const inner = css.slice(openIdx + 1, j - 1);
    const innerOffset = baseOffset + openIdx + 1;
    if (/^@(?:media|supports|layer|container|scope|starting-style)\b/i.test(prelude)) {
      const nextAt = atRule ? `${atRule} > ${prelude}` : prelude;
      rules.push(...parseCssRules(inner, innerOffset, file, nextAt, lineStarts));
    } else if (/^@keyframes\b/i.test(prelude)) {
      rules.push(...parseCssRules(inner, innerOffset, file, prelude, lineStarts));
    } else {
      rules.push({
        file,
        line: lineNumberAt(lineStarts, preludeOffset),
        selector: prelude,
        atRule,
        declarations: parseDeclarations(inner, innerOffset, file, prelude, atRule, lineStarts),
      });
    }
    i = j;
  }
  return rules;
}

/** 提取 HTML 模板中的所有 `<style>...</style>` 块并保留在原 HTML 文件中的真实行号偏移。 */
export function extractHtmlStyleRules(html, relFile) {
  const lineStarts = buildLineStarts(html);
  const rules = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = styleRe.exec(html)) !== null) {
    const tagOpenEnd = html.indexOf(">", m.index) + 1;
    const cleanStyle = stripCssCommentsPreservingLines(m[1]);
    // 用与原 HTML 等长的前缀占位数组拼接行起点，使报错行号直接对应 HTML 模板行号
    rules.push(...parseCssRules(cleanStyle, tagOpenEnd, relFile, null, lineStarts));
  }
  return rules;
}

function normalizeCssValue(val) {
  return val
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s*,\s*/g, ", ")
    .trim();
}

function extractFunctionCalls(value, fnRegex) {
  const matches = [];
  const re = new RegExp(
    fnRegex.source,
    fnRegex.flags.includes("g") ? fnRegex.flags : `${fnRegex.flags}g`,
  );
  let m;
  while ((m = re.exec(value)) !== null) {
    const start = m.index;
    const openParen = value.indexOf("(", start);
    if (openParen === -1) continue;
    let depth = 1;
    let k = openParen + 1;
    while (k < value.length && depth > 0) {
      if (value[k] === "(") depth += 1;
      else if (value[k] === ")") depth -= 1;
      k += 1;
    }
    matches.push(value.slice(start, k));
  }
  return matches;
}

function findColorLiteralsInValue(rawValue) {
  const unquoted = stripQuotedStrings(rawValue);
  const literals = [];
  for (const m of unquoted.matchAll(/#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])/g)) {
    literals.push(m[0]);
  }
  for (const call of extractFunctionCalls(unquoted, ALL_COLOR_FN_RE)) {
    if (!VALID_TOKEN_RGB_CALL_RE.test(call)) literals.push(call);
  }
  for (const m of unquoted.matchAll(NAMED_COLOR_RE)) {
    literals.push(m[1]);
  }
  return literals;
}

function isNeutralWhiteLiteral(literal) {
  const norm = literal.trim().toLowerCase().replace(/\s+/g, "");
  if (norm === "#fff" || norm === "#ffffff" || norm === "white") return true;
  if (norm === "rgb(255,255,255)") return true;
  return /^rgba\(255,255,255,(?:0|1|0?\.\d+|1\.0+)\)$/.test(norm);
}

/** 校验一组规则集在自身范围内所有 `var(--x)` 引用是否都有定义（且禁止在 `var(--x, fallback)` 中夹带回退值掩盖缺定义）。 */
export function findUnresolvedVarRefs(rules) {
  const defined = new Set();
  const refs = [];
  const fallbackViolations = [];

  for (const rule of rules) {
    for (const decl of rule.declarations) {
      if (decl.prop.startsWith("--")) {
        defined.add(decl.prop);
      }
      const unquoted = stripQuotedStrings(decl.value);
      for (const call of extractFunctionCalls(unquoted, /\bvar\s*\(/gi)) {
        const inner = call.slice(call.indexOf("(") + 1, -1).trim();
        const commaIdx = inner.indexOf(",");
        const name = (commaIdx === -1 ? inner : inner.slice(0, commaIdx)).trim();
        if (commaIdx !== -1) {
          fallbackViolations.push(
            `${decl.file}:${decl.line} (${decl.prop}) 禁止在账号模板 var() 中提供回退值: ${call}`,
          );
        }
        if (name.startsWith("--")) {
          refs.push({ file: decl.file, line: decl.line, prop: decl.prop, name });
        }
      }
    }
  }

  const missing = refs
    .filter((r) => !defined.has(r.name))
    .map((r) => `${r.file}:${r.line} (${r.prop}) 引用了当前范围未定义的变量 ${r.name}`);
  return [...missing, ...fallbackViolations];
}

function loadTokensAndTemplates() {
  const tokensRaw = readFileSync(TOKENS_CSS_PATH, "utf8");
  const tokensClean = stripCssCommentsPreservingLines(tokensRaw);
  const tokensRules = parseCssRules(
    tokensClean,
    0,
    "src/styles/tokens.css",
    null,
    buildLineStarts(tokensClean),
  );

  const templateFiles = collectFiles(TEMPLATES_DIR, (n) => n.endsWith(".html"));
  const rulesByTemplate = new Map();
  for (const full of templateFiles) {
    const rel = relative(SITE_DIR, full).replace(/\\/g, "/");
    rulesByTemplate.set(rel, extractHtmlStyleRules(readFileSync(full, "utf8"), rel));
  }
  return { tokensRules, rulesByTemplate };
}

function buildSelectorVarMap(rules, selector) {
  const rule = rules.find((r) => r.atRule === null && r.selector === selector);
  if (!rule) return null;
  const map = new Map();
  for (const d of rule.declarations) {
    if (d.prop.startsWith("--")) map.set(d.prop, d.value);
  }
  return map;
}

test("1 & 2) base.html 与 tokens.css 的 :root（及各主题块）同名变量取值一致，仅 ACCOUNT_OVERRIDES 允许差异且反向校验非空转", () => {
  const { tokensRules, rulesByTemplate } = loadTokensAndTemplates();
  const baseRules = rulesByTemplate.get(BASE_HTML_REL);
  assert.ok(baseRules && baseRules.length > 0, "未读取到 base.html <style> 规则");

  const tokensRoot = buildSelectorVarMap(tokensRules, ":root");
  const baseRoot = buildSelectorVarMap(baseRules, ":root");
  assert.ok(tokensRoot, "tokens.css 缺少首个顶层 :root 块");
  assert.ok(baseRoot, "base.html 缺少首个顶层 :root 块");
  assert.equal(baseRoot.has("--info-bg"), false, "base.html 应移除无引用的死变量 --info-bg");

  // 对 base.html 中出现的每一个主题选择器（:root 以及后续第 05/06 步新增的 :root[data-theme="..."]）逐块比对
  const baseThemeRules = baseRules.filter(
    (r) => r.atRule === null && ACCOUNT_THEME_SELECTOR_RE.test(r.selector),
  );
  assert.ok(baseThemeRules.length >= 1);

  const mismatches = [];
  for (const bRule of baseThemeRules) {
    const tMap = buildSelectorVarMap(tokensRules, bRule.selector);
    if (!tMap) {
      mismatches.push(`base.html 声明了主题块 ${bRule.selector}，但 tokens.css 中不存在同名块`);
      continue;
    }
    for (const decl of bRule.declarations) {
      if (!decl.prop.startsWith("--")) continue;
      if (!tMap.has(decl.prop)) continue;
      if (Object.hasOwn(ACCOUNT_OVERRIDES, decl.prop)) continue;
      const bNorm = normalizeCssValue(decl.value);
      const tNorm = normalizeCssValue(tMap.get(decl.prop));
      if (bNorm !== tNorm) {
        mismatches.push(
          `${bRule.selector} ${decl.prop} 值不一致: base.html="${bNorm}" vs tokens.css="${tNorm}"`,
        );
      }
    }
  }
  assert.deepEqual(mismatches, []);

  // 反向校验 ACCOUNT_OVERRIDES：每项必须在两边 :root 同时存在且值确实不同
  for (const key of Object.keys(ACCOUNT_OVERRIDES)) {
    assert.ok(tokensRoot.has(key), `ACCOUNT_OVERRIDES 中的 ${key} 在 tokens.css :root 不存在`);
    assert.ok(baseRoot.has(key), `ACCOUNT_OVERRIDES 中的 ${key} 在 base.html :root 不存在`);
    assert.notEqual(
      normalizeCssValue(baseRoot.get(key)),
      normalizeCssValue(tokensRoot.get(key)),
      `ACCOUNT_OVERRIDES 中的 ${key} 在两边取值已完全相同，应移出例外名单`,
    );
  }
});

test("3) 账号模板中所有 --*-rgb 变量均在 tokens.css :root 中存在同名定义，禁止私有通道颜色", () => {
  const { tokensRules, rulesByTemplate } = loadTokensAndTemplates();
  const tokensRoot = buildSelectorVarMap(tokensRules, ":root");
  const violations = [];

  for (const [rel, rules] of rulesByTemplate.entries()) {
    for (const rule of rules) {
      for (const decl of rule.declarations) {
        if (decl.prop.endsWith("-rgb")) {
          if (!tokensRoot.has(decl.prop)) {
            violations.push(`${rel}:${decl.line} 定义了 tokens.css 不存在的通道变量 ${decl.prop}`);
          }
          const m = /^(\d{1,3}), (\d{1,3}), (\d{1,3})$/.exec(decl.value);
          if (!m || [m[1], m[2], m[3]].some((n) => Number(n) < 0 || Number(n) > 255)) {
            violations.push(
              `${rel}:${decl.line} (${decl.prop}) 不符合 "R, G, B" (0–255) 格式: "${decl.value}"`,
            );
          }
        }
        for (const m of stripQuotedStrings(decl.value).matchAll(/var\(\s*(--[a-zA-Z0-9-]+-rgb)\b/g)) {
          if (!tokensRoot.has(m[1])) {
            violations.push(`${rel}:${decl.line} 引用了 tokens.css 不存在的通道变量 ${m[1]}`);
          }
        }
      }
    }
  }

  assert.deepEqual(violations, []);
});

test("4) 账号页两级范围自洽解析：范围一（base.html 单独）与范围二（base.html + settings.html）均零悬空引用", () => {
  const { rulesByTemplate } = loadTokensAndTemplates();
  const baseRules = rulesByTemplate.get(BASE_HTML_REL);
  const settingsRules = rulesByTemplate.get(SETTINGS_HTML_REL);
  assert.ok(baseRules && settingsRules);

  // 范围一：登录/注册/重置密码/403 仅加载 base.html
  assert.deepEqual(findUnresolvedVarRefs(baseRules), []);

  // 范围二：设置页加载 base.html + settings.html
  assert.deepEqual(findUnresolvedVarRefs([...baseRules, ...settingsRules]), []);

  // 防漏检自检 A：若将 base.html 引用的 --accent-gold-rgb 定义删去，范围一必须报错
  const withoutGoldDef = baseRules.map((r) => ({
    ...r,
    declarations: r.declarations.filter((d) => d.prop !== "--accent-gold-rgb"),
  }));
  assert.ok(
    findUnresolvedVarRefs(withoutGoldDef).some((msg) => msg.includes("--accent-gold-rgb")),
    "删去 --accent-gold-rgb 定义后范围一未检出悬空引用",
  );

  // 防漏检自检 B：若定义被误放进 settings.html 而 base.html 引用它，拼接检查会过，但范围一单独检查必须拦下
  const fakeMovedToSettings = [
    ...settingsRules,
    {
      file: SETTINGS_HTML_REL,
      line: 1,
      selector: ":root",
      atRule: null,
      declarations: [
        {
          file: SETTINGS_HTML_REL,
          line: 1,
          selector: ":root",
          atRule: null,
          prop: "--accent-gold-rgb",
          value: "255, 192, 105",
        },
      ],
    },
  ];
  assert.deepEqual(findUnresolvedVarRefs([...withoutGoldDef, ...fakeMovedToSettings]), []);
  assert.ok(findUnresolvedVarRefs(withoutGoldDef).length > 0);
});

test("5) 账号模板 <style> 块无未豁免颜色字面量（仅允许 settings.html D 类头像预览纯白），且裸 RGB 三元组仅限主题块白名单通道", () => {
  const { rulesByTemplate } = loadTokensAndTemplates();
  const literalViolations = [];
  const tripletViolations = [];
  const bareTripletRe = /^\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}$/;

  for (const [rel, rules] of rulesByTemplate.entries()) {
    for (const rule of rules) {
      const isAvatarPreviewExempt =
        rel === SETTINGS_HTML_REL && AVATAR_PREVIEW_EXEMPT_SELECTORS.has(rule.selector);
      const isAllowedThemeBlock =
        rel === BASE_HTML_REL &&
        rule.atRule === null &&
        ACCOUNT_THEME_SELECTOR_RE.test(rule.selector);

      for (const decl of rule.declarations) {
        for (const lit of findColorLiteralsInValue(decl.value)) {
          if (isAvatarPreviewExempt && isNeutralWhiteLiteral(lit)) continue;
          literalViolations.push(
            `${decl.file}:${decl.line} (${rule.selector} -> ${decl.prop}) 出现未豁免颜色字面量: ${lit}`,
          );
        }

        if (decl.prop.startsWith("--") && bareTripletRe.test(decl.value)) {
          if (!isAllowedThemeBlock || !ALLOWED_ACCOUNT_RGB_CHANNELS.has(decl.prop)) {
            tripletViolations.push(
              `${decl.file}:${decl.line} (${rule.selector}) 出现未授权的裸 RGB 三元组: ${decl.prop}: ${decl.value}`,
            );
          }
        }
      }
    }
  }

  assert.deepEqual(literalViolations, []);
  assert.deepEqual(tripletViolations, []);
});
