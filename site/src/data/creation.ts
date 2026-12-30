import { fetchViewerSession, type ViewerSession } from "./comments";

export type EffectiveSessionStatus = "running" | "idle" | "archived" | "offline";
export type ReportedSessionState = "running" | "idle" | "archived";
export type UnlockMethod =
  | "public"
  | "owner"
  | "permanent_grant"
  | "account_passcode"
  | "cookie_passcode"
  | null;

export type SyncedStepKind = "user" | "assistant" | "tool" | "system";
export type SyncedStepStatus = "running" | "done" | "error";
export type CreationViewMode = "dialogue" | "full";
export type SessionAccessScope = "read" | "write";
export type SessionInputStatus =
  | "queued"
  | "claimed"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

export interface SessionInputItem {
  inputId: string;
  status: SessionInputStatus;
  content: string;
  baseStepIndex: number;
  dispatchedStepIndex: number | null;
  createdAt: string | null;
  claimedAt: string | null;
  dispatchedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
  errorMessage: string;
  canCancel: boolean;
}

export interface SessionInputsPayload {
  generation: string;
  inputEnabled: boolean;
  inputRuntimeEnabled: boolean;
  inputDaemonReady: boolean;
  inputDaemonBusy: boolean;
  pendingCount: number;
  maxPendingInputs: number;
  inputs: SessionInputItem[];
}

export interface SubmitSessionInputResult {
  input: SessionInputItem;
  deduplicated: boolean;
}

export interface CancelSessionInputResult {
  input: SessionInputItem;
}

export interface RunningTaskItem {
  id: string;
  title: string;
  startedAt: string;
  status: string;
}

export interface ToolCallSummary {
  name: string;
  status: string;
  summary: string;
}

export interface PublicSessionCard {
  slug: string;
  title: string;
  subtitle: string;
  sourceTool: string;
  workspaceLabel: string;
  effectiveStatus: EffectiveSessionStatus;
  stepCount: number;
  lastHeartbeatAt: string | null;
  lastActivityAt: string | null;
  requiresPasscode: boolean;
  unlocked: boolean;
  unlockMethod: UnlockMethod;
  isPublished?: boolean;
  isListed?: boolean;
}

export interface UnlockedSessionDetail extends PublicSessionCard {
  unlocked: true;
  generation: string;
  currentRevision: number;
  reportedState: ReportedSessionState;
  gitBranch: string;
  activeModel: string;
  agentCount: number;
  runningTasks: RunningTaskItem[];
  dialogueCount?: number;
  omittedTaskCount: number;
  sourceSessionId?: string;
  accessScope: SessionAccessScope;
  canInput: boolean;
  inputEnabled: boolean;
  inputRuntimeEnabled: boolean;
  inputDaemonReady: boolean;
  inputDaemonBusy: boolean;
}

export interface SyncedStep {
  stepIndex: number;
  revision: number;
  kind: SyncedStepKind;
  status: SyncedStepStatus;
  createdAtSource: string;
  modelName: string;
  thinkingText: string;
  toolCalls: ToolCallSummary[];
  contentMd: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  updatedAt: string | null;
}

export interface InitialSessionPagination {
  generation: string;
  currentRevision: number;
  hasMoreHistory: boolean;
  nextBeforeStepIndex: number | null;
  newestStepIndex: number | null;
}

export type CreationSessionDetailResult =
  | {
      unlocked: false;
      session: PublicSessionCard;
    }
  | {
      unlocked: true;
      session: UnlockedSessionDetail;
      steps: SyncedStep[];
      pagination: InitialSessionPagination;
    };

export interface UnlockedSessionPayload {
  session: UnlockedSessionDetail;
  steps: SyncedStep[];
  pagination: InitialSessionPagination;
}

