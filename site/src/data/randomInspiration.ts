/**
 * 零硬编码曲风/模板、零题材审查设限的开放世界随机灵感拉取与纯技术拼装模块。
 * 首屏零外部请求；仅在用户主动触发抽卡时，以密码学随机洗牌直连五路公开 CORS 随机源。
 */

export const SUNO_SIMPLE_MAX_CHARS = 500;
export const AUTO_COMPOSE_TARGET_CHARS = 460;
export const MIN_SPARK_KEEP_CHARS = 120;
export const MAX_CUSTOM_TAG_CHARS = 32;
export const MAX_CUSTOM_TAGS_POOL = 200;
export const MAX_RECORD_TAGS = 64;
export const MAX_PROMPT_SAVE_CHARS = 4_000;
export const MAX_SPARK_SAVE_CHARS = 4_000;
export const MAX_SOURCE_LABEL_CHARS = 64;
export const MAX_SOURCE_DETAIL_CHARS = 240;
export const MAX_SOURCE_URL_CHARS = 512;
export const SEEN_RING_CAPACITY = 32;
export const DEGRADED_SOURCE_COOLDOWN_MS = 60_000;

export const PRESET_VOCAL_TAGS = ["中文", "英文", "纯音乐"] as const;
export const PRESET_MOOD_TAGS = [
  "欢快",
  "松弛",
  "叙事",
  "律动",
  "复古",
  "空灵",
  "热血",
] as const;

export type InspirationSourceId =
  | "jinrishici"
  | "hitokoto"
  | "poetrydb"
  | "zhwiki"
  | "enwiki";

export interface InspirationSourceMeta {
  readonly sourceId: InspirationSourceId;
  readonly sourceLabel: string;
  readonly detail?: string;
  readonly url?: string;
}

export interface NormalizedSparkSourceMeta {
  readonly sourceId: InspirationSourceId;
  readonly sourceLabel: string;
  readonly detail: string;
  readonly url: string;
}

export interface OpenWorldSpark {
  readonly id: string;
  readonly text: string;
  readonly sourceMeta: InspirationSourceMeta;
}

export interface InspirationSessionState {
  readonly seenKeys: string[];
  readonly degradedSourceIds: Set<InspirationSourceId>;
  readonly degradedAtMs: Map<InspirationSourceId, number>;
}

export function createInspirationSessionState(): InspirationSessionState {
  return {
    seenKeys: [],
    degradedSourceIds: new Set<InspirationSourceId>(),
    degradedAtMs: new Map<InspirationSourceId, number>(),
  };
}

export class AllInspirationSourcesFailedError extends Error {
  constructor(
    message = "当前无法连接开放世界随机源，请检查网络后重试，或直接在下方文本框自由编写。",
  ) {
    super(message);
    this.name = "AllInspirationSourcesFailedError";
  }
}

class SourceTimeoutError extends Error {
  readonly sourceId: InspirationSourceId;

  constructor(sourceId: InspirationSourceId) {
    super(`Source ${sourceId} timed out`);
    this.name = "SourceTimeoutError";
    this.sourceId = sourceId;
  }
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

/**
 * 基于 `crypto.getRandomValues` 的无模偏差（rejection sampling）随机整数 `[0, maxExclusive)`。
 * 支持单测注入 `[0, 1)` 范围确定性 `rng`。
 */
export function cryptoRandomInt(
  maxExclusive: number,
  rng?: () => number,
): number {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 1) {
    return 0;
  }
  if (rng) {
    const sample = rng();
    const clamped =
      Number.isFinite(sample) && sample >= 0
        ? Math.min(sample, 0.999999999999)
        : 0;
    return Math.floor(clamped * maxExclusive);
  }
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    const range = 0x1_0000_0000;
    const limit = range - (range % maxExclusive);
    const buf = new Uint32Array(1);
    let val = 0;
    do {
      crypto.getRandomValues(buf);
      val = buf[0];
    } while (val >= limit);
    return val % maxExclusive;
  }
  return Math.floor(Math.random() * maxExclusive);
}

export function cryptoShuffle<T>(
  items: readonly T[],
  rng?: () => number,
): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = cryptoRandomInt(i + 1, rng);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

const BASIC_HTML_ENTITIES: Readonly<Record<string, string>> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&lt;": "<",
  "&gt;": ">",
};

