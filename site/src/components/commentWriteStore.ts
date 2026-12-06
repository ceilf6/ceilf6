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
 *   逐条投递结算事件，事件自带完整载荷（新建评论 / 被删 id / 错误与提交参数）。
 *
 * 投递规则只有一条：子组件把 `onWriteStart` / `onWriteSettled` 交给容器持有的稳定回调，
 * 稳定回调只写本 store；面板只通过订阅拿到计数与结算事件，不存在「容器转发 + store 广播」两套并存。
 */

import {
  readCommentDraft,
  writeCommentDraft,
  type CommentApiError,
  type CommentItem,
} from "../data/comments";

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
  /**
   * handover 事件携带待移交责任的代次。
   *
   * 容器据此判断这份责任是否已被自己接手：已接手的迟到移交不再发第二次 GET。
   */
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

interface PendingRefresh {
  slug: string;
  parentId: number | null;
  cursor: number | null;
  /**
   * 刷新责任的代次。
   *
   * 同一份责任在面板与容器之间移交时代次不变；
   * 只有「新的写入落地，需要重新读一次权威摘要」才开新代次。
   */
  generation: number;
}

/**
 * 已认领的刷新责任。
 *
 * 认领表示「这份责任已有容器在用有效请求接手」：
 * 登记仍存在只说明刷新未完成，不代表无人接手。
 */
interface RefreshClaim {
  /** 被认领的代次。 */
  generation: number;
  /** 认领令牌：只有发起这次认领的请求能释放它。 */
  token: string;
  /**
   * 认领时的面板接管版本。
   *
   * 面板此后接管过这份责任：认领方的请求已失效（不能再写摘要），
   * 这份认领不再算「已接手」。
   */
  takeoverVersion: number;
}

/**
 * 摘要写入守卫：发起权威读取时登记，响应到达时校验是否仍然有效。
 *
 * 守卫把「这次读取还能不能写摘要」的三件事固定在一起：
 * 面板接管版本（面板中途接管则永久失效）、结算序号（期间有写入落地则失效）、
 * 写入令牌（期间有更新的权威读取则失效）。
 */
export interface CommentSummaryGuard {
  rootKey: string;
  /** 发起时的面板接管次数。 */
  takeoverVersion: number;
  /**
   * 发起时该楼是否已被面板接管（摘要写入权在面板手里）。
   *
   * 面板随后关闭也不会把写入权还给这次读取：
   * 发起资格与响应有效性必须同时成立。
   */
  panelOwned: boolean;
  /** 发起时的结算序号（用于不确定标记的门槛比较）。 */
  seq: number;
  /** 发起时的成功写入序号：只有成功写入才会让摘要过期。 */
  writeSeq: number;
  /**
   * 发起时的「回复目标已被删除」水位。
   *
   * 目标 404 不是成功写入，却是回复已被删除的证据：
   * 早于这条证据发出的读取可能仍带着已删除目标的计数与预览，必须失去应用资格。
   */
  targetGoneWatermark: number;
  /** 发起时的摘要写入令牌。 */
  token: number;
  /** 发起时该楼已登记的刷新代次（没有未完成刷新时为 null）。 */
  refreshGeneration: number | null;
}

/** 未完成的权威刷新登记（按根评论索引）。 */
export interface CommentPendingRefresh {
  rootKey: string;
  slug: string;
  parentId: number | null;
  cursor: number | null;
  /** 刷新责任的代次：接手方据此识别「同一份责任」。 */
  generation: number;
}

const roots = new Map<string, RootState>();
/** 各根评论的面板接管次数：订阅者从 0 变 1 时递增。 */
const rootTakeoverVersions = new Map<string, number>();
const events: CommentWriteEvent[] = [];
/**
 * 补发缓冲的上限：超出后丢弃最旧的事件。
 *
 * 补发只覆盖「挂载空窗」这段区间（订阅者的基线就是挂载时的序号），
 * 更久远的事件不会再被补发，长期站内导航也不必保留全部写入历史。
 */
