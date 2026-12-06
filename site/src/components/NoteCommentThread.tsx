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
  hasReplyIdentityMismatch,
  hasUnverifiedTailItems,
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
  getCommentEventEvictedThrough,
  getCommentRootEventsAfter,
  getCommentRootSnapshot,
  isCommentRootSummaryUncertain,
  markCommentRootTerminated,
  noteCommentRootSummaryApplied,
  openCommentPendingRefresh,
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
  /** 重建在途期间用户点过「展开更多回复」：重建生效后按新游标补发。 */
  const expandAfterRebuildRef = useRef(false);
  /** 用户点「展开更多回复」发出的请求 id：只有它代表用户的展开意图。 */
  const userExpandRequestIdRef = useRef<number | null>(null);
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
    scheduler.inflightRequests().forEach((request) => scheduler.invalidate(request));
    closeRef.current?.focus();
    // 只通知容器一次：容器的回执会再广播一条终止事件，避免来回通知
    if (firstTime) {
      rootDeletedRef.current?.(rootId);
    }
  }, [rootId, scheduler, slug]);

  const issueRequest = useCallback(
    (spec: RequestSpec): number => {
      const ctrl = new AbortController();
      // 类型与游标必须成对使用：重建的游标恒为 null（见 RequestSpec）
      const request = scheduler.issue(
        spec,
        ctrl,
        getCommentRootSnapshot(rootKey).seq,
      );

      fetchCommentReplies(
        rootId,
        {
          ...(request.cursor === null ? {} : { after: request.cursor }),
          signal: ctrl.signal,
        },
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
          // 只有持有加载锁的请求才能解锁：
          // 摘要刷新（同一游标但不是翻页）先返回时不得提前解锁分页
          if (scheduler.settle(request)) setLoadingMore(false);
        });

      return request.id;
    },
    // handlePageResponse / handlePageError 通过调度器读取最新状态，保持函数稳定
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rootId, rootKey, scheduler],
  );

  /**
   * 作废旧列表上的分页：迟到的旧分页不得落地（会闪一次旧内容），
   * 排队里的旧游标重发也不得再执行（会跳过中间页）。
   *
   * 只保留**用户点过「展开更多回复」**的意图——结算内部重发的翻页不算，
   * 否则重建成功后会把用户没要的那一页也补发一次。
   */
  const invalidateStalePagination = useCallback(() => {
    let invalidated = false;
    scheduler.inflightRequests().forEach((request) => {
      if (request.type !== "advance") return;
      invalidated = true;
      // 只有**仍在途**的用户翻页才代表尚未满足的展开意图；
      // 已经落地的翻页在 applyPage 里清掉了这个标记。
      if (request.id === userExpandRequestIdRef.current) {
        expandAfterRebuildRef.current = true;
      }
      scheduler.invalidate(request);
    });
    scheduler.retainPendingRefetch((item) => item.type !== "advance");
    if (invalidated) {
      // 被作废的请求不会再落定：加载态必须在这里释放，
      // 否则「展开更多回复」会一直停在加载中。
      setLoadingMore(false);
      setLoadMoreError(null);
    }
  }, [scheduler]);

  /**
   * 请求重建（替换语义，必须从第 1 页发起）：
   * 已有重建在途、或待重发队列里已有重建时不重复发起；
   * 同样的状态（签名相同）不重复重建。
   */
  const requestRebuild = useCallback(() => {
    if (scheduler.isRebuildInFlight()) return;
    if (scheduler.pendingRefetches().some((item) => item.type === "rebuild")) return;
    // 不用「上次重建成功后的本地签名」去重：权威响应已经给出新的不一致证据时，
    // 历史本地状态不能否决它（否则已删除的回复会一直留在面板里）。
    // 重复重建只靠「已有重建在途 / 已在排队」合并。
    invalidateStalePagination();
    issueRequest({ type: "rebuild", cursor: null });
  }, [invalidateStalePagination, issueRequest, scheduler]);

  /**
   * 请求读一次权威尾页（只刷新摘要，不合并条目），用来核对覆盖区间之外的本地尾部。
   *
   * 区间外有多条本地条目时不能直接重建：用户正常连续发表两条也会落进这个形态，
   * 重建会把刚发表的回复连同已加载的后续页一起抹掉（要再点一次展开才看得到）。
   * 读回尾页后由既有的双向身份比对、游标不一致与末页条数校验决定是否真的需要重建。
   *
   * 同游标已有在途请求时不抢：它落地时自己就会对账（用户展开与结算重发都算）。
   */
  const requestTailVerification = useCallback(
    (cursor: number) => {
      if (scheduler.isRebuildInFlight()) return;
      if (scheduler.pendingRefetches().some((item) => item.type === "rebuild")) return;
      if (scheduler.inflightRequests().some((request) => request.cursor === cursor)) return;
      issueRequest({ type: "refresh", cursor });
    },
    [issueRequest, scheduler],
  );

  /**
   * 末页条数校验：已到末页且本地条数与权威回复数不一致时，
   * 说明有回复被他人删除（本地多出来）或新增（本地少一截），
   * 使已加载分页失效并从第 1 页替换重建（保留线程草稿）。
   *
   * 权威刷新只覆盖 root，缺失的回复只能靠重建取回；
   * 重建签名去重避免同样的状态反复重建。
   */
  const validateLastPage = useCallback(() => {
    if (nextAfterRef.current !== null) return;
    const rootState = rootStateRef.current;
    const local = repliesRef.current.length;
    if (local === rootState.replyCount) return;
    requestRebuild();
  }, [requestRebuild]);

  const applyPage = useCallback(
    (request: PendingRequest, page: { root: CommentItem; items: CommentItem[]; nextAfter: number | null }) => {
      if (request.id === userExpandRequestIdRef.current) {
        // 用户的展开已经落地：不再有待满足的展开意图
        userExpandRequestIdRef.current = null;
      }
      // 更新的读取已经成功应用过：这份旧响应不得再回退列表、游标与发表目标
      const superseded = scheduler.isSupersededByApplied(request);
      // 这份请求发出之后列表被替换过：旧版本的翻页响应一律不再落地
      const listReplacedSince = scheduler.isListReplacedSince(request);
      const stale = superseded || listReplacedSince;
      if (!superseded) {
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
      // 整楼对账与重建都会替换整份列表。
      // 重建不受「被更新的读取取代」约束：普通翻页先成功不得吞掉已经发出的重建
      // （它的目的就是修正已确认的不一致，结果必须落地）。
      // 整楼摘要刷新则仍受取代约束，否则会把已经可见的新回复换回旧快照。
      const replacesList =
        !listReplacedSince &&
        (request.type === "rebuild" || (coversWholeThread && !superseded));
      /** 被更新的读取取代的末页：整包丢弃并按原游标重读，不参与下面任何判定。 */
      let discardedTailPage = false;
      if (replacesList) {
        // 这份权威响应就是全部回复：直接对账，替换本地列表与游标。
        // 「等量替换」（他人删除一条 + 他人发表一条）只比总数会漏掉已删除的条目；
        // 本地还留着后续页时，权威响应说没有后续页就必须把游标一并收回，
        // 否则面板既留着已删除的回复，又会继续请求不存在的下一页。
        applyReplies(
          mergeReplyItems([], page.items, deletedIdsRef.current),
        );
        applyNextAfter(page.nextAfter);
        // 列表版本前进：旧游标属于旧列表，复用它会把中间页整页跳过。
        // 作废旧版本的在途与排队翻页，并按这次响应的新游标重发，保留展开意图
        // （包括重建在途期间用户点过「展开更多回复」的那一次）。
        if (scheduler.replaceListVersion() || expandAfterRebuildRef.current) {
          setLoadingMore(false);
          setLoadMoreError(null);
          if (page.nextAfter !== null) {
            scheduler.addPendingRefetch({ type: "advance", cursor: page.nextAfter });
          }
          expandAfterRebuildRef.current = false;
        }
      } else if (request.type === "advance" && !listReplacedSince) {
        // 独立分页：合并缺失页并推进游标。
        // 摘要令牌只管摘要——较新的摘要重试不得吞掉这次翻页的游标更新。
        //
        // 例外：已被更晚的读取取代的**末页**不得宣告列表完整。
        // 它读到的是旧快照：期间他人删掉尾页上的一条又补发一条，
        // 总数与最新回复都可能恰好相同，落地后既留着已删除的回复，
        // 又把展开入口关掉，漏掉的新回复只能重开面板才翻得到。
        // 整包丢弃并按原游标重读一次，由新读取决定末页。
        // 非末页仍按现有规则合并，避免吞掉用户请求的那一页。
        if (superseded && page.nextAfter === null) {
          discardedTailPage = true;
          // 只有带游标的翻页才持有加载锁；首屏重读没有锁可接，别把加载态卡住。
          if (request.cursor !== null) setLoadingMore(true);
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
      if (scheduler.applySummaryToken(request.summaryToken)) {
        scheduler.setLastAppliedCursor(request.cursor);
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
        scheduler.setRetrySpec(null);
      }

      if (request.type === "rebuild") {
        scheduler.setRebuildInFlight(false);
      }

      // 被取代的末页整包丢弃：条目、游标与一致性判定都交给按原游标的重读。
      if (discardedTailPage) return;

      // 发表目标校验：列表已完整（没有后续页）或这份权威响应已覆盖整楼时，
      // 确实没有该回复才判定为已删除。
      // 首屏缺失本身不是删除证据——目标可能仍在后续页。
      const target = replyTargetRef.current;
      if (
        !stale &&
        target.replyToId !== null &&
        (nextAfterRef.current === null || coversWholeThread) &&
        !repliesRef.current.some((item) => item.id === target.replyToId)
      ) {
        resetReplyTargetRef();
        setNotice("被回复的评论已被删除，已改为回复主评论，请再次确认发表。");
      }

      // 部分页：已加载区间的条目身份不一致时必须重建。
      // 只比总数会漏掉「等量替换」：总数不变但条目已经换人，
      // 本地留着已删除的条目还能被选成回复目标。
      // 覆盖整楼的权威响应已在上面对账，不需要重建。
      // 刚刚用这份权威响应替换过列表：本地已经与它一致，
      // 这份响应不得再触发重建（否则不一致的夹具/契约会让重建自我循环）。
      const mayTriggerRebuild = !replacesList;
      if (
        mayTriggerRebuild &&
        !stale &&
        !coversWholeThread &&
        hasReplyIdentityMismatch(
          repliesRef.current,
          page.items,
          request.cursor,
          page.nextAfter,
          // 本地已到末页时做双向比较：权威响应多出本地未知的条目同样说明列表过时。
          // 翻页（advance）本来就会带回未知条目，不参与这项判定。
          request.type === "refresh" && nextAfterRef.current === null,
        )
      ) {
        requestRebuild();
      }

      // 本地自认已到末页时，权威摘要的最新回复与本地尾条不一致同样说明列表已过时：
      // 新回复可能落在这次刷新的覆盖区间之外（下一页），
      // 已删除的回复也可能落在更早的页——只比覆盖区间与总数都发现不了。
      // 本地自认已到末页，但权威**尾页**刷新仍返回后续游标：服务端比本地多出一页。
      // 跨页等量替换时计数与最新回复都可能恰好相同，只能靠游标不一致发现。
      // 首屏刷新（无游标）不适用：恰好填满一页时用户刚发表的回复本来就在下一页之外，
      // 权威总数与最新回复都能确认它，保留完整列表。
      if (
        mayTriggerRebuild &&
        !stale &&
        request.type === "refresh" &&
        request.cursor !== null &&
        nextAfterRef.current === null &&
        page.nextAfter !== null
      ) {
        requestRebuild();
      }

      if (
        mayTriggerRebuild &&
        !stale &&
        request.type === "refresh" &&
        nextAfterRef.current === null
      ) {
        const localTailId =
          repliesRef.current.length > 0
            ? repliesRef.current[repliesRef.current.length - 1].id
            : null;
        if (localTailId !== (page.root.latestReply?.id ?? null)) {
          requestRebuild();
        }
      }

      // 本地声称已到末页时，落在这次响应覆盖区间之外的本地条目也要能对上账：
      // 首屏刷新只覆盖前一页，本地尾部之外若已被他人等量替换，
      // 总数与最新回复都可能恰好相同，上面几项判定全都发现不了。
      // 先读一次权威尾页再决定是否重建：直接重建会把正常连续发表的回复一起抹掉。
      if (
        mayTriggerRebuild &&
        !stale &&
        nextAfterRef.current === null &&
        page.nextAfter !== null &&
        hasUnverifiedTailItems(
          repliesRef.current,
          page.items,
          request.cursor,
          page.nextAfter,
          page.root.replyCount,
          page.root.latestReply?.id ?? null,
        )
      ) {
        requestTailVerification(page.nextAfter);
      }

      if (mayTriggerRebuild) validateLastPage();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      applyReplies,
      applyNextAfter,
      applyRoot,
      requestRebuild,
      requestTailVerification,
      rootId,
      scheduler,
      slug,
      validateLastPage,
    ],
  );

  /** 在途写入归零后重发待重发条目：类型最强的一条先发（重建 > 合并 > 只刷新摘要）。 */
  const processPendingRefetch = useCallback(() => {
    if (getCommentRootSnapshot(rootKey).inFlight > 0) return;
    // 重建在途时不重发任何待重发条目：迟到的旧分页不得用旧游标再发一次 GET，
    // 重建自己也不得重复发起。展开意图等重建生效后按新游标补发。
    if (scheduler.isRebuildInFlight()) return;
    const entry = scheduler.takeStrongestRefetch();
    if (entry === null) return;
    issueRequest(entry);
  }, [issueRequest, rootKey, scheduler]);

  /**
   * 写入期间到达的响应整包丢弃（成功与失败共用同一条判定）。
   *
   * 保留原请求类型入队，由写入结算重发：既不写摘要，也不写错误态。
   * 首屏、翻页与重建各自保留自己的类型，重建不会被降级成合并。
   */
  const discardDuringWrite = useCallback(
    (request: PendingRequest): void => {
      if (request.type === "rebuild") scheduler.setRebuildInFlight(false);
      const appliedId = scheduler.appliedRequestId(request.cursor);
      if (appliedId !== undefined && appliedId > request.id) return;
      for (const other of scheduler.inflightRequests()) {
        if (other.id !== request.id && other.cursor === request.cursor) return;
      }
      scheduler.addPendingRefetch(toRefetchSpec(request));
      processPendingRefetch();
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
      if (request.type === "rebuild") scheduler.setRebuildInFlight(false);
      if (request.type === "refresh") {
        // 摘要错误按摘要令牌判定是否过期：
        // 更新的权威摘要已经生效时，晚到的摘要错误只会误导用户。
        if (scheduler.isSummaryStale(request.summaryToken)) return;
        // 摘要刷新失败不是翻页失败：末页没有「展开更多回复」按钮，
        // 单独提示并给出重试入口，权威读取成功后提示自动消失。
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
    );

    return () => {
      scheduler.invalidateAll();
    };
  }, [issueRequest, reloadSeq, scheduler]);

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
    if (!scheduler.isFirstPageRequested()) {
      openCommentPendingRefresh(slug, rootId, null);
      return;
    }
    // 结算时仍在途的 advance / rebuild 请求一律整包丢弃并记入待重发：
    // rebuild 必须保留替换语义，不能降级成 advance。
    scheduler.inflightRequests().forEach((request) => {
      if (request.type === "advance" || request.type === "rebuild") {
        scheduler.addPendingRefetch(toRefetchSpec(request));
      }
    });

    // 本轮请求的类型与游标必须成对：默认只刷新摘要（游标沿用已装载的位置）
    let spec: RequestSpec = {
      type: "refresh",
      cursor: scheduler.lastAppliedCursor(),
    };
    // 待重发里类型最强的一条接管本轮摘要刷新（重建 > 合并 > 只刷新摘要）
    const strongest = scheduler.takeStrongestRefetch();
    if (strongest !== null) {
      spec = strongest;
    } else if (scheduler.retrySpec() !== null) {
      // 首屏或重建尚未成功装载过：沿用失败请求的完整描述。
      // 只刷新摘要无法恢复回复列表；但也不能把失败类型与上次成功游标
      // 重新组合——带游标的重建只会拿到尾页，会把整份列表替换成尾页。
      spec = scheduler.retrySpec() as RequestSpec;
    }
    // 本轮请求已覆盖同游标的待重发条目；本轮权威读取也一并覆盖所有
    // 待重发的摘要刷新（不限游标）：否则旧刷新会在权威分页之后再发一次 GET。
    scheduler.retainPendingRefetch(
      (item) => item.cursor !== spec.cursor && item.type !== "refresh",
    );

    if (spec.type === "rebuild") {
      // 选中重建：旧列表上的分页一律作废，只保留用户点过「展开更多回复」的意图。
      // 否则迟到的旧分页会先按旧游标重发（多一次 GET），
      // 重建替换列表后也无法再按新游标补发。
      invalidateStalePagination();
    }

    // 本轮选定权威请求后，在途的旧摘要刷新一并作废（不按游标区分）：
    // 否则旧刷新迟到后会因序号变化重新入队，多发一次 GET。
    scheduler.inflightRequests().forEach((request) => {
      if (request.type !== "refresh") return;
      scheduler.invalidate(request);
    });

    issueRequest(spec);
    // 登记「未完成的权威刷新」：负责人变更（面板 ↔ 容器）不改变这项责任，
    // 只有权威摘要成功应用或根评论确认删除才清除。
    openCommentPendingRefresh(slug, rootId, spec.cursor);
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
    // 补发缓冲有界：只有这栋楼自己的结算基线落在已被淘汰的区间内，才可能丢过事件。
    // 从未结算过的楼（基线 0）没有可丢的历史——缓冲里只要有别栋楼的事件，
    // 拿「最旧一条的序号」当水位就会把它的正常首屏误判成补发不完整。
    replayIncompleteRef.current =
      after > 0 && after < getCommentEventEvictedThrough();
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
    issueRequest({ type: "refresh", cursor: scheduler.lastAppliedCursor() });
  };

  const handleLoadMore = () => {
    if (nextAfter === null || loadingMore) return;
    // 重建在途时不按旧游标发起普通翻页：旧游标属于旧列表，
    // 先成功的翻页会让重建被判定为过期，而它修正的不一致就没有补救读取。
    // 展开意图记下来，等重建生效后按新游标补发。
    if (scheduler.isRebuildInFlight()) {
      expandAfterRebuildRef.current = true;
      return;
    }
    setLoadingMore(true);
    setLoadMoreError(null);
    userExpandRequestIdRef.current = issueRequest({
      type: "advance",
      cursor: nextAfter,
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
