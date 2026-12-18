/**
 * 札记评论楼中楼「写入侧」模块级可订阅 store（S5）。
 *
 * 为什么放模块级而不是组件 state/ref：
 * `NoteComments` 直接挂在札记页上，`App.tsx` 用 `AnimatePresence` + `key={location.pathname}`，
 * 路由切换会把整棵评论区重新挂载。放在组件实例上的在途写入表会随卸载一起丢失，
 * 导致「重开面板后提交按钮仍被禁用」「旧 201 到达后草稿没清」这类问题。
 * 生命周期与 sessionStorage 草稿一致：页面刷新后仍然存在。
 *
 * 通道划分：
 * - 快照通道（`useSyncExternalStore`）：某根评论的在途写入数与单调递增的结算序号；
 * - 事件通道（`subscribeCommentRootEvents` / `subscribeCommentSlugEvents`）：
 *   逐条投递结算事件，事件自带完整载荷（新建评论 / 被删 id / 错误与提交参数）；
 * - 逐楼刷新责任与摘要守卫收拢在 `commentRefreshStore.ts` 并统一对外导出。
 */

import {
  readCommentDraft,
  writeCommentDraft,
  type CommentApiError,
  type CommentItem,
} from "../data/comments";
import {
  bumpCommentRootTakeoverVersion,
  bumpCommentTargetGoneWatermark,
  checkCommentSummaryGuardValid,
  clearCommentPendingRefresh,
  commentRootKey,
  createCommentSummaryGuard,
  getUnclaimedPendingRefresh,
  hasPendingRefreshByKey,
  isCommentRootTerminated,
  markCommentRootTerminated as markRefreshRootTerminated,
  recordCommentRootSummaryApplied,
  resetCommentRefreshStore,
  updateUncertainSummaryWatermark,
  type CommentSummaryGuard,
} from "./commentRefreshStore";

export {
  acquireCommentPendingRefresh,
  claimCommentPendingRefresh,
  clearCommentPendingRefresh,
  clearCommentRootSummaryUncertain,
  commentRootKey,
  forgetCommentRootSummaryUncertain,
  getCommentPendingRefreshGeneration,
  getCommentPendingRefreshes,
  getCommentRootSummaryAppliedCount,
  getCommentRootSummaryAppliedSeq,
  getCommentRootTakeoverVersion,
  getCommentSummaryApplyCount,
  hasCommentPendingRefresh,
  isCommentPendingRefreshClaimedBy,
  isCommentRootSummaryUncertain,
  isCommentRootTerminated,
  markCommentRootSummaryUncertain,
  openCommentPendingRefresh,
  releaseCommentPendingRefreshClaim,
  type CommentPendingRefresh,
  type CommentSummaryGuard,
} from "./commentRefreshStore";

/** 写入类型：发表回复或删除回复。 */
export type CommentWriteKind = "create" | "delete";

/** 一次写入的落点：在途写入表按（slug, parentId）归组，parentId 为根评论 id。 */
export interface CommentWriteTarget {
  /** 所属根评论 id；根评论自身（主列表里的根评论卡）为 null。 */
  parentId: number | null;
  kind: CommentWriteKind;
  /** 删除目标评论 id（删除类写入），用于精确匹配在途表项。 */
  commentId?: number;
}

/** 本次实际提交的参数：用于「回复目标已被删除」后的清理与草稿比对。 */
export interface CommentSubmittedTarget {
  parentId: number | null;
  replyToId: number | null;
  body: string;
  imageTokens?: readonly string[];
}

export interface CommentDraftAttachment {
  localId: string;
  file: File;
  previewUrl: string;
  status: "uploading" | "ready" | "error";
  uploadToken: string | null;
  width: number | null;
  height: number | null;
  errorMessage: string | null;
}

