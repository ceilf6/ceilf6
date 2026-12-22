import {
  CreationApiError,
  parseJsonOrThrow,
  postCreationJsonWithCsrf,
  type PostCreationJsonOptions,
} from "./creation";
import {
  MAX_CUSTOM_TAGS_POOL,
  MAX_PROMPT_SAVE_CHARS,
  codePointLength,
  isPresetInspirationTag,
  isValidInspirationSourceId,
  normalizeSourceMetaForSave,
  normalizeSparkRecordFields,
  sanitizeTagText,
  type InspirationSourceMeta,
  type NormalizedSparkSourceMeta,
} from "./randomInspiration";

export const EXPLICIT_LOGOUT_EVENT = "wangjinghong:explicit-logout";

export const SINGLE_REQUEST_HARD_MAX_BYTES = 48_000;
export const BATCH_TARGET_UTF8_BYTES = 24_000;
export const MAX_ITEMS_PER_SAVE = 10;
export const MAX_CUSTOM_TAGS_PER_SAVE = 50;
export const MAX_GUEST_PENDING_ITEMS = 20;

export const GUEST_UNCLAIMED_STORAGE_KEY =
  "wangjinghong:creation-random-guest-unclaimed:v1";
const CLAIMED_BATCHES_STORAGE_PREFIX =
  "wangjinghong:creation-random-claimed-batches:v1:";
const USER_UNSYNCED_STORAGE_PREFIX =
  "wangjinghong:creation-random-user-unsynced:v1:";

export interface SparkRecordDto {
  readonly entryKey: string;
  readonly recordRev: number;
  readonly promptText: string;
  readonly sparkText: string;
  readonly isVerbatim: boolean;
  readonly tags: readonly string[];
  readonly sourceMeta: NormalizedSparkSourceMeta | null;
  readonly updatedAt: string;
}

export type SparkDeltaItem =
  | {
      readonly entryKey: string;
      readonly isDeleted: true;
    }
  | (SparkRecordDto & {
      readonly isDeleted: false;
    });

export interface RandomSparkStateResponse {
  readonly items: SparkRecordDto[];
  readonly deltaItems: SparkDeltaItem[];
  readonly deltaNextCursor: string | null;
  readonly nextCursor: string | null;
  readonly totalCount: number;
  readonly headSortTs: string;
  readonly listRevision: number;
  readonly clearEpoch: number;
  readonly reset: boolean;
  readonly customTags?: string[];
}

export interface SaveSparkRecordInput {
  readonly entryKey: string;
  readonly baseRev: number;
  readonly promptText: string;
  readonly sparkText: string;
  readonly isVerbatim: boolean;
  readonly tags: readonly string[];
  readonly sourceMeta:
    | InspirationSourceMeta
    | NormalizedSparkSourceMeta
    | null;
}

export type SaveRecordOutcome =
  | "applied"
  | "unchanged"
  | "conflict"
  | "deleted";

export interface SaveSparkRecordResultItem {
  readonly entryKey: string;
  readonly outcome: SaveRecordOutcome;
  readonly item: SparkRecordDto | null;
}

export interface SaveRandomSparkRecordsResponse {
  readonly results: SaveSparkRecordResultItem[];
  readonly customTags: string[];
  readonly acceptedCustomTags: string[];
  readonly overflowCustomTags: string[];
  readonly totalCount: number;
  readonly prevHeadSortTs: string;
  readonly headSortTs: string;
  readonly listRevision: number;
  readonly clearEpoch: number;
}

export interface DeleteRandomSparkRecordsResponse {
  readonly deletedCount: number;
  readonly totalCount: number;
  readonly prevHeadSortTs: string;
  readonly headSortTs: string;
  readonly listRevision: number;
  readonly clearEpoch: number;
}

export interface MutateRandomSparkTagResponse {
  readonly tag: string;
  readonly customTags: string[];
}

export interface GuestSparkItem {
  readonly entryKey: string;
  readonly promptText: string;
  readonly sparkText: string;
  readonly isVerbatim: boolean;
  readonly tags: readonly string[];
  readonly sourceMeta: NormalizedSparkSourceMeta | null;
  readonly updatedAt: string;
}

export interface GuestPendingBucket {
  readonly items: GuestSparkItem[];
  readonly customTags: string[];
}

export interface ClaimedGuestBatch {
  readonly batchId: string;
  readonly userId: number;
  readonly boundClearEpoch: number | null;
  readonly dispatchedEntryKeys: string[];
  readonly items: GuestSparkItem[];
  readonly customTags: string[];
}

export type SparkSyncState = "pending" | "saving" | "conflict" | "failed";

export interface PersistedUnsyncedDraft {
  readonly entryKey: string;
  readonly baseRev: number;
  readonly editChainId: string;
  readonly localEditSeq: number;
  readonly promptText: string;
  readonly sparkText: string;
  readonly isVerbatim: boolean;
  readonly tags: readonly string[];
  readonly sourceMeta: NormalizedSparkSourceMeta | null;
  readonly updatedAt: string;
  readonly syncState: SparkSyncState;
  readonly errorMessage?: string;
  readonly conflictServerItem?: SparkRecordDto | null;
  readonly staleClearEpoch?: boolean;
  readonly dispatchedClearEpoch?: number | null;
  readonly sentFingerprints?: readonly string[];
}

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSourceMetaDto(raw: unknown): NormalizedSparkSourceMeta | null {
  if (!isRecord(raw) || !isValidInspirationSourceId(raw.sourceId)) {
    return null;
  }
  return normalizeSourceMetaForSave({
    sourceId: raw.sourceId,
    sourceLabel: typeof raw.sourceLabel === "string" ? raw.sourceLabel : "",
    detail: typeof raw.detail === "string" ? raw.detail : "",
    url: typeof raw.url === "string" ? raw.url : "",
  });
}

