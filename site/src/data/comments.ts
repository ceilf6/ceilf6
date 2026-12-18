import { isValidAvatarColor } from "./avatar";

export { isValidAvatarColor };

export const MAX_COMMENT_BODY_LENGTH = 1000;
export const MAX_IMAGES_PER_COMMENT = 4;
export const MAX_COMMENT_IMAGE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_COMMENT_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

const DRAFT_STORAGE_PREFIX = "wangjinghong:note-comment-draft:";

const SAFE_ADMIN_URL_RE = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\/$/;
const SAFE_COMMENT_IMAGE_URL_RE = /^\/api\/comments\/images\/[0-9a-f]{32}\.webp$/;
const SAFE_IMAGE_HEX_ID_RE = /^[0-9a-f]{32}$/;
const MAX_IMAGE_DIMENSION = 8192;

export function isValidAdminUrl(value: unknown): value is string {
  return typeof value === "string" && SAFE_ADMIN_URL_RE.test(value);
}

export interface SessionUser {
  id: number;
  displayName: string;
  isCommentAdmin: boolean;
  avatarColor?: string;
  adminUrl?: string;
}

export interface ViewerSession {
  user: SessionUser | null;
  csrfToken: string;
  guestCommentsAllowed: boolean;
  guestCommentImagesAllowed?: boolean;
}

export interface CommentImageItem {
  id: string;
  url: string;
  width: number;
  height: number;
}

export interface UploadedCommentImage {
  uploadToken: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export type CommentAuthorKind = "guest" | "member";

export interface CommentAuthor {
  kind: CommentAuthorKind;
  id: number | null;
  displayName: string;
  avatarColor?: string;
}

export interface CommentReplyTarget {
  id: number;
  author: CommentAuthor;
}

export interface CommentItem {
  id: number;
  body: string;
  images?: readonly CommentImageItem[];
  createdAt: string;
  canDelete: boolean;
  author: CommentAuthor;
  /** 所属根评论 id；根评论为 null，回复为其根评论 id。 */
  parentId: number | null;
  /** 被回复的那条评论；没有回复其他评论时为 null。 */
  replyTo: CommentReplyTarget | null;
  /** 该根评论下的回复总数；仅根评论有意义。 */
  replyCount: number;
  /** 最新一条回复；仅根评论有意义，且只解析一层。 */
  latestReply: CommentItem | null;
}

export interface CommentListPage {
  items: CommentItem[];
  nextBefore: number | null;
  /** 服务端是否支持楼中楼回复；字段缺失视为 false（旧后端）。 */
  repliesEnabled: boolean;
  /** 服务端是否支持评论配图；字段缺失视为 false（旧后端）。 */
  imagesEnabled?: boolean;
}

export interface CommentReplyPage {
  root: CommentItem;
  items: CommentItem[];
  nextAfter: number | null;
}

export interface CreateNoteCommentInput {
  body: string;
  expectedAuthorKind: CommentAuthorKind;
  website?: string;
  /** 回复的根评论 id；发表根评论时缺省。 */
  parentId?: number;
  /** 被回复的那条回复 id；回复根评论时缺省（后端不接受 null）。 */
  replyToId?: number;
  /** 暂存图片绑定凭据（0..4）；为空或缺省时不写入请求 JSON。 */
  imageTokens?: string[];
}

export interface CommentApiErrorOptions {
  actualAuthorKind?: CommentAuthorKind;
  retryAfterSeconds?: number;
  replyCount?: number;
  invalidTokens?: readonly string[];
}

export class CommentApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly actualAuthorKind?: CommentAuthorKind;
  readonly retryAfterSeconds?: number;
  /** 409 reply_count_changed 时服务端给出的当前回复数。 */
  readonly replyCount?: number;
  /** 400 invalid_images 时服务端指出的已过期/失效暂存凭据。 */
  readonly invalidTokens?: readonly string[];