const MAX_EVENT_HISTORY = 200;

/**
 * 已被淘汰的最高事件序号：缓冲一条都没丢过时为 0。
 *
 * 「最旧一条仍在缓冲里的序号」不是淘汰水位：缓冲里只要有别栋楼的事件，
 * 从未结算过的楼（基线 0）就会被误判成补发不完整。
 * 真正的淘汰水位只在这个数大于 0 时才说明有历史被丢弃。
 */
let evictedThrough = 0;

/** 追加一条可补发事件：超出上限时丢弃最旧的一条。 */
function pushEvent(event: CommentWriteEvent): void {
  events.push(event);
  if (events.length > MAX_EVENT_HISTORY) {
    const removed = events.splice(0, events.length - MAX_EVENT_HISTORY);
    if (removed.length > 0) {
      evictedThrough = removed[removed.length - 1].seq;
    }
  }
}

/**
 * 补发缓冲里最旧一条事件的序号。
 *
 * 订阅者的基线早于它时，说明这段历史已被丢弃：
 * 补发不再完整，订阅者必须走一次权威读取对账。
 */
export function getCommentEventBufferStart(): number {
  const first = events[0];
  return first ? first.seq : 0;
}

/**
 * 已被淘汰的最高事件序号（缓冲一条都没丢过时为 0）。
 *
 * 订阅者自己的结算基线落在 (基线, 本值] 之间才可能丢过事件：
 * 基线为 0 的楼从未结算过，没有可丢的历史；
 * 基线不小于本值时，它之后的全部事件都还在缓冲里。
 */
export function getCommentEventEvictedThrough(): number {
  return evictedThrough;
}
const slugEventListeners = new Map<string, Set<(event: CommentWriteEvent) => void>>();
const draftVersions = new Map<string, number>();
/** 各作用域最近一次清空草稿时对应的提交正文：已挂载的输入框据此判断是否该清空。 */
const draftClearedBodies = new Map<string, string | null>();
const draftListeners = new Map<string, Set<() => void>>();
const pendingRefreshes = new Map<string, PendingRefresh>();
/**
 * 已确认不存在的根评论（按 rootKey 索引）。
 *
 * 终止状态必须跨挂载保留：容器实例内的集合会随卸载一起丢失，
 * 重挂载后晚到的结算会为已终止的楼重新发起 GET。
 * 保留到该楼在途写入全部落定之后仍然有效（终态不可逆）。
 */
const terminatedRoots = new Set<string>();
/**
 * 各根评论已确认删除的回复 id。
 *
 * 必须跨面板实例保留：面板关闭重开后，新实例的补发从当前结算序号开始，
 * 不会再收到那条删除事件；而此时更早的 201 可能仍在途，
 * 它携带的「回复 XXX：」前缀会复活已删除的目标。
 */
const deletedReplyIds = new Map<string, Set<number>>();
/** 空集合：未删除过任何回复的楼不必分配。 */
const NO_DELETED_REPLY_IDS: ReadonlySet<number> = new Set<number>();
/** 各根评论的刷新责任代次计数：新责任代次 +1，移交不改变代次。 */
const refreshGenerations = new Map<string, number>();
/** 各根评论已被认领的刷新责任：认领令牌由容器生成。 */
const refreshClaims = new Map<string, RefreshClaim>();
/** 各根评论最近一次权威读取的写入令牌：发放序号。 */
const summaryTokens = new Map<string, number>();
/**
 * 各根评论最近一次**成功应用**的摘要令牌。
 *
 * 只有比它更新的读取结果才能继续写摘要：失败的读取不会作废更早的读取，
 * 否则「409 补拉失败」会让在途的权威刷新白白失效。
 */
