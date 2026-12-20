import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Link } from "react-router";
import { PageTransition } from "../components/PageTransition";
import { useToast } from "../components/ToastProvider";
import {
  ComputeFrontierChart,
  QualityAuditBars,
  ScaleMechanismChart,
  formatComputeValue,
  formatMetricValue,
} from "../components/creation/HarnessCharts";
import { isAbortLike } from "../data/comments";
import {
  CreationApiError,
  formatUnlockMethodLabel,
  isCreationServiceUnavailable,
  unlockCreationSession,
  type PublicSessionCard,
  type UnlockedSessionDetail,
} from "../data/creation";
import {
  notifyCreationSessionUnlocked,
  subscribeCreationSessionUnlock,
} from "../data/creationUnlockSync";
import {
  fetchCreationSessionReport,
  getOwnFiniteNumber,
  type StudyMetricSpec,
  type StudyReportMeta,
  type StudyReportV1,
} from "../data/harnessStudyReport";
import { useSession } from "../session/SessionProvider";
import "./CreationOnline.css";
import "./CreationSession.css";
import "./CreationHarnessStudy.css";

const HARNESS_STUDY_SLUG = "harness-study";

function formatUpdatedTime(iso: string | undefined): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(dt);
  } catch {
    return iso;
  }
}

export default function CreationHarnessStudy() {
  const { showToast } = useToast();
  const {
    status: sessionStatus,
    session: viewerSession,
    refresh: refreshViewerSession,
  } = useSession();

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [endpointUpgrading, setEndpointUpgrading] = useState(false);
  const [serviceUnavailable, setServiceUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [lockedCard, setLockedCard] = useState<PublicSessionCard | null>(null);
  const [unlockedSession, setUnlockedSession] =
    useState<UnlockedSessionDetail | null>(null);
  const [report, setReport] = useState<StudyReportV1 | null>(null);
  const [reportMeta, setReportMeta] = useState<StudyReportMeta | null>(null);

  const [passcodeInput, setPasscodeInput] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [passcodeFieldError, setPasscodeFieldError] = useState<string | null>(
    null,
  );

  const [selectedMetricKey, setSelectedMetricKey] = useState<string>("");
  const [scaleFilter, setScaleFilter] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const syncSenderIdRef = useRef(
    `harness-${Math.random().toString(36).slice(2, 10)}`,
  );
  const requestSeqRef = useRef(0);
  const unlockSeqRef = useRef(0);
  const pendingUnlockRevalidateRef = useRef(false);
  const loadCtrlRef = useRef<AbortController | null>(null);
  const unlockCtrlRef = useRef<AbortController | null>(null);

  const viewerUserId = viewerSession?.user?.id ?? null;
  const viewerIdentityKey =
    sessionStatus === "ready"
      ? viewerUserId !== null
        ? `ready:u:${viewerUserId}`
        : "ready:anon"
      : `unverified:${sessionStatus}`;
  const lastFetchedIdentityRef = useRef<{
    key: string;
    userId: number | null;
    status: string;
  } | null>(null);
  const unlockActiveRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      lastFetchedIdentityRef.current = null;
      unlockActiveRef.current = false;
      requestSeqRef.current += 1;
      unlockSeqRef.current += 1;
      loadCtrlRef.current?.abort();
      unlockCtrlRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const baseTitle =
      report?.overview.title ||
      unlockedSession?.title ||
      lockedCard?.title ||
      "实验数据看板";
    document.title = `王景宏 · ${baseTitle}`;
  }, [lockedCard?.title, report?.overview.title, unlockedSession?.title]);

  const clearConfidentialState = useCallback(() => {
    setUnlockedSession(null);
    setReport(null);
    setReportMeta(null);
    setSelectedMetricKey("");
    setScaleFilter(null);
  }, []);

  const loadReport = useCallback(
    async (isBackgroundRefresh = false) => {
      const seq = ++requestSeqRef.current;
      loadCtrlRef.current?.abort();
      const ctrl = new AbortController();
      loadCtrlRef.current = ctrl;

      if (isBackgroundRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setLoadError(null);
      setEndpointUpgrading(false);

      try {
        const res = await fetchCreationSessionReport(
          HARNESS_STUDY_SLUG,
          ctrl.signal,
        );
        if (
          !mountedRef.current ||
          seq !== requestSeqRef.current ||
          ctrl.signal.aborted
        ) {
          return;
        }

        setServiceUnavailable(false);
        setNotFound(false);
        setEndpointUpgrading(false);
        setLoadError(null);

        if (!res.unlocked) {
          clearConfidentialState();
          setLockedCard(res.session);
          return;
        }

        setLockedCard(null);
        setPasscodeInput("");
        setPasscodeFieldError(null);
        setUnlockedSession(res.session);
        setReport(res.report);
        setReportMeta(res.reportMeta);

        if (!res.report) {
          setSelectedMetricKey("");
          setScaleFilter(null);
        } else {
          setSelectedMetricKey((prev) =>
            res.report!.metrics.some((m) => m.key === prev)
              ? prev
              : (res.report!.metrics[0]?.key ?? ""),
          );
          setScaleFilter((prev) =>
            prev === null || res.report!.scales.some((s) => s.id === prev)
              ? prev
              : null,
          );
        }
      } catch (err) {
        if (
          isAbortLike(err) ||
          !mountedRef.current ||
          seq !== requestSeqRef.current ||
          ctrl.signal.aborted
        ) {
          return;
        }

        clearConfidentialState();
        setLockedCard(null);

        if (isCreationServiceUnavailable(err)) {
          setServiceUnavailable(true);
          setNotFound(false);
          setEndpointUpgrading(false);
          return;
        }

        if (err instanceof CreationApiError && err.status === 404) {
          setServiceUnavailable(false);
          if (err.code === "not_found") {
            setNotFound(true);
            setEndpointUpgrading(false);
          } else {
            setNotFound(false);
            setEndpointUpgrading(true);
          }
          return;
        }

        setServiceUnavailable(false);
        setNotFound(false);
        setLoadError(
          err instanceof CreationApiError
            ? err.message
            : "加载研究看板数据失败，请检查网络连接后重试。",
        );
      } finally {
        if (loadCtrlRef.current === ctrl) {
          loadCtrlRef.current = null;
        }
        if (mountedRef.current && seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [clearConfidentialState],
  );

  useEffect(() => {
    if (sessionStatus === "loading") return;
    const prev = lastFetchedIdentityRef.current;
    if (prev && prev.key === viewerIdentityKey) return;
    lastFetchedIdentityRef.current = {
      key: viewerIdentityKey,
      userId: viewerUserId,
      status: sessionStatus,
    };
    if (
      prev !== null &&
      unlockActiveRef.current &&
      prev.userId === null &&
      viewerUserId === null
    ) {
      // Self-triggered anonymous CSRF recovery during passcode unlock: do not abort active unlock
      return;
    }
    if (prev !== null) {
      requestSeqRef.current += 1;
      unlockSeqRef.current += 1;
      unlockActiveRef.current = false;
      pendingUnlockRevalidateRef.current = false;
      loadCtrlRef.current?.abort();
      unlockCtrlRef.current?.abort();
      clearConfidentialState();
      setLockedCard(null);
      setPasscodeInput("");
      setPasscodeFieldError(null);
      setUnlocking(false);
      setNotFound(false);
      setEndpointUpgrading(false);
      setServiceUnavailable(false);
      setLoadError(null);
    }
    void loadReport(false);
  }, [
    clearConfidentialState,
    loadReport,
    sessionStatus,
    viewerIdentityKey,
    viewerUserId,
  ]);

  const canSyncAuthView =
    !serviceUnavailable && !notFound && !endpointUpgrading;
  const isUnlockedNow = unlockedSession !== null;
  const hasVisibleView = lockedCard !== null || unlockedSession !== null;

  useEffect(() => {
    if (!canSyncAuthView) return;
    return subscribeCreationSessionUnlock(
      HARNESS_STUDY_SLUG,
      (reason) => {
        if (!mountedRef.current || sessionStatus === "loading") return;
        if (reason === "unlock_broadcast") {
          if (isUnlockedNow) return;
          if (unlockCtrlRef.current !== null || unlockActiveRef.current) {
            pendingUnlockRevalidateRef.current = true;
            return;
          }
          pendingUnlockRevalidateRef.current = false;
          void loadReport(hasVisibleView);
          return;
        }
        if (sessionStatus === "error") {
          void refreshViewerSession();
        }
        if (unlockCtrlRef.current !== null || unlockActiveRef.current) {
          pendingUnlockRevalidateRef.current = true;
          return;
        }
        void loadReport(hasVisibleView);
      },
      { ignoreSenderId: syncSenderIdRef.current },
    );
  }, [
    canSyncAuthView,
    hasVisibleView,
    isUnlockedNow,
    loadReport,
    refreshViewerSession,
    sessionStatus,
  ]);

  const refreshCsrfToken = useCallback(async () => {
    const refreshed = await refreshViewerSession();
    return refreshed?.csrfToken ?? "";
  }, [refreshViewerSession]);

  const handleUnlockSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (unlocking) return;
    const trimmed = passcodeInput.trim();
    if (!trimmed) {
      setPasscodeFieldError("请输入 12 位访问授权码。");
      return;
    }

    setUnlocking(true);
    setPasscodeFieldError(null);
    unlockActiveRef.current = true;
    const seqAtSubmit = ++requestSeqRef.current;
    const unlockSeq = ++unlockSeqRef.current;
    pendingUnlockRevalidateRef.current = false;
    loadCtrlRef.current?.abort();
    unlockCtrlRef.current?.abort();
    const ctrl = new AbortController();
    unlockCtrlRef.current = ctrl;
    let handedOffToLoad = false;

    try {
      await unlockCreationSession(HARNESS_STUDY_SLUG, trimmed, {
        csrfToken: viewerSession?.csrfToken ?? "",
        refreshCsrfToken,
        signal: ctrl.signal,
      });
      if (
        !mountedRef.current ||
        unlockSeq !== unlockSeqRef.current ||
        seqAtSubmit !== requestSeqRef.current ||
        ctrl.signal.aborted
      ) {
        return;
      }
      handedOffToLoad = true;
      pendingUnlockRevalidateRef.current = false;
      setPasscodeInput("");
      // Immediately exit the lock form into loading state so slow GET /report/ cannot be aborted by duplicate submit
      setLockedCard(null);
      notifyCreationSessionUnlocked(
        HARNESS_STUDY_SLUG,
        syncSenderIdRef.current,
      );
      showToast({
        tone: "ok",
        text: "授权验证通过，实验看板与实时对话页已同步解锁。",
      });
      await loadReport(false);
    } catch (err) {
      if (
        isAbortLike(err) ||
        !mountedRef.current ||
        unlockSeq !== unlockSeqRef.current ||
        seqAtSubmit !== requestSeqRef.current ||
        ctrl.signal.aborted
      ) {
        return;
      }
      if (isCreationServiceUnavailable(err)) {
        clearConfidentialState();
        setLockedCard(null);
        setServiceUnavailable(true);
        return;
      }
      if (err instanceof CreationApiError && err.status === 404) {
        clearConfidentialState();
        setLockedCard(null);
        if (err.code === "not_found") {
          setNotFound(true);
        } else {
          setEndpointUpgrading(true);
        }
        return;
      }
      const msg =
        err instanceof CreationApiError
          ? err.message
          : "解锁请求失败，请检查网络后重试。";
      setPasscodeFieldError(msg);
      showToast({ tone: "error", text: msg });
    } finally {
      if (unlockCtrlRef.current === ctrl) {
        unlockCtrlRef.current = null;
      }
      if (mountedRef.current && unlockSeq === unlockSeqRef.current) {
        unlockActiveRef.current = false;
        setUnlocking(false);
        if (!handedOffToLoad && pendingUnlockRevalidateRef.current) {
          pendingUnlockRevalidateRef.current = false;
          void loadReport(true);
        }
      }
    }
  };

  const activeMetric: StudyMetricSpec | null = useMemo(() => {
    if (!report || report.metrics.length === 0) return null;
    return (
      report.metrics.find((m) => m.key === selectedMetricKey) ??
      report.metrics[0]
    );
  }, [report, selectedMetricKey]);

  const orderedScales = useMemo(
    () =>
      report ? [...report.scales].sort((a, b) => a.order - b.order) : [],
    [report],
  );

  const scaleById = useMemo(
    () => new Map(orderedScales.map((s) => [s.id, s])),
    [orderedScales],
  );

  const conditionById = useMemo(
    () => new Map((report?.conditions ?? []).map((c, idx) => [c.id, { c, idx }])),
    [report?.conditions],
  );

  const filteredTableCells = useMemo(() => {
    if (!report) return [];
    return [...report.cells]
      .filter((cell) => scaleFilter === null || cell.scaleId === scaleFilter)
      .sort((a, b) => {
        const sa = scaleById.get(a.scaleId)?.order ?? 0;
        const sb = scaleById.get(b.scaleId)?.order ?? 0;
        if (sa !== sb) return sa - sb;
        const ca = conditionById.get(a.conditionId)?.idx ?? 0;
        const cb = conditionById.get(b.conditionId)?.idx ?? 0;
        return ca - cb;
      });
  }, [conditionById, report, scaleById, scaleFilter]);

  const loginNextHref = `/accounts/login/?next=${encodeURIComponent(
    "/creation/harness-study",
  )}`;

  return (
    <PageTransition testId="page-creation-harness-study">
      <main className="harness-study-page">
        <div className="harness-study-inner">
          <div className="harness-navrow">
            <Link to="/creation" className="creation-session-back">
              ← 返回研究创作
            </Link>
            <div className="harness-nav-actions">
              {unlockedSession && (
                <span
                  className="creation-session-badge creation-session-badge--ok"
                  data-testid="harness-unlock-badge"
                >
                  ● {formatUnlockMethodLabel(unlockedSession.unlockMethod)}
                </span>
              )}
              {unlockedSession && !serviceUnavailable && (
                <button
                  type="button"
                  className="creation-session-action-btn"
                  disabled={refreshing}
                  data-testid="harness-refresh-btn"
                  onClick={() => void loadReport(true)}
                >
                  {refreshing ? "拉取中…" : "↻ 刷新看板"}
                </button>
              )}
              <Link
                to="/creation/online/harness-study"
                className="creation-session-action-btn"
                data-testid="harness-to-online-link"
              >
                前往实时对话流 →
              </Link>
            </div>
          </div>

          {serviceUnavailable && (
            <div
              className="creation-session-banner creation-session-banner--warn"
              role="status"
              data-testid="harness-maintenance-banner"
            >
              <strong>研究创作服务维护中</strong>
              <span>
                当前看板服务处于临时升级或热熔断维护状态，页面已安全清空本地缓存数据。
              </span>
              <button
                type="button"
                className="creation-online-retry-btn"
                onClick={() => void loadReport(false)}
              >
                立即重试连接
              </button>
            </div>
          )}

          {!serviceUnavailable && endpointUpgrading && (
            <div
              className="creation-session-banner creation-session-banner--warn"
              role="status"
              data-testid="harness-upgrading-banner"
            >
              <strong>实验看板接口同步升级中</strong>
              <span>后端新版本正在切换生效，请稍候片刻点击重试。</span>
              <button
                type="button"
                className="creation-online-retry-btn"
                onClick={() => void loadReport(false)}
              >
                重试加载
              </button>
            </div>
          )}

          {!serviceUnavailable && !endpointUpgrading && loadError && (
            <div
              className="creation-session-banner creation-session-banner--error"
              role="alert"
              data-testid="harness-load-error"
            >
              <strong>加载看板失败</strong>
              <span>{loadError}</span>
              <button
                type="button"
                className="creation-online-retry-btn"
                onClick={() => void loadReport(false)}
              >
                重新连接
              </button>
            </div>
          )}

          {loading && !unlockedSession && !lockedCard && !notFound && !serviceUnavailable && !endpointUpgrading && !loadError && (
            <div className="creation-stream-empty" data-testid="harness-loading">
              正在验证授权状态并加载研究看板…
            </div>
          )}

          {!serviceUnavailable && !endpointUpgrading && notFound && (
            <section
              className="creation-notfound-card"
              data-testid="harness-not-found"
            >
              <h1 className="creation-lock-title">未找到该研究看板</h1>
              <p className="creation-lock-sub">
                关联会话不存在、尚未发布，或仅对特定授权账号开放。如持有专属授权账号，请先登录后访问。
              </p>
              <div>
                {!viewerSession?.user ? (
                  <a href={loginNextHref} className="creation-session-back">
                    前往登录账号 →
                  </a>
                ) : (
                  <Link to="/creation" className="creation-session-back">
                    返回研究创作
                  </Link>
                )}
              </div>
            </section>
          )}

          {!serviceUnavailable && !endpointUpgrading && !notFound && lockedCard && !unlockedSession && (
            <section
              className="creation-lock-card"
              data-testid="harness-locked-card"
            >
              <h1 className="creation-lock-title">{lockedCard.title}</h1>
              <p className="creation-lock-sub">
                该阶段实验数据与可视化看板受访问授权保护，与实时对话同步页共用同一访问授权码（任一页解锁一次，两页即刻同步直读）。您也可登录已获授权的账号免输码查看。
              </p>

              <form
                className="creation-lock-form"
                onSubmit={(e) => void handleUnlockSubmit(e)}
                noValidate
              >
                <label
                  htmlFor="harness-passcode-input"
                  className="creation-lock-label"
                >
                  访问授权码
                </label>
                <div className="creation-lock-input-row">
                  <input
                    id="harness-passcode-input"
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
                      if (passcodeFieldError) setPasscodeFieldError(null);
                    }}
                  />
                  <button
                    type="submit"
                    className="creation-lock-submit"
                    disabled={unlocking}
                  >
                    {unlocking ? "验证中…" : "解锁看板"}
                  </button>
                </div>
                {passcodeFieldError && (
                  <p
                    className="creation-field-error"
                    role="alert"
                    data-testid="harness-passcode-error"
                  >
                    {passcodeFieldError}
                  </p>
                )}
              </form>

              {!viewerSession?.user && (
                <p className="creation-lock-hint">
                  持有专属查看账号？{" "}
                  <a href={loginNextHref} className="creation-lock-login-link">
                    登录账号直接查看 →
                  </a>
                </p>
              )}
            </section>
          )}

          {!serviceUnavailable && !endpointUpgrading && !notFound && unlockedSession && !report && (
            <section
              className="creation-notfound-card"
              data-testid="harness-empty-report"
            >
              <h1 className="creation-lock-title">{unlockedSession.title}</h1>
              <p className="creation-lock-sub">
                当前会话暂无已发布的研究看板数据（或上一版阶段报告已撤下等待更新）。您可以先前往实时对话页查看最新会话进展。
              </p>
              <div className="harness-nav-actions">
                <button
                  type="button"
                  className="creation-session-action-btn"
                  onClick={() => void loadReport(true)}
                >
                  ↻ 重新检查
                </button>
                <Link
                  to="/creation/online/harness-study"
                  className="creation-session-action-btn"
                >
                  打开实时对话页 →
                </Link>
              </div>
            </section>
          )}

          {!serviceUnavailable && !endpointUpgrading && !notFound && unlockedSession && report && activeMetric && (
            <>
              <header
                className="harness-hero-card"
                data-testid="harness-report-hero"
              >
                <div className="harness-hero-meta">
                  <span className="harness-eyebrow-pill">
                    {report.overview.badge}
                  </span>
                  <span className="harness-revision-tag">
                    {reportMeta
                      ? `Rev #${reportMeta.reportRevision} · 更新于 ${formatUpdatedTime(reportMeta.updatedAt)}`
                      : `生成于 ${formatUpdatedTime(report.generatedAt)}`}
                  </span>
                </div>

                <h1 className="harness-title">{report.overview.title}</h1>
                <p className="harness-question">{report.overview.question}</p>

                <div className="harness-stats-grid" aria-label="阶段核心统计概览">
                  {report.overview.stats.map((st) => (
                    <div
                      key={st.id}
                      className={`harness-stat-tile harness-tone--${st.tone}`}
                    >
                      <span className="harness-stat-label">{st.label}</span>
                      <strong className="harness-stat-value">{st.value}</strong>
                      {st.hint && (
                        <span className="harness-stat-hint">{st.hint}</span>
                      )}
                    </div>
                  ))}
                </div>

                <div className="harness-spine-grid" aria-label="递进研究主线">
                  {report.overview.spine.map((sp) => (
                    <article key={sp.id} className="harness-spine-card">
                      <span className="harness-spine-step">{sp.step}</span>
                      <h2 className="harness-spine-title">{sp.title}</h2>
                      <p className="harness-spine-summary">{sp.summary}</p>
                    </article>
                  ))}
                </div>
              </header>

              <nav className="harness-jump-bar" aria-label="看板章节快速定位">
                <span className="harness-jump-label">快速跳转：</span>
                <a href="#sec-trends" className="harness-jump-btn">
                  规模×机制趋势图
                </a>
                <a href="#sec-frontier" className="harness-jump-btn">
                  开销性价比图
                </a>
                <a href="#sec-matrix" className="harness-jump-btn">
                  全量数据总表
                </a>
                {report.comparisonGroups.length > 0 && (
                  <a href="#sec-ablations" className="harness-jump-btn">
                    专项消融对照
                  </a>
                )}
                {report.qualityAudit.dimensions.length > 0 && (
                  <a href="#sec-audit" className="harness-jump-btn">
                    多维质量审计
                  </a>
                )}
                {report.findings.length > 0 && (
                  <a href="#sec-findings" className="harness-jump-btn">
                    核心现象与结论
                  </a>
                )}
                {report.nextDirections.length > 0 && (
                  <a href="#sec-directions" className="harness-jump-btn">
                    后续可挖方向
                  </a>
                )}
                <a href="#sec-timeline" className="harness-jump-btn">
                  反馈脉络与阶段日志
                </a>
              </nav>

              <section id="sec-trends" className="harness-section">
                <div className="harness-section-head">
                  <span className="harness-section-kicker">
                    VISUAL EXPLORER · SCALE × MECHANISM
                  </span>
                  <h2 className="harness-section-title">
                    模型规模 × 协作机制交互趋势图
                  </h2>
                  <p className="harness-section-desc">
                    点击下方指标胶囊可切换不同观测维度，悬停或点击图中任意数据点可查看完整标准差、样本数与诊断说明。
                  </p>
                </div>

                <div
                  className="harness-filter-row"
                  role="tablist"
                  aria-label="切换观测指标"
                >
                  {report.metrics.map((m) => {
                    const isAct = m.key === activeMetric.key;
                    return (
                      <button
                        key={m.key}
                        type="button"
                        role="tab"
                        aria-selected={isAct}
                        data-testid={`metric-tab-${m.key}`}
                        className={`harness-pill-btn${isAct ? " is-active" : ""}`}
                        onClick={() => setSelectedMetricKey(m.key)}
                      >
                        {m.shortLabel}
                      </button>
                    );
                  })}
                </div>

                {activeMetric.description && (
                  <p className="harness-metric-note">
                    <strong>{activeMetric.label}</strong>：
                    {activeMetric.description}
                  </p>
                )}

                <ScaleMechanismChart
                  report={report}
                  selectedMetric={activeMetric}
                />
              </section>

              <section id="sec-frontier" className="harness-section">
                <div className="harness-section-head">
                  <span className="harness-section-kicker">
                    COST EFFICIENCY · LOG10 COMPUTE
                  </span>
                  <h2 className="harness-section-title">
                    推理开销（{report.computeUnit}）与「{activeMetric.shortLabel}」性价比分布
                  </h2>
                  <p className="harness-section-desc">
                    横轴为单条完整轨迹消耗的 {report.computeUnit}（对数刻度），同尺寸模型随机制递进以细线串联；点击右侧关键节点卡片可在图中高亮定位。
                  </p>
                </div>

                <ComputeFrontierChart
                  report={report}
                  selectedMetric={activeMetric}
                />
              </section>

              <section id="sec-matrix" className="harness-section">
                <div className="harness-section-head">
                  <span className="harness-section-kicker">
                    COMPLETE LEDGER · FILTERABLE MATRIX
                  </span>
                  <h2 className="harness-section-title">
                    机制释义与全量实验数据矩阵
                  </h2>
                </div>

                <div className="harness-glossary-grid" aria-label="实验条件通俗释义">
                  {report.conditions.map((cond) => (
                    <div key={cond.id} className="harness-glossary-card">
                      <span className="harness-glossary-title">
                        {cond.label}
                      </span>
                      <p className="harness-glossary-desc">
                        {cond.description}
                      </p>
                    </div>
                  ))}
                </div>

                <div
                  className="harness-filter-row"
                  role="group"
                  aria-label="按模型规模筛选数据表"
                >
                  <button
                    type="button"
                    data-testid="scale-filter-reset"
                    className={`harness-pill-btn${
                      scaleFilter === null ? " is-active" : ""
                    }`}
                    onClick={() => setScaleFilter(null)}
                  >
                    全部规模（{report.cells.length}）
                  </button>
                  {orderedScales.map((sc) => (
                    <button
                      key={sc.id}
                      type="button"
                      data-testid={`scale-filter-${sc.id}`}
                      className={`harness-pill-btn${
                        scaleFilter === sc.id ? " is-active" : ""
                      }`}
                      onClick={() => setScaleFilter(sc.id)}
                    >
                      {sc.label}
                    </button>
                  ))}
                </div>

                <div className="harness-table-scroll">
                  <table
                    className="harness-table"
                    data-testid="harness-master-table"
                  >
                    <thead>
                      <tr>
                        <th scope="col">规模 / 架构</th>
                        <th scope="col">机制条件</th>
                        {report.metrics.map((m) => (
                          <th key={m.key} scope="col">
                            {m.shortLabel}
                          </th>
                        ))}
                        <th scope="col">推理开销（{report.computeUnit}）</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredTableCells.map((cell) => {
                        const sc = scaleById.get(cell.scaleId);
                        const cd = conditionById.get(cell.conditionId)?.c;
                        return (
                          <tr
                            key={`${cell.scaleId}::${cell.conditionId}`}
                            className={`harness-row--${cell.tone}`}
                          >
                            <td>
                              <strong>{sc?.label ?? cell.scaleId}</strong>
                              {sc?.archTag && (
                                <span className="harness-cell-note">
                                  {sc.archTag}
                                </span>
                              )}
                            </td>
                            <td>
                              <span>{cd?.shortLabel ?? cell.conditionId}</span>
                              {cell.note && (
                                <span className="harness-cell-note">
                                  {cell.note}
                                </span>
                              )}
                            </td>
                            {report.metrics.map((m) => {
                              const v = getOwnFiniteNumber(cell.values, m.key);
                              const sd = getOwnFiniteNumber(cell.stdDevs, m.key);
                              return (
                                <td key={m.key} className="harness-num-cell">
                                  {v !== undefined
                                    ? `${formatMetricValue(v, m)}${
                                        sd !== undefined
                                          ? ` ± ${sd.toFixed(m.precision)}`
                                          : ""
                                      }`
                                    : "—"}
                                </td>
                              );
                            })}
                            <td className="harness-num-cell">
                              {formatComputeValue(cell.compute)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>

              {report.comparisonGroups.length > 0 && (
                <section id="sec-ablations" className="harness-section">
                  <div className="harness-section-head">
                    <span className="harness-section-kicker">
                      CONTROLLED ABLATIONS · MECHANISM ISOLATION
                    </span>
                    <h2 className="harness-section-title">
                      专项机制拆解与正交消融对照
                    </h2>
                  </div>

                  <div className="harness-ablation-list">
                    {report.comparisonGroups.map((cg) => (
                      <article key={cg.id} className="harness-ablation-card">
                        <span className="harness-card-tag">{cg.tag}</span>
                        <h3 className="harness-ablation-title">{cg.title}</h3>
                        <p className="harness-ablation-q">{cg.question}</p>

                        <div className="harness-table-scroll">
                          <table className="harness-table">
                            <thead>
                              <tr>
                                {cg.columns.map((col, idx) => (
                                  <th key={idx} scope="col">
                                    {col}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {cg.rows.map((rw) => (
                                <tr
                                  key={rw.id}
                                  className={`harness-row--${rw.tone}`}
                                >
                                  {rw.cells.map((txt, idx) => (
                                    <td
                                      key={idx}
                                      className={
                                        idx > 0 ? "harness-num-cell" : undefined
                                      }
                                    >
                                      {txt}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>

                        <p
                          className={`harness-takeaway-box harness-tone--${cg.tone}`}
                        >
                          {cg.takeaway}
                        </p>
                      </article>
                    ))}
                  </div>
                </section>
              )}

              {report.qualityAudit.dimensions.length > 0 &&
                report.qualityAudit.rows.length > 0 && (
                  <section id="sec-audit" className="harness-section">
                    <div className="harness-section-head">
                      <span className="harness-section-kicker">
                        BEYOND BENCHMARK · MULTIDIMENSIONAL AUDIT
                      </span>
                      <h2 className="harness-section-title">
                        {report.qualityAudit.title}
                      </h2>
                      {report.qualityAudit.summary && (
                        <p className="harness-section-desc">
                          {report.qualityAudit.summary}
                        </p>
                      )}
                    </div>

                    <QualityAuditBars audit={report.qualityAudit} />
                  </section>
                )}

              {report.findings.length > 0 && (
                <section id="sec-findings" className="harness-section">
                  <div className="harness-section-head">
                    <span className="harness-section-kicker">
                      EMPIRICAL FINDINGS · PHENOMENA &amp; MECHANISMS
                    </span>
                    <h2 className="harness-section-title">
                      核心实验现象、底层原因与阶段结论
                    </h2>
                  </div>

                  <div className="harness-cards-stack">
                    {report.findings.map((fn) => (
                      <article
                        key={fn.id}
                        className={`harness-finding-card harness-tone--${fn.tone}`}
                      >
                        <div className="harness-card-head">
                          <span className="harness-card-tag">{fn.tag}</span>
                        </div>
                        <h3 className="harness-card-title">{fn.title}</h3>
                        <div className="harness-triad-grid">
                          <div className="harness-triad-cell">
                            <span className="harness-triad-label">
                              观测现象
                            </span>
                            <p className="harness-triad-text">
                              {fn.phenomenon}
                            </p>
                          </div>
                          <div className="harness-triad-cell">
                            <span className="harness-triad-label">
                              底层机制原因
                            </span>
                            <p className="harness-triad-text">{fn.cause}</p>
                          </div>
                          <div className="harness-triad-cell">
                            <span className="harness-triad-label">
                              阶段结论
                            </span>
                            <p className="harness-triad-text">
                              {fn.conclusion}
                            </p>
                          </div>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              )}

              {report.nextDirections.length > 0 && (
                <section id="sec-directions" className="harness-section">
                  <div className="harness-section-head">
                    <span className="harness-section-kicker">
                      NEXT STAGE MENU · CANDIDATE DIRECTIONS
                    </span>
                    <h2 className="harness-section-title">
                      下一阶段候选可挖方向与开销评估（待讨论拍板）
                    </h2>
                    <p className="harness-section-desc">
                      以下各候选方向均在当前剩余预算内独立估算开销与对照方案，供讨论确认优先级后再按序启动实验。
                    </p>
                  </div>

                  <div className="harness-cards-stack">
                    {report.nextDirections.map((dr) => (
                      <article
                        key={dr.id}
                        className={`harness-direction-card harness-tone--${dr.tone}`}
                      >
                        <div className="harness-card-head">
                          <span className="harness-card-tag">{dr.tag}</span>
                          {dr.budgetEstimate && (
                            <span className="harness-budget-pill">
                              预估开销：{dr.budgetEstimate}
                            </span>
                          )}
                        </div>
                        <h3 className="harness-card-title">{dr.title}</h3>
                        <div className="harness-triad-grid">
                          <div className="harness-triad-cell">
                            <span className="harness-triad-label">
                              待验证核心问题
                            </span>
                            <p className="harness-triad-text">{dr.question}</p>
                          </div>
                          <div className="harness-triad-cell">
                            <span className="harness-triad-label">
                              受控实验设计
                            </span>
                            <p className="harness-triad-text">{dr.design}</p>
                          </div>
                          <div className="harness-triad-cell">
                            <span className="harness-triad-label">
                              预期科学价值与信号
                            </span>
                            <p className="harness-triad-text">
                              {dr.expectedSignal}
                            </p>
                          </div>
                        </div>
                      </article>
                    ))}
                  </div>
                </section>
              )}

              <section id="sec-timeline" className="harness-section">
                <div className="harness-section-head">
                  <span className="harness-section-kicker">
                    CHRONOLOGY · GUIDANCE &amp; DATED MILESTONES
                  </span>
                  <h2 className="harness-section-title">
                    指导意见脉络与按日期推进的阶段记录
                  </h2>
                </div>

                <div className="harness-dual-timeline">
                  {report.feedbackTimeline.length > 0 && (
                    <div className="harness-timeline-col">
                      <h3 className="harness-col-subtitle">
                        历次指导反馈与研究对齐
                      </h3>
                      {report.feedbackTimeline.map((fb) => (
                        <article key={fb.id} className="harness-timeline-item">
                          <div className="harness-timeline-top">
                            <span className="harness-date-badge">
                              {fb.date}
                            </span>
                            <span className="harness-stage-chip">
                              {fb.stage}
                            </span>
                          </div>
                          <p className="harness-timeline-body">{fb.summary}</p>
                          <p className="harness-timeline-impact">
                            <strong>研究落点：</strong>
                            {fb.impact}
                          </p>
                        </article>
                      ))}
                    </div>
                  )}

                  <div className="harness-timeline-col">
                    <h3 className="harness-col-subtitle">
                      阶段里程碑更新记录（按日期倒序追加）
                    </h3>
                    {report.milestones.map((ms) => (
                      <article key={ms.id} className="harness-timeline-item">
                        <div className="harness-timeline-top">
                          <span className="harness-date-badge">{ms.date}</span>
                          <span className="harness-stage-chip">{ms.badge}</span>
                        </div>
                        <h4 className="harness-timeline-title">{ms.title}</h4>
                        <p className="harness-timeline-body">{ms.summary}</p>
                        {ms.highlights.length > 0 && (
                          <ul className="harness-highlight-list">
                            {ms.highlights.map((hl, idx) => (
                              <li key={idx}>{hl}</li>
                            ))}
                          </ul>
                        )}
                      </article>
                    ))}
                  </div>
                </div>
              </section>
            </>
          )}
        </div>
      </main>
    </PageTransition>
  );
}