export type CreationStepsSinceResult =
  | {
      resyncRequired: true;
      session: UnlockedSessionDetail;
      steps: SyncedStep[];
    }
  | {
      resyncRequired: false;
      session: UnlockedSessionDetail;
      steps: SyncedStep[];
      pagination: {
        generation: string;
        currentRevision: number;
        nextRevision: number;
        hasMoreRevisions: boolean;
      };
    };

export type CreationStepsBeforeResult =
  | {
      resyncRequired: true;
      session: UnlockedSessionDetail;
      steps: SyncedStep[];
    }
  | {
      resyncRequired: false;
      steps: SyncedStep[];
      pagination: {
        generation: string;
        currentRevision: number;
        hasMoreHistory: boolean;
        nextBeforeStepIndex: number | null;
      };
    };

export interface CreationApiErrorDetails {
  readonly clearEpoch?: number;
  readonly listRevision?: number;
  readonly totalCount?: number;
  readonly headSortTs?: string;
}

export class CreationApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;
  readonly details?: CreationApiErrorDetails;

  constructor(
    message: string,
    status: number,
    code = "unknown_error",
    retryAfterSeconds?: number,
    details?: CreationApiErrorDetails,
  ) {
    super(message);
    this.name = "CreationApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = details;
  }
}

/**
 * 严格按纯 HTTP 状态码 `status === 503` 判定热熔断/维护态：
 * 同时兼容 Django JSON 503 与全站 `.maintenance` 期间 Nginx 返回的 HTML 503。
 */
export function isCreationServiceUnavailable(error: unknown): boolean {
  return error instanceof CreationApiError && error.status === 503;
}

/**
 * 仅命中远程输入独立熔断开关（`.creation-input-disabled`）的 503 错误。
 * 与全站 `/creation/online` 同步通道熔断彻底隔离，绝不中断只读观看。
 */
