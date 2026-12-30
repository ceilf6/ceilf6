import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import { useIsPresent } from "framer-motion";
import { Link, useParams, useSearchParams } from "react-router";
import { useToast } from "../components/ToastProvider";
import {
  CreationNotFoundCard,
  CreationPasscodeGateCard,
  CreationStatusBanner,
} from "../components/creation/CreationAccessGate";
import {
  CreationInputComposer,
  CreationInputUpgradeBar,
  selectVisibleQueueInputs,
} from "../components/creation/CreationInputComposer";
import { CreationPageShell } from "../components/creation/CreationPageShell";
import { SessionMarkdown } from "../components/creation/SessionMarkdown";
import { isAbortLike } from "../data/comments";
import {
  CreationApiError,
  cancelCreationSessionInput,
  fetchCreationSessionDetail,
  fetchCreationSessionInputs,
  fetchCreationStepsBefore,
  fetchCreationStepsSince,
  formatUnlockMethodLabel,
  generateInputClientRequestId,
  isCreationInputDisabledError,
  isCreationServiceUnavailable,
  isDialogueStep,
  submitCreationSessionInput,
  unlockCreationSession,
  type CreationViewMode,
  type PublicSessionCard,
  type SessionInputStatus,
  type SessionInputsPayload,
  type SyncedStep,
  type UnlockedSessionDetail,
  type UnlockedSessionPayload,
} from "../data/creation";
import {
  notifyCreationSessionUnlocked,
  subscribeCreationSessionUnlock,
} from "../data/creationUnlockSync";
import { useSession } from "../session/SessionProvider";
import "./CreationOnline.css";
import "./CreationSession.css";

const POLL_INTERVAL_MS = 15_000;
const ACTIVE_POLL_INTERVAL_MS = 3_000;
const ACTIVE_POLL_TAIL_MS = 60_000;
const MAINT_BACKOFF_STEPS_MS = [15_000, 30_000, 60_000] as const;
const MAX_REVISION_PAGES_PER_POLL = 5;
const RESEARCHER_MODEL_PREFIX = "研究员";
const RESEARCHER_MODEL_PREFIX_WITH_SEP = "研究员 · ";
const READER_MODEL_PREFIX = "阅读员";
const READER_MODEL_PREFIX_WITH_SEP = "阅读员 · ";
const LEGACY_ATTACHED_MODEL_RE = /^(Codex|Claude|mcode|agy)(?:\s*·\s*(.*))?$/i;
const CLI_TOOL_PREFIX_RE = /^(?:Codex|Claude|mcode|agy)(?:\s*·\s*|$)/i;
const SUMMARY_MAX_CHARS = 96;

export type CollapsiblePeerRole = "researcher" | "reader";

interface StashedRevisionEntry {
  generation: string;
  step: SyncedStep;
}

export function isReaderStep(step: SyncedStep): boolean {
  const model = step.modelName.trim();
  return (
    model === READER_MODEL_PREFIX ||
    model.startsWith(READER_MODEL_PREFIX_WITH_SEP)
  );
}

function isLegacyResearcherDispatchPrompt(step: SyncedStep): boolean {
  if (step.kind !== "user" || step.modelName.trim() !== "") return false;
  const cleaned = step.contentMd
    .replace(/\r\n/g, "\n")
    .replace(/<\/?USER_REQUEST>/gi, "")
    .trim();
  if (!cleaned) return false;
  if (
    /^#{1,6}\s*Review Board\s*评审请求(?:\s|$|—|-|:|：)/i.test(cleaned) &&
    /(?:^|\n)\s*(?:-\s*)?(?:board_id|snapshot_id)\s*[:：]|##\s*元数据/i.test(
      cleaned,
    )
  ) {
    return true;
  }
  if (
    /(?:只读快照|snapshot_worktree)/i.test(cleaned) &&
    /(?:当前进入讨论区|本轮原会话续评|全量快照会审|专职.{0,12}研究员|协同研究员)/.test(
      cleaned,
    )
  ) {
    return true;
  }
  return false;
}

export function isResearcherStep(step: SyncedStep, sourceTool: string): boolean {
  if (isReaderStep(step)) return false;
  const model = step.modelName.trim();
  if (model) {
    if (
      model === RESEARCHER_MODEL_PREFIX ||
      model.startsWith(RESEARCHER_MODEL_PREFIX_WITH_SEP)
    ) {
      return true;
    }
    const legacyMatch = LEGACY_ATTACHED_MODEL_RE.exec(model);
    if (legacyMatch) {
      const matchedTool = legacyMatch[1].toLowerCase();
      const primaryTool = sourceTool.trim().toLowerCase();
      if (matchedTool !== primaryTool) {
        return true;
      }
    }
    return false;
  }
  return isLegacyResearcherDispatchPrompt(step);
}

export function resolveCollapsiblePeerRole(
  step: SyncedStep,
  sourceTool: string,
): CollapsiblePeerRole | null {
  if (isReaderStep(step)) return "reader";
  if (isResearcherStep(step, sourceTool)) return "researcher";
  return null;
}

/** 剥离协议内的研究员/阅读员与具体 CLI 工具前缀，仅保留用于展示的模型标识（遵循 ADR-0002 去工具品牌化） */
export function extractPeerDisplayModel(step: SyncedStep): string {
  let raw = step.modelName.trim();
  if (
    !raw ||
    raw === RESEARCHER_MODEL_PREFIX ||
    raw === READER_MODEL_PREFIX
  ) {
    return "";
  }
  if (raw.startsWith(RESEARCHER_MODEL_PREFIX_WITH_SEP)) {
    raw = raw.slice(RESEARCHER_MODEL_PREFIX_WITH_SEP.length).trim();
  } else if (raw.startsWith(READER_MODEL_PREFIX_WITH_SEP)) {
    raw = raw.slice(READER_MODEL_PREFIX_WITH_SEP.length).trim();
  }
  raw = raw.replace(CLI_TOOL_PREFIX_RE, "").trim();
  return raw;
}

export const extractResearcherDisplayModel = extractPeerDisplayModel;