export function parseSparkRecordDto(raw: unknown): SparkRecordDto | null {
  if (!isRecord(raw)) return null;
  const entryKey = typeof raw.entryKey === "string" ? raw.entryKey.trim() : "";
  if (!entryKey) return null;
  const recordRev =
    typeof raw.recordRev === "number" &&
    Number.isSafeInteger(raw.recordRev) &&
    raw.recordRev >= 1
      ? raw.recordRev
      : 1;
  const promptText = typeof raw.promptText === "string" ? raw.promptText : "";
  const sparkText = typeof raw.sparkText === "string" ? raw.sparkText : "";
  const isVerbatim = Boolean(raw.isVerbatim);
  const tags = Array.isArray(raw.tags)
    ? raw.tags
        .filter((t): t is string => typeof t === "string")
        .map((t) => sanitizeTagText(t))
        .filter(Boolean)
    : [];
  const sourceMeta = parseSourceMetaDto(raw.sourceMeta);
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt
      ? raw.updatedAt
      : new Date().toISOString();

  return {
    entryKey,
    recordRev,
    promptText,
    sparkText,
    isVerbatim,
    tags,
    sourceMeta,
    updatedAt,
  };
}

function parseDeltaItem(raw: unknown): SparkDeltaItem | null {
  if (!isRecord(raw)) return null;
  const entryKey = typeof raw.entryKey === "string" ? raw.entryKey.trim() : "";
  if (!entryKey) return null;
  if (raw.isDeleted === true) {
    return { entryKey, isDeleted: true };
  }
  const dto = parseSparkRecordDto(raw);
  if (!dto) return null;
  return { ...dto, isDeleted: false };
}

function parseDecimalUintStr(raw: unknown, fallback = "0"): string {
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    return raw;
  }
  if (
    typeof raw === "number" &&
    Number.isSafeInteger(raw) &&
    raw >= 0
  ) {
    return String(raw);
  }
  return fallback;
}

function parseNonNegInt(raw: unknown, fallback = 0): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? raw
    : fallback;
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = sanitizeTagText(item);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export interface FetchRandomSparkStateParams {
  readonly expectedUserId?: number;
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly deltaCursor?: string | null;
  readonly knownClearEpoch?: number;
  readonly knownHeadTs?: string;
}

