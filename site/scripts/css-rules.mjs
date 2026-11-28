import { readdirSync } from "node:fs";
import { resolve } from "node:path";

/** 合法的通道颜色函数调用：仅允许 rgb(var(--x-rgb)) 或 rgba(var(--x-rgb), alpha)，禁止在 var() 内塞字面量回退 */
export const VALID_TOKEN_RGB_CALL_RE =
  /^rgba?\(\s*var\(--[a-z0-9-]+-rgb\)\s*(?:,\s*(?:0|1|0?\.\d+|1\.0+)\s*)?\)$/i;

/** 所有 CSS 颜色函数名（含 Color 4 的 hwb / lab / lch / oklch / oklab / color / color-mix） */
export const ALL_COLOR_FN_RE =
  /\b(?:rgba?|hsla?|hwb|lab|lch|oklch|oklab|color|color-mix)\s*\(/gi;

/** W3C CSS Color Module Level 4 全部 148 个标准命名颜色关键字（不含 transparent / currentColor / inherit / none） */
const CSS_NAMED_COLORS = [
  "aliceblue",
  "antiquewhite",
  "aqua",
  "aquamarine",
  "azure",
  "beige",
  "bisque",
  "black",
  "blanchedalmond",
  "blue",
  "blueviolet",
  "brown",
  "burlywood",
  "cadetblue",
  "chartreuse",
  "chocolate",
  "coral",
  "cornflowerblue",
  "cornsilk",
  "crimson",
  "cyan",
  "darkblue",
  "darkcyan",
  "darkgoldenrod",
  "darkgray",
  "darkgreen",
  "darkgrey",
  "darkkhaki",
  "darkmagenta",
  "darkolivegreen",
  "darkorange",
  "darkorchid",
  "darkred",
  "darksalmon",
  "darkseagreen",
  "darkslateblue",
  "darkslategray",
  "darkslategrey",
  "darkturquoise",
  "darkviolet",
  "deeppink",
  "deepskyblue",
  "dimgray",
  "dimgrey",
  "dodgerblue",
  "firebrick",
  "floralwhite",
  "forestgreen",
  "fuchsia",
  "gainsboro",
  "ghostwhite",
  "gold",
  "goldenrod",
  "gray",
  "green",
  "greenyellow",
  "grey",
  "honeydew",
  "hotpink",
  "indianred",
  "indigo",
  "ivory",
  "khaki",
  "lavender",
  "lavenderblush",
  "lawngreen",
  "lemonchiffon",
  "lightblue",
  "lightcoral",
  "lightcyan",
  "lightgoldenrodyellow",
  "lightgray",
  "lightgreen",
  "lightgrey",
  "lightpink",
  "lightsalmon",
  "lightseagreen",
  "lightskyblue",
  "lightslategray",
  "lightslategrey",
  "lightsteelblue",
  "lightyellow",
  "lime",
  "limegreen",
  "linen",
  "magenta",
  "maroon",
  "mediumaquamarine",
  "mediumblue",
  "mediumorchid",
  "mediumpurple",
  "mediumseagreen",
  "mediumslateblue",
  "mediumspringgreen",
  "mediumturquoise",
  "mediumvioletred",
  "midnightblue",
  "mintcream",
  "mistyrose",
  "moccasin",
  "navajowhite",
  "navy",
  "oldlace",
  "olive",
  "olivedrab",
  "orange",
  "orangered",
  "orchid",
  "palegoldenrod",
  "palegreen",
  "paleturquoise",
  "palevioletred",
  "papayawhip",
  "peachpuff",
  "peru",
  "pink",
  "plum",
  "powderblue",
  "purple",
  "rebeccapurple",
  "red",
  "rosybrown",
  "royalblue",
  "saddlebrown",
  "salmon",
  "sandybrown",
  "seagreen",
  "seashell",
  "sienna",
  "silver",
  "skyblue",
  "slateblue",
  "slategray",
  "slategrey",
  "snow",
  "springgreen",
  "steelblue",
  "tan",
  "teal",
  "thistle",
  "tomato",
  "turquoise",
  "violet",
  "wheat",
  "white",
  "whitesmoke",
  "yellow",
  "yellowgreen",
];

export const NAMED_COLOR_RE = new RegExp(
  `(?:^|[\\s,(/:])(${CSS_NAMED_COLORS.join("|")})(?=$|[\\s,!;)\\n])`,
  "gi",
);

export function collectFiles(dir, predicate) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, predicate));
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

