export type TokenSigUnit = "en" | "zh";

export interface TokenSigTotals {
  todayDate: string;
  all: number;
  today: number;
  week: number;
  month: number;
  byTool: Record<string, number>;
  deviceCount: number;
}

export interface TokenSigDevice {
  deviceId: string;
  deviceName: string;
  todayTokens: number;
  monthTokens: number;
  allTokens: number;
  byTool: Record<string, number>;
  collectedAtMs: number;
  updatedAt: string;
}

export interface TokenSigProfile {
  publicId: string;
  signatureUrl: string;
  writeTokenPrefix: string;
  template: string;
  unit: TokenSigUnit;
  iconKey: string;
  redirectUrl: string;
  isSuspended: boolean;
  previewText: string;
  totals: TokenSigTotals;
  deviceCount: number;
  maxDevices: number;
  updatedAt: string;
}

export interface TokenSigMeResponse {
  profile: TokenSigProfile | null;
  devices: TokenSigDevice[];
}

export interface TokenSigInitResponse {
  profile: TokenSigProfile;
  devices: TokenSigDevice[];
  writeToken: string;
}

export interface TokenSigRotateResponse {
  profile: TokenSigProfile;
  writeToken: string;
}

export interface UpdateTokenSigInput {
  template: string;
  unit: TokenSigUnit;
  iconKey: string;
  redirectUrl: string;
}

export interface TemplateVariableOption {
  token: string;
  label: string;
  title?: string;
  insertToken?: (now?: Date) => string;
}

export interface TemplatePreset {
  label: string;
  template: string;
}

export const DEFAULT_TEMPLATE = "总计 tokens: {all} · 今日 {today}";
export const DEFAULT_REDIRECT_URL = "https://www.wangjinghong.com/workshop/tokensig";
export const DEFAULT_PREVIEW_ICON_KEY =
  "img_v3_02e1_cf42a888-b257-4f5a-9ad7-22317623e75g";
export const MAX_TEMPLATE_LENGTH = 200;
export const ICON_KEY_RE = /^img_[A-Za-z0-9_-]{8,100}$/;

export const TOKENSIG_REPO_URL = "https://github.com/ceilf6/tokenSig";
export const TOKENSIG_SERVER_ORIGIN = "https://www.wangjinghong.com";
export const TOKENSIG_CALLBACK_URL =
  "https://www.wangjinghong.com/api/tokensig/feishu/callback/";
export const TOKENSIG_PREVIEW_RULE =
  "https://www.wangjinghong.com/api/tokensig/u/*";

export const SAMPLE_TOTALS: Readonly<TokenSigTotals> = {
  todayDate: "2026-12-08",
  all: 2_521_000_000,
  today: 48_600_000,
  week: 312_400_000,
  month: 985_200_000,
  byTool: {
    "Claude Code": 1_620_000_000,
    "Codex CLI": 901_000_000,
  },
  deviceCount: 2,
};

export const TEMPLATE_VARIABLES: readonly TemplateVariableOption[] = [
  { token: "{all}", label: "累计" },
  { token: "{today}", label: "今日" },
  { token: "{month}", label: "本月" },
  { token: "{week}", label: "7天" },
  { token: "{tools}", label: "工具" },
  { token: "{updated}", label: "时间" },
  {
    token: "{day:YYYY-MM-DD}",
    label: "第N天",
    title: "含起始日第 N 天（起始日当天为 1，按上海时区每日递增）",
    insertToken: (now) => `{day:${formatShanghaiDate(now)}}`,
  },
  {
    token: "{days:YYYY-MM-DD}",
    label: "已过天",
    title: "距起始日已过整天数（起始日当天为 0，按上海时区计算）",
    insertToken: (now) => `{days:${formatShanghaiDate(now)}}`,
  },
  {
    token: "{until:YYYY-MM-DD}",
    label: "倒计时",
    title: "距目标日期剩余天数（目标日当天及之后为 0，按上海时区计算）",
    insertToken: (now) => `{until:${formatShanghaiDate(now)}}`,
  },
];

