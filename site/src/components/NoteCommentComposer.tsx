import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type RefObject,
} from "react";
import {
  ALLOWED_COMMENT_IMAGE_MIME_TYPES,
  CommentApiError,
  MAX_COMMENT_BODY_LENGTH,
  MAX_COMMENT_IMAGE_BYTES,
  MAX_IMAGES_PER_COMMENT,
  createNoteComment,
  isAbortLike,
  readCommentDraft,
  uploadCommentImage,
  writeCommentDraft,
  type CommentItem,
  type ViewerSession,
} from "../data/comments";
import { notifyExplicitLogoutAndPurgeStorage } from "../data/randomSparkStorageKeys";
import type { ImageLightboxTarget } from "./ImageLightbox";
import {
  clearCommentAttachmentsIfUnchanged,
  disposeCommentDraftAttachments,
  getCommentDraftAttachments,
  getCommentDraftClearedBody,
  getCommentDraftVersion,
  invalidateCommentAttachments,
  registerCommentAttachmentUploadController,
  setCommentDraftAttachments,
  subscribeCommentDraftAttachments,
  subscribeCommentDraftVersion,
  unregisterCommentAttachmentUploadController,
  type CommentDraftAttachment,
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
  /** 服务端是否支持评论图片：null 为能力未加载，true 为开启，false 为关闭。 */
  imagesEnabled?: boolean | null;
  /** 运行期检测到评论图片已熔断或回退时切入关闭态。 */
  onDisableCommentImages?: () => void;
  /** 运行期检测到仅关闭未登录访客发图时切入访客禁图态。 */
  onDisableGuestCommentImages?: () => void;
  /** 收到疑似回退响应（上传 404 / 带图发评 400 invalid_payload）时轻量重探当前图片能力。 */
  onProbeCommentCapabilities?: () => Promise<void> | void;
  /** 点击已就绪附件缩略图打开全屏灯箱预览。 */
  onOpenImage?: (target: ImageLightboxTarget, trigger: HTMLElement) => void;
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
const ALLOWED_MIME_SET: ReadonlySet<string> = new Set(
  ALLOWED_COMMENT_IMAGE_MIME_TYPES,
);
let attachmentLocalIdSeq = 0;

function createSafePreviewUrl(file: File): string {
  try {
    if (typeof URL.createObjectURL === "function") {
      return URL.createObjectURL(file);
    }
  } catch {
    // 测试或受限环境无 ObjectURL 时降级为空串
  }
  return "";
}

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
  imagesEnabled = null,
  onDisableCommentImages,
  onDisableGuestCommentImages,
  onProbeCommentCapabilities,
  onOpenImage,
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
  const bodyId = useId();
  const websiteId = useId();
  const fileInputId = useId();

  const [draft, setDraft] = useState<string>(() => readCommentDraft(slug, scope));
  const [website, setWebsite] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const submitCtrlRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const viewerRef = useRef<ViewerSession | null>(viewer);
  viewerRef.current = viewer;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  const subscribeAttachments = useCallback(
    (listener: () => void) =>
      subscribeCommentDraftAttachments(slug, scope, listener),
    [slug, scope],
  );
  const readAttachments = useCallback(
    () => getCommentDraftAttachments(slug, scope),
    [slug, scope],
  );
  const attachments = useSyncExternalStore(
    subscribeAttachments,
    readAttachments,
    readAttachments,
  );

  useEffect(() => {
    if (!keepRequestOnUnmount) {
      submitCtrlRef.current?.abort();
      submitCtrlRef.current = null;
    }
    setDraft(readCommentDraft(slug, scope));
    setWebsite("");
    setSubmitting(false);
    setSubmitError(null);
    setDragActive(false);

    return () => {
      if (!keepRequestOnUnmount) {
        submitCtrlRef.current?.abort();
        submitCtrlRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, scope]);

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

  const guestImagesAllowed =
    viewer === null
      ? true
      : (viewer.guestCommentImagesAllowed ?? viewer.guestCommentsAllowed);
  const isGuestImagesBlocked =
    viewerStatus === "ready" &&
    viewer !== null &&
    viewer.user === null &&
    viewer.guestCommentsAllowed &&
    !guestImagesAllowed;

  const canAttachImages =
    imagesEnabled === true && !isGuestPaused && !isGuestImagesBlocked;
  const hasDegradedAttachments = !canAttachImages && attachments.length > 0;
  const hasUploadingAttachments = attachments.some(
    (item) => item.status === "uploading",
  );
  const hasErrorAttachments = attachments.some(
    (item) => item.status === "error",
  );
  const readyImageTokens = attachments
    .filter(
      (item): item is CommentDraftAttachment & { uploadToken: string } =>
        item.status === "ready" &&
        typeof item.uploadToken === "string" &&
        item.uploadToken.length > 0,
    )
    .map((item) => item.uploadToken);

  const isReplyMode = replyTarget !== undefined;
  const replyToName = replyTarget?.replyToName ?? null;
  const sourceRootId = replyTarget?.parentId;

  const canSubmit =
    viewerStatus === "ready" &&
    viewer !== null &&
    Boolean(viewer.csrfToken) &&
    !isGuestPaused &&
    !submitting &&
    inFlight !== true &&
    !hasDegradedAttachments &&
    !hasUploadingAttachments &&
    !hasErrorAttachments &&
    (charCount >= 1 || (canAttachImages && readyImageTokens.length >= 1)) &&
    !overLimit;

  const refreshViewerSession = async (): Promise<ViewerSession | null> => {
    try {
      return await onRefreshViewerAfterConflict();
    } catch {
      return null;
    }
  };

  const startUploadForAttachment = useCallback(
    async (localId: string, file: File) => {
      const currentViewer = viewerRef.current;
      if (!currentViewer || !currentViewer.csrfToken.trim()) {
        setCommentDraftAttachments(slug, scope, (prev) =>
          prev.map((att) =>
            att.localId === localId
              ? {
                  ...att,
                  status: "error",
                  uploadToken: null,
                  errorMessage: "安全令牌尚未就绪，请点击重试。",
                }
              : att,
          ),
        );
        return;
      }

      const ctrl = new AbortController();
      registerCommentAttachmentUploadController(slug, scope, localId, ctrl);
      setCommentDraftAttachments(slug, scope, (prev) =>
        prev.map((att) =>
          att.localId === localId
            ? {
                ...att,
                status: "uploading",
                uploadToken: null,
                errorMessage: null,
              }
            : att,
        ),
      );

      const expectedAuthorKind = currentViewer.user ? "member" : "guest";
      try {
        const uploaded = await uploadCommentImage(
          slug,
          file,
          expectedAuthorKind,
          currentViewer.csrfToken,
          ctrl.signal,
        );
        if (ctrl.signal.aborted) return;
        setCommentDraftAttachments(slug, scope, (prev) =>
          prev.map((att) =>
            att.localId === localId
              ? {
                  ...att,
                  status: "ready",
                  uploadToken: uploaded.uploadToken,
                  width: uploaded.width,
                  height: uploaded.height,
                  errorMessage: null,
                }
              : att,
          ),
        );
      } catch (error: unknown) {
        if (isAbortLike(error, ctrl.signal)) return;
        const apiError = error instanceof CommentApiError ? error : undefined;
        let errorMessage = "图片上传未成功，请点击重试。";

        if (apiError) {
          if (apiError.code === "comment_images_disabled") {
            onDisableCommentImages?.();
            errorMessage = apiError.message;
          } else if (apiError.code === "guest_comment_images_disabled") {
            onDisableGuestCommentImages?.();
            errorMessage = apiError.message;
          } else if (apiError.code === "guest_comments_disabled") {
            onDisableGuestComments();
            errorMessage = apiError.message;
          } else if (
            apiError.status === 404 &&
            apiError.code !== "note_not_found"
          ) {
            errorMessage = "当前暂不支持发送图片。";
            void onProbeCommentCapabilities?.();
          } else if (
            apiError.code === "author_state_changed" ||
            apiError.code === "csrf_failed"
          ) {
            const refreshed = await refreshViewerSession();
            if (ctrl.signal.aborted) return;
            errorMessage = refreshed
              ? "登录状态或安全令牌已更新，请点击重试重新上传。"
              : "会话同步受阻，请点击上方「重试连接」后再重试上传。";
          } else {
            const retryHint =
              apiError.status === 429 && apiError.retryAfterSeconds
                ? `（建议 ${apiError.retryAfterSeconds} 秒后重试）`
                : "";
            errorMessage = `${apiError.message}${retryHint}`;
          }
        }

        setCommentDraftAttachments(slug, scope, (prev) =>
          prev.map((att) =>
            att.localId === localId
              ? {
                  ...att,
                  status: "error",
                  uploadToken: null,
                  errorMessage,
                }
              : att,
          ),
        );
      } finally {
        unregisterCommentAttachmentUploadController(slug, scope, localId, ctrl);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      onDisableCommentImages,
      onDisableGuestCommentImages,
      onDisableGuestComments,
      onProbeCommentCapabilities,
      scope,
      slug,
    ],
  );

  const enqueueImageFiles = useCallback(
    (incomingFiles: readonly File[]) => {
      if (!canAttachImages || incomingFiles.length === 0) return;
      const existingCount = getCommentDraftAttachments(slug, scope).length;
      const remainingSlots = MAX_IMAGES_PER_COMMENT - existingCount;
      if (remainingSlots <= 0 || incomingFiles.length > remainingSlots) {
        setSubmitError(`单条评论最多添加 ${MAX_IMAGES_PER_COMMENT} 张图片。`);
        return;
      }

      const validEntries: CommentDraftAttachment[] = [];
      for (const file of incomingFiles) {
        if (!ALLOWED_MIME_SET.has(file.type)) {
          setSubmitError("仅支持 JPG、PNG 或 WebP 静态图片。");
          return;
        }
        if (file.size <= 0) {
          setSubmitError("图片文件不能为空。");
          return;
        }
        if (file.size > MAX_COMMENT_IMAGE_BYTES) {
          setSubmitError("单张图片不能超过 5 MB。");
          return;
        }
        validEntries.push({
          localId: `cimg-${++attachmentLocalIdSeq}`,
          file,
          previewUrl: createSafePreviewUrl(file),
          status: "uploading",
          uploadToken: null,
          width: null,
          height: null,
          errorMessage: null,
        });
      }

      setSubmitError(null);
      setCommentDraftAttachments(slug, scope, (prev) => [
        ...prev,
        ...validEntries,
      ]);
      for (const entry of validEntries) {
        void startUploadForAttachment(entry.localId, entry.file);
      }
    },
    [canAttachImages, scope, slug, startUploadForAttachment],
  );

  const handleRemoveAttachment = (localId: string) => {
    setCommentDraftAttachments(slug, scope, (prev) =>
      prev.filter((item) => item.localId !== localId),
    );
    if (submitError) setSubmitError(null);
  };

  const handleClearAllAttachments = () => {
    disposeCommentDraftAttachments(slug, scope);
    if (submitError) setSubmitError(null);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttachImages) return;
    const rawFiles = Array.from(event.clipboardData?.files ?? []);
    if (rawFiles.length === 0) return;
    const pastedText = event.clipboardData?.getData?.("text/plain") ?? "";
    if (!pastedText) {
      event.preventDefault();
    }
    enqueueImageFiles(rawFiles);
  };

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!canAttachImages) return;
    if (!event.dataTransfer?.types?.includes?.("Files") && !(event.dataTransfer?.files?.length)) {
      return;
    }
    event.preventDefault();
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (!dragActive) return;
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && event.currentTarget.contains(nextTarget)) return;
    setDragActive(false);
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    if (dragActive) setDragActive(false);
    if (!canAttachImages) return;
    const droppedFiles = Array.from(event.dataTransfer?.files ?? []);
    if (droppedFiles.length === 0) return;
    event.preventDefault();
    enqueueImageFiles(droppedFiles);
  };

  const handleDraftChange = (nextDraft: string) => {
    setDraft(nextDraft);
    writeCommentDraft(slug, nextDraft, scope);
    if (submitError) setSubmitError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || !viewer) return;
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
    const imageTokensSnapshot = [...readyImageTokens];
    const parentId = replyTarget?.parentId ?? null;
    const replyToId = replyTarget?.replyToId ?? null;
    const submitted = {
      parentId,
      replyToId,
      body,
      ...(imageTokensSnapshot.length > 0
        ? { imageTokens: imageTokensSnapshot }
        : {}),
    };
    const writeTarget: CommentWriteTarget = { parentId, kind: "create" };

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
          ...(imageTokensSnapshot.length > 0
            ? { imageTokens: imageTokensSnapshot }
            : {}),
        },
        viewer.csrfToken,
        ctrl.signal,
      );
      if (ctrl.signal.aborted) {
        settle({ status: "aborted", kind: "create", parentId, submitted });
        return;
      }
      setWebsite("");
      setDraft((prev) => (prev === body ? "" : prev));
      if (imageTokensSnapshot.length > 0) {
        clearCommentAttachmentsIfUnchanged(slug, scope, imageTokensSnapshot);
      }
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
        } else if (apiError.code === "guest_comment_images_disabled") {
          onDisableGuestCommentImages?.();
        } else if (apiError.code === "comment_images_disabled") {
          onDisableCommentImages?.();
        } else if (apiError.code === "invalid_images") {
          const invalidList = apiError.invalidTokens?.length
            ? apiError.invalidTokens
            : imageTokensSnapshot;
          if (invalidList.length > 0) {
            invalidateCommentAttachments(slug, scope, invalidList);
          }
        } else if (
          imageTokensSnapshot.length > 0 &&
          apiError.status === 400 &&
          apiError.code === "invalid_payload"
        ) {
          void onProbeCommentCapabilities?.();
        }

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

  const submitButtonLabel = submitting
    ? "正在发表…"
    : hasUploadingAttachments
      ? "图片上传中…"
      : isReplyMode
        ? "发表回复"
        : "发表评论";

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
              onSubmit={() => {
                if (viewer.user) {
                  notifyExplicitLogoutAndPurgeStorage(viewer.user.id);
                }
              }}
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

      <form
        className="note-comment-form"
        data-drag-active={dragActive ? "true" : undefined}
        onSubmit={handleSubmit}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        noValidate
      >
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
          onPaste={handlePaste}
          disabled={submitting && inFlight === undefined}
        />

        {hasDegradedAttachments ? (
          <div className="note-comment-attachment-degraded" role="alert">
            <span>
              {isGuestImagesBlocked && imagesEnabled === true
                ? "当前未登录不支持带图发表，请登录或移除已选图片后再发表文字评论。"
                : "当前暂不支持发送图片，请移除已选图片后再发表文字评论。"}
            </span>
            <button
              type="button"
              className="note-comments-btn"
              onClick={handleClearAllAttachments}
            >
              移除全部图片
            </button>
          </div>
        ) : null}

        {attachments.length > 0 ? (
          <ul className="note-comment-attachments" aria-label="已选图片附件">
            {attachments.map((item, idx) => {
              const label = item.file.name || `配图 ${idx + 1}`;
              return (
                <li
                  key={item.localId}
                  className="note-comment-attachment"
                  data-status={item.status}
                >
                  {item.status === "ready" &&
                  onOpenImage &&
                  item.previewUrl ? (
                    <button
                      type="button"
                      className="note-comment-attachment-thumb"
                      aria-label={`预览已选图片：${label}`}
                      onClick={(event) =>
                        onOpenImage(
                          {
                            src: item.previewUrl,
                            alt: label,
                            ...(sourceRootId === undefined
                              ? {}
                              : { sourceRootId }),
                          },
                          event.currentTarget,
                        )
                      }
                    >
                      <img src={item.previewUrl} alt={label} />
                    </button>
                  ) : item.previewUrl ? (
                    <div className="note-comment-attachment-thumb">
                      <img src={item.previewUrl} alt={label} />
                    </div>
                  ) : null}

                  <button
                    type="button"
                    className="note-comment-attachment-close"
                    aria-label={`移除图片：${label}`}
                    onClick={() => handleRemoveAttachment(item.localId)}
                    disabled={submitting}
                  >
                    ×
                  </button>

                  {item.status === "uploading" ? (
                    <div className="note-comment-attachment-status">
                      <span>上传中…</span>
                    </div>
                  ) : item.status === "error" ? (
                    <div
                      className="note-comment-attachment-status"
                      role="alert"
                    >
                      <span className="note-comment-attachment-error-text">
                        {item.errorMessage ?? "上传失败"}
                      </span>
                      {canAttachImages ? (
                        <button
                          type="button"
                          className="note-comment-attachment-retry-btn"
                          onClick={() => {
                            if (submitError) setSubmitError(null);
                            void startUploadForAttachment(
                              item.localId,
                              item.file,
                            );
                          }}
                        >
                          重试
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}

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
          <div className="note-comment-form-foot-left">
            {canAttachImages ? (
              <>
                <input
                  ref={fileInputRef}
                  id={fileInputId}
                  type="file"
                  className="note-comment-sr-only"
                  accept="image/jpeg,image/png,image/webp"
                  multiple
                  disabled={
                    submitting || attachments.length >= MAX_IMAGES_PER_COMMENT
                  }
                  onChange={(event) => {
                    const selected = Array.from(event.target.files ?? []);
                    event.target.value = "";
                    enqueueImageFiles(selected);
                  }}
                />
                <button
                  type="button"
                  className="note-comments-btn note-comment-attach-btn"
                  disabled={
                    submitting || attachments.length >= MAX_IMAGES_PER_COMMENT
                  }
                  onClick={() => fileInputRef.current?.click()}
                >
                  添加图片
                </button>
              </>
            ) : isGuestImagesBlocked &&
              imagesEnabled === true &&
              attachments.length === 0 ? (
              <span className="note-comment-guest-image-hint">
                登录后可附带图片
              </span>
            ) : null}

            <span
              className="note-comment-counter"
              data-over-limit={overLimit ? "true" : undefined}
            >
              {charCount} / {MAX_COMMENT_BODY_LENGTH}
              {attachments.length > 0
                ? ` · ${attachments.length} / ${MAX_IMAGES_PER_COMMENT} 张图`
                : ""}
            </span>
          </div>

          <button
            type="submit"
            className="note-comments-btn note-comment-submit-btn"
            disabled={!canSubmit}
          >
            {submitButtonLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
