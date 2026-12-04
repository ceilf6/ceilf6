import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CommentApiError,
  fetchCommentReplies,
  isAbortLike,
  type CommentItem,
  type ViewerSession,
} from "../data/comments";
import { NoteCommentCard } from "./NoteCommentCard";
import type { ViewerLoadStatus } from "./NoteCommentComposer";

export interface NoteCommentThreadProps {
  /** 打开面板时锁存的根评论快照；面板存续期间外部列表变化不会覆盖它。 */
  root: CommentItem;
  /** 打开面板的触发入口元素：关闭时把焦点还原到它；元素已卸载则回退到评论区标题。 */
  trigger?: HTMLElement | null;
  viewerStatus: ViewerLoadStatus;
  viewer: ViewerSession | null;
  onClose: () => void;
  /** 每次成功应用分页响应时，用响应里的权威根摘要回写容器。 */
  onRootSummaryUpdated?: (root: CommentItem) => void;
  /** 根评论已被他人删除（服务端 404）时通知容器移除该楼。 */
  onRootDeleted?: (rootId: number) => void;
}

type ThreadStatus = "loading" | "ready" | "error";

/** 根评论已被删除（服务端 404 comment_not_found）。 */
function isRootDeletedError(error: unknown): boolean {
  return (
    error instanceof CommentApiError &&
    error.status === 404 &&
    error.code === "comment_not_found"
  );
}

/**
 * 统一合并回复：按 id 去重后按 id 升序排序。
 * 分页响应乱序到达（后一页先到）时，合并结果仍是严格升序且不丢条目。
 */
function mergeReplyItems(
  existing: CommentItem[],
  incoming: CommentItem[],
): CommentItem[] {
  const byId = new Map<number, CommentItem>();
  for (const item of existing) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/**
 * 札记评论「评论详情」面板（楼中楼只读视图）。
 *
 * 本步只读：不提供回复按钮、发表框与删除能力，这些属于后续步骤。
 */
export function NoteCommentThread({
  root,
  trigger = null,
  viewerStatus,
  viewer,
  onClose,
  onRootSummaryUpdated,
  onRootDeleted,
}: NoteCommentThreadProps) {
  const rootId = root.id;
  // 打开时锁存的根评论快照：外部列表变化不覆盖，服务端返回的权威摘要会更新它
  const [rootSnapshot, setRootSnapshot] = useState<CommentItem>(root);
  const [replies, setReplies] = useState<CommentItem[]>([]);
  const [nextAfter, setNextAfter] = useState<number | null>(null);
  const [status, setStatus] = useState<ThreadStatus>("loading");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [rootDeleted, setRootDeleted] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);

  const closeRef = useRef<HTMLButtonElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(trigger);
  const loadMoreCtrlRef = useRef<AbortController | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const summaryRef = useRef(onRootSummaryUpdated);
  summaryRef.current = onRootSummaryUpdated;
  const rootDeletedRef = useRef(onRootDeleted);
  rootDeletedRef.current = onRootDeleted;

  /** 根评论已被删除：面板保持挂载、隐藏回复列表、焦点移到关闭按钮。 */
  const enterRootDeleted = useCallback(() => {
    setRootDeleted(true);
    setStatus("ready");
    setLoadMoreError(null);
    closeRef.current?.focus();
    rootDeletedRef.current?.(rootId);
  }, [rootId]);

  // 打开即拉第 1 页
  useEffect(() => {
    const ctrl = new AbortController();
    setStatus("loading");
    setErrorMessage(null);

    fetchCommentReplies(rootId, { signal: ctrl.signal })
      .then((page) => {
        if (ctrl.signal.aborted) return;
        setRootSnapshot(page.root);
        setReplies((prev) => mergeReplyItems(prev, page.items));
        // 游标只取服务端返回值，不用本地最后一条 id 推算，避免漏页
        setNextAfter(page.nextAfter);
        setStatus("ready");
        summaryRef.current?.(page.root);
      })
      .catch((error: unknown) => {
        if (isAbortLike(error, ctrl.signal)) return;
        // 根评论已被删除：面板保持挂载，由用户关闭
        if (isRootDeletedError(error)) {
          enterRootDeleted();
          return;
        }
        setStatus("error");
        setErrorMessage("回复暂时无法读取，请稍后重试。");
      });

    return () => {
      ctrl.abort();
    };
  }, [rootId, reloadSeq, enterRootDeleted]);

  useEffect(() => {
    return () => {
      loadMoreCtrlRef.current?.abort();
      loadMoreCtrlRef.current = null;
    };
  }, []);

  const handleLoadMore = () => {
    if (nextAfter === null || loadingMore) return;

    const ctrl = new AbortController();
    loadMoreCtrlRef.current?.abort();
    loadMoreCtrlRef.current = ctrl;
    setLoadingMore(true);
    setLoadMoreError(null);

    fetchCommentReplies(rootId, { after: nextAfter, signal: ctrl.signal })
      .then((page) => {
        if (ctrl.signal.aborted) return;
        setRootSnapshot(page.root);
        setReplies((prev) => mergeReplyItems(prev, page.items));
        setNextAfter(page.nextAfter);
        summaryRef.current?.(page.root);
      })
      .catch((error: unknown) => {
        if (isAbortLike(error, ctrl.signal)) return;
        // 翻页途中根评论被他人删除：与首屏一致进入已删除态
        if (isRootDeletedError(error)) {
          enterRootDeleted();
          return;
        }
        setLoadMoreError("更多回复暂时无法读取，请重试。");
      })
      .finally(() => {
        if (ctrl.signal.aborted) return;
        if (loadMoreCtrlRef.current === ctrl) {
          loadMoreCtrlRef.current = null;
        }
        setLoadingMore(false);
      });
  };

  // 面板范式（复用看图弹层）：portal 到 body + 背景 inert + Esc 关闭 + 焦点还原
  useEffect(() => {
    // 触发入口在挂载时锁定：面板存续期间外部列表变化不影响回焦落点
    const trigger = triggerRef.current;
    const background = [...document.body.children].filter(
      (el) => !el.contains(backdropRef.current) && !el.hasAttribute("inert"),
    );
    background.forEach((el) => el.setAttribute("inert", ""));

    closeRef.current?.focus();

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
  }, []);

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
                      />
                    ))}
                  </ol>

                  {loadMoreError ? (
                    <p className="note-comment-thread-error" role="alert">
                      {loadMoreError}
                    </p>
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
