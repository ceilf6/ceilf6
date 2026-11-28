const SVG_NS = "http://www.w3.org/2000/svg";
const CARD_SCOPE_CLASS = "rc-card";
const CARD_SCOPE_SELECTOR = `.${CARD_SCOPE_CLASS}`;

const ALLOWED_SVG_ELEMENTS = new Set([
  "svg",
  "style",
  "g",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "path",
  "text",
  "tspan",
  "title",
  "desc",
]);

const FORBIDDEN_ATTR_NAMES = new Set(["href", "src", "formaction"]);
const UNSAFE_CSS_VALUE_RE = /(?:url\s*\(|expression\s*\(|javascript:|data:|@import)/i;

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

/**
 * 兜底收窄内联 SVG `<style>` 的选择器作用域，确保任何未限定选择器（如 `* { font-family: ... }`）
 * 都只作用在 `.rc-card` 内部，绝不污染整篇文档的继承样式。
 */
export function scopeSvgStyleText(cssText: string, scopeSelector = CARD_SCOPE_SELECTOR): string {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  let i = 0;

  while (i < stripped.length) {
    while (i < stripped.length && /\s/.test(stripped[i])) i += 1;
    if (i >= stripped.length) break;

    if (stripped[i] === "@") {
      // 丢弃 @import 等语句式规则；仅对安全的 @keyframes 原样保留，@media/@supports 递归限定内部规则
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
      const atHeader = stripped.slice(i, headerEnd).trim();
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
      if (UNSAFE_CSS_VALUE_RE.test(atHeader) || UNSAFE_CSS_VALUE_RE.test(inner)) continue;
      if (/^@(?:-[a-z]+-)?keyframes\b/i.test(atHeader)) {
        out.push(`${atHeader} { ${inner.trim()} }`);
      } else if (/^@(?:media|supports)\b/i.test(atHeader)) {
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

    if (!rawSelector || !rawBody || UNSAFE_CSS_VALUE_RE.test(rawSelector)) continue;
    const safeDecls = rawBody
      .split(";")
      .map((d) => d.trim())
      .filter((d) => d.includes(":") && !UNSAFE_CSS_VALUE_RE.test(d));
    if (safeDecls.length === 0) continue;

    const scopedBranches = splitSelectorList(rawSelector).map((sel) => {
      if (sel === "*") return `${scopeSelector} *`;
      if (sel === "svg" || sel === ":root") return scopeSelector;
      if (
        sel === scopeSelector ||
        (sel.startsWith(scopeSelector) && /[\s>+~.:[#]/.test(sel[scopeSelector.length] ?? ""))
      ) {
        return sel;
      }
      return `${scopeSelector} ${sel}`;
    });
    if (scopedBranches.length > 0) {
      out.push(`${scopedBranches.join(", ")} { ${safeDecls.join("; ")}; }`);
    }
  }

  return out.join(" ");
}

function sanitizeInlineStyle(styleValue: string): string {
  const clean = styleValue.replace(/\/\*[\s\S]*?\*\//g, "");
  const kept = clean
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.includes(":") && !UNSAFE_CSS_VALUE_RE.test(part));
  return kept.length > 0 ? `${kept.join("; ")};` : "";
}

function sanitizeSvgTree(el: Element): boolean {
  const local = el.localName.toLowerCase();
  if (el.namespaceURI !== SVG_NS || !ALLOWED_SVG_ELEMENTS.has(local)) {
    return false;
  }

  for (const child of Array.from(el.children)) {
    if (!sanitizeSvgTree(child)) {
      child.remove();
    }
  }

  for (const attr of Array.from(el.attributes)) {
    const fullName = attr.name.toLowerCase();
    const localAttr = attr.localName.toLowerCase();
    if (
      fullName.startsWith("on") ||
      localAttr.startsWith("on") ||
      FORBIDDEN_ATTR_NAMES.has(fullName) ||
      FORBIDDEN_ATTR_NAMES.has(localAttr)
    ) {
      el.removeAttributeNode(attr);
      continue;
    }
    if (localAttr === "style") {
      const safeStyle = sanitizeInlineStyle(attr.value);
      if (safeStyle) el.setAttribute("style", safeStyle);
      else el.removeAttributeNode(attr);
      continue;
    }
    if (UNSAFE_CSS_VALUE_RE.test(attr.value)) {
      el.removeAttributeNode(attr);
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
 * - 剥除 `<script>`、`<foreignObject>`、`on*` 事件属性与外部引用；
 * - 兜底给根节点补 `.rc-card` 并限定内部 `<style>` 作用域。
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

  if (!sanitizeSvgTree(root)) {
    return null;
  }

  const classes = (root.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  if (!classes.includes(CARD_SCOPE_CLASS)) {
    classes.unshift(CARD_SCOPE_CLASS);
  }
  root.setAttribute("class", classes.join(" "));
  root.setAttribute("aria-hidden", "true");
  root.setAttribute("focusable", "false");

  return root as unknown as SVGSVGElement;
}