/**
 * 纯技术层文本清洗（不做题材审查或词汇阉割）：
 * 1. 剥离 HTML 标签为空格并还原基础实体；
 * 2. 先将 `\t`、`\r`、`\n` 等空白类控制字符替换为空格，防止跨行英文单词粘连；
 * 3. 再移除其余不可见控制字符、裸 URL 与维基数字脚注 `[1]`；
 * 4. 折叠连续空白为单空格并裁剪首尾。
 */
export function cleanOpenWorldText(raw: string): string {
  if (typeof raw !== "string" || !raw) {
    return "";
  }
  return raw
    .replace(/<[^>]*>/g, " ")
    .replace(
      /&(?:nbsp|amp|quot|#39|apos|lt|gt);/gi,
      (entity) => BASIC_HTML_ENTITIES[entity.toLowerCase()] ?? " ",
    )
    .replace(/[\t\r\n\v\f\u0085\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f]+/g, "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\[\d+\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PRESET_TAG_SET: ReadonlySet<string> = new Set([
  ...PRESET_VOCAL_TAGS,
  ...PRESET_MOOD_TAGS,
]);

export function isPresetInspirationTag(tag: string): boolean {
  return PRESET_TAG_SET.has(tag);
}

const DEFAULT_SOURCE_LABELS_BY_ID: Readonly<
  Record<InspirationSourceId, string>
> = {
  jinrishici: "今日诗词",
  hitokoto: "一言",
  poetrydb: "PoetryDB",
  zhwiki: "中文维基百科",
  enwiki: "英文维基百科",
};

export function isValidInspirationSourceId(
  value: unknown,
): value is InspirationSourceId {
  return (
    value === "jinrishici" ||
    value === "hitokoto" ||
    value === "poetrydb" ||
    value === "zhwiki" ||
    value === "enwiki"
  );
}

export function stripLoneSurrogates(value: string): string {
  if (typeof value !== "string" || !value) {
    return "";
  }
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const cu = value.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i += 1;
      }
    } else if (cu < 0xdc00 || cu > 0xdfff) {
      out += value[i];
    }
  }
  return out;
}

const TAG_WS_PATTERN =
  "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff";
const TAG_WS_OR_ANGLE_RE = new RegExp(`[<>${TAG_WS_PATTERN}]+`, "g");
const C0_C1_CONTROL_RE = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]+/g;
const MULTI_ASCII_SPACE_RE = / +/g;
const TAG_EDGE_PATTERN = `,\\uff0c\\u3001;\\uff1b:\\uff1a\\u2014\\u2013${TAG_WS_PATTERN}\\-`;
const TAG_EDGE_STRIP_RE = new RegExp(
  `^[${TAG_EDGE_PATTERN}]+|[${TAG_EDGE_PATTERN}]+$`,
  "g",
);

export const WIKIPEDIA_URL_RE =
  /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*wikipedia\.org\/[A-Za-z0-9%._~:/?#[\]@!$&'()*+,;=\-]*$/i;

export function normalizeWikipediaUrl(
  sourceId: string,
  rawUrl: unknown,
): string {
  if (
    (sourceId !== "zhwiki" && sourceId !== "enwiki") ||
    typeof rawUrl !== "string"
  ) {
    return "";
  }
  const cleaned = stripLoneSurrogates(rawUrl).trim();
  if (!cleaned || Array.from(cleaned).length > MAX_SOURCE_URL_CHARS) {
    return "";
  }
  return WIKIPEDIA_URL_RE.test(cleaned) ? cleaned : "";
}

/**
 * 与后端 `creation.random_sparks.sanitize_tag_text` 100% 同构且数学幂等的 6 步显式码点标签清洗（零 `\s` 分歧）。
 */
export function sanitizeTagText(raw: string): string {
  if (typeof raw !== "string" || !raw) {
    return "";
  }
  let s = stripLoneSurrogates(raw);
  s = s.replace(TAG_WS_OR_ANGLE_RE, " ");
  s = s.replace(C0_C1_CONTROL_RE, "");
  s = s.replace(MULTI_ASCII_SPACE_RE, " ");
  s = s.replace(TAG_EDGE_STRIP_RE, "");
  if (!s) {
    return "";
  }
  const cps = Array.from(s);
  if (cps.length > MAX_CUSTOM_TAG_CHARS) {
    s = cps.slice(0, MAX_CUSTOM_TAG_CHARS).join("");
  }
  return s.replace(TAG_EDGE_STRIP_RE, "");
}

export function normalizeMultilineSparkText(raw: string): string {
  const clean = stripLoneSurrogates(raw)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u2028\u2029]/g, "\n");
  let out = "";
  for (const ch of clean) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      ch === "\n" ||
      ch === "\t" ||
      (cp >= 0x20 && !(cp >= 0x7f && cp <= 0x9f))
    ) {
      out += ch;
    }
  }
  return out;
}

