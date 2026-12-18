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
import type { ImageLightboxTarget } from "./ImageLightbox";
import {
  commentRootKey,
  getCommentRootSummaryAppliedCount,
  isCommentSummaryGuardValid,
} from "./commentWriteStore";
import type {
  CommentSummaryGuard,
  CommentWriteOutcome,
  CommentWriteTarget,
} from "./commentWriteStore";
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

function formatLatestReplyPreviewBody(reply: CommentItem): string {
  const hasImages = (reply.images?.length ?? 0) > 0;
  if (!hasImages) return reply.body;
  return reply.body.length > 0 ? `${reply.body} [图片]` : "[图片]";
}

export function canViewerDeleteComment(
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
  onRetrySummary?: (rootId: number) => void;
  onRootSummaryUpdated?: (
    rootId: number,
    root: CommentItem,
    guard?: CommentSummaryGuard,
  ) => void;
  /** 409 补拉发起前取得写入守卫：响应到达时据此判断结果是否已过期。 */
  onRootSummaryGuard?: (rootId: number) => CommentSummaryGuard;
  /** 点击回复预览入口时打开评论详情面板（只读楼中楼）；第二个参数是触发入口元素，用于关闭时回焦。 */
  onOpenThread?: (item: CommentItem, trigger: HTMLElement) => void;
  /** 点击「回复」；第二个参数是触发入口元素，用于关闭面板时回焦。 */
  onReply?: (item: CommentItem, trigger: HTMLElement) => void;
  /** 点击配图缩略图打开全屏灯箱；第二个参数是触发按钮，用于关闭时回焦。 */
  onOpenImage?: (target: ImageLightboxTarget, trigger: HTMLElement) => void;
  /** 写入开始（真正发出请求前调用一次）。 */
  onWriteStart?: (target: CommentWriteTarget) => void;
  /** 写入落定（恰好一次）：deleted / error / aborted。 */
  onWriteSettled?: (outcome: CommentWriteOutcome) => void;
  /** 面板内传 true：卸载时不中止在途删除请求，也不记为 aborted。 */
  keepRequestOnUnmount?: boolean;
  /** 所在札记的 slug：根卡据此读取该楼权威摘要的应用版本。 */
  slug?: string;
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

/** 回复卡（楼中楼面板内）：操作区为「回复」「删除」。 */
interface NoteCommentReplyCardProps extends NoteCommentCardBaseProps {
  variant: "reply";
  readOnly?: false;
  repliesEnabled?: false;
  onRefreshViewerAfterConflict?: () => Promise<ViewerSession | null>;
  onCommentDeleted?: (commentId: number) => void;
}

/**
 * 判别式 props：交互态（列表里的根评论卡）要求删除回调必填，
 * 只读态（面板里的根评论摘要）不渲染任何操作控件，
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
  onRetrySummary,
  onRootSummaryUpdated,
  onRootSummaryGuard,
  onOpenThread,
  onReply,
  onOpenImage,
  onWriteStart,
  onWriteSettled,
  keepRequestOnUnmount = false,
  slug,
}: NoteCommentCardProps) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [trackedItemId, setTrackedItemId] = useState(item.id);
  const [brokenImageIds, setBrokenImageIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  let activeBrokenIds = brokenImageIds;
  if (trackedItemId !== item.id) {
    setTrackedItemId(item.id);
    if (brokenImageIds.size > 0) {
      const empty = new Set<string>();
      setBrokenImageIds(empty);
      activeBrokenIds = empty;
    }
  }
  /**
   * 409 计数提示的种类：文案不缓存数字，渲染时按当前确认计数派生。
   *
   * changed：服务端给出的回复数与用户看到的不一致（按当前计数提示）。
   * stale：补拉结果已过期（确认资格失效），不能再用旧计数确认删除。
   */
  const [replyCountNotice, setReplyCountNotice] = useState<
    "changed" | "stale" | null
  >(null);
  /**
   * 409 补拉失败时服务端给出的回复数。
   *
   * 只用于卡片本地：二次确认文案与下一次删除请求携带的计数。
   * 不写回主卡片摘要——那既可能覆盖更新的摘要，
   * 也会把仍未完成的权威刷新误记为完成。
   */
  const [replyCountOverride, setReplyCountOverride] = useState<number | null>(
    null,
  );
  const deleteCtrlRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  /**
   * 刷新会话：回调意外拒绝时按刷新失败处理（返回 null）。
   *
   * 拒绝不能越过结算：调用方在 finally 里统一投递结算结果。
   */
  const refreshViewerSession = async (): Promise<ViewerSession | null> => {
    try {
      return (await onRefreshViewerAfterConflict?.()) ?? null;
    } catch {
      return null;
    }
  };

  const canDelete = canViewerDeleteComment(item, viewerStatus, viewer);
  /** 该楼最近一次应用权威摘要的版本（未传 slug 或非根卡时恒为 0）。 */
  const readSummaryAppliedCount = () =>
    slug === undefined || variant !== "root"
      ? 0
      : getCommentRootSummaryAppliedCount(commentRootKey(slug, item.id));
  const summaryAppliedCount = readSummaryAppliedCount();
  /** 兜底计数写入时的权威摘要版本：更晚的权威摘要会让它失效。 */
  const overrideVersionRef = useRef(0);
  /** 发出这次 DELETE 时的权威摘要版本：409 携带的计数只在它仍有效时可用。 */
  const deleteVersionRef = useRef(0);
  const overrideStale =
    replyCountOverride !== null &&
    overrideVersionRef.current !== summaryAppliedCount;
  /** 卡片当前认定的回复数：优先用 409 兜底给出的服务端计数。 */
  const currentReplyCount = overrideStale
    ? item.replyCount
    : replyCountOverride ?? item.replyCount;

  useEffect(() => {
    // StrictMode 会模拟一次卸载再挂载：setup 必须把挂载标记恢复为 true。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!canDelete && !deleting) {
      setConfirming(false);
    }
  }, [canDelete, deleting]);

  // 容器给出新的权威计数后，本地兜底计数失效
  useEffect(() => {
    setReplyCountOverride(null);
  }, [item.replyCount]);

  // 更新的权威摘要已经应用：即使它的计数与主卡旧值相同，旧兜底也一并失效，
  // 否则确认文案与下一次删除请求会继续带着一个可避免的 409 计数。
  useEffect(() => {
    if (replyCountOverride === null) return;
    if (overrideVersionRef.current === summaryAppliedCount) return;
    setReplyCountOverride(null);
    setReplyCountNotice(null);
  }, [replyCountOverride, summaryAppliedCount]);

  useEffect(() => {
    return () => {
      // 面板内 keepRequestOnUnmount：服务端可能已提交删除，不能中止
      if (!keepRequestOnUnmount) {
        deleteCtrlRef.current?.abort();
        deleteCtrlRef.current = null;
      }
    };
  }, [keepRequestOnUnmount]);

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

    // 补拉发起前的写入守卫：期间面板接管过、写入落地或有更新的读取，
    // 这次结果就已过期，不得回写主卡片。
    const guard = onRootSummaryGuard?.(item.id);
    try {
      const page = await fetchCommentReplies(item.id, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      if (guard && !isCommentSummaryGuardValid(guard)) {
        // 过期结果：确认资格失效，旧计数不得再用于确认删除
        setReplyCountOverride(null);
        setReplyCountNotice("stale");
        setConfirming(true);
        setDeleteError(null);
        return;
      }
      onRootSummaryUpdated?.(item.id, page.root, guard);
      // 权威计数直接替换旧的兜底值：确认文案与下一次删除请求必须同源，
      // 不能等主卡计数恰好变化才清除兜底。
      // 版本在写回之后取：这次写回本身就是一次权威摘要应用。
      overrideVersionRef.current = readSummaryAppliedCount();
      setReplyCountOverride(page.root.replyCount);
      setReplyCountNotice("changed");
      setConfirming(true);
      setDeleteError(null);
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
      // 补拉失败：确认资格同样要校验。
      // 失效时不得再用上一次的兜底计数确认删除（请求体会带上过期计数）。
      if (guard && !isCommentSummaryGuardValid(guard)) {
        setReplyCountOverride(null);
        setReplyCountNotice("stale");
        setConfirming(true);
        setDeleteError(null);
        return;
      }
      // 迟到的 409：发出 DELETE 之后主卡已经应用过更新的权威摘要，
      // 这份 409 携带的计数就过期了，不得再用于二次确认。
      if (readSummaryAppliedCount() !== deleteVersionRef.current) {
        setReplyCountOverride(null);
        setReplyCountNotice("stale");
        setConfirming(true);
        setDeleteError(null);
        return;
      }
      // 409 的计数只供卡片本地二次确认，不写回主卡片摘要。
      // 写回会被当成权威读：既可能覆盖更新的摘要，
      // 也会把仍未完成的权威刷新误记为完成。
      const fallbackCount = error.replyCount ?? item.replyCount;
      overrideVersionRef.current = readSummaryAppliedCount();
      setReplyCountOverride(fallbackCount);
      setReplyCountNotice("changed");
      setConfirming(true);
      setDeleteError(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (deleting || !viewer?.csrfToken) return;

    const ctrl = new AbortController();
    deleteCtrlRef.current?.abort();
    deleteCtrlRef.current = ctrl;
    setDeleting(true);
    setDeleteError(null);
    // 记下发出这次删除时的权威摘要版本：晚到的 409 只在这个版本仍有效时可用。
    deleteVersionRef.current = readSummaryAppliedCount();
    // 新一轮删除开始：上一轮的 409 通知到此结束，
    // 否则它会盖住这次删除的真实错误（确认文案所用的计数不受影响）。
    setReplyCountNotice(null);

    const isRoot = variant === "root";
    const parentId = item.parentId;
    const writeTarget: CommentWriteTarget = {
      parentId,
      kind: "delete",
      commentId: item.id,
    };
    // 分支只决定最终结果，结算由 finally 统一投递一次：
    // 会话刷新回调意外拒绝时也不能跳过结算（在途表项会卡住）。
    let outcome: CommentWriteOutcome | null = null;
    const settle = (next: CommentWriteOutcome) => {
      if (outcome !== null) return;
      outcome = next;
    };

    onWriteStart?.(writeTarget);

    try {
      await deleteComment(
        item.id,
        viewer.csrfToken,
        ctrl.signal,
        repliesEnabled === true && isRoot ? currentReplyCount : undefined,
      );
      if (ctrl.signal.aborted) {
        settle({
          status: "aborted",
          kind: "delete",
          parentId,
          commentId: item.id,
        });
        return;
      }
      onCommentDeleted?.(item.id);
      settle({
        status: "deleted",
        kind: "delete",
        parentId,
        commentId: item.id,
      });
    } catch (error: unknown) {
      if (isAbortLike(error, ctrl.signal)) {
        settle({
          status: "aborted",
          kind: "delete",
          parentId,
          commentId: item.id,
        });
        return;
      }

      if (error instanceof CommentApiError) {
        if (error.status === 404 && error.code === "comment_not_found") {
          // 幂等删除：目标已不存在（可能已被他人删除）。
          // 条目照常清理，但回复数已被权威读扣过，不再乐观减一。
          onCommentDeleted?.(item.id);
          settle({
            status: "deleted",
            kind: "delete",
            parentId,
            commentId: item.id,
            alreadyGone: true,
          });
          return;
        }

        if (error.status === 409 && error.code === "reply_count_changed") {
          await handleReplyCountChanged(error, ctrl);
          settle({
            status: "error",
            kind: "delete",
            parentId,
            commentId: item.id,
            error,
          });
          return;
        }

        if (error.code === "csrf_failed") {
          const refreshed = await refreshViewerSession();
          if (ctrl.signal.aborted) {
            settle({
              status: "aborted",
              kind: "delete",
              parentId,
              commentId: item.id,
            });
            return;
          }
          const message = !refreshed
            ? "会话状态同步受阻，请点击上方「重试连接」后再试。"
            : canViewerDeleteComment(item, "ready", refreshed)
              ? "安全令牌已更新，请再次点击「确认删除」。"
              : "当前登录状态已变化，无法删除该条评论。";
          if (mountedRef.current) {
            if (!refreshed) {
              setDeleteError(message);
            } else if (canViewerDeleteComment(item, "ready", refreshed)) {
              setConfirming(true);
              setDeleteError(message);
            } else {
              setConfirming(false);
              setDeleteError(message);
            }
          }
          settle({
            status: "error",
            kind: "delete",
            parentId,
            commentId: item.id,
            error,
            errorMessage: message,
            handledByComposer: mountedRef.current,
            viewerRefreshed: refreshed !== null,
          });
          return;
        }

        if (error.status === 401) {
          await refreshViewerSession();
          if (ctrl.signal.aborted) {
            settle({
              status: "aborted",
              kind: "delete",
              parentId,
              commentId: item.id,
            });
            return;
          }
          if (mountedRef.current) {
            setConfirming(false);
            setDeleteError(error.message);
          }
          settle({
            status: "error",
            kind: "delete",
            parentId,
            commentId: item.id,
            error,
          });
          return;
        }

        if (mountedRef.current) {
          setConfirming(false);
          setDeleteError(error.message);
        }
      } else if (mountedRef.current) {
        setDeleteError("评论删除未成功，请稍后重试。");
      }
      settle({
        status: "error",
        kind: "delete",
        parentId,
        commentId: item.id,
        ...(error instanceof CommentApiError ? { error } : {}),
      });
    } finally {
      // 结算恰好一次：分支没给出结果时按失败结算，
      // 在途写入表项不得因为回调意外拒绝而残留。
      onWriteSettled?.(
        outcome ?? {
          status: "error",
          kind: "delete",
          parentId,
          commentId: item.id,
        },
      );
      if (deleteCtrlRef.current === ctrl) {
        deleteCtrlRef.current = null;
        if (mountedRef.current) setDeleting(false);
      }
    }
  };

  const isRoot = variant === "root";
  const images = item.images ?? [];
  const bodyText = item.body;
  const hasReplyPrefix = !isRoot && item.replyTo !== null;
  const showBodyParagraph =
    bodyText.length > 0 || hasReplyPrefix || images.length === 0;
  const sourceRootId = isRoot ? item.id : (item.parentId ?? undefined);
  // 回复入口只在「服务端支持楼中楼 + 根评论 + 该楼确有回复 + 非只读形态」时出现
  const showThreadEntry =
    isRoot &&
    !readOnly &&
    repliesEnabled === true &&
    item.replyCount > 0 &&
    onOpenThread !== undefined;
  // 「回复」按钮：根评论卡与回复卡都可回复；只读形态与服务端不支持时不渲染
  const showReplyAction =
    !readOnly &&
    onReply !== undefined &&
    (isRoot ? repliesEnabled === true : true);
  const showDeleteAction = !readOnly && canDelete;
  const showActions = showReplyAction || showDeleteAction;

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
        </div>

        {showBodyParagraph ? (
          <p className="note-comment-body">
            {!isRoot && item.replyTo ? (
              <span className="note-comment-reply-prefix">
                回复 {item.replyTo.author.displayName}
                {bodyText.length > 0 ? "：" : ""}
              </span>
            ) : null}
            {bodyText}
          </p>
        ) : null}

        {images.length > 0 ? (
          <div
            className="note-comment-images"
            data-count={String(images.length)}
          >
            {images.map((img, idx) =>
              activeBrokenIds.has(img.id) ? (
                <div
                  key={img.id}
                  className="note-comment-image-missing"
                  role="img"
                  aria-label="图片已失效"
                >
                  图片已失效
                </div>
              ) : (
                <button
                  key={img.id}
                  type="button"
                  className="note-comment-image-btn"
                  aria-label={`查看评论配图 ${idx + 1}（共 ${images.length} 张）`}
                  onClick={(event) =>
                    onOpenImage?.(
                      {
                        src: img.url,
                        alt: `${item.author.displayName} 的评论配图 ${idx + 1}`,
                        ...(sourceRootId === undefined ? {} : { sourceRootId }),
                      },
                      event.currentTarget,
                    )
                  }
                >
                  <img
                    src={img.url}
                    alt=""
                    width={img.width}
                    height={img.height}
                    loading="lazy"
                    decoding="async"
                    onError={() =>
                      setBrokenImageIds((prev) => new Set(prev).add(img.id))
                    }
                  />
                </button>
              ),
            )}
          </div>
        ) : null}

        {showActions ? (
          <div className="note-comment-actions">
            {showDeleteAction ? (
              confirming ? (
                <span className="note-comment-delete-confirm">
                  <span className="note-comment-delete-prompt">
                    {isRoot && currentReplyCount > 0
                      ? "确认删除？（含 " + currentReplyCount + " 条回复）"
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
                      // 取消确认：上一轮的 409 通知到此结束，
                      // 否则会留下一句「请再次确认删除」而当下并没有在确认。
                      setReplyCountNotice(null);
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
                    setReplyCountNotice(null);
                  }}
                >
                  删除
                </button>
              )
            ) : null}

            {showReplyAction ? (
              <button
                type="button"
                className="note-comment-reply-btn"
                aria-label={"回复 " + item.author.displayName}
                onClick={(event) => onReply?.(item, event.currentTarget)}
              >
                回复
              </button>
            ) : null}
          </div>
        ) : null}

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
                  {item.latestReply.author.displayName}：
                  {formatLatestReplyPreviewBody(item.latestReply)}
                </span>
              ) : null}
              <span className="note-comment-preview-count">
                共 {item.replyCount} 条回复 ›
              </span>
            </button>
          </div>
        ) : null}

        {onRetrySummary && (
          <div role="alert" className="note-comment-delete-error">
            回复摘要暂时无法读取。
            <button type="button" className="note-comments-btn" onClick={() => onRetrySummary(item.id)}>
              重试读取摘要
            </button>
          </div>
        )}

        {replyCountNotice ? (
          <p className="note-comment-delete-error" role="alert">
            {replyCountNotice === "stale"
              ? "该评论下的回复数已变化，请再次确认删除。"
              : "该评论下已有 " + currentReplyCount + " 条回复，请再次确认删除。"}
          </p>
        ) : deleteError ? (
          <p className="note-comment-delete-error" role="alert">
            {deleteError}
          </p>
        ) : null}
      </div>
    </li>
  );
}
