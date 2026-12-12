import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  OPAQUE_RAW_ACCENT_RE,
  buildLineStarts,
  collectFiles,
  extractFunctionCalls,
  findColorLiteralsInValue,
  isNeutralWhiteLiteral,
  parseCssRules,
  parseSubjectCompounds,
  splitSelectorBranches,
  stripCssCommentsPreservingLines,
  stripQuotedStrings,
} from "./css-rules.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const TOKENS_CSS_PATH = resolve(SITE_DIR, "src/styles/tokens.css");
const CONTEXT_PROCESSORS_PATH = resolve(SITE_DIR, "server/accounts/context_processors.py");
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
  "--page-background": "账号页深色主题有意采用更柔和的径向光晕透明度（0.24/0.16/0.28 vs 前端 0.28/0.18/0.32）",
});

/**
 * 允许在 `account/base.html` 规范主题块（`:root` 与 `:root[data-theme="<id>"]`）中声明裸 RGB 三元组的 20 个通道变量完整清单。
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
  "--accent-gold-light-rgb",
  "--accent-gold-pale-rgb",
  "--accent-gold-mist-rgb",
  "--accent-gold-deep-rgb",
  "--accent-dawn-rgb",
  "--accent-violet-rgb",
  "--sheen-rgb",
  "--on-accent-rgb",
  "--danger-bg-rgb",
  "--danger-border-rgb",
  "--danger-text-rgb",
]);

/**
 * 账户中心必须与前端 `tokens.css` 在每个规范主题块 1:1 同步声明并取值的跨栈共享按钮语义令牌（防主/次按钮视觉漂移）。
 */
export const REQUIRED_SHARED_BUTTON_TOKENS = Object.freeze([
  "--btn-primary-bg",
  "--btn-primary-hover-bg",
  "--btn-primary-shadow",
  "--action-btn-bg",
  "--action-btn-border",
  "--action-btn-fg",
  "--action-btn-hover-bg",
  "--action-btn-hover-border",
  "--action-btn-hover-fg",
]);

/** D 类豁免：仅允许 `account/settings.html` 的 `.settings-avatar-preview` 在 `color`/`border`/`border-color` 上保留纯白字面量 */
const AVATAR_PREVIEW_EXEMPT_PROPS = new Set(["color", "border", "border-color"]);
const CANONICAL_THEME_SELECTOR_RE = /^(?::root|:root\[data-theme="[a-z0-9-]+"\])$/;