/** 写入落定结果。事件与回调共用同一形状，事件自带完整载荷。 */
export type CommentWriteOutcome =
  | {
      status: "created";
      kind: CommentWriteKind;
      parentId: number | null;
      comment: CommentItem;
      submitted?: CommentSubmittedTarget;
    }
  | {
      status: "deleted";
      kind: CommentWriteKind;
      parentId: number | null;
      commentId: number;
      /**
       * 目标已被他人删除（服务端 404 幂等命中）。
       *
       * 条目仍要清理，但回复数已被权威读扣过：此时再乐观减一就会多扣一次。
       */
      alreadyGone?: boolean;
      submitted?: CommentSubmittedTarget;
    }
  | {
      status: "error";
      kind: CommentWriteKind;
      parentId: number | null;
      error?: CommentApiError;
      /** 面向用户的失败文案：原发表框卸载后由当前面板补展示。 */
      errorMessage?: string;
      /** 原发表框实例是否仍在挂载并已展示该错误（避免同实例重复提示）。 */
      handledByComposer?: boolean;
      /** 身份冲突时原容器是否已成功刷新会话（false 表示需由当前容器接手恢复）。 */
      viewerRefreshed?: boolean;
      commentId?: number;
      submitted?: CommentSubmittedTarget;
    }
  | {
      status: "aborted";
      kind: CommentWriteKind;
      parentId: number | null;
      error?: CommentApiError;
      commentId?: number;
      submitted?: CommentSubmittedTarget;
    };

/** 结算事件类型；handover 表示面板退订时把未完成的权威刷新移交给容器。 */
export type CommentWriteEventType =
  | "created"
  | "deleted"
  | "error"
  | "aborted"
  | "handover"
  /** 根评论已被删除：该楼已打开的面板必须进入终止态。 */
  | "root_deleted";

export interface CommentWriteEvent {
  /** 全局单调递增序号：补发与去重都按它比较。 */
  seq: number;
  type: CommentWriteEventType;
  rootKey: string;
  slug: string;
  parentId: number | null;
  kind: CommentWriteKind | null;
  outcome?: CommentWriteOutcome;
  /** handover 事件携带待移交的原始游标。 */
  cursor?: number | null;
  /** handover 事件携带待移交责任的代次。 */
  refreshGeneration?: number;
}

/** 快照通道的内容：在途写入数 + 结算序号。 */
export interface CommentRootSnapshot {
  inFlight: number;
  /** 在途的「发表」写入数：面板发表框只看它（删除在途时提交按钮仍可用）。 */
  createInFlight: number;
  seq: number;
}

interface WriteEntry {
  id: number;
  slug: string;
  parentId: number | null;
  kind: CommentWriteKind;
  commentId?: number;
}

interface RootState {
  entries: Map<number, WriteEntry>;
  /** 最近一次结算事件的全局序号；面板直接把它当作 writeSeq。 */
  seq: number;
  /** 最近一次**成功**写入（新建或删除）的全局序号：失败写入不改变摘要。 */
  writeSeq: number;
  snapshot: CommentRootSnapshot;
  listeners: Set<() => void>;
  eventListeners: Set<(event: CommentWriteEvent) => void>;
}

const roots = new Map<string, RootState>();
const events: CommentWriteEvent[] = [];
/** 补发缓冲上限：超出后丢弃最旧的事件。 */
const MAX_EVENT_HISTORY = 200;
/** 已被淘汰的最高事件序号：缓冲一条都没丢过时为 0。 */
let evictedThrough = 0;

function pushEvent(event: CommentWriteEvent): void {
  events.push(event);
  if (events.length > MAX_EVENT_HISTORY) {
    const removed = events.splice(0, events.length - MAX_EVENT_HISTORY);
    if (removed.length > 0) {
      evictedThrough = removed[removed.length - 1].seq;
    }
  }
}

/** 补发缓冲里最旧一条事件的序号。 */
export function getCommentEventBufferStart(): number {
  const first = events[0];
  return first ? first.seq : 0;
}

/** 已被淘汰的最高事件序号（缓冲一条都没丢过时为 0）。 */
export function getCommentEventEvictedThrough(): number {
  return evictedThrough;
}

const slugEventListeners = new Map<string, Set<(event: CommentWriteEvent) => void>>();
const draftVersions = new Map<string, number>();
/** 各作用域最近一次清空草稿时对应的提交正文：已挂载的输入框据此判断是否该清空。 */
const draftClearedBodies = new Map<string, string | null>();
const draftListeners = new Map<string, Set<() => void>>();
const draftAttachments = new Map<string, readonly CommentDraftAttachment[]>();
const attachmentListeners = new Map<string, Set<() => void>>();
const attachmentUploadControllers = new Map<string, AbortController>();
const EMPTY_DRAFT_ATTACHMENTS: readonly CommentDraftAttachment[] = Object.freeze([]);

