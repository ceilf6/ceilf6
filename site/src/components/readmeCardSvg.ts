const SVG_NS = "http://www.w3.org/2000/svg";
const CARD_SCOPE_CLASS = "rc-card";
const CARD_SCOPE_SELECTOR = `.${CARD_SCOPE_CLASS}`;

// 与 stats/scripts/fetch-github-stats-card.py 的 ALLOWED_CHILD_ELEMENTS / ALLOWED_SVG_ATTRS / ALLOWED_CSS_PROPS 1:1 对齐
export const ALLOWED_CHILD_SVG_ELEMENTS = new Set([
  "style",
  "g",
  "rect",
  "circle",
  "path",
  "text",
  "tspan",
]);

export const ALLOWED_SVG_ATTRS = new Set([
  "width",
  "height",
  "viewBox",
  "preserveAspectRatio",
  "x",
  "y",
  "dx",
  "dy",
  "rx",
  "ry",
  "cx",
  "cy",
  "r",
  "d",
  "transform",
  "fill",
  "stroke",
  "fill-rule",
  "clip-rule",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
  "text-anchor",
  "alignment-baseline",
  "dominant-baseline",
  "font-size",
  "font-weight",
  "font-family",
  "class",
  "style",
  "data-hugging-face-mark",
]);

export const ALLOWED_CSS_PROPS = new Set([
  "--gpsc-i",
  "fill",
  "stroke",
  "font-family",
  "font-size",
  "font-weight",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
  "stroke-width",
]);

