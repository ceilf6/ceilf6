import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type RefObject,
} from "react";
import {
  CommentApiError,
  MAX_COMMENT_BODY_LENGTH,
  createNoteComment,
  isAbortLike,
  readCommentDraft,
  writeCommentDraft,
  type CommentItem,
  type ViewerSession,
} from "../data/comments";
import {
  getCommentDraftClearedBody,
  getCommentDraftVersion,
  subscribeCommentDraftVersion,
  type CommentWriteOutcome,
  type CommentWriteTarget,
} from "./commentWriteStore";

export type ViewerLoadStatus = "loading" | "ready" | "error";

/** 面板内回复发表框的目标：所属根评论 + 被回复的那条回复。 */
export interface NoteCommentReplyTarget {
  parentId: number;
  replyToId: number | null;
  replyToName: string | null;
}

interface NoteCommentComposerProps {
  slug: string;
  viewerStatus: ViewerLoadStatus;
  viewer: ViewerSession | null;
  onRetryViewer: () => void;
  onRefreshViewerAfterConflict: () => Promise<ViewerSession | null>;
  onDisableGuestComments: () => void;
  onCommentCreated: (comment: CommentItem) => void;
  /** 面板内回复发表框：目标根评论与被回复的那条回复；缺省表示发表根评论。 */
  replyTarget?: NoteCommentReplyTarget;
  /** 取消回复目标（回到根评论）。 */
  onResetReplyTarget?: () => void;
  /** 面板聚焦正文框用。 */
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  /** 草稿存储作用域后缀（面板内为 "reply:<parentId>"）。 */
  scope?: string;
  /** 本作用域是否有在途写入：只禁用提交按钮，正文框保持可编辑。 */
  inFlight?: boolean;
  /** 草稿版本号：由模块级 store 在「比对后清空」后递增。 */
  draftVersion?: number;
  /** 写入开始（真正发出请求前调用一次）。 */
  onWriteStart?: (target: CommentWriteTarget) => void;
  /** 写入落定（恰好一次）：created / error / aborted。 */
  onWriteSettled?: (outcome: CommentWriteOutcome) => void;
  /** 面板内传 true：卸载时不中止在途请求，也不记为 aborted。 */
  keepRequestOnUnmount?: boolean;
  /** 登录、注册与退出登录后的站内安全回跳路径（须以单斜杠开头，缺省为 `/blog/<slug>`）。 */
  returnPath?: string;
  /** 根评论输入框自定义占位文案（缺省为 `"写下你对这篇札记的想法…"`）。 */
  composerPlaceholder?: string;
}

const SAFE_INTERNAL_RETURN_PATH_RE = /^\/(?!\/)/;

export function resolveCommentReturnPath(slug: string, returnPath?: string): string {
  const trimmed = returnPath?.trim() ?? "";
  if (
    trimmed &&
    SAFE_INTERNAL_RETURN_PATH_RE.test(trimmed) &&
    !/[\r\n\0\\]/.test(trimmed)
  ) {
    return trimmed;
  }
  return `/blog/${encodeURIComponent(slug)}`;
}

function countNormalizedChars(raw: string): number {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  return Array.from(normalized).length;
}

/** 根据刷新后的会话与冲突码生成面向用户的身份冲突提示。 */
export function formatViewerConflictMessage(
  refreshed: ViewerSession,
  prevUserId: number | null,
  code: string,
): string {
  const nextUserId = refreshed.user?.id ?? null;
  const identityChanged =
    prevUserId !== nextUserId || code === "author_state_changed";
  if (!refreshed.user && !refreshed.guestCommentsAllowed) {
    return "登录会话已过期且当前已暂停访客评论；草稿已保留，请重新登录后发表。";
  }
  if (!identityChanged) {
    return "安全令牌已更新，草稿已保留，请再次点击发表。";
  }
  if (refreshed.user) {
    return `登录状态已更新为「${refreshed.user.displayName}」，草稿已保留，请确认身份后再次点击发表。`;
  }
  return "登录状态已变化（当前为「未登录用户」），草稿已保留，请确认身份后再次点击发表。";
}