export const TEMPLATE_PRESETS: readonly TemplatePreset[] = [
  {
    label: "总计 + 今日",
    template: "总计 tokens: {all} · 今日 {today}",
  },
  {
    label: "极简总计",
    template: "总计 tokens: {all}",
  },
  {
    label: "今日 + 累计",
    template: "⚡ 今日 {today} · 累计 {all}",
  },
  {
    label: "烧 Token 风",
    template: "🔥 今日已烧 {today} · 本月 {month}",
  },
  {
    label: "多工具晒单",
    template: "🤖 {tools} · 今日 {today}",
  },
  {
    label: "打卡第N天 + 累计",
    template: "tokens: {all} · 打卡第 {day:2026-01-01} 天",
  },
  {
    label: "带更新时间",
    template: "⚡ 今日 {today} · 累计 {all} ({updated})",
  },
];

const FEISHU_DOC_SUFFIXES = [".feishu.cn", ".larkoffice.com", ".larksuite.com"];
const FEISHU_BLOCKED_SUBDOMAINS = ["applink.", "open."];
const FEISHU_DOC_PREFIXES = ["/wiki/", "/docx/", "/doc/", "/docs/", "/base/", "/sheets/"];
const ALLOWED_EXACT_HOSTS = new Set(["wangjinghong.com", "www.wangjinghong.com", "github.com"]);

export class TokenSigApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    status: number,
    code = "unknown_error",
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "TokenSigApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** 仅 503、显式 service_unavailable 或非业务 JSON 的 404（后端路由尚未部署）视为服务不可用。 */
export function isServiceUnavailableError(error: unknown): boolean {
  if (!(error instanceof TokenSigApiError)) return false;
  if (error.status === 503 || error.code === "service_unavailable") return true;
  return error.status === 404 && error.code === "http_404";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatHalfEvenScaled(
  n: number,
  divisor: number,
  decimals: number,
): string {
  const factor = 10 ** decimals;
  const scaledNum = BigInt(n) * BigInt(factor);
  const den = BigInt(divisor);
  let q = scaledNum / den;
  const rem = scaledNum % den;
  const twiceRem = rem * 2n;
  if (twiceRem > den || (twiceRem === den && q % 2n === 1n)) {
    q += 1n;
  }
  if (decimals === 0) return q.toString();
  const raw = q.toString().padStart(decimals + 1, "0");
  const intPart = raw.slice(0, -decimals);
  const fracPart = raw.slice(-decimals).replace(/0+$/, "");
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

/** 与服务端 tokensig/services.py 及 Python 定点舍入（round half to even）保持逐项一致。 */
export function formatTokens(count: number, unit: TokenSigUnit = "en"): string {
  const n = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (unit === "zh") {
    if (n >= 100_000_000) {
      const decimals = n >= 10_000_000_000 ? 1 : 2;
      return `${formatHalfEvenScaled(n, 100_000_000, decimals)}亿`;
    }
    if (n >= 10_000) {
      const decimals = n >= 1_000_000 ? 0 : 1;
      return `${formatHalfEvenScaled(n, 10_000, decimals)}万`;
    }
    return String(n);
  }
  if (n >= 1_000_000_000) {
    return `${formatHalfEvenScaled(n, 1_000_000_000, 2)}B`;
  }
  if (n >= 1_000_000) {
    const decimals = n >= 100_000_000 ? 0 : n >= 10_000_000 ? 1 : 2;
    return `${formatHalfEvenScaled(n, 1_000_000, decimals)}M`;
  }
  if (n >= 1_000) {
    const decimals = n >= 100_000 ? 0 : 1;
    return `${formatHalfEvenScaled(n, 1_000, decimals)}K`;
  }
  return String(n);
}

const MIN_PLACEHOLDER_YEAR = 1900;
const MAX_PLACEHOLDER_YEAR = 2100;
const MS_PER_DAY = 86_400_000;
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
const PLACEHOLDER_PATTERN =
  /\{\s*([a-z0-9_]+)(?:\s*:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}))?\s*\}/gi;