const summaryAppliedTokens = new Map<string, number>();
/**
 * 各根评论最近一次应用权威摘要时的全局序号。
 *
 * 根列表合并时用它判断「这次列表读取期间是否已经应用过更新的权威摘要」：
 * 有的话保留权威值，不用较旧的列表快照回退。
 */
const summaryAppliedSeq = new Map<string, number>();
/** 权威摘要应用的全局计数器：根列表合并用它判断重叠期间是否已应用过权威值。 */
let summaryApplyCounter = 0;
/** 各根评论最近一次应用权威摘要时的计数器值。 */
const summaryAppliedCounter = new Map<string, number>();
/**
 * 当前摘要可能已包含在途写入的根评论：乐观加减必须让位给权威读。
 *
 * 值为「清除门槛」：只有发起序号不小于门槛的读取才能清除它
 * （写入落定前发起的读取无法证明已经包含该写入）。
 */
const uncertainSummaries = new Map<string, number>();

let globalSeq = 0;
let entryIdCounter = 0;
/** 「回复目标已被删除」水位的发放序号。 */
let targetGoneCounter = 0;
/**
 * 各根评论最近一次「回复目标已被删除」的水位。
 *
 * 目标 404 单独成一档失效信号：它证明有回复被删除，
 * 早于它发出的读取即使成功写入序号没变，也不得再写回旧计数与预览。
 */
const targetGoneWatermarks = new Map<string, number>();

/** 根评论键：在途写入表与事件通道都按它归组。 */
export function commentRootKey(slug: string, parentId: number | null): string {
  return slug + "#" + (parentId === null ? "root" : String(parentId));
}

/** 草稿作用域键：回复草稿用 scope（"reply:<parentId>"），根评论用缺省作用域。 */
export function commentDraftScopeKey(slug: string, scope?: string): string {
  return slug + "#" + (scope ?? "root");
}