export function NoteCommentComposer({
  slug,
  viewerStatus,
  viewer,
  onRetryViewer,
  onRefreshViewerAfterConflict,
  onDisableGuestComments,
  onCommentCreated,
  replyTarget,
  onResetReplyTarget,
  textareaRef,
  scope,
  inFlight,
  draftVersion,
  onWriteStart,
  onWriteSettled,
  keepRequestOnUnmount = false,
  returnPath,
  composerPlaceholder,
}: NoteCommentComposerProps) {
  // 控件 id 必须唯一：背景根发表框与面板发表框会同时挂载
  const bodyId = useId();
  const websiteId = useId();

  const [draft, setDraft] = useState<string>(() => readCommentDraft(slug, scope));
  const [website, setWebsite] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submitCtrlRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    // StrictMode 会模拟一次卸载再挂载：setup 必须把挂载标记恢复为 true，
    // 否则首次写入后的提交态复位会被屏蔽。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 草稿版本：store 在「比对后清空」后递增，这里重新从存储读取草稿
  const subscribeDraftVersion = useCallback(
    (listener: () => void) => subscribeCommentDraftVersion(slug, scope, listener),
    [slug, scope],
  );
  const readDraftVersion = useCallback(
    () => getCommentDraftVersion(slug, scope),
    [slug, scope],
  );
  const storeDraftVersion = useSyncExternalStore(
    subscribeDraftVersion,
    readDraftVersion,
    readDraftVersion,
  );
  const effectiveDraftVersion = draftVersion ?? storeDraftVersion;

  // 草稿初始化只依赖 (slug, scope)：同线程切换被回复者保留草稿与提示
  useEffect(() => {
    // 面板内 keepRequestOnUnmount：不中止已发出的请求（服务端可能已提交），
    // 作用域变化同样不中止，否则切页会取消已提交的发表。
    if (!keepRequestOnUnmount) {
      submitCtrlRef.current?.abort();
      submitCtrlRef.current = null;
    }
    setDraft(readCommentDraft(slug, scope));
    setWebsite("");
    setSubmitting(false);
    setSubmitError(null);

    return () => {
      if (!keepRequestOnUnmount) {
        submitCtrlRef.current?.abort();
        submitCtrlRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, scope]);

  // 渲染期同步消费草稿版本变化：旧 201 结算与在途归零同帧发生时，
  // 立即清空未改写的正文并同步计算 canSubmit，消除「先解锁再清空」的重复提交窗口；
  // 用户已改写为 B（draft !== clearedBody）时保留 B。
  const draftScopeKey = `${slug}:${scope ?? "root"}`;
  const [appliedDraftState, setAppliedDraftState] = useState(() => ({
    key: draftScopeKey,
    version: effectiveDraftVersion,
  }));
  let visibleDraft = draft;
  if (appliedDraftState.key !== draftScopeKey) {
    setAppliedDraftState({
      key: draftScopeKey,
      version: effectiveDraftVersion,
    });
  } else if (appliedDraftState.version !== effectiveDraftVersion) {
    setAppliedDraftState({
      key: draftScopeKey,
      version: effectiveDraftVersion,
    });
    const clearedBody = getCommentDraftClearedBody(slug, scope);
    if (clearedBody !== null && draft === clearedBody) {
      visibleDraft = "";
      setDraft("");
    }
  }

  const targetReturnPath = resolveCommentReturnPath(slug, returnPath);
  const nextQuery = encodeURIComponent(targetReturnPath);
  const loginHref = `/accounts/login/?next=${nextQuery}`;
  const signupHref = `/accounts/signup/?next=${nextQuery}`;
  const logoutAction = `/accounts/logout/?next=${nextQuery}`;

  const charCount = countNormalizedChars(visibleDraft);
  const overLimit = charCount > MAX_COMMENT_BODY_LENGTH;
  const isGuestPaused =
    viewerStatus === "ready" &&
    viewer !== null &&
    viewer.user === null &&
    !viewer.guestCommentsAllowed;

  const isReplyMode = replyTarget !== undefined;
  const replyToName = replyTarget?.replyToName ?? null;

  const canSubmit =
    viewerStatus === "ready" &&
    viewer !== null &&
    Boolean(viewer.csrfToken) &&
    !isGuestPaused &&
    !submitting &&
    inFlight !== true &&
    charCount >= 1 &&
    !overLimit;

  /**
   * 刷新会话：回调意外拒绝时按刷新失败处理（返回 null）。
   *
   * 拒绝不能越过结算：提交结果由 finally 统一投递。
   */
  const refreshViewerSession = async (): Promise<ViewerSession | null> => {
    try {
      return await onRefreshViewerAfterConflict();
    } catch {
      return null;
    }
  };

  const handleDraftChange = (nextDraft: string) => {
    setDraft(nextDraft);
    writeCommentDraft(slug, nextDraft, scope);
    if (submitError) setSubmitError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !viewer) return;
    // 同步兜底：在 store 已清空草稿、DOM 提交早于下一次渲染到达时直接拒绝重复提交 A
    if (
      getCommentDraftVersion(slug, scope) !== appliedDraftState.version &&
      visibleDraft === getCommentDraftClearedBody(slug, scope)
    ) {
      setDraft("");
      return;
    }

    const ctrl = new AbortController();
    submitCtrlRef.current?.abort();
    submitCtrlRef.current = ctrl;
    setSubmitting(true);
    setSubmitError(null);

    const prevUserId = viewer.user?.id ?? null;
    const expectedAuthorKind = viewer.user ? "member" : "guest";
    const body = visibleDraft;
    const parentId = replyTarget?.parentId ?? null;
    const replyToId = replyTarget?.replyToId ?? null;
    const submitted = { parentId, replyToId, body };
    const writeTarget: CommentWriteTarget = { parentId, kind: "create" };

    // 分支只决定最终结果，结算由 finally 统一投递一次：
    // 会话刷新回调意外拒绝时也不能跳过结算（在途表项会卡住）。
    let outcome: CommentWriteOutcome | null = null;
    const settle = (next: CommentWriteOutcome) => {
      if (outcome !== null) return;
      outcome = next;
    };

    onWriteStart?.(writeTarget);

    try {
      const created = await createNoteComment(
        slug,
        {
          body,
          expectedAuthorKind,
          website,
          ...(parentId === null ? {} : { parentId }),
          ...(replyToId === null || replyToId <= 0 ? {} : { replyToId }),
        },
        viewer.csrfToken,
        ctrl.signal,
      );
      if (ctrl.signal.aborted) {
        settle({ status: "aborted", kind: "create", parentId, submitted });
        return;
      }
      setWebsite("");
      // 存储草稿由 store 的 clearDraftIfUnchanged 按「比对后清空」负责；
      // 这里只清本地状态：本地正文仍等于本次提交正文时才清（等待期间被改写为 B 则保留）。
      setDraft((prev) => (prev === body ? "" : prev));
      onCommentCreated(created);
      settle({
        status: "created",
        kind: "create",
        parentId,
        comment: created,
        submitted,
      });
    } catch (error: unknown) {
      if (isAbortLike(error, ctrl.signal)) {
        settle({ status: "aborted", kind: "create", parentId, submitted });
        return;
      }

      const apiError =
        error instanceof CommentApiError ? error : undefined;
      if (apiError) {
        if (
          apiError.code === "author_state_changed" ||
          apiError.code === "csrf_failed"
        ) {
          // 回调意外拒绝按刷新失败处理：拒绝不得越过结算。
          const refreshed = await refreshViewerSession();
          if (ctrl.signal.aborted) {
            settle({ status: "aborted", kind: "create", parentId, submitted });
            return;
          }
          if (!refreshed) {
            const message =
              "发言身份同步受阻，草稿已保留，请点击「重试连接」后再试。";
            if (mountedRef.current) {
              setSubmitError(message);
            }
            settle({
              status: "error",
              kind: "create",
              parentId,
              error: apiError,
              errorMessage: message,
              handledByComposer: mountedRef.current,
              viewerRefreshed: false,
              submitted,
            });
            return;
          }
          const message = formatViewerConflictMessage(
            refreshed,
            prevUserId,
            apiError.code,
          );
          if (mountedRef.current) {
            setSubmitError(message);
          }
          settle({
            status: "error",
            kind: "create",
            parentId,
            error: apiError,
            errorMessage: message,
            handledByComposer: mountedRef.current,
            viewerRefreshed: true,
            submitted,
          });
          return;
        }

        if (apiError.code === "guest_comments_disabled") {
          onDisableGuestComments();
        }

        // 被回复的那条回复已被他人删除：保留草稿并复位到根评论。
        // 提示由当前面板的结算订阅统一展示，避免两条提示并存或重开后丢失。
        if (apiError.code === "reply_target_not_found") {
          settle({
            status: "error",
            kind: "create",
            parentId,
            error: apiError,
            submitted,
          });
          return;
        }

        const retryHint =
          apiError.status === 429 && apiError.retryAfterSeconds
            ? `（建议 ${apiError.retryAfterSeconds} 秒后重试）`
            : "";
        const message = `${apiError.message}${retryHint}`;
        if (mountedRef.current) {
          setSubmitError(message);
        }
        settle({
          status: "error",
          kind: "create",
          parentId,
          error: apiError,
          errorMessage: message,
          handledByComposer: mountedRef.current,
          submitted,
        });
        return;
      }
      const message = "评论提交未成功，草稿已保留，请稍后重试。";
      if (mountedRef.current) {
        setSubmitError(message);
      }
      settle({
        status: "error",
        kind: "create",
        parentId,
        errorMessage: message,
        handledByComposer: mountedRef.current,
        submitted,
      });
    } finally {
      // 结算恰好一次：分支没给出结果时按失败结算，
      // 在途写入表项不得因为回调意外拒绝而残留。
      onWriteSettled?.(
        outcome ?? {
          status: "error",
          kind: "create",
          parentId,
          submitted,
        },
      );
      if (submitCtrlRef.current === ctrl) {
        submitCtrlRef.current = null;
        if (mountedRef.current) setSubmitting(false);
      }
    }
  };

  const rootPlaceholder =
    composerPlaceholder && composerPlaceholder.trim().length > 0
      ? composerPlaceholder
      : "写下你对这篇札记的想法…";
  const placeholder = isReplyMode
    ? replyToName
      ? `回复 ${replyToName}…`
      : "写下你的回复…"
    : isGuestPaused
      ? "请先登录后发表评论（可在此先行记录草稿）…"
      : rootPlaceholder;

  return (
    <div className="note-comment-composer">
      <div className="note-comment-identity">
        {viewerStatus === "loading" ? (
          <span className="note-comment-identity-text">正在确认发言身份…</span>
        ) : viewerStatus === "error" || !viewer ? (
          <>
            <span className="note-comment-identity-text">
              发言身份暂时无法确认，草稿已在本地保留。
            </span>
            <button
              type="button"
              className="note-comment-link-btn"
              onClick={onRetryViewer}
            >
              重试连接
            </button>
          </>
        ) : viewer.user ? (
          <>
            <span className="note-comment-identity-text">
              当前以 <strong>{viewer.user.displayName}</strong> 身份发表
            </span>
            <form
              className="note-comment-logout-form"
              method="post"
              action={logoutAction}
            >
              <input
                type="hidden"
                name="csrfmiddlewaretoken"
                value={viewer.csrfToken}
              />
              <input type="hidden" name="next" value={targetReturnPath} />
              <button type="submit" className="note-comment-link-btn">
                退出登录
              </button>
            </form>
          </>
        ) : viewer.guestCommentsAllowed ? (
          <>
            <span className="note-comment-identity-text">
              当前未登录，将以「未登录用户」身份直接发表
            </span>
            <span className="note-comment-auth-links">
              <a href={loginHref}>登录</a>
              <span aria-hidden="true">·</span>
              <a href={signupHref}>注册</a>
            </span>
          </>
        ) : (
          <>
            <span className="note-comment-identity-text">
              当前已暂停未登录访客发表评论，请先登录后发言（草稿将自动保留）
            </span>
            <span className="note-comment-auth-links">
              <a href={loginHref}>登录</a>
              <span aria-hidden="true">·</span>
              <a href={signupHref}>注册</a>
            </span>
          </>
        )}
      </div>

      {isReplyMode && replyToName ? (
        <div className="note-comment-reply-target">
          <span className="note-comment-reply-target-text">
            回复 {replyToName}
          </span>
          <button
            type="button"
            className="note-comment-cancel-btn"
            aria-label="取消回复目标"
            onClick={() => onResetReplyTarget?.()}
          >
            ×
          </button>
        </div>
      ) : null}

      <form className="note-comment-form" onSubmit={handleSubmit} noValidate>
        <label className="note-comment-sr-only" htmlFor={bodyId}>
          评论内容
        </label>
        <textarea
          id={bodyId}
          ref={textareaRef}
          className="note-comment-textarea"
          rows={4}
          placeholder={placeholder}
          value={visibleDraft}
          onChange={(event) => handleDraftChange(event.target.value)}
          disabled={submitting && inFlight === undefined}
        />

        <div className="note-comment-hp" aria-hidden="true">
          <label htmlFor={websiteId}>Website</label>
          <input
            id={websiteId}
            name="website"
            type="text"
            tabIndex={-1}
            autoComplete="off"
            value={website}
            onChange={(event) => setWebsite(event.target.value)}
          />
        </div>

        {submitError ? (
          <p className="note-comment-submit-error" role="alert">
            {submitError}
          </p>
        ) : null}

        <div className="note-comment-form-foot">
          <span
            className="note-comment-counter"
            data-over-limit={overLimit ? "true" : undefined}
          >
            {charCount} / {MAX_COMMENT_BODY_LENGTH}
          </span>
          <button
            type="submit"
            className="note-comments-btn note-comment-submit-btn"
            disabled={!canSubmit}
          >
            {submitting
              ? isReplyMode
                ? "正在发表…"
                : "正在发表…"
              : isReplyMode
                ? "发表回复"
                : "发表评论"}
          </button>
        </div>
      </form>
    </div>
  );
}
