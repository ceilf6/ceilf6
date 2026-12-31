import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import type {
  SessionInputItem,
  SessionInputStatus,
  SyncedStep,
} from "../../data/creation";
import "./CreationInputComposer.css";

export const MAX_REMOTE_INPUT_BYTES = 10_000;
export const COMPLETED_STALE_CONVERGE_MS = 120_000;

const DRAFT_STORAGE_PREFIX = "wjh_creation_input_draft_v1:";
const LEADING_WS_AND_CF_RE = /^[\s\p{Cf}]+/u;
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const utf8Encoder = new TextEncoder();

export function getUtf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function startsWithBlockedSlashCommand(text: string): boolean {
  const stripped = text.replace(LEADING_WS_AND_CF_RE, "");
  return stripped.startsWith("/");
}

export function hasDisallowedControlChars(text: string): boolean {
  if (DISALLOWED_CONTROL_CHAR_RE.test(text)) {
    return true;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function validateRemoteInputDraft(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "请输入要发送给主会话的指令内容。";
  }
  if (hasDisallowedControlChars(trimmed)) {
    return "输入内容包含非法控制字符，请移除后重试。";
  }
  if (startsWithBlockedSlashCommand(trimmed)) {
    return "网页远程输入不支持以 / 开头的斜杠命令，请改用自然语言描述指令。";
  }
  const bytes = getUtf8ByteLength(trimmed);
  if (bytes > MAX_REMOTE_INPUT_BYTES) {
    return `输入内容超出上限（当前 ${bytes.toLocaleString()} / ${MAX_REMOTE_INPUT_BYTES.toLocaleString()} 字节），请精简后发送。`;
  }
  return null;
}

export function normalizeInputDedupContent(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/<\/?USER_REQUEST>/gi, "")
    .trim();
}

export interface ReconcileQueueInputsOptions {
  readonly inputs: readonly SessionInputItem[];
  readonly stepsByIndex: ReadonlyMap<number, SyncedStep>;
  readonly hasMoreHistory: boolean;
  readonly windowStartStepIndex: number | null;
  readonly isResearcherStepFn: (step: SyncedStep) => boolean;
  readonly nowMs?: number;
}

/**
 * 1-to-1 队列卡片去重与历史窗口外收敛（web-input-design.md §6.3 + ADR-0017）：
 * - 隐藏 `cancelled` 终态卡片；
 * - 若 `completed` 已滑出当前加载的历史窗口（`hasMoreHistory && windowStartStepIndex !== null`），直接收敛不重复展示；
 * - 若 `completed` 终态距今已超过同步宽限期（2 分钟）且同步流最新步号已推进越过其锚点下标，自动收敛避免异常或被覆盖步骤导致卡片永久卡死；
 * - `running`/`completed` 若携带 `dispatchedStepIndex !== null`，仅精确绑定该 `stepIndex`（须 `kind === "user" && !isResearcher`），不回退正文匹配；
 * - `running`/`completed` 若 `dispatchedStepIndex === null`，按提交顺序对 `stepIndex > baseStepIndex` 的主会话用户步骤做 1-to-1 归一化正文唯一消费绑定。
 */