/** 回复草稿的作用域后缀。 */
export function commentReplyScope(parentId: number): string {
  return "reply:" + String(parentId);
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
    rootTakeoverVersions.set(
      rootKey,
      (rootTakeoverVersions.get(rootKey) ?? 0) + 1,
    );
  }
  state.eventListeners.add(listener);
  return () => {
    state.eventListeners.delete(listener);
    if (state.eventListeners.size > 0) return;
    if (!pendingRefreshes.has(rootKey)) return;
    // 延迟一个微任务再移交：StrictMode 的重复挂载会在同一 tick 内重新订阅，
    // 那时刷新仍由面板负责，不应移交给容器。
    queueMicrotask(() => {
      if ((roots.get(rootKey)?.eventListeners.size ?? 0) > 0) return;
      const pending = pendingRefreshes.get(rootKey);
      if (!pending) return;
      // 登记仍存在只表示刷新未完成：这份责任若已被容器认领且认领仍然有效，
      // 迟到的移交不再广播（否则容器会为同一代责任多发一次 GET）。
      // 面板接管过这份责任时认领即失效：接管方发出的请求已经写不了摘要。
      const claim = refreshClaims.get(rootKey);
      if (
        claim &&
        claim.generation === pending.generation &&
        (rootTakeoverVersions.get(rootKey) ?? 0) === claim.takeoverVersion
      ) {
        return;
      }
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

/** 该根评论的面板接管次数：容器用它判断自己发出的请求是否已被面板接管撤销。 */
export function getCommentRootTakeoverVersion(rootKey: string): number {
  return rootTakeoverVersions.get(rootKey) ?? 0;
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
 * 匹配规则：删除类按 commentId 精确匹配，发表类按最早登记的同类表项匹配
 * （同一作用域的发表按钮在途期间被禁用，不会出现并发发表）。
 */
export function settleCommentWrite(
  slug: string,
  target: CommentWriteTarget,
  outcome: CommentWriteOutcome,
): void {
  const rootKey = commentRootKey(slug, target.parentId);
  const state = getRootState(rootKey);

  // 删除一旦落定就跨面板实例记下：重开的面板不再收到这条删除事件，
  // 但更早的 201 仍可能带着指向它的引用前缀迟到。
  if (outcome.status === "deleted") {
    recordCommentDeletedReplyId(rootKey, outcome.commentId);
  }
  // 目标 404 是「回复已被删除」的证据：单独推进失效水位，
  // 让早于它发出的读取失去写摘要的资格（普通失败不提供删除证据，不推进）。
  if (
    outcome.status === "error" &&
    outcome.error?.code === "reply_target_not_found"
  ) {
    targetGoneWatermarks.set(rootKey, ++targetGoneCounter);
  }
  // 根评论已确认不存在（服务端 404）：不依赖订阅者在线，结算时就登记终止并结束刷新责任。
  // 否则整页卸载后落定的 404 只广播结果，重挂载的容器还会为已确认不存在的楼
  // 接手旧登记并发一次 GET。
  // 只对楼中楼写入生效：parentId 为 null 时 rootKey 是整个 slug 的根级作用域，
  // 标成终止会误伤该 slug 下其它楼的后续刷新（根级删除的 404 由事件消费者移除卡片）。
  if (
    outcome.status === "error" &&
    outcome.error?.code === "comment_not_found" &&
    target.parentId !== null
  ) {
    markCommentRootTerminated(slug, target.parentId);
    clearCommentPendingRefresh(slug, target.parentId);
  }

  // 优先精确匹配（删除按 commentId），再退回同类最早的一条，避免表项卡住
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

  // 草稿清理由 store 在结算时完成：先按「本次提交正文」比对清理，
  // 再广播结算事件，订阅者收到事件时草稿与版本已经同步。
  if (outcome.status === "created" && outcome.submitted) {
    const scope =
      target.parentId === null ? undefined : commentReplyScope(target.parentId);
    clearCommentDraftIfUnchanged(slug, scope, outcome.submitted.body);
  }

  const seq = ++globalSeq;
  state.seq = seq;
  refreshSnapshot(state);
  // 写入落定：此后发起的读取可以证明已包含该写入，清除门槛降到本次序号
  if (uncertainSummaries.has(rootKey)) {
    uncertainSummaries.set(rootKey, seq);
  }
  // 只有成功写入才改变摘要，失败写入（409 / 404）不影响在途读取的有效性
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
 * 草稿清空只有这一处负责：只有「存储中的草稿仍等于本次提交的正文」时才清空，
 * 用户在等待期间把草稿改写成 B 时保留 B。成功后递增该作用域的草稿版本。
 */
export function clearCommentDraftIfUnchanged(
  slug: string,
  scope: string | undefined,
  body: string,
): boolean {
  const stored = readCommentDraft(slug, scope);
  if (stored !== body) return false;
  writeCommentDraft(slug, "", scope);
  const key = commentDraftScopeKey(slug, scope);
  draftVersions.set(key, (draftVersions.get(key) ?? 0) + 1);
  draftClearedBodies.set(key, body);
  draftListeners.get(key)?.forEach((listener) => listener());
  return true;
}

/**
 * 读取某作用域最近一次清空草稿时对应的提交正文；从未清空过时为 null。
 *
 * 已挂载的输入框只在「本地正文仍等于该正文」时清空：
 * sessionStorage 写入失败（配额不足）时，新正文只存在于输入框，
 * 不能被存储读回值覆盖。
 */
export function getCommentDraftClearedBody(
  slug: string,
  scope?: string,
): string | null {
  return draftClearedBodies.get(commentDraftScopeKey(slug, scope)) ?? null;
}

/** 读取某作用域的草稿版本号。 */
export function getCommentDraftVersion(
  slug: string,
  scope?: string,
): number {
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

/** 登记一次权威读取的写入守卫：令牌、接管版本与结算序号一起固定。 */
export function issueCommentSummaryGuard(rootKey: string): CommentSummaryGuard {
  const token = (summaryTokens.get(rootKey) ?? 0) + 1;
  summaryTokens.set(rootKey, token);
  const state = roots.get(rootKey);
  return {
    rootKey,
    takeoverVersion: rootTakeoverVersions.get(rootKey) ?? 0,
    panelOwned: getCommentRootSubscriberCount(rootKey) > 0,
    seq: state?.seq ?? 0,
    writeSeq: state?.writeSeq ?? 0,
    targetGoneWatermark: targetGoneWatermarks.get(rootKey) ?? 0,
    token,
    refreshGeneration: pendingRefreshes.get(rootKey)?.generation ?? null,
  };
}

/**
 * 守卫是否仍然有效：面板中途接管过、期间有写入落地、
 * 期间有更新的权威读取，都会让这次结果失去写摘要的资格。
 */
export function isCommentSummaryGuardValid(guard: CommentSummaryGuard): boolean {
  // 发起时摘要写入权已在面板手里：这次读取永远不能写摘要，
  // 也不能因为面板随后关闭就把旧结果当成当前值。
  // 发起资格与响应有效性必须同时成立。
  if (guard.panelOwned) return false;

  if ((rootTakeoverVersions.get(guard.rootKey) ?? 0) !== guard.takeoverVersion) {
    return false;
  }
  // 期间有成功写入（新建或删除）才让摘要过期：失败写入不改变摘要
  if ((roots.get(guard.rootKey)?.writeSeq ?? 0) !== guard.writeSeq) return false;
  // 期间有「回复目标已被删除」的证据：早于它发起的读取不得写回旧计数与预览
  if ((targetGoneWatermarks.get(guard.rootKey) ?? 0) !== guard.targetGoneWatermark) {
    return false;
  }
  // 已经有更新的读取应用过摘要：本次结果过期
  return (summaryAppliedTokens.get(guard.rootKey) ?? 0) < guard.token;
}

/**
 * 记录一次权威摘要的应用。
 *
 * - 仍有在途写入时：这份摘要可能已经包含该写入，重新标记为「不确定」，
 *   乐观加减必须让位给权威读；
 * - 落定之后发起的读取：可以清除「不确定」；
 * - 令牌：成功的应用作废更早的读取结果，失败的读取不作废。
 */
export function noteCommentRootSummaryApplied(
  rootKey: string,
  appliedSeq: number,
  token?: number,
): void {
  if (token !== undefined) {
    summaryAppliedTokens.set(rootKey, token);
  }
  summaryAppliedSeq.set(rootKey, globalSeq);
  summaryApplyCounter += 1;
  summaryAppliedCounter.set(rootKey, summaryApplyCounter);
  if ((roots.get(rootKey)?.snapshot.inFlight ?? 0) > 0) {
    markCommentRootSummaryUncertain(rootKey);
    return;
  }
  clearCommentRootSummaryUncertain(rootKey, appliedSeq);
}

/**
 * 标记「当前摘要可能已包含在途写入」。
 *
 * 场景：写入已在服务端提交但 201 尚未交付时重挂载，根列表读到的摘要
 * 已经包含这条回复，却无法确定是否包含——此时不能做乐观加减。
 */
export function markCommentRootSummaryUncertain(rootKey: string): void {
  // 写入落定前读到的摘要都不能证明已包含该写入
  uncertainSummaries.set(rootKey, Number.POSITIVE_INFINITY);
}

/** 当前摘要是否可能已包含在途写入。 */
export function isCommentRootSummaryUncertain(rootKey: string): boolean {
  return uncertainSummaries.has(rootKey);
}

/**
 * 权威摘要已应用：这次读取发起于写入落定之后时，「不确定」可以清除。
 *
 * 发起序号早于门槛的读取（写入落定前发出）无法证明已包含该写入，标记保留。
 */
export function clearCommentRootSummaryUncertain(
  rootKey: string,
  appliedSeq: number,
): void {
  const threshold = uncertainSummaries.get(rootKey);
  if (threshold === undefined) return;
  if (appliedSeq < threshold) return;
  uncertainSummaries.delete(rootKey);
}

/** 根评论已确认不存在：该楼不再有「可能已包含在途写入」的摘要。 */
export function forgetCommentRootSummaryUncertain(rootKey: string): void {
  uncertainSummaries.delete(rootKey);
}

/**
 * 通知某根评论已删除：该楼的面板（若已打开）进入终止态。
 *
 * 根评论自身的删除写入按 parentId=null 归组，面板订阅的是
 * commentRootKey(slug, rootId) 通道，两者不通，因此单独广播一条终止事件。
 */
export function notifyCommentRootDeleted(slug: string, rootId: number): void {
  const rootKey = commentRootKey(slug, rootId);
  // 终止状态登记在模块级 store：容器实例卸载后仍然有效
  terminatedRoots.add(rootKey);
  const event: CommentWriteEvent = {
    seq: ++globalSeq,
    type: "root_deleted",
    rootKey,
    slug,
    parentId: rootId,
    kind: null,
  };
  // 只做实时投递：终止信号不是写入结算，不进入可补发的事件队列
  // （否则后来挂载的面板会把早已删除的根评论当成已删除态）。
  emitEvent(event);
}

/**
 * 记录某根评论已确认不存在：此后不再为它创建或认领刷新责任。
 *
 * 在途写入照常移除表项并广播结算事件，只是刷新责任不再建立。
 */
export function markCommentRootTerminated(
  slug: string,
  rootId: number | null,
): void {
  terminatedRoots.add(commentRootKey(slug, rootId));
}

/**
 * 某根评论是否已确认不存在。
 *
 * 跨挂载有效：容器实例里的集合会随卸载丢失，这里不会。
 */
export function isCommentRootTerminated(
  slug: string,
  rootId: number | null,
): boolean {
  return terminatedRoots.has(commentRootKey(slug, rootId));
}

/** 某根评论是否仍登记着「未完成的权威刷新」。 */
export function hasCommentPendingRefresh(
  slug: string,
  parentId: number | null,
): boolean {
  return pendingRefreshes.has(commentRootKey(slug, parentId));
}

/** 某根评论最近一次应用权威摘要的全局序号（从未应用过为 0）。 */
export function getCommentRootSummaryAppliedSeq(rootKey: string): number {
  return summaryAppliedSeq.get(rootKey) ?? 0;
}

/** 某根评论最近一次应用权威摘要的计数器值（从未应用过为 0）。 */
export function getCommentRootSummaryAppliedCount(rootKey: string): number {
  return summaryAppliedCounter.get(rootKey) ?? 0;
}

/** 当前的权威摘要应用计数器：列表请求发起时记录为基线。 */
export function getCommentSummaryApplyCount(): number {
  return summaryApplyCounter;
}

/** 列出某 slug 下仍未完成的权威刷新：新挂载的容器据此接手。 */
export function getCommentPendingRefreshes(slug: string): CommentPendingRefresh[] {
  const result: CommentPendingRefresh[] = [];
  pendingRefreshes.forEach((pending, rootKey) => {
    if (pending.slug !== slug) return;
    result.push({
      rootKey,
      slug: pending.slug,
      parentId: pending.parentId,
      cursor: pending.cursor,
      generation: pending.generation,
    });
  });
  return result;
}

/**
 * 开一份新的「未完成的权威刷新」责任：代次 +1。
 *
 * 新责任只在「需要重新读一次权威摘要」时开：
 * 面板的写入结算、容器自己发起的刷新都用它登记。
 * 接手别人留下的责任用 claimCommentPendingRefresh（代次不变）。
 */
export function openCommentPendingRefresh(
  slug: string,
  parentId: number | null,
  cursor: number | null,
): number | null {
  const rootKey = commentRootKey(slug, parentId);
  // 已确认不存在的楼不再有刷新责任
  if (terminatedRoots.has(rootKey)) return null;
  const generation = (refreshGenerations.get(rootKey) ?? 0) + 1;
  refreshGenerations.set(rootKey, generation);
  pendingRefreshes.set(rootKey, { slug, parentId, cursor, generation });
  return generation;
}

/**
 * 认领某根评论当前未完成的刷新责任：返回其代次；没有未完成责任时返回 null。
 *
 * 认领表示「这份责任已有容器用有效请求接手」：
 * 迟到的移交事件据此被忽略，不会让容器多发一次 GET。
 */
export function claimCommentPendingRefresh(
  slug: string,
  parentId: number | null,
  token: string,
): number | null {
  const rootKey = commentRootKey(slug, parentId);
  // 已确认不存在的楼不再有刷新责任：不认领
  if (terminatedRoots.has(rootKey)) return null;
  const pending = pendingRefreshes.get(rootKey);
  if (!pending) return null;
  refreshClaims.set(rootKey, {
    generation: pending.generation,
    token,
    takeoverVersion: rootTakeoverVersions.get(rootKey) ?? 0,
  });
  return pending.generation;
}

/**
 * 释放认领：令牌不匹配时不动（这份认领已被更新的请求取代）。
 *
 * 请求失效（被面板接管、被新请求取代）后必须释放：
 * 接管前发出、已失效的旧请求不算「已接手」。
 */
export function releaseCommentPendingRefreshClaim(
  slug: string,
  parentId: number | null,
  token: string,
): void {
  const rootKey = commentRootKey(slug, parentId);
  const claim = refreshClaims.get(rootKey);
  if (!claim || claim.token !== token) return;
  refreshClaims.delete(rootKey);
}

/** 读取某根评论当前未完成权威刷新的代次（无未完成刷新时为 null）。 */
export function getCommentPendingRefreshGeneration(
  slug: string,
  parentId: number | null,
): number | null {
  return pendingRefreshes.get(commentRootKey(slug, parentId))?.generation ?? null;
}

/**
 * 清除某根评论已完成的权威刷新登记（连同它的认领）。
 *
 * 传入 generation 时，由 store 统一校验代次：
 * 未绑定代次（null）或较早代次的请求不得清除更新代次的重建/结算责任；
 * 不传 generation 仅用于根评论确认删除（终止态）或测试清理。
 */
export function clearCommentPendingRefresh(
  slug: string,
  parentId: number | null,
  generation?: number | null,
): void {
  const rootKey = commentRootKey(slug, parentId);
  if (generation !== undefined) {
    const pending = pendingRefreshes.get(rootKey);
    if (!pending) return;
    if (generation === null || pending.generation > generation) return;
  }
  pendingRefreshes.delete(rootKey);
  refreshClaims.delete(rootKey);
}

/** 仅供测试使用：重置模块状态，避免同一测试文件内多个用例互相影响。 */
export function resetCommentWriteStore(): void {
  roots.clear();
  rootTakeoverVersions.clear();
  events.length = 0;
  evictedThrough = 0;
  slugEventListeners.clear();
  draftVersions.clear();
  draftClearedBodies.clear();
  draftListeners.clear();
  pendingRefreshes.clear();
  terminatedRoots.clear();
  deletedReplyIds.clear();
  refreshGenerations.clear();
  refreshClaims.clear();
  summaryTokens.clear();
  summaryAppliedTokens.clear();
  summaryAppliedSeq.clear();
  summaryAppliedCounter.clear();
  summaryApplyCounter = 0;
  uncertainSummaries.clear();
  targetGoneWatermarks.clear();
  targetGoneCounter = 0;
  globalSeq = 0;
  entryIdCounter = 0;
}
