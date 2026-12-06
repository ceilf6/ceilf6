import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CommentApiError,
  fetchNoteComments,
  fetchViewerSession,
  fetchCommentReplies,
  isAbortLike,
  type CommentItem,
  type ViewerSession,
} from "../data/comments";
import { NoteCommentCard } from "./NoteCommentCard";
import { NoteCommentComposer, type ViewerLoadStatus } from "./NoteCommentComposer";
import { NoteCommentThread } from "./NoteCommentThread";
import {
  compareRootListItems,
  mergeRootList,
  type RootListMergeInput,
} from "./noteCommentsListMerge";
import {
  claimCommentPendingRefresh,
  clearCommentPendingRefresh,
  forgetCommentRootSummaryUncertain,
  commentRootKey,
  getCommentEventSeq,
  getCommentPendingRefreshes,
  getCommentRootSnapshot,
  getCommentSummaryApplyCount,
  getCommentRootSubscriberCount,
  getCommentRootTakeoverVersion,
  getCommentSlugEventsAfter,
  hasCommentPendingRefresh,
  isCommentRootTerminated,
  isCommentSummaryGuardValid,
  issueCommentSummaryGuard,
  noteCommentRootSummaryApplied,
  notifyCommentRootDeleted,
  openCommentPendingRefresh,
  releaseCommentPendingRefreshClaim,
  settleCommentWrite,
  startCommentWrite,
  subscribeCommentSlugEvents,
  type CommentSummaryGuard,
  type CommentWriteEvent,
  type CommentWriteOutcome,
  type CommentWriteTarget,
} from "./commentWriteStore";
import { useSession } from "../session/SessionProvider";
import "./NoteComments.css";

interface NoteCommentsProps {
  slug: string;
}

type ListStatus = "loading" | "ready" | "error";

/** 容器实例序号：认领令牌用它区分不同实例发出的认领。 */
let commentContainerSeq = 0;