/** 剥离 CSS 注释并保留原换行符，确保报错行号与源文件完全一致 */
export function stripCssCommentsPreservingLines(css) {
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

/** 剥离字符串字面量（如 font-family: "Segoe UI" 或 url("data:...")），避免干扰颜色字面量扫描 */
export function stripQuotedStrings(value) {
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

export function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

export function lineNumberAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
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
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0) {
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
    const trimmed = raw.trim();
    if (!trimmed) return;
    const unquoted = stripQuotedStrings(raw);
    if (unquoted.includes("{") || unquoted.includes("}")) {
      const line = lineNumberAt(lineStarts, bodyOffset + segStart);
      throw new Error(
        `${file}:${line} (${selector}) 出现未预期的嵌套块，请改为扁平选择器规则以保证颜色门禁完整扫描`,
      );
    }
    const colonIdx = raw.indexOf(":");
    if (colonIdx === -1) return;
    const prop = raw.slice(0, colonIdx).trim();
    const valueSlice = raw.slice(colonIdx + 1);
    const leadingWs = valueSlice.length - valueSlice.trimStart().length;
    const valueOffset = bodyOffset + segStart + colonIdx + 1 + leadingWs;
    const value = valueSlice.trim();
    decls.push({
      file,
      line: lineNumberAt(lineStarts, valueOffset),
      selector,
      atRule,
      prop,
      value,
    });
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === ";" && parenDepth === 0) {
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
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
      }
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
        declarations: parseDeclarations(
          inner,
          innerOffset,
          file,
          prelude,
          atRule,
          lineStarts,
        ),
      });
    }
    i = j;
  }
  return rules;
}

/** 提取括号匹配的完整函数调用（如 `rgba(255, 255, 255, 0.2)` 或 `rgb(var(--x-rgb))`） */
export function extractFunctionCalls(value, fnRegex) {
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

export function findColorLiteralsInValue(rawValue) {
  const unquoted = stripQuotedStrings(rawValue);
  const literals = [];

  for (const m of unquoted.matchAll(/#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])/g)) {
    literals.push(m[0]);
  }

  for (const call of extractFunctionCalls(unquoted, ALL_COLOR_FN_RE)) {
    if (!VALID_TOKEN_RGB_CALL_RE.test(call)) {
      literals.push(call);
    }
  }

  for (const m of unquoted.matchAll(NAMED_COLOR_RE)) {
    literals.push(m[1]);
  }

  return literals;
}

export function isNeutralWhiteLiteral(literal) {
  const norm = literal.trim().toLowerCase().replace(/\s+/g, "");
  if (norm === "#fff" || norm === "#ffffff" || norm === "white") return true;
  if (norm === "rgb(255,255,255)") return true;
  return /^rgba\(255,255,255,(?:0|1|0?\.\d+|1\.0+)\)$/.test(norm);
}

export function isNeutralWhiteOrBlackLiteral(literal) {
  if (isNeutralWhiteLiteral(literal)) return true;
  const norm = literal.trim().toLowerCase().replace(/\s+/g, "");
  if (norm === "#000" || norm === "#000000" || norm === "black") return true;
  if (norm === "rgb(0,0,0)") return true;
  return /^rgba\(0,0,0,(?:0|1|0?\.\d+|1\.0+)\)$/.test(norm);
}