export function isCreationInputDisabledError(error: unknown): boolean {
  return (
    error instanceof CreationApiError &&
    error.status === 503 &&
    error.code === "creation_input_disabled"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const parsed = Number.parseInt(header, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseNonNegSafeInt(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function parseErrorDetails(
  rec: Record<string, unknown>,
): CreationApiErrorDetails | undefined {
  const clearEpoch = parseNonNegSafeInt(rec.clearEpoch);
  const listRevision = parseNonNegSafeInt(rec.listRevision);
  const totalCount = parseNonNegSafeInt(rec.totalCount);
  const headSortTs =
    typeof rec.headSortTs === "string" && /^\d+$/.test(rec.headSortTs)
      ? rec.headSortTs
      : undefined;
  if (
    clearEpoch === undefined &&
    listRevision === undefined &&
    totalCount === undefined &&
    headSortTs === undefined
  ) {
    return undefined;
  }
  return {
    ...(clearEpoch !== undefined ? { clearEpoch } : {}),
    ...(listRevision !== undefined ? { listRevision } : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(headSortTs !== undefined ? { headSortTs } : {}),
  };
}

export async function parseJsonOrThrow(
  response: Response,
): Promise<Record<string, unknown>> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const rec = isRecord(body) ? body : {};
    const code =
      typeof rec.error === "string" && rec.error
        ? rec.error
        : typeof rec.code === "string" && rec.code
          ? rec.code
          : response.status === 503
            ? "service_unavailable"
            : `http_${response.status}`;
    const retryAfter =
      typeof rec.retryAfter === "number" && Number.isFinite(rec.retryAfter) && rec.retryAfter > 0
        ? Math.ceil(rec.retryAfter)
        : parseRetryAfter(response.headers.get("Retry-After"));
    let message =
      typeof rec.message === "string" && rec.message.trim()
        ? rec.message.trim()
        : response.status === 503
          ? "研究创作实时同步服务维护中，请稍后再试。"
          : `请求失败（HTTP ${response.status}）`;
    if (
      response.status === 429 &&
      retryAfter !== undefined &&
      !message.includes(String(retryAfter))
    ) {
      message = `${message}（请 ${retryAfter} 秒后重试）`;
    }
    throw new CreationApiError(
      message,
      response.status,
      code,
      retryAfter,
      parseErrorDetails(rec),
    );
  }
  if (!isRecord(body)) {
    throw new CreationApiError("服务端返回格式异常。", response.status, "invalid_response");
  }
  return body;
}

function parseEffectiveStatus(raw: unknown): EffectiveSessionStatus {
  if (raw === "running" || raw === "idle" || raw === "archived" || raw === "offline") {
    return raw;
  }
  return "offline";
}

function parseReportedState(raw: unknown): ReportedSessionState {
  if (raw === "running" || raw === "idle" || raw === "archived") {
    return raw;
  }
  return "idle";
}

function parseUnlockMethod(raw: unknown): UnlockMethod {
  if (
    raw === "public" ||
    raw === "owner" ||
    raw === "permanent_grant" ||
    raw === "account_passcode" ||
    raw === "cookie_passcode"
  ) {
    return raw;
  }
  return null;
}

export function parsePublicSessionCard(raw: unknown): PublicSessionCard {
  const rec = isRecord(raw) ? raw : {};
  const card: PublicSessionCard = {
    slug: typeof rec.slug === "string" ? rec.slug : "",
    title: typeof rec.title === "string" ? rec.title : "",
    subtitle: typeof rec.subtitle === "string" ? rec.subtitle : "",
    sourceTool: typeof rec.sourceTool === "string" ? rec.sourceTool : "agy",
    workspaceLabel: typeof rec.workspaceLabel === "string" ? rec.workspaceLabel : "",
    effectiveStatus: parseEffectiveStatus(rec.effectiveStatus),
    stepCount: typeof rec.stepCount === "number" && Number.isFinite(rec.stepCount) ? rec.stepCount : 0,
    lastHeartbeatAt: typeof rec.lastHeartbeatAt === "string" ? rec.lastHeartbeatAt : null,
    lastActivityAt: typeof rec.lastActivityAt === "string" ? rec.lastActivityAt : null,
    requiresPasscode: Boolean(rec.requiresPasscode),
    unlocked: Boolean(rec.unlocked),
    unlockMethod: parseUnlockMethod(rec.unlockMethod),
  };
  if (typeof rec.isPublished === "boolean") {
    card.isPublished = rec.isPublished;
  }
  if (typeof rec.isListed === "boolean") {
    card.isListed = rec.isListed;
  }
  return card;
}

function parseRunningTask(raw: unknown): RunningTaskItem | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  const title = typeof raw.title === "string" ? raw.title : "";
  if (!id && !title) return null;
  return {
    id: id || title,
    title,
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
    status: typeof raw.status === "string" ? raw.status : "running",
  };
}

function parseAccessScope(raw: unknown): SessionAccessScope {
  return raw === "write" ? "write" : "read";
}

function parseSessionInputStatus(raw: unknown): SessionInputStatus {
  if (
    raw === "queued" ||
    raw === "claimed" ||
    raw === "running" ||
    raw === "completed" ||
    raw === "failed" ||
    raw === "cancelled" ||
    raw === "expired"
  ) {
    return raw;
  }
  return "failed";
}

function parseSessionInputItem(raw: unknown): SessionInputItem | null {
  if (!isRecord(raw) || typeof raw.inputId !== "string" || !raw.inputId) {
    return null;
  }
  return {
    inputId: raw.inputId,
    status: parseSessionInputStatus(raw.status),
    content: typeof raw.content === "string" ? raw.content : "",
    baseStepIndex:
      typeof raw.baseStepIndex === "number" && Number.isFinite(raw.baseStepIndex)
        ? raw.baseStepIndex
        : -1,
    dispatchedStepIndex:
      typeof raw.dispatchedStepIndex === "number" &&
      Number.isFinite(raw.dispatchedStepIndex)
        ? raw.dispatchedStepIndex
        : null,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : null,
    claimedAt: typeof raw.claimedAt === "string" ? raw.claimedAt : null,
    dispatchedAt: typeof raw.dispatchedAt === "string" ? raw.dispatchedAt : null,
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : null,
    expiresAt: typeof raw.expiresAt === "string" ? raw.expiresAt : null,
    errorMessage: typeof raw.errorMessage === "string" ? raw.errorMessage : "",
    canCancel: Boolean(raw.canCancel),
  };
}

export function parseUnlockedSession(raw: unknown): UnlockedSessionDetail {
  const base = parsePublicSessionCard(raw);
  const rec = isRecord(raw) ? raw : {};
  const runningTasks = Array.isArray(rec.runningTasks)
    ? rec.runningTasks
        .map((item) => parseRunningTask(item))
        .filter((item): item is RunningTaskItem => item !== null)
    : [];
  const accessScope = parseAccessScope(rec.accessScope);
  const inputEnabled = Boolean(rec.inputEnabled);
  const inputRuntimeEnabled =
    typeof rec.inputRuntimeEnabled === "boolean" ? rec.inputRuntimeEnabled : true;
  return {
    ...base,
    unlocked: true,
    generation: typeof rec.generation === "string" ? rec.generation : "",
    currentRevision:
      typeof rec.currentRevision === "number" && Number.isFinite(rec.currentRevision)
        ? rec.currentRevision
        : 0,
    reportedState: parseReportedState(rec.reportedState),
    gitBranch: typeof rec.gitBranch === "string" ? rec.gitBranch : "",
    activeModel: typeof rec.activeModel === "string" ? rec.activeModel : "",
    agentCount:
      typeof rec.agentCount === "number" && Number.isFinite(rec.agentCount)
        ? rec.agentCount
        : 0,
    dialogueCount:
      typeof rec.dialogueCount === "number" && Number.isFinite(rec.dialogueCount)
        ? rec.dialogueCount
        : undefined,
    runningTasks,
    omittedTaskCount:
      typeof rec.omittedTaskCount === "number" && Number.isFinite(rec.omittedTaskCount)
        ? rec.omittedTaskCount
        : 0,
    sourceSessionId:
      typeof rec.sourceSessionId === "string" ? rec.sourceSessionId : undefined,
    accessScope,
    canInput: Boolean(rec.canInput),
    inputEnabled,
    inputRuntimeEnabled,
    inputDaemonReady: Boolean(rec.inputDaemonReady),
    inputDaemonBusy: Boolean(rec.inputDaemonBusy),
  };
}

function parseToolCall(raw: unknown): ToolCallSummary | null {
  if (!isRecord(raw) || typeof raw.name !== "string") return null;
  return {
    name: raw.name,
    status: typeof raw.status === "string" ? raw.status : "done",
    summary: typeof raw.summary === "string" ? raw.summary : "",
  };
}

function parseStep(raw: unknown): SyncedStep | null {
  if (!isRecord(raw) || typeof raw.stepIndex !== "number") return null;
  const kind: SyncedStepKind =
    raw.kind === "user" || raw.kind === "assistant" || raw.kind === "tool" || raw.kind === "system"
      ? raw.kind
      : "assistant";
  const status: SyncedStepStatus =
    raw.status === "running" || raw.status === "done" || raw.status === "error"
      ? raw.status
      : "done";
  const toolCalls = Array.isArray(raw.toolCalls)
    ? raw.toolCalls
        .map((c) => parseToolCall(c))
        .filter((c): c is ToolCallSummary => c !== null)
    : [];
  return {
    stepIndex: raw.stepIndex,
    revision: typeof raw.revision === "number" && Number.isFinite(raw.revision) ? raw.revision : 0,
    kind,
    status,
    createdAtSource: typeof raw.createdAtSource === "string" ? raw.createdAtSource : "",
    modelName: typeof raw.modelName === "string" ? raw.modelName : "",
    thinkingText: typeof raw.thinkingText === "string" ? raw.thinkingText : "",
    toolCalls,
    contentMd: typeof raw.contentMd === "string" ? raw.contentMd : "",
    inputTokens: typeof raw.inputTokens === "number" ? raw.inputTokens : 0,
    outputTokens: typeof raw.outputTokens === "number" ? raw.outputTokens : 0,
    cacheReadTokens: typeof raw.cacheReadTokens === "number" ? raw.cacheReadTokens : 0,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}

function parseStepsList(raw: unknown): SyncedStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => parseStep(item))
    .filter((item): item is SyncedStep => item !== null);
}

function parseInitialPagination(
  raw: unknown,
  fallbackGen: string,
  fallbackRev: number,
): InitialSessionPagination {
  const rec = isRecord(raw) ? raw : {};
  return {
    generation: typeof rec.generation === "string" ? rec.generation : fallbackGen,
    currentRevision:
      typeof rec.currentRevision === "number" && Number.isFinite(rec.currentRevision)
        ? rec.currentRevision
        : fallbackRev,
    hasMoreHistory: Boolean(rec.hasMoreHistory),
    nextBeforeStepIndex:
      typeof rec.nextBeforeStepIndex === "number" && Number.isFinite(rec.nextBeforeStepIndex)
        ? rec.nextBeforeStepIndex
        : null,
    newestStepIndex:
      typeof rec.newestStepIndex === "number" && Number.isFinite(rec.newestStepIndex)
        ? rec.newestStepIndex
        : null,
  };
}

export async function fetchCreationSessions(
  signal?: AbortSignal,
): Promise<PublicSessionCard[]> {
  const response = await fetch("/api/creation/sessions/", {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
  const data = await parseJsonOrThrow(response);
  if (!Array.isArray(data.sessions)) return [];
  return data.sessions.map((item) => parsePublicSessionCard(item)).filter((s) => Boolean(s.slug));
}

export function isDialogueStep(step: SyncedStep): boolean {
  return (
    (step.kind === "user" || step.kind === "assistant") &&
    step.contentMd.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "").length > 0
  );
}

export async function fetchCreationSessionDetail(
  slug: string,
  options?: AbortSignal | { mode?: CreationViewMode; signal?: AbortSignal },
): Promise<CreationSessionDetailResult> {
  const isAbortSig =
    options !== undefined &&
    typeof options === "object" &&
    "aborted" in options;
  const signal = isAbortSig
    ? (options as AbortSignal)
    : (options as { mode?: CreationViewMode; signal?: AbortSignal } | undefined)?.signal;
  const mode = isAbortSig
    ? undefined
    : (options as { mode?: CreationViewMode; signal?: AbortSignal } | undefined)?.mode;
  const qs = mode ? `?mode=${encodeURIComponent(mode)}` : "";
  const response = await fetch(
    `/api/creation/sessions/${encodeURIComponent(slug)}/${qs}`,
    {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    },
  );
  const data = await parseJsonOrThrow(response);
  const rawSession = isRecord(data.session) ? data.session : {};
  if (!rawSession.unlocked) {
    return {
      unlocked: false,
      session: parsePublicSessionCard(rawSession),
    };
  }
  const session = parseUnlockedSession(rawSession);
  const steps = parseStepsList(data.steps);
  const pagination = parseInitialPagination(
    data.pagination,
    session.generation,
    session.currentRevision,
  );
  return {
    unlocked: true,
    session,
    steps,
    pagination,
  };
}

export async function fetchCreationStepsSince(
  slug: string,
  params: {
    generation: string;
    sinceRevision: number;
    limit?: number;
    mode?: CreationViewMode;
  },
  signal?: AbortSignal,
): Promise<CreationStepsSinceResult> {
  const qs = new URLSearchParams({
    generation: params.generation,
    since_revision: String(params.sinceRevision),
  });
  if (params.limit !== undefined) {
    qs.set("limit", String(params.limit));
  }
  if (params.mode !== undefined) {
    qs.set("mode", params.mode);
  }
  const response = await fetch(
    `/api/creation/sessions/${encodeURIComponent(slug)}/steps/?${qs.toString()}`,
    {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    },
  );
  const data = await parseJsonOrThrow(response);
  const session = parseUnlockedSession(data.session);
  const steps = parseStepsList(data.steps);
  if (data.resyncRequired) {
    return {
      resyncRequired: true,
      session,
      steps,
    };
  }
  const pag = isRecord(data.pagination) ? data.pagination : {};
  const snapRev =
    typeof pag.currentRevision === "number" && Number.isFinite(pag.currentRevision)
      ? pag.currentRevision
      : session.currentRevision;
  const nextRevision =
    typeof pag.nextRevision === "number" && Number.isFinite(pag.nextRevision)
      ? pag.nextRevision
      : snapRev;
  return {
    resyncRequired: false,
    session,
    steps,
    pagination: {
      generation: typeof pag.generation === "string" ? pag.generation : session.generation,
      currentRevision: snapRev,
      nextRevision,
      hasMoreRevisions: Boolean(pag.hasMoreRevisions),
    },
  };
}

export async function fetchCreationStepsBefore(
  slug: string,
  params: {
    generation: string;
    beforeStepIndex: number;
    limit?: number;
    mode?: CreationViewMode;
  },
  signal?: AbortSignal,
): Promise<CreationStepsBeforeResult> {
  const qs = new URLSearchParams({
    generation: params.generation,
    before: String(params.beforeStepIndex),
  });
  if (params.limit !== undefined) {
    qs.set("limit", String(params.limit));
  }
  if (params.mode !== undefined) {
    qs.set("mode", params.mode);
  }
  const response = await fetch(
    `/api/creation/sessions/${encodeURIComponent(slug)}/steps/?${qs.toString()}`,
    {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    },
  );
  const data = await parseJsonOrThrow(response);
  const steps = parseStepsList(data.steps);
  if (data.resyncRequired) {
    return {
      resyncRequired: true,
      session: parseUnlockedSession(data.session),
      steps,
    };
  }
  const pag = isRecord(data.pagination) ? data.pagination : {};
  return {
    resyncRequired: false,
    steps,
    pagination: {
      generation: typeof pag.generation === "string" ? pag.generation : params.generation,
      currentRevision:
        typeof pag.currentRevision === "number" && Number.isFinite(pag.currentRevision)
          ? pag.currentRevision
          : 0,
      hasMoreHistory: Boolean(pag.hasMoreHistory),
      nextBeforeStepIndex:
        typeof pag.nextBeforeStepIndex === "number" && Number.isFinite(pag.nextBeforeStepIndex)
          ? pag.nextBeforeStepIndex
          : null,
    },
  };
}

export interface PostCreationJsonOptions {
  csrfToken?: string;
  expectedUserId?: number | null;
  signal?: AbortSignal;
  refreshSession?: (signal?: AbortSignal) => Promise<ViewerSession | null>;
  refreshCsrfToken?: (signal?: AbortSignal) => Promise<string>;
  onSessionRefreshed?: (session: ViewerSession) => void;
}

function makeAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

async function resolveValidatedCsrfToken(
  options: PostCreationJsonOptions,
  fallbackError?: CreationApiError,
): Promise<string> {
  if (options.signal?.aborted) {
    throw makeAbortError();
  }
  if (options.refreshSession || options.expectedUserId !== undefined) {
    const loader =
      options.refreshSession ??
      (async (sig?: AbortSignal) => fetchViewerSession(sig));
    const nextSession = await loader(options.signal);
    if (options.signal?.aborted) {
      throw makeAbortError();
    }
    if (nextSession === null) {
      throw new CreationApiError(
        "无法刷新会话状态，请检查网络后重试。",
        0,
        "network_error",
      );
    }
    options.onSessionRefreshed?.(nextSession);
    if (options.expectedUserId !== undefined) {
      if (options.expectedUserId === null) {
        if (nextSession.user !== null) {
          throw new CreationApiError(
            "当前登录账号已切换，请刷新页面后重试。",
            409,
            "account_mismatch",
          );
        }
      } else {
        if (nextSession.user === null) {
          throw new CreationApiError(
            "登录状态已过期，请重新登录。",
            401,
            "authentication_required",
          );
        }
        if (nextSession.user.id !== options.expectedUserId) {
          throw new CreationApiError(
            "当前登录账号已切换，请刷新页面后重试。",
            409,
            "account_mismatch",
          );
        }
      }
    }
    const freshToken = (nextSession.csrfToken ?? "").trim();
    if (!freshToken) {
      throw (
        fallbackError ??
        new CreationApiError("缺少 CSRF 令牌。", 403, "csrf_failed")
      );
    }
    return freshToken;
  }

  const refreshFn = options.refreshCsrfToken ?? defaultRefreshCsrfToken;
  const refreshedToken = (await refreshFn(options.signal)).trim();
  if (options.signal?.aborted) {
    throw makeAbortError();
  }
  if (!refreshedToken) {
    throw (
      fallbackError ??
      new CreationApiError("缺少 CSRF 令牌。", 403, "csrf_failed")
    );
  }
  return refreshedToken;
}

export async function postCreationJsonWithCsrf(
  url: string,
  body: Record<string, unknown> | string,
  options: PostCreationJsonOptions = {},
): Promise<Record<string, unknown>> {
  let token = (options.csrfToken ?? "").trim();
  if (!token) {
    token = await resolveValidatedCsrfToken(options);
  }

  const serializedBody = typeof body === "string" ? body : JSON.stringify(body);
  const sendPost = async (csrf: string) =>
    fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-CSRFToken": csrf,
      },
      body: serializedBody,
      signal: options.signal,
    });

  let response = await sendPost(token);
  try {
    return await parseJsonOrThrow(response);
  } catch (err) {
    if (
      err instanceof CreationApiError &&
      err.status === 403 &&
      err.code === "csrf_failed"
    ) {
      const refreshedToken = await resolveValidatedCsrfToken(options, err);
      response = await sendPost(refreshedToken);
      return await parseJsonOrThrow(response);
    }
    throw err;
  }
}

