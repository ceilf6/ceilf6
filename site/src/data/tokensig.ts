export type TokenSigUnit = "en" | "zh";

export interface TokenSigTotals {
  all: number;
  today: number;
  week: number;
  month: number;
  tools: number;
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
}

export interface TemplatePreset {
  label: string;
  template: string;
}

export interface ExperimentalIconPreset {
  key: string;
  label: string;
  badge: string;
}

export const DEFAULT_TEMPLATE = "总计 tokens: {all} · 今日 {today}";
export const DEFAULT_REDIRECT_URL = "https://www.wangjinghong.com/tokensig";
export const MAX_TEMPLATE_LENGTH = 200;
export const ICON_KEY_RE = /^img_[A-Za-z0-9_-]{8,100}$/;

export const TOKENSIG_REPO_URL = "https://github.com/ceilf6/tokenSig";
export const TOKENSIG_SERVER_ORIGIN = "https://www.wangjinghong.com";
export const TOKENSIG_CALLBACK_URL =
  "https://www.wangjinghong.com/api/tokensig/feishu/callback/";
export const TOKENSIG_PREVIEW_RULE =
  "https://www.wangjinghong.com/api/tokensig/u/*";

export const SAMPLE_TOTALS: Readonly<TokenSigTotals> = {
  all: 2_521_000_000,
  today: 48_600_000,
  week: 312_400_000,
  month: 985_200_000,
  tools: 4,
};

export const TEMPLATE_VARIABLES: readonly TemplateVariableOption[] = [
  { token: "{all}", label: "累计" },
  { token: "{today}", label: "今日" },
  { token: "{week}", label: "近 7 天" },
  { token: "{month}", label: "本月" },
  { token: "{tools}", label: "工具数" },
  { token: "{updated}", label: "更新时间" },
];

export const TEMPLATE_PRESETS: readonly TemplatePreset[] = [
  {
    label: "经典总览",
    template: "总计 tokens: {all} · 今日 {today}",
  },
  {
    label: "周月节奏",
    template: "AI Tokens {all} · 本周 {week} · 今日 {today}",
  },
  {
    label: "极简数字",
    template: "已消耗 {all} tokens ({tools} 工具)",
  },
];

export const EXPERIMENTAL_ICON_PRESETS: readonly ExperimentalIconPreset[] = [
  {
    key: "img_v3_0211d_02a7a0e2-56b0-46fd-bb06-31f92a3501dg",
    label: "终端火花",
    badge: "CLI",
  },
  {
    key: "img_v3_0211d_4f7736a9-c4e4-49d0-b3d9-89352ec8712g",
    label: "极光脉冲",
    badge: "AI",
  },
];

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

export function isServiceUnavailableError(error: unknown): boolean {
  return (
    error instanceof TokenSigApiError &&
    (error.status === 404 || error.status === 503)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatScaled(value: number, divisor: number, suffix: string): string {
  const scaled = value / divisor;
  if (scaled >= 100) return `${scaled.toFixed(0)}${suffix}`;
  if (scaled >= 10) return `${scaled.toFixed(1).replace(/\.0$/, "")}${suffix}`;
  return `${scaled.toFixed(2).replace(/\.?0+$/, "")}${suffix}`;
}

/** 与服务端 tokensig/services.py 与 CLI src/format.mjs 保持完全一致的缩放规则。 */
export function formatTokens(count: number, unit: TokenSigUnit = "en"): string {
  const n = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (unit === "zh") {
    if (n >= 100_000_000) return formatScaled(n, 100_000_000, "亿");
    if (n >= 10_000) return formatScaled(n, 10_000, "万");
    return String(n);
  }
  if (n >= 1_000_000_000) return formatScaled(n, 1_000_000_000, "B");
  if (n >= 1_000_000) return formatScaled(n, 1_000_000, "M");
  if (n >= 1_000) return formatScaled(n, 1_000, "K");
  return String(n);
}

export function renderSignaturePreview(
  template: string,
  unit: TokenSigUnit,
  totals: TokenSigTotals,
  updatedLabel = "12:00",
): string {
  const raw = template.trim() || DEFAULT_TEMPLATE;
  const values: Record<string, string> = {
    all: formatTokens(totals.all, unit),
    all_tokens: formatTokens(totals.all, unit),
    today: formatTokens(totals.today, unit),
    today_tokens: formatTokens(totals.today, unit),
    week: formatTokens(totals.week, unit),
    week_tokens: formatTokens(totals.week, unit),
    month: formatTokens(totals.month, unit),
    month_tokens: formatTokens(totals.month, unit),
    tools: String(Math.max(0, Math.floor(totals.tools || 0))),
    updated: updatedLabel,
  };
  const rendered = raw.replace(
    /\{\s*([a-z_]+)\s*\}/gi,
    (match, key: string) => {
      const normalized = key.toLowerCase();
      return Object.prototype.hasOwnProperty.call(values, normalized)
        ? values[normalized]
        : match;
    },
  );
  return rendered.slice(0, MAX_TEMPLATE_LENGTH);
}

export function extractRedirectHost(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "www.wangjinghong.com";
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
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

function parseTotals(raw: unknown): TokenSigTotals {
  const rec = isRecord(raw) ? raw : {};
  const num = (k: string) =>
    typeof rec[k] === "number" && Number.isFinite(rec[k]) ? rec[k] : 0;
  return {
    all: num("all"),
    today: num("today"),
    week: num("week"),
    month: num("month"),
    tools: num("tools"),
  };
}

function parseDevice(raw: unknown): TokenSigDevice | null {
  if (!isRecord(raw) || typeof raw.deviceId !== "string") return null;
  const byTool: Record<string, number> = {};
  if (isRecord(raw.byTool)) {
    for (const [k, v] of Object.entries(raw.byTool)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        byTool[k] = v;
      }
    }
  }
  return {
    deviceId: raw.deviceId,
    deviceName:
      typeof raw.deviceName === "string" && raw.deviceName.trim()
        ? raw.deviceName
        : raw.deviceId,
    todayTokens: typeof raw.todayTokens === "number" ? raw.todayTokens : 0,
    monthTokens: typeof raw.monthTokens === "number" ? raw.monthTokens : 0,
    allTokens: typeof raw.allTokens === "number" ? raw.allTokens : 0,
    byTool,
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