export function normalizeSourceMetaForSave(
  raw: InspirationSourceMeta | NormalizedSparkSourceMeta | null | undefined,
): NormalizedSparkSourceMeta | null {
  if (!raw || !isValidInspirationSourceId(raw.sourceId)) {
    return null;
  }
  const sourceId = raw.sourceId;
  const rawLbl =
    typeof raw.sourceLabel === "string"
      ? normalizeMultilineSparkText(raw.sourceLabel).replace(/\n/g, " ").trim()
      : "";
  const sourceLabel =
    Array.from(rawLbl).slice(0, MAX_SOURCE_LABEL_CHARS).join("").trim() ||
    DEFAULT_SOURCE_LABELS_BY_ID[sourceId];
  const rawDet =
    typeof raw.detail === "string"
      ? normalizeMultilineSparkText(raw.detail).replace(/\n/g, " ").trim()
      : "";
  const detail = Array.from(rawDet)
    .slice(0, MAX_SOURCE_DETAIL_CHARS)
    .join("")
    .trim();
  const url = normalizeWikipediaUrl(sourceId, raw.url ?? "");
  return {
    sourceId,
    sourceLabel,
    detail,
    url,
  };
}

export interface NormalizedSparkRecordFields {
  readonly promptText: string;
  readonly sparkText: string;
  readonly isVerbatim: boolean;
  readonly tags: string[];
  readonly sourceMeta: NormalizedSparkSourceMeta | null;
}

export function normalizeSparkRecordFields(input: {
  readonly promptText: string;
  readonly sparkText: string;
  readonly isVerbatim: boolean;
  readonly tags: readonly string[];
  readonly sourceMeta:
    | InspirationSourceMeta
    | NormalizedSparkSourceMeta
    | null
    | undefined;
}): NormalizedSparkRecordFields {
  const promptText = normalizeMultilineSparkText(input.promptText).trim();
  const rawSpark = normalizeMultilineSparkText(input.sparkText).trim();
  const sparkCps = Array.from(rawSpark);
  const sparkText =
    sparkCps.length > MAX_SPARK_SAVE_CHARS
      ? sparkCps.slice(0, MAX_SPARK_SAVE_CHARS).join("").trimEnd()
      : rawSpark;

  const tags: string[] = [];
  const seen = new Set<string>();
  for (const rawTag of input.tags) {
    if (tags.length >= MAX_RECORD_TAGS) break;
    const ct = sanitizeTagText(rawTag);
    if (ct && !seen.has(ct)) {
      seen.add(ct);
      tags.push(ct);
    }
  }

  return {
    promptText,
    sparkText,
    isVerbatim: Boolean(input.isVerbatim),
    tags,
    sourceMeta: normalizeSourceMetaForSave(input.sourceMeta),
  };
}

export function computeSparkRecordFingerprint(
  fields: NormalizedSparkRecordFields,
): string {
  return JSON.stringify({
    promptText: fields.promptText,
    sparkText: fields.sparkText,
    isVerbatim: fields.isVerbatim,
    tags: fields.tags,
    sourceMeta: fields.sourceMeta,
  });
}

let fallbackEntrySeq = 0;

export function generateSparkEntryKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let hex = "";
    for (const b of bytes) {
      hex += b.toString(16).padStart(2, "0");
    }
    return `spark_${hex}`;
  }
  fallbackEntrySeq += 1;
  return `spark_${Date.now().toString(16)}_${fallbackEntrySeq.toString(16)}_${Math.random().toString(16).slice(2, 12)}`;
}

export function upsertCustomTagPool(
  pool: readonly string[],
  rawInput: string,
): {
  readonly pool: string[];
  readonly tag: string;
  readonly added: boolean;
  readonly limitReached: boolean;
} {
  const tag = sanitizeTagText(rawInput);
  if (!tag) {
    return { pool: [...pool], tag: "", added: false, limitReached: false };
  }
  if (isPresetInspirationTag(tag) || pool.includes(tag)) {
    return { pool: [...pool], tag, added: false, limitReached: false };
  }
  if (pool.length >= MAX_CUSTOM_TAGS_POOL) {
    return { pool: [...pool], tag, added: false, limitReached: true };
  }
  return { pool: [...pool, tag], tag, added: true, limitReached: false };
}