export interface UnlockSessionOptions {
  csrfToken?: string;
  expectedUserId?: number | null;
  refreshSession?: (signal?: AbortSignal) => Promise<ViewerSession | null>;
  refreshCsrfToken?: (signal?: AbortSignal) => Promise<string>;
  onSessionRefreshed?: (session: ViewerSession) => void;
  signal?: AbortSignal;
  mode?: CreationViewMode;
  requireScope?: SessionAccessScope;
}

async function defaultRefreshCsrfToken(signal?: AbortSignal): Promise<string> {
  const viewer = await fetchViewerSession(signal);
  return viewer.csrfToken ?? "";
}

export async function unlockCreationSession(
  slug: string,
  passcode: string,
  options: UnlockSessionOptions = {},
): Promise<UnlockedSessionPayload> {
  const modeQs = options.mode ? `?mode=${encodeURIComponent(options.mode)}` : "";
  const unlockBody: Record<string, unknown> = { passcode };
  if (options.mode) {
    unlockBody.mode = options.mode;
  }
  if (options.requireScope) {
    unlockBody.requireScope = options.requireScope;
  }
  const data = await postCreationJsonWithCsrf(
    `/api/creation/sessions/${encodeURIComponent(slug)}/unlock/${modeQs}`,
    unlockBody,
    {
      csrfToken: options.csrfToken,
      expectedUserId: options.expectedUserId,
      refreshSession: options.refreshSession,
      refreshCsrfToken: options.refreshCsrfToken,
      onSessionRefreshed: options.onSessionRefreshed,
      signal: options.signal,
    },
  );

  const session = parseUnlockedSession(data.session);
  const steps = parseStepsList(data.steps);
  const pagination = parseInitialPagination(
    data.pagination,
    session.generation,
    session.currentRevision,
  );
  return {
    session,
    steps,
    pagination,
  };
}