  constructor(
    message: string,
    status: number,
    code = "unknown_error",
    options: CommentApiErrorOptions = {},
  ) {
    super(message);
    this.name = "CommentApiError";
    this.status = status;
    this.code = code;
    this.actualAuthorKind = options.actualAuthorKind;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.replyCount = options.replyCount;
    this.invalidTokens = options.invalidTokens;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof DOMException && error.name === "AbortError";
}

function assertValidNoteSlug(slug: string): void {
  if (!slug || slug === "." || slug === ".." || slug.includes("/")) {
    throw new CommentApiError("未找到对应的札记。", 400, "invalid_note_slug");
  }
}

function parseRetryAfterHeader(response: Response): number | undefined {
  const raw = response.headers?.get?.("Retry-After")?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

async function readJsonOrThrow(
  response: Response,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch (error: unknown) {
    if (isAbortLike(error, signal)) {
      throw error;
    }
    throw new CommentApiError(
      "服务响应格式异常，请稍后重试。",
      response.status,
      "invalid_response_json",
    );
  }

  if (!response.ok) {
    const code =
      isRecord(parsed) && typeof parsed.code === "string"
        ? parsed.code
        : `http_${response.status}`;
    const message =
      isRecord(parsed) && typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message
        : "评论服务暂时不可用，请稍后重试。";
    const actualAuthorKind =
      isRecord(parsed) &&
      (parsed.actualAuthorKind === "guest" || parsed.actualAuthorKind === "member")
        ? parsed.actualAuthorKind
        : undefined;
    const retryAfterSeconds =
      response.status === 429 ? parseRetryAfterHeader(response) : undefined;
    const replyCount =
      isRecord(parsed) &&
      typeof parsed.replyCount === "number" &&
      Number.isSafeInteger(parsed.replyCount) &&
      parsed.replyCount >= 0
        ? parsed.replyCount
        : undefined;
    const invalidTokens =
      isRecord(parsed) &&
      Array.isArray(parsed.invalidTokens) &&
      parsed.invalidTokens.every((tok): tok is string => typeof tok === "string")
        ? parsed.invalidTokens
        : undefined;
    throw new CommentApiError(message, response.status, code, {
      actualAuthorKind,
      retryAfterSeconds,
      replyCount,
      invalidTokens,
    });
  }

  if (!isRecord(parsed)) {
    throw new CommentApiError(
      "服务返回结构异常，请稍后重试。",
      response.status,
      "invalid_response_shape",
    );
  }
  return parsed;
}

function parseCommentAuthor(raw: unknown): CommentAuthor {
  if (!isRecord(raw)) {
    throw new CommentApiError("评论数据格式异常。", 500, "invalid_comment_item");
  }
  const { kind, id, displayName, avatarColor } = raw;
  const validAuthorId =
    kind === "guest"
      ? id === null
      : kind === "member" && isPositiveSafeInt(id);

  if (
    (kind !== "guest" && kind !== "member") ||
    !validAuthorId ||
    typeof displayName !== "string"
  ) {
    throw new CommentApiError("评论字段格式异常。", 500, "invalid_comment_fields");
  }

  return {
    kind,
    id: id as number | null,
    displayName,
    ...(kind === "member" && isValidAvatarColor(avatarColor)
      ? { avatarColor }
      : {}),
  };
}

/** 缺失或 null 视为「没有该值」，其余非法类型一律报错。 */
function parseOptionalCommentId(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (!isPositiveSafeInt(raw)) {
    throw new CommentApiError("评论字段格式异常。", 500, "invalid_comment_fields");
  }
  return raw;
}

function parseReplyTarget(raw: unknown): CommentReplyTarget | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw) || !isPositiveSafeInt(raw.id)) {
    throw new CommentApiError("评论字段格式异常。", 500, "invalid_comment_fields");
  }
  return { id: raw.id, author: parseCommentAuthor(raw.author) };
}

function parseReplyCount(raw: unknown): number {
  if (raw === undefined) return 0;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw new CommentApiError("评论字段格式异常。", 500, "invalid_comment_fields");
  }
  return raw;
}