function safeRevokeObjectUrl(previewUrl: string): void {
  if (!previewUrl || !previewUrl.startsWith("blob:")) return;
  try {
    URL.revokeObjectURL?.(previewUrl);
  } catch {
    // 忽略测试桩或已释放 URL 的异常
  }
}

function parseReplyScopeRootId(scope?: string): number | null {
  if (!scope || !scope.startsWith("reply:")) return null;
  const parsed = Number(scope.slice("reply:".length));
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

function attachmentCtrlKey(scopeKey: string, localId: string): string {
  return `${scopeKey}::${localId}`;
}

export function registerCommentAttachmentUploadController(
  slug: string,
  scope: string | undefined,
  localId: string,
  ctrl: AbortController,
): void {
  const scopeKey = commentDraftScopeKey(slug, scope);
  const key = attachmentCtrlKey(scopeKey, localId);
  const existing = attachmentUploadControllers.get(key);
  if (existing && existing !== ctrl) {
    existing.abort();
  }
  attachmentUploadControllers.set(key, ctrl);
}

export function unregisterCommentAttachmentUploadController(
  slug: string,
  scope: string | undefined,
  localId: string,
  ctrl?: AbortController,
): void {
  const scopeKey = commentDraftScopeKey(slug, scope);
  const key = attachmentCtrlKey(scopeKey, localId);
  const current = attachmentUploadControllers.get(key);
  if (!current) return;
  if (ctrl && current !== ctrl) return;
  attachmentUploadControllers.delete(key);
}

export function getCommentDraftAttachments(
  slug: string,
  scope?: string,
): readonly CommentDraftAttachment[] {
  return (
    draftAttachments.get(commentDraftScopeKey(slug, scope)) ??
    EMPTY_DRAFT_ATTACHMENTS
  );
}

export function subscribeCommentDraftAttachments(
  slug: string,
  scope: string | undefined,
  listener: () => void,
): () => void {
  const key = commentDraftScopeKey(slug, scope);
  let listeners = attachmentListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    attachmentListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

export function setCommentDraftAttachments(
  slug: string,
  scope: string | undefined,
  updater: (
    prev: readonly CommentDraftAttachment[],
  ) => readonly CommentDraftAttachment[],
): void {
  const key = commentDraftScopeKey(slug, scope);
  const prev = draftAttachments.get(key) ?? EMPTY_DRAFT_ATTACHMENTS;
  const nextRaw = updater(prev);

  const replyRootId = parseReplyScopeRootId(scope);
  if (replyRootId !== null && isCommentRootTerminated(slug, replyRootId)) {
    const prevUrls = new Set(prev.map((a) => a.previewUrl));
    for (const item of nextRaw) {
      if (!prevUrls.has(item.previewUrl)) {
        safeRevokeObjectUrl(item.previewUrl);
      }
    }
    return;
  }

  const nextIds = new Set(nextRaw.map((a) => a.localId));
  for (const oldItem of prev) {
    if (!nextIds.has(oldItem.localId)) {
      const ctrlKey = attachmentCtrlKey(key, oldItem.localId);
      attachmentUploadControllers.get(ctrlKey)?.abort();
      attachmentUploadControllers.delete(ctrlKey);
      safeRevokeObjectUrl(oldItem.previewUrl);
    }
  }

  if (nextRaw.length === 0) {
    if (prev.length === 0) return;
    draftAttachments.delete(key);
  } else {
    draftAttachments.set(key, Object.freeze([...nextRaw]));
  }
  attachmentListeners.get(key)?.forEach((listener) => listener());
}

export function clearCommentAttachmentsIfUnchanged(
  slug: string,
  scope: string | undefined,
  submittedTokens: readonly string[],
): void {
  if (submittedTokens.length === 0) return;
  const tokenSet = new Set(submittedTokens);
  setCommentDraftAttachments(slug, scope, (prev) =>
    prev.filter(
      (att) =>
        !(
          att.status === "ready" &&
          att.uploadToken !== null &&
          tokenSet.has(att.uploadToken)
        ),
    ),
  );
}

export function invalidateCommentAttachments(
  slug: string,
  scope: string | undefined,
  invalidTokens: readonly string[],
): void {
  if (invalidTokens.length === 0) return;
  const invalidSet = new Set(invalidTokens);
  setCommentDraftAttachments(slug, scope, (prev) => {
    let changed = false;
    const next = prev.map((att) => {
      if (att.uploadToken !== null && invalidSet.has(att.uploadToken)) {
        changed = true;
        return {
          ...att,
          status: "error" as const,
          uploadToken: null,
          errorMessage: "图片暂存已过期或失效，请点击重试重新上传。",
        };
      }
      return att;
    });
    return changed ? next : prev;
  });
}

export function disposeCommentDraftAttachments(
  slug: string,
  scope?: string,
): void {
  const key = commentDraftScopeKey(slug, scope);
  const prefix = `${key}::`;
  for (const [ctrlKey, ctrl] of attachmentUploadControllers.entries()) {
    if (ctrlKey.startsWith(prefix)) {
      ctrl.abort();
      attachmentUploadControllers.delete(ctrlKey);
    }
  }
  const prev = draftAttachments.get(key);
  if (!prev || prev.length === 0) return;
  for (const item of prev) {
    safeRevokeObjectUrl(item.previewUrl);
  }
  draftAttachments.delete(key);
  attachmentListeners.get(key)?.forEach((listener) => listener());
}

/** 记录某根评论已确认不存在，并立即取消与释放该楼回复框中的图片附件。 */
export function markCommentRootTerminated(
  slug: string,
  rootId: number | null,
): void {
  markRefreshRootTerminated(slug, rootId);
  if (rootId !== null) {
    disposeCommentDraftAttachments(slug, commentReplyScope(rootId));
  }
}
/**
 * 各根评论下已确认删除的回复 id（跨面板实例保留）。
 *
 * 面板关闭重开后不会再补发到之前的删除事件，但更早发出的 201 仍可能带着
 * 指向已删除目标的 `replyTo` 迟到；合并回复时据此过滤，绝不复活旧引用前缀。
 */
const deletedReplyIds = new Map<string, Set<number>>();
const NO_DELETED_REPLY_IDS: ReadonlySet<number> = new Set();

let globalSeq = 0;
let entryIdCounter = 0;

/** 楼中楼回复草稿的作用域后缀。 */
export function commentReplyScope(parentId: number): string {
  return `reply:${parentId}`;
}

function commentDraftScopeKey(slug: string, scope?: string): string {
  return scope ? `${slug}:${scope}` : slug;
}

function getRootState(rootKey: string): RootState {
  let state = roots.get(rootKey);
  if (!state) {
    state = {
      entries: new Map(),
      seq: 0,
      writeSeq: 0,
      snapshot: { inFlight: 0, createInFlight: 0, seq: 0 },
      listeners: new Set(),
      eventListeners: new Set(),
    };
    roots.set(rootKey, state);
  }
  return state;
}

function refreshSnapshot(state: RootState): void {
  let createInFlight = 0;
  state.entries.forEach((entry) => {
    if (entry.kind === "create") createInFlight += 1;
  });
  state.snapshot = {
    inFlight: state.entries.size,
    createInFlight,
    seq: state.seq,
  };
}

const EMPTY_ROOT_SNAPSHOT: CommentRootSnapshot = Object.freeze({
  inFlight: 0,
  createInFlight: 0,
  seq: 0,
});

/** 读取某根评论的快照：未登记的楼返回稳定空快照，不为纯浏览分配长期状态。 */
export function getCommentRootSnapshot(rootKey: string): CommentRootSnapshot {
  return roots.get(rootKey)?.snapshot ?? EMPTY_ROOT_SNAPSHOT;
}

/** 订阅某根评论的快照变化。 */
export function subscribeCommentRoot(
  rootKey: string,
  listener: () => void,
): () => void {
  const state = getRootState(rootKey);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * 订阅某根评论的结算事件（面板通道）。
 *
 * 最后一个订阅者退订时，若该根评论仍有未完成的权威刷新，则把它移交给容器执行
 * （面板卸载会中止自己发起的重发 GET，不移交会让主卡片停在乐观值）。
 */
export function subscribeCommentRootEvents(
  rootKey: string,
  listener: (event: CommentWriteEvent) => void,
): () => void {
  const state = getRootState(rootKey);
  if (state.eventListeners.size === 0) {
    // 面板接管该楼：容器此前发出的刷新请求永久失去摘要写入权
    bumpCommentRootTakeoverVersion(rootKey);
  }
  state.eventListeners.add(listener);
  return () => {
    state.eventListeners.delete(listener);
    if (state.eventListeners.size > 0) return;
    if (!hasPendingRefreshByKey(rootKey)) return;
    // 延迟一个微任务再移交：StrictMode 的重复挂载会在同一 tick 内重新订阅，
    // 那时刷新仍由面板负责，不应移交给容器。
    queueMicrotask(() => {
      if ((roots.get(rootKey)?.eventListeners.size ?? 0) > 0) return;
      const pending = getUnclaimedPendingRefresh(rootKey);
      if (!pending) return;
      // 移交不等于完成：登记保留到权威摘要被应用或根评论确认删除，
      // 这样整页卸载（没有容器订阅者）时责任不会丢失，新容器可以接手。
      const event: CommentWriteEvent = {
        seq: ++globalSeq,
        type: "handover",
        rootKey,
        slug: pending.slug,
        parentId: pending.parentId,
        kind: null,
        cursor: pending.cursor,
        refreshGeneration: pending.generation,
      };
      pushEvent(event);
      emitEvent(event);
    });
  };
}

/** 订阅某 slug 下所有根评论的结算事件（容器通道）。 */
export function subscribeCommentSlugEvents(
  slug: string,
  listener: (event: CommentWriteEvent) => void,
): () => void {
  let listeners = slugEventListeners.get(slug);
  if (!listeners) {
    listeners = new Set();
    slugEventListeners.set(slug, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

/** 补发「快照序号之后」的事件，覆盖挂载空窗。 */
export function getCommentRootEventsAfter(
  rootKey: string,
  afterSeq: number,
): CommentWriteEvent[] {
  return events.filter((event) => event.rootKey === rootKey && event.seq > afterSeq);
}

/** 补发某 slug 下「快照序号之后」的事件。 */
export function getCommentSlugEventsAfter(
  slug: string,
  afterSeq: number,
): CommentWriteEvent[] {
  return events.filter((event) => event.slug === slug && event.seq > afterSeq);
}

/** 当前全局事件序号：容器渲染时读取，作为挂载补发的起点。 */
export function getCommentEventSeq(): number {
  return globalSeq;
}

/** 已挂载面板订阅该根评论的数量：容器据此决定是否独占刷新摘要。 */
export function getCommentRootSubscriberCount(rootKey: string): number {
  return roots.get(rootKey)?.eventListeners.size ?? 0;
}

function emitEvent(event: CommentWriteEvent): void {
  roots.get(event.rootKey)?.eventListeners.forEach((listener) => {
    listener(event);
  });
  slugEventListeners.get(event.slug)?.forEach((listener) => {
    listener(event);
  });
}

/** 记下某根评论下一条已确认删除的回复 id（跨面板实例保留）。 */
export function recordCommentDeletedReplyId(
  rootKey: string,
  commentId: number,
): void {
  let ids = deletedReplyIds.get(rootKey);
  if (!ids) {
    ids = new Set<number>();
    deletedReplyIds.set(rootKey, ids);
  }
  ids.add(commentId);
}

/** 某根评论已确认删除的回复 id：面板合并写入结果前据此过滤条目与引用前缀。 */
export function getCommentDeletedReplyIds(
  rootKey: string,
): ReadonlySet<number> {
  return deletedReplyIds.get(rootKey) ?? NO_DELETED_REPLY_IDS;
}

/** 登记一次在途写入：表项按（slug, parentId）归组。 */
export function startCommentWrite(
  slug: string,
  target: CommentWriteTarget,
): void {
  const rootKey = commentRootKey(slug, target.parentId);
  const state = getRootState(rootKey);
  const entry: WriteEntry = {
    id: ++entryIdCounter,
    slug,
    parentId: target.parentId,
    kind: target.kind,
    ...(target.commentId === undefined ? {} : { commentId: target.commentId }),
  };
  state.entries.set(entry.id, entry);
  refreshSnapshot(state);
  state.listeners.forEach((listener) => listener());
}

/**
 * 结算一次写入：表项在任何落定结果下都被移除，事件携带完整载荷广播出去。
 *
 * 匹配规则：删除类按 commentId 精确匹配，发表类按最早登记的同类表项匹配。
 */
export function settleCommentWrite(
  slug: string,
  target: CommentWriteTarget,
  outcome: CommentWriteOutcome,
): void {
  const rootKey = commentRootKey(slug, target.parentId);
  const state = getRootState(rootKey);

  if (outcome.status === "deleted") {
    recordCommentDeletedReplyId(rootKey, outcome.commentId);
  }
  if (
    outcome.status === "error" &&
    outcome.error?.code === "reply_target_not_found"
  ) {
    bumpCommentTargetGoneWatermark(rootKey);
  }
  if (
    outcome.status === "error" &&
    outcome.error?.code === "comment_not_found" &&
    target.parentId !== null
  ) {
    markCommentRootTerminated(slug, target.parentId);
    clearCommentPendingRefresh(slug, target.parentId);
  }

  let matchedId: number | null = null;
  for (const [id, entry] of state.entries) {
    if (entry.kind !== target.kind) continue;
    if (
      target.commentId !== undefined &&
      entry.commentId === target.commentId
    ) {
      matchedId = id;
      break;
    }
  }
  if (matchedId === null) {
    for (const [id, entry] of state.entries) {
      if (entry.kind !== target.kind) continue;
      matchedId = id;
      break;
    }
  }
  if (matchedId !== null) {
    state.entries.delete(matchedId);
  }

  const draftScope =
    target.parentId === null ? undefined : commentReplyScope(target.parentId);
  if (outcome.status === "created" && outcome.submitted) {
    clearCommentDraftIfUnchanged(slug, draftScope, outcome.submitted.body);
    if (outcome.submitted.imageTokens?.length) {
      clearCommentAttachmentsIfUnchanged(
        slug,
        draftScope,
        outcome.submitted.imageTokens,
      );
    }
  } else if (
    outcome.status === "error" &&
    outcome.error?.code === "invalid_images"
  ) {
    const invalidList = outcome.error.invalidTokens?.length
      ? outcome.error.invalidTokens
      : (outcome.submitted?.imageTokens ?? []);
    if (invalidList.length > 0) {
      invalidateCommentAttachments(slug, draftScope, invalidList);
    }
  }

  const seq = ++globalSeq;
  state.seq = seq;
  refreshSnapshot(state);
  updateUncertainSummaryWatermark(rootKey, seq);
  if (outcome.status === "created" || outcome.status === "deleted") {
    state.writeSeq = seq;
  }

  const event: CommentWriteEvent = {
    seq,
    type: outcome.status,
    rootKey,
    slug,
    parentId: target.parentId,
    kind: target.kind,
    outcome,
  };
  pushEvent(event);

  state.listeners.forEach((listener) => listener());
  emitEvent(event);
}

/**
 * 仅在存储里的草稿仍等于提交正文时清空，并递增草稿版本号通知已挂载的发表框。
 *
 * 比对和清理在模块级执行，与原发表框是否仍挂载无关；
 * 用户在等待期间改写为草稿 B 时不会清掉 B。
 */
export function clearCommentDraftIfUnchanged(
  slug: string,
  scope: string | undefined,
  submittedBody: string,
): boolean {
  const current = readCommentDraft(slug, scope);
  if (current !== submittedBody) return false;
  writeCommentDraft(slug, "", scope);
  const key = commentDraftScopeKey(slug, scope);
  draftClearedBodies.set(key, submittedBody);
  draftVersions.set(key, (draftVersions.get(key) ?? 0) + 1);
  draftListeners.get(key)?.forEach((listener) => listener());
  return true;
}

/** 读取某作用域最近一次被清空的提交正文：已挂载输入框据此按正文比对决定是否清空。 */
export function getCommentDraftClearedBody(
  slug: string,
  scope?: string,
): string | null {
  return draftClearedBodies.get(commentDraftScopeKey(slug, scope)) ?? null;
}

/** 读取某作用域的草稿版本号：已挂载的发表框据此感知外部清空。 */
export function getCommentDraftVersion(slug: string, scope?: string): number {
  return draftVersions.get(commentDraftScopeKey(slug, scope)) ?? 0;
}

/** 订阅某作用域的草稿版本变化。 */
export function subscribeCommentDraftVersion(
  slug: string,
  scope: string | undefined,
  listener: () => void,
): () => void {
  const key = commentDraftScopeKey(slug, scope);
  let listeners = draftListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    draftListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

/** 登记一次权威读取的写入守卫：令牌、接管版本、结算序号与刷新代次一起固定。 */
export function issueCommentSummaryGuard(rootKey: string): CommentSummaryGuard {
  const state = roots.get(rootKey);
  return createCommentSummaryGuard({
    rootKey,
    panelOwned: getCommentRootSubscriberCount(rootKey) > 0,
    seq: state?.seq ?? 0,
    writeSeq: state?.writeSeq ?? 0,
  });
}

/** 守卫是否仍然有效。 */
export function isCommentSummaryGuardValid(guard: CommentSummaryGuard): boolean {
  return checkCommentSummaryGuardValid(
    guard,
    roots.get(guard.rootKey)?.writeSeq ?? 0,
  );
}

/** 记录一次权威摘要的应用。 */
export function noteCommentRootSummaryApplied(
  rootKey: string,
  appliedSeq: number,
  token?: number,
): void {
  recordCommentRootSummaryApplied({
    rootKey,
    appliedSeq,
    globalSeq,
    inFlight: roots.get(rootKey)?.snapshot.inFlight ?? 0,
    token,
  });
}

/**
 * 一次权威摘要读取落地后的统一收口：
 * 按请求绑定的代次完成刷新登记（不误清更新代次），并记录权威摘要应用状态。
 */
export function completeCommentRootSummary(
  slug: string,
  parentId: number | null,
  params: {
    appliedSeq: number;
    token?: number;
    refreshGeneration?: number | null;
  },
): void {
  const rootKey = commentRootKey(slug, parentId);
  clearCommentPendingRefresh(slug, parentId, params.refreshGeneration);
  noteCommentRootSummaryApplied(rootKey, params.appliedSeq, params.token);
}

/**
 * 广播「某根评论已被删除」的终止信号。
 *
 * 根卡删除落定（或收到幂等 404）时，容器通过它通知同一楼已打开的面板进入终止态：
 * 根评论的写入事件走 commentRootKey(slug, null) 通道，而面板订阅的是
 * commentRootKey(slug, rootId) 通道，两者不通，因此单独广播一条终止事件。
 */
export function notifyCommentRootDeleted(slug: string, rootId: number): void {
  const rootKey = commentRootKey(slug, rootId);
  markCommentRootTerminated(slug, rootId);
  const event: CommentWriteEvent = {
    seq: ++globalSeq,
    type: "root_deleted",
    rootKey,
    slug,
    parentId: rootId,
    kind: null,
  };
  emitEvent(event);
}

/** 仅供测试使用：重置模块状态，避免同一测试文件内多个用例互相影响。 */
export function resetCommentWriteStore(): void {
  roots.clear();
  events.length = 0;
  evictedThrough = 0;
  slugEventListeners.clear();
  draftVersions.clear();
  draftClearedBodies.clear();
  draftListeners.clear();
  for (const ctrl of attachmentUploadControllers.values()) {
    ctrl.abort();
  }
  attachmentUploadControllers.clear();
  for (const items of draftAttachments.values()) {
    for (const item of items) {
      safeRevokeObjectUrl(item.previewUrl);
    }
  }
  draftAttachments.clear();
  attachmentListeners.clear();
  deletedReplyIds.clear();
  resetCommentRefreshStore();
  globalSeq = 0;
  entryIdCounter = 0;
}