/** 提取 HTML 模板中的所有 `<style>...</style>` 块并保留在原 HTML 文件中的真实行号偏移。 */
export function extractHtmlStyleRules(html, relFile) {
  const lineStarts = buildLineStarts(html);
  const rules = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = styleRe.exec(html)) !== null) {
    const tagOpenEnd = html.indexOf(">", m.index) + 1;
    const cleanStyle = stripCssCommentsPreservingLines(m[1]);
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

function isCanonicalRootRule(rule) {
  return rule.atRule === null && rule.selector === ":root";
}

function isCanonicalThemeRule(rule) {
  return rule.atRule === null && CANONICAL_THEME_SELECTOR_RE.test(rule.selector);
}

/**
 * 校验任何涉及 `data-theme` 的规则是否严格写成顶层无 `@media` 包裹的规范 `:root[data-theme="<id>"]`，
 * 拦截 `:root[data-theme = "light"]`、`html[data-theme='light']` 或 `@media { :root[data-theme="..."] }` 等绕过写法。
 */
export function findNonCanonicalThemeRules(rules) {
  const violations = [];
  for (const rule of rules) {
    const mentionsTheme = /data-theme/i.test(rule.selector);
    const isRootInAtRule = rule.atRule !== null && (rule.selector === ":root" || mentionsTheme);
    if (isRootInAtRule || (mentionsTheme && !isCanonicalThemeRule(rule))) {
      violations.push(
        `${rule.file}:${rule.line} 主题块必须写成顶层规范选择器 :root[data-theme="<id>"]（禁止空格/单引号/html 前缀或 @media 包裹）: ${
          rule.atRule ? `${rule.atRule} -> ` : ""
        }${rule.selector}`,
      );
    }
  }
  return violations;
}

/**
 * 作用域感知的 `var(--x)` 自洽解析检查：
 * - 全局默认定义仅采纳顶层无 `@media` 的 `:root` 块（局部选择器、`:root[data-theme="..."]` 或 `@media` 内的声明不能充当全局默认兜底）；
 * - 非 `:root` 规则引用的变量必须在顶层 `:root` 或同一条规则自身中已定义；
 * - 禁止在账号模板 `var(--x, fallback)` 中夹带回退值掩盖缺定义。
 */
export function findUnresolvedVarRefs(rules) {
  const rootDefined = new Set();
  for (const rule of rules) {
    if (!isCanonicalRootRule(rule)) continue;
    for (const decl of rule.declarations) {
      if (decl.prop.startsWith("--")) rootDefined.add(decl.prop);
    }
  }

  const violations = [];
  for (const rule of rules) {
    const ruleLocalDefined = new Set();
    for (const decl of rule.declarations) {
      if (decl.prop.startsWith("--")) ruleLocalDefined.add(decl.prop);
    }

    for (const decl of rule.declarations) {
      const unquoted = stripQuotedStrings(decl.value);
      for (const call of extractFunctionCalls(unquoted, /\bvar\s*\(/gi)) {
        const inner = call.slice(call.indexOf("(") + 1, -1).trim();
        const commaIdx = inner.indexOf(",");
        const name = (commaIdx === -1 ? inner : inner.slice(0, commaIdx)).trim();
        if (commaIdx !== -1) {
          violations.push(
            `${decl.file}:${decl.line} (${decl.prop}) 禁止在账号模板 var() 中提供回退值: ${call}`,
          );
        }
        if (name.startsWith("--") && !rootDefined.has(name) && !ruleLocalDefined.has(name)) {
          violations.push(
            `${decl.file}:${decl.line} (${rule.selector} -> ${decl.prop}) 引用了顶层 :root 未定义的变量 ${name}`,
          );
        }
      }
    }
  }

  return violations;
}

/** 检查所有模板 `<style>` 规则的颜色字面量与裸 RGB 三元组白名单。 */
export function findTemplateColorViolations(rulesByTemplate) {
  const literalViolations = [];
  const tripletViolations = [];
  const bareTripletRe = /^\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}$/;

  for (const [rel, rules] of rulesByTemplate.entries()) {
    for (const rule of rules) {
      const isAllowedThemeBlock = rel === BASE_HTML_REL && isCanonicalThemeRule(rule);

      for (const decl of rule.declarations) {
        if (decl.prop === "--info-bg") {
          literalViolations.push(`${decl.file}:${decl.line} 禁止重新引入已废弃的死变量 --info-bg`);
        }

        const isAvatarPreviewPropExempt =
          rel === SETTINGS_HTML_REL &&
          rule.atRule === null &&
          rule.selector === ".settings-avatar-preview" &&
          AVATAR_PREVIEW_EXEMPT_PROPS.has(decl.prop.toLowerCase());

        for (const lit of findColorLiteralsInValue(decl.value)) {
          if (isAvatarPreviewPropExempt && isNeutralWhiteLiteral(lit)) continue;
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

  return { literalViolations, tripletViolations };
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
  const matched = rules.filter((r) => r.atRule === null && r.selector === selector);
  if (matched.length === 0) return null;
  const map = new Map();
  for (const rule of matched) {
    for (const d of rule.declarations) {
      if (d.prop.startsWith("--")) map.set(d.prop, d.value);
    }
  }
  return map;
}

test("1) base.html 与 tokens.css 的 :root 及规范主题块解析成功，且不存在非规范 [data-theme] 选择器", () => {
  const { tokensRules, rulesByTemplate } = loadTokensAndTemplates();
  const baseRules = rulesByTemplate.get(BASE_HTML_REL);
  assert.ok(baseRules && baseRules.length > 0, "未读取到 base.html <style> 规则");
  assert.ok(buildSelectorVarMap(tokensRules, ":root"), "tokens.css 缺少顶层 :root 块");
  assert.ok(buildSelectorVarMap(baseRules, ":root"), "base.html 缺少顶层 :root 块");

  for (const [, rules] of rulesByTemplate.entries()) {
    assert.deepEqual(findNonCanonicalThemeRules(rules), []);
  }
});

test("2) 两边共有的同名变量在 :root（及各主题块）取值一致，仅 ACCOUNT_OVERRIDES 允许差异且反向校验非空转", () => {
  const { tokensRules, rulesByTemplate } = loadTokensAndTemplates();
  const baseRules = rulesByTemplate.get(BASE_HTML_REL);
  const tokensRoot = buildSelectorVarMap(tokensRules, ":root");
  const baseRoot = buildSelectorVarMap(baseRules, ":root");

  const contextPy = readFileSync(CONTEXT_PROCESSORS_PATH, "utf8");
  const defaultMatch = /DEFAULT_SITE_THEME\s*=\s*"([^"]+)"/.exec(contextPy);
  const publishedMatch = /PUBLISHED_SITE_THEMES[^=]*=\s*frozenset\(\{([^}]+)\}\)/.exec(
    contextPy,
  );
  assert.ok(defaultMatch && publishedMatch, "未能从 context_processors.py 解析主题白名单");
  const defaultTheme = defaultMatch[1];
  const publishedThemes = [...publishedMatch[1].matchAll(/"([a-z0-9-]+)"/g)].map(
    (m) => m[1],
  );
  // 单一真源为 src/theme/theme.ts 的 DEFAULT_THEME 与 CSS_BASE_THEME（同时受 src/theme/theme.test.ts 双向交叉守卫）
  assert.equal(defaultTheme, "shore", "context_processors.py DEFAULT_SITE_THEME 须为默认主题 shore");
  assert.ok(
    publishedThemes.includes(defaultTheme),
    `DEFAULT_SITE_THEME (${defaultTheme}) 必须属于 PUBLISHED_SITE_THEMES`,
  );
  const baseHtmlRaw = readFileSync(resolve(SITE_DIR, BASE_HTML_REL), "utf8");
  assert.ok(
    baseHtmlRaw.includes(`data-theme="{{ site_theme|default:'${defaultTheme}' }}"`),
    `account/base.html <html> 默认回退必须等于 DEFAULT_SITE_THEME (${defaultTheme})`,
  );
  const CSS_BASE_THEME = "midnight";
  const expectedSelectors = [
    ":root",
    ...publishedThemes
      .filter((t) => t !== CSS_BASE_THEME)
      .map((t) => `:root[data-theme="${t}"]`),
  ].sort();

  const baseThemeRules = baseRules.filter(isCanonicalThemeRule);
  assert.deepEqual(
    baseThemeRules.map((r) => r.selector).sort(),
    expectedSelectors,
    "base.html 规范主题块集合须与 context_processors.py 的 PUBLISHED_SITE_THEMES 完全一致",
  );

  const mismatches = [];
  for (const bRule of baseThemeRules) {
    const bRgbKeys = bRule.declarations
      .filter((d) => d.prop.endsWith("-rgb"))
      .map((d) => d.prop)
      .sort();
    assert.deepEqual(
      bRgbKeys,
      [...ALLOWED_ACCOUNT_RGB_CHANNELS].sort(),
      `${bRule.selector} 必须完整声明全部 ${ALLOWED_ACCOUNT_RGB_CHANNELS.size} 个账号页通道变量`,
    );
    const tMap = buildSelectorVarMap(tokensRules, bRule.selector);
    if (!tMap) {
      mismatches.push(`base.html 声明了主题块 ${bRule.selector}，但 tokens.css 中不存在同名块`);
      continue;
    }
    const bMap = buildSelectorVarMap(baseRules, bRule.selector);
    for (const sharedBtnToken of REQUIRED_SHARED_BUTTON_TOKENS) {
      const inTokens = tMap.has(sharedBtnToken);
      const inBase = bMap.has(sharedBtnToken);
      if (inTokens && !inBase) {
        mismatches.push(`${bRule.selector} 缺少与 tokens.css 跨栈同步的按钮令牌 ${sharedBtnToken}`);
      } else if (!inTokens && inBase) {
        mismatches.push(`${bRule.selector} 多出 tokens.css 未在该主题块覆盖的按钮令牌 ${sharedBtnToken}`);
      }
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

test("4) 账号页两级范围作用域自洽解析：base.html 单独及 base.html + 任一子模板组合均在顶层 :root 自洽", () => {
  const { rulesByTemplate } = loadTokensAndTemplates();
  const baseRules = rulesByTemplate.get(BASE_HTML_REL);
  const settingsRules = rulesByTemplate.get(SETTINGS_HTML_REL);
  assert.ok(baseRules && settingsRules);

  // 范围一：base.html 自身
  assert.deepEqual(findUnresolvedVarRefs(baseRules), []);

  // 范围二：base.html + settings.html（以及任何未来带有 <style> 的子模板）
  for (const [rel, childRules] of rulesByTemplate.entries()) {
    if (rel === BASE_HTML_REL || childRules.length === 0) continue;
    assert.deepEqual(findUnresolvedVarRefs([...baseRules, ...childRules]), []);
  }
});

test("5) 账号模板 <style> 块无未豁免颜色字面量（仅允许 settings.html D 类头像预览纯白），且裸 RGB 三元组仅限主题块白名单通道", () => {
  const { rulesByTemplate } = loadTokensAndTemplates();
  const { literalViolations, tripletViolations } = findTemplateColorViolations(rulesByTemplate);
  assert.deepEqual(literalViolations, []);
  assert.deepEqual(tripletViolations, []);
});

test("6) 门禁反向自检：移出 :root 到嵌套选择器、非规范主题块、148 命名色（darkorange）与 var() 回退值均被拦截", () => {
  const { rulesByTemplate } = loadTokensAndTemplates();
  const baseRules = rulesByTemplate.get(BASE_HTML_REL);
  const settingsRules = rulesByTemplate.get(SETTINGS_HTML_REL);

  // (a) 删除 --accent-gold-rgb 定义
  const withoutGoldDef = baseRules.map((r) => ({
    ...r,
    declarations: r.declarations.filter((d) => d.prop !== "--accent-gold-rgb"),
  }));
  assert.ok(
    findUnresolvedVarRefs(withoutGoldDef).some((m) => m.includes("--accent-gold-rgb")),
  );

  // (b) 把 --accent-gold 从 :root 移到 .auth-toast 或 @media 内：其他选择器引用必须报错
  const movedOutOfRoot = [
    ...baseRules.map((r) =>
      r.selector === ":root"
        ? { ...r, declarations: r.declarations.filter((d) => d.prop !== "--accent-gold") }
        : r,
    ),
    ...extractHtmlStyleRules(
      "<style>.auth-toast { --accent-gold: rgb(var(--accent-gold-rgb)); }</style>",
      BASE_HTML_REL,
    ),
  ];
  assert.ok(
    findUnresolvedVarRefs(movedOutOfRoot).some((m) => m.includes("--accent-gold")),
    "将 --accent-gold 移出 :root 到 .auth-toast 后未被拦截",
  );

  // (c) 定义被误放进 settings.html 的 :root 而 base.html 引用它：拼接能过，但范围一单独检查必须拦下
  const fakeInSettings = [
    ...settingsRules,
    ...extractHtmlStyleRules("<style>:root { --accent-gold-rgb: 255, 192, 105; }</style>", SETTINGS_HTML_REL),
  ];
  assert.deepEqual(findUnresolvedVarRefs([...withoutGoldDef, ...fakeInSettings]), []);
  assert.ok(findUnresolvedVarRefs(withoutGoldDef).length > 0);

  // (d) 非规范主题选择器（含空格、单引号、@media 包裹）必须被 findNonCanonicalThemeRules 拦截
  for (const snippet of [
    '<style>:root[data-theme = "light"] { --panel-rgb: 1, 2, 3; }</style>',
    "<style>:root[data-theme='light'] { --panel-rgb: 1, 2, 3; }</style>",
    '<style>html[data-theme="light"] { --panel-rgb: 1, 2, 3; }</style>',
    '<style>@media (prefers-color-scheme: light) { :root[data-theme="light"] { --panel-rgb: 1, 2, 3; } }</style>',
  ]) {
    assert.ok(
      findNonCanonicalThemeRules(extractHtmlStyleRules(snippet, BASE_HTML_REL)).length > 0,
      `未拦截非规范主题块: ${snippet}`,
    );
  }

  // (e) 完整 CSS 命名色（darkorange）与 D 类非豁免属性（background: #fff）必须被拦截
  const badSettingsMap = new Map([
    [
      SETTINGS_HTML_REL,
      extractHtmlStyleRules(
        "<style>.avatar-preview-hint { color: darkorange; } .settings-avatar-preview { background: #ffffff; }</style>",
        SETTINGS_HTML_REL,
      ),
    ],
  ]);
  const { literalViolations } = findTemplateColorViolations(badSettingsMap);
  assert.equal(literalViolations.length, 2);

  // (f) var(--x, fallback) 回退值夹带必须被拦截
  const fallbackRules = extractHtmlStyleRules(
    "<style>:root { --bg-void: #000; } body { color: var(--bg-void, #fff); }</style>",
    BASE_HTML_REL,
  );
  assert.ok(findUnresolvedVarRefs(fallbackRules).some((m) => m.includes("禁止在账号模板 var() 中提供回退值")));
});

export function findTemplateButtonTokenViolations(rulesByTemplate) {
  const violations = [];
  let hasPrimaryBaseBg = false;
  let hasPrimaryBaseShadow = false;
  let hasPrimaryHoverBg = false;
  let hasPrimaryFocusBg = false;
  let hasSecondaryBaseBg = false;

  for (const [rel, rules] of rulesByTemplate.entries()) {
    for (const rule of rules) {
      if (isCanonicalThemeRule(rule)) continue;
      const sel = rule.selector;
      const branches = splitSelectorBranches(sel);
      const parsedBranches = branches.flatMap((b) => parseSubjectCompounds(b));
      const touchesButton = parsedBranches.some(
        (pb) =>
          pb.tag === "button" ||
          pb.classes.includes(".btn-primary") ||
          pb.classes.includes(".btn-secondary"),
      );
      if (!touchesButton) continue;

      for (const decl of rule.declarations) {
        if (
          (decl.prop === "background" ||
            decl.prop === "background-color" ||
            decl.prop === "background-image") &&
          (/gradient\s*\(/i.test(decl.value) || OPAQUE_RAW_ACCENT_RE.test(decl.value))
        ) {
          violations.push(
            `${rel}:${decl.line} (${sel}) 按钮背景禁止手写渐变或直接绑定不透明 --accent-gold/--accent-dawn，必须复用 --btn-primary-* 或 --action-btn-*: ${decl.value}`,
          );
        }
      }

      const bg = rule.declarations.find((d) => d.prop === "background")?.value.trim();
      const shadow = rule.declarations.find((d) => d.prop === "box-shadow")?.value.trim();

      if (
        parsedBranches.some(
          (pb) => !pb.hasPseudoElement && pb.classes.includes(".btn-primary") && pb.pseudos.length === 0,
        )
      ) {
        if (bg === "var(--btn-primary-bg)") hasPrimaryBaseBg = true;
        if (shadow === "var(--btn-primary-shadow)") hasPrimaryBaseShadow = true;
      }
      if (
        parsedBranches.some(
          (pb) => !pb.hasPseudoElement && pb.classes.includes(".btn-primary") && pb.pseudos.includes("hover"),
        ) &&
        bg === "var(--btn-primary-hover-bg)"
      ) {
        hasPrimaryHoverBg = true;
      }
      if (
        parsedBranches.some(
          (pb) =>
            !pb.hasPseudoElement && pb.classes.includes(".btn-primary") && pb.pseudos.includes("focus-visible"),
        ) &&
        bg === "var(--btn-primary-hover-bg)"
      ) {
        hasPrimaryFocusBg = true;
      }
      if (
        parsedBranches.some(
          (pb) => !pb.hasPseudoElement && pb.classes.includes(".btn-secondary") && pb.pseudos.length === 0,
        ) &&
        bg === "var(--action-btn-bg)"
      ) {
        hasSecondaryBaseBg = true;
      }
    }
  }

  if (!hasPrimaryBaseBg) violations.push("账号模板 .btn-primary 缺少 background: var(--btn-primary-bg)");
  if (!hasPrimaryBaseShadow) violations.push("账号模板 .btn-primary 缺少 box-shadow: var(--btn-primary-shadow)");
  if (!hasPrimaryHoverBg || !hasPrimaryFocusBg) {
    violations.push("账号模板 .btn-primary:hover/:focus-visible 缺少 background: var(--btn-primary-hover-bg)");
  }
  if (!hasSecondaryBaseBg) violations.push("账号模板 .btn-secondary 缺少 background: var(--action-btn-bg)");
  return violations;
}

test("7) 账号模板主/次按钮统一接入 --btn-primary-* 与 --action-btn-* 跨栈语义令牌，拦截手写按钮渐变反例", () => {
  const { rulesByTemplate } = loadTokensAndTemplates();
  assert.deepEqual(findTemplateButtonTokenViolations(rulesByTemplate), []);

  const driftedMap = new Map(rulesByTemplate);
  driftedMap.set(
    BASE_HTML_REL,
    extractHtmlStyleRules(
      `<style>
        .btn-primary { background: linear-gradient(135deg, var(--accent-gold) 0%, var(--accent-dawn) 100%); }
        .btn-primary:hover { filter: brightness(1.06); }
        .btn-secondary { background: var(--action-btn-bg); }
      </style>`,
      BASE_HTML_REL,
    ),
  );
  const violations = findTemplateButtonTokenViolations(driftedMap);
  assert.ok(violations.some((v) => v.includes("禁止手写渐变")));
  assert.ok(violations.some((v) => v.includes("var(--btn-primary-bg)")));
  assert.ok(violations.some((v) => v.includes("var(--btn-primary-shadow)")));

  const rgbaOneMap = new Map(rulesByTemplate);
  rgbaOneMap.set(
    SETTINGS_HTML_REL,
    extractHtmlStyleRules(
      "<style>button.custom-cta { background: rgba(var(--accent-gold-rgb), 1.0); } button.translucent-pill { background: rgba(var(--accent-gold-rgb), 0.14); }</style>",
      SETTINGS_HTML_REL,
    ),
  );
  const rgbaViolations = findTemplateButtonTokenViolations(rgbaOneMap);
  assert.equal(rgbaViolations.length, 1);
  assert.ok(rgbaViolations[0].includes("button.custom-cta"));
});