function parseCommentImages(raw: unknown): CommentImageItem[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_IMAGES_PER_COMMENT) {
    throw new CommentApiError("评论字段格式异常。", 500, "invalid_comment_fields");
  }
  return raw.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      !SAFE_IMAGE_HEX_ID_RE.test(entry.id) ||
      typeof entry.url !== "string" ||
      !SAFE_COMMENT_IMAGE_URL_RE.test(entry.url) ||
      !isPositiveSafeInt(entry.width) ||
      entry.width > MAX_IMAGE_DIMENSION ||
      !isPositiveSafeInt(entry.height) ||
      entry.height > MAX_IMAGE_DIMENSION
    ) {
      throw new CommentApiError("评论字段格式异常。", 500, "invalid_comment_fields");
    }
    return {
      id: entry.id,
      url: entry.url,
      width: entry.width,
      height: entry.height,
    };
  });
}

interface ParsedCommentBase {
  id: number;
  body: string;
  images: CommentImageItem[];
  createdAt: string;
  canDelete: boolean;
  author: CommentAuthor;
  parentId: number | null;
  replyTo: CommentReplyTarget | null;
}

function parseCommentBase(raw: unknown): ParsedCommentBase {
  if (!isRecord(raw)) {
    throw new CommentApiError("评论数据格式异常。", 500, "invalid_comment_item");
  }
  const author = parseCommentAuthor(raw.author);
  const { id, body, bodyIsPlaceholder, createdAt, canDelete } = raw;

  if (
    !isPositiveSafeInt(id) ||
    typeof body !== "string" ||
    (bodyIsPlaceholder !== undefined && typeof bodyIsPlaceholder !== "boolean") ||
    typeof createdAt !== "string" ||
    typeof canDelete !== "boolean"
  ) {
    throw new CommentApiError("评论字段格式异常。", 500, "invalid_comment_fields");
  }

  const images = parseCommentImages(raw.images);

  return {
    id,
    body: bodyIsPlaceholder === true && images.length > 0 ? "" : body,
    images,
    createdAt,
    canDelete,
    author,
    parentId: parseOptionalCommentId(raw.parentId),
    replyTo: parseReplyTarget(raw.replyTo),
  };
}

/** 最新回复只解析一层：它自身的回复数与最新回复一律归零 / 置空。 */
function parseLatestReply(raw: unknown): CommentItem {
  return { ...parseCommentBase(raw), replyCount: 0, latestReply: null };
}

export function parseCommentItem(raw: unknown): CommentItem {
  const base = parseCommentBase(raw);
  const rawRecord = raw as Record<string, unknown>;

  return {
    ...base,
    replyCount: parseReplyCount(rawRecord.replyCount),
    latestReply:
      rawRecord.latestReply === undefined || rawRecord.latestReply === null
        ? null
        : parseLatestReply(rawRecord.latestReply),
  };
}