export function removeCustomTagFromPool(
  pool: readonly string[],
  targetTag: string,
): string[] {
  const cleaned = sanitizeTagText(targetTag);
  return pool.filter(
    (item) => item !== targetTag && (cleaned === "" || item !== cleaned),
  );
}

function applyVocalMutualExclusion(
  tags: readonly string[],
  incomingTag: string,
): string[] {
  if (incomingTag === "纯音乐") {
    return tags.filter((t) => t !== "中文" && t !== "英文");
  }
  if (incomingTag === "中文" || incomingTag === "英文") {
    return tags.filter((t) => t !== "纯音乐");
  }
  return [...tags];
}

export function toggleInspirationTag(
  activeTags: readonly string[],
  rawTag: string,
): string[] {
  if (activeTags.includes(rawTag)) {
    return activeTags.filter((item) => item !== rawTag);
  }
  const tag = sanitizeTagText(rawTag);
  if (!tag) {
    return [...activeTags];
  }
  if (activeTags.includes(tag)) {
    return activeTags.filter((item) => item !== tag);
  }
  const compatible = applyVocalMutualExclusion(activeTags, tag);
  return [...compatible, tag];
}

export function addCustomInspirationTag(
  activeTags: readonly string[],
  rawInput: string,
): string[] {
  const tag = sanitizeTagText(rawInput);
  if (!tag) {
    return [...activeTags];
  }
  if (activeTags.includes(tag)) {
    return [...activeTags];
  }
  const compatible = applyVocalMutualExclusion(activeTags, tag);
  return [...compatible, tag];
}

const SENTENCE_END_RE = /^[。！？.!?;；]$/;
const CLAUSE_OR_SPACE_RE = /^[\s，,、:：—–-]$/;

/**
 * 按 Unicode 码点预算安全收束长文本，保证：
 * - 返回码点数恒 `<= budget`；
 * - 返回码点数恒 `>= Math.min(MIN_SPARK_KEEP_CHARS, budget, codePointLength(text))`，
 *   绝不因早期句号（如第 41 字句号）把长正文截短到 120 码点保底以下。
 */
export function fitTextToCodePointBudget(text: string, budget: number): string {
  if (budget <= 0 || !text) {
    return "";
  }
  const cps = Array.from(text);
  if (cps.length <= budget) {
    return text;
  }

  const minKeep = Math.min(MIN_SPARK_KEEP_CHARS, budget, cps.length);

  for (let i = budget - 1; i >= minKeep - 1; i -= 1) {
    if (SENTENCE_END_RE.test(cps[i])) {
      const candidate = cps
        .slice(0, i + 1)
        .join("")
        .trimEnd();
      if (codePointLength(candidate) >= minKeep) {
        return candidate;
      }
    }
  }

  for (let i = budget; i >= minKeep; i -= 1) {
    if (i < cps.length && CLAUSE_OR_SPACE_RE.test(cps[i])) {
      const candidate = cps
        .slice(0, i)
        .join("")
        .trimEnd();
      if (codePointLength(candidate) >= minKeep) {
        return candidate;
      }
    }
  }

  return cps.slice(0, budget).join("");
}

/**
 * 极简透明拼装 Suno Simple 提示词（零硬编码修饰词）：
 * - 正文为空时仅输出标签列表（无悬空 ` — `）；
 * - 标签为空时输出收束在 460 码点内的纯原生态灵感正文；
 * - 两者皆有：`sparkBudget = Math.max(120, 460 - prefixLen)`，永不产生负数 slice，
 *   超多自定义标签时完整保留用户全部标签与至少 `min(120, 原文码点数)` 的灵感正文。
 */
export function composeSunoSimplePrompt(
  sparkText: string,
  activeTags: readonly string[],
): string {
  const trimmedSpark = sparkText.trim();
  const cleanTags = activeTags.map((t) => t.trim()).filter(Boolean);

  if (!trimmedSpark) {
    return cleanTags.join(", ");
  }
  if (cleanTags.length === 0) {
    return fitTextToCodePointBudget(trimmedSpark, AUTO_COMPOSE_TARGET_CHARS);
  }

  const prefix = `${cleanTags.join(", ")} — `;
  const prefixLen = codePointLength(prefix);
  const sparkBudget = Math.max(
    MIN_SPARK_KEEP_CHARS,
    AUTO_COMPOSE_TARGET_CHARS - prefixLen,
  );
  return `${prefix}${fitTextToCodePointBudget(trimmedSpark, sparkBudget)}`;
}