function getShanghaiDateParts(now: Date = new Date()): [number, number, number] {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const year = Number(parts.find((p) => p.type === "year")?.value);
    const month = Number(parts.find((p) => p.type === "month")?.value);
    const day = Number(parts.find((p) => p.type === "day")?.value);
    if (Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)) {
      return [year, month, day];
    }
  } catch {
    // 某些精简运行环境缺少 IANA 时区数据时退回到 UTC+8 固定偏移（上海无夏令时）
  }
  const shifted = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  return [
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
  ];
}

export function formatShanghaiDate(now: Date = new Date()): string {
  const [year, month, day] = getShanghaiDateParts(now);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** 返回距离下一个 Asia/Shanghai 零点（外加 50ms 缓冲避免提前触发）的毫秒数。 */
export function msUntilNextShanghaiMidnight(now: Date = new Date()): number {
  const [year, month, day] = getShanghaiDateParts(now);
  const nextMidnightUtcMs = Date.UTC(year, month - 1, day + 1) - SHANGHAI_OFFSET_MS;
  return Math.max(50, nextMidnightUtcMs - now.getTime() + 50);
}

function parsePlaceholderDateDayIndex(rawDate: string): number | null {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(rawDate);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_PLACEHOLDER_YEAR || year > MAX_PLACEHOLDER_YEAR) {
    return null;
  }
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(utcMs / MS_PER_DAY);
}

function resolveDatePlaceholder(
  key: string,
  rawDate: string,
  todayDayIndex: number,
): string | null {
  const targetDayIndex = parsePlaceholderDateDayIndex(rawDate);
  if (targetDayIndex === null) return null;
  if (key === "day") {
    return String(Math.max(0, todayDayIndex - targetDayIndex + 1));
  }
  if (key === "days") {
    return String(Math.max(0, todayDayIndex - targetDayIndex));
  }
  if (key === "until") {
    return String(Math.max(0, targetDayIndex - todayDayIndex));
  }
  return null;
}

function currentHHMM(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(now);
  } catch {
    const shifted = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
    const hh = String(shifted.getUTCHours()).padStart(2, "0");
    const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
}