export async function fetchViewerSession(signal?: AbortSignal): Promise<ViewerSession> {
  const response = await fetch("/api/me/", {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
  const data = await readJsonOrThrow(response, signal);

  let user: SessionUser | null = null;
  if (data.user !== null) {
    if (
      !isRecord(data.user) ||
      !isPositiveSafeInt(data.user.id) ||
      typeof data.user.displayName !== "string" ||
      typeof data.user.isCommentAdmin !== "boolean"
    ) {
      throw new CommentApiError("会话身份数据格式异常。", 500, "invalid_viewer_user");
    }
    user = {
      id: data.user.id,
      displayName: data.user.displayName,
      isCommentAdmin: data.user.isCommentAdmin,
      ...(isValidAvatarColor(data.user.avatarColor)
        ? { avatarColor: data.user.avatarColor }
        : {}),
      ...(isValidAdminUrl(data.user.adminUrl)
        ? { adminUrl: data.user.adminUrl }
        : {}),
    };
  }

  const guestCommentImagesAllowed =
    data.guestCommentImagesAllowed === undefined
      ? data.guestCommentsAllowed
      : data.guestCommentImagesAllowed;

  if (
    typeof data.csrfToken !== "string" ||
    typeof data.guestCommentsAllowed !== "boolean" ||
    typeof guestCommentImagesAllowed !== "boolean"
  ) {
    throw new CommentApiError("会话配置数据格式异常。", 500, "invalid_viewer_session");
  }

  return {
    user,
    csrfToken: data.csrfToken,
    guestCommentsAllowed: data.guestCommentsAllowed,
    guestCommentImagesAllowed,
  };
}

export interface FetchNoteCommentsOptions {
  before?: number;
  signal?: AbortSignal;
}

export async function fetchNoteComments(
  slug: string,
  options: FetchNoteCommentsOptions = {},
): Promise<CommentListPage> {
  assertValidNoteSlug(slug);
  if (options.before !== undefined && !isPositiveSafeInt(options.before)) {
    throw new CommentApiError("分页游标参数无效。", 400, "invalid_cursor");
  }

  const encodedSlug = encodeURIComponent(slug);
  const query =
    options.before !== undefined
      ? `?before=${encodeURIComponent(String(options.before))}`
      : "";
  const response = await fetch(`/api/notes/${encodedSlug}/comments/${query}`, {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal: options.signal,
  });
  const data = await readJsonOrThrow(response, options.signal);

  // 旧后端不返回能力标记时按不支持处理。
  const repliesEnabled = data.repliesEnabled === undefined ? false : data.repliesEnabled;
  const imagesEnabled = data.imagesEnabled === undefined ? false : data.imagesEnabled;

  if (
    !Array.isArray(data.items) ||
    (data.nextBefore !== null && !isPositiveSafeInt(data.nextBefore)) ||
    typeof repliesEnabled !== "boolean" ||
    typeof imagesEnabled !== "boolean"
  ) {
    throw new CommentApiError("评论列表结构异常。", 500, "invalid_comment_page");
  }

  return {
    items: data.items.map(parseCommentItem),
    nextBefore: data.nextBefore,
    repliesEnabled,
    imagesEnabled,
  };
}

export interface FetchCommentRepliesOptions {
  after?: number;
  signal?: AbortSignal;
}

/** 读取某个根评论下的回复列表与权威根摘要。 */
export async function fetchCommentReplies(
  rootId: number,
  options: FetchCommentRepliesOptions = {},
): Promise<CommentReplyPage> {
  if (!isPositiveSafeInt(rootId)) {
    throw new CommentApiError("未找到对应的评论。", 404, "comment_not_found");
  }
  if (options.after !== undefined && !isPositiveSafeInt(options.after)) {
    throw new CommentApiError("分页游标参数无效。", 400, "invalid_cursor");
  }

  const encodedId = encodeURIComponent(String(rootId));
  const query =
    options.after !== undefined
      ? "?after=" + encodeURIComponent(String(options.after))
      : "";
  const response = await fetch("/api/comments/" + encodedId + "/replies/" + query, {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal: options.signal,
  });
  const data = await readJsonOrThrow(response, options.signal);

  if (
    !isRecord(data.root) ||
    !Array.isArray(data.items) ||
    (data.nextAfter !== null && !isPositiveSafeInt(data.nextAfter))
  ) {
    throw new CommentApiError("回复列表结构异常。", 500, "invalid_comment_page");
  }

  return {
    root: parseCommentItem(data.root),
    items: data.items.map(parseCommentItem),
    nextAfter: data.nextAfter,
  };
}

/** 组装发表请求体：回复根评论时省略 replyToId 键，后端不接受 null。 */
function buildCreateCommentPayload(
  input: CreateNoteCommentInput,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    body: input.body,
    expectedAuthorKind: input.expectedAuthorKind,
    website: input.website ?? "",
  };
  if (input.parentId !== undefined) {
    payload.parentId = input.parentId;
  }
  if (isPositiveSafeInt(input.replyToId)) {
    payload.replyToId = input.replyToId;
  }
  if (Array.isArray(input.imageTokens) && input.imageTokens.length > 0) {
    payload.imageTokens = input.imageTokens;
  }
  return payload;
}

export async function uploadCommentImage(
  slug: string,
  file: File,
  expectedAuthorKind: CommentAuthorKind,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<UploadedCommentImage> {
  assertValidNoteSlug(slug);
  const token = csrfToken.trim();
  if (!token) {
    throw new CommentApiError(
      "安全令牌尚未就绪，请刷新重试。",
      400,
      "missing_csrf_token",
    );
  }

  const form = new FormData();
  form.append("slug", slug);
  form.append("expectedAuthorKind", expectedAuthorKind);
  form.append("image", file);

  const response = await fetch("/api/comments/images/", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "X-CSRFToken": token,
    },
    body: form,
    signal,
  });
  const data = await readJsonOrThrow(response, signal);
  if (
    typeof data.uploadToken !== "string" ||
    !SAFE_IMAGE_HEX_ID_RE.test(data.uploadToken) ||
    !isPositiveSafeInt(data.width) ||
    data.width > MAX_IMAGE_DIMENSION ||
    !isPositiveSafeInt(data.height) ||
    data.height > MAX_IMAGE_DIMENSION ||
    !isPositiveSafeInt(data.sizeBytes)
  ) {
    throw new CommentApiError(
      "图片上传响应结构异常，请稍后重试。",
      500,
      "invalid_upload_response",
    );
  }
  return {
    uploadToken: data.uploadToken,
    width: data.width,
    height: data.height,
    sizeBytes: data.sizeBytes,
  };
}