export function selectVisibleQueueInputs({
  inputs,
  stepsByIndex,
  hasMoreHistory,
  windowStartStepIndex,
  isResearcherStepFn,
  nowMs = Date.now(),
}: ReconcileQueueInputsOptions): SessionInputItem[] {
  const consumedStepIndices = new Set<number>();
  const matchedInputIds = new Set<string>();

  let maxLoadedStepIndex: number | null = null;
  for (const idx of stepsByIndex.keys()) {
    if (maxLoadedStepIndex === null || idx > maxLoadedStepIndex) {
      maxLoadedStepIndex = idx;
    }
  }

  const candidateUserSteps = [...stepsByIndex.values()]
    .filter((step) => step.kind === "user" && !isResearcherStepFn(step))
    .sort((a, b) => a.stepIndex - b.stepIndex);

  // 第一遍：先锁定精确 dispatchedStepIndex 命中与历史窗口外已收敛的 completed，防止被无下标项二次消费
  for (const item of inputs) {
    if (item.status === "cancelled") {
      matchedInputIds.add(item.inputId);
      continue;
    }
    if (
      (item.status === "running" || item.status === "completed") &&
      item.dispatchedStepIndex !== null
    ) {
      const exactStep = stepsByIndex.get(item.dispatchedStepIndex);
      if (
        exactStep !== undefined &&
        exactStep.kind === "user" &&
        !isResearcherStepFn(exactStep)
      ) {
        consumedStepIndices.add(exactStep.stepIndex);
        matchedInputIds.add(item.inputId);
        continue;
      }
    }
    if (item.status === "completed") {
      const anchorIndex =
        item.dispatchedStepIndex !== null
          ? item.dispatchedStepIndex
          : item.baseStepIndex;
      if (
        hasMoreHistory &&
        windowStartStepIndex !== null &&
        anchorIndex < windowStartStepIndex
      ) {
        matchedInputIds.add(item.inputId);
        continue;
      }
    }
  }

  // 第二遍：对 dispatchedStepIndex === null 的 running/completed 按提交顺序做 1-to-1 归一化正文唯一消费绑定
  for (const item of inputs) {
    if (matchedInputIds.has(item.inputId)) continue;
    if (
      (item.status !== "running" && item.status !== "completed") ||
      item.dispatchedStepIndex !== null
    ) {
      continue;
    }
    const targetNorm = normalizeInputDedupContent(item.content);
    if (!targetNorm) continue;
    const matchedStep = candidateUserSteps.find(
      (step) =>
        step.stepIndex > item.baseStepIndex &&
        !consumedStepIndices.has(step.stepIndex) &&
        normalizeInputDedupContent(step.contentMd) === targetNorm,
    );
    if (matchedStep !== undefined) {
      consumedStepIndices.add(matchedStep.stepIndex);
      matchedInputIds.add(item.inputId);
    }
  }

  // 第三遍：仅对仍未命中任何已加载步骤的超时陈旧 completed 执行兜底收敛（含空会话 baseStepIndex === -1）
  for (const item of inputs) {
    if (matchedInputIds.has(item.inputId)) continue;
    if (item.status !== "completed" || !item.finishedAt || maxLoadedStepIndex === null) {
      continue;
    }
    const anchorIndex =
      item.dispatchedStepIndex !== null
        ? item.dispatchedStepIndex
        : item.baseStepIndex;
    if (anchorIndex >= maxLoadedStepIndex) continue;
    const finishedMs = Date.parse(item.finishedAt);
    if (
      Number.isFinite(finishedMs) &&
      nowMs - finishedMs >= COMPLETED_STALE_CONVERGE_MS
    ) {
      matchedInputIds.add(item.inputId);
    }
  }

  return inputs.filter((item) => !matchedInputIds.has(item.inputId));
}

function formatInputStatusLabel(status: SessionInputStatus): string {
  switch (status) {
    case "queued":
      return "排队等待中";
    case "claimed":
      return "本机已认领";
    case "running":
      return "本机执行中";
    case "completed":
      return "已投递待同步";
    case "failed":
      return "投递失败";
    case "expired":
      return "等待超时过期";
    case "cancelled":
      return "已撤回";
    default:
      return status;
  }
}

function formatInputShortTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return "";
  }
}

function readStoredDraft(slug: string): string {
  if (!slug || typeof window === "undefined") return "";
  try {
    return window.sessionStorage.getItem(`${DRAFT_STORAGE_PREFIX}${slug}`) ?? "";
  } catch {
    return "";
  }
}

