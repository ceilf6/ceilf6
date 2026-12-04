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
  clearCommentDraftIfUnchanged,
  clearCommentPendingRefresh,
  commentReplyScope,
  commentRootKey,
  getCommentEventSeq,
  getCommentRootSnapshot,
  getCommentRootSubscriberCount,
  getCommentRootTakeoverVersion,
  getCommentSlugEventsAfter,
  setCommentPendingRefresh,
  settleCommentWrite,
  startCommentWrite,
  subscribeCommentSlugEvents,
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

/** 写入落定后清草稿用的作用域：根评论用缺省作用域，回复用 "reply:<parentId>"。 */
function draftScopeFor(parentId: number | null): string | undefined {
  return parentId === null ? undefined : commentReplyScope(parentId);
}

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
  /** 根列表请求发起时记录的各根评论写入序号映射。 */
  const listSeqRef = useRef<Map<number, number>>(new Map());
  /** 每个根评论最新发起的权威刷新令牌：只让最新发起的那次生效。 */
  const refreshTokensRef = useRef<Map<number, number>>(new Map());
  const refreshCtrlsRef = useRef<Map<number, AbortController>>(new Map());
  /**
   * 各根评论尚未完成的权威摘要刷新。
   *
   * 刷新被丢弃（写入序号变化 / 仍有在途写入）或失败时保留，
   * 等最后一项写入结算时（含 error / aborted）补做，避免摘要停在旧值。
   */
  const owedSummaryRefreshRef = useRef<Set<number>>(new Set());
  /** 当前 slug 下已确认删除的根评论 id：晚到的列表响应不得把它们加回来。 */
  const deletedRootIdsRef = useRef<Set<number>>(new Set());
  /** 容器挂载补发的起点序号：本次渲染读到的全局事件序号。 */
  const containerEventBaselineRef = useRef<number | null>(null);
  /** 各根评论最近一次删除写入发起时的写入序号：用于判断 409 补拉返回是否已过期。 */
  const writeSeqAtStartRef = useRef<Map<number, number>>(new Map());
  /** 已消费的容器事件序号：实时事件与补发共用同一去重判断。 */
  const containerEventSeqRef = useRef(0);

  // 切换札记时在渲染期复位：面板必须立即卸载，
  // 否则面板内的发表框会带着新 slug 重渲染一次并中止在途请求。
  const [renderedSlug, setRenderedSlug] = useState(slug);
  if (renderedSlug !== slug) {
    setRenderedSlug(slug);
    localCreatedRef.current = [];
    itemsRef.current = [];
    rootSummaryRef.current.clear();
    owedSummaryRefreshRef.current.clear();
    deletedRootIdsRef.current.clear();
    containerEventBaselineRef.current = null;
    containerEventSeqRef.current = 0;
    writeSeqAtStartRef.current.clear();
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
        setViewer(refreshed);
        setViewerStatus("ready");
        lastSyncedRef.current = refreshed;
        prevProviderSessionRef.current = refreshed;
        syncSession(refreshed);
        return refreshed;
      } catch (error: unknown) {
        if (!isAbortLike(error, ctrl.signal)) {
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
      localCreatedRef.current = localCreatedRef.current.filter(
        (existing) => existing.id !== commentId,
      );
      commitItems((prev) => prev.filter((existing) => existing.id !== commentId));
    },
    [commitItems],
  );

  /** 根评论被删除（自己删除或服务端已不存在）时移除该楼。 */
  const handleRootDeleted = useCallback(
    (rootId: number) => {
      handleCommentDeleted(rootId);
    },
    [handleCommentDeleted],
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
      rootSummaryRef.current.set(rootId, root);
      localCreatedRef.current = localCreatedRef.current.map(applySummary);
      commitItems((prev) => prev.map(applySummary));
    },
    [commitItems],
  );

  /**
   * 根卡 409 补拉的摘要回写：复用容器的接管与写入序号校验。
   *
   * 面板已接管该楼摘要、或该楼期间发生写入结算时，本次补拉不再覆盖主卡片。
   */
  const handleRootSummaryUpdated = useCallback(
    (rootId: number, root: CommentItem) => {
      const rootKey = commentRootKey(slug, rootId);
      if (getCommentRootSubscriberCount(rootKey) > 0) return;
      const recorded = writeSeqAtStartRef.current.get(rootId);
      if (
        recorded !== undefined &&
        getCommentRootSnapshot(rootKey).seq !== recorded
      ) {
        return;
      }
      applyRootSummary(rootId, root);
    },
    [applyRootSummary, slug],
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
      // 记录该楼删除写入发起时的写入序号：补拉返回时据此判断是否已过期
      if (target.kind === "delete" && target.commentId !== undefined) {
        writeSeqAtStartRef.current.set(
          target.commentId,
          getCommentRootSnapshot(commentRootKey(slug, target.commentId)).seq,
        );
      }
    },
    [slug],
  );

  /**
   * 写入落定：移除在途表项、广播结算事件，并按「比对后清空」清草稿。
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
      if (outcome.status === "created" && outcome.submitted) {
        clearCommentDraftIfUnchanged(
          slug,
          draftScopeFor(outcome.parentId),
          outcome.submitted.body,
        );
      }
    },
    [slug],
  );

  /**
   * 容器独占的权威摘要刷新：面板未打开时由它更新主卡片预览与「共 N 条回复」。
   *
   * 受 latest-wins 序号保护：记录发起时该根评论的 seq，响应到达时若 seq 已变化
   * 或仍有在途写入则丢弃；同一根评论只让最新发起的那次刷新生效。
   */
  const refreshRootSummary = useCallback(
    (rootId: number) => {
      const rootKey = commentRootKey(slug, rootId);
      // 面板已挂载并接管该楼摘要：容器不参与，避免旧响应覆盖面板的权威值
      if (getCommentRootSubscriberCount(rootKey) > 0) return;
      const token = (refreshTokensRef.current.get(rootId) ?? 0) + 1;
      refreshTokensRef.current.set(rootId, token);
      const seqAtStart = getCommentRootSnapshot(rootKey).seq;
      // 面板接管版本：请求期间面板一旦接管，本次响应永久失去摘要写入权
      const takeoverAtStart = getCommentRootTakeoverVersion(rootKey);
      // 登记「仍欠一次权威刷新」：被丢弃或失败时等下一次写入结算补做
      owedSummaryRefreshRef.current.add(rootId);
      // 登记该根评论的刷新责任：面板接管只变更负责人，不清除责任
      setCommentPendingRefresh(slug, rootId, null);

      const ctrl = new AbortController();
      refreshCtrlsRef.current.get(rootId)?.abort();
      refreshCtrlsRef.current.set(rootId, ctrl);

      fetchCommentReplies(rootId, { signal: ctrl.signal })
        .then((page) => {
          if (ctrl.signal.aborted) return;
          if ((refreshTokensRef.current.get(rootId) ?? 0) !== token) return;
          // 请求期间面板重开并接管：容器不得再写摘要
          if (getCommentRootSubscriberCount(rootKey) > 0) return;
          if (getCommentRootTakeoverVersion(rootKey) !== takeoverAtStart) {
            return;
          }
          const current = getCommentRootSnapshot(rootKey);
          if (current.seq !== seqAtStart || current.inFlight > 0) return;
          owedSummaryRefreshRef.current.delete(rootId);
          // 权威摘要已生效：该根评论的刷新责任完成
          clearCommentPendingRefresh(slug, rootId);
          handleRootSummaryUpdated(rootId, page.root);
        })
        .catch((error: unknown) => {
          if (isAbortLike(error, ctrl.signal)) return;
          // 成功与 404 分支共用同一有效性判断：面板接管后容器不再改动该楼
          if (getCommentRootTakeoverVersion(rootKey) !== takeoverAtStart) {
            return;
          }
          if (
            error instanceof CommentApiError &&
            error.status === 404 &&
            error.code === "comment_not_found"
          ) {
            owedSummaryRefreshRef.current.delete(rootId);
            // 根评论已确认不存在：刷新责任同时结束
            clearCommentPendingRefresh(slug, rootId);
            handleRootDeleted(rootId);
          }
        })
        .finally(() => {
          if (refreshCtrlsRef.current.get(rootId) === ctrl) {
            refreshCtrlsRef.current.delete(rootId);
          }
        });
    },
    [handleRootDeleted, handleRootSummaryUpdated, slug],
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
      if (event.type === "handover") {
        if (event.parentId !== null) refreshRootSummary(event.parentId);
        return;
      }
      if (event.parentId === null) return;
      // 面板已挂载：由面板独占权威刷新
      if (getCommentRootSubscriberCount(event.rootKey) > 0) return;
      if (event.type === "created" || event.type === "deleted") {
        refreshRootSummary(event.parentId);
        return;
      }
      // 回复目标已被删除：容器没有面板可提示，改为补一次该楼的权威刷新
      if (
        event.type === "error" &&
        event.outcome !== undefined &&
        "error" in event.outcome &&
        event.outcome.error?.code === "reply_target_not_found"
      ) {
        refreshRootSummary(event.parentId);
        return;
      }
      // error / aborted：前一次成功写入的摘要刷新可能已被丢弃，
      // 最后一项写入结算时补做仍欠的刷新，避免摘要停在旧值。
      if (!owedSummaryRefreshRef.current.has(event.parentId)) return;
      if (getCommentRootSnapshot(event.rootKey).inFlight > 0) return;
      refreshRootSummary(event.parentId);
    };
    const unsubscribe = subscribeCommentSlugEvents(slug, listener);
    // 补发：本次渲染读到的序号之后的事件（覆盖渲染与订阅之间的空窗）
    const after = containerEventBaselineRef.current ?? 0;
    getCommentSlugEventsAfter(slug, after).forEach(listener);
    return unsubscribe;
  }, [refreshRootSummary, slug]);

  /**
   * 根列表响应按写入序号逐根比对：序号变化说明期间有写入落地，
   * 该根评论的摘要保留现值，并在应用完列表后补一次权威刷新。
   */
  const compareListItems = useCallback(
    (pageItems: CommentItem[], staleRoots: number[]) =>
      pageItems.map((item) => {
        const rootKey = commentRootKey(slug, item.id);
        const recorded = listSeqRef.current.get(item.id) ?? 0;
        const current = getCommentRootSnapshot(rootKey);
        const existing = itemsRef.current.find((prev) => prev.id === item.id);
        const cached = rootSummaryRef.current.get(item.id);
        // 仍有在途写入：只保留现值、不发刷新，交给该写入落定后的结算刷新处理
        // （此时发出的刷新读到的是提交前快照，可能晚于结算刷新返回并把权威值改回旧值）
        if (current.inFlight > 0) {
          if (!existing && !cached) return item;
          const keepNow = cached ?? existing!;
          return {
            ...item,
            replyCount: keepNow.replyCount,
            latestReply: keepNow.latestReply,
            canDelete: keepNow.canDelete,
          };
        }
        if (current.seq === recorded) return item;
        if (!existing && !cached) return item;
        // 序号变化且无在途写入：保留现值，应用完列表后补一次权威摘要刷新
        staleRoots.push(item.id);
        const keep = cached ?? existing!;
        return {
          ...item,
          replyCount: keep.replyCount,
          latestReply: keep.latestReply,
          canDelete: keep.canDelete,
        };
      }),
    [slug],
  );

  const applyListPage = useCallback(
    (page: { items: CommentItem[]; nextBefore: number | null }) => {
      // 已确认删除的根评论不再出现在列表里（晚到的响应也不得加回来）
      const visibleItems = page.items.filter(
        (item) => !deletedRootIdsRef.current.has(item.id),
      );
      const pageIds = new Set(visibleItems.map((item) => item.id));
      const highestPageId = visibleItems.reduce(
        (max, item) => Math.max(max, item.id),
        0,
      );
      const unsyncedLocal = localCreatedRef.current.filter(
        (item) => !pageIds.has(item.id) && item.id > highestPageId,
      );
      localCreatedRef.current = unsyncedLocal;

      const staleRoots: number[] = [];
      const merged = compareListItems(visibleItems, staleRoots);

      commitItems([...unsyncedLocal, ...merged]);
      setNextBefore(page.nextBefore);
      staleRoots.forEach((rootId) => refreshRootSummary(rootId));
    },
    [commitItems, compareListItems, refreshRootSummary],
  );

  /** 记录本次列表请求发起时各根评论的写入序号。 */
  const recordListSeq = useCallback(() => {
    const seqMap = new Map<number, number>();
    itemsRef.current.forEach((item) => {
      seqMap.set(
        item.id,
        getCommentRootSnapshot(commentRootKey(slug, item.id)).seq,
      );
    });
    listSeqRef.current = seqMap;
  }, [slug]);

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
        const compared = compareListItems(
          page.items.filter((item) => !deletedRootIdsRef.current.has(item.id)),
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
              viewerStatus={viewerStatus}
              viewer={viewer}
              onRefreshViewerAfterConflict={handleRefreshViewerAfterConflict}
              repliesEnabled={repliesEnabled}
              onCommentDeleted={handleRootDeleted}
              onRootSummaryUpdated={handleRootSummaryUpdated}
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