export function NoteComments({ slug }: NoteCommentsProps) {
  const {
    status: providerStatus,
    session: providerSession,
    syncSession,
  } = useSession();
  const [viewerStatus, setViewerStatus] = useState<ViewerLoadStatus>("loading");
  const [viewer, setViewer] = useState<ViewerSession | null>(null);
  const [viewerReloadSeq, setViewerReloadSeq] = useState(0);

  const lastSyncedRef = useRef<ViewerSession | null>(null);
  const prevProviderSessionRef = useRef<ViewerSession | null>(providerSession);

  const [status, setStatus] = useState<ListStatus>("loading");
  const [items, setItems] = useState<CommentItem[]>([]);
  /** 服务端是否支持楼中楼回复；旧后端缺失该能力标记时为 false。 */
  const [repliesEnabled, setRepliesEnabled] = useState(false);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [summaryErrors, setSummaryErrors] = useState<ReadonlySet<number>>(() => new Set());
  const clearSummaryError = useCallback((id: number) => {
    setSummaryErrors(previous => {
      if (!previous.has(id)) return previous;
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
  }, []);
  const [reloadSeq, setReloadSeq] = useState(0);
  /** 正在浏览的楼中楼根评论 id；null 表示面板未打开。 */
  const [threadRootId, setThreadRootId] = useState<number | null>(null);
  /** 打开面板时锁存的根评论快照（根评论被移除后面板仍能保活展示）。 */
  const [threadRoot, setThreadRoot] = useState<CommentItem | null>(null);
  /** 打开面板的触发入口元素：关闭面板时把焦点还原到它。 */
  const [threadTrigger, setThreadTrigger] = useState<HTMLElement | null>(null);
  /** 打开面板时的焦点落点：预览框入口落关闭按钮，「回复」入口落输入框。 */
  const [threadFocus, setThreadFocus] = useState<"close" | "composer">("close");

  const loadMoreCtrlRef = useRef<AbortController | null>(null);
  const conflictCtrlRef = useRef<AbortController | null>(null);
  const conflictPromiseRef = useRef<Promise<ViewerSession | null> | null>(null);
  const localCreatedRef = useRef<CommentItem[]>([]);
  /**
   * 列表项的同步镜像：根列表响应与写入摘要都要逐根比对，
   * 用 state 会在同一 tick 内读到过期摘要（列表响应可能覆盖刚落定的权威值）。
   */
  const itemsRef = useRef<CommentItem[]>([]);
  /**
   * 各根评论最近一次已知的权威摘要缓存。
   *
   * 摘要刷新可能先于根列表响应到达（列表仍在加载时 items 为空），
   * 缓存保证这次权威值不会丢：随后列表响应按写入序号比对时优先采用缓存值。
   */
  const rootSummaryRef = useRef<Map<number, CommentItem>>(new Map());
  /**
   * 根列表请求发起时的全局结算序号基线。
   *
   * 只有请求发出之后才发生的结算才让列表项变陈旧：请求之前就存在的
   * 历史序号不代表期间有新写入（否则重挂载时会多发一次 GET）。
   */
  const listBaselineSeqRef = useRef<number>(0);
  /**
   * 根列表请求发起时的权威摘要应用基线。
   *
   * 请求之后应用过的权威摘要优先保留：较旧的列表快照不得回退计数与预览。
   */
  const listApplyBaselineRef = useRef<number>(0);
  const refreshCtrlsRef = useRef<Map<number, AbortController>>(new Map());
  /** 本容器实例的标识：认领令牌用它区分不同实例。 */
  const instanceTokenRef = useRef<string>("");
  if (!instanceTokenRef.current) {
    instanceTokenRef.current = "container-" + ++commentContainerSeq;
  }
  /** 认领令牌序号：同实例内每次发起刷新都用新令牌。 */
  const refreshClaimSeqRef = useRef(0);
  /** 各根评论本容器持有的认领：代次 + 认领时的面板接管版本。 */
  const claimInfoRef = useRef<
    Map<number, { generation: number; takeoverVersion: number }>
  >(new Map());
  /** 各根评论当前有效的认领令牌。 */
  const claimTokenRef = useRef<Map<number, string>>(new Map());
  /**
   * 当前 slug 的代次：切换札记时 +1。
   *
   * 容器刷新绑定发起时的代次：旧札记的迟到响应不得写进当前列表，
   * 也不得删除当前札记里相同 ID 的根评论。
   */
  const slugSeqRef = useRef(0);
  /** 当前 slug 下已确认删除的根评论 id：晚到的列表响应不得把它们加回来。 */
  const deletedRootIdsRef = useRef<Set<number>>(new Set());
  /** 容器挂载补发的起点序号：本次渲染读到的全局事件序号。 */
  const containerEventBaselineRef = useRef<number | null>(null);
  /** 已消费的容器事件序号：实时事件与补发共用同一去重判断。 */
  const containerEventSeqRef = useRef(0);
  /**
   * 容器实例是否仍挂载。
   *
   * 已卸载实例的读取不得写摘要、也不得清除共享的刷新登记：
   * 新的容器实例可能已经接手同一份责任。
   */
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 切换札记时在渲染期复位：面板必须立即卸载，
  // 否则面板内的发表框会带着新 slug 重渲染一次并中止在途请求。
  const [renderedSlug, setRenderedSlug] = useState(slug);
  if (renderedSlug !== slug) {
    setRenderedSlug(slug);
    setSummaryErrors(new Set());
    // 切换札记：旧作用域的请求全部过期（即使切回同一个 slug 也不会复活）
    slugSeqRef.current += 1;
    // 中止旧作用域仍在途的容器刷新：它们的响应已不可能落地，
    // 继续占用在途名额只会让新札记的同 rootId 刷新被误判为「已有在途请求」。
    for (const ctrl of refreshCtrlsRef.current.values()) {
      ctrl.abort();
    }
    refreshCtrlsRef.current.clear();
    localCreatedRef.current = [];
    itemsRef.current = [];
    rootSummaryRef.current.clear();
    deletedRootIdsRef.current.clear();
    containerEventBaselineRef.current = null;
    containerEventSeqRef.current = 0;
    setItems([]);
    setRepliesEnabled(false);
    setThreadRootId(null);
    setThreadRoot(null);
    setThreadTrigger(null);
    setThreadFocus("close");
  }

  // 挂载补发起点：本次渲染读到的全局事件序号
  if (containerEventBaselineRef.current === null) {
    containerEventBaselineRef.current = getCommentEventSeq();
  }

  useEffect(() => {
    const ctrl = new AbortController();
    conflictCtrlRef.current?.abort();
    conflictCtrlRef.current = null;
    conflictPromiseRef.current = null;
    setViewerStatus("loading");
    setViewer(null);

    fetchViewerSession(ctrl.signal)
      .then((session) => {
        if (ctrl.signal.aborted) return;
        setViewer(session);
        setViewerStatus("ready");
        lastSyncedRef.current = session;
        prevProviderSessionRef.current = session;
        syncSession(session);
      })
      .catch((error: unknown) => {
        if (isAbortLike(error, ctrl.signal)) return;
        setViewerStatus("error");
      });

    return () => {
      ctrl.abort();
      conflictCtrlRef.current?.abort();
      conflictCtrlRef.current = null;
      conflictPromiseRef.current = null;
    };
  }, [slug, viewerReloadSeq, syncSession]);

  useEffect(() => {
    if (
      providerStatus === "ready" &&
      providerSession !== null &&
      providerSession !== prevProviderSessionRef.current
    ) {
      prevProviderSessionRef.current = providerSession;
      if (providerSession !== lastSyncedRef.current) {
        setViewer(providerSession);
        setViewerStatus("ready");
      }
    }
  }, [providerStatus, providerSession]);

  const handleRefreshViewerAfterConflict = useCallback((): Promise<ViewerSession | null> => {
    // 写入跨卸载继续结算，但旧容器不再有权更新共享会话：
    // 发起前就校验，否则卸载清理之后还会新发一次 GET。
    if (!mountedRef.current) return Promise.resolve(null);
    const requestSlugSeq = slugSeqRef.current;
    if (
      conflictPromiseRef.current &&
      conflictCtrlRef.current &&
      !conflictCtrlRef.current.signal.aborted
    ) {
      return conflictPromiseRef.current;
    }

    const ctrl = new AbortController();
    conflictCtrlRef.current = ctrl;

    const pending = (async () => {
      try {
        const refreshed = await fetchViewerSession(ctrl.signal);
        if (ctrl.signal.aborted) return null;
        // 应用前再校验一次：新页面可能已经应用了更新的会话，
        // 旧 GET 后到不得回退它，也不得取消正在进行的 provider 刷新。
        if (!mountedRef.current || slugSeqRef.current !== requestSlugSeq) {
          return null;
        }
        setViewer(refreshed);
        setViewerStatus("ready");
        lastSyncedRef.current = refreshed;
        prevProviderSessionRef.current = refreshed;
        syncSession(refreshed);
        return refreshed;
      } catch (error: unknown) {
        if (!isAbortLike(error, ctrl.signal) && mountedRef.current) {
          setViewerStatus("error");
        }
        return null;
      } finally {
        if (conflictCtrlRef.current === ctrl) {
          conflictCtrlRef.current = null;
          conflictPromiseRef.current = null;
        }
      }
    })();

    conflictPromiseRef.current = pending;
    return pending;
  }, [syncSession]);

  const handleDisableGuestComments = useCallback(() => {
    setViewer((prev) =>
      prev ? { ...prev, guestCommentsAllowed: false } : prev,
    );
  }, []);

  /** 提交列表项：同步更新镜像与 state，避免同 tick 内读到过期值。 */
  const commitItems = useCallback(
    (next: CommentItem[] | ((prev: CommentItem[]) => CommentItem[])) => {
      itemsRef.current =
        typeof next === "function" ? next(itemsRef.current) : next;
      setItems(itemsRef.current);
    },
    [],
  );

  const handleCommentCreated = useCallback(
    (created: CommentItem) => {
      localCreatedRef.current = [
        created,
        ...localCreatedRef.current.filter((existing) => existing.id !== created.id),
      ];
      commitItems((prev) => [
        created,
        ...prev.filter((existing) => existing.id !== created.id),
      ]);
    },
    [commitItems],
  );

  const handleCommentDeleted = useCallback(
    (commentId: number) => {
      // 已确认删除：登记下来，晚到的列表响应不得把该楼加回来
      deletedRootIdsRef.current.add(commentId);
      rootSummaryRef.current.delete(commentId);
      clearSummaryError(commentId);
      localCreatedRef.current = localCreatedRef.current.filter(
        (existing) => existing.id !== commentId,
      );
      commitItems((prev) => prev.filter((existing) => existing.id !== commentId));
    },
    [clearSummaryError, commitItems],
  );

  /** 根评论被删除（自己删除或服务端已不存在）时移除该楼。 */
  const handleRootDeleted = useCallback(
    (rootId: number) => {
      // 该楼已确认不存在：刷新责任结束，摘要也不再「不确定」
      clearCommentPendingRefresh(slug, rootId);
      forgetCommentRootSummaryUncertain(commentRootKey(slug, rootId));
      // 该楼已打开的面板进入终止态（作废在途读取、结束刷新责任）
      notifyCommentRootDeleted(slug, rootId);
      // 取消该楼仍在途的容器刷新：已删除的楼不需要再读
      const ctrl = refreshCtrlsRef.current.get(rootId);
      if (ctrl) {
        ctrl.abort();
        refreshCtrlsRef.current.delete(rootId);
      }
      handleCommentDeleted(rootId);
    },
    [handleCommentDeleted, slug],
  );

  /**
   * 写回权威根摘要：列表项与本页新建（localCreatedRef）都要更新，
   * 否则列表重拉会把本页新建根评论的摘要回退为旧值。
   */
  const applyRootSummary = useCallback(
    (rootId: number, root: CommentItem) => {
      const applySummary = (item: CommentItem): CommentItem =>
        item.id === rootId
          ? {
              ...item,
              replyCount: root.replyCount,
              latestReply: root.latestReply,
              canDelete: root.canDelete,
            }
          : item;
      clearSummaryError(rootId);
      rootSummaryRef.current.set(rootId, root);
      localCreatedRef.current = localCreatedRef.current.map(applySummary);
      commitItems((prev) => prev.map(applySummary));
    },
    [clearSummaryError, commitItems],
  );

  /**
   * 根卡 409 补拉的摘要回写：与容器刷新共用写入守卫。
   *
   * 补拉发起后如果面板接管过该楼、或期间有更新的权威读取，
   * 这次结果已经过期，不得回写主卡片（否则会把新摘要回退成旧值）。
   */
  const handleRootSummaryUpdated = useCallback(
    (rootId: number, root: CommentItem, guard?: CommentSummaryGuard) => {
      // 守卫失效（含「发起时摘要写入权已在面板手里」）：这次结果不得写回主卡片
      if (guard && !isCommentSummaryGuardValid(guard)) return;
      const rootKey = commentRootKey(slug, rootId);
      if (getCommentRootSubscriberCount(rootKey) > 0) return;
      // 这次权威读已生效：只完成该守卫对应的刷新代次
      if (guard) {
        clearCommentPendingRefresh(slug, rootId, guard.refreshGeneration);
      } else {
        clearCommentPendingRefresh(slug, rootId);
      }
      if (guard) {
        noteCommentRootSummaryApplied(rootKey, guard.seq, guard.token);
      }
      applyRootSummary(rootId, root);
    },
    [applyRootSummary, slug],
  );

  /** 409 补拉发起前的写入守卫：由卡片在补拉前取得，响应到达时校验。 */
  const handleRootSummaryGuard = useCallback(
    (rootId: number) => issueCommentSummaryGuard(commentRootKey(slug, rootId)),
    [slug],
  );

  /** 打开只读楼中楼面板：锁存根评论快照与触发入口，面板自己持有回复列表。 */
  const handleOpenThread = useCallback(
    (root: CommentItem, trigger: HTMLElement) => {
      setThreadRoot(root);
      setThreadRootId(root.id);
      setThreadTrigger(trigger);
      setThreadFocus("close");
    },
    [],
  );

  /** 从根评论卡的「回复」进入面板：焦点落在面板内的回复输入框。 */
  const handleReply = useCallback(
    (root: CommentItem, trigger: HTMLElement) => {
      setThreadRoot(root);
      setThreadRootId(root.id);
      setThreadTrigger(trigger);
      setThreadFocus("composer");
    },
    [],
  );

  /** 面板回写的摘要：面板是该楼摘要的当前负责人，直接应用。 */
  const handleThreadSummaryUpdated = useCallback(
    (root: CommentItem) => {
      applyRootSummary(root.id, root);
    },
    [applyRootSummary],
  );

  /**
   * 写入开始：只写模块级 store（面板与容器共用同一张在途写入表）。
   */
  const handleWriteStart = useCallback(
    (target: CommentWriteTarget) => {
      startCommentWrite(slug, target);
    },
    [slug],
  );

  /**
   * 写入落定：移除在途表项、广播结算事件。
   *
   * 草稿清理由 store 在结算时完成（按「本次提交正文」比对后清理），
   * 容器只提交结算结果。
   *
   * 摘要不由此处写入：面板打开时由面板独占（乐观值 + 规则 4 权威刷新），
   * 面板未打开时由容器的摘要刷新独占。
   */
  const handleWriteSettled = useCallback(
    (outcome: CommentWriteOutcome) => {
      const deletedId =
        "commentId" in outcome ? outcome.commentId : undefined;
      settleCommentWrite(
        slug,
        {
          parentId: outcome.parentId,
          kind: outcome.kind,
          ...(deletedId === undefined ? {} : { commentId: deletedId }),
        },
        outcome,
      );
    },
    [slug],
  );

  /**
   * 释放本容器对某楼刷新责任的认领。
   *
   * 请求落定或失效后，认领不再代表「有在途请求接手」：
   * 之后迟到的移交可以正常被接手（接管前发出、已失效的旧请求不算接手）。
   */
  const releaseClaim = useCallback(
    (rootId: number, token: string) => {
      // 只释放本次请求自己的认领：更新的请求已经换过令牌时不得清掉它的状态
      if (claimTokenRef.current.get(rootId) !== token) return;
      releaseCommentPendingRefreshClaim(slug, rootId, token);
      claimTokenRef.current.delete(rootId);
      claimInfoRef.current.delete(rootId);
    },
    [slug],
  );

  /**
   * 这次读取的结果已不可应用：立即撤销它自己的在途登记与认领。
   *
   * 否则在 finally 释放之前，最后一次写入若失败落定，
   * 容器仍会把它当成「已接手刷新」而跳过补刷，之后也没有新的触发点。
   */
  const abandonRefresh = useCallback(
    (rootId: number, ctrl: AbortController, claimToken: string) => {
      if (refreshCtrlsRef.current.get(rootId) === ctrl) {
        refreshCtrlsRef.current.delete(rootId);
      }
      releaseClaim(rootId, claimToken);
    },
    [releaseClaim],
  );

  /**
   * 容器独占的权威摘要刷新：面板未打开时由它更新主卡片预览与「共 N 条回复」。
   *
   * 受 latest-wins 序号保护：记录发起时该根评论的 seq，响应到达时若 seq 已变化
   * 或仍有在途写入则丢弃；同一根评论只让最新发起的那次刷新生效。
   *
   * 刷新责任按代次去重：同一代责任已由本容器用有效请求接手时，
   * 迟到的移交事件不再发第二次 GET。
   */
  const refreshRootSummary = useCallback(
    (rootId: number, generation?: number) => {
      const rootKey = commentRootKey(slug, rootId);
      // 该楼已确认不存在（终止状态记在模块级 store，跨挂载有效）：
      // 不再为它创建或认领刷新责任
      if (isCommentRootTerminated(slug, rootId)) return;
      // 面板已挂载并接管该楼摘要：容器不参与，避免旧响应覆盖面板的权威值
      if (getCommentRootSubscriberCount(rootKey) > 0) return;
      // 同一代责任已由本容器接手且请求仍然有效：迟到的移交不再发第二次 GET。
      // 请求已结束时锁已释放；面板此后接管过这份责任时认领即失效
      // （接管方发出的请求已经写不了摘要，这次移交要重新执行）。
      if (generation !== undefined) {
        const claim = claimInfoRef.current.get(rootId);
        if (
          claim &&
          claim.generation === generation &&
          refreshCtrlsRef.current.has(rootId) &&
          claim.takeoverVersion === getCommentRootTakeoverVersion(rootKey)
        ) {
          return;
        }
      }
      // 写入守卫：令牌、接管版本与结算序号一次固定，响应到达时统一校验
      const guard = issueCommentSummaryGuard(rootKey);
      // 认领该楼的刷新责任：已有未完成责任则沿用其代次，否则开一份新责任
      // （store 登记是唯一事实来源：容器与面板共用同一份）
      const claimToken =
        instanceTokenRef.current + "#" + ++refreshClaimSeqRef.current;
      const claimed = claimCommentPendingRefresh(slug, rootId, claimToken);
      const effectiveGeneration =
        claimed ?? openCommentPendingRefresh(slug, rootId, null);
      // 该楼已确认不存在：这份刷新责任不成立
      if (effectiveGeneration === null) return;
      claimInfoRef.current.set(rootId, {
        generation: effectiveGeneration,
        takeoverVersion: getCommentRootTakeoverVersion(rootKey),
      });
      claimTokenRef.current.set(rootId, claimToken);

      const ctrl = new AbortController();
      refreshCtrlsRef.current.get(rootId)?.abort();
      refreshCtrlsRef.current.set(rootId, ctrl);
      clearSummaryError(rootId);
      // 请求绑定发起时的 slug 代次：旧札记的迟到响应不得落地
      const requestSlugSeq = slugSeqRef.current;

      fetchCommentReplies(rootId, { signal: ctrl.signal })
        .then((page) => {
          if (ctrl.signal.aborted) return;
          // 实例已卸载：不得写摘要，也不得清除共享的刷新登记
          if (!mountedRef.current) return;
          // 请求作用域已过期（期间切换过札记）：旧响应不得写进当前列表
          if (slugSeqRef.current !== requestSlugSeq) return;
          // 守卫失效：面板中途接管过、期间有写入落地或有更新的权威读取
          if (!isCommentSummaryGuardValid(guard)) {
            abandonRefresh(rootId, ctrl, claimToken);
            return;
          }
          // 请求期间面板重开并接管：容器不得再写摘要
          if (getCommentRootSubscriberCount(rootKey) > 0) {
            abandonRefresh(rootId, ctrl, claimToken);
            return;
          }
          // 仍有在途写入：这次读到的摘要可能已经过期
          if (getCommentRootSnapshot(rootKey).inFlight > 0) {
            abandonRefresh(rootId, ctrl, claimToken);
            return;
          }
          // 权威摘要已生效：只完成本次请求认领的刷新代次
          clearCommentPendingRefresh(slug, rootId, effectiveGeneration);
          // 这次读取发起于写入落定之后：摘要不再「可能已包含在途写入」
          noteCommentRootSummaryApplied(rootKey, guard.seq, guard.token);
          // 容器自己的刷新已通过令牌、接管与序号校验，直接应用
          applyRootSummary(rootId, page.root);
        })
        .catch((error: unknown) => {
          if (isAbortLike(error, ctrl.signal)) return;
          // 实例已卸载：不得改动该楼的状态与共享登记
          if (!mountedRef.current) return;
          // 请求作用域已过期（期间切换过札记）：
          // 旧札记的 404 不得删除当前札记里相同 ID 的根评论
          if (slugSeqRef.current !== requestSlugSeq) return;
          // 成功与 404 分支共用同一有效性判断：面板接管后容器不再改动该楼
          if (getCommentRootTakeoverVersion(rootKey) !== guard.takeoverVersion) {
            return;
          }
          if (
            error instanceof CommentApiError &&
            error.status === 404 &&
            error.code === "comment_not_found"
          ) {
            // 根评论已确认不存在：刷新责任同时结束
            clearCommentPendingRefresh(slug, rootId);
            handleRootDeleted(rootId);
          } else if (isCommentSummaryGuardValid(guard)) {
            setSummaryErrors(previous => new Set(previous).add(rootId));
          }
        })
        .finally(() => {
          if (refreshCtrlsRef.current.get(rootId) === ctrl) {
            refreshCtrlsRef.current.delete(rootId);
          }
          // 请求结束：这份认领不再代表在途请求
          // （失败时责任仍未完成，后续移交可以正常接手）
          // 只释放本次请求自己的认领令牌
          releaseClaim(rootId, claimToken);
        });
    },
    [abandonRefresh, applyRootSummary, clearSummaryError, handleRootDeleted, releaseClaim, slug],
  );

  /**
   * 该楼是否已有仍有效的在途刷新请求。
   *
   * 失败写入不改变成功写入序号，因此上一次成功写入发起的 GET 仍有资格写摘要：
   * 这时为了「补做仍欠的刷新」把它中止掉再发一次，第二次若失败，
   * 主卡片就停在删除前的计数与预览，而且没有任何错误提示。
   */
  const hasValidInflightRefresh = useCallback(
    (rootId: number) => {
      if (!refreshCtrlsRef.current.has(rootId)) return false;
      const claim = claimInfoRef.current.get(rootId);
      if (!claim) return false;
      return (
        claim.takeoverVersion ===
        getCommentRootTakeoverVersion(commentRootKey(slug, rootId))
      );
    },
    [slug],
  );

  /**
   * 容器也订阅同一个 store：没有已挂载面板订阅该根评论时，由容器做权威摘要刷新。
   * 面板退订时移交未完成的刷新也会走到这里。
   */
  useLayoutEffect(() => {
    const listener = (event: CommentWriteEvent) => {
      // 实时事件与补发共用同一去重判断
      if (event.seq <= containerEventSeqRef.current) return;
      containerEventSeqRef.current = event.seq;
      // 该楼已确认不存在：不再为它安排刷新（迟到的结算也不例外）
      // 终止状态登记在模块级 store：容器实例重新挂载后依然有效。
      // 例外：根评论被删除的 404 仍要更新界面（移除该楼），即使 store 已登记终止。
      const isRootGoneEvent =
        event.type === "error" &&
        event.outcome !== undefined &&
        "error" in event.outcome &&
        event.outcome.error?.code === "comment_not_found";
      if (
        !isRootGoneEvent &&
        event.parentId !== null &&
        (deletedRootIdsRef.current.has(event.parentId) ||
          isCommentRootTerminated(slug, event.parentId))
      ) {
        return;
      }
      if (event.type === "handover") {
        if (event.parentId === null) return;
        // 责任已完成（权威摘要已应用或根评论已删除）：不再补刷
        if (!hasCommentPendingRefresh(slug, event.parentId)) return;
        // 移交带代次：同一代已被本容器接手时不再发第二次 GET
        refreshRootSummary(event.parentId, event.refreshGeneration);
        return;
      }
      if (event.parentId === null) return;
      // 面板已挂载：由面板独占权威刷新
      if (getCommentRootSubscriberCount(event.rootKey) > 0) return;
      if (event.type === "created" || event.type === "deleted") {
        refreshRootSummary(event.parentId);
        return;
      }
      if (event.type === "error" && event.outcome !== undefined && "error" in event.outcome) {
        // 根评论已被服务端删除：走既有根删除路径，登记已删除 id 并结束刷新责任
        if (event.outcome.error?.code === "comment_not_found") {
          clearCommentPendingRefresh(slug, event.parentId);
          handleRootDeleted(event.parentId);
          return;
        }
        // 回复目标已被删除：容器没有面板可提示，改为补一次该楼的权威刷新。
        // 目标 404 是「回复已被删除」的证据：早于它发出的读取已失去应用资格，
        // 必须中止并重发（普通 500 之类不提供删除证据的失败才复用仍有效的在途请求）。
        if (event.outcome.error?.code === "reply_target_not_found") {
          refreshRootSummary(event.parentId);
          return;
        }
      }
      // error / aborted：前一次成功写入的摘要刷新可能已被丢弃，
      // 最后一项写入结算时补做仍欠的刷新，避免摘要停在旧值。
      // 刷新责任只看 store 的逐楼登记（面板接管后由面板完成也算完成）。
      if (!hasCommentPendingRefresh(slug, event.parentId)) return;
      if (getCommentRootSnapshot(event.rootKey).inFlight > 0) return;
      // 仍有效的在途读取继续读，由守卫决定能否应用：不得为了补做而中止它。
      if (hasValidInflightRefresh(event.parentId)) return;
      refreshRootSummary(event.parentId);
    };
    const unsubscribe = subscribeCommentSlugEvents(slug, listener);
    // 补发：本次渲染读到的序号之后的事件（覆盖渲染与订阅之间的空窗）
    const after = containerEventBaselineRef.current ?? 0;
    getCommentSlugEventsAfter(slug, after).forEach(listener);
    // 接手上一实例遗留的未完成刷新：整页卸载时移交事件没有订阅者，
    // 责任仍留在 store 里，由新挂载的容器补做恰好一次权威刷新。
    getCommentPendingRefreshes(slug).forEach((pending) => {
      if (pending.parentId === null) return;
      // 本实例已为该楼发起过刷新：不重复（StrictMode 重复挂载）
      if (refreshCtrlsRef.current.has(pending.parentId)) return;
      // 带代次接手：与迟到的移交事件落在同一份责任上，不会多发一次 GET
      refreshRootSummary(pending.parentId, pending.generation);
    });
    return unsubscribe;
  }, [hasValidInflightRefresh, refreshRootSummary, slug]);

  /**
   * 根列表合并所需的容器状态快照。
   *
   * 比对与合并规则在 noteCommentsListMerge 模块里：
   * 「发表回复之后再执行根列表合并」可以直接测那份生产逻辑。
   */
  const listMergeInput = useCallback(
    (pageItems: CommentItem[]): RootListMergeInput => ({
      slug,
      pageItems,
      existingItems: itemsRef.current,
      localCreated: localCreatedRef.current,
      cachedSummaries: rootSummaryRef.current,
      deletedRootIds: deletedRootIdsRef.current,
      baselineSeq: listBaselineSeqRef.current,
      baselineApplyCount: listApplyBaselineRef.current,
    }),
    [slug],
  );

  const applyListPage = useCallback(
    (page: { items: CommentItem[]; nextBefore: number | null }) => {
      const result = mergeRootList(listMergeInput(page.items));
      localCreatedRef.current = result.localCreated;

      commitItems(result.items);
      setNextBefore(page.nextBefore);
      result.staleRoots.forEach((rootId) => refreshRootSummary(rootId));
    },
    [commitItems, listMergeInput, refreshRootSummary],
  );

  /** 记录本次列表请求发起时的全局结算序号基线与摘要应用基线。 */
  const recordListSeq = useCallback(() => {
    listBaselineSeqRef.current = getCommentEventSeq();
    listApplyBaselineRef.current = getCommentSummaryApplyCount();
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    loadMoreCtrlRef.current?.abort();
    loadMoreCtrlRef.current = null;

    setStatus("loading");
    commitItems(localCreatedRef.current);
    setNextBefore(null);
    setLoadingMore(false);
    setLoadMoreError(null);
    recordListSeq();

    fetchNoteComments(slug, { signal: ctrl.signal })
      .then((page) => {
        if (ctrl.signal.aborted) return;
        applyListPage(page);
        setRepliesEnabled(page.repliesEnabled);
        setStatus("ready");
      })
      .catch((error: unknown) => {
        if (isAbortLike(error, ctrl.signal)) return;
        setStatus("error");
      });

    return () => {
      ctrl.abort();
      loadMoreCtrlRef.current?.abort();
      loadMoreCtrlRef.current = null;
    };
  }, [applyListPage, recordListSeq, slug, reloadSeq]);

  const handleLoadMore = () => {
    if (nextBefore === null || loadingMore) return;

    const ctrl = new AbortController();
    loadMoreCtrlRef.current?.abort();
    loadMoreCtrlRef.current = ctrl;
    setLoadingMore(true);
    setLoadMoreError(null);
    recordListSeq();

    fetchNoteComments(slug, { before: nextBefore, signal: ctrl.signal })
      .then((page) => {
        if (ctrl.signal.aborted) return;
        const staleRoots: number[] = [];
        const compared = compareRootListItems(
          listMergeInput(
            page.items.filter((item) => !deletedRootIdsRef.current.has(item.id)),
          ),
          staleRoots,
        );
        commitItems((prev) => {
          const seen = new Set(prev.map((item) => item.id));
          const appended = compared.filter((item) => !seen.has(item.id));
          return [...prev, ...appended];
        });
        setNextBefore(page.nextBefore);
        setLoadingMore(false);
        staleRoots.forEach((rootId) => refreshRootSummary(rootId));
      })
      .catch((error: unknown) => {
        if (isAbortLike(error, ctrl.signal)) return;
        setLoadMoreError("更多评论暂时无法读取，请重试。");
        setLoadingMore(false);
      })
      .finally(() => {
        if (loadMoreCtrlRef.current === ctrl) {
          loadMoreCtrlRef.current = null;
        }
      });
  };

  return (
    <section className="note-comments" aria-labelledby="note-comments-heading">
      <div className="note-comments-head">
        <h2
          id="note-comments-heading"
          className="note-comments-title"
          tabIndex={-1}
        >
          评论
        </h2>
        {status === "ready" && items.length > 0 ? (
          <span className="note-comments-count">已展示 {items.length} 条</span>
        ) : null}
      </div>

      <NoteCommentComposer
        slug={slug}
        viewerStatus={viewerStatus}
        viewer={viewer}
        onRetryViewer={() => setViewerReloadSeq((n) => n + 1)}
        onRefreshViewerAfterConflict={handleRefreshViewerAfterConflict}
        onDisableGuestComments={handleDisableGuestComments}
        onCommentCreated={handleCommentCreated}
        onWriteStart={handleWriteStart}
        onWriteSettled={handleWriteSettled}
      />

      {items.length > 0 ? (
        <ol className="note-comments-list">
          {items.map((item) => (
            <NoteCommentCard
              key={item.id}
              item={item}
              slug={slug}
              viewerStatus={viewerStatus}
              viewer={viewer}
              onRefreshViewerAfterConflict={handleRefreshViewerAfterConflict}
              repliesEnabled={repliesEnabled}
              onCommentDeleted={handleRootDeleted}
              onRetrySummary={summaryErrors.has(item.id) ? refreshRootSummary : undefined}
              onRootSummaryUpdated={handleRootSummaryUpdated}
              onRootSummaryGuard={handleRootSummaryGuard}
              onOpenThread={handleOpenThread}
              onReply={handleReply}
              onWriteStart={handleWriteStart}
              onWriteSettled={handleWriteSettled}
            />
          ))}
        </ol>
      ) : null}

      {threadRootId !== null && threadRoot ? (
        <NoteCommentThread
          slug={slug}
          root={threadRoot}
          trigger={threadTrigger}
          focus={threadFocus}
          viewerStatus={viewerStatus}
          viewer={viewer}
          onClose={() => {
            setThreadRootId(null);
            setThreadFocus("close");
          }}
          onRetryViewer={() => setViewerReloadSeq((n) => n + 1)}
          onRefreshViewerAfterConflict={handleRefreshViewerAfterConflict}
          onDisableGuestComments={handleDisableGuestComments}
          onRootSummaryUpdated={handleThreadSummaryUpdated}
          onRootDeleted={handleRootDeleted}
          onWriteStart={handleWriteStart}
          onWriteSettled={handleWriteSettled}
        />
      ) : null}

      {status === "loading" ? (
        <p className="note-comments-state" role="status">
          正在读取评论…
        </p>
      ) : status === "error" ? (
        <div className="note-comments-state note-comments-state-error" role="alert">
          <p>评论暂时无法读取，请稍后重试。</p>
          <button
            type="button"
            className="note-comments-btn"
            onClick={() => setReloadSeq((n) => n + 1)}
          >
            重新读取
          </button>
        </div>
      ) : items.length === 0 && nextBefore === null ? (
        <p className="note-comments-empty">还没有评论，欢迎留下第一条讨论。</p>
      ) : (
        <>
          {loadMoreError ? (
            <p className="note-comments-more-error" role="alert">
              {loadMoreError}
            </p>
          ) : null}

          {nextBefore !== null ? (
            <div className="note-comments-more">
              <button
                type="button"
                className="note-comments-btn"
                onClick={handleLoadMore}
                disabled={loadingMore}
              >
                {loadingMore ? "正在读取更多评论…" : "读取更多评论"}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
