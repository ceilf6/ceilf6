import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  CommentApiError,
  fetchCommentReplies,
  isAbortLike,
  type CommentItem,
  type ViewerSession,
} from "../data/comments";
import { NoteCommentCard } from "./NoteCommentCard";
import {
  clearCommentPendingRefresh,
  commentReplyScope,
  commentRootKey,
  getCommentEventBufferStart,
  getCommentRootEventsAfter,
  getCommentRootSnapshot,
  isCommentRootSummaryUncertain,
  noteCommentRootSummaryApplied,
  setCommentPendingRefresh,
  subscribeCommentRoot,
  subscribeCommentRootEvents,
  type CommentWriteEvent,
  type CommentWriteOutcome,
  type CommentWriteTarget,
} from "./commentWriteStore";
import {
  NoteCommentComposer,
  type NoteCommentReplyTarget,
  type ViewerLoadStatus,
} from "./NoteCommentComposer";

export interface NoteCommentThreadProps {
  /** 当前札记 slug：在途写入表按（slug, parentId）归组。 */
  slug: string;
  /** 打开面板时锁存的根评论快照；面板存续期间外部列表变化不会覆盖它。 */
  root: CommentItem;
  /** 打开面板的触发入口元素：关闭时把焦点还原到它；元素已卸载则回退到评论区标题。 */
  trigger?: HTMLElement | null;
  /** 打开面板时的焦点落点：close = 关闭按钮，composer = 面板内回复输入框。 */
  focus?: "close" | "composer";
  viewerStatus: ViewerLoadStatus;
  viewer: ViewerSession | null;
  onClose: () => void;
  onRetryViewer: () => void;
  onRefreshViewerAfterConflict: () => Promise<ViewerSession | null>;
  onDisableGuestComments: () => void;
  /** 每次成功应用分页响应时，用响应里的权威根摘要回写容器。 */
  onRootSummaryUpdated?: (root: CommentItem) => void;
  /** 根评论已被他人删除（服务端 404）时通知容器移除该楼。 */
  onRootDeleted?: (rootId: number) => void;
  /** 写入开始：交给容器持有的稳定回调（只写 store）。 */
  onWriteStart?: (target: CommentWriteTarget) => void;
  /** 写入落定：交给容器持有的稳定回调（只写 store）。 */
  onWriteSettled?: (outcome: CommentWriteOutcome) => void;
}

type ThreadStatus = "loading" | "ready" | "error";

/** 面板内请求类型：advance 合并条目并独占写游标，refresh 只覆盖根摘要，rebuild 替换重建列表。 */
type RequestType = "advance" | "refresh" | "rebuild";

/**
 * 请求描述：类型与游标必须成对传递，不得分别取用。
 *
 * rebuild 的游标固定为 null：重建会替换整份列表，
 * 而服务端按 pk > after 返回，带游标的重建只会拿到尾页（会把已加载的前几页丢掉）。
 */
type RequestSpec =
  | { type: "advance"; cursor: number | null }
  | { type: "refresh"; cursor: number | null }
  | { type: "rebuild"; cursor: null };

/** 面板内请求：本轮身份与写入权 + 已发出的请求描述。 */
interface PendingRequest {
  id: number;
  cursor: number | null;
  type: RequestType;
  seqAtStart: number;
  /** 摘要写入权令牌：更早发起的请求后到时不得覆盖更新的权威摘要。 */
  summaryToken: number;
  /** 已被同轮请求接管或作废：迟到响应不再写入面板状态，也不再入队。 */
  invalidated: boolean;
  ctrl: AbortController;
}

/** 待重发条目：与请求描述同型，重建同样只能从首屏发起。 */
type PendingRefetch = RequestSpec;

/**
 * 已发出的请求 → 可重发描述：类型与游标成对取出。
 *
 * 重建的游标恒为 null：重建会替换整份列表，
 * 而服务端按 pk > after 返回，带游标的重建只会拿到尾页（会把已加载的前几页丢掉）。
 */
function toRefetchSpec(request: PendingRequest): RequestSpec {
  if (request.type === "rebuild") {
    return { type: "rebuild", cursor: null };
  }
  if (request.type === "refresh") {
    return { type: "refresh", cursor: request.cursor };
  }
  return { type: "advance", cursor: request.cursor };
}

/**
 * 待重发条目的类型优先级：rebuild 替换整份列表 > advance 合并条目 > refresh 只覆盖摘要。
 *
 * 重建必须先于合并执行：重建会替换掉整份列表，先合并再重建会把后到的分页条目抹掉。
 */
const REFETCH_TYPE_PRIORITY: Record<PendingRefetch["type"], number> = {
  rebuild: 3,
  advance: 2,
  refresh: 1,
};

