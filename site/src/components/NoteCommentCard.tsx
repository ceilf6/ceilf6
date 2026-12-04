import { useEffect, useRef, useState } from "react";
import {
  CommentApiError,
  deleteComment,
  fetchCommentReplies,
  isAbortLike,
  type CommentItem,
  type ViewerSession,
} from "../data/comments";
import { CommentAvatar } from "./CommentAvatar";
import type { ViewerLoadStatus } from "./NoteCommentComposer";

const SHANGHAI_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatCommentTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return SHANGHAI_TIME_FORMATTER.format(new Date(ms)).replace(/\//g, "-");
}

function canViewerDeleteComment(
  item: CommentItem,
  viewerStatus: ViewerLoadStatus,
  viewer: ViewerSession | null,
): boolean {
  if (
    viewerStatus !== "ready" ||
    !viewer ||
    !viewer.user ||
    !viewer.csrfToken.trim()
  ) {
    return false;
  }
  if (viewer.user.isCommentAdmin) {
    return true;
  }
  return item.author.kind === "member" && item.author.id === viewer.user.id;
}

interface NoteCommentCardBaseProps {
  item: CommentItem;
  viewerStatus: ViewerLoadStatus;
  viewer: ViewerSession | null;
  /** 拿到权威根摘要后写回容器（items 与 localCreatedRef）。 */
  onRootSummaryUpdated?: (rootId: number, root: CommentItem) => void;
  /** 点击回复预览入口时打开评论详情面板（只读楼中楼）；第二个参数是触发入口元素，用于关闭时回焦。 */
  onOpenThread?: (item: CommentItem, trigger: HTMLElement) => void;
}

/** 根评论卡（评论列表内）：可删除，删除相关回调在编译期必填。 */
interface NoteCommentRootCardProps extends NoteCommentCardBaseProps {
  variant?: "root";
  readOnly?: false;
  /** 服务端是否支持楼中楼回复；false 时不渲染任何回复入口，删除请求也不携带 expectedReplyCount。 */
  repliesEnabled?: boolean;
  onRefreshViewerAfterConflict: () => Promise<ViewerSession | null>;
  onCommentDeleted: (commentId: number) => void;
}

/** 根评论只读摘要（评论详情面板顶部）：不渲染删除操作与回复入口。 */
interface NoteCommentRootSummaryProps extends NoteCommentCardBaseProps {
  variant: "root";
  readOnly: true;
  repliesEnabled?: false;
  onRefreshViewerAfterConflict?: () => Promise<ViewerSession | null>;
  onCommentDeleted?: (commentId: number) => void;
}

/** 回复卡（楼中楼面板内）：只读展示，操作区留空（回复与删除属于 S5）。 */
interface NoteCommentReplyCardProps extends NoteCommentCardBaseProps {
  variant: "reply";
  readOnly?: false;
  repliesEnabled?: false;
  onRefreshViewerAfterConflict?: () => Promise<ViewerSession | null>;
  onCommentDeleted?: (commentId: number) => void;
}

/**
 * 判别式 props：交互态（列表里的根评论卡）要求删除回调必填，
 * 只读态（面板里的根评论摘要与回复卡）不渲染任何操作控件，
 * 避免出现「看得见但点不动」的控件。
 */
export type NoteCommentCardProps =
  | NoteCommentRootCardProps
  | NoteCommentRootSummaryProps
  | NoteCommentReplyCardProps;