function truncateSummary(text: string, maxChars = SUMMARY_MAX_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = [...normalized];
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

function cleanInlineMarkdown(raw: string): string {
  return raw
    .replace(/<\/?USER_REQUEST>/gi, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s*/, "")
    .replace(/^>+\s*/, "")
    .replace(/^(?:[-*+]|\d+\.)\s+/, "")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function tryExtractStructuredReviewSummary(rawText: string): string | null {
  const trimmed = rawText.trim();
  let jsonCandidate = trimmed;
  if (trimmed.startsWith("```")) {
    const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
    if (!fenced) return null;
    jsonCandidate = fenced[1].trim();
  }
  if (!jsonCandidate.startsWith("{") || !jsonCandidate.endsWith("}")) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(jsonCandidate);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const verdict =
      typeof rec.verdict === "string"
        ? cleanInlineMarkdown(rec.verdict)
        : typeof rec.conclusion === "string"
          ? cleanInlineMarkdown(rec.conclusion)
          : "";
    if (!verdict) return null;
    let detail = "";
    if (Array.isArray(rec.findings) && rec.findings.length > 0) {
      const first = rec.findings[0];
      if (typeof first === "object" && first !== null && !Array.isArray(first)) {
        const fRec = first as Record<string, unknown>;
        const fid = typeof fRec.id === "string" ? fRec.id.trim() : "";
        const fTitle =
          typeof fRec.title === "string" ? cleanInlineMarkdown(fRec.title) : "";
        if (fTitle) {
          detail = fid ? `[${fid}] ${fTitle}` : fTitle;
        }
      }
    }
    if (!detail && typeof rec.snapshot_id === "string" && rec.snapshot_id.trim()) {
      detail = rec.snapshot_id.trim();
    }
    return truncateSummary(detail ? `结论：${verdict} · ${detail}` : `结论：${verdict}`);
  } catch {
    return null;
  }
}

export function extractResearcherSummary(
  step: SyncedStep,
  viewMode: CreationViewMode = "dialogue",
): string {
  const raw = step.contentMd.replace(/\r\n/g, "\n").replace(/<\/?USER_REQUEST>/gi, "");
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^[-*_]{3,}$/.test(line) && !/^(?:`{3,}|~{3,})/.test(line));

  if (lines.length === 0) {
    if (viewMode === "full") {
      if (step.toolCalls.length > 0) {
        const names = step.toolCalls
          .slice(0, 3)
          .map((tc) => tc.name)
          .join(", ");
        return truncateSummary(
          `工具调用：${names}${step.toolCalls.length > 3 ? ` 等 ${step.toolCalls.length} 项` : ""}`,
        );
      }
      const thoughtLine = step.thinkingText
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => cleanInlineMarkdown(line))
        .find(Boolean);
      if (thoughtLine) {
        return truncateSummary(`思考：${thoughtLine}`);
      }
    }
    return "（无摘要预览）";
  }

  // 按步骤类型分流：派单输入优先识别请求标题与轮次指令，避免误命中派单内嵌的输出模板
  if (step.kind === "user") {
    for (const line of lines.slice(0, 5)) {
      const reqMatch = /^(?:#{1,6}\s*)?(Review Board\s*评审请求.*)$/i.exec(line);
      if (reqMatch) {
        return truncateSummary(cleanInlineMarkdown(reqMatch[1]));
      }
    }
    for (const line of lines.slice(0, 8)) {
      if (/(?:当前进入讨论区|本轮原会话续评|全量快照会审)/.test(line)) {
        const cleaned = cleanInlineMarkdown(line);
        if (cleaned) {
          return truncateSummary(cleaned);
        }
      }
    }
  } else if (step.kind === "assistant") {
    // 1) 结构化 JSON 评审回复（如 { verdict, snapshot_id, findings }）
    const structuredSummary = tryExtractStructuredReviewSummary(raw);
    if (structuredSummary) {
      return structuredSummary;
    }

    // 2) Markdown 评审/阅读把关结论头（## 阅读结论: 通过 | 打回重写 或 ## 结论: 通过 | 请求修改 | 需人工判断）
    for (const line of lines.slice(0, 12)) {
      const verdictMatch =
        /^(?:#{1,6}\s*)?(?:\*\*)?(阅读结论|把关结论|结论)(?:\*\*)?\s*[:：]\s*(.+)$/.exec(
          line,
        );
      if (!verdictMatch) continue;
      const verdictLabel = verdictMatch[1];
      const verdict = cleanInlineMarkdown(verdictMatch[2]);
      if (!verdict) continue;
      let detail = "";
      for (const candidate of lines) {
        const findingMatch = /^(?:#{1,6}\s*)?(\[R\d+\]\s*.+)$/.exec(candidate);
        if (findingMatch) {
          detail = cleanInlineMarkdown(findingMatch[1]);
          break;
        }
      }
      if (!detail) {
        for (const candidate of lines.slice(0, 12)) {
          const snapMatch = /^(?:#{1,6}\s*)?(?:\*\*)?快照(?:\*\*)?\s*[:：]\s*(.+)$/.exec(
            candidate,
          );
          if (snapMatch) {
            detail = cleanInlineMarkdown(snapMatch[1]);
            break;
          }
        }
      }
      return truncateSummary(
        detail ? `${verdictLabel}：${verdict} · ${detail}` : `${verdictLabel}：${verdict}`,
      );
    }
  }

  // 通用首句非空文本预览
  for (const line of lines) {
    const cleaned = cleanInlineMarkdown(line);
    if (!cleaned) continue;
    if (cleaned.startsWith("元数据") && lines.length > 1) continue;
    return truncateSummary(cleaned);
  }
  return truncateSummary(cleanInlineMarkdown(lines[0])) || "（无摘要预览）";
}

function formatShortTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString();
  }
}

function formatStepRoleLabel(
  step: SyncedStep,
  options: { peerRole: CollapsiblePeerRole | null; hasPeerSteps: boolean },
): string {
  if (options.peerRole === "reader") {
    const model = extractPeerDisplayModel(step);
    switch (step.kind) {
      case "user":
        return model ? `◇ 阅读员派单 (${model})` : "◇ 阅读员派单";
      case "tool":
        return model ? `⚙ 阅读员工具 (${model})` : "⚙ 阅读员工具";
      case "system":
        return model ? `◈ 阅读员事件 (${model})` : "◈ 阅读员事件";
      case "assistant":
      default:
        return model ? `◎ 空白阅读员 (${model})` : "◎ 空白阅读员";
    }
  }
  if (options.peerRole === "researcher") {
    const model = extractPeerDisplayModel(step);
    switch (step.kind) {
      case "user":
        return model ? `◇ 研究员派单 (${model})` : "◇ 研究员派单";
      case "tool":
        return model ? `⚙ 研究员工具 (${model})` : "⚙ 研究员工具";
      case "system":
        return model ? `◈ 研究员事件 (${model})` : "◈ 研究员事件";
      case "assistant":
      default:
        return model ? `◈ 专职研究员 (${model})` : "◈ 专职研究员";
    }
  }
  switch (step.kind) {
    case "user":
      return "> 用户指令 / 课题输入";
    case "tool":
      return "⚙ 工具执行回执";
    case "system":
      return "◈ 系统事件";
    case "assistant":
    default:
      if (options.hasPeerSteps) {
        return step.modelName
          ? `◆ 顶层中枢 (${step.modelName})`
          : "◆ 顶层中枢";
      }
      return step.modelName ? `◆ Agent (${step.modelName})` : "◆ Agent 回复";
  }
}

function resolveUrlViewMode(sp: URLSearchParams): CreationViewMode {
  return sp.get("view") === "full" ? "full" : "dialogue";
}

function StepCard({
  step,
  viewMode,
  peerRole,
  hasPeerSteps,
  peerExpanded,
  onTogglePeer,
}: {
  step: SyncedStep;
  viewMode: CreationViewMode;
  peerRole: CollapsiblePeerRole | null;
  hasPeerSteps: boolean;
  peerExpanded: boolean;
  onTogglePeer: (stepIndex: number, role: CollapsiblePeerRole) => void;
}) {
  const [thoughtOpen, setThoughtOpen] = useState(false);
  const [toolOutputOpen, setToolOutputOpen] = useState(step.kind !== "tool");

  const isFullMode = viewMode === "full";
  const hasThought = isFullMode && Boolean(step.thinkingText.trim());
  const hasTools = isFullMode && step.toolCalls.length > 0;
  const hasContent = Boolean(step.contentMd.trim());
  const totalTokens = step.inputTokens + step.outputTokens;
  const rightMetaText = isFullMode
    ? `#${step.stepIndex}${
        step.createdAtSource ? ` · ${formatShortTime(step.createdAtSource)}` : ""
      }${
        totalTokens > 0
          ? ` · in ${step.inputTokens.toLocaleString()} / out ${step.outputTokens.toLocaleString()}`
          : ""
      }`
    : step.createdAtSource
      ? formatShortTime(step.createdAtSource)
      : "";

  const roleLabel = formatStepRoleLabel(step, {
    peerRole,
    hasPeerSteps,
  });

  const bodyNodes = (
    <>
      {hasThought && (
        <div className="creation-fold">
          <button
            type="button"
            className="creation-fold-btn"
            aria-expanded={thoughtOpen}
            onClick={() => setThoughtOpen((prev) => !prev)}
          >
            <span aria-hidden="true">{thoughtOpen ? "▾" : "▸"}</span>
            <span>Thought（推理思考过程，点击{thoughtOpen ? "收起" : "展开"}）</span>
          </button>
          {thoughtOpen && (
            <div className="creation-fold-body" data-testid={`step-thought-${step.stepIndex}`}>
              <SessionMarkdown content={step.thinkingText} />
            </div>
          )}
        </div>
      )}

      {hasTools && (
        <div className="creation-toolcalls" aria-label="工具调用列表">
          {step.toolCalls.map((tc, idx) => (
            <div key={`${tc.name}-${idx}`} className="creation-toolcall-item">
              <div className="creation-toolcall-head">
                <span>∟ {tc.name}</span>
                <span>{tc.status}</span>
              </div>
              {tc.summary && (
                <div className="creation-toolcall-summary">{tc.summary}</div>
              )}
            </div>
          ))}
        </div>
      )}

      {hasContent &&
        (step.kind === "tool" ? (
          <div className="creation-fold">
            <button
              type="button"
              className="creation-fold-btn"
              aria-expanded={toolOutputOpen}
              onClick={() => setToolOutputOpen((prev) => !prev)}
            >
              <span aria-hidden="true">{toolOutputOpen ? "▾" : "▸"}</span>
              <span>工具输出详情（{toolOutputOpen ? "点击收起" : "点击展开"}）</span>
            </button>
            {toolOutputOpen && (
              <div className="creation-fold-body">
                <SessionMarkdown content={step.contentMd} />
              </div>
            )}
          </div>
        ) : (
          <SessionMarkdown content={step.contentMd} />
        ))}
    </>
  );

  if (peerRole !== null) {
    const peerBaseClass = `creation-step--${peerRole}`;
    const peerVariant =
      step.kind === "user"
        ? `${peerBaseClass}-input`
        : step.kind === "assistant"
          ? `${peerBaseClass}-output`
          : `${peerBaseClass}-meta`;
    const summaryText = extractResearcherSummary(step, viewMode);
    const bodyId = `creation-${peerRole}-body-${step.stepIndex}`;

    return (
      <article
        className={`creation-step ${peerBaseClass} ${peerVariant}${
          isFullMode ? " creation-step--full" : ""
        }${peerExpanded ? " is-expanded" : " is-collapsed"}${
          step.status === "error" ? " creation-step--error" : ""
        }`}
        data-testid={`creation-step-${step.stepIndex}`}
        data-step-index={step.stepIndex}
        data-step-role={peerRole}
      >
        <button
          type="button"
          className="creation-step-toggle-btn"
          aria-expanded={peerExpanded}
          aria-controls={bodyId}
          data-testid={`creation-${peerRole}-toggle-${step.stepIndex}`}
          onClick={() => onTogglePeer(step.stepIndex, peerRole)}
        >
          <span className="creation-step-toggle-lead">
            <span className="creation-step-toggle-chevron" aria-hidden="true">
              {peerExpanded ? "▾" : "▸"}
            </span>
            <span className="creation-step-toggle-role">{roleLabel}</span>
            {step.status === "running" && (
              <span className="creation-step-running-tag">生成中</span>
            )}
            {step.status === "error" && (
              <span className="creation-step-error-tag">异常</span>
            )}
          </span>
          {!peerExpanded && (
            <span className="creation-step-summary">{summaryText}</span>
          )}
          <span className="creation-step-toggle-meta">
            {rightMetaText && <span>{rightMetaText}</span>}
            <span className="creation-step-toggle-hint">
              {peerExpanded ? "收起" : "展开"}
            </span>
          </span>
        </button>

        {peerExpanded && (
          <div
            id={bodyId}
            className="creation-step-researcher-body"
            data-testid={`creation-${peerRole}-body-${step.stepIndex}`}
          >
            {bodyNodes}
          </div>
        )}
      </article>
    );
  }

  const isHubAssistant = hasPeerSteps && step.kind === "assistant";
  const stepRoleAttr =
    step.kind === "user"
      ? "user"
      : isHubAssistant
        ? "hub"
        : step.kind;

  return (
    <article
      className={`creation-step creation-step--${step.kind}${
        isHubAssistant ? " creation-step--hub" : ""
      }${step.status === "error" ? " creation-step--error" : ""}`}
      data-testid={`creation-step-${step.stepIndex}`}
      data-step-index={step.stepIndex}
      data-step-role={stepRoleAttr}
    >
      <header className="creation-step-meta">
        <span className="creation-step-role">
          <span>{roleLabel}</span>
          {step.status === "running" && (
            <span className="creation-step-running-tag">生成中</span>
          )}
          {step.status === "error" && (
            <span className="creation-step-error-tag">异常</span>
          )}
        </span>
        {rightMetaText && <span>{rightMetaText}</span>}
      </header>
      {bodyNodes}
    </article>
  );
}

export default function CreationSession() {
  const isPresent = useIsPresent();
  const { slug = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlViewMode = resolveUrlViewMode(searchParams);
  const { status: sessionStatus, session: viewerSession, refresh: refreshViewerSession } =
    useSession();
  const viewerUserId = viewerSession?.user?.id ?? null;
  const { showToast } = useToast();

  const [loadingInitial, setLoadingInitial] = useState(true);
  const [serviceUnavailable, setServiceUnavailable] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [lockedCard, setLockedCard] = useState<PublicSessionCard | null>(null);
  const [unlockedSession, setUnlockedSession] = useState<UnlockedSessionDetail | null>(
    null,
  );
  const [stepsByIndex, setStepsByIndex] = useState<Map<number, SyncedStep>>(
    () => new Map(),
  );
  const [windowStartStepIndex, setWindowStartStepIndex] = useState<number | null>(null);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [nextBeforeStepIndex, setNextBeforeStepIndex] = useState<number | null>(null);
  const [loadingHistoryMode, setLoadingHistoryMode] = useState<"page" | "all" | null>(
    null,
  );

  const [passcodeInput, setPasscodeInput] = useState("");
  const [passcodeFieldError, setPasscodeFieldError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const [inputsPayload, setInputsPayload] = useState<SessionInputsPayload | null>(null);
  const [inputsQueueError, setInputsQueueError] = useState<string | null>(null);
  const [inputSubmitError, setInputSubmitError] = useState<string | null>(null);
  const [submittingInput, setSubmittingInput] = useState(false);
  const [cancellingInputId, setCancellingInputId] = useState<string | null>(null);
  const [inputRuntimeDisabledOverride, setInputRuntimeDisabledOverride] = useState(false);
  const [upgradingWriteScope, setUpgradingWriteScope] = useState(false);
  const [upgradeFieldError, setUpgradeFieldError] = useState<string | null>(null);
  const [tasksOpen, setTasksOpen] = useState(true);
  const [autoFollow, setAutoFollow] = useState(true);
  const [peerDefaultOpen, setPeerDefaultOpen] = useState<
    Record<CollapsiblePeerRole, boolean>
  >({
    researcher: false,
    reader: false,
  });
  const [peerOpenOverrides, setPeerOpenOverrides] = useState<
    ReadonlyMap<number, boolean>
  >(() => new Map());
  const [initialScrollSeq, setInitialScrollSeq] = useState(0);
  const [liveAppendSeq, setLiveAppendSeq] = useState(0);
  const [viewMode, setViewMode] = useState<CreationViewMode>(urlViewMode);
  const viewModeRef = useRef<CreationViewMode>(viewMode);
  viewModeRef.current = viewMode;

  const mountedRef = useRef(true);
  const syncSenderIdRef = useRef(
    `session-${Math.random().toString(36).slice(2, 10)}`,
  );
  const requestEpochRef = useRef(0);
  const activeCtrlRef = useRef<AbortController | null>(null);
  const pollCtrlRef = useRef<AbortController | null>(null);
  const unlockCtrlRef = useRef<AbortController | null>(null);
  const probeCtrlRef = useRef<AbortController | null>(null);
  const inputsPollCtrlRef = useRef<AbortController | null>(null);
  const inputSubmitCtrlRef = useRef<AbortController | null>(null);
  const inputCancelCtrlRef = useRef<AbortController | null>(null);
  const writeUpgradeCtrlRef = useRef<AbortController | null>(null);
  const pendingUnlockSyncRef = useRef(false);
  const pendingDeferredPollRef = useRef(false);
  const runLockedUnlockProbeRef = useRef<(() => void) | null>(null);
  const pollInFlightRef = useRef(false);
  const pollSeqRef = useRef(0);
  const pollTimerRef = useRef<number | null>(null);
  const pollTimerDelayRef = useRef<number>(POLL_INTERVAL_MS);
  const inputsPollInFlightRef = useRef(false);
  const inputsPollSeqRef = useRef(0);
  const pendingDeferredInputsPollRef = useRef(false);
  const inputsPollTimerRef = useRef<number | null>(null);
  const activePollUntilRef = useRef<number>(0);
  const hasActiveRemoteInputsRef = useRef<boolean>(false);
  const prevInputStatusByIdRef = useRef<Map<string, SessionInputStatus>>(new Map());
  const pendingClientRequestRef = useRef<{ content: string; id: string } | null>(null);
  const maintTimerRef = useRef<number | null>(null);
  const maintAttemptRef = useRef(0);
  const serviceUnavailableRef = useRef(false);
  const autoFollowRef = useRef(true);
  autoFollowRef.current = autoFollow;
  const manualOffAtBottomRef = useRef(false);
  const programmaticScrollLockUntilRef = useRef(0);
  const lastScrollYRef = useRef(0);
  const initialSettleActiveRef = useRef(false);

  const loadedGenerationRef = useRef<string | null>(null);
  const lastRevisionRef = useRef<number>(0);
  const windowStartRef = useRef<number | null>(null);
  const hasMoreHistoryRef = useRef<boolean>(false);
  const nextBeforeRef = useRef<number | null>(null);
  const knownVisibleIndicesRef = useRef<Set<number>>(new Set());
  const preWindowRevisionsRef = useRef<Map<number, StashedRevisionEntry>>(new Map());
  const streamEndRef = useRef<HTMLDivElement | null>(null);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const clearInputsPollTimer = useCallback(() => {
    if (inputsPollTimerRef.current !== null) {
      window.clearTimeout(inputsPollTimerRef.current);
      inputsPollTimerRef.current = null;
    }
  }, []);

  const clearMaintTimer = useCallback(() => {
    if (maintTimerRef.current !== null) {
      window.clearTimeout(maintTimerRef.current);
      maintTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearPollTimer();
    clearInputsPollTimer();
    clearMaintTimer();
  }, [clearPollTimer, clearInputsPollTimer, clearMaintTimer]);

  const getPollIntervalMs = useCallback(() => {
    if (
      hasActiveRemoteInputsRef.current ||
      Date.now() < activePollUntilRef.current
    ) {
      return ACTIVE_POLL_INTERVAL_MS;
    }
    return POLL_INTERVAL_MS;
  }, []);

  /**
   * 统一彻底清场：在 403 / 404 / 503 / resyncRequired (generation 变更) /
   * 登录态 userId 变化 / 路由 slug 切换 六类场景统一调用，中止所有在途请求与单飞轮询链。
   */
  const resetLoadedSessionView = useCallback(() => {
    requestEpochRef.current += 1;
    activeCtrlRef.current?.abort();
    activeCtrlRef.current = null;
    pollCtrlRef.current?.abort();
    pollCtrlRef.current = null;
    unlockCtrlRef.current?.abort();
    unlockCtrlRef.current = null;
    probeCtrlRef.current?.abort();
    probeCtrlRef.current = null;
    inputsPollCtrlRef.current?.abort();
    inputsPollCtrlRef.current = null;
    inputSubmitCtrlRef.current?.abort();
    inputSubmitCtrlRef.current = null;
    inputCancelCtrlRef.current?.abort();
    inputCancelCtrlRef.current = null;
    writeUpgradeCtrlRef.current?.abort();
    writeUpgradeCtrlRef.current = null;
    pendingUnlockSyncRef.current = false;
    pendingDeferredPollRef.current = false;
    pendingDeferredInputsPollRef.current = false;
    pollInFlightRef.current = false;
    pollSeqRef.current += 1;
    inputsPollInFlightRef.current = false;
    inputsPollSeqRef.current += 1;
    activePollUntilRef.current = 0;
    hasActiveRemoteInputsRef.current = false;
    prevInputStatusByIdRef.current.clear();
    pendingClientRequestRef.current = null;
    clearTimers();

    preWindowRevisionsRef.current.clear();
    knownVisibleIndicesRef.current.clear();
    loadedGenerationRef.current = null;
    lastRevisionRef.current = 0;
    windowStartRef.current = null;
    hasMoreHistoryRef.current = false;
    nextBeforeRef.current = null;

    setUnlockedSession(null);
    setInputsPayload(null);
    setInputsQueueError(null);
    setInputSubmitError(null);
    setSubmittingInput(false);
    setCancellingInputId(null);
    setInputRuntimeDisabledOverride(false);
    setUpgradingWriteScope(false);
    setUpgradeFieldError(null);
    setStepsByIndex(new Map());
    setWindowStartStepIndex(null);
    setHasMoreHistory(false);
    setNextBeforeStepIndex(null);
    setLoadingHistoryMode(null);
    setUnlocking(false);
    setPeerDefaultOpen({ researcher: false, reader: false });
    setPeerOpenOverrides(new Map());
  }, [clearTimers]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      lastFetchedContextRef.current = null;
      activeCtrlRef.current?.abort();
      pollCtrlRef.current?.abort();
      unlockCtrlRef.current?.abort();
      probeCtrlRef.current?.abort();
      inputsPollCtrlRef.current?.abort();
      inputSubmitCtrlRef.current?.abort();
      inputCancelCtrlRef.current?.abort();
      writeUpgradeCtrlRef.current?.abort();
      clearTimers();
    };
  }, [clearTimers]);

  const applyUnlockedPayload = useCallback(
    (payload: UnlockedSessionPayload) => {
      clearTimers();
      probeCtrlRef.current?.abort();
      probeCtrlRef.current = null;
      pendingUnlockSyncRef.current = false;
      maintAttemptRef.current = 0;
      serviceUnavailableRef.current = false;
      preWindowRevisionsRef.current.clear();

      const gen = payload.pagination.generation || payload.session.generation;
      const rev = payload.pagination.currentRevision;
      const nextMap = new Map<number, SyncedStep>();
      const nextKnown = new Set<number>();
      const initialSteps =
        viewModeRef.current === "dialogue"
          ? payload.steps.filter((s) => isDialogueStep(s))
          : payload.steps;
      for (const s of initialSteps) {
        nextMap.set(s.stepIndex, s);
        nextKnown.add(s.stepIndex);
      }
      const sortedIndices = [...nextMap.keys()].sort((a, b) => a - b);
      const nextHasMore = Boolean(payload.pagination.hasMoreHistory);
      const nextWinStart =
        nextHasMore && sortedIndices.length > 0 ? sortedIndices[0] : 0;
      const nextBefore =
        nextHasMore && payload.pagination.nextBeforeStepIndex !== null
          ? payload.pagination.nextBeforeStepIndex
          : nextHasMore && sortedIndices.length > 0
            ? sortedIndices[0]
            : null;

      knownVisibleIndicesRef.current = nextKnown;
      loadedGenerationRef.current = gen;
      lastRevisionRef.current = rev;
      windowStartRef.current = nextWinStart;
      hasMoreHistoryRef.current = nextHasMore;
      nextBeforeRef.current = nextBefore;

      setServiceUnavailable(false);
      setNotFound(false);
      setLoadError(null);
      setLockedCard(null);
      setPasscodeInput("");
      setPasscodeFieldError(null);
      setInputRuntimeDisabledOverride(!payload.session.inputRuntimeEnabled);
      setUpgradeFieldError(null);
      setUnlockedSession(payload.session);
      setStepsByIndex(nextMap);
      manualOffAtBottomRef.current = false;
      autoFollowRef.current = true;
      setAutoFollow(true);
      setWindowStartStepIndex(nextWinStart);
      setHasMoreHistory(nextHasMore);
      setNextBeforeStepIndex(nextBefore);
      setInitialScrollSeq((n) => n + 1);
    },
    [clearTimers],
  );

  const loadInitialDetailRef = useRef<
    ((fromProbe?: boolean, modeOverride?: CreationViewMode) => Promise<void>) | null
  >(null);

  const scheduleMaintenanceProbe = useCallback(
    (expectedEpoch: number) => {
      clearMaintTimer();
      const delay =
        MAINT_BACKOFF_STEPS_MS[
          Math.min(maintAttemptRef.current, MAINT_BACKOFF_STEPS_MS.length - 1)
        ];
      maintAttemptRef.current += 1;
      maintTimerRef.current = window.setTimeout(() => {
        maintTimerRef.current = null;
        if (!mountedRef.current || expectedEpoch !== requestEpochRef.current) return;
        void loadInitialDetailRef.current?.(true);
      }, delay);
    },
    [clearMaintTimer],
  );

  const enterServiceUnavailable = useCallback(() => {
    resetLoadedSessionView();
    const epoch = requestEpochRef.current;
    serviceUnavailableRef.current = true;
    setLockedCard(null);
    setNotFound(false);
    setLoadError(null);
    setServiceUnavailable(true);
    scheduleMaintenanceProbe(epoch);
  }, [resetLoadedSessionView, scheduleMaintenanceProbe]);

  const loadInitialDetail = useCallback(
    async (fromProbe = false, modeOverride?: CreationViewMode) => {
      const targetMode = modeOverride ?? viewModeRef.current;
      if (!slug) {
        resetLoadedSessionView();
        serviceUnavailableRef.current = false;
        setServiceUnavailable(false);
        setLockedCard(null);
        setNotFound(true);
        setLoadingInitial(false);
        return;
      }

      resetLoadedSessionView();
      const epoch = requestEpochRef.current;
      const ctrl = new AbortController();
      activeCtrlRef.current = ctrl;

      if (!fromProbe) {
        setLoadingInitial(true);
      }
      setLoadError(null);

      try {
        const detail = await fetchCreationSessionDetail(slug, {
          mode: targetMode,
          signal: ctrl.signal,
        });
        if (!mountedRef.current || ctrl.signal.aborted || epoch !== requestEpochRef.current) {
          return;
        }
        maintAttemptRef.current = 0;
        serviceUnavailableRef.current = false;
        setServiceUnavailable(false);
        setNotFound(false);

        if (!detail.unlocked) {
          setLockedCard(detail.session);
          return;
        }
        applyUnlockedPayload({
          session: detail.session,
          steps: detail.steps,
          pagination: detail.pagination,
        });
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          isAbortLike(err, ctrl.signal) ||
          epoch !== requestEpochRef.current
        ) {
          return;
        }
        if (err instanceof CreationApiError && err.status === 404) {
          resetLoadedSessionView();
          serviceUnavailableRef.current = false;
          setLockedCard(null);
          setServiceUnavailable(false);
          setNotFound(true);
          return;
        }
        if (
          isCreationServiceUnavailable(err) ||
          fromProbe ||
          serviceUnavailableRef.current
        ) {
          enterServiceUnavailable();
          return;
        }
        setLoadError(
          err instanceof CreationApiError
            ? err.message
            : "加载研究会话详情失败，请稍后重试。",
        );
      } finally {
        if (mountedRef.current && activeCtrlRef.current === ctrl) {
          activeCtrlRef.current = null;
          setLoadingInitial(false);
        } else if (mountedRef.current && epoch === requestEpochRef.current) {
          setLoadingInitial(false);
        }
        if (
          mountedRef.current &&
          epoch === requestEpochRef.current &&
          pendingUnlockSyncRef.current &&
          loadedGenerationRef.current === null
        ) {
          pendingUnlockSyncRef.current = false;
          runLockedUnlockProbeRef.current?.();
        }
      }
    },
    [slug, resetLoadedSessionView, applyUnlockedPayload, enterServiceUnavailable],
  );

  loadInitialDetailRef.current = loadInitialDetail;

  // 监听 slug、登录账号 viewerUserId 与视图模式 urlViewMode 切换，清场并重拉首屏
  const lastFetchedContextRef = useRef<{
    slug: string;
    userId: number | null;
    mode: CreationViewMode;
  } | null>(null);
  useEffect(() => {
    if (sessionStatus === "loading") return;
    const prev = lastFetchedContextRef.current;
    if (
      prev &&
      prev.slug === slug &&
      prev.userId === viewerUserId &&
      prev.mode === urlViewMode
    ) {
      return;
    }
    lastFetchedContextRef.current = { slug, userId: viewerUserId, mode: urlViewMode };
    viewModeRef.current = urlViewMode;
    setViewMode(urlViewMode);
    serviceUnavailableRef.current = false;
    maintAttemptRef.current = 0;
    setServiceUnavailable(false);
    if (!prev || prev.slug !== slug || prev.userId !== viewerUserId) {
      setPasscodeInput("");
      setPasscodeFieldError(null);
    }
    void loadInitialDetail(false, urlViewMode);
  }, [slug, sessionStatus, viewerUserId, urlViewMode, loadInitialDetail]);

  const runLockedUnlockProbe = useCallback(() => {
    if (
      !mountedRef.current ||
      !slug ||
      loadedGenerationRef.current !== null ||
      serviceUnavailableRef.current
    ) {
      return;
    }
    probeCtrlRef.current?.abort();
    const epoch = requestEpochRef.current;
    const ctrl = new AbortController();
    probeCtrlRef.current = ctrl;
    void fetchCreationSessionDetail(slug, {
      mode: viewModeRef.current,
      signal: ctrl.signal,
    })
      .then((detail) => {
        if (
          !mountedRef.current ||
          ctrl.signal.aborted ||
          epoch !== requestEpochRef.current
        ) {
          return;
        }
        if (!detail.unlocked) {
          setLockedCard(detail.session);
          return;
        }
        setPasscodeInput("");
        setPasscodeFieldError(null);
        applyUnlockedPayload({
          session: detail.session,
          steps: detail.steps,
          pagination: detail.pagination,
        });
      })
      .catch((err: unknown) => {
        if (
          !mountedRef.current ||
          isAbortLike(err, ctrl.signal) ||
          epoch !== requestEpochRef.current
        ) {
          return;
        }
        if (err instanceof CreationApiError && err.status === 404) {
          resetLoadedSessionView();
          setLockedCard(null);
          setNotFound(true);
          return;
        }
        if (isCreationServiceUnavailable(err)) {
          enterServiceUnavailable();
        }
      })
      .finally(() => {
        if (probeCtrlRef.current === ctrl) {
          probeCtrlRef.current = null;
        }
      });
  }, [
    slug,
    applyUnlockedPayload,
    enterServiceUnavailable,
    resetLoadedSessionView,
  ]);
  runLockedUnlockProbeRef.current = runLockedUnlockProbe;

  const isLockedSessionView =
    Boolean(slug) &&
    unlockedSession === null &&
    !serviceUnavailable &&
    !notFound;

  const canMountComposer = Boolean(
    unlockedSession &&
      unlockedSession.slug === slug &&
      !serviceUnavailable &&
      unlockedSession.inputEnabled &&
      unlockedSession.requiresPasscode &&
      unlockedSession.accessScope === "write",
  );

  const canShowWriteUpgrade = Boolean(
    unlockedSession &&
      unlockedSession.slug === slug &&
      !serviceUnavailable &&
      unlockedSession.inputEnabled &&
      unlockedSession.requiresPasscode &&
      unlockedSession.accessScope !== "write",
  );

  const shouldSubscribeUnlockSync = isLockedSessionView || canShowWriteUpgrade;

  useEffect(() => {
    if (!shouldSubscribeUnlockSync || !slug) return;
    return subscribeCreationSessionUnlock(
      slug,
      (reason) => {
        if (!mountedRef.current) return;
        if (loadedGenerationRef.current === null) {
          if (reason === "unlock_broadcast") {
            if (
              activeCtrlRef.current !== null ||
              unlockCtrlRef.current !== null
            ) {
              pendingUnlockSyncRef.current = true;
              return;
            }
            pendingUnlockSyncRef.current = false;
            runLockedUnlockProbe();
            return;
          }
          if (
            activeCtrlRef.current !== null ||
            unlockCtrlRef.current !== null ||
            probeCtrlRef.current !== null
          ) {
            return;
          }
          runLockedUnlockProbe();
          return;
        }
        // 已解锁只读态收到同源跨标签升级广播或焦点返回：原地增量拉取刷新权限，绝不清场
        if (pollInFlightRef.current) {
          pendingDeferredPollRef.current = true;
          return;
        }
        void runIncrementalPollRef.current?.();
      },
      { ignoreSenderId: syncSenderIdRef.current },
    );
  }, [shouldSubscribeUnlockSync, slug, runLockedUnlockProbe]);

  const handleToggleViewMode = useCallback(() => {
    const nextMode: CreationViewMode =
      viewModeRef.current === "dialogue" ? "full" : "dialogue";
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (nextMode === "full") {
          next.set("view", "full");
        } else {
          next.delete("view");
        }
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);

  // 页面标题同步
  const activeTitle = unlockedSession?.title || lockedCard?.title || slug;
  useEffect(() => {
    document.title = activeTitle
      ? `王景宏 · 研究创作 · ${activeTitle}`
      : "王景宏 · 研究创作 · 实时同步";
  }, [activeTitle]);

  // 单飞自适应串行增量轮询（空闲 15s / 远程输入活跃与 60s 尾流 3s）：绝不产生孤儿并行定时器链
  const runIncrementalPollRef = useRef<(() => Promise<void>) | null>(null);
  const runInputsPollRef = useRef<((options?: { force?: boolean }) => Promise<void>) | null>(null);

  const requestImmediateIncrementalPoll = useCallback(() => {
    if (pollInFlightRef.current) {
      pendingDeferredPollRef.current = true;
      return;
    }
    void runIncrementalPollRef.current?.();
  }, []);

  const requestImmediateInputsPoll = useCallback((options?: { force?: boolean }) => {
    if (options?.force) {
      void runInputsPollRef.current?.({ force: true });
      return;
    }
    if (inputsPollInFlightRef.current) {
      pendingDeferredInputsPollRef.current = true;
      return;
    }
    void runInputsPollRef.current?.();
  }, []);

  const scheduleNextPoll = useCallback(
    (expectedEpoch: number, expectedGen: string) => {
      clearPollTimer();
      if (
        !mountedRef.current ||
        expectedEpoch !== requestEpochRef.current ||
        loadedGenerationRef.current !== expectedGen
      ) {
        return;
      }
      const delay = getPollIntervalMs();
      pollTimerDelayRef.current = delay;
      pollTimerRef.current = window.setTimeout(() => {
        pollTimerRef.current = null;
        if (
          !mountedRef.current ||
          expectedEpoch !== requestEpochRef.current ||
          loadedGenerationRef.current !== expectedGen
        ) {
          return;
        }
        if (document.visibilityState === "hidden") {
          scheduleNextPoll(expectedEpoch, expectedGen);
          return;
        }
        void runIncrementalPollRef.current?.();
      }, delay);
    },
    [clearPollTimer, getPollIntervalMs],
  );

  const runIncrementalPoll = useCallback(async () => {
    const gen = loadedGenerationRef.current;
    if (!slug || !gen || !mountedRef.current) return;
    if (pollInFlightRef.current) return;

    clearPollTimer();
    const epoch = requestEpochRef.current;
    const pollSeq = pollSeqRef.current + 1;
    pollSeqRef.current = pollSeq;
    const ctrl = new AbortController();
    pollCtrlRef.current = ctrl;
    pollInFlightRef.current = true;
    let shouldRerunForUpgrade = false;

    try {
      let pagesFetched = 0;
      let shouldContinue = true;
      let appendedNewStep = false;

      const activeMode = viewModeRef.current;
      while (shouldContinue && pagesFetched < MAX_REVISION_PAGES_PER_POLL) {
        const res = await fetchCreationStepsSince(
          slug,
          {
            generation: gen,
            sinceRevision: lastRevisionRef.current,
            mode: activeMode,
          },
          ctrl.signal,
        );
        if (
          !mountedRef.current ||
          ctrl.signal.aborted ||
          epoch !== requestEpochRef.current ||
          loadedGenerationRef.current !== gen ||
          pollSeq !== pollSeqRef.current
        ) {
          return;
        }

        if (
          res.resyncRequired ||
          (res.session.generation && res.session.generation !== gen)
        ) {
          resetLoadedSessionView();
          void loadInitialDetail(false);
          return;
        }

        setUnlockedSession(res.session);
        setInputRuntimeDisabledOverride(!res.session.inputRuntimeEnabled);

        const modeFilteredSteps =
          activeMode === "dialogue"
            ? res.steps.filter((s) => isDialogueStep(s))
            : res.steps;
        if (modeFilteredSteps.length > 0) {
          const visibleIncoming: SyncedStep[] = [];
          for (const step of modeFilteredSteps) {
            if (
              hasMoreHistoryRef.current &&
              windowStartRef.current !== null &&
              step.stepIndex < windowStartRef.current
            ) {
              const existingStash = preWindowRevisionsRef.current.get(step.stepIndex);
              if (
                !existingStash ||
                existingStash.generation !== gen ||
                step.revision > existingStash.step.revision
              ) {
                preWindowRevisionsRef.current.set(step.stepIndex, {
                  generation: gen,
                  step,
                });
              }
            } else {
              if (!knownVisibleIndicesRef.current.has(step.stepIndex)) {
                knownVisibleIndicesRef.current.add(step.stepIndex);
                appendedNewStep = true;
              }
              visibleIncoming.push(step);
            }
          }

          if (visibleIncoming.length > 0) {
            setStepsByIndex((prevMap) => {
              let changed = false;
              const nextMap = new Map(prevMap);
              for (const step of visibleIncoming) {
                const prevStep = nextMap.get(step.stepIndex);
                if (!prevStep || step.revision > prevStep.revision) {
                  nextMap.set(step.stepIndex, step);
                  changed = true;
                }
              }
              return changed ? nextMap : prevMap;
            });
          }
        }

        lastRevisionRef.current = res.pagination.nextRevision;
        pagesFetched += 1;
        shouldContinue = res.pagination.hasMoreRevisions;
      }

      if (appendedNewStep && autoFollowRef.current) {
        setLiveAppendSeq((n) => n + 1);
      }
    } catch (err: unknown) {
      if (
        !mountedRef.current ||
        isAbortLike(err, ctrl.signal) ||
        epoch !== requestEpochRef.current ||
        loadedGenerationRef.current !== gen ||
        pollSeq !== pollSeqRef.current
      ) {
        return;
      }
      if (isCreationServiceUnavailable(err)) {
        enterServiceUnavailable();
        return;
      }
      if (err instanceof CreationApiError && (err.status === 403 || err.status === 404)) {
        resetLoadedSessionView();
        void loadInitialDetail(false);
        return;
      }
    } finally {
      if (pollCtrlRef.current === ctrl) {
        pollCtrlRef.current = null;
        pollInFlightRef.current = false;
        shouldRerunForUpgrade =
          pendingDeferredPollRef.current &&
          mountedRef.current &&
          epoch === requestEpochRef.current &&
          loadedGenerationRef.current === gen &&
          pollSeq === pollSeqRef.current &&
          !ctrl.signal.aborted;
        if (shouldRerunForUpgrade) {
          pendingDeferredPollRef.current = false;
        }
      }
    }

    if (shouldRerunForUpgrade) {
      void runIncrementalPollRef.current?.();
      return;
    }

    if (pollSeq === pollSeqRef.current) {
      scheduleNextPoll(epoch, gen);
    }
  }, [
    slug,
    clearPollTimer,
    enterServiceUnavailable,
    loadInitialDetail,
    resetLoadedSessionView,
    scheduleNextPoll,
  ]);

  runIncrementalPollRef.current = runIncrementalPoll;

  const scheduleNextInputsPoll = useCallback(
    (expectedEpoch: number, expectedGen: string) => {
      clearInputsPollTimer();
      if (
        !mountedRef.current ||
        expectedEpoch !== requestEpochRef.current ||
        loadedGenerationRef.current !== expectedGen
      ) {
        return;
      }
      const delay = getPollIntervalMs();
      inputsPollTimerRef.current = window.setTimeout(() => {
        inputsPollTimerRef.current = null;
        if (
          !mountedRef.current ||
          expectedEpoch !== requestEpochRef.current ||
          loadedGenerationRef.current !== expectedGen
        ) {
          return;
        }
        if (document.visibilityState === "hidden") {
          scheduleNextInputsPoll(expectedEpoch, expectedGen);
          return;
        }
        void runInputsPollRef.current?.();
      }, delay);
    },
    [clearInputsPollTimer, getPollIntervalMs],
  );

  const runInputsPoll = useCallback(
    async (options?: { force?: boolean }) => {
      const gen = loadedGenerationRef.current;
      if (!slug || !gen || !mountedRef.current || !canMountComposer) return;
      if (options?.force) {
        inputsPollSeqRef.current += 1;
        inputsPollCtrlRef.current?.abort();
        inputsPollCtrlRef.current = null;
        inputsPollInFlightRef.current = false;
        pendingDeferredInputsPollRef.current = false;
      } else if (inputsPollInFlightRef.current) {
        return;
      }

      clearInputsPollTimer();
      const epoch = requestEpochRef.current;
      const pollSeq = inputsPollSeqRef.current + 1;
      inputsPollSeqRef.current = pollSeq;
      const ctrl = new AbortController();
      inputsPollCtrlRef.current = ctrl;
      inputsPollInFlightRef.current = true;
      let keepScheduling = true;
      let shouldRerunDeferred = false;

      try {
        const payload = await fetchCreationSessionInputs(slug, ctrl.signal);
        if (
          !mountedRef.current ||
          ctrl.signal.aborted ||
          epoch !== requestEpochRef.current ||
          loadedGenerationRef.current !== gen ||
          pollSeq !== inputsPollSeqRef.current
        ) {
          keepScheduling = false;
          return;
        }

        if (payload.generation && payload.generation !== gen) {
          requestImmediateIncrementalPoll();
          return;
        }

        const prevStatuses = prevInputStatusByIdRef.current;
        let statusTransitioned = false;
        const nextStatuses = new Map<string, SessionInputStatus>();
        for (const item of payload.inputs) {
          nextStatuses.set(item.inputId, item.status);
          const prevStatus = prevStatuses.get(item.inputId);
          if (prevStatus !== undefined && prevStatus !== item.status) {
            statusTransitioned = true;
          }
        }
        prevInputStatusByIdRef.current = nextStatuses;

        const wasActive = hasActiveRemoteInputsRef.current;
        const isNowActive = payload.inputs.some(
          (item) =>
            item.status === "queued" ||
            item.status === "claimed" ||
            item.status === "running",
        );
        hasActiveRemoteInputsRef.current = isNowActive;
        if ((wasActive && !isNowActive) || statusTransitioned) {
          activePollUntilRef.current = Date.now() + ACTIVE_POLL_TAIL_MS;
        }

        setInputsPayload(payload);
        setInputsQueueError(null);
        setInputRuntimeDisabledOverride(!payload.inputRuntimeEnabled);
        setUnlockedSession((prev) => {
          if (!prev) return prev;
          if (
            prev.inputEnabled === payload.inputEnabled &&
            prev.inputRuntimeEnabled === payload.inputRuntimeEnabled &&
            prev.inputDaemonReady === payload.inputDaemonReady &&
            prev.inputDaemonBusy === payload.inputDaemonBusy
          ) {
            return prev;
          }
          return {
            ...prev,
            inputEnabled: payload.inputEnabled,
            inputRuntimeEnabled: payload.inputRuntimeEnabled,
            inputDaemonReady: payload.inputDaemonReady,
            inputDaemonBusy: payload.inputDaemonBusy,
            canInput:
              prev.accessScope === "write" &&
              payload.inputEnabled &&
              payload.inputRuntimeEnabled &&
              prev.requiresPasscode,
          };
        });

        if (statusTransitioned) {
          requestImmediateIncrementalPoll();
        } else if (
          isNowActive &&
          !pollInFlightRef.current &&
          pollTimerDelayRef.current > ACTIVE_POLL_INTERVAL_MS
        ) {
          scheduleNextPoll(epoch, gen);
        }
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          isAbortLike(err, ctrl.signal) ||
          epoch !== requestEpochRef.current ||
          pollSeq !== inputsPollSeqRef.current
        ) {
          keepScheduling = false;
          return;
        }
        // /inputs/ 错误与 /steps/ 彻底隔离：绝不触发 enterServiceUnavailable() 或 resetLoadedSessionView()
        if (isCreationInputDisabledError(err)) {
          setInputRuntimeDisabledOverride(true);
          setInputsQueueError(null);
        } else if (err instanceof CreationApiError && err.status === 403) {
          setInputsPayload(null);
          setInputsQueueError(null);
          requestImmediateIncrementalPoll();
        } else {
          setInputsQueueError("远程输入队列状态同步失败，将自动重试。");
        }
      } finally {
        const isCurrentCtrl = inputsPollCtrlRef.current === ctrl;
        if (isCurrentCtrl) {
          inputsPollCtrlRef.current = null;
          inputsPollInFlightRef.current = false;
          shouldRerunDeferred =
            pendingDeferredInputsPollRef.current &&
            mountedRef.current &&
            epoch === requestEpochRef.current &&
            loadedGenerationRef.current === gen &&
            pollSeq === inputsPollSeqRef.current &&
            !ctrl.signal.aborted;
          if (shouldRerunDeferred) {
            pendingDeferredInputsPollRef.current = false;
          }
        }
      }

      if (shouldRerunDeferred) {
        void runInputsPollRef.current?.();
        return;
      }

      if (keepScheduling && pollSeq === inputsPollSeqRef.current) {
        scheduleNextInputsPoll(epoch, gen);
      }
    },
    [
      slug,
      canMountComposer,
      clearInputsPollTimer,
      requestImmediateIncrementalPoll,
      scheduleNextInputsPoll,
      scheduleNextPoll,
    ],
  );

  runInputsPollRef.current = runInputsPoll;

  useEffect(() => {
    const gen = unlockedSession?.generation;
    if (!gen || serviceUnavailable || loadingInitial || !canMountComposer) {
      clearInputsPollTimer();
      inputsPollCtrlRef.current?.abort();
      inputsPollCtrlRef.current = null;
      inputsPollInFlightRef.current = false;
      hasActiveRemoteInputsRef.current = false;
      prevInputStatusByIdRef.current.clear();
      if (!canMountComposer) {
        setInputsPayload(null);
        setInputsQueueError(null);
        setInputSubmitError(null);
      }
      return;
    }
    void runInputsPollRef.current?.();
    return () => {
      clearInputsPollTimer();
      inputsPollCtrlRef.current?.abort();
      inputsPollCtrlRef.current = null;
      inputsPollInFlightRef.current = false;
    };
  }, [
    unlockedSession?.generation,
    serviceUnavailable,
    loadingInitial,
    canMountComposer,
    clearInputsPollTimer,
  ]);

  useEffect(() => {
    const gen = unlockedSession?.generation;
    if (!gen || serviceUnavailable || loadingInitial) return;
    scheduleNextPoll(requestEpochRef.current, gen);
    return () => {
      clearPollTimer();
    };
  }, [
    unlockedSession?.generation,
    serviceUnavailable,
    loadingInitial,
    scheduleNextPoll,
    clearPollTimer,
  ]);

  const scrollToLatestBottom = useCallback(
    (behavior: ScrollBehavior, lockMs = 500) => {
      programmaticScrollLockUntilRef.current = performance.now() + lockMs;
      const endEl = streamEndRef.current;
      if (endEl && typeof endEl.scrollIntoView === "function") {
        endEl.scrollIntoView({ behavior, block: "end" });
      }
      const docEl = document.scrollingElement || document.documentElement;
      const maxScrollTop = Math.max(
        docEl?.scrollHeight ?? 0,
        document.body?.scrollHeight ?? 0,
      );
      if (maxScrollTop > 0 && typeof window.scrollTo === "function") {
        window.scrollTo({ top: maxScrollTop, behavior });
      }
      lastScrollYRef.current = window.scrollY;
    },
    [],
  );

  // 进入会话、解锁成功或切换视图模式后自动定位到底部最新进展
  useEffect(() => {
    if (initialScrollSeq === 0) return;
    initialSettleActiveRef.current = true;
    scrollToLatestBottom("auto", 480);

    const cancelOnUserScroll = () => {
      initialSettleActiveRef.current = false;
    };
    window.addEventListener("wheel", cancelOnUserScroll, { passive: true, once: true });
    window.addEventListener("touchmove", cancelOnUserScroll, { passive: true, once: true });

    const repinIfNeeded = () => {
      if (!initialSettleActiveRef.current || !mountedRef.current || !autoFollowRef.current) return;
      const docEl = document.scrollingElement || document.documentElement;
      const maxScrollTop = Math.max(
        docEl?.scrollHeight ?? 0,
        document.body?.scrollHeight ?? 0,
      );
      if (
        maxScrollTop > window.innerHeight &&
        window.scrollY + window.innerHeight < maxScrollTop - 2
      ) {
        scrollToLatestBottom("auto", 200);
      }
    };

    const rafId = window.requestAnimationFrame(repinIfNeeded);
    const settleTimer = window.setTimeout(repinIfNeeded, 360);
    return () => {
      initialSettleActiveRef.current = false;
      window.removeEventListener("wheel", cancelOnUserScroll);
      window.removeEventListener("touchmove", cancelOnUserScroll);
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
    };
  }, [initialScrollSeq, scrollToLatestBottom]);

  // 自动跟随开启时，增量轮询提交新步骤后平滑滚动至底部最新输出
  useEffect(() => {
    if (liveAppendSeq === 0 || !autoFollowRef.current) return;
    scrollToLatestBottom("smooth", 700);
  }, [liveAppendSeq, scrollToLatestBottom]);

  // 监听用户滚动位置：向上滑离底部自动暂停跟随；重新滑回底部自动恢复跟随
  useEffect(() => {
    if (!unlockedSession || serviceUnavailable) return;
    lastScrollYRef.current = window.scrollY;

    const handleWindowScroll = () => {
      if (!mountedRef.current || !loadedGenerationRef.current) return;
      const currentY = window.scrollY;
      const prevY = lastScrollYRef.current;
      lastScrollYRef.current = currentY;

      const docEl = document.scrollingElement || document.documentElement;
      const maxScrollTop = Math.max(
        docEl?.scrollHeight ?? 0,
        document.body?.scrollHeight ?? 0,
      );
      if (maxScrollTop <= window.innerHeight) {
        if (!manualOffAtBottomRef.current && !autoFollowRef.current) {
          autoFollowRef.current = true;
          setAutoFollow(true);
        }
        return;
      }

      const distanceFromBottom = maxScrollTop - (currentY + window.innerHeight);
      const inProgrammaticScroll =
        performance.now() < programmaticScrollLockUntilRef.current;

      // 用户主动向上滚动离开底部 -> 立即解除自动跟随（同时终止首屏补钉）
      if (currentY < prevY - 2 && distanceFromBottom > 80) {
        initialSettleActiveRef.current = false;
        programmaticScrollLockUntilRef.current = 0;
        manualOffAtBottomRef.current = false;
        if (autoFollowRef.current) {
          autoFollowRef.current = false;
          setAutoFollow(false);
        }
        return;
      }

      if (inProgrammaticScroll) {
        return;
      }

      if (distanceFromBottom > 96) {
        manualOffAtBottomRef.current = false;
        if (autoFollowRef.current) {
          autoFollowRef.current = false;
          setAutoFollow(false);
        }
      } else if (distanceFromBottom <= 48) {
        if (!manualOffAtBottomRef.current && !autoFollowRef.current) {
          autoFollowRef.current = true;
          setAutoFollow(true);
        }
      }
    };

    window.addEventListener("scroll", handleWindowScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", handleWindowScroll);
    };
  }, [unlockedSession, serviceUnavailable]);

  const handleToggleAutoFollow = useCallback(() => {
    if (!autoFollowRef.current) {
      manualOffAtBottomRef.current = false;
      autoFollowRef.current = true;
      setAutoFollow(true);
      scrollToLatestBottom("smooth", 700);
    } else {
      manualOffAtBottomRef.current = true;
      programmaticScrollLockUntilRef.current = 0;
      autoFollowRef.current = false;
      setAutoFollow(false);
    }
  }, [scrollToLatestBottom]);

  // 向前历史连续翻页（?before=<nextBeforeStepIndex>&generation=<gen>）
  const handleLoadHistory = useCallback(
    async (mode: "page" | "all") => {
      const gen = loadedGenerationRef.current;
      if (
        !slug ||
        !gen ||
        loadingHistoryMode !== null ||
        !hasMoreHistoryRef.current ||
        nextBeforeRef.current === null
      ) {
        return;
      }
      const epoch = requestEpochRef.current;
      const ctrl = new AbortController();
      activeCtrlRef.current = ctrl;
      setLoadingHistoryMode(mode);

      try {
        let keepPaging = true;
        let safetyCounter = 0;

        while (
          keepPaging &&
          safetyCounter < 250 &&
          hasMoreHistoryRef.current &&
          nextBeforeRef.current !== null
        ) {
          const cursorBefore = nextBeforeRef.current;
          const res = await fetchCreationStepsBefore(
            slug,
            {
              generation: gen,
              beforeStepIndex: cursorBefore,
              mode: viewModeRef.current,
            },
            ctrl.signal,
          );
          if (
            !mountedRef.current ||
            ctrl.signal.aborted ||
            epoch !== requestEpochRef.current ||
            loadedGenerationRef.current !== gen
          ) {
            return;
          }

          if (res.resyncRequired) {
            resetLoadedSessionView();
            void loadInitialDetail(false);
            return;
          }

          const incomingSteps =
            viewModeRef.current === "dialogue"
              ? res.steps.filter((s) => isDialogueStep(s))
              : res.steps;
          const newHasMore = Boolean(res.pagination.hasMoreHistory);
          let minIncoming = windowStartRef.current ?? cursorBefore;
          for (const s of incomingSteps) {
            if (s.stepIndex < minIncoming) {
              minIncoming = s.stepIndex;
            }
          }
          const newWindowStart = newHasMore ? minIncoming : 0;
          const newNextBefore = newHasMore
            ? res.pagination.nextBeforeStepIndex
            : null;

          // 取出 preWindowRevisionsRef 中代次匹配且已落入新可见窗口的暂存修订
          const promotedFromStash: SyncedStep[] = [];
          for (const [stashedIdx, entry] of preWindowRevisionsRef.current.entries()) {
            if (entry.generation !== gen) {
              preWindowRevisionsRef.current.delete(stashedIdx);
              continue;
            }
            if (stashedIdx >= newWindowStart) {
              promotedFromStash.push(entry.step);
              preWindowRevisionsRef.current.delete(stashedIdx);
            }
          }

          for (const s of [...incomingSteps, ...promotedFromStash]) {
            knownVisibleIndicesRef.current.add(s.stepIndex);
          }

          windowStartRef.current = newWindowStart;
          hasMoreHistoryRef.current = newHasMore;
          nextBeforeRef.current = newNextBefore;

          setWindowStartStepIndex(newWindowStart);
          setHasMoreHistory(newHasMore);
          setNextBeforeStepIndex(newNextBefore);
          setStepsByIndex((prevMap) => {
            const nextMap = new Map(prevMap);
            for (const step of [...incomingSteps, ...promotedFromStash]) {
              const existing = nextMap.get(step.stepIndex);
              if (!existing || step.revision > existing.revision) {
                nextMap.set(step.stepIndex, step);
              }
            }
            return nextMap;
          });

          safetyCounter += 1;
          keepPaging = mode === "all" && newHasMore && newNextBefore !== null;
        }
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          isAbortLike(err, ctrl.signal) ||
          epoch !== requestEpochRef.current
        ) {
          return;
        }
        if (isCreationServiceUnavailable(err)) {
          enterServiceUnavailable();
          return;
        }
        if (err instanceof CreationApiError && (err.status === 403 || err.status === 404)) {
          resetLoadedSessionView();
          void loadInitialDetail(false);
          return;
        }
        showToast({
          tone: "error",
          text:
            err instanceof CreationApiError
              ? err.message
              : "加载更早历史步骤失败，请稍后重试。",
        });
      } finally {
        if (activeCtrlRef.current === ctrl) {
          activeCtrlRef.current = null;
        }
        if (mountedRef.current && epoch === requestEpochRef.current) {
          setLoadingHistoryMode(null);
        }
      }
    },
    [
      slug,
      loadingHistoryMode,
      enterServiceUnavailable,
      loadInitialDetail,
      resetLoadedSessionView,
      showToast,
    ],
  );

  // 授权码解锁提交：绑定 epoch 与 AbortController，路由/账号切换时立即丢弃在途解锁响应
  const handleUnlockSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (unlocking || serviceUnavailable || !slug) return;

    const trimmed = passcodeInput.trim();
    if (!trimmed) {
      setPasscodeFieldError("请输入访问授权码。");
      return;
    }
    setPasscodeFieldError(null);
    setUnlocking(true);

    const epochAtSubmit = requestEpochRef.current;
    unlockCtrlRef.current?.abort();
    const ctrl = new AbortController();
    unlockCtrlRef.current = ctrl;

    try {
      const unlocked = await unlockCreationSession(slug, trimmed, {
        csrfToken: viewerSession?.csrfToken ?? "",
        expectedUserId: viewerUserId,
        signal: ctrl.signal,
        mode: viewModeRef.current,
        refreshSession: async () => refreshViewerSession(),
      });
      if (
        !mountedRef.current ||
        ctrl.signal.aborted ||
        epochAtSubmit !== requestEpochRef.current
      ) {
        return;
      }
      setPasscodeInput("");
      applyUnlockedPayload(unlocked);
      notifyCreationSessionUnlocked(slug, syncSenderIdRef.current);
      showToast({ tone: "ok", text: "已解锁实时研究会话" });
    } catch (err: unknown) {
      if (
        !mountedRef.current ||
        isAbortLike(err, ctrl.signal) ||
        epochAtSubmit !== requestEpochRef.current
      ) {
        return;
      }
      if (isCreationServiceUnavailable(err)) {
        enterServiceUnavailable();
        return;
      }
      if (err instanceof CreationApiError && err.status === 404) {
        resetLoadedSessionView();
        setLockedCard(null);
        setNotFound(true);
        return;
      }
      showToast({
        tone: "error",
        text:
          err instanceof CreationApiError
            ? err.message
            : "解锁请求失败，请检查网络连接后重试。",
      });
    } finally {
      if (unlockCtrlRef.current === ctrl) {
        unlockCtrlRef.current = null;
      }
      if (mountedRef.current && epochAtSubmit === requestEpochRef.current) {
        setUnlocking(false);
        if (
          pendingUnlockSyncRef.current &&
          loadedGenerationRef.current === null
        ) {
          pendingUnlockSyncRef.current = false;
          runLockedUnlockProbeRef.current?.();
        }
      }
    }
  };

  const handleSubmitRemoteInput = useCallback(
    async (content: string): Promise<boolean> => {
      if (!slug || !unlockedSession || submittingInput || serviceUnavailable) {
        return false;
      }
      setInputSubmitError(null);
      setSubmittingInput(true);

      const epochAtSubmit = requestEpochRef.current;
      const genAtSubmit = unlockedSession.generation;
      const reqId =
        pendingClientRequestRef.current &&
        pendingClientRequestRef.current.content === content
          ? pendingClientRequestRef.current.id
          : generateInputClientRequestId();
      pendingClientRequestRef.current = { content, id: reqId };

      inputSubmitCtrlRef.current?.abort();
      const ctrl = new AbortController();
      inputSubmitCtrlRef.current = ctrl;

      try {
        const res = await submitCreationSessionInput(
          slug,
          {
            expectedGeneration: genAtSubmit,
            content,
            clientRequestId: reqId,
          },
          {
            csrfToken: viewerSession?.csrfToken ?? "",
            expectedUserId: viewerUserId,
            signal: ctrl.signal,
            refreshSession: async () => refreshViewerSession(),
          },
        );
        if (
          !mountedRef.current ||
          ctrl.signal.aborted ||
          epochAtSubmit !== requestEpochRef.current
        ) {
          return false;
        }
        pendingClientRequestRef.current = null;
        // 先递增序号并作废任何早于本次提交发出的在途 GET /inputs/，防止陈旧快照回滚乐观队列状态
        inputsPollSeqRef.current += 1;
        inputsPollCtrlRef.current?.abort();
        inputsPollCtrlRef.current = null;
        inputsPollInFlightRef.current = false;
        pendingDeferredInputsPollRef.current = false;

        hasActiveRemoteInputsRef.current = true;
        activePollUntilRef.current = Date.now() + ACTIVE_POLL_TAIL_MS;
        prevInputStatusByIdRef.current.set(res.input.inputId, res.input.status);
        setInputsPayload((prev) => {
          const base: SessionInputsPayload = prev ?? {
            generation: genAtSubmit,
            inputEnabled: unlockedSession.inputEnabled,
            inputRuntimeEnabled: true,
            inputDaemonReady: unlockedSession.inputDaemonReady,
            inputDaemonBusy: unlockedSession.inputDaemonBusy,
            pendingCount: 0,
            maxPendingInputs: 5,
            inputs: [],
          };
          const exists = base.inputs.some(
            (i) => i.inputId === res.input.inputId,
          );
          const nextInputs = exists
            ? base.inputs.map((i) =>
                i.inputId === res.input.inputId ? res.input : i,
              )
            : [...base.inputs, res.input];
          const nextPendingCount = nextInputs.filter(
            (i) =>
              i.status === "queued" ||
              i.status === "claimed" ||
              i.status === "running",
          ).length;
          return {
            ...base,
            pendingCount: nextPendingCount,
            inputs: nextInputs,
          };
        });
        showToast({
          tone: "ok",
          text: res.deduplicated
            ? "该指令已在排队队列中"
            : "指令已提交至本机主会话队列",
        });
        if (autoFollowRef.current) {
          setLiveAppendSeq((n) => n + 1);
        }
        requestImmediateInputsPoll({ force: true });
        requestImmediateIncrementalPoll();
        return true;
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          isAbortLike(err, ctrl.signal) ||
          epochAtSubmit !== requestEpochRef.current
        ) {
          return false;
        }
        if (isCreationInputDisabledError(err)) {
          setInputRuntimeDisabledOverride(true);
          setInputSubmitError(
            err instanceof CreationApiError
              ? err.message
              : "远程输入通道当前维护暂停中，请稍后再试。",
          );
          return false;
        }
        if (err instanceof CreationApiError && err.status === 403) {
          pendingClientRequestRef.current = null;
          showToast({ tone: "error", text: err.message });
          requestImmediateIncrementalPoll();
          return false;
        }
        if (
          err instanceof CreationApiError &&
          err.status === 409 &&
          err.code === "generation_mismatch"
        ) {
          pendingClientRequestRef.current = null;
          setInputSubmitError(err.message);
          requestImmediateIncrementalPoll();
          return false;
        }
        if (err instanceof CreationApiError) {
          if (
            err.status === 400 ||
            err.status === 409 ||
            err.status === 413
          ) {
            pendingClientRequestRef.current = null;
          }
          if (err.status === 429 && err.code === "input_queue_full") {
            requestImmediateInputsPoll({ force: true });
          }
          setInputSubmitError(err.message);
          return false;
        }
        setInputSubmitError("发送指令失败，请检查网络连接后重试。");
        return false;
      } finally {
        if (inputSubmitCtrlRef.current === ctrl) {
          inputSubmitCtrlRef.current = null;
        }
        if (mountedRef.current && epochAtSubmit === requestEpochRef.current) {
          setSubmittingInput(false);
        }
      }
    },
    [
      slug,
      unlockedSession,
      submittingInput,
      serviceUnavailable,
      viewerSession?.csrfToken,
      viewerUserId,
      refreshViewerSession,
      requestImmediateIncrementalPoll,
      requestImmediateInputsPoll,
      showToast,
    ],
  );

  const handleCancelRemoteInput = useCallback(
    async (inputId: string): Promise<void> => {
      if (
        !slug ||
        !unlockedSession ||
        cancellingInputId !== null ||
        serviceUnavailable
      ) {
        return;
      }
      setCancellingInputId(inputId);

      const epochAtCancel = requestEpochRef.current;
      inputCancelCtrlRef.current?.abort();
      const ctrl = new AbortController();
      inputCancelCtrlRef.current = ctrl;

      try {
        const res = await cancelCreationSessionInput(slug, inputId, {
          csrfToken: viewerSession?.csrfToken ?? "",
          expectedUserId: viewerUserId,
          signal: ctrl.signal,
          refreshSession: async () => refreshViewerSession(),
        });
        if (
          !mountedRef.current ||
          ctrl.signal.aborted ||
          epochAtCancel !== requestEpochRef.current
        ) {
          return;
        }
        // 作废早于本次撤回发出的在途 GET /inputs/，防止陈旧快照把已撤回卡片复活
        inputsPollSeqRef.current += 1;
        inputsPollCtrlRef.current?.abort();
        inputsPollCtrlRef.current = null;
        inputsPollInFlightRef.current = false;
        pendingDeferredInputsPollRef.current = false;

        prevInputStatusByIdRef.current.set(res.input.inputId, res.input.status);
        setInputsPayload((prev) => {
          if (!prev) return prev;
          const nextInputs = prev.inputs.map((item) =>
            item.inputId === res.input.inputId ? res.input : item,
          );
          const nextPendingCount = nextInputs.filter(
            (i) =>
              i.status === "queued" ||
              i.status === "claimed" ||
              i.status === "running",
          ).length;
          return {
            ...prev,
            pendingCount: nextPendingCount,
            inputs: nextInputs,
          };
        });
        showToast({ tone: "ok", text: "已撤回排队指令" });
        requestImmediateInputsPoll({ force: true });
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          isAbortLike(err, ctrl.signal) ||
          epochAtCancel !== requestEpochRef.current
        ) {
          return;
        }
        if (isCreationInputDisabledError(err)) {
          setInputRuntimeDisabledOverride(true);
          showToast({
            tone: "error",
            text:
              err instanceof CreationApiError
                ? err.message
                : "远程输入通道当前维护暂停中。",
          });
          return;
        }
        if (err instanceof CreationApiError && err.status === 403) {
          showToast({ tone: "error", text: err.message });
          if (err.code !== "input_cancel_forbidden") {
            requestImmediateIncrementalPoll();
          }
          return;
        }
        if (err instanceof CreationApiError && err.status === 409) {
          showToast({ tone: "error", text: err.message });
          requestImmediateInputsPoll({ force: true });
          return;
        }
        showToast({
          tone: "error",
          text:
            err instanceof CreationApiError
              ? err.message
              : "撤回排队指令失败，请稍后重试。",
        });
      } finally {
        if (inputCancelCtrlRef.current === ctrl) {
          inputCancelCtrlRef.current = null;
        }
        if (mountedRef.current && epochAtCancel === requestEpochRef.current) {
          setCancellingInputId(null);
        }
      }
    },
    [
      slug,
      unlockedSession,
      cancellingInputId,
      serviceUnavailable,
      viewerSession?.csrfToken,
      viewerUserId,
      refreshViewerSession,
      requestImmediateIncrementalPoll,
      requestImmediateInputsPoll,
      showToast,
    ],
  );

  const handleWriteUpgradeSubmit = useCallback(
    async (passcode: string): Promise<boolean> => {
      if (!slug || !unlockedSession || upgradingWriteScope || serviceUnavailable) {
        return false;
      }
      setUpgradeFieldError(null);
      setUpgradingWriteScope(true);

      const epochAtSubmit = requestEpochRef.current;
      writeUpgradeCtrlRef.current?.abort();
      const ctrl = new AbortController();
      writeUpgradeCtrlRef.current = ctrl;

      try {
        const unlocked = await unlockCreationSession(slug, passcode, {
          requireScope: "write",
          csrfToken: viewerSession?.csrfToken ?? "",
          expectedUserId: viewerUserId,
          mode: viewModeRef.current,
          signal: ctrl.signal,
          refreshSession: async () => refreshViewerSession(),
        });
        if (
          !mountedRef.current ||
          ctrl.signal.aborted ||
          epochAtSubmit !== requestEpochRef.current
        ) {
          return false;
        }
        setUpgradeFieldError(null);
        if (unlocked.session.generation === loadedGenerationRef.current) {
          // 同代次原地升权：先递增 pollSeq 并作废在途旧只读 GET /steps/，防止陈旧只读响应回滚刚升级的写权限，同时重排 /steps/ 定时链
          pollSeqRef.current += 1;
          pollCtrlRef.current?.abort();
          pollCtrlRef.current = null;
          pollInFlightRef.current = false;
          pendingDeferredPollRef.current = false;

          setInputRuntimeDisabledOverride(!unlocked.session.inputRuntimeEnabled);
          setUnlockedSession(unlocked.session);
          scheduleNextPoll(epochAtSubmit, unlocked.session.generation);
          notifyCreationSessionUnlocked(slug, syncSenderIdRef.current);
          showToast({ tone: "ok", text: "已升级为可输入权限" });
        } else {
          // 跨代次升权：先彻底清场推进 epoch 并作废旧代次所有在途 /steps/ 与历史翻页请求，再应用新代次首屏
          resetLoadedSessionView();
          applyUnlockedPayload(unlocked);
          notifyCreationSessionUnlocked(slug, syncSenderIdRef.current);
          showToast({ tone: "ok", text: "已升级为可输入权限并同步最新会话" });
        }
        return true;
      } catch (err: unknown) {
        if (
          !mountedRef.current ||
          isAbortLike(err, ctrl.signal) ||
          epochAtSubmit !== requestEpochRef.current
        ) {
          return false;
        }
        if (isCreationServiceUnavailable(err)) {
          enterServiceUnavailable();
          return false;
        }
        if (err instanceof CreationApiError && err.status === 404) {
          resetLoadedSessionView();
          setLockedCard(null);
          setNotFound(true);
          return false;
        }
        if (
          err instanceof CreationApiError &&
          err.status === 403 &&
          (err.code === "passcode_read_only" || err.code === "invalid_passcode")
        ) {
          setUpgradeFieldError(err.message);
          return false;
        }
        showToast({
          tone: "error",
          text:
            err instanceof CreationApiError
              ? err.message
              : "权限升级失败，请检查网络连接后重试。",
        });
        return false;
      } finally {
        if (writeUpgradeCtrlRef.current === ctrl) {
          writeUpgradeCtrlRef.current = null;
        }
        if (mountedRef.current && epochAtSubmit === requestEpochRef.current) {
          setUpgradingWriteScope(false);
        }
      }
    },
    [
      slug,
      unlockedSession,
      upgradingWriteScope,
      serviceUnavailable,
      viewerSession?.csrfToken,
      viewerUserId,
      refreshViewerSession,
      applyUnlockedPayload,
      enterServiceUnavailable,
      resetLoadedSessionView,
      scheduleNextPoll,
      showToast,
    ],
  );

  const orderedSteps = useMemo(() => {
    return [...stepsByIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  }, [stepsByIndex]);

  const sourceTool = unlockedSession?.sourceTool ?? "agy";

  const visibleQueueInputs = useMemo(() => {
    if (!canMountComposer || !inputsPayload) return [];
    return selectVisibleQueueInputs({
      inputs: inputsPayload.inputs,
      stepsByIndex,
      hasMoreHistory,
      windowStartStepIndex,
      isResearcherStepFn: (step) =>
        resolveCollapsiblePeerRole(step, sourceTool) !== null,
    });
  }, [
    canMountComposer,
    inputsPayload,
    stepsByIndex,
    hasMoreHistory,
    windowStartStepIndex,
    sourceTool,
  ]);

  const effectiveInputRuntimeEnabled = Boolean(
    unlockedSession?.inputRuntimeEnabled &&
      (inputsPayload?.inputRuntimeEnabled ?? true) &&
      !inputRuntimeDisabledOverride,
  );
  const effectiveInputDaemonReady = Boolean(
    inputsPayload?.inputDaemonReady ?? unlockedSession?.inputDaemonReady,
  );
  const effectiveInputDaemonBusy = Boolean(
    inputsPayload?.inputDaemonBusy ?? unlockedSession?.inputDaemonBusy,
  );
  const effectivePendingCount = inputsPayload?.pendingCount ?? 0;
  const effectiveMaxPendingInputs = inputsPayload?.maxPendingInputs ?? 5;

  const peerRoleByIndex = useMemo(() => {
    const map = new Map<number, CollapsiblePeerRole>();
    for (const step of orderedSteps) {
      const role = resolveCollapsiblePeerRole(step, sourceTool);
      if (role !== null) {
        map.set(step.stepIndex, role);
      }
    }
    return map;
  }, [orderedSteps, sourceTool]);

  const {
    researcherStepCount,
    readerStepCount,
    expandedResearcherCount,
    expandedReaderCount,
  } = useMemo(() => {
    let resTotal = 0;
    let rdrTotal = 0;
    let resExpanded = 0;
    let rdrExpanded = 0;
    for (const [idx, role] of peerRoleByIndex.entries()) {
      const isOpen = peerOpenOverrides.get(idx) ?? peerDefaultOpen[role];
      if (role === "researcher") {
        resTotal += 1;
        if (isOpen) resExpanded += 1;
      } else {
        rdrTotal += 1;
        if (isOpen) rdrExpanded += 1;
      }
    }
    return {
      researcherStepCount: resTotal,
      readerStepCount: rdrTotal,
      expandedResearcherCount: resExpanded,
      expandedReaderCount: rdrExpanded,
    };
  }, [peerRoleByIndex, peerOpenOverrides, peerDefaultOpen]);

  const hasResearcherSteps = researcherStepCount > 0;
  const hasReaderSteps = readerStepCount > 0;
  const hasPeerSteps = hasResearcherSteps || hasReaderSteps;

  const allResearchersExpanded =
    hasResearcherSteps && expandedResearcherCount === researcherStepCount;
  const allReadersExpanded =
    hasReaderSteps && expandedReaderCount === readerStepCount;

  const handleToggleSinglePeer = useCallback(
    (stepIndex: number, role: CollapsiblePeerRole) => {
      const roleDefault = peerDefaultOpen[role];
      setPeerOpenOverrides((prev) => {
        const next = new Map(prev);
        const current = prev.get(stepIndex) ?? roleDefault;
        const target = !current;
        if (target === roleDefault) {
          next.delete(stepIndex);
        } else {
          next.set(stepIndex, target);
        }
        return next;
      });
    },
    [peerDefaultOpen],
  );

  const handleToggleAllForRole = useCallback(
    (role: CollapsiblePeerRole, currentlyAllExpanded: boolean) => {
      const nextOpen = !currentlyAllExpanded;
      setPeerDefaultOpen((prev) => ({ ...prev, [role]: nextOpen }));
      setPeerOpenOverrides((prev) => {
        if (prev.size === 0) return prev;
        const next = new Map(prev);
        for (const [idx, idxRole] of peerRoleByIndex.entries()) {
          if (idxRole === role) {
            next.delete(idx);
          }
        }
        return next;
      });
    },
    [peerRoleByIndex],
  );

  const loginNextHref = `/accounts/login/?next=${encodeURIComponent(
    `/creation/online/${slug}`,
  )}`;

  const navActions =
    slug === "harness-study" || (unlockedSession && !serviceUnavailable) ? (
      <>
        {slug === "harness-study" && (
          <Link
            to="/creation/harness-study"
            className="creation-session-action-btn"
            data-testid="creation-to-harness-report-link"
          >
            实验数据看板 →
          </Link>
        )}
        {unlockedSession && !serviceUnavailable && (
          <>
            <button
              type="button"
              className={`creation-session-action-btn${
                viewMode === "full" ? " is-active" : ""
              }`}
              aria-pressed={viewMode === "full"}
              data-testid="creation-view-mode-toggle"
              onClick={handleToggleViewMode}
            >
              {viewMode === "full"
                ? "● 完整轨迹（切回纯对话）"
                : "查看完整轨迹"}
            </button>
            <button
              type="button"
              className="creation-session-action-btn"
              onClick={() => {
                void runIncrementalPoll();
                if (canMountComposer) {
                  void runInputsPoll();
                }
              }}
            >
              ↻ 立即拉取更新
            </button>
          </>
        )}
      </>
    ) : undefined;

  const floatingFollowDock =
    isPresent &&
    unlockedSession &&
    !serviceUnavailable &&
    typeof document !== "undefined"
      ? createPortal(
          <aside
            className="creation-side-dock"
            aria-label="实时会话跟随控制"
            data-testid="creation-side-dock"
          >
            <button
              type="button"
              className={`creation-side-follow-btn${autoFollow ? " is-active" : ""}`}
              aria-pressed={autoFollow}
              data-testid="creation-auto-follow-toggle"
              onClick={handleToggleAutoFollow}
            >
              <span className="creation-side-follow-dot" aria-hidden="true">
                {autoFollow ? "●" : "↓"}
              </span>
              <span>{autoFollow ? "自动跟随最新输出" : "自动跟随最新输出"}</span>
            </button>
          </aside>,
          document.body,
        )
      : null;

  return (
    <CreationPageShell
      testId="page-creation-session"
      backTo="/creation/online"
      backLabel="← 返回会话列表"
      navActions={navActions}
      afterMain={floatingFollowDock}
    >

          {serviceUnavailable && (
            <CreationStatusBanner
              tone="warn"
              title="研究创作实时同步服务维护中"
              description="当前同步端点正在升级或临时热熔断维护，页面已安全清空缓存并将自动退避重连。"
              actionLabel="立即重试连接"
              onAction={() => void loadInitialDetail(true)}
              testId="creation-session-maintenance-banner"
            />
          )}

          {!serviceUnavailable && loadError && (
            <CreationStatusBanner
              tone="error"
              title="加载会话失败"
              description={loadError}
              actionLabel="重新连接"
              onAction={() => void loadInitialDetail(false)}
              testId="creation-session-load-error"
            />
          )}

          {!serviceUnavailable && notFound && (
            <CreationNotFoundCard
              title="未找到该研究会话"
              description="该会话不存在、尚未发布，或仅对特定授权账号开放。如持有专属授权账号，请先登录后访问。"
              isAuthenticated={Boolean(viewerSession?.user)}
              loginNextHref={loginNextHref}
              backTo="/creation/online"
              backLabel="返回实时同步列表"
              testId="creation-session-not-found"
            />
          )}

          {!serviceUnavailable && !notFound && lockedCard && !unlockedSession && (
            <CreationPasscodeGateCard
              title={lockedCard.title}
              subtitle={lockedCard.subtitle || undefined}
              workspaceLabel={lockedCard.workspaceLabel || undefined}
              description={`该会话当前包含 ${lockedCard.stepCount} 步完整上下文记录，受访问授权保护。您可以直接输入访问授权码解锁，或登录已授权账号免输码直读。`}
              inputId="creation-passcode-input"
              passcodeValue={passcodeInput}
              onPasscodeChange={(val) => {
                setPasscodeInput(val);
                if (passcodeFieldError) {
                  setPasscodeFieldError(null);
                }
              }}
              onSubmit={(e) => void handleUnlockSubmit(e)}
              unlocking={unlocking}
              submitLabel="解锁会话"
              fieldError={passcodeFieldError}
              isAuthenticated={Boolean(viewerSession?.user)}
              loginNextHref={loginNextHref}
              cardTestId="creation-session-locked"
              errorTestId="creation-passcode-field-error"
            />
          )}

          {!serviceUnavailable && unlockedSession && (
            <section
              className={`creation-terminal${
                canMountComposer || canShowWriteUpgrade
                  ? " creation-terminal--has-input-dock"
                  : ""
              }`}
              aria-label="研究会话实时终端"
              data-testid="creation-session-terminal"
            >
              <header className="creation-terminal-head">
                <div className="creation-terminal-titlebar">
                  <div className="creation-session-badges">
                    <span className="creation-terminal-dots" aria-hidden="true">
                      <span className="creation-terminal-dot creation-terminal-dot--a" />
                      <span className="creation-terminal-dot creation-terminal-dot--b" />
                      <span className="creation-terminal-dot creation-terminal-dot--c" />
                    </span>
                    <span className="creation-access-chip">
                      {formatUnlockMethodLabel(unlockedSession.unlockMethod)}
                    </span>
                    {unlockedSession.inputEnabled &&
                      unlockedSession.requiresPasscode && (
                        <span
                          className={`creation-scope-chip ${
                            unlockedSession.accessScope === "write"
                              ? "creation-scope-chip--write"
                              : "creation-scope-chip--read"
                          }`}
                          data-testid="creation-scope-badge"
                        >
                          {unlockedSession.accessScope === "write"
                            ? "可查看与输入"
                            : "仅查看"}
                        </span>
                      )}
                  </div>
                  <span className="creation-session-mono">
                    最近活跃：{formatShortTime(unlockedSession.lastActivityAt ?? unlockedSession.lastHeartbeatAt) || "暂无记录"}
                  </span>
                </div>

                <div>
                  <h1 className="creation-terminal-title">{unlockedSession.title}</h1>
                  {unlockedSession.subtitle && (
                    <p className="creation-terminal-sub">{unlockedSession.subtitle}</p>
                  )}
                </div>

                <div className="creation-statusbar" aria-label="工作区运行状态栏">
                  {unlockedSession.workspaceLabel && (
                    <span className="creation-stat-pill creation-stat-pill--accent">
                      {unlockedSession.workspaceLabel}
                    </span>
                  )}
                  {unlockedSession.gitBranch && (
                    <span className="creation-stat-pill">
                      ⎇ {unlockedSession.gitBranch}
                    </span>
                  )}
                  {unlockedSession.activeModel && (
                    <span className="creation-stat-pill">
                      模型：{unlockedSession.activeModel}
                    </span>
                  )}
                  <span className="creation-stat-pill">
                    代理：{unlockedSession.agentCount}
                  </span>
                  {unlockedSession.dialogueCount !== undefined && (
                    <span className="creation-stat-pill">
                      核心对话：{unlockedSession.dialogueCount}
                    </span>
                  )}
                  <span className="creation-stat-pill">
                    总步数：{unlockedSession.stepCount}
                  </span>
                </div>

                {hasPeerSteps && (
                  <div
                    className="creation-role-toolbar"
                    data-testid="creation-role-toolbar"
                  >
                    <div className="creation-role-legend" aria-label="角色主题色说明">
                      <span className="creation-role-legend-item creation-role-legend-item--user">
                        <span className="creation-role-dot" aria-hidden="true" />
                        <span>用户输入</span>
                      </span>
                      <span className="creation-role-legend-item creation-role-legend-item--hub">
                        <span className="creation-role-dot" aria-hidden="true" />
                        <span>顶层中枢</span>
                      </span>
                      {hasResearcherSteps && (
                        <span className="creation-role-legend-item creation-role-legend-item--researcher">
                          <span className="creation-role-dot" aria-hidden="true" />
                          <span>
                            {hasMoreHistory
                              ? `专职研究员（已加载 ${researcherStepCount} 条，默认折叠）`
                              : `专职研究员（${researcherStepCount} 条，默认折叠）`}
                          </span>
                        </span>
                      )}
                      {hasReaderSteps && (
                        <span className="creation-role-legend-item creation-role-legend-item--reader">
                          <span className="creation-role-dot" aria-hidden="true" />
                          <span>
                            {hasMoreHistory
                              ? `空白阅读员（已加载 ${readerStepCount} 条，默认折叠）`
                              : `空白阅读员（${readerStepCount} 条，默认折叠）`}
                          </span>
                        </span>
                      )}
                    </div>
                    <div className="creation-role-actions">
                      {hasResearcherSteps && (
                        <button
                          type="button"
                          className={`creation-session-action-btn${
                            allResearchersExpanded ? " is-active" : ""
                          }`}
                          aria-pressed={allResearchersExpanded}
                          data-testid="creation-researcher-bulk-toggle"
                          onClick={() =>
                            handleToggleAllForRole(
                              "researcher",
                              allResearchersExpanded,
                            )
                          }
                        >
                          {allResearchersExpanded
                            ? hasMoreHistory
                              ? `▾ 收起已加载研究员记录（${researcherStepCount}）`
                              : `▾ 收起全部研究员记录（${researcherStepCount}）`
                            : hasMoreHistory
                              ? `▸ 展开已加载研究员记录（${researcherStepCount}）`
                              : `▸ 展开全部研究员记录（${researcherStepCount}）`}
                        </button>
                      )}
                      {hasReaderSteps && (
                        <button
                          type="button"
                          className={`creation-session-action-btn${
                            allReadersExpanded ? " is-active" : ""
                          }`}
                          aria-pressed={allReadersExpanded}
                          data-testid="creation-reader-bulk-toggle"
                          onClick={() =>
                            handleToggleAllForRole("reader", allReadersExpanded)
                          }
                        >
                          {allReadersExpanded
                            ? hasMoreHistory
                              ? `▾ 收起已加载阅读员记录（${readerStepCount}）`
                              : `▾ 收起全部阅读员记录（${readerStepCount}）`
                            : hasMoreHistory
                              ? `▸ 展开已加载阅读员记录（${readerStepCount}）`
                              : `▸ 展开全部阅读员记录（${readerStepCount}）`}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </header>

              {(unlockedSession.runningTasks.length > 0 ||
                unlockedSession.omittedTaskCount > 0) && (
                <div
                  className="creation-tasks-drawer"
                  data-testid="creation-running-tasks-drawer"
                >
                  <button
                    type="button"
                    className="creation-tasks-toggle"
                    aria-expanded={tasksOpen}
                    onClick={() => setTasksOpen((prev) => !prev)}
                  >
                    <span>
                      {tasksOpen ? "▾" : "▸"} 后台实时运行任务（
                      {unlockedSession.runningTasks.length +
                        unlockedSession.omittedTaskCount}{" "}
                      项运行中）
                    </span>
                    <span>{tasksOpen ? "收起抽屉" : "展开查看"}</span>
                  </button>
                  {tasksOpen && (
                    <>
                      <ul className="creation-tasks-list">
                        {unlockedSession.runningTasks.map((task) => (
                          <li key={task.id} className="creation-task-row">
                            <span className="creation-task-bullet" aria-hidden="true">
                              ●
                            </span>
                            {task.startedAt && (
                              <span className="creation-task-time">
                                [{task.startedAt}]
                              </span>
                            )}
                            <span className="creation-task-cmd">{task.title}</span>
                            <span className="creation-task-state">{task.status}</span>
                          </li>
                        ))}
                      </ul>
                      {unlockedSession.omittedTaskCount > 0 && (
                        <p
                          className="creation-tasks-omitted"
                          data-testid="creation-omitted-tasks-notice"
                        >
                          … 另有 {unlockedSession.omittedTaskCount} 项后台任务已省略以控制传输体积
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}

              {hasMoreHistory && nextBeforeStepIndex !== null && (
                <div
                  className="creation-history-bar"
                  data-testid="creation-history-pagination"
                >
                  <span className="creation-history-info">
                    {viewMode === "dialogue"
                      ? `当前展示最新 ${orderedSteps.length} 条核心对话（更早还有历史对话记录）`
                      : `当前展示自第 #${windowStartStepIndex ?? 0} 步起的最新上下文（更早还有历史步骤）`}
                  </span>
                  <div className="creation-history-btns">
                    <button
                      type="button"
                      className="creation-history-btn"
                      disabled={loadingHistoryMode !== null}
                      onClick={() => void handleLoadHistory("page")}
                    >
                      {loadingHistoryMode === "page"
                        ? "加载中…"
                        : viewMode === "dialogue"
                          ? "↑ 加载更早对话（80 条）"
                          : "↑ 加载更早历史（80 步）"}
                    </button>
                    <button
                      type="button"
                      className="creation-history-btn"
                      disabled={loadingHistoryMode !== null}
                      onClick={() => void handleLoadHistory("all")}
                    >
                      {loadingHistoryMode === "all"
                        ? "连续回溯中…"
                        : "⇈ 连续加载至会话开篇"}
                    </button>
                  </div>
                </div>
              )}

              <div className="creation-stream" data-testid="creation-step-stream">
                {orderedSteps.length === 0 ? (
                  <div className="creation-stream-empty">
                    {viewMode === "dialogue" && unlockedSession.stepCount > 0
                      ? `当前尚无文字对话记录（已有 ${unlockedSession.stepCount} 步工具执行轨迹，可点击右上角「查看完整轨迹」查看）。`
                      : "会话已连接，等待首个同步步骤写入…"}
                  </div>
                ) : (
                  orderedSteps.map((step) => {
                    const peerRole = peerRoleByIndex.get(step.stepIndex) ?? null;
                    const peerExpanded =
                      peerRole !== null
                        ? (peerOpenOverrides.get(step.stepIndex) ??
                          peerDefaultOpen[peerRole])
                        : true;
                    return (
                      <StepCard
                        key={step.stepIndex}
                        step={step}
                        viewMode={viewMode}
                        peerRole={peerRole}
                        hasPeerSteps={hasPeerSteps}
                        peerExpanded={peerExpanded}
                        onTogglePeer={handleToggleSinglePeer}
                      />
                    );
                  })
                )}
                <div ref={streamEndRef} />
              </div>

              {canMountComposer && (
                <CreationInputComposer
                  key={slug}
                  slug={slug}
                  inputRuntimeEnabled={effectiveInputRuntimeEnabled}
                  inputDaemonReady={effectiveInputDaemonReady}
                  inputDaemonBusy={effectiveInputDaemonBusy}
                  pendingCount={effectivePendingCount}
                  maxPendingInputs={effectiveMaxPendingInputs}
                  visibleQueueInputs={visibleQueueInputs}
                  submitting={submittingInput}
                  cancellingInputId={cancellingInputId}
                  queueLoadError={inputsQueueError}
                  submitError={inputSubmitError}
                  onSubmitInput={handleSubmitRemoteInput}
                  onCancelInput={handleCancelRemoteInput}
                  onClearSubmitError={() => setInputSubmitError(null)}
                />
              )}

              {canShowWriteUpgrade && (
                <CreationInputUpgradeBar
                  key={slug}
                  upgrading={upgradingWriteScope}
                  fieldError={upgradeFieldError}
                  onUpgradeSubmit={handleWriteUpgradeSubmit}
                  onClearError={() => setUpgradeFieldError(null)}
                />
              )}
            </section>
          )}
    </CreationPageShell>
  );
}