export async function createNoteComment(
  slug: string,
  input: CreateNoteCommentInput,
  csrfToken: string,
  signal?: AbortSignal,
): Promise<CommentItem> {
  assertValidNoteSlug(slug);
  const token = csrfToken.trim();
  if (!token) {
    throw new CommentApiError(
      "安全令牌尚未就绪，请刷新重试。",
      400,
      "missing_csrf_token",
    );
  }

  const encodedSlug = encodeURIComponent(slug);
  const response = await fetch(`/api/notes/${encodedSlug}/comments/`, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-CSRFToken": token,
    },
    body: JSON.stringify(buildCreateCommentPayload(input)),
    signal,
  });
  const data = await readJsonOrThrow(response, signal);
  return parseCommentItem(data);
}

export async function deleteComment(
  commentId: number,
  csrfToken: string,
  signal?: AbortSignal,
  expectedReplyCount?: number,
): Promise<void> {
  if (!isPositiveSafeInt(commentId)) {
    throw new CommentApiError("未找到对应的评论。", 404, "comment_not_found");
  }
  const token = csrfToken.trim();
  if (!token) {
    throw new CommentApiError(
      "安全令牌尚未就绪，请刷新重试。",
      400,
      "missing_csrf_token",
    );
  }

  const encodedId = encodeURIComponent(String(commentId));
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-CSRFToken": token,
  };
  const request: RequestInit = {
    method: "POST",
    credentials: "same-origin",
    headers,
    signal,
  };
  if (expectedReplyCount !== undefined) {
    // 服务端对非空请求体强制要求 application/json，否则直接 400。
    headers["Content-Type"] = "application/json";
    request.body = JSON.stringify({ expectedReplyCount });
  }

  const response = await fetch(`/api/comments/${encodedId}/delete/`, request);

  if (response.status === 204) {
    return;
  }
  if (!response.ok) {
    await readJsonOrThrow(response, signal);
  }
  throw new CommentApiError(
    "服务响应状态异常，请稍后重试。",
    response.status,
    "unexpected_delete_status",
  );
}

/** 草稿存储键：根评论用 slug，回复草稿用 scope（如 "reply:12"）区分。 */
function draftStorageKey(slug: string, scope?: string): string {
  return scope
    ? `${DRAFT_STORAGE_PREFIX}${slug}:${scope}`
    : `${DRAFT_STORAGE_PREFIX}${slug}`;
}

export function readCommentDraft(slug: string, scope?: string): string {
  if (!slug) return "";
  try {
    return globalThis.sessionStorage?.getItem(draftStorageKey(slug, scope)) ?? "";
  } catch {
    return "";
  }
}

export function writeCommentDraft(slug: string, draft: string, scope?: string): void {
  if (!slug) return;
  const key = draftStorageKey(slug, scope);
  try {
    if (draft) {
      globalThis.sessionStorage?.setItem(key, draft);
    } else {
      globalThis.sessionStorage?.removeItem(key);
    }
  } catch {
    // sessionStorage 被隐私模式禁用或配额满时静默退化为内存态草稿
  }
}