/**
 * 面向用户手动编辑/手写后的「重新应用当前标签」拼装：
 * 100% 保留用户手写或微调后的完整正文（不做 460 码点自动裁剪，超 500 字符交由界面内联提醒）。
 */
export function composeVerbatimPrompt(
  bodyText: string,
  activeTags: readonly string[],
): string {
  const trimmedBody = bodyText.trim();
  const cleanTags = activeTags.map((t) => t.trim()).filter(Boolean);
  if (!trimmedBody) {
    return cleanTags.join(", ");
  }
  if (cleanTags.length === 0) {
    return trimmedBody;
  }
  return `${cleanTags.join(", ")} — ${trimmedBody}`;
}

export interface ExtractPromptBodyOptions {
  /** 上一次自动拼装时是否实际带了 ` — ` 分隔符（即当时存在非空正文且有激活标签）。 */
  readonly hadSeparator?: boolean;
  /** 上一次已知的正文快照（用于区分“正文恰好等于标签名”与“删掉正文只剩标签名”）。 */
  readonly previousBody?: string;
}

const INTER_TAG_SEP_RE = /^(?:(?:\s*[,，、;；])+\s*|\s+)/;
const LEADING_DANGLING_TAG_PUNCT_RE = /^(?:[,，、;；]\s*)+/;
const ORPHAN_SEPARATOR_PREFIX_RE = /^(?:[,，、;；]\s*)*[—–]+\s*/;

function matchTagPrefixChain(
  text: string,
  cleanPrevTags: readonly string[],
  hadSeparator: boolean,
): string | null {
  if (cleanPrevTags.length === 0) {
    return null;
  }
  // 无论上次是否带 ` — ` 分隔符，连接单词的单个英文连字符（如 Love-struck / Lo-fi / 8-bit）均不视作标签分隔符；
  // 同时容忍用户仅双击删掉标签文字后在标签链首、中、尾残留的逗号与空白（如 `中文,  — ` / `, 欢快 — ` / `中文, , 松弛 — `）。
  const sepRe = hadSeparator
    ? /^[\s,，、;；]*[—–]+\s*/
    : /^(?:[\s,，、;；]*[—–]+\s*|\s+-+\s*|\s*-{2,}\s*|-+(?:\s+|$)|(?:\s*[,，、;；:：])+\s*|\s+)/;

  const leadingPunct = LEADING_DANGLING_TAG_PUNCT_RE.exec(text);
  const remaining = [...cleanPrevTags].sort((a, b) => b.length - a.length);
  let pos = leadingPunct ? leadingPunct[0].length : 0;
  let matchedCount = 0;
  let lastValidBody: string | null = null;

  while (remaining.length > 0) {
    let stepPos = pos;
    if (matchedCount > 0) {
      const interMatch = INTER_TAG_SEP_RE.exec(text.slice(stepPos));
      if (!interMatch) {
        break;
      }
      stepPos += interMatch[0].length;
    }

    const tagIdx = remaining.findIndex((tag) => text.startsWith(tag, stepPos));
    if (tagIdx === -1) {
      break;
    }

    const matchedTag = remaining[tagIdx];
    remaining.splice(tagIdx, 1);
    pos = stepPos + matchedTag.length;
    matchedCount += 1;

    const rest = text.slice(pos);
    if (!rest) {
      lastValidBody = "";
      break;
    }
    const sepMatch = sepRe.exec(rest);
    if (sepMatch) {
      lastValidBody = rest.slice(sepMatch[0].length).trim();
    }
  }

  return lastValidBody;
}

/**
 * 从当前提示词文本框中剥离上一次已应用的标签前缀：
 * - 若上次拼装带了 ` — ` 分隔符（`hadSeparator === true`），识别开头由上次已应用标签（完整集合、任意非空子集或残留逗号）加 ` — ` 构成的前缀；
 *   若用户已手动删去整段 `标签 — ` 前缀（即便正文首词或全文恰好与旧标签同名并继续续写，如 `回声 — 山谷与海`），完整保留正文不误删；
 * - 若上次拼装仅有纯标签（`hadSeparator === false`），识别旧标签（或子集）及紧随显式分隔符，同时保护英文连字符合成词（如 `Lo-fi` / `8-bit`）。
 */
