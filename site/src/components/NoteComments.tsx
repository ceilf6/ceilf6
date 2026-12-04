import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchNoteComments,
  fetchViewerSession,
  isAbortLike,
  type CommentItem,
  type ViewerSession,
} from "../data/comments";
import { NoteCommentCard } from "./NoteCommentCard";
import { NoteCommentComposer, type ViewerLoadStatus } from "./NoteCommentComposer";
import { NoteCommentThread } from "./NoteCommentThread";
import { useSession } from "../session/SessionProvider";
import "./NoteComments.css";

interface NoteCommentsProps {
  slug: string;
}

type ListStatus = "loading" | "ready" | "error";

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

  const loadMoreCtrlRef = useRef<AbortController | null>(null);
  const conflictCtrlRef = useRef<AbortController | null>(null);
  const conflictPromiseRef = useRef<Promise<ViewerSession | null> | null>(null);
  const localCreatedRef = useRef<CommentItem[]>([]);

  useEffect(() => {
    localCreatedRef.current = [];
    setItems([]);
    setRepliesEnabled(false);
    setThreadRootId(null);
    setThreadRoot(null);
    setThreadTrigger(null);
  }, [slug]);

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

  useEffect(() => {
    const ctrl = new AbortController();
    loadMoreCtrlRef.current?.abort();
    loadMoreCtrlRef.current = null;

    setStatus("loading");
    setItems(localCreatedRef.current);
    setNextBefore(null);
    setLoadingMore(false);
    setLoadMoreError(null);

    fetchNoteComments(slug, { signal: ctrl.signal })
      .then((page) => {
        if (ctrl.signal.aborted) return;
        const pageIds = new Set(page.items.map((item) => item.id));
        const highestPageId = page.items.reduce(
          (max, item) => Math.max(max, item.id),
          0,
        );
        const unsyncedLocal = localCreatedRef.current.filter(
          (item) => !pageIds.has(item.id) && item.id > highestPageId,
        );
        localCreatedRef.current = unsyncedLocal;
        setItems([...unsyncedLocal, ...page.items]);
        setNextBefore(page.nextBefore);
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
  }, [slug, reloadSeq]);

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

  const handleCommentCreated = useCallback((created: CommentItem) => {
    localCreatedRef.current = [
      created,
      ...localCreatedRef.current.filter((existing) => existing.id !== created.id),
    ];
    setItems((prev) => [
      created,
      ...prev.filter((existing) => existing.id !== created.id),
    ]);
  }, []);

  const handleCommentDeleted = useCallback((commentId: number) => {
    localCreatedRef.current = localCreatedRef.current.filter(
      (existing) => existing.id !== commentId,
    );
    setItems((prev) => prev.filter((existing) => existing.id !== commentId));
  }, []);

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
  const handleRootSummaryUpdated = useCallback(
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
      localCreatedRef.current = localCreatedRef.current.map(applySummary);
      setItems((prev) => prev.map(applySummary));
    },
    [],
  );

  /** 打开只读楼中楼面板：锁存根评论快照与触发入口，面板自己持有回复列表。 */
  const handleOpenThread = useCallback(
    (root: CommentItem, trigger: HTMLElement) => {
      setThreadRoot(root);
      setThreadRootId(root.id);
      setThreadTrigger(trigger);
    },
    [],
  );

  const handleThreadSummaryUpdated = useCallback(
    (root: CommentItem) => {
      handleRootSummaryUpdated(root.id, root);
    },
    [handleRootSummaryUpdated],
  );

  const handleLoadMore = () => {
    if (nextBefore === null || loadingMore) return;

    const ctrl = new AbortController();
    loadMoreCtrlRef.current?.abort();
    loadMoreCtrlRef.current = ctrl;
    setLoadingMore(true);
    setLoadMoreError(null);

    fetchNoteComments(slug, { before: nextBefore, signal: ctrl.signal })
      .then((page) => {
        if (ctrl.signal.aborted) return;
        setItems((prev) => {
          const seen = new Set(prev.map((item) => item.id));
          const appended = page.items.filter((item) => !seen.has(item.id));
          return [...prev, ...appended];
        });
        setNextBefore(page.nextBefore);
        setLoadingMore(false);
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
            />
          ))}
        </ol>
      ) : null}

      {threadRootId !== null && threadRoot ? (
        <NoteCommentThread
          root={threadRoot}
          trigger={threadTrigger}
          viewerStatus={viewerStatus}
          viewer={viewer}
          onClose={() => setThreadRootId(null)}
          onRootSummaryUpdated={handleThreadSummaryUpdated}
          onRootDeleted={handleRootDeleted}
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
                {loadingMore ? "正在读取更多…" : "读取更多评论"}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
