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
import { PageTransition } from "../components/PageTransition";
import { useToast } from "../components/ToastProvider";
import { SessionMarkdown } from "../components/creation/SessionMarkdown";
import { isAbortLike } from "../data/comments";
import {
  CreationApiError,
  fetchCreationSessionDetail,
  fetchCreationStepsBefore,
  fetchCreationStepsSince,
  formatUnlockMethodLabel,
  isCreationServiceUnavailable,
  isDialogueStep,
  unlockCreationSession,
  type CreationViewMode,
  type PublicSessionCard,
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
const MAINT_BACKOFF_STEPS_MS = [15_000, 30_000, 60_000] as const;
const MAX_REVISION_PAGES_PER_POLL = 5;

interface StashedRevisionEntry {
  generation: string;
  step: SyncedStep;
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

function formatStepRoleLabel(step: SyncedStep): string {
  switch (step.kind) {
    case "user":
      return "> 用户指令 / 课题输入";
    case "tool":
      return "⚙ 工具执行回执";
    case "system":
      return "◈ 系统事件";
    case "assistant":
    default:
      return step.modelName ? `◆ Agent (${step.modelName})` : "◆ Agent 回复";
  }
}

function resolveUrlViewMode(sp: URLSearchParams): CreationViewMode {
  return sp.get("view") === "full" ? "full" : "dialogue";
}

function StepCard({
  step,
  viewMode,
}: {
  step: SyncedStep;
  viewMode: CreationViewMode;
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

  return (
    <article
      className={`creation-step creation-step--${step.kind}${
        step.status === "error" ? " creation-step--error" : ""
      }`}
      data-testid={`creation-step-${step.stepIndex}`}
      data-step-index={step.stepIndex}
    >
      <header className="creation-step-meta">
        <span className="creation-step-role">
          <span>{formatStepRoleLabel(step)}</span>
          {step.status === "running" && (
            <span className="creation-step-running-tag">生成中</span>
          )}
          {step.status === "error" && (
            <span className="creation-step-error-tag">异常</span>
          )}
        </span>
        {rightMetaText && <span>{rightMetaText}</span>}
      </header>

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
  const [tasksOpen, setTasksOpen] = useState(true);
  const [autoFollow, setAutoFollow] = useState(true);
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
  const pendingUnlockSyncRef = useRef(false);
  const runLockedUnlockProbeRef = useRef<(() => void) | null>(null);
  const pollInFlightRef = useRef(false);
  const pollTimerRef = useRef<number | null>(null);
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

  const clearMaintTimer = useCallback(() => {
    if (maintTimerRef.current !== null) {
      window.clearTimeout(maintTimerRef.current);
      maintTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearPollTimer();
    clearMaintTimer();
  }, [clearPollTimer, clearMaintTimer]);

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
    pendingUnlockSyncRef.current = false;
    pollInFlightRef.current = false;
    clearTimers();

    preWindowRevisionsRef.current.clear();
    knownVisibleIndicesRef.current.clear();
    loadedGenerationRef.current = null;
    lastRevisionRef.current = 0;
    windowStartRef.current = null;
    hasMoreHistoryRef.current = false;
    nextBeforeRef.current = null;

    setUnlockedSession(null);
    setStepsByIndex(new Map());
    setWindowStartStepIndex(null);
    setHasMoreHistory(false);
    setNextBeforeStepIndex(null);
    setLoadingHistoryMode(null);
    setUnlocking(false);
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

  useEffect(() => {
    if (!isLockedSessionView || !slug) return;
    return subscribeCreationSessionUnlock(
      slug,
      (reason) => {
        if (!mountedRef.current) return;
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
      },
      { ignoreSenderId: syncSenderIdRef.current },
    );
  }, [isLockedSessionView, slug, runLockedUnlockProbe]);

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

  // 单飞 15s 串行增量轮询（?since_revision=&generation=）：绝不产生孤儿并行定时器链
  const runIncrementalPollRef = useRef<(() => Promise<void>) | null>(null);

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
      }, POLL_INTERVAL_MS);
    },
    [clearPollTimer],
  );

  const runIncrementalPoll = useCallback(async () => {
    const gen = loadedGenerationRef.current;
    if (!slug || !gen || !mountedRef.current) return;
    if (pollInFlightRef.current) return;

    clearPollTimer();
    const epoch = requestEpochRef.current;
    const ctrl = new AbortController();
    pollCtrlRef.current = ctrl;
    pollInFlightRef.current = true;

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
          epoch !== requestEpochRef.current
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
    } finally {
      if (pollCtrlRef.current === ctrl) {
        pollCtrlRef.current = null;
      }
      pollInFlightRef.current = false;
    }

    scheduleNextPoll(epoch, gen);
  }, [
    slug,
    clearPollTimer,
    enterServiceUnavailable,
    loadInitialDetail,
    resetLoadedSessionView,
    scheduleNextPoll,
  ]);

  runIncrementalPollRef.current = runIncrementalPoll;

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
            epoch !== requestEpochRef.current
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
        signal: ctrl.signal,
        mode: viewModeRef.current,
        refreshCsrfToken: async () => {
          const latest = await refreshViewerSession();
          return latest?.csrfToken ?? "";
        },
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

  const orderedSteps = useMemo(() => {
    return [...stepsByIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);
  }, [stepsByIndex]);

  const loginNextHref = `/accounts/login/?next=${encodeURIComponent(
    `/creation/online/${slug}`,
  )}`;

  return (
    <PageTransition testId="page-creation-session">
      <main className="creation-session-page">
        <div className="creation-session-inner">
          <div className="creation-session-navrow">
            <Link to="/creation/online" className="creation-session-back">
              ← 返回会话列表
            </Link>
            {(slug === "harness-study" ||
              (unlockedSession && !serviceUnavailable)) && (
              <div className="creation-session-nav-actions">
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
                      onClick={() => void runIncrementalPoll()}
                    >
                      ↻ 立即拉取更新
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {serviceUnavailable && (
            <div
              className="creation-session-banner creation-session-banner--warn"
              role="status"
              data-testid="creation-session-maintenance-banner"
            >
              <strong>研究创作实时同步服务维护中</strong>
              <span>
                当前同步端点正在升级或临时热熔断维护，页面已安全清空缓存并将自动退避重连。
              </span>
              <button
                type="button"
                className="creation-online-retry-btn"
                onClick={() => void loadInitialDetail(true)}
              >
                立即重试连接
              </button>
            </div>
          )}

          {!serviceUnavailable && loadError && (
            <div
              className="creation-session-banner creation-session-banner--error"
              role="alert"
              data-testid="creation-session-load-error"
            >
              <strong>加载会话失败</strong>
              <span>{loadError}</span>
              <button
                type="button"
                className="creation-online-retry-btn"
                onClick={() => void loadInitialDetail(false)}
              >
                重新连接
              </button>
            </div>
          )}

          {!serviceUnavailable && notFound && (
            <section
              className="creation-notfound-card"
              data-testid="creation-session-not-found"
            >
              <h1 className="creation-lock-title">未找到该研究会话</h1>
              <p className="creation-lock-sub">
                该会话不存在、尚未发布，或仅对特定授权账号开放。如持有专属授权账号，请先登录后访问。
              </p>
              <div>
                {!viewerSession?.user ? (
                  <a href={loginNextHref} className="creation-session-back">
                    前往登录账号 →
                  </a>
                ) : (
                  <Link to="/creation/online" className="creation-session-back">
                    返回实时同步列表
                  </Link>
                )}
              </div>
            </section>
          )}

          {!serviceUnavailable && !notFound && lockedCard && !unlockedSession && (
            <section
              className="creation-lock-card"
              data-testid="creation-session-locked"
            >
              {lockedCard.workspaceLabel && (
                <div className="creation-session-badges">
                  <span className="creation-session-mono">
                    {lockedCard.workspaceLabel}
                  </span>
                </div>
              )}

              <h1 className="creation-lock-title">{lockedCard.title}</h1>
              {lockedCard.subtitle && (
                <p className="creation-lock-sub">{lockedCard.subtitle}</p>
              )}
              <p className="creation-lock-sub">
                该会话当前包含 {lockedCard.stepCount} 步完整上下文记录，受访问授权保护。您可以直接输入访问授权码解锁，或登录已授权账号免输码直读。
              </p>

              <form
                className="creation-lock-form"
                onSubmit={(e) => void handleUnlockSubmit(e)}
                noValidate
              >
                <label
                  htmlFor="creation-passcode-input"
                  className="creation-lock-label"
                >
                  访问授权码
                </label>
                <div className="creation-lock-input-row">
                  <input
                    id="creation-passcode-input"
                    type="password"
                    autoComplete="off"
                    placeholder="输入 12 位授权码…"
                    value={passcodeInput}
                    aria-invalid={passcodeFieldError ? "true" : "false"}
                    className={`creation-lock-input${
                      passcodeFieldError ? " is-invalid" : ""
                    }`}
                    onChange={(e) => {
                      setPasscodeInput(e.target.value);
                      if (passcodeFieldError) {
                        setPasscodeFieldError(null);
                      }
                    }}
                  />
                  <button
                    type="submit"
                    className="creation-lock-submit"
                    disabled={unlocking}
                  >
                    {unlocking ? "验证中…" : "解锁会话"}
                  </button>
                </div>
                {passcodeFieldError && (
                  <p
                    className="creation-field-error"
                    role="alert"
                    data-testid="creation-passcode-field-error"
                  >
                    {passcodeFieldError}
                  </p>
                )}
              </form>

              {!viewerSession?.user && (
                <div className="creation-lock-alt">
                  持有预先配置的专属账号？{" "}
                  <a href={loginNextHref} className="session-md-link">
                    直接登录账号查看 →
                  </a>
                </div>
              )}
            </section>
          )}

          {!serviceUnavailable && unlockedSession && (
            <section
              className="creation-terminal"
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
                  orderedSteps.map((step) => (
                    <StepCard key={step.stepIndex} step={step} viewMode={viewMode} />
                  ))
                )}
                <div ref={streamEndRef} />
              </div>
            </section>
          )}
        </div>
      </main>
      {isPresent &&
        unlockedSession &&
        !serviceUnavailable &&
        typeof document !== "undefined" &&
        createPortal(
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
        )}
    </PageTransition>
  );
}