export function NoteCommentCard({
  item,
  variant = "root",
  readOnly = false,
  viewerStatus,
  viewer,
  repliesEnabled = false,
  onRefreshViewerAfterConflict,
  onCommentDeleted,
  onRootSummaryUpdated,
  onOpenThread,
}: NoteCommentCardProps) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteCtrlRef = useRef<AbortController | null>(null);

  const canDelete = canViewerDeleteComment(item, viewerStatus, viewer);

  useEffect(() => {
    if (!canDelete && !deleting) {
      setConfirming(false);
    }
  }, [canDelete, deleting]);

  useEffect(() => {
    return () => {
      deleteCtrlRef.current?.abort();
      deleteCtrlRef.current = null;
    };
  }, []);

  /**
   * 服务端回复数与用户确认时看到的数量不一致（409 reply_count_changed）。
   *
   * 服务端支持楼中楼时：补拉权威根摘要写回容器，并要求用户重新确认；
   * 服务端不支持时（repliesEnabled=false）：前端本就不携带 expectedReplyCount，
   * 每次删除都会得到同一个 409，因此不补拉、不重新确认，直接展示服务端提示。
   */
  const handleReplyCountChanged = async (
    error: CommentApiError,
    ctrl: AbortController,
  ) => {
    if (repliesEnabled !== true) {
      setConfirming(false);
      setDeleteError(error.message);
      return;
    }

    try {
      const page = await fetchCommentReplies(item.id, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      onRootSummaryUpdated?.(item.id, page.root);
      setConfirming(true);
      setDeleteError(
        "该评论下已有 " + page.root.replyCount + " 条回复，请再次确认删除。",
      );
    } catch (refetchError: unknown) {
      if (isAbortLike(refetchError, ctrl.signal)) return;
      if (
        refetchError instanceof CommentApiError &&
        refetchError.status === 404 &&
        refetchError.code === "comment_not_found"
      ) {
        onCommentDeleted?.(item.id);
        return;
      }
      // 补拉失败：用错误体里的回复数兜底，避免把摘要改回旧值。
      const fallbackCount = error.replyCount ?? item.replyCount;
      onRootSummaryUpdated?.(item.id, { ...item, replyCount: fallbackCount });
      setConfirming(true);
      setDeleteError(
        "该评论下已有 " + fallbackCount + " 条回复，请再次确认删除。",
      );
    }
  };

  const handleConfirmDelete = async () => {
    if (deleting || !viewer?.csrfToken) return;

    const ctrl = new AbortController();
    deleteCtrlRef.current?.abort();
    deleteCtrlRef.current = ctrl;
    setDeleting(true);
    setDeleteError(null);

    try {
      await deleteComment(
        item.id,
        viewer.csrfToken,
        ctrl.signal,
        repliesEnabled === true ? item.replyCount : undefined,
      );
      if (ctrl.signal.aborted) return;
      onCommentDeleted?.(item.id);
    } catch (error: unknown) {
      if (isAbortLike(error, ctrl.signal)) return;

      if (error instanceof CommentApiError) {
        if (error.status === 404 && error.code === "comment_not_found") {
          onCommentDeleted?.(item.id);
          return;
        }

        if (error.status === 409 && error.code === "reply_count_changed") {
          await handleReplyCountChanged(error, ctrl);
          return;
        }

        if (error.code === "csrf_failed") {
          const refreshed = await onRefreshViewerAfterConflict?.();
          if (ctrl.signal.aborted) return;
          if (!refreshed) {
            setDeleteError("会话状态同步受阻，请点击上方「重试连接」后再试。");
            return;
          }
          if (canViewerDeleteComment(item, "ready", refreshed)) {
            setConfirming(true);
            setDeleteError("安全令牌已更新，请再次点击「确认删除」。");
          } else {
            setConfirming(false);
            setDeleteError("当前登录状态已变化，无法删除该条评论。");
          }
          return;
        }

        if (error.status === 401) {
          await onRefreshViewerAfterConflict?.();
          if (ctrl.signal.aborted) return;
          setConfirming(false);
          setDeleteError(error.message);
          return;
        }

        setConfirming(false);
        setDeleteError(error.message);
      } else {
        setDeleteError("评论删除未成功，请稍后重试。");
      }
    } finally {
      if (deleteCtrlRef.current === ctrl) {
        deleteCtrlRef.current = null;
        setDeleting(false);
      }
    }
  };

  const isRoot = variant === "root";
  // 回复入口只在「服务端支持楼中楼 + 根评论 + 该楼确有回复 + 非只读形态」时出现
  const showThreadEntry =
    isRoot &&
    !readOnly &&
    repliesEnabled === true &&
    item.replyCount > 0 &&
    onOpenThread !== undefined;

  return (
    <li className="note-comment-card" data-comment-id={item.id}>
      <CommentAvatar author={item.author} />
      <div className="note-comment-main">
        <div className="note-comment-meta">
          <span className="note-comment-author" data-author-kind={item.author.kind}>
            {item.author.displayName}
          </span>
          {item.author.kind === "guest" ? (
            <span className="note-comment-badge">访客</span>
          ) : null}
          <time className="note-comment-time" dateTime={item.createdAt}>
            {formatCommentTime(item.createdAt)}
          </time>

          {isRoot && !readOnly && canDelete ? (
            confirming ? (
              <span className="note-comment-delete-confirm">
                <span className="note-comment-delete-prompt">
                  {item.replyCount > 0
                    ? "确认删除？（含 " + item.replyCount + " 条回复）"
                    : "确认删除？"}
                </span>
                <button
                  type="button"
                  className="note-comment-danger-btn"
                  onClick={handleConfirmDelete}
                  disabled={deleting}
                >
                  {deleting ? "正在删除…" : "确认删除"}
                </button>
                <button
                  type="button"
                  className="note-comment-cancel-btn"
                  onClick={() => {
                    setConfirming(false);
                    setDeleteError(null);
                  }}
                  disabled={deleting}
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="note-comment-delete-trigger"
                onClick={() => {
                  setConfirming(true);
                  setDeleteError(null);
                }}
              >
                删除
              </button>
            )
          ) : null}
        </div>

        <p className="note-comment-body">
          {!isRoot && item.replyTo ? (
            <span className="note-comment-reply-prefix">
              回复 {item.replyTo.author.displayName}：
            </span>
          ) : null}
          {item.body}
        </p>

        {showThreadEntry ? (
          <div className="note-comment-preview">
            <button
              type="button"
              className="note-comment-preview-btn"
              aria-label={"查看全部 " + item.replyCount + " 条回复"}
              onClick={(event) => onOpenThread?.(item, event.currentTarget)}
            >
              {item.latestReply ? (
                <span className="note-comment-preview-latest">
                  {item.latestReply.author.displayName}：{item.latestReply.body}
                </span>
              ) : null}
              <span className="note-comment-preview-count">
                共 {item.replyCount} 条回复 ›
              </span>
            </button>
          </div>
        ) : null}

        {deleteError ? (
          <p className="note-comment-delete-error" role="alert">
            {deleteError}
          </p>
        ) : null}
      </div>
    </li>
  );
}
