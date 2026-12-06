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
  fetchCommentReplies,
  isAbortLike,
  type CommentItem,
  type ViewerSession,
} from "../data/comments";
import { NoteCommentCard } from "./NoteCommentCard";
import {
  CommentThreadScheduler,
  decideReconciliation,
  isIdInCoveredRange,
  isRootDeletedError,
  mergeReplyItems,
  toRefetchSpec,
  type PendingRequest,
  type RequestSpec,
} from "./noteCommentThreadScheduler";
import {
  clearCommentPendingRefresh,
  commentReplyScope,
  commentRootKey,
  completeCommentRootSummary,
  getCommentDeletedReplyIds,
  getCommentEventEvictedThrough,
  getCommentEventSeq,
  getCommentPendingRefreshGeneration,
  getCommentRootEventsAfter,
  getCommentRootSnapshot,
  isCommentRootSummaryUncertain,
  isCommentRootTerminated,
  markCommentRootTerminated,
  openCommentPendingRefresh,
  recordCommentDeletedReplyId,
  subscribeCommentRoot,
  subscribeCommentRootEvents,
  type CommentWriteEvent,
  type CommentWriteOutcome,
  type CommentWriteTarget,
} from "./commentWriteStore";
import {
  formatViewerConflictMessage,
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

interface ThreadNotice {
  text: string;
  /** 本条提示对应的目标 id（null 表示已复位为回复主评论）。 */
  targetId: number | null;
  /** 跨页会话冲突恢复失败时提供可见的重试入口。 */
  retryViewer?: boolean;
}

const TARGET_RESET_NOTICE =
  "被回复的评论已被删除，已改为回复主评论，请再次确认发表。";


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
  const [notice, setNotice] = useState<ThreadNotice | null>(null);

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
  const viewerRef = useRef(viewer);
  viewerRef.current = viewer;
  const onRefreshViewerRef = useRef(onRefreshViewerAfterConflict);
  onRefreshViewerRef.current = onRefreshViewerAfterConflict;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (viewerStatus === "ready" && viewer !== null) {
      setNotice((current) => (current?.retryViewer ? null : current));
    }
  }, [viewer, viewerStatus]);

  // —— 面板状态的同步镜像：同一 tick 内连续结算时不会读到过期值 ——
  const rootStateRef = useRef<CommentItem>(root);
  const repliesRef = useRef<CommentItem[]>([]);
  const nextAfterRef = useRef<number | null>(null);
  const replyTargetRef = useRef<NoteCommentReplyTarget>(replyTarget);
  replyTargetRef.current = replyTarget;
  /**
   * 已删除的回复 id。
   *
   * 初值取自逐楼 store：面板关闭重开后不会再补发到之前的删除事件，
   * 但更早的 201 仍可能带着指向已删除目标的引用前缀迟到。
   */
  const deletedIdsRef = useRef<Set<number>>(
    new Set(getCommentDeletedReplyIds(rootKey)),
  );
  const processedEventSeqRef = useRef<number>(0);
  const eventBaselineRef = useRef<number | null>(null);
  /**
   * 挂载补发是否完整。
   *
   * 补发缓冲有界：基线早于缓冲窗口时，这段历史已被丢弃，
   * 首屏必须按重建（替换整份列表）对账，而不是合并。
   */
  const replayIncompleteRef = useRef(false);
  /**
   * 请求调度器：请求表、游标索引、摘要令牌、翻页加载锁与待重发队列都在它那里。
   *
   * 面板只消费状态与操作：请求的成功、失败与作废只更新调度器一处状态。
   */
  const schedulerRef = useRef<CommentThreadScheduler | null>(null);
  if (schedulerRef.current === null) {
    schedulerRef.current = new CommentThreadScheduler();
  }
  const scheduler = schedulerRef.current;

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
    // 挂载补发的起点是**全局**事件序号：逐楼结算序号不能用来判断全局缓冲是否丢过事件
    // （别的楼挤掉旧事件后，久未写入的楼会被误判成补发不完整，首屏白白走替换重建）。
    // 逐楼 snapshot.seq 继续用于写入仲裁。
    eventBaselineRef.current = getCommentEventSeq();
    processedEventSeqRef.current = eventBaselineRef.current;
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

  const syncLoadingMore = useCallback(() => {
    setLoadingMore(scheduler.isPaginationLocked());
  }, [scheduler]);

  // —— 分页请求 ——————————————————————————————————————————————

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
    // 终止状态登记在模块级 store：重挂载后的容器不会为这栋楼再发 GET
    markCommentRootTerminated(slug, rootId);
    scheduler.invalidateAll();
    syncLoadingMore();
    closeRef.current?.focus();
    // 只通知容器一次：容器的回执会再广播一条终止事件，避免来回通知
    if (firstTime) {
      rootDeletedRef.current?.(rootId);
    }
  }, [rootId, scheduler, slug, syncLoadingMore]);

  const issueRequest = useCallback(
    (
      spec: RequestSpec,
      options?: { userExpand?: boolean; refreshGeneration?: number | null },
    ): number => {
      const ctrl = new AbortController();
      // 类型与游标必须成对使用：重建的游标恒为 null（见 RequestSpec）
      const request = scheduler.issue(
        spec,
        ctrl,
        getCommentRootSnapshot(rootKey).seq,
        options,
      );
      syncLoadingMore();

      fetchCommentReplies(
        rootId,
        {
          ...(request.cursor === null ? {} : { after: request.cursor }),
          signal: ctrl.signal,
        },
      )
        .then(
          (page) => {
            if (ctrl.signal.aborted) return;
            scheduler.settle(request);
            syncLoadingMore();
            handlePageResponse(request, page);
          },
          (error: unknown) => {
            scheduler.settle(request);
            syncLoadingMore();
            if (!isAbortLike(error, ctrl.signal)) handlePageError(request, error);
          },
        );

      return request.id;
    },
    // handlePageResponse / handlePageError 通过调度器读取最新状态，保持函数稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rootId, rootKey, scheduler, syncLoadingMore],
  );

  /** 请求重建（替换语义，必须从第 1 页发起）；具体作废与去重由调度器仲裁。 */
  const requestRebuild = useCallback(() => {
    const plan = scheduler.prepareRebuild();
    if (!plan) return;
    syncLoadingMore();
    if (plan.invalidatedPagination) {
      setLoadMoreError(null);
    }
    // 核对读或对账触发的重建登记新代次并绑定到本次请求：
    // 较早发出的跨游标摘要响应不得清掉这份重建责任。
    const generation = openCommentPendingRefresh(slug, rootId, plan.spec.cursor);
    issueRequest(plan.spec, { refreshGeneration: generation });
  }, [issueRequest, rootId, scheduler, slug, syncLoadingMore]);

  /** 请求读一次不写摘要的权威尾页，核对覆盖区间之外的本地尾部。 */
  const requestTailVerification = useCallback(
    (cursor: number) => {
      const spec = scheduler.prepareTailVerification(cursor);
      if (spec) issueRequest(spec);
    },
    [issueRequest, scheduler],
  );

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
      // 跨面板实例保留：重开的面板合并迟到的 201 时也要过滤这条引用前缀。
      recordCommentDeletedReplyId(rootKey, deletedId);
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
    [applyReplies, resetReplyTargetRef, rootKey],
  );

  const applyPage = useCallback(
    (request: PendingRequest, page: { root: CommentItem; items: CommentItem[]; nextAfter: number | null }) => {
      // 更新的读取已经成功应用过：这份旧响应不得再回退列表、游标与发表目标
      const superseded = scheduler.isSupersededByApplied(request);
      // 这份请求发出之后列表被替换过：旧版本的翻页响应一律不再落地
      const listReplacedSince = scheduler.isListReplacedSince(request);
      const stale = superseded || listReplacedSince;
      const previousReplies = repliesRef.current;
      // 核对读不是权威读：不登记请求身份，也不登记列表身份。
      if (!superseded && request.type !== "verify") {
        scheduler.markApplied(request.cursor, request.id);
        // 列表读取（首屏 / 翻页 / 重建）才登记列表身份：
        // 摘要刷新不写列表，不能替代列表读取。
        if (request.type !== "refresh") {
          scheduler.markAppliedList(request.cursor, request.id);
        }
      }

      // 权威响应是否覆盖整楼：无游标且没有后续页时，这份响应就是全部回复。
      const coversWholeThread =
        request.cursor === null && page.nextAfter === null;
      // 只有显式 rebuild 才替换整份列表与游标：
      // refresh 只负责覆盖根摘要，不得按响应形状隐式改写列表或清空 nextAfter；
      // 若整楼响应证明本地需要替换列表，由下方 decideReconciliation 触发显式重建。
      const replacesList = !listReplacedSince && request.type === "rebuild";
      /** 被更新的读取取代的末页：整包丢弃并按原游标重读，不参与下面任何判定。 */
      let discardedTailPage = false;
      if (replacesList) {
        applyReplies(
          mergeReplyItems([], page.items, deletedIdsRef.current),
        );
        applyNextAfter(page.nextAfter);
        setLoadMoreError(null);
        scheduler.replaceListVersion(page.nextAfter);
        syncLoadingMore();
      } else if (request.type === "advance" && !listReplacedSince) {
        if (superseded && page.nextAfter === null) {
          discardedTailPage = true;
          scheduler.addPendingRefetch({ type: "advance", cursor: request.cursor });
        } else {
          applyReplies(
            mergeReplyItems(repliesRef.current, page.items, deletedIdsRef.current),
          );
          applyNextAfter(page.nextAfter);
        }
      }
      // 其余情况（部分页摘要刷新 / 被取代的整楼响应 / 旧列表版本的翻页）不改列表与游标

      // 摘要写入权：同一轮里更早发起的请求后到时不得覆盖更新的权威摘要，
      // 也不得把游标改回旧值（否则下一次结算刷新会从旧游标重发）。
      if (request.type !== "verify" && scheduler.applySummaryToken(request.summaryToken)) {
        scheduler.setLastAppliedCursor(request.cursor);
        applyRoot(page.root);
        // 这次权威读已生效：摘要刷新失败的提示消失，失败的摘要描述也一并作废
        setSummaryError(null);
        scheduler.setFailedSummary(null);
        // 由 store 统一按本次请求代次完成刷新登记并记录权威摘要应用状态
        completeCommentRootSummary(slug, rootId, {
          appliedSeq: request.seqAtStart,
          refreshGeneration: request.refreshGeneration,
        });
        summaryRef.current?.(page.root);
      }

      // 首屏、翻页与重建成功应用后都回到就绪态：
      // 手动重试（重建）也必须结束「正在读取」的错误态展示。
      if (
        request.type !== "refresh" &&
        request.type !== "verify" &&
        request.cursor === null
      ) {
        setStatus("ready");
        setErrorMessage(null);
        // 列表已装载成功：失败请求的描述失效，后续结算不再沿用它
        scheduler.setRetrySpec(null);
      }

      // 被取代的末页整包丢弃：条目、游标与一致性判定都交给按原游标的重读。
      if (discardedTailPage) return;

      // 「是否可以宣告列表完整」集中在一处纯逻辑里（见 decideReconciliation）：
      // 覆盖区间身份不一致、尾条与权威最新回复不一致、末页条数不一致 → 替换重建；
      // 尾页刷新返回后续游标、区间外尾部不可信 → 按新游标读一次权威尾页对账。
      const action = decideReconciliation({
        local: repliesRef.current,
        localComplete: nextAfterRef.current === null,
        type: request.type,
        after: request.cursor,
        items: page.items,
        nextAfter: page.nextAfter,
        replyCount: page.root.replyCount,
        latestReplyId: page.root.latestReply?.id ?? null,
        stale,
        replacesList,
      });
      if (action.kind === "rebuild") {
        requestRebuild();
      } else if (action.kind === "verifyTail") {
        requestTailVerification(action.cursor);
      }

      if (!stale || replacesList) {
        // 发表目标校验：若当前目标落在服务端覆盖区间 (after, nextAfter] 内却不在响应中
        // （或整楼已读完且本地缺少它），即确认已删除——复用删除清理并保留草稿；
        // 区间外的目标继续保留，避免误清仍在后续页的合法目标。
        const targetId = replyTargetRef.current.replyToId;
        if (targetId !== null) {
          const missingInCoveredPage =
            isIdInCoveredRange(targetId, request.cursor, page.nextAfter) &&
            !page.items.some((item) => item.id === targetId);
          const missingInCompleteList =
            request.type !== "verify" &&
            (nextAfterRef.current === null || coversWholeThread) &&
            !repliesRef.current.some((item) => item.id === targetId);
          if (missingInCoveredPage || missingInCompleteList) {
            cleanupDeletedReply(targetId);
            setNotice({ text: TARGET_RESET_NOTICE, targetId: null });
          }
        }

        // 权威页清空了原有引用，说明另一页的目标也已删除。
        const cleared = new Set(
          page.items
            .filter((item) => item.replyTo === null)
            .map((item) => item.id),
        );
        for (const item of previousReplies) {
          const targetId = item.replyTo?.id;
          if (
            targetId !== undefined &&
            cleared.has(item.id) &&
            !deletedIdsRef.current.has(targetId)
          ) {
            if (replyTargetRef.current.replyToId === targetId) {
              setNotice({ text: TARGET_RESET_NOTICE, targetId: null });
            }
            cleanupDeletedReply(targetId);
          }
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      applyReplies,
      applyNextAfter,
      applyRoot,
      cleanupDeletedReply,
      requestRebuild,
      requestTailVerification,
      rootId,
      scheduler,
      slug,
      syncLoadingMore,
    ],
  );

  /** 在途写入归零后重发待重发条目：类型最强的一条先发（重建 > 合并 > 只刷新摘要）。 */
  const processPendingRefetch = useCallback(() => {
    if (getCommentRootSnapshot(rootKey).inFlight > 0) return;
    const entry = scheduler.takeNextPendingRefetch();
    if (entry === null) return;
    issueRequest(entry, {
      refreshGeneration: getCommentPendingRefreshGeneration(slug, rootId),
    });
  }, [issueRequest, rootId, rootKey, scheduler, slug]);

  /**
   * 写入期间到达的响应整包丢弃（成功与失败共用同一条判定）。
   *
   * 保留原请求类型入队，由写入结算重发：既不写摘要，也不写错误态。
   * 首屏、翻页与重建各自保留自己的类型，重建不会被降级成合并。
   */
  const discardDuringWrite = useCallback(
    (request: PendingRequest): void => {
      if (scheduler.enqueueDiscarded(request)) {
        processPendingRefetch();
      }
    },
    [processPendingRefetch, scheduler],
  );

  const handlePageResponse = useCallback(
    (
      request: PendingRequest,
      page: { root: CommentItem; items: CommentItem[]; nextAfter: number | null },
    ) => {
      // 已被同游标的新请求取代：旧响应不再写入面板状态
      if (!scheduler.isCurrent(request)) return;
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
      applyPage,
      discardDuringWrite,
      processPendingRefetch,
      rootKey,
      scheduler,
    ],
  );

  const handlePageError = useCallback(
    (request: PendingRequest, error: unknown) => {
      // 已被同游标的新请求取代：旧请求的错误不得改写面板状态
      if (!scheduler.isCurrent(request)) return;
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
      if (request.type === "verify") {
        // 核对读失败必须留重试入口：它是已加载尾部唯一的补救手段，
        // 失败后既不能提示成功也没有别的触发点，用户只能重开面板。
        scheduler.setFailedSummary(toRefetchSpec(request));
        setSummaryError("回复摘要暂时无法读取，请重试。");
        return;
      }
      if (request.type === "refresh") {
        // 摘要错误按摘要令牌判定是否过期：
        // 更新的权威摘要已经生效时，晚到的摘要错误只会误导用户。
        if (scheduler.isSummaryStale(request.summaryToken)) return;
        // 摘要刷新失败不是翻页失败：末页没有「展开更多回复」按钮，
        // 单独提示并给出重试入口，权威读取成功后提示自动消失。
        // 记下失败请求的完整描述：重试必须原样重发，不得从摘要状态反推游标。
        scheduler.setFailedSummary(toRefetchSpec(request));
        setSummaryError("回复摘要暂时无法读取，请重试。");
        return;
      }
      if (request.cursor === null) {
        // 首屏与重建读取失败：整页进入错误态，由「重新读取」重试。
        // 按列表请求自身身份判定：只有能替代这次列表读取的请求才能压掉错误。
        // 摘要令牌只管摘要响应与摘要错误——摘要已更新不代表列表已修复。
        const appliedListId = scheduler.appliedListRequestId(request.cursor);
        if (appliedListId !== undefined && appliedListId > request.id) return;
        // 记录失败请求的完整描述：手动重试与结算重发都沿用它，
        // 不得与上次成功游标重新组合（带游标的重建只会拿到尾页）
        scheduler.setRetrySpec(toRefetchSpec(request));
        setStatus("error");
        setErrorMessage("回复暂时无法读取，请稍后重试。");
        return;
      }
      // 翻页错误按请求自身身份判定：同一游标上已有更新的请求成功应用时，
      // 这次的失败不再展示（摘要是否更新与翻页是否失败是两件事）。
      const appliedId = scheduler.appliedRequestId(request.cursor);
      if (appliedId !== undefined && appliedId > request.id) return;
      setLoadMoreError("更多回复暂时无法读取，请重试。");
    },
    [enterRootDeleted, rootKey, scheduler],
  );

  // 打开即拉第 1 页
  useEffect(() => {
    if (rootGoneRef.current) return;
    setStatus("loading");
    setErrorMessage(null);
    scheduler.markFirstPageRequested();
    // 手动重试沿用上次失败请求的完整描述：重建失败后仍发重建（替换而非合并）。
    // 补发不完整时首屏按重建对账：合并会保留已经不该在列表里的旧条目。
    issueRequest(
      scheduler.retrySpec() ??
        (replayIncompleteRef.current
          ? { type: "rebuild", cursor: null }
          : { type: "advance", cursor: null }),
      {
        refreshGeneration: getCommentPendingRefreshGeneration(slug, rootId),
      },
    );

    return () => {
      scheduler.invalidateAll();
    };
  }, [issueRequest, reloadSeq, rootId, scheduler, slug]);

  // —— 结算事件处理 ————————————————————————————————————————

  /** 写入落定后的唯一权威刷新：选请求、清队列与作废均由调度器仲裁。 */
  const settleAuthoritativeRefresh = useCallback(() => {
    const plan = scheduler.prepareSettlement();
    if (!plan) {
      openCommentPendingRefresh(slug, rootId, null);
      return;
    }
    if (plan.invalidatedPagination) {
      setLoadMoreError(null);
    }
    // 登记「未完成的权威刷新」并绑定代次到本次请求：
    // 只有负责该代次（或更新代次）的权威响应才允许清除登记。
    const generation = openCommentPendingRefresh(slug, rootId, plan.spec.cursor);
    issueRequest(plan.spec, { refreshGeneration: generation });
  }, [issueRequest, rootId, scheduler, slug]);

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
        const submittedTargetId = outcome.submitted?.replyToId ?? null;
        // 仅清除本次重试对应目标的旧提示，不清理由后来选中的目标产生的新提示。
        setNotice((current) =>
          current && current.targetId === submittedTargetId ? null : current,
        );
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
          const wasSelected =
            targetId !== null && replyTargetRef.current.replyToId === targetId;
          if (targetId !== null) cleanupDeletedReply(targetId);
          setNotice(
            wasSelected
              ? { text: TARGET_RESET_NOTICE, targetId: null }
              : {
                  text: "先前回复的评论已被删除，该次发表未成功。",
                  targetId: replyTargetRef.current.replyToId,
                },
          );
        } else if (error?.code === "comment_not_found") {
          enterRootDeleted();
          rootGone = true;
        } else if (outcome.kind === "create") {
          if (outcome.handledByComposer) {
            const submittedTargetId = outcome.submitted?.replyToId ?? null;
            setNotice((current) =>
              current && current.targetId === submittedTargetId ? null : current,
            );
          } else if (
            !outcome.viewerRefreshed &&
            (error?.code === "csrf_failed" ||
              error?.code === "author_state_changed")
          ) {
            // 原容器已卸载无法恢复会话：交给当前容器的去重刷新入口恢复，
            // 保留草稿且绝不自动重发 POST。
            const prevUserId = viewerRef.current?.user?.id ?? null;
            const targetId = replyTargetRef.current.replyToId;
            const conflictCode = error.code;
            void Promise.resolve()
              .then(() => onRefreshViewerRef.current())
              .then(
                (refreshed) => {
                  if (!mountedRef.current || rootGoneRef.current) return;
                  if (!refreshed) {
                    setNotice({
                      text: "发言身份同步受阻，草稿已保留，请点击「重试连接」后再试。",
                      targetId,
                      retryViewer: true,
                    });
                    return;
                  }
                  setNotice({
                    text: formatViewerConflictMessage(
                      refreshed,
                      prevUserId,
                      conflictCode,
                    ),
                    targetId,
                  });
                },
                () => {
                  if (!mountedRef.current || rootGoneRef.current) return;
                  setNotice({
                    text: "发言身份同步受阻，草稿已保留，请点击「重试连接」后再试。",
                    targetId,
                    retryViewer: true,
                  });
                },
              );
          } else {
            setNotice({
              text:
                outcome.errorMessage ??
                "回复发表未成功，草稿已保留，请稍后重试。",
              targetId: replyTargetRef.current.replyToId,
            });
          }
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
      settleAuthoritativeRefresh,
    ],
  );

  // 事件通道：挂载后订阅，并补发「快照序号之后」的事件覆盖挂载空窗
  useLayoutEffect(() => {
    const listener = (event: CommentWriteEvent) => {
      handleWriteEvent(event);
    };
    const unsubscribe = subscribeCommentRootEvents(rootKey, listener);
    if (isCommentRootTerminated(slug, rootId)) {
      enterRootDeleted();
      return unsubscribe;
    }
    const after = processedEventSeqRef.current;
    // 补发缓冲有界：只有这次挂载空窗跨过了淘汰水位，才可能丢过事件。
    // 渲染时的全局序号之后的全部事件都还在缓冲里时，补发是完整的。
    replayIncompleteRef.current = after < getCommentEventEvictedThrough();
    getCommentRootEventsAfter(rootKey, after).forEach(listener);

    return unsubscribe;
  }, [enterRootDeleted, handleWriteEvent, rootId, rootKey, slug]);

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

  /** 重试失败的摘要读取：原样重发失败的那次请求（类型与游标成对）。 */
  const handleSummaryRetry = () => {
    setSummaryError(null);
    issueRequest(
      scheduler.failedSummary() ?? {
        type: "refresh",
        cursor: scheduler.lastAppliedCursor(),
      },
      {
        refreshGeneration: getCommentPendingRefreshGeneration(slug, rootId),
      },
    );
  };

  const handleLoadMore = () => {
    if (nextAfter === null) return;
    const spec = scheduler.prepareUserExpand(nextAfter);
    if (!spec) return;
    setLoadMoreError(null);
    issueRequest(spec, {
      userExpand: true,
      refreshGeneration: getCommentPendingRefreshGeneration(slug, rootId),
    });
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
      setNotice(null);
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
                    {notice.text}
                    {notice.retryViewer && viewerStatus !== "error" ? (
                      <button
                        type="button"
                        className="note-comment-link-btn"
                        onClick={onRetryViewer}
                      >
                        重试连接
                      </button>
                    ) : null}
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