export const SAFE_CHILD_CLASS_RE = /^(?:rc|gpsc)-[A-Za-z0-9_-]+$/;
export const SAFE_SELECTOR_CHAR_RE = /^[A-Za-z0-9_.*#:\-\s>+~]+$/;
export const UNSAFE_CSS_OR_ATTR_VALUE_RE =
  /(?:\\|(?:url|image-set|-webkit-image-set|src|expression)\s*\(|javascript:|data:|@import|[<>{}])/i;
export const SAFE_PAINT_VALUE_RE =
  /^(?:none|transparent|currentcolor|#[0-9a-f]{3,8}|(?:rgba?|hsla?)\(\s*[0-9.,\s%/+-]+\)|var\(\s*--rc-[a-z0-9-]+(?:\s*,\s*#[0-9a-f]{3,8})?\s*\)|[a-z]{3,20})$/i;

function splitSelectorList(selectorText: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (quote) {
      if (ch === "\\" && i + 1 < selectorText.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(selectorText.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(selectorText.slice(start).trim());
  return parts.filter(Boolean);
}

function isContainedInScope(scopedSel: string, scopeSelector: string): boolean {
  if (!scopedSel.startsWith(scopeSelector)) return false;
  const rest = scopedSel.slice(scopeSelector.length);
  let idx = 0;
  while (idx < rest.length && !/[\s>+~]/.test(rest[idx])) {
    idx += 1;
  }
  if (idx >= rest.length) return true;
  let hasSpace = false;
  while (idx < rest.length && /\s/.test(rest[idx])) {
    hasSpace = true;
    idx += 1;
  }
  if (idx >= rest.length) return true;
  if (rest[idx] === "+" || rest[idx] === "~") return false;
  if (rest[idx] === ">") return rest.slice(idx + 1).trim().length > 0;
  return hasSpace;
}

function scopeSingleSelector(rawSel: string, scopeSelector: string): string[] | null {
  const sel = rawSel.trim().replace(/\s+/g, " ");
  if (!sel || sel.includes("\\") || !SAFE_SELECTOR_CHAR_RE.test(sel)) return null;

  if (sel === "*") {
    return [`${scopeSelector} text`, `${scopeSelector} tspan`];
  }

  let candidate: string;
  if (sel === "svg" || sel === ":root") {
    candidate = scopeSelector;
  } else if (sel.startsWith("svg") && /[\s>+~.:]/.test(sel[3] ?? "")) {
    candidate = `${scopeSelector}${sel.slice(3)}`;
  } else if (
    sel === scopeSelector ||
    (sel.startsWith(scopeSelector) && /[\s>+~.:#]/.test(sel[scopeSelector.length] ?? ""))
  ) {
    candidate = sel;
  } else {
    candidate = `${scopeSelector} ${sel}`;
  }

  return isContainedInScope(candidate, scopeSelector) ? [candidate] : null;
}

function sanitizeCssDeclaration(rawDecl: string): string | null {
  const colonIdx = rawDecl.indexOf(":");
  if (colonIdx === -1) return null;
  const rawProp = rawDecl.slice(0, colonIdx).trim();
  const prop = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
  const val = rawDecl.slice(colonIdx + 1).trim().replace(/\s+/g, " ");
  if (!ALLOWED_CSS_PROPS.has(prop) || !val || UNSAFE_CSS_OR_ATTR_VALUE_RE.test(val)) {
    return null;
  }
  if (prop === "--gpsc-i") {
    return /^-?\d+(?:\.\d+)?$/.test(val) ? `${prop}: ${val}` : null;
  }
  if (prop === "fill" || prop === "stroke") {
    return SAFE_PAINT_VALUE_RE.test(val) ? `${prop}: ${val}` : null;
  }
  return `${prop}: ${val}`;
}

/**
 * 兜底收窄内联 SVG `<style>` 的选择器作用域并执行属性/值白名单过滤：
 * - 确保任何选择器都严格约束在 `.rc-card` 自身或后代内（阻断 `*` 与 `.rc-card + *` 逃逸）；
 * - 剥除 `@import`、`@keyframes`（防全局动画名如 `loaderSpin` 污染）及转义 `url()`/`image-set()`。
 */
export function scopeSvgStyleText(cssText: string, scopeSelector = CARD_SCOPE_SELECTOR): string {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  let i = 0;

  while (i < stripped.length) {
    while (i < stripped.length && /\s/.test(stripped[i])) i += 1;
    if (i >= stripped.length) break;

    if (stripped[i] === "@") {
      let headerEnd = i;
      let quote: string | null = null;
      while (headerEnd < stripped.length) {
        const ch = stripped[headerEnd];
        if (quote) {
          if (ch === "\\" && headerEnd + 1 < stripped.length) {
            headerEnd += 2;
            continue;
          }
          if (ch === quote) quote = null;
          headerEnd += 1;
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ";" || ch === "{") break;
        headerEnd += 1;
      }
      if (headerEnd >= stripped.length) break;
      if (stripped[headerEnd] === ";") {
        i = headerEnd + 1;
        continue;
      }
      const atHeader = stripped.slice(i, headerEnd).trim().replace(/\s+/g, " ");
      let depth = 1;
      let cursor = headerEnd + 1;
      quote = null;
      while (cursor < stripped.length && depth > 0) {
        const ch = stripped[cursor];
        if (quote) {
          if (ch === "\\" && cursor + 1 < stripped.length) {
            cursor += 2;
            continue;
          }
          if (ch === quote) quote = null;
          cursor += 1;
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
        cursor += 1;
      }
      if (depth !== 0) break;
      const inner = stripped.slice(headerEnd + 1, cursor - 1);
      i = cursor;
      if (
        !UNSAFE_CSS_OR_ATTR_VALUE_RE.test(atHeader) &&
        /^@(?:media|supports)\b/i.test(atHeader)
      ) {
        const scopedInner = scopeSvgStyleText(inner, scopeSelector);
        if (scopedInner) out.push(`${atHeader} { ${scopedInner} }`);
      }
      continue;
    }

    const openIdx = stripped.indexOf("{", i);
    if (openIdx === -1) break;
    const rawSelector = stripped.slice(i, openIdx).trim();
    const closeIdx = stripped.indexOf("}", openIdx + 1);
    if (closeIdx === -1) break;
    const rawBody = stripped.slice(openIdx + 1, closeIdx).trim();
    i = closeIdx + 1;

    if (!rawSelector || !rawBody) continue;
    const safeDecls = rawBody
      .split(";")
      .map(sanitizeCssDeclaration)
      .filter((d): d is string => d !== null);
    if (safeDecls.length === 0) continue;

    const scopedBranches: string[] = [];
    for (const sel of splitSelectorList(rawSelector)) {
      const expanded = scopeSingleSelector(sel, scopeSelector);
      if (expanded) scopedBranches.push(...expanded);
    }
    if (scopedBranches.length > 0) {
      out.push(`${scopedBranches.join(", ")} { ${safeDecls.join("; ")}; }`);
    }
  }

  return out.join(" ");
}

function sanitizeInlineStyle(styleValue: string): string {
  const clean = styleValue.replace(/\/\*[\s\S]*?\*\//g, "");
  const pairs: Array<[string, string]> = [];
  const seen = new Map<string, number>();
  for (const part of clean.split(";")) {
    const safeDecl = sanitizeCssDeclaration(part);
    if (!safeDecl) continue;
    const colonIdx = safeDecl.indexOf(":");
    const key = safeDecl.slice(0, colonIdx);
    const val = safeDecl.slice(colonIdx + 2);
    const existingIdx = seen.get(key);
    if (existingIdx !== undefined) {
      pairs[existingIdx] = [key, val];
    } else {
      seen.set(key, pairs.length);
      pairs.push([key, val]);
    }
  }
  return pairs.length > 0 ? `${pairs.map(([k, v]) => `${k}: ${v}`).join("; ")};` : "";
}

function sanitizeSvgTree(el: Element, isRoot: boolean): boolean {
  const local = el.localName;
  if (el.namespaceURI !== SVG_NS) return false;
  if (isRoot ? local !== "svg" : !ALLOWED_CHILD_SVG_ELEMENTS.has(local)) {
    return false;
  }

  for (const child of Array.from(el.children)) {
    if (!sanitizeSvgTree(child, false)) {
      child.remove();
    }
  }

  for (const attr of Array.from(el.attributes)) {
    const exactLocalAttr = attr.localName;
    const rawValue = attr.value;
    // SVG/XML 属性区分大小写：剥除所有带命名空间属性（xml:base、xlink:href）与非精确大小写白名单属性（含大写 STYLE/CLASS、on*、id、href）
    if (
      attr.namespaceURI !== null ||
      attr.name !== exactLocalAttr ||
      !ALLOWED_SVG_ATTRS.has(exactLocalAttr)
    ) {
      el.removeAttributeNode(attr);
      continue;
    }
    if (exactLocalAttr === "style") {
      el.removeAttributeNode(attr);
      const safeStyle = sanitizeInlineStyle(rawValue);
      if (safeStyle) el.setAttribute("style", safeStyle);
      continue;
    }
    if (exactLocalAttr === "class") {
      el.removeAttributeNode(attr);
      if (!isRoot) {
        const safeClasses = rawValue
          .split(/\s+/)
          .filter((token) => SAFE_CHILD_CLASS_RE.test(token));
        if (safeClasses.length > 0) el.setAttribute("class", safeClasses.join(" "));
      }
      continue;
    }
    if (
      UNSAFE_CSS_OR_ATTR_VALUE_RE.test(rawValue) ||
      ((exactLocalAttr === "fill" || exactLocalAttr === "stroke") &&
        !SAFE_PAINT_VALUE_RE.test(rawValue.trim()))
    ) {
      el.removeAttributeNode(attr);
      continue;
    }
    if (
      (exactLocalAttr === "fill" || exactLocalAttr === "stroke") &&
      rawValue.trim().toLowerCase() === "none"
    ) {
      el.setAttribute(exactLocalAttr, "none");
    }
  }

  if (local === "style") {
    el.textContent = scopeSvgStyleText(el.textContent ?? "");
  }

  return true;
}

/**
 * 使用 XML 解析器解析并清洗统计卡片 SVG：
 * - 显式检查 `<parsererror>`（含嵌套或命名空间形式）与 SVG 根节点命名空间；
 * - 剥除危险标签、事件属性、命名空间属性（`xml:base`/`xlink:href`）、CSS 转义 `url()`/`image-set()`、站点全局类名/ID 与全局 `@keyframes`；
 * - 根节点固定设置 `class="rc-card"` 并限定内部 `<style>` 作用域。
 */
export function parseAndSanitizeCardSvg(raw: string): SVGSVGElement | null {
  if (!raw || !raw.trim()) return null;
  const doc = new DOMParser().parseFromString(raw, "image/svg+xml");
  if (
    doc.querySelector("parsererror") ||
    doc.getElementsByTagName("parsererror").length > 0 ||
    doc.getElementsByTagNameNS("*", "parsererror").length > 0
  ) {
    return null;
  }

  const root = doc.documentElement;
  if (!root || root.namespaceURI !== SVG_NS || root.localName !== "svg") {
    return null;
  }

  if (!sanitizeSvgTree(root, true)) {
    return null;
  }

  root.setAttribute("class", CARD_SCOPE_CLASS);
  root.setAttribute("aria-hidden", "true");
  root.setAttribute("focusable", "false");

  return root as unknown as SVGSVGElement;
}