export async function fetchRandomSparkState(
  params: FetchRandomSparkStateParams = {},
  signal?: AbortSignal,
): Promise<RandomSparkStateResponse> {
  const qs = new URLSearchParams();
  if (params.expectedUserId !== undefined) {
    qs.set("expectedUserId", String(params.expectedUserId));
  }
  if (params.limit !== undefined) {
    qs.set("limit", String(params.limit));
  }
  if (params.cursor) {
    qs.set("cursor", params.cursor);
  }
  if (params.deltaCursor) {
    qs.set("deltaCursor", params.deltaCursor);
  }
  if (params.knownClearEpoch !== undefined) {
    qs.set("knownClearEpoch", String(params.knownClearEpoch));
  }
  if (params.knownHeadTs !== undefined && params.knownHeadTs !== "") {
    qs.set("knownHeadTs", params.knownHeadTs);
  }

  const queryStr = qs.toString();
  const url = `/api/creation/random/state/${queryStr ? `?${queryStr}` : ""}`;
  const response = await fetch(url, {
    method: "GET",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
  const data = await parseJsonOrThrow(response);

  const items = Array.isArray(data.items)
    ? data.items
        .map((it) => parseSparkRecordDto(it))
        .filter((it): it is SparkRecordDto => it !== null)
    : [];
  const deltaItems = Array.isArray(data.deltaItems)
    ? data.deltaItems
        .map((it) => parseDeltaItem(it))
        .filter((it): it is SparkDeltaItem => it !== null)
    : [];

  return {
    items,
    deltaItems,
    deltaNextCursor:
      typeof data.deltaNextCursor === "string" && data.deltaNextCursor
        ? data.deltaNextCursor
        : null,
    nextCursor:
      typeof data.nextCursor === "string" && data.nextCursor
        ? data.nextCursor
        : null,
    totalCount: parseNonNegInt(data.totalCount),
    headSortTs: parseDecimalUintStr(data.headSortTs),
    listRevision: parseNonNegInt(data.listRevision),
    clearEpoch: parseNonNegInt(data.clearEpoch),
    reset: Boolean(data.reset),
    ...(Array.isArray(data.customTags)
      ? { customTags: parseStringArray(data.customTags) }
      : {}),
  };
}

/**
 * 拉取首屏/向下翻页的同时，自动沿 `deltaNextCursor` 循环拉完 `knownHeadTs` 之上的全部分页增量：
 * - 多页增量期间固定保留第 1 页快照的 `headSortTs` / `listRevision`，确保第 1 页与第 2 页之间并发写入的新水位在下一轮增量补拉中零遗漏；
 * - 若后续增量页检测到 `clearEpoch` 跳变（`reset: true`），立即返回最新的重置响应。
 */
export async function fetchAllRandomSparkDeltas(
  params: FetchRandomSparkStateParams,
  signal?: AbortSignal,
): Promise<RandomSparkStateResponse> {
  const first = await fetchRandomSparkState(params, signal);
  if (first.reset || !first.deltaNextCursor || !params.knownHeadTs) {
    return first;
  }

  const allDeltas: SparkDeltaItem[] = [...first.deltaItems];
  const seenDeltaKeys = new Set<string>(allDeltas.map((d) => d.entryKey));
  const visitedDeltaCursors = new Set<string>();
  let deltaCursor: string | null = first.deltaNextCursor;

  while (deltaCursor) {
    if (visitedDeltaCursors.has(deltaCursor)) {
      throw new CreationApiError(
        "增量同步游标异常未推进。",
        500,
        "stalled_delta_cursor",
      );
    }
    visitedDeltaCursors.add(deltaCursor);

    const nextDeltaPage = await fetchRandomSparkState(
      {
        expectedUserId: params.expectedUserId,
        limit: 0,
        knownClearEpoch: first.clearEpoch,
        knownHeadTs: params.knownHeadTs,
        deltaCursor,
      },
      signal,
    );
    if (nextDeltaPage.reset || nextDeltaPage.clearEpoch !== first.clearEpoch) {
      const fallback = await fetchRandomSparkState(
        {
          expectedUserId: params.expectedUserId,
          limit: Math.max(params.limit ?? 12, 12),
        },
        signal,
      );
      return {
        ...fallback,
        reset: true,
      };
    }
    for (const d of nextDeltaPage.deltaItems) {
      if (!seenDeltaKeys.has(d.entryKey)) {
        seenDeltaKeys.add(d.entryKey);
        allDeltas.push(d);
      }
    }
    deltaCursor = nextDeltaPage.deltaNextCursor;
  }

  return {
    ...first,
    deltaItems: allDeltas,
    deltaNextCursor: null,
  };
}

export interface SaveRandomSparkPayload {
  readonly expectedUserId: number;
  readonly clearEpoch: number;
  readonly items: readonly SaveSparkRecordInput[];
  readonly customTags?: readonly string[];
}

export function serializeSavePayload(payload: SaveRandomSparkPayload): string {
  const normalizedItems = payload.items.map((item) => {
    const norm = normalizeSparkRecordFields(item);
    return {
      entryKey: item.entryKey,
      baseRev: item.baseRev,
      promptText: norm.promptText,
      sparkText: norm.sparkText,
      isVerbatim: norm.isVerbatim,
      tags: norm.tags,
      sourceMeta: norm.sourceMeta,
    };
  });
  const wireObj: Record<string, unknown> = {
    expectedUserId: payload.expectedUserId,
    clearEpoch: payload.clearEpoch,
    items: normalizedItems,
  };
  if (payload.customTags !== undefined) {
    wireObj.customTags = payload.customTags
      .map((t) => sanitizeTagText(t))
      .filter((t) => Boolean(t) && !isPresetInspirationTag(t));
  }
  return JSON.stringify(wireObj);
}

export function measureSavePayloadBytes(payload: SaveRandomSparkPayload): number {
  return utf8ByteLength(serializeSavePayload(payload));
}

export async function saveRandomSparkRecords(
  payload: SaveRandomSparkPayload,
  options: PostCreationJsonOptions = {},
): Promise<SaveRandomSparkRecordsResponse> {
  const serialized = serializeSavePayload(payload);
  const byteLen = utf8ByteLength(serialized);
  if (byteLen > SINGLE_REQUEST_HARD_MAX_BYTES) {
    throw new CreationApiError(
      "单条灵感文本体积超出同步上限（48 KB），已保留在本地供复制使用。",
      413,
      "payload_too_large",
    );
  }

  const data = await postCreationJsonWithCsrf(
    "/api/creation/random/records/save/",
    serialized,
    {
      ...options,
      expectedUserId: payload.expectedUserId,
    },
  );

  const results: SaveSparkRecordResultItem[] = Array.isArray(data.results)
    ? data.results
        .map((raw): SaveSparkRecordResultItem | null => {
          if (!isRecord(raw) || typeof raw.entryKey !== "string") return null;
          const outcome: SaveRecordOutcome =
            raw.outcome === "applied" ||
            raw.outcome === "unchanged" ||
            raw.outcome === "conflict" ||
            raw.outcome === "deleted"
              ? raw.outcome
              : "applied";
          return {
            entryKey: raw.entryKey,
            outcome,
            item: raw.item ? parseSparkRecordDto(raw.item) : null,
          };
        })
        .filter((it): it is SaveSparkRecordResultItem => it !== null)
    : [];

  return {
    results,
    customTags: parseStringArray(data.customTags),
    acceptedCustomTags: parseStringArray(data.acceptedCustomTags),
    overflowCustomTags: parseStringArray(data.overflowCustomTags),
    totalCount: parseNonNegInt(data.totalCount),
    prevHeadSortTs: parseDecimalUintStr(data.prevHeadSortTs),
    headSortTs: parseDecimalUintStr(data.headSortTs),
    listRevision: parseNonNegInt(data.listRevision),
    clearEpoch: parseNonNegInt(data.clearEpoch),
  };
}

export async function deleteRandomSparkRecord(
  params: { readonly expectedUserId: number; readonly entryKey: string },
  options: PostCreationJsonOptions = {},
): Promise<DeleteRandomSparkRecordsResponse> {
  const data = await postCreationJsonWithCsrf(
    "/api/creation/random/records/delete/",
    {
      expectedUserId: params.expectedUserId,
      entryKey: params.entryKey,
    },
    {
      ...options,
      expectedUserId: params.expectedUserId,
    },
  );
  return {
    deletedCount: parseNonNegInt(data.deletedCount),
    totalCount: parseNonNegInt(data.totalCount),
    prevHeadSortTs: parseDecimalUintStr(data.prevHeadSortTs),
    headSortTs: parseDecimalUintStr(data.headSortTs),
    listRevision: parseNonNegInt(data.listRevision),
    clearEpoch: parseNonNegInt(data.clearEpoch),
  };
}

export async function clearAllRandomSparkRecords(
  params: { readonly expectedUserId: number },
  options: PostCreationJsonOptions = {},
): Promise<DeleteRandomSparkRecordsResponse> {
  const data = await postCreationJsonWithCsrf(
    "/api/creation/random/records/delete/",
    {
      expectedUserId: params.expectedUserId,
      clearAll: true,
    },
    {
      ...options,
      expectedUserId: params.expectedUserId,
    },
  );
  return {
    deletedCount: parseNonNegInt(data.deletedCount),
    totalCount: parseNonNegInt(data.totalCount),
    prevHeadSortTs: parseDecimalUintStr(data.prevHeadSortTs),
    headSortTs: parseDecimalUintStr(data.headSortTs),
    listRevision: parseNonNegInt(data.listRevision),
    clearEpoch: parseNonNegInt(data.clearEpoch),
  };
}

export async function mutateRandomSparkCustomTag(
  params: {
    readonly expectedUserId: number;
    readonly action: "add" | "remove";
    readonly tag: string;
  },
  options: PostCreationJsonOptions = {},
): Promise<MutateRandomSparkTagResponse> {
  const data = await postCreationJsonWithCsrf(
    "/api/creation/random/tags/",
    {
      expectedUserId: params.expectedUserId,
      action: params.action,
      tag: params.tag,
    },
    {
      ...options,
      expectedUserId: params.expectedUserId,
    },
  );
  return {
    tag: typeof data.tag === "string" ? data.tag : sanitizeTagText(params.tag),
    customTags: parseStringArray(data.customTags),
  };
}

function getSafeSessionStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function readJsonStorage(key: string): unknown {
  const storage = getSafeSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJsonStorage(key: string, value: unknown): void {
  const storage = getSafeSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // 忽略隐私模式配额受限异常，保持内存态可用
  }
}

function removeStorageKey(key: string): void {
  const storage = getSafeSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // ignore
  }
}

function parseGuestSparkItem(raw: unknown): GuestSparkItem | null {
  if (!isRecord(raw)) return null;
  const entryKey = typeof raw.entryKey === "string" ? raw.entryKey.trim() : "";
  if (!entryKey) return null;
  const norm = normalizeSparkRecordFields({
    promptText: typeof raw.promptText === "string" ? raw.promptText : "",
    sparkText: typeof raw.sparkText === "string" ? raw.sparkText : "",
    isVerbatim: Boolean(raw.isVerbatim),
    tags: Array.isArray(raw.tags)
      ? raw.tags.filter((t): t is string => typeof t === "string")
      : [],
    sourceMeta: parseSourceMetaDto(raw.sourceMeta),
  });
  if (!norm.promptText) return null;
  return {
    entryKey,
    promptText: norm.promptText,
    sparkText: norm.sparkText,
    isVerbatim: norm.isVerbatim,
    tags: norm.tags,
    sourceMeta: norm.sourceMeta,
    updatedAt:
      typeof raw.updatedAt === "string" && raw.updatedAt
        ? raw.updatedAt
        : new Date().toISOString(),
  };
}

export function readGuestUnclaimed(): GuestPendingBucket {
  const parsed = readJsonStorage(GUEST_UNCLAIMED_STORAGE_KEY);
  if (!isRecord(parsed)) {
    return { items: [], customTags: [] };
  }
  const items = Array.isArray(parsed.items)
    ? parsed.items
        .map((it) => parseGuestSparkItem(it))
        .filter((it): it is GuestSparkItem => it !== null)
        .slice(-MAX_GUEST_PENDING_ITEMS)
    : [];
  const customTags = parseStringArray(parsed.customTags)
    .filter((t) => !isPresetInspirationTag(t))
    .slice(0, MAX_CUSTOM_TAGS_POOL);
  return { items, customTags };
}

export function writeGuestUnclaimed(bucket: GuestPendingBucket): void {
  const items = bucket.items.slice(-MAX_GUEST_PENDING_ITEMS);
  const customTags = bucket.customTags
    .map((t) => sanitizeTagText(t))
    .filter((t) => Boolean(t) && !isPresetInspirationTag(t))
    .slice(0, MAX_CUSTOM_TAGS_POOL);
  if (items.length === 0 && customTags.length === 0) {
    removeStorageKey(GUEST_UNCLAIMED_STORAGE_KEY);
    return;
  }
  writeJsonStorage(GUEST_UNCLAIMED_STORAGE_KEY, { items, customTags });
}

export function upsertGuestUnclaimedItem(
  item: GuestSparkItem,
): GuestPendingBucket {
  const prev = readGuestUnclaimed();
  const filtered = prev.items.filter((it) => it.entryKey !== item.entryKey);
  const next: GuestPendingBucket = {
    items: [...filtered, item].slice(-MAX_GUEST_PENDING_ITEMS),
    customTags: prev.customTags,
  };
  writeGuestUnclaimed(next);
  return next;
}

export function removeGuestUnclaimedItem(entryKey: string): GuestPendingBucket {
  const prev = readGuestUnclaimed();
  const next: GuestPendingBucket = {
    items: prev.items.filter((it) => it.entryKey !== entryKey),
    customTags: prev.customTags,
  };
  writeGuestUnclaimed(next);
  return next;
}

export function clearGuestUnclaimedItemsOnly(): GuestPendingBucket {
  const prev = readGuestUnclaimed();
  const next: GuestPendingBucket = {
    items: [],
    customTags: prev.customTags,
  };
  writeGuestUnclaimed(next);
  return next;
}

export function setGuestUnclaimedCustomTags(
  customTags: readonly string[],
): GuestPendingBucket {
  const prev = readGuestUnclaimed();
  const next: GuestPendingBucket = {
    items: prev.items,
    customTags: [...customTags],
  };
  writeGuestUnclaimed(next);
  return next;
}

export function claimedBatchesStorageKey(userId: number): string {
  return `${CLAIMED_BATCHES_STORAGE_PREFIX}${userId}`;
}

export function userUnsyncedStorageKey(userId: number): string {
  return `${USER_UNSYNCED_STORAGE_PREFIX}${userId}`;
}

export function readClaimedBatchesForUser(userId: number): ClaimedGuestBatch[] {
  const parsed = readJsonStorage(claimedBatchesStorageKey(userId));
  if (!Array.isArray(parsed)) return [];
  const out: ClaimedGuestBatch[] = [];
  for (const raw of parsed) {
    if (!isRecord(raw) || raw.userId !== userId) continue;
    const items = Array.isArray(raw.items)
      ? raw.items
          .map((it) => parseGuestSparkItem(it))
          .filter((it): it is GuestSparkItem => it !== null)
      : [];
    const customTags = parseStringArray(raw.customTags).filter(
      (t) => !isPresetInspirationTag(t),
    );
    if (items.length === 0 && customTags.length === 0) continue;
    const boundClearEpoch =
      typeof raw.boundClearEpoch === "number" &&
      Number.isSafeInteger(raw.boundClearEpoch) &&
      raw.boundClearEpoch >= 0
        ? raw.boundClearEpoch
        : null;
    const dispatchedEntryKeys = Array.isArray(raw.dispatchedEntryKeys)
      ? raw.dispatchedEntryKeys.filter(
          (k): k is string => typeof k === "string" && k.length > 0,
        )
      : [];
    out.push({
      batchId:
        typeof raw.batchId === "string" && raw.batchId
          ? raw.batchId
          : `batch_${Date.now()}`,
      userId,
      boundClearEpoch,
      dispatchedEntryKeys,
      items,
      customTags,
    });
  }
  return out;
}

export function writeClaimedBatchesForUser(
  userId: number,
  batches: readonly ClaimedGuestBatch[],
): void {
  const nonEmpty = batches.filter(
    (b) => b.items.length > 0 || b.customTags.length > 0,
  );
  const key = claimedBatchesStorageKey(userId);
  if (nonEmpty.length === 0) {
    removeStorageKey(key);
    return;
  }
  writeJsonStorage(key, nonEmpty);
}

/**
 * 将当前未认领的访客暂存原子转入指定登录账号 `userId` 的专属认领队列，并清空 `unclaimed`：
 * - 其他账号已认领但未传完的批次各自独立存储在 `claimed-batches:v1:${otherId}`，互不干扰、不串号；
 * - 若当前账号已有未绑代次或同代次的尾部批次，去重追加；否则追加新批次（`boundClearEpoch: null`）。
 */
export function claimGuestUnclaimedForUser(
  userId: number,
): ClaimedGuestBatch[] {
  const unclaimed = readGuestUnclaimed();
  const existing = readClaimedBatchesForUser(userId);
  if (unclaimed.items.length === 0 && unclaimed.customTags.length === 0) {
    return existing;
  }

  const existingKeys = new Set<string>();
  for (const b of existing) {
    for (const it of b.items) {
      existingKeys.add(it.entryKey);
    }
  }
  const freshItems = unclaimed.items.filter(
    (it) => !existingKeys.has(it.entryKey),
  );
  const freshTags = unclaimed.customTags;

  removeStorageKey(GUEST_UNCLAIMED_STORAGE_KEY);
  if (freshItems.length === 0 && freshTags.length === 0) {
    return existing;
  }

  const nextBatch: ClaimedGuestBatch = {
    batchId: `batch_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    userId,
    boundClearEpoch: null,
    dispatchedEntryKeys: [],
    items: freshItems,
    customTags: freshTags,
  };
  const updated = [...existing, nextBatch];
  writeClaimedBatchesForUser(userId, updated);
  return updated;
}

export interface PackedGuestSaveChunk {
  readonly items: SaveSparkRecordInput[];
  readonly customTags: string[];
}

/**
 * 按条目数（<= 10）、标签数（<= 50）、软目标体积（24 KB）与单大条上限（<= 48 KB）切分待保存块；
 * 若单条记录自身超过 48 KB 硬上限，单独归入 `oversizedItems` 以便直接转入本地 `failed` 而不阻塞其余记录。
 */
export function planGuestBatchChunks(params: {
  readonly userId: number;
  readonly clearEpoch: number;
  readonly items: readonly GuestSparkItem[];
  readonly customTags: readonly string[];
}): {
  readonly chunks: PackedGuestSaveChunk[];
  readonly oversizedItems: GuestSparkItem[];
  readonly invalidPromptItems: GuestSparkItem[];
} {
  const oversizedItems: GuestSparkItem[] = [];
  const invalidPromptItems: GuestSparkItem[] = [];
  const validInputs: SaveSparkRecordInput[] = [];

  for (const it of params.items) {
    const norm = normalizeSparkRecordFields(it);
    if (
      !norm.promptText ||
      codePointLength(norm.promptText) > MAX_PROMPT_SAVE_CHARS
    ) {
      invalidPromptItems.push(it);
      continue;
    }
    const candidate: SaveSparkRecordInput = {
      entryKey: it.entryKey,
      baseRev: 0,
      promptText: norm.promptText,
      sparkText: norm.sparkText,
      isVerbatim: norm.isVerbatim,
      tags: norm.tags,
      sourceMeta: norm.sourceMeta,
    };
    const soloBytes = measureSavePayloadBytes({
      expectedUserId: params.userId,
      clearEpoch: params.clearEpoch,
      items: [candidate],
    });
    if (soloBytes > SINGLE_REQUEST_HARD_MAX_BYTES) {
      oversizedItems.push(it);
    } else {
      validInputs.push(candidate);
    }
  }

  const tagSlices: string[][] = [];
  for (
    let idx = 0;
    idx < params.customTags.length;
    idx += MAX_CUSTOM_TAGS_PER_SAVE
  ) {
    tagSlices.push(params.customTags.slice(idx, idx + MAX_CUSTOM_TAGS_PER_SAVE));
  }

  const chunks: PackedGuestSaveChunk[] = [];
  let itemCursor = 0;
  let tagSliceCursor = 0;

  while (
    itemCursor < validInputs.length ||
    tagSliceCursor < tagSlices.length
  ) {
    const chunkTags =
      tagSliceCursor < tagSlices.length ? tagSlices[tagSliceCursor] : [];
    if (tagSliceCursor < tagSlices.length) {
      tagSliceCursor += 1;
    }

    const chunkItems: SaveSparkRecordInput[] = [];
    while (
      itemCursor < validInputs.length &&
      chunkItems.length < MAX_ITEMS_PER_SAVE
    ) {
      const nextItem = validInputs[itemCursor];
      const candidateItems = [...chunkItems, nextItem];
      const candidateBytes = measureSavePayloadBytes({
        expectedUserId: params.userId,
        clearEpoch: params.clearEpoch,
        items: candidateItems,
        ...(chunkTags.length > 0 ? { customTags: chunkTags } : {}),
      });
      if (chunkItems.length === 0) {
        if (
          candidateBytes > SINGLE_REQUEST_HARD_MAX_BYTES &&
          chunkTags.length > 0
        ) {
          // 当前片已带标签导致超 48 KB，则本片仅先发标签，条目留给下一片单独发送
          break;
        }
        chunkItems.push(nextItem);
        itemCursor += 1;
        if (candidateBytes >= BATCH_TARGET_UTF8_BYTES) {
          break;
        }
      } else {
        if (candidateBytes > BATCH_TARGET_UTF8_BYTES) {
          break;
        }
        chunkItems.push(nextItem);
        itemCursor += 1;
      }
    }

    if (chunkItems.length > 0 || chunkTags.length > 0) {
      chunks.push({ items: chunkItems, customTags: chunkTags });
    }
  }

  return { chunks, oversizedItems, invalidPromptItems };
}

export interface RejectedGuestChunkItem {
  readonly item: GuestSparkItem;
  readonly message: string;
}

export interface DrainClaimedBatchesResult {
  readonly appliedItems: SparkRecordDto[];
  readonly latestCustomTags: string[] | null;
  readonly overflowCustomTags: string[];
  readonly staleEpochItems: GuestSparkItem[];
  readonly oversizedItems: GuestSparkItem[];
  readonly invalidPromptItems: GuestSparkItem[];
  readonly rejectedChunkItems: RejectedGuestChunkItem[];
  readonly latestHeadSortTs: string | null;
  readonly latestPrevHeadSortTs: string | null;
  readonly allStepsContiguousFromHead: (initialHeadTs: string) => boolean;
  readonly latestListRevision: number | null;
  readonly latestClearEpoch: number;
  readonly latestTotalCount: number | null;
}

export async function drainClaimedGuestBatchesForUser(params: {
  readonly userId: number;
  readonly currentClearEpoch: number;
  readonly initialHeadSortTs: string;
  readonly csrfOptions: PostCreationJsonOptions;
}): Promise<DrainClaimedBatchesResult> {
  const pendingQueue: ClaimedGuestBatch[] = [
    ...readClaimedBatchesForUser(params.userId),
  ];
  const appliedItems: SparkRecordDto[] = [];
  let latestCustomTags: string[] | null = null;
  const overflowSet = new Set<string>();
  const staleEpochItems: GuestSparkItem[] = [];
  const oversizedItems: GuestSparkItem[] = [];
  const invalidPromptItems: GuestSparkItem[] = [];
  const rejectedChunkItems: RejectedGuestChunkItem[] = [];
  let latestHeadSortTs: string | null = null;
  let latestPrevHeadSortTs: string | null = null;
  let latestListRevision: number | null = null;
  let activeClearEpoch = params.currentClearEpoch;
  let latestTotalCount: number | null = null;
  let runningHead = params.initialHeadSortTs;
  let contiguous = true;

  const persistQueueSnapshot = () => {
    writeClaimedBatchesForUser(params.userId, pendingQueue);
  };

  while (pendingQueue.length > 0) {
    let batch = pendingQueue[0];

    if (
      batch.boundClearEpoch !== null &&
      batch.boundClearEpoch !== activeClearEpoch
    ) {
      // 合并中断期间发生过跨端「清空全部」：绝不静默重放复活旧记录，转出交由 unsyncedByKey 待用户显式确认
      staleEpochItems.push(...batch.items);
      pendingQueue.shift();
      persistQueueSnapshot();
      continue;
    }

    if (batch.boundClearEpoch === null) {
      batch = {
        ...batch,
        boundClearEpoch: activeClearEpoch,
      };
      pendingQueue[0] = batch;
      persistQueueSnapshot();
    }

    const planned = planGuestBatchChunks({
      userId: params.userId,
      clearEpoch: activeClearEpoch,
      items: batch.items,
      customTags: batch.customTags,
    });
    if (
      planned.oversizedItems.length > 0 ||
      planned.invalidPromptItems.length > 0
    ) {
      oversizedItems.push(...planned.oversizedItems);
      invalidPromptItems.push(...planned.invalidPromptItems);
      const isolateKeys = new Set([
        ...planned.oversizedItems.map((i) => i.entryKey),
        ...planned.invalidPromptItems.map((i) => i.entryKey),
      ]);
      batch = {
        ...batch,
        items: batch.items.filter((i) => !isolateKeys.has(i.entryKey)),
        dispatchedEntryKeys: batch.dispatchedEntryKeys.filter(
          (k) => !isolateKeys.has(k),
        ),
      };
      pendingQueue[0] = batch;
      persistQueueSnapshot();
    }

    let abortedToStaleEpoch = false;
    for (const chunk of planned.chunks) {
      const chunkKeys = chunk.items.map((i) => i.entryKey);
      if (chunkKeys.length > 0) {
        const nextDispatched = Array.from(
          new Set([...batch.dispatchedEntryKeys, ...chunkKeys]),
        );
        batch = { ...batch, dispatchedEntryKeys: nextDispatched };
        pendingQueue[0] = batch;
        persistQueueSnapshot();
      }

      try {
        const resp = await saveRandomSparkRecords(
          {
            expectedUserId: params.userId,
            clearEpoch: activeClearEpoch,
            items: chunk.items,
            ...(chunk.customTags.length > 0
              ? { customTags: chunk.customTags }
              : {}),
          },
          params.csrfOptions,
        );

        if (resp.prevHeadSortTs !== runningHead) {
          contiguous = false;
        }
        runningHead = resp.headSortTs;
        latestPrevHeadSortTs = resp.prevHeadSortTs;
        latestHeadSortTs = resp.headSortTs;
        latestListRevision = resp.listRevision;
        activeClearEpoch = resp.clearEpoch;
        latestTotalCount = resp.totalCount;
        latestCustomTags = resp.customTags;

        for (const ov of resp.overflowCustomTags) {
          overflowSet.add(ov);
        }
        for (const res of resp.results) {
          if (
            (res.outcome === "applied" || res.outcome === "unchanged") &&
            res.item
          ) {
            appliedItems.push(res.item);
          }
        }

        const doneKeys = new Set(chunkKeys);
        const handledTags = new Set([
          ...resp.acceptedCustomTags,
          ...resp.overflowCustomTags,
          ...resp.customTags,
        ]);
        batch = {
          ...batch,
          items: batch.items.filter((i) => !doneKeys.has(i.entryKey)),
          dispatchedEntryKeys: batch.dispatchedEntryKeys.filter(
            (k) => !doneKeys.has(k),
          ),
          customTags: batch.customTags.filter(
            (t) => !handledTags.has(t) && !isPresetInspirationTag(t),
          ),
        };
        pendingQueue[0] = batch;
        persistQueueSnapshot();
      } catch (err) {
        if (
          err instanceof CreationApiError &&
          err.status === 409 &&
          err.code === "stale_clear_epoch"
        ) {
          if (err.details?.clearEpoch !== undefined) {
            activeClearEpoch = err.details.clearEpoch;
          }
          if (err.details?.headSortTs !== undefined) {
            latestHeadSortTs = err.details.headSortTs;
            contiguous = false;
          }
          if (err.details?.listRevision !== undefined) {
            latestListRevision = err.details.listRevision;
          }
          if (err.details?.totalCount !== undefined) {
            latestTotalCount = err.details.totalCount;
          }
          staleEpochItems.push(...batch.items);
          pendingQueue.shift();
          persistQueueSnapshot();
          abortedToStaleEpoch = true;
          break;
        }

        if (
          err instanceof CreationApiError &&
          (err.status === 400 || err.status === 413 || err.status === 422)
        ) {
          // 确定性参数校验拒绝（如格式/长度不合规）：将该分片条目隔离转入本地 failed 草稿并继续后续分片，绝不阻塞整个队列
          const badKeySet = new Set(chunkKeys);
          const badTagSet = new Set(chunk.customTags);
          for (const item of batch.items) {
            if (badKeySet.has(item.entryKey)) {
              rejectedChunkItems.push({ item, message: err.message });
            }
          }
          batch = {
            ...batch,
            items: batch.items.filter((i) => !badKeySet.has(i.entryKey)),
            dispatchedEntryKeys: batch.dispatchedEntryKeys.filter(
              (k) => !badKeySet.has(k),
            ),
            customTags: batch.customTags.filter((t) => !badTagSet.has(t)),
          };
          pendingQueue[0] = batch;
          persistQueueSnapshot();
          continue;
        }

        // 瞬态网络或鉴权异常：原位保留队首剩余 batch 与全部后续批次落盘，供下次重试
        pendingQueue[0] = batch;
        persistQueueSnapshot();
        throw err;
      }
    }

    if (!abortedToStaleEpoch) {
      if (batch.items.length === 0 && batch.customTags.length === 0) {
        pendingQueue.shift();
      } else {
        pendingQueue[0] = batch;
      }
      persistQueueSnapshot();
    }
  }

  persistQueueSnapshot();

  return {
    appliedItems,
    latestCustomTags,
    overflowCustomTags: Array.from(overflowSet),
    staleEpochItems,
    oversizedItems,
    invalidPromptItems,
    rejectedChunkItems,
    latestHeadSortTs,
    latestPrevHeadSortTs,
    allStepsContiguousFromHead: (initHead: string) =>
      contiguous && initHead === params.initialHeadSortTs,
    latestListRevision,
    latestClearEpoch: activeClearEpoch,
    latestTotalCount,
  };
}

export function readUserUnsyncedDrafts(
  userId: number,
  currentClearEpoch?: number,
): PersistedUnsyncedDraft[] {
  const parsed = readJsonStorage(userUnsyncedStorageKey(userId));
  if (!Array.isArray(parsed)) return [];
  const out: PersistedUnsyncedDraft[] = [];
  for (const raw of parsed) {
    if (!isRecord(raw)) continue;
    const entryKey = typeof raw.entryKey === "string" ? raw.entryKey.trim() : "";
    if (!entryKey) continue;
    const norm = normalizeSparkRecordFields({
      promptText: typeof raw.promptText === "string" ? raw.promptText : "",
      sparkText: typeof raw.sparkText === "string" ? raw.sparkText : "",
      isVerbatim: Boolean(raw.isVerbatim),
      tags: Array.isArray(raw.tags)
        ? raw.tags.filter((t): t is string => typeof t === "string")
        : [],
      sourceMeta: parseSourceMetaDto(raw.sourceMeta),
    });
    if (!norm.promptText) continue;

    const dispatchedClearEpoch =
      typeof raw.dispatchedClearEpoch === "number" &&
      Number.isSafeInteger(raw.dispatchedClearEpoch) &&
      raw.dispatchedClearEpoch >= 0
        ? raw.dispatchedClearEpoch
        : null;

    let syncState: SparkSyncState =
      raw.syncState === "conflict" ||
      raw.syncState === "failed" ||
      raw.syncState === "pending"
        ? raw.syncState
        : "pending";
    let staleClearEpoch = Boolean(raw.staleClearEpoch);
    let errorMessage =
      typeof raw.errorMessage === "string" ? raw.errorMessage : undefined;

    if (
      currentClearEpoch !== undefined &&
      dispatchedClearEpoch !== null &&
      dispatchedClearEpoch !== currentClearEpoch &&
      syncState === "pending"
    ) {
      syncState = "failed";
      staleClearEpoch = true;
      errorMessage =
        errorMessage || "同步期间历史曾被清空，如需保留请点击重试同步。";
    }

    out.push({
      entryKey,
      baseRev: parseNonNegInt(raw.baseRev),
      editChainId:
        typeof raw.editChainId === "string" && raw.editChainId
          ? raw.editChainId
          : `chain_${entryKey}`,
      localEditSeq: parseNonNegInt(raw.localEditSeq, 1),
      promptText: norm.promptText,
      sparkText: norm.sparkText,
      isVerbatim: norm.isVerbatim,
      tags: norm.tags,
      sourceMeta: norm.sourceMeta,
      updatedAt:
        typeof raw.updatedAt === "string" && raw.updatedAt
          ? raw.updatedAt
          : new Date().toISOString(),
      syncState,
      ...(errorMessage ? { errorMessage } : {}),
      conflictServerItem: raw.conflictServerItem
        ? parseSparkRecordDto(raw.conflictServerItem)
        : null,
      staleClearEpoch,
      dispatchedClearEpoch,
      sentFingerprints: Array.isArray(raw.sentFingerprints)
        ? raw.sentFingerprints
            .filter((f): f is string => typeof f === "string")
            .slice(-8)
        : [],
    });
  }
  return out;
}

export function writeUserUnsyncedDrafts(
  userId: number,
  drafts: Iterable<PersistedUnsyncedDraft>,
): void {
  const list = Array.from(drafts);
  const key = userUnsyncedStorageKey(userId);
  if (list.length === 0) {
    removeStorageKey(key);
    return;
  }
  writeJsonStorage(key, list);
}

export function purgeUserRandomSparkSessionStorage(userId: number): void {
  removeStorageKey(claimedBatchesStorageKey(userId));
  removeStorageKey(userUnsyncedStorageKey(userId));
}

export function notifyExplicitLogoutAndPurgeStorage(userId: number): void {
  try {
    if (
      typeof window !== "undefined" &&
      typeof window.dispatchEvent === "function"
    ) {
      window.dispatchEvent(
        new CustomEvent(EXPLICIT_LOGOUT_EVENT, { detail: { userId } }),
      );
    }
  } catch {
    // ignore event dispatch errors in restricted environments
  }
  purgeUserRandomSparkSessionStorage(userId);
}