export function extractPromptBody(
  currentPrompt: string,
  previousAppliedTags: readonly string[],
  options: ExtractPromptBodyOptions = {},
): string {
  const trimmed = currentPrompt.trim();
  if (!trimmed) {
    return "";
  }
  const cleanPrevTags = Array.from(
    new Set(previousAppliedTags.map((t) => t.trim()).filter(Boolean)),
  );
  const prevBodyTrimmed = options.previousBody?.trim() ?? "";
  if (options.hadSeparator && prevBodyTrimmed) {
    if (trimmed === prevBodyTrimmed) {
      return prevBodyTrimmed;
    }
    if (
      cleanPrevTags.length > 0 &&
      trimmed.startsWith(prevBodyTrimmed) &&
      matchTagPrefixChain(prevBodyTrimmed, cleanPrevTags, true) !== null &&
      !/^[\s,，、;；]*[—–]+/.test(trimmed.slice(prevBodyTrimmed.length))
    ) {
      return trimmed;
    }
  }

  const stripped = matchTagPrefixChain(
    trimmed,
    cleanPrevTags,
    Boolean(options.hadSeparator),
  );
  if (stripped !== null) {
    return stripped;
  }

  if (
    options.hadSeparator &&
    cleanPrevTags.length > 0 &&
    !ORPHAN_SEPARATOR_PREFIX_RE.test(prevBodyTrimmed)
  ) {
    const orphanSep = ORPHAN_SEPARATOR_PREFIX_RE.exec(trimmed);
    if (orphanSep) {
      return trimmed.slice(orphanSep[0].length).trim();
    }
  }

  return trimmed;
}