export async function fetchCreationSessionInputs(
  slug: string,
  signal?: AbortSignal,
): Promise<SessionInputsPayload> {
  const response = await fetch(
    `/api/creation/sessions/${encodeURIComponent(slug)}/inputs/`,
    {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    },
  );
  const data = await parseJsonOrThrow(response);
  const rawInputs = Array.isArray(data.inputs) ? data.inputs : [];
  const inputs = rawInputs
    .map((item) => parseSessionInputItem(item))
    .filter((item): item is SessionInputItem => item !== null);
  return {
    generation: typeof data.generation === "string" ? data.generation : "",
    inputEnabled: Boolean(data.inputEnabled),
    inputRuntimeEnabled:
      typeof data.inputRuntimeEnabled === "boolean"
        ? data.inputRuntimeEnabled
        : true,
    inputDaemonReady: Boolean(data.inputDaemonReady),
    inputDaemonBusy: Boolean(data.inputDaemonBusy),
    pendingCount:
      typeof data.pendingCount === "number" && Number.isFinite(data.pendingCount)
        ? data.pendingCount
        : 0,
    maxPendingInputs:
      typeof data.maxPendingInputs === "number" &&
      Number.isFinite(data.maxPendingInputs)
        ? data.maxPendingInputs
        : 5,
    inputs,
  };
}