function writeStoredDraft(slug: string, value: string): void {
  if (!slug || typeof window === "undefined") return;
  try {
    const key = `${DRAFT_STORAGE_PREFIX}${slug}`;
    if (value) {
      window.sessionStorage.setItem(key, value);
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota / private-mode restrictions.
  }
}

export interface CreationInputComposerProps {
  readonly slug: string;
  readonly inputRuntimeEnabled: boolean;
  readonly inputDaemonReady: boolean;
  readonly inputDaemonBusy: boolean;
  readonly pendingCount: number;
  readonly maxPendingInputs: number;
  readonly visibleQueueInputs: readonly SessionInputItem[];
  readonly submitting: boolean;
  readonly cancellingInputId: string | null;
  readonly queueLoadError: string | null;
  readonly submitError: string | null;
  readonly onSubmitInput: (content: string) => Promise<boolean>;
  readonly onCancelInput: (inputId: string) => Promise<void>;
  readonly onClearSubmitError: () => void;
}

export function CreationInputComposer({
  slug,
  inputRuntimeEnabled,
  inputDaemonReady,
  inputDaemonBusy,
  pendingCount,
  maxPendingInputs,
  visibleQueueInputs,
  submitting,
  cancellingInputId,
  queueLoadError,
  submitError,
  onSubmitInput,
  onCancelInput,
  onClearSubmitError,
}: CreationInputComposerProps) {
  const [draftState, setDraftState] = useState<{ slug: string; text: string }>(
    () => ({ slug, text: readStoredDraft(slug) }),
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // 即使在未卸载的 slug 过渡帧中也绝不复用旧会话草稿，且仅在用户显式交互时写 sessionStorage
  const draft = draftState.slug === slug ? draftState.text : readStoredDraft(slug);

  useEffect(() => {
    setDraftState((prev) =>
      prev.slug === slug ? prev : { slug, text: readStoredDraft(slug) },
    );
    setValidationError(null);
    setDismissedIds(new Set());
  }, [slug]);

  const updateDraftForCurrentSlug = useCallback(
    (nextText: string) => {
      setDraftState({ slug, text: nextText });
      writeStoredDraft(slug, nextText);
    },
    [slug],
  );

  // 自动适配多行输入框高度（上限由 CSS max-height 约束）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 76), 240)}px`;
  }, [draft]);

  const trimmedDraft = draft.trim();
  const byteLength = useMemo(() => getUtf8ByteLength(trimmedDraft), [trimmedDraft]);
  const isOverLimit = byteLength > MAX_REMOTE_INPUT_BYTES;
  const isSlashBlocked =
    trimmedDraft.length > 0 && startsWithBlockedSlashCommand(trimmedDraft);
  const isQueueFull = pendingCount >= maxPendingInputs;

  const renderedQueueInputs = useMemo(
    () =>
      visibleQueueInputs.filter((item) => {
        if (
          (item.status === "failed" || item.status === "expired") &&
          dismissedIds.has(item.inputId)
        ) {
          return false;
        }
        return true;
      }),
    [visibleQueueInputs, dismissedIds],
  );

  const statusMeta = useMemo(() => {
    if (!inputRuntimeEnabled) {
      return {
        tone: "warn" as const,
        label: "远程输入通道维护暂停中（只读观看不受影响）",
      };
    }
    if (!inputDaemonReady) {
      return {
        tone: "warn" as const,
        label: "本机接收通道离线或桥接未挂载 · 发送后将在服务端排队保留（最长 10 分钟）",
      };
    }
    if (inputDaemonBusy) {
      return {
        tone: "busy" as const,
        label: "本机主会话正在处理当前轮次 · 新指令将自动按序排队投递",
      };
    }
    return {
      tone: "ok" as const,
      label: "本机主会话已就绪 · 发送后将直接投递至本机中枢会话",
    };
  }, [inputRuntimeEnabled, inputDaemonReady, inputDaemonBusy]);

  const doSubmit = useCallback(async () => {
    if (submitting || !inputRuntimeEnabled) return;
    if (isQueueFull) {
      setValidationError(
        `当前排队中的远程指令已达上限（${maxPendingInputs} 条），请等待执行完成或撤回后再发。`,
      );
      return;
    }
    const err = validateRemoteInputDraft(draft);
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    const ok = await onSubmitInput(draft.trim());
    if (ok) {
      updateDraftForCurrentSlug("");
    }
  }, [
    draft,
    inputRuntimeEnabled,
    isQueueFull,
    maxPendingInputs,
    onSubmitInput,
    submitting,
    updateDraftForCurrentSlug,
  ]);

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void doSubmit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void doSubmit();
    }
  };

  const handleRefill = (item: SessionInputItem) => {
    updateDraftForCurrentSlug(item.content);
    setValidationError(null);
    onClearSubmitError();
    textareaRef.current?.focus();
  };

  const handleDismissCard = (inputId: string) => {
    setDismissedIds((prev) => {
      const next = new Set(prev);
      next.add(inputId);
      return next;
    });
  };

  const inlineError =
    validationError ??
    (isSlashBlocked
      ? "网页远程输入不支持以 / 开头的斜杠命令，请改用自然语言描述指令。"
      : isOverLimit
        ? `输入内容超出上限（当前 ${byteLength.toLocaleString()} / ${MAX_REMOTE_INPUT_BYTES.toLocaleString()} 字节）。`
        : submitError);

  return (
    <section
      className="creation-input-composer"
      aria-label="网页端直接输入主会话"
      data-testid="creation-input-composer"
    >
      <div
        className={`creation-input-status creation-input-status--${statusMeta.tone}`}
        role="status"
        data-testid="creation-input-status-bar"
      >
        <span className="creation-input-status-lead">
          <span className="creation-input-status-dot" aria-hidden="true" />
          <span>{statusMeta.label}</span>
        </span>
        <span className="creation-input-queue-quota">
          排队：{pendingCount} / {maxPendingInputs}
        </span>
      </div>

      {!inputRuntimeEnabled && (
        <div
          className="creation-input-maintenance-notice"
          role="status"
          data-testid="creation-input-maintenance-banner"
        >
          站主已临时暂停网页端远程输入接收，您仍可继续实时查看会话进展或撤回本人尚未认领的排队指令。
        </div>
      )}

      {queueLoadError && (
        <div
          className="creation-input-inline-alert"
          role="status"
          data-testid="creation-input-queue-error"
        >
          {queueLoadError}
        </div>
      )}

      {renderedQueueInputs.length > 0 && (
        <div
          className="creation-input-queue-list"
          aria-label="待投递与近期指令队列"
          data-testid="creation-input-queue-list"
        >
          {renderedQueueInputs.map((item) => {
            const isFailedOrExpired =
              item.status === "failed" || item.status === "expired";
            const isActive =
              item.status === "queued" ||
              item.status === "claimed" ||
              item.status === "running";
            const statusTone = isFailedOrExpired
              ? "danger"
              : item.status === "running" || item.status === "completed"
                ? "ok"
                : "warn";

            return (
              <article
                key={item.inputId}
                className={`creation-input-card creation-input-card--${statusTone}`}
                data-testid={`creation-input-card-${item.inputId}`}
                data-input-status={item.status}
              >
                <div className="creation-input-card-head">
                  <div className="creation-input-card-meta">
                    <span
                      className={`creation-input-chip creation-input-chip--${statusTone}`}
                    >
                      {formatInputStatusLabel(item.status)}
                    </span>
                    {item.createdAt && (
                      <span className="creation-input-card-time">
                        {formatInputShortTime(item.createdAt)}
                      </span>
                    )}
                    {isActive && item.status === "queued" && (
                      <span className="creation-input-card-hint">
                        等待本机空闲认领
                      </span>
                    )}
                  </div>
                  <div className="creation-input-card-actions">
                    {item.status === "queued" && item.canCancel && (
                      <button
                        type="button"
                        className="creation-input-cancel-btn"
                        disabled={cancellingInputId === item.inputId}
                        data-testid={`creation-input-cancel-${item.inputId}`}
                        onClick={() => void onCancelInput(item.inputId)}
                      >
                        {cancellingInputId === item.inputId ? "撤回中…" : "撤回"}
                      </button>
                    )}
                    {isFailedOrExpired && (
                      <>
                        <button
                          type="button"
                          className="creation-input-refill-btn"
                          data-testid={`creation-input-refill-${item.inputId}`}
                          onClick={() => handleRefill(item)}
                        >
                          重新填入
                        </button>
                        <button
                          type="button"
                          className="creation-input-dismiss-close"
                          aria-label="隐藏该记录"
                          onClick={() => handleDismissCard(item.inputId)}
                        >
                          ×
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <p className="creation-input-card-body">{item.content}</p>
                {item.errorMessage && (
                  <p className="creation-input-card-error" role="alert">
                    {item.errorMessage}
                  </p>
                )}
              </article>
            );
          })}
        </div>
      )}

      <form
        className="creation-input-form"
        onSubmit={handleFormSubmit}
        noValidate
      >
        <label htmlFor="creation-remote-input-textarea" className="creation-input-label">
          向主中枢会话发送指令（仅投递顶层中枢，不影响独立研究员）
        </label>
        <textarea
          ref={textareaRef}
          id="creation-remote-input-textarea"
          className={`creation-input-textarea${inlineError ? " is-invalid" : ""}`}
          rows={3}
          placeholder={
            inputRuntimeEnabled
              ? "输入指令内容（Enter 换行，Cmd/Ctrl + Enter 发送）…"
              : "远程输入通道当前维护暂停中…"
          }
          value={draft}
          disabled={!inputRuntimeEnabled || submitting}
          aria-invalid={inlineError ? "true" : "false"}
          data-testid="creation-input-textarea"
          onChange={(e) => {
            updateDraftForCurrentSlug(e.target.value);
            if (validationError) setValidationError(null);
            if (submitError) onClearSubmitError();
          }}
          onKeyDown={handleKeyDown}
        />

        {inlineError && (
          <p
            className="creation-input-field-error"
            role="alert"
            data-testid="creation-input-error"
          >
            {inlineError}
          </p>
        )}

        <div className="creation-input-footer">
          <div className="creation-input-hints">
            <span
              className={`creation-input-counter${isOverLimit ? " is-over" : ""}`}
              data-testid="creation-input-byte-counter"
            >
              {byteLength.toLocaleString()} / {MAX_REMOTE_INPUT_BYTES.toLocaleString()} 字节
            </span>
            <span className="creation-input-shortcut">
              Cmd/Ctrl + Enter 发送 · Enter 换行
            </span>
          </div>
          <button
            type="submit"
            className="creation-input-send-btn"
            disabled={
              !inputRuntimeEnabled ||
              submitting ||
              !trimmedDraft ||
              isOverLimit ||
              isSlashBlocked ||
              isQueueFull
            }
            data-testid="creation-input-send-btn"
          >
            {submitting
              ? "发送中…"
              : isQueueFull
                ? "队列已满"
                : "发送指令"}
          </button>
        </div>
      </form>
    </section>
  );
}

export interface CreationInputUpgradeBarProps {
  readonly upgrading: boolean;
  readonly fieldError: string | null;
  readonly onUpgradeSubmit: (passcode: string) => Promise<boolean>;
  readonly onClearError: () => void;
}

export function CreationInputUpgradeBar({
  upgrading,
  fieldError,
  onUpgradeSubmit,
  onClearError,
}: CreationInputUpgradeBarProps) {
  const [expanded, setExpanded] = useState(false);
  const [passcode, setPasscode] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (upgrading) return;
    const trimmed = passcode.trim();
    if (!trimmed) {
      setLocalError("请输入具备输入权限的读写授权码。");
      return;
    }
    setLocalError(null);
    const ok = await onUpgradeSubmit(trimmed);
    if (ok) {
      setPasscode("");
      setExpanded(false);
    }
  };

  const displayError = localError ?? fieldError;

  return (
    <section
      className="creation-input-upgrade-bar"
      aria-label="升级为可输入权限"
      data-testid="creation-input-upgrade-bar"
    >
      <div className="creation-input-upgrade-head">
        <div className="creation-input-upgrade-copy">
          <strong className="creation-input-upgrade-title">当前为只读查看模式</strong>
          <span className="creation-input-upgrade-desc">
            该会话已开启网页端直接输入；持有读写授权码可原地升级，无需刷新或丢失当前阅读位置。
          </span>
        </div>
        <button
          type="button"
          className="creation-input-upgrade-toggle-btn"
          aria-expanded={expanded}
          data-testid="creation-input-upgrade-toggle"
          onClick={() => {
            setExpanded((prev) => !prev);
            setLocalError(null);
            onClearError();
          }}
        >
          {expanded ? "收起升级栏" : "输入读写授权码以启用输入"}
        </button>
      </div>

      {expanded && (
        <form
          className="creation-input-upgrade-form"
          onSubmit={(e) => void handleSubmit(e)}
          noValidate
        >
          <div className="creation-input-upgrade-row">
            <input
              id="creation-write-upgrade-input"
              type="password"
              autoComplete="off"
              aria-label="读写授权码"
              placeholder="输入读写授权码…"
              value={passcode}
              disabled={upgrading}
              aria-invalid={displayError ? "true" : "false"}
              className={`creation-lock-input${displayError ? " is-invalid" : ""}`}
              data-testid="creation-input-upgrade-passcode"
              onChange={(e) => {
                setPasscode(e.target.value);
                if (localError) setLocalError(null);
                if (fieldError) onClearError();
              }}
            />
            <button
              type="submit"
              className="creation-input-upgrade-submit-btn"
              disabled={upgrading}
              data-testid="creation-input-upgrade-submit"
            >
              {upgrading ? "验证中…" : "升级为可输入"}
            </button>
          </div>
          {displayError && (
            <p
              className="creation-field-error"
              role="alert"
              data-testid="creation-input-upgrade-error"
            >
              {displayError}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