/** 取待重发条目里类型最强的一条的下标。 */
function pickStrongestRefetch(pending: PendingRefetch[]): number {
  let bestIndex = -1;
  let bestPriority = 0;
  pending.forEach((item, index) => {
    const priority = REFETCH_TYPE_PRIORITY[item.type];
    if (priority > bestPriority) {
      bestPriority = priority;
      bestIndex = index;
    }
  });
  return bestIndex;
}

/** 根评论已被删除（服务端 404 comment_not_found）。 */
function isRootDeletedError(error: unknown): boolean {
  return (
    error instanceof CommentApiError &&
    error.status === 404 &&
    error.code === "comment_not_found"
  );
}

/**
 * 统一合并回复：剔除已删除 id → 清空指向已删除 id 的「回复 XXX：」前缀 → 按 id 去重 → 按 id 升序排序。
 *
 * 分页响应乱序到达（后一页先到）时，合并结果仍是严格升序且不丢条目；
 * 晚到的 201 也不会把已删除回复的引用前缀复活。
 */
function mergeReplyItems(
  existing: CommentItem[],
  incoming: CommentItem[],
  deletedIds: ReadonlySet<number>,
): CommentItem[] {
  const byId = new Map<number, CommentItem>();
  const put = (item: CommentItem) => {
    if (deletedIds.has(item.id)) return;
    byId.set(
      item.id,
      item.replyTo && deletedIds.has(item.replyTo.id)
        ? { ...item, replyTo: null }
        : item,
    );
  };
  for (const item of existing) put(item);
  for (const item of incoming) put(item);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/**
 * 札记评论「评论详情」面板（楼中楼）。
 *
 * 写入侧契约（S5）：
 * - 面板只通过 store 订阅拿到在途计数、结算序号与结算事件，不接收容器转发；
 * - 写入成功后先应用乐观摘要，再由「每轮结算唯一一次」的权威刷新覆盖为服务端值；
 * - 分页响应在写入期间到达时整包丢弃并记入待重发，绝不复活已删除回复的「回复 XXX：」前缀。
 */
export function NoteCommentThread({
  slug,
  root,
  trigger = null,
  focus = "close",
  viewerStatus,
  viewer,
  onClose,
  onRetryViewer,
  onRefreshViewerAfterConflict,
  onDisableGuestComments,
  onRootSummaryUpdated,
  onRootDeleted,
  onWriteStart,
  onWriteSettled,
}: NoteCommentThreadProps) {
  const rootId = root.id;
  const rootKey = commentRootKey(slug, rootId);

  // 打开时锁存的根评论快照：外部列表变化不覆盖，服务端返回的权威摘要会更新它
  const [rootSnapshot, setRootSnapshot] = useState<CommentItem>(root);
  const [replies, setReplies] = useState<CommentItem[]>([]);
  const [nextAfter, setNextAfter] = useState<number | null>(null);
  const [status, setStatus] = useState<ThreadStatus>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  /** 摘要刷新失败：与翻页失败分开提示，末页没有翻页按钮时也能重试。 */
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [rootDeleted, setRootDeleted] = useState(false);
  /** 根评论已确认不存在：终止该楼的后续摘要与刷新处理。 */
  const rootGoneRef = useRef(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [replyTarget, setReplyTarget] = useState<NoteCommentReplyTarget>({
    parentId: rootId,
    replyToId: null,
    replyToName: null,
  });
  const [notice, setNotice] = useState<string | null>(null);

  const closeRef = useRef<HTMLButtonElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(trigger);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const summaryRef = useRef(onRootSummaryUpdated);
  summaryRef.current = onRootSummaryUpdated;
  const rootDeletedRef = useRef(onRootDeleted);
  rootDeletedRef.current = onRootDeleted;

  // —— 面板状态的同步镜像：同一 tick 内连续结算时不会读到过期值 ——
  const rootStateRef = useRef<CommentItem>(root);
  const repliesRef = useRef<CommentItem[]>([]);
  const nextAfterRef = useRef<number | null>(null);
  const replyTargetRef = useRef<NoteCommentReplyTarget>(replyTarget);
  replyTargetRef.current = replyTarget;
  const deletedIdsRef = useRef<Set<number>>(new Set());
  const pendingRefetchRef = useRef<PendingRefetch[]>([]);
  const lastAppliedCursorRef = useRef<number | null>(null);
  const appliedCursorRequestIdRef = useRef<Map<number | null, number>>(new Map());
  const processedEventSeqRef = useRef<number>(0);
  const requestsRef = useRef<Map<number, PendingRequest>>(new Map());
  const requestIdRef = useRef(0);
  const eventBaselineRef = useRef<number | null>(null);
  /** 末页重建签名去重：同样的状态不重复重建（只在重建结果成功应用后登记）。 */
  const lastRebuildSignatureRef = useRef<string | null>(null);
  /** 是否有重建在途：避免同一状态并发发起多次重建。 */
  const rebuildInFlightRef = useRef(false);
  /**
   * 上一次失败请求的完整描述：手动重试与结算重发都沿用它。
   *
   * 类型与游标必须成对保存：把失败类型与上次成功游标重新组合，
   * 会让「重建」带着旧游标发出，服务端只返回尾页，整份列表会被尾页替换。
   */
  const retrySpecRef = useRef<RequestSpec | null>(null);
  /** 摘要写入权令牌：发放给每个会写根摘要的请求。 */
  const summaryTokenRef = useRef(0);
  /** 最近一次成功写入根摘要的请求令牌：更旧的令牌不得再写。 */
  const appliedSummaryTokenRef = useRef(0);
  /** 持有翻页加载锁的请求 id：只有它能解锁，避免摘要刷新提前解锁。 */
  const loadingMoreOwnerRef = useRef<number | null>(null);
  /**
   * 首屏请求是否已经发出。
   *
   * 挂载补发（布局阶段订阅）会先于首屏 effect 消费结算事件：
   * 那次结算的权威读取由随后的首屏请求承担，否则同一次结算会多发一次 GET。
   */
  const firstPageRequestedRef = useRef(false);
  /**
   * 挂载补发是否完整。
   *
   * 补发缓冲有界：基线早于缓冲窗口时，这段历史已被丢弃，
   * 首屏必须按重建（替换整份列表）对账，而不是合并。
   */
  const replayIncompleteRef = useRef(false);
  /** 每个游标最新发起的请求 id：更早的请求视为已被取代，不得再写入面板状态。 */
  const latestRequestIdByCursorRef = useRef<Map<number | null, number>>(
    new Map(),
  );

  // 快照通道：在途写入数与结算序号（面板不自己递增）
  const subscribeSnapshot = useCallback(
    (listener: () => void) => subscribeCommentRoot(rootKey, listener),
    [rootKey],
  );
  const readSnapshot = useCallback(
    () => getCommentRootSnapshot(rootKey),
    [rootKey],
  );
  const snapshot = useSyncExternalStore(
    subscribeSnapshot,
    readSnapshot,
    readSnapshot,
  );

  if (eventBaselineRef.current === null) {
    eventBaselineRef.current = snapshot.seq;
    processedEventSeqRef.current = snapshot.seq;
  }

  const applyRoot = useCallback((next: CommentItem) => {
    rootStateRef.current = next;
    setRootSnapshot(next);
  }, []);

  const applyReplies = useCallback((next: CommentItem[]) => {
    repliesRef.current = next;
    setReplies(next);
  }, []);

  const applyNextAfter = useCallback((next: number | null) => {
    nextAfterRef.current = next;
    setNextAfter(next);
  }, []);

  // —— 分页请求 ——————————————————————————————————————————————

  /** 请求是否仍然有效：未被作废，且同一游标没有更晚发起的请求取代它。 */
  const isRequestCurrent = useCallback((request: PendingRequest) => {
    if (request.invalidated) return false;
    return latestRequestIdByCursorRef.current.get(request.cursor) === request.id;
  }, []);

  /** 作废一个请求：中止它并移出调度表，迟到的响应不再入队。 */
  const invalidateRequest = useCallback((request: PendingRequest) => {
    request.invalidated = true;
    request.ctrl.abort();
    requestsRef.current.delete(request.id);
  }, []);

  /**
   * 根评论已被删除：面板保持挂载、隐藏回复列表、焦点移到关闭按钮。
   *
   * 该楼进入终止状态：刷新责任就此结束、在途读取一律作废，
   * 后续结算事件也不再为它安排刷新或写摘要。
   */
  const enterRootDeleted = useCallback(() => {
    // 只在首次进入终止态时通知容器：容器的回执会再广播一条终止事件
    const firstTime = !rootGoneRef.current;
    setRootDeleted(true);
    rootGoneRef.current = true;
    setStatus("ready");
    setLoadMoreError(null);
    // 刷新责任结束：关闭面板时不再把刷新移交给容器
    clearCommentPendingRefresh(slug, rootId);
    requestsRef.current.forEach((request) => invalidateRequest(request));
    closeRef.current?.focus();
    // 只通知容器一次：容器的回执会再广播一条终止事件，避免来回通知
    if (firstTime) {
      rootDeletedRef.current?.(rootId);
    }
  }, [invalidateRequest, rootId, slug]);

  const issueRequest = useCallback(
    (spec: RequestSpec): number => {
      const id = requestIdRef.current + 1;
      requestIdRef.current = id;
      const ctrl = new AbortController();
      // 类型与游标必须成对使用：重建的游标恒为 null（见 RequestSpec）
      const type = spec.type;
      const cursor = spec.cursor;
      const request: PendingRequest = {
        id,
        cursor,
        type,
        seqAtStart: getCommentRootSnapshot(rootKey).seq,
        summaryToken: ++summaryTokenRef.current,
        invalidated: false,
        ctrl,
      };
      // 同游标更早的请求作废：中止并移出调度表，
      // 否则结算重发会把已加载到的游标改回首屏游标。
      requestsRef.current.forEach((other) => {
        if (other.cursor !== cursor) return;
        invalidateRequest(other);
      });
      requestsRef.current.set(id, request);
      // 同游标最新发起的请求取代更早的请求：旧请求不得再写入面板状态
      latestRequestIdByCursorRef.current.set(cursor, id);
      if (type === "rebuild") rebuildInFlightRef.current = true;
      // 翻页类请求持有加载锁：只有它能解锁
      if (type === "advance" && cursor !== null) {
        loadingMoreOwnerRef.current = id;
      }

      fetchCommentReplies(
        rootId,
        { ...(cursor === null ? {} : { after: cursor }), signal: ctrl.signal },
      )
        .then((page) => {
          if (ctrl.signal.aborted) return;
          handlePageResponse(request, page);
        })
        .catch((error: unknown) => {
          if (isAbortLike(error, ctrl.signal)) return;
          handlePageError(request, error);
        })
        .finally(() => {
          requestsRef.current.delete(id);
          // 只有持有加载锁的请求才能解锁：
          // 摘要刷新（同一游标但不是翻页）先返回时不得提前解锁分页
          if (loadingMoreOwnerRef.current === id) {
            loadingMoreOwnerRef.current = null;
            setLoadingMore(false);
          }
        });

      return id;
    },
    // handlePageResponse / handlePageError 通过 ref 读取最新状态，保持函数稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [invalidateRequest, rootId, rootKey],
  );

  /**
   * 末页条数校验：已到末页且本地条数与权威回复数不一致时，
   * 说明有回复被他人删除（本地多出来）或新增（本地少一截），
   * 使已加载分页失效并从第 1 页替换重建（保留线程草稿）。
   *
   * 权威刷新只覆盖 root、不合并 items，缺失的回复只能靠重建取回；
   * 重建签名去重避免同样的状态反复重建。
   */
  const validateLastPage = useCallback(() => {
    if (nextAfterRef.current !== null) return;
    // 已有重建在途，或待重发队列里已有重建：不重复发起
    if (rebuildInFlightRef.current) return;
    if (pendingRefetchRef.current.some((item) => item.type === "rebuild")) return;
    const rootState = rootStateRef.current;
    const local = repliesRef.current.length;
    if (local === rootState.replyCount) return;
    const signature = rootState.replyCount + ":" + local;
    // 签名只在重建结果成功应用后登记：被写入打断的重建仍可重发
    if (lastRebuildSignatureRef.current === signature) return;
    issueRequest({ type: "rebuild", cursor: null });
  }, [issueRequest]);

  const applyPage = useCallback(
    (request: PendingRequest, page: { root: CommentItem; items: CommentItem[]; nextAfter: number | null }) => {
      appliedCursorRequestIdRef.current.set(request.cursor, request.id);

      if (request.type === "rebuild") {
        applyReplies(
          mergeReplyItems([], page.items, deletedIdsRef.current),
        );
        applyNextAfter(page.nextAfter);
      } else if (request.type === "refresh") {
        // 权威摘要刷新只覆盖 root，绝不写 nextAfter（否则游标会回退）
      } else {
        applyReplies(
          mergeReplyItems(repliesRef.current, page.items, deletedIdsRef.current),
        );
        applyNextAfter(page.nextAfter);
      }

      // 摘要写入权：同一轮里更早发起的请求后到时不得覆盖更新的权威摘要，
      // 也不得把游标改回旧值（否则下一次结算刷新会从旧游标重发）。
      if (request.summaryToken > appliedSummaryTokenRef.current) {
        appliedSummaryTokenRef.current = request.summaryToken;
        lastAppliedCursorRef.current = request.cursor;
        applyRoot(page.root);
        // 这次权威读已生效：摘要刷新失败的提示消失
        setSummaryError(null);
        // 仍有在途写入时，这份摘要可能已经包含它：标记为「不确定」；
        // 落定之后发起的读取则清除该标记
        noteCommentRootSummaryApplied(rootKey, request.seqAtStart);
        summaryRef.current?.(page.root);
        // 权威摘要已生效：该根评论的刷新责任完成
        clearCommentPendingRefresh(slug, rootId);
      }

      // 首屏、翻页与重建成功应用后都回到就绪态：
      // 手动重试（重建）也必须结束「正在读取」的错误态展示。
      if (request.type !== "refresh" && request.cursor === null) {
        setStatus("ready");
        setErrorMessage(null);
        // 列表已装载成功：失败请求的描述失效，后续结算不再沿用它
        retrySpecRef.current = null;
      }

      if (request.type === "rebuild") {
        rebuildInFlightRef.current = false;
        // 重建结果成功应用后才登记签名：同样的状态不重复重建
        lastRebuildSignatureRef.current =
          rootStateRef.current.replyCount + ":" + repliesRef.current.length;
      }

      // 发表目标校验：列表已完整（没有后续页）且确实没有该回复时才判定为已删除。
      // 首屏缺失本身不是删除证据——目标可能仍在后续页。
      const target = replyTargetRef.current;
      if (
        target.replyToId !== null &&
        nextAfterRef.current === null &&
        !repliesRef.current.some((item) => item.id === target.replyToId)
      ) {
        resetReplyTargetRef();
        setNotice("被回复的评论已被删除，已改为回复主评论，请再次确认发表。");
      }

      validateLastPage();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [applyReplies, applyNextAfter, applyRoot, rootId, slug, validateLastPage],
  );

  /** 待重发条目：同一游标去重，类型取更强的一条（重建 > 合并 > 只刷新摘要）。 */
  const addPendingRefetch = useCallback((entry: PendingRefetch) => {
    const existing = pendingRefetchRef.current.find(
      (item) => item.cursor === entry.cursor,
    );
    if (existing) {
      if (REFETCH_TYPE_PRIORITY[entry.type] > REFETCH_TYPE_PRIORITY[existing.type]) {
        // 换成类型更强的一条：类型与游标必须成对替换
        const index = pendingRefetchRef.current.indexOf(existing);
        pendingRefetchRef.current[index] = entry;
      }
      return;
    }
    pendingRefetchRef.current.push(entry);
  }, []);

  /** 在途写入归零后重发待重发条目：类型最强的一条先发（重建 > 合并 > 只刷新摘要）。 */
  const processPendingRefetch = useCallback(() => {
    if (getCommentRootSnapshot(rootKey).inFlight > 0) return;
    const pending = pendingRefetchRef.current;
    if (pending.length === 0) return;
    const index = pickStrongestRefetch(pending);
    if (index < 0) return;
    const entry = pending.splice(index, 1)[0];
    issueRequest(entry);
  }, [issueRequest, rootKey]);

  /**
   * 写入期间到达的响应整包丢弃（成功与失败共用同一条判定）。
   *
   * 保留原请求类型入队，由写入结算重发：既不写摘要，也不写错误态。
   * 首屏、翻页与重建各自保留自己的类型，重建不会被降级成合并。
   */
  const discardDuringWrite = useCallback(
    (request: PendingRequest): void => {
      if (request.type === "rebuild") rebuildInFlightRef.current = false;
      const appliedId = appliedCursorRequestIdRef.current.get(request.cursor);
      if (appliedId !== undefined && appliedId > request.id) return;
      for (const other of requestsRef.current.values()) {
        if (other.id !== request.id && other.cursor === request.cursor) return;
      }
      addPendingRefetch(toRefetchSpec(request));
      processPendingRefetch();
    },
    [addPendingRefetch, processPendingRefetch],
  );

  const handlePageResponse = useCallback(
    (
      request: PendingRequest,
      page: { root: CommentItem; items: CommentItem[]; nextAfter: number | null },
    ) => {
      // 已被同游标的新请求取代：旧响应不再写入面板状态
      if (!isRequestCurrent(request)) return;
      const current = getCommentRootSnapshot(rootKey);
      // 写入期间到达的分页响应整包丢弃（root / items / nextAfter 一律不应用）
      if (request.seqAtStart !== current.seq || current.inFlight > 0) {
        discardDuringWrite(request);
        return;
      }
      applyPage(request, page);
      // 本轮响应已应用：继续处理仍待重发的条目（例如先重建再补齐后续分页）
      processPendingRefetch();
    },
    [
      addPendingRefetch,
      applyPage,
      discardDuringWrite,
      isRequestCurrent,
      processPendingRefetch,
      rootKey,
    ],
  );

  const handlePageError = useCallback(
    (request: PendingRequest, error: unknown) => {
      // 已被同游标的新请求取代：旧请求的错误不得改写面板状态
      if (!isRequestCurrent(request)) return;
      const current = getCommentRootSnapshot(rootKey);
      if (isRootDeletedError(error)) {
        // 根评论已被删除：无论是否在写入期间都要进入终止态
        if (request.seqAtStart === current.seq) {
          enterRootDeleted();
        }
        return;
      }
      // 写入期间到达的失败响应与成功响应同一条判定：
      // 保留原请求类型入队，由结算重发，不写错误态。
      if (request.seqAtStart !== current.seq || current.inFlight > 0) {
        discardDuringWrite(request);
        return;
      }
      // 旧请求（同一轮里更早发起）的失败不得改写面板：
      // 更新的摘要已经生效时，晚到的错误提示只会误导用户。
      if (request.summaryToken < appliedSummaryTokenRef.current) return;
      if (request.type === "rebuild") rebuildInFlightRef.current = false;
      if (request.type !== "refresh" && request.cursor === null) {
        // 记录失败请求的完整描述：手动重试与结算重发都沿用它，
        // 不得与上次成功游标重新组合（带游标的重建只会拿到尾页）
        retrySpecRef.current = toRefetchSpec(request);
        setStatus("error");
        setErrorMessage("回复暂时无法读取，请稍后重试。");
        return;
      }
      if (request.type === "refresh") {
        // 摘要刷新失败不是翻页失败：末页没有「展开更多回复」按钮，
        // 单独提示并给出重试入口，权威读取成功后提示自动消失。
        setSummaryError("回复摘要暂时无法读取，请重试。");
        return;
      }
      setLoadMoreError("更多回复暂时无法读取，请重试。");
    },
    [enterRootDeleted, isRequestCurrent, rootKey],
  );

  // 打开即拉第 1 页
  useEffect(() => {
    setStatus("loading");
    setErrorMessage(null);
    firstPageRequestedRef.current = true;
    // 手动重试沿用上次失败请求的完整描述：重建失败后仍发重建（替换而非合并）。
    // 补发不完整时首屏按重建对账：合并会保留已经不该在列表里的旧条目。
    issueRequest(
      retrySpecRef.current ??
        (replayIncompleteRef.current
          ? { type: "rebuild", cursor: null }
          : { type: "advance", cursor: null }),
    );

    return () => {
      requestsRef.current.forEach((request) => request.ctrl.abort());
      requestsRef.current.clear();
    };
  }, [issueRequest, reloadSeq]);

  // —— 结算事件处理 ————————————————————————————————————————

  const resetReplyTargetRef = useCallback(() => {
    const next: NoteCommentReplyTarget = {
      parentId: rootId,
      replyToId: null,
      replyToName: null,
    };
    replyTargetRef.current = next;
    setReplyTarget(next);
  }, [rootId]);

  /** 清理「已被删除的回复」：移除条目、清空指向它的前缀、复位发表目标。 */
  const cleanupDeletedReply = useCallback(
    (deletedId: number) => {
      deletedIdsRef.current.add(deletedId);
      applyReplies(
        repliesRef.current
          .filter((item) => item.id !== deletedId)
          .map((item) =>
            item.replyTo?.id === deletedId ? { ...item, replyTo: null } : item,
          ),
      );
      if (replyTargetRef.current.replyToId === deletedId) {
        resetReplyTargetRef();
      }
    },
    [applyReplies, resetReplyTargetRef],
  );

  /** 写入落定后的唯一权威刷新：本轮只发一个有权写 root 的请求。 */
  const settleAuthoritativeRefresh = useCallback(() => {
    // 首屏还没发出（挂载补发场景）：这次权威读取由随后的首屏请求承担，
    // 否则同一次结算会发两次 GET（补发的 refresh + 首屏 advance）。
    if (!firstPageRequestedRef.current) {
      setCommentPendingRefresh(slug, rootId, null);
      return;
    }
    // 结算时仍在途的 advance / rebuild 请求一律整包丢弃并记入待重发：
    // rebuild 必须保留替换语义，不能降级成 advance。
    requestsRef.current.forEach((request) => {
      if (request.type === "advance" || request.type === "rebuild") {
        addPendingRefetch(toRefetchSpec(request));
      }
    });

    const pending = pendingRefetchRef.current;
    // 待重发里类型最强的一条接管本轮摘要刷新（重建 > 合并 > 只刷新摘要）
    const index = pickStrongestRefetch(pending);
    // 本轮请求的类型与游标必须成对：默认只刷新摘要（游标沿用已装载的位置）
    let spec: RequestSpec = {
      type: "refresh",
      cursor: lastAppliedCursorRef.current,
    };
    if (index >= 0) {
      spec = pending.splice(index, 1)[0];
    } else if (retrySpecRef.current !== null) {
      // 首屏或重建尚未成功装载过：沿用失败请求的完整描述。
      // 只刷新摘要无法恢复回复列表；但也不能把失败类型与上次成功游标
      // 重新组合——带游标的重建只会拿到尾页，会把整份列表替换成尾页。
      spec = retrySpecRef.current;
    }
    // 本轮请求已覆盖同游标的待重发条目；本轮权威读取也一并覆盖所有
    // 待重发的摘要刷新（不限游标）：否则旧刷新会在权威分页之后再发一次 GET。
    pendingRefetchRef.current = pending.filter(
      (item) => item.cursor !== spec.cursor && item.type !== "refresh",
    );

    // 本轮选定权威请求后，在途的旧摘要刷新一并作废（不按游标区分）：
    // 否则旧刷新迟到后会因序号变化重新入队，多发一次 GET。
    requestsRef.current.forEach((request) => {
      if (request.type !== "refresh") return;
      invalidateRequest(request);
    });

    issueRequest(spec);
    // 登记「未完成的权威刷新」：负责人变更（面板 ↔ 容器）不改变这项责任，
    // 只有权威摘要成功应用或根评论确认删除才清除。
    setCommentPendingRefresh(slug, rootId, spec.cursor);
  }, [addPendingRefetch, invalidateRequest, issueRequest, rootId, slug]);

  const handleWriteEvent = useCallback(
    (event: CommentWriteEvent) => {
      if (event.type === "handover") return;
      // 按事件序号去重：兼容 StrictMode 的重复订阅
      if (event.seq <= processedEventSeqRef.current) return;
      processedEventSeqRef.current = event.seq;

      // 根评论已被删除：该楼的面板进入终止态
      if (event.type === "root_deleted") {
        enterRootDeleted();
        return;
      }
      const outcome = event.outcome;
      if (!outcome) return;
      // 该楼已确认不存在：不再写摘要，也不再为它安排刷新
      if (rootGoneRef.current) return;
      let rootGone = false;

      if (outcome.status === "created") {
        const comment = outcome.comment;
        applyReplies(
          mergeReplyItems(repliesRef.current, [comment], deletedIdsRef.current),
        );
        // 摘要可能已包含本次写入（重挂载后读到的列表摘要）：
        // 此时不做乐观加减，计数等权威读确认。
        if (!isCommentRootSummaryUncertain(rootKey)) {
          const rootState = rootStateRef.current;
          applyRoot({
            ...rootState,
            replyCount: rootState.replyCount + 1,
            latestReply: comment,
          });
          summaryRef.current?.(rootStateRef.current);
        }
      } else if (outcome.status === "deleted") {
        const deletedId = outcome.commentId;
        const remaining = repliesRef.current.filter(
          (item) => item.id !== deletedId,
        );
        cleanupDeletedReply(deletedId);
        // 目标已被他人删除（404 幂等命中）：回复数已被权威读扣过，
        // 再乐观减一就会多扣一次；只清理条目，计数等权威读确认。
        if (!outcome.alreadyGone && !isCommentRootSummaryUncertain(rootKey)) {
          const rootState = rootStateRef.current;
          const fullyLoaded = nextAfterRef.current === null;
          const wasLatest =
            rootState.latestReply !== null &&
            rootState.latestReply.id === deletedId;
          applyRoot({
            ...rootState,
            replyCount: Math.max(0, rootState.replyCount - 1),
            latestReply: wasLatest
              ? fullyLoaded
                ? remaining[remaining.length - 1] ?? null
                : null
              : rootState.latestReply,
          });
          summaryRef.current?.(rootStateRef.current);
        }
      } else if (outcome.status === "error") {
        const error = outcome.error;
        if (error?.code === "reply_target_not_found") {
          const targetId = outcome.submitted?.replyToId ?? null;
          if (targetId !== null) cleanupDeletedReply(targetId);
          resetReplyTargetRef();
          // 提示由当前面板的结算订阅统一负责：原发表框可能已卸载
          setNotice("被回复的评论已被删除，已改为回复主评论，请再次确认发表。");
        } else if (error?.code === "comment_not_found") {
          enterRootDeleted();
          rootGone = true;
        }
      }

      // 根评论已被删除：该楼不再需要权威刷新
      if (rootGone) return;
      settleAuthoritativeRefresh();
    },
    [
      applyReplies,
      applyRoot,
      cleanupDeletedReply,
      enterRootDeleted,
      resetReplyTargetRef,
      settleAuthoritativeRefresh,
    ],
  );

  // 事件通道：挂载后订阅，并补发「快照序号之后」的事件覆盖挂载空窗
  useLayoutEffect(() => {
    const listener = (event: CommentWriteEvent) => {
      handleWriteEvent(event);
    };
    const unsubscribe = subscribeCommentRootEvents(rootKey, listener);
    const after = processedEventSeqRef.current;
    // 补发缓冲有界：基线早于缓冲窗口说明这段历史已被丢弃，首屏要按重建对账
    replayIncompleteRef.current = after < getCommentEventBufferStart();
    getCommentRootEventsAfter(rootKey, after).forEach(listener);

    return unsubscribe;
  }, [handleWriteEvent, rootKey]);

  // 面板范式（复用看图弹层）：portal 到 body + 背景 inert + Esc 关闭 + 焦点还原
  useEffect(() => {
    // 触发入口在挂载时锁定：面板存续期间外部列表变化不影响回焦落点
    const trigger = triggerRef.current;
    const background = [...document.body.children].filter(
      (el) => !el.contains(backdropRef.current) && !el.hasAttribute("inert"),
    );
    background.forEach((el) => el.setAttribute("inert", ""));

    if (focus === "composer") {
      textareaRef.current?.focus();
    } else {
      closeRef.current?.focus();
    }

    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);

    return () => {
      document.removeEventListener("keydown", onKey);
      // 必须解除 inert，否则背景不可聚焦
      background.forEach((el) => el.removeAttribute("inert"));
      if (trigger && trigger.isConnected) {
        trigger.focus();
      } else {
        // 触发入口已随根评论移除而卸载：回退到评论区标题
        document.getElementById("note-comments-heading")?.focus();
      }
    };
  }, [focus]);

  /** 重试失败的摘要刷新：沿用已装载的游标重新取一次权威摘要。 */
  const handleSummaryRetry = () => {
    setSummaryError(null);
    issueRequest({ type: "refresh", cursor: lastAppliedCursorRef.current });
  };

  const handleLoadMore = () => {
    if (nextAfter === null || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    issueRequest({ type: "advance", cursor: nextAfter });
  };

  const handleReplyTarget = useCallback(
    (item: CommentItem) => {
      const next: NoteCommentReplyTarget = {
        parentId: rootId,
        replyToId: item.id,
        replyToName: item.author.displayName,
      };
      replyTargetRef.current = next;
      setReplyTarget(next);
      textareaRef.current?.focus();
    },
    [rootId],
  );

  /** 面板发表框的成功回调：回复绝不进入根列表与 localCreatedRef。 */
  const handleThreadCommentCreated = useCallback(() => {
    // 草稿清理由容器持有的稳定回调按「比对后清空」统一执行
  }, []);

  // 发表框只关心「发表」类在途写入：删除在途时提交按钮仍可用
  const createInFlight = snapshot.createInFlight > 0;

  return createPortal(
    <div
      className="note-comment-thread-backdrop"
      ref={backdropRef}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="note-comment-thread-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="note-comment-thread-title"
      >
        <div className="note-comment-thread-head">
          <h2 className="note-comment-thread-title" id="note-comment-thread-title">
            评论详情
          </h2>
          <button
            ref={closeRef}
            type="button"
            className="note-comment-thread-close"
            aria-label="关闭评论详情"
            onClick={() => onClose()}
          >
            ×
          </button>
        </div>

        <div className="note-comment-thread-body">
          {rootDeleted ? (
            <p className="note-comment-thread-state">该评论已被删除</p>
          ) : (
            <>
              <ul className="note-comment-thread-root">
                <NoteCommentCard
                  item={rootSnapshot}
                  variant="root"
                  readOnly
                  viewerStatus={viewerStatus}
                  viewer={viewer}
                />
              </ul>

              <div className="note-comment-thread-composer">
                <NoteCommentComposer
                  slug={slug}
                  scope={commentReplyScope(rootId)}
                  replyTarget={replyTarget}
                  onResetReplyTarget={resetReplyTargetRef}
                  textareaRef={textareaRef}
                  viewerStatus={viewerStatus}
                  viewer={viewer}
                  onRetryViewer={onRetryViewer}
                  onRefreshViewerAfterConflict={onRefreshViewerAfterConflict}
                  onDisableGuestComments={onDisableGuestComments}
                  onCommentCreated={handleThreadCommentCreated}
                  inFlight={createInFlight}
                  onWriteStart={onWriteStart}
                  onWriteSettled={onWriteSettled}
                  keepRequestOnUnmount
                />
                {notice ? (
                  <p className="note-comment-thread-notice" role="status">
                    {notice}
                  </p>
                ) : null}
              </div>

              {status === "loading" ? (
                <p className="note-comment-thread-state" role="status">
                  正在读取回复…
                </p>
              ) : status === "error" ? (
                <div
                  className="note-comment-thread-state note-comment-thread-state-error"
                  role="alert"
                >
                  <p>{errorMessage}</p>
                  <button
                    type="button"
                    className="note-comments-btn"
                    onClick={() => setReloadSeq((n) => n + 1)}
                  >
                    重新读取
                  </button>
                </div>
              ) : (
                <>
                  <p className="note-comment-thread-count">
                    相关回复共 {rootSnapshot.replyCount} 条
                  </p>

                  <ol className="note-comment-thread-list">
                    {replies.map((reply) => (
                      <NoteCommentCard
                        key={reply.id}
                        item={reply}
                        variant="reply"
                        viewerStatus={viewerStatus}
                        viewer={viewer}
                        onReply={handleReplyTarget}
                        onRefreshViewerAfterConflict={onRefreshViewerAfterConflict}
                        onWriteStart={onWriteStart}
                        onWriteSettled={onWriteSettled}
                        keepRequestOnUnmount
                      />
                    ))}
                  </ol>

                  {loadMoreError ? (
                    <p className="note-comment-thread-error" role="alert">
                      {loadMoreError}
                    </p>
                  ) : null}

                  {summaryError ? (
                    <div className="note-comment-thread-error" role="alert">
                      <p>{summaryError}</p>
                      <button
                        type="button"
                        className="note-comments-btn"
                        onClick={handleSummaryRetry}
                      >
                        重试读取摘要
                      </button>
                    </div>
                  ) : null}

                  {nextAfter !== null ? (
                    <div className="note-comment-thread-more">
                      <button
                        type="button"
                        className="note-comments-btn"
                        onClick={handleLoadMore}
                        disabled={loadingMore}
                      >
                        {loadingMore ? "正在读取更多回复…" : "展开更多回复"}
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