export async function submitCreationSessionInput(
  slug: string,
  params: {
    expectedGeneration: string;
    content: string;
    clientRequestId: string;
  },
  options: PostCreationJsonOptions = {},
): Promise<SubmitSessionInputResult> {
  const data = await postCreationJsonWithCsrf(
    `/api/creation/sessions/${encodeURIComponent(slug)}/inputs/`,
    {
      expectedGeneration: params.expectedGeneration,
      content: params.content,
      clientRequestId: params.clientRequestId,
    },
    options,
  );
  const item = parseSessionInputItem(data.input);
  if (item === null) {
    throw new CreationApiError(
      "服务端返回的输入任务格式异常。",
      500,
      "invalid_response",
    );
  }
  return {
    input: item,
    deduplicated: Boolean(data.deduplicated),
  };
}

export async function cancelCreationSessionInput(
  slug: string,
  inputId: string,
  options: PostCreationJsonOptions = {},
): Promise<CancelSessionInputResult> {
  const data = await postCreationJsonWithCsrf(
    `/api/creation/sessions/${encodeURIComponent(slug)}/inputs/${encodeURIComponent(inputId)}/cancel/`,
    {},
    options,
  );
  const item = parseSessionInputItem(data.input);
  if (item === null) {
    throw new CreationApiError(
      "服务端返回的撤回任务格式异常。",
      500,
      "invalid_response",
    );
  }
  return { input: item };
}

export function generateInputClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `req_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  const timePart = Date.now().toString(36);
  const randPart = `${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
  return `req_${timePart}_${randPart}`.slice(0, 48);
}

export function formatSourceToolLabel(sourceTool: string): string {
  const lower = sourceTool.trim().toLowerCase();
  if (!lower) return "AI Agent";
  return "AI Agent";
}

export function formatEffectiveStatusLabel(status: EffectiveSessionStatus): string {
  switch (status) {
    case "running":
      return "实时运行中";
    case "idle":
      return "在线待命";
    case "archived":
      return "已归档留存";
    case "offline":
    default:
      return "离线保留";
  }
}

export function formatUnlockMethodLabel(method: UnlockMethod): string {
  switch (method) {
    case "public":
      return "公开会话";
    case "owner":
      return "站主全局权限";
    case "permanent_grant":
      return "专属账号永久授权";
    case "account_passcode":
      return "账号已绑定授权码";
    case "cookie_passcode":
      return "本机已验证授权码";
    default:
      return "受授权码保护";
  }
}