export function renderSignaturePreview(
  template: string,
  unit: TokenSigUnit,
  totals: TokenSigTotals,
  updatedLabel?: string | Date,
  now?: Date,
): string {
  const raw = template.trim() || DEFAULT_TEMPLATE;
  const effectiveUnit: TokenSigUnit = unit === "zh" ? "zh" : "en";
  const referenceNow =
    updatedLabel instanceof Date ? updatedLabel : (now ?? new Date());
  const [shYear, shMonth, shDay] = getShanghaiDateParts(referenceNow);
  const todayDayIndex = Math.floor(Date.UTC(shYear, shMonth - 1, shDay) / MS_PER_DAY);

  const toolParts = Object.entries(totals.byTool || {})
    .filter(([, val]) => typeof val === "number" && Number.isFinite(val) && val > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([name, val]) => {
      const label = name.endsWith(" CLI") ? name.slice(0, -4) : name;
      return `${label} ${formatTokens(val, effectiveUnit)}`;
    });

  const allVal = formatTokens(totals.all, effectiveUnit);
  const todayVal = formatTokens(totals.today, effectiveUnit);
  const weekVal = formatTokens(totals.week, effectiveUnit);
  const monthVal = formatTokens(totals.month, effectiveUnit);

  const values: Record<string, string> = {
    all: allVal,
    all_tokens: allVal,
    total: allVal,
    total_tokens: allVal,
    today: todayVal,
    today_tokens: todayVal,
    week: weekVal,
    week_tokens: weekVal,
    month: monthVal,
    month_tokens: monthVal,
    tools: toolParts.length > 0 ? toolParts.join(" / ") : "0",
    updated:
      typeof updatedLabel === "string"
        ? updatedLabel
        : currentHHMM(referenceNow),
  };

  const replaced = raw.replace(
    PLACEHOLDER_PATTERN,
    (match, key: string, rawDate?: string) => {
      const normalized = key.toLowerCase();
      if (rawDate !== undefined) {
        return resolveDatePlaceholder(normalized, rawDate, todayDayIndex) ?? match;
      }
      return Object.prototype.hasOwnProperty.call(values, normalized)
        ? values[normalized]
        : match;
    },
  );
  const collapsed = replaced.trim().replace(/\s+/g, " ");
  if (collapsed.length <= MAX_TEMPLATE_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_TEMPLATE_LENGTH - 1)}…`;
}

export interface RedirectPreviewResult {
  host: string | null;
  allowed: boolean;
  reason?: string;
}

export function inspectRedirectUrl(rawUrl: string): RedirectPreviewResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { host: "www.wangjinghong.com", allowed: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { host: null, allowed: false, reason: "跳转链接格式无效" };
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    return { host: null, allowed: false, reason: "跳转链接格式无效" };
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:") {
    return { host, allowed: false, reason: "仅支持 https:// 跳转链接" };
  }
  if (ALLOWED_EXACT_HOSTS.has(host)) {
    return { host, allowed: true };
  }
  const isFeishuHost = FEISHU_DOC_SUFFIXES.some((s) => host.endsWith(s));
  if (isFeishuHost) {
    if (FEISHU_BLOCKED_SUBDOMAINS.some((p) => host.startsWith(p))) {
      return { host, allowed: false, reason: "不允许飞书应用跳转子域" };
    }
    if (!FEISHU_DOC_PREFIXES.some((p) => parsed.pathname.startsWith(p))) {
      return { host, allowed: false, reason: "飞书链接须为云文档路径（/wiki/、/docx/ 等）" };
    }
    return { host, allowed: true };
  }
  return { host, allowed: false, reason: "该域名不在允许白名单内" };
}

export function extractRedirectHost(rawUrl: string): string | null {
  const res = inspectRedirectUrl(rawUrl);
  return res.allowed ? res.host : null;
}

export function isValidIconKeyInput(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed) return true;
  return ICON_KEY_RE.test(trimmed);
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const parsed = Number.parseInt(header, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

async function parseJsonOrThrow(response: Response): Promise<Record<string, unknown>> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const rec = isRecord(body) ? body : {};
    const code = typeof rec.error === "string" ? rec.error : `http_${response.status}`;
    const message =
      typeof rec.message === "string" && rec.message.trim()
        ? rec.message
        : typeof rec.detail === "string" && rec.detail.trim()
          ? rec.detail
          : `请求失败（HTTP ${response.status}）`;
    const retryAfter =
      typeof rec.retryAfter === "number"
        ? rec.retryAfter
        : parseRetryAfter(response.headers.get("Retry-After"));
    throw new TokenSigApiError(message, response.status, code, retryAfter);
  }
  if (!isRecord(body)) {
    throw new TokenSigApiError("服务端返回格式异常。", response.status, "invalid_response");
  }
  return body;
}

function parseIntMap(raw: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (!isRecord(raw)) return result;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
      result[k] = v;
    }
  }
  return result;
}

function parseTotals(raw: unknown): TokenSigTotals {
  const rec = isRecord(raw) ? raw : {};
  const num = (k: string) =>
    typeof rec[k] === "number" && Number.isFinite(rec[k]) ? rec[k] : 0;
  return {
    todayDate: typeof rec.todayDate === "string" ? rec.todayDate : "",
    all: num("all"),
    today: num("today"),
    week: num("week"),
    month: num("month"),
    byTool: parseIntMap(rec.byTool),
    deviceCount: num("deviceCount"),
  };
}

function parseDevice(raw: unknown): TokenSigDevice | null {
  if (!isRecord(raw) || typeof raw.deviceId !== "string") return null;
  return {
    deviceId: raw.deviceId,
    deviceName:
      typeof raw.deviceName === "string" && raw.deviceName.trim()
        ? raw.deviceName
        : raw.deviceId,
    todayTokens: typeof raw.todayTokens === "number" ? raw.todayTokens : 0,
    monthTokens: typeof raw.monthTokens === "number" ? raw.monthTokens : 0,
    allTokens: typeof raw.allTokens === "number" ? raw.allTokens : 0,
    byTool: parseIntMap(raw.byTool),
    collectedAtMs: typeof raw.collectedAtMs === "number" ? raw.collectedAtMs : 0,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

function parseProfile(raw: unknown): TokenSigProfile | null {
  if (!isRecord(raw) || typeof raw.publicId !== "string") return null;
  const unit: TokenSigUnit = raw.unit === "zh" ? "zh" : "en";
  return {
    publicId: raw.publicId,
    signatureUrl: typeof raw.signatureUrl === "string" ? raw.signatureUrl : "",
    writeTokenPrefix:
      typeof raw.writeTokenPrefix === "string" ? raw.writeTokenPrefix : "",
    template:
      typeof raw.template === "string" && raw.template.trim()
        ? raw.template
        : DEFAULT_TEMPLATE,
    unit,
    iconKey: typeof raw.iconKey === "string" ? raw.iconKey : "",
    redirectUrl:
      typeof raw.redirectUrl === "string" && raw.redirectUrl.trim()
        ? raw.redirectUrl
        : DEFAULT_REDIRECT_URL,
    isSuspended: Boolean(raw.isSuspended),
    previewText: typeof raw.previewText === "string" ? raw.previewText : "",
    totals: parseTotals(raw.totals),
    deviceCount: typeof raw.deviceCount === "number" ? raw.deviceCount : 0,
    maxDevices: typeof raw.maxDevices === "number" ? raw.maxDevices : 20,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

function parseDevices(raw: unknown): TokenSigDevice[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => parseDevice(item))
    .filter((item): item is TokenSigDevice => item !== null);
}

export async function fetchTokenSigMe(
  signal?: AbortSignal,
): Promise<TokenSigMeResponse> {
  const response = await fetch("/api/tokensig/me/", {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
  const data = await parseJsonOrThrow(response);
  return {
    profile: parseProfile(data.profile),
    devices: parseDevices(data.devices),
  };
}

function buildPostInit(csrfToken: string, body?: unknown): RequestInit {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-CSRFToken": csrfToken,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  return {
    method: "POST",
    credentials: "same-origin",
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
}

export async function initTokenSigProfile(
  csrfToken: string,
): Promise<TokenSigInitResponse> {
  const response = await fetch("/api/tokensig/me/init/", buildPostInit(csrfToken));
  const data = await parseJsonOrThrow(response);
  const profile = parseProfile(data.profile);
  const writeToken = typeof data.writeToken === "string" ? data.writeToken : "";
  if (!profile || !writeToken) {
    throw new TokenSigApiError("开通响应缺少必要字段。", response.status, "invalid_response");
  }
  return {
    profile,
    devices: parseDevices(data.devices),
    writeToken,
  };
}

export async function updateTokenSigProfile(
  csrfToken: string,
  input: UpdateTokenSigInput,
): Promise<TokenSigMeResponse> {
  const response = await fetch(
    "/api/tokensig/me/",
    buildPostInit(csrfToken, {
      template: input.template,
      unit: input.unit,
      iconKey: input.iconKey,
      redirectUrl: input.redirectUrl,
    }),
  );
  const data = await parseJsonOrThrow(response);
  return {
    profile: parseProfile(data.profile),
    devices: parseDevices(data.devices),
  };
}

export async function rotateTokenSigWriteToken(
  csrfToken: string,
): Promise<TokenSigRotateResponse> {
  const response = await fetch(
    "/api/tokensig/me/rotate-token/",
    buildPostInit(csrfToken),
  );
  const data = await parseJsonOrThrow(response);
  const profile = parseProfile(data.profile);
  const writeToken = typeof data.writeToken === "string" ? data.writeToken : "";
  if (!profile || !writeToken) {
    throw new TokenSigApiError("轮换响应缺少必要字段。", response.status, "invalid_response");
  }
  return { profile, writeToken };
}

export async function deleteTokenSigDevice(
  csrfToken: string,
  deviceId: string,
): Promise<TokenSigMeResponse> {
  const response = await fetch(
    `/api/tokensig/me/devices/${encodeURIComponent(deviceId)}/delete/`,
    buildPostInit(csrfToken),
  );
  const data = await parseJsonOrThrow(response);
  return {
    profile: parseProfile(data.profile),
    devices: parseDevices(data.devices),
  };
}