interface OpenWorldSourceSpec {
  readonly id: InspirationSourceId;
  readonly label: string;
  readonly url: string;
  readonly timeoutMs: number;
  readonly parse: (
    payload: unknown,
    rng?: () => number,
  ) => { text: string; detail?: string; url?: string } | null;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function formatAttributionParts(
  first: unknown,
  second: unknown,
  wrapSecondInGuillemets = false,
): string | undefined {
  const a = typeof first === "string" ? cleanOpenWorldText(first) : "";
  const b = typeof second === "string" ? cleanOpenWorldText(second) : "";
  const formattedB = b
    ? wrapSecondInGuillemets && !b.startsWith("《")
      ? `《${b}》`
      : b
    : "";
  if (a && formattedB) {
    return `${a} ${formattedB}`;
  }
  return a || formattedB || undefined;
}

const PURE_STAGE_HEADER_RE =
  /^(?:ACT|SCENE|BOOK|CHAPTER|CANTO|PART|SONNET|PROLOGUE|EPILOGUE)\b[\s0-9IVXLCDM.:;-]*$/i;

function parseJinrishiciPayload(payload: unknown) {
  if (!isRecord(payload)) return null;
  const text =
    typeof payload.content === "string"
      ? cleanOpenWorldText(payload.content)
      : "";
  if (!text) return null;
  return {
    text,
    detail: formatAttributionParts(payload.author, payload.origin, true),
  };
}

function parseHitokotoPayload(payload: unknown) {
  if (!isRecord(payload)) return null;
  const text =
    typeof payload.hitokoto === "string"
      ? cleanOpenWorldText(payload.hitokoto)
      : "";
  if (!text) return null;
  return {
    text,
    detail: formatAttributionParts(payload.from_who, payload.from, true),
  };
}

function parsePoetryDbPayload(payload: unknown, rng?: () => number) {
  if (!Array.isArray(payload) || payload.length === 0) return null;
  const item = payload[cryptoRandomInt(payload.length, rng)];
  if (!isRecord(item) || !Array.isArray(item.lines)) return null;

  const usableLines = item.lines
    .filter((line): line is string => typeof line === "string")
    .map((line) => cleanOpenWorldText(line))
    .filter((line) => line.length > 0 && !PURE_STAGE_HEADER_RE.test(line));

  if (usableLines.length === 0) return null;

  const startIdx = cryptoRandomInt(usableLines.length, rng);
  const picked =
    startIdx + 1 < usableLines.length &&
    codePointLength(usableLines[startIdx]) < 72
      ? `${usableLines[startIdx]} / ${usableLines[startIdx + 1]}`
      : usableLines[startIdx];

  const author =
    typeof item.author === "string" ? cleanOpenWorldText(item.author) : "";
  const title =
    typeof item.title === "string" ? cleanOpenWorldText(item.title) : "";
  const detail =
    author && title ? `${author} · ${title}` : author || title || undefined;

  return { text: picked, detail };
}

function parseWikipediaSummaryPayload(payload: unknown) {
  if (!isRecord(payload)) return null;
  if (typeof payload.type === "string" && payload.type !== "standard") {
    return null;
  }
  const extract =
    typeof payload.extract === "string"
      ? cleanOpenWorldText(payload.extract)
      : "";
  if (!extract) return null;

  const title =
    typeof payload.title === "string" ? cleanOpenWorldText(payload.title) : "";

  let pageUrl: string | undefined;
  if (
    isRecord(payload.content_urls) &&
    isRecord(payload.content_urls.desktop) &&
    typeof payload.content_urls.desktop.page === "string"
  ) {
    const validUrl = normalizeWikipediaUrl(
      "enwiki",
      payload.content_urls.desktop.page,
    );
    if (validUrl) {
      pageUrl = validUrl;
    }
  }

  return {
    text: extract,
    detail: title || undefined,
    url: pageUrl,
  };
}

export const OPEN_WORLD_SOURCES: readonly OpenWorldSourceSpec[] = [
  {
    id: "jinrishici",
    label: "今日诗词",
    url: "https://v1.jinrishici.com/all.json",
    timeoutMs: 2200,
    parse: (payload) => parseJinrishiciPayload(payload),
  },
  {
    id: "hitokoto",
    label: "一言",
    url: "https://v1.hitokoto.cn/?encode=json",
    timeoutMs: 2200,
    parse: (payload) => parseHitokotoPayload(payload),
  },
  {
    id: "poetrydb",
    label: "PoetryDB",
    url: "https://poetrydb.org/random/1/title,author,lines.json",
    timeoutMs: 2500,
    parse: (payload, rng) => parsePoetryDbPayload(payload, rng),
  },
  {
    id: "zhwiki",
    label: "中文维基百科",
    url: "https://zh.wikipedia.org/api/rest_v1/page/random/summary",
    timeoutMs: 1800,
    parse: (payload) => parseWikipediaSummaryPayload(payload),
  },
  {
    id: "enwiki",
    label: "Wikipedia",
    url: "https://en.wikipedia.org/api/rest_v1/page/random/summary",
    timeoutMs: 1800,
    parse: (payload) => parseWikipediaSummaryPayload(payload),
  },
];

async function attemptSingleSource(
  source: OpenWorldSourceSpec,
  options: {
    drawSignal?: AbortSignal;
    fetchImpl: typeof fetch;
    rng?: () => number;
    timeoutOverrideMs?: number;
  },
): Promise<{ text: string; detail?: string; url?: string } | null> {
  const { drawSignal, fetchImpl, rng, timeoutOverrideMs } = options;
  if (drawSignal?.aborted) {
    throw createAbortError();
  }

  const sourceController = new AbortController();
  const timeoutMs = timeoutOverrideMs ?? source.timeoutMs;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let onExternalAbort: (() => void) | null = null;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timerId = setTimeout(() => {
      sourceController.abort();
      reject(new SourceTimeoutError(source.id));
    }, timeoutMs);
  });

  const externalAbortPromise = new Promise<never>((_resolve, reject) => {
    if (!drawSignal) return;
    if (drawSignal.aborted) {
      sourceController.abort();
      reject(createAbortError());
      return;
    }
    onExternalAbort = () => {
      sourceController.abort();
      reject(createAbortError());
    };
    drawSignal.addEventListener("abort", onExternalAbort, { once: true });
  });

  const requestPromise = (async () => {
    const response = await fetchImpl(source.url, {
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json" },
      signal: sourceController.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload: unknown = await response.json();
    return source.parse(payload, rng);
  })();

  try {
    return await Promise.race([
      requestPromise,
      timeoutPromise,
      externalAbortPromise,
    ]);
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    if (drawSignal && onExternalAbort) {
      drawSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

let sparkCounter = 0;

function nextSparkId(sourceId: InspirationSourceId): string {
  sparkCounter += 1;
  return `${sourceId}-${Date.now().toString(36)}-${sparkCounter.toString(36)}`;
}

export interface DrawOpenWorldOptions {
  readonly signal?: AbortSignal;
  readonly session?: InspirationSessionState;
  readonly fetchImpl?: typeof fetch;
  readonly rng?: () => number;
  readonly now?: () => number;
  readonly timeoutOverrideMs?: number;
  readonly sources?: readonly OpenWorldSourceSpec[];
}

function recordSeenKeyLru(seenKeys: string[], dedupeKey: string): void {
  const existingIdx = seenKeys.indexOf(dedupeKey);
  if (existingIdx >= 0) {
    seenKeys.splice(existingIdx, 1);
  }
  seenKeys.push(dedupeKey);
  while (seenKeys.length > SEEN_RING_CAPACITY) {
    seenKeys.shift();
  }
}

export function primeInspirationSeenKeys(
  session: InspirationSessionState,
  sparkTexts: readonly string[],
): void {
  for (let i = sparkTexts.length - 1; i >= 0; i -= 1) {
    const key = sparkTexts[i].trim().toLowerCase();
    if (key) {
      recordSeenKeyLru(session.seenKeys, key);
    }
  }
}

/**
 * 洗牌尝试开放世界随机源：
 * - 未超时降权的源优先随机洗牌尝试，已超时源排至队尾兜底（冷却到期或恢复成功自动移出降权集）；
 * - 外部 `signal.aborted` 立即抛出 `AbortError` 终止整个队列，绝不继续请求下一域名；
 * - 单源超时（含底层 Promise 忽略 AbortSignal 挂起场景）、网络/HTTP 失败或命中最近 32 条去重环时自动顺延下一源。
 */
export async function drawOpenWorldInspiration(
  options: DrawOpenWorldOptions = {},
): Promise<OpenWorldSpark> {
  const {
    signal,
    session = createInspirationSessionState(),
    fetchImpl = globalThis.fetch,
    rng,
    now = Date.now,
    timeoutOverrideMs,
    sources = OPEN_WORLD_SOURCES,
  } = options;

  if (signal?.aborted) {
    throw createAbortError();
  }
  if (typeof fetchImpl !== "function") {
    throw new AllInspirationSourcesFailedError();
  }

  const nowMs = now();
  for (const degradedId of Array.from(session.degradedSourceIds)) {
    const markedAt = session.degradedAtMs.get(degradedId);
    if (
      markedAt !== undefined &&
      nowMs - markedAt >= DEGRADED_SOURCE_COOLDOWN_MS
    ) {
      session.degradedSourceIds.delete(degradedId);
      session.degradedAtMs.delete(degradedId);
    }
  }

  const healthy = sources.filter((s) => !session.degradedSourceIds.has(s.id));
  const degraded = sources.filter((s) => session.degradedSourceIds.has(s.id));
  const ordered = [
    ...cryptoShuffle(healthy, rng),
    ...cryptoShuffle(degraded, rng),
  ];

  let duplicateFallback: OpenWorldSpark | null = null;

  for (const source of ordered) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    let parsed: { text: string; detail?: string; url?: string } | null = null;
    try {
      parsed = await attemptSingleSource(source, {
        drawSignal: signal,
        fetchImpl,
        rng,
        timeoutOverrideMs,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw createAbortError();
      }
      session.degradedSourceIds.add(source.id);
      session.degradedAtMs.set(source.id, now());
      void err;
      continue;
    }

    if (signal?.aborted) {
      throw createAbortError();
    }

    // HTTP 请求已正常响应，移出网络降权集
    session.degradedSourceIds.delete(source.id);
    session.degradedAtMs.delete(source.id);

    if (!parsed || !parsed.text) {
      continue;
    }

    const candidateSpark: OpenWorldSpark = {
      id: nextSparkId(source.id),
      text: parsed.text,
      sourceMeta: {
        sourceId: source.id,
        sourceLabel: source.label,
        detail: parsed.detail,
        url: parsed.url,
      },
    };

    const dedupeKey = parsed.text.toLowerCase();
    if (session.seenKeys.includes(dedupeKey)) {
      if (duplicateFallback === null) {
        duplicateFallback = candidateSpark;
      }
      continue;
    }

    recordSeenKeyLru(session.seenKeys, dedupeKey);
    return candidateSpark;
  }

  if (signal?.aborted) {
    throw createAbortError();
  }
  if (duplicateFallback !== null) {
    recordSeenKeyLru(session.seenKeys, duplicateFallback.text.toLowerCase());
    return duplicateFallback;
  }
  throw new AllInspirationSourcesFailedError();
}
