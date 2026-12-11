import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { PageTransition } from "../components/PageTransition";
import { isAbortLike } from "../data/comments";
import {
  CreationApiError,
  fetchCreationSessions,
  formatEffectiveStatusLabel,
  formatSourceToolLabel,
  formatUnlockMethodLabel,
  isCreationServiceUnavailable,
  type PublicSessionCard,
} from "../data/creation";
import { useSession } from "../session/SessionProvider";
import "./CreationOnline.css";

const MAINT_BACKOFF_STEPS_MS = [15_000, 30_000, 60_000] as const;
const LIST_POLL_INTERVAL_MS = 30_000;

function formatTimestamp(iso: string | null): string {
  if (!iso) return "暂无记录";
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

export default function CreationOnline() {
  const { status: sessionStatus, session: viewerSession } = useSession();
  const viewerUserId = viewerSession?.user?.id ?? null;

  const [sessions, setSessions] = useState<PublicSessionCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [serviceUnavailable, setServiceUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);

  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const activeCtrlRef = useRef<AbortController | null>(null);
  const maintTimerRef = useRef<number | null>(null);
  const maintStepRef = useRef(0);
  const serviceUnavailableRef = useRef(false);

  const clearMaintTimer = useCallback(() => {
    if (maintTimerRef.current !== null) {
      window.clearTimeout(maintTimerRef.current);
      maintTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    document.title = "王景宏 · 研究创作 · 实时同步";
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeCtrlRef.current?.abort();
      clearMaintTimer();
    };
  }, [clearMaintTimer]);

  const loadListRef = useRef<((silent?: boolean, fromMaintProbe?: boolean) => Promise<void>) | null>(
    null,
  );

  const scheduleMaintRetry = useCallback(
    (expectedEpoch: number) => {
      clearMaintTimer();
      const delay =
        MAINT_BACKOFF_STEPS_MS[
          Math.min(maintStepRef.current, MAINT_BACKOFF_STEPS_MS.length - 1)
        ];
      maintStepRef.current += 1;
      maintTimerRef.current = window.setTimeout(() => {
        maintTimerRef.current = null;
        if (!mountedRef.current || expectedEpoch !== epochRef.current) return;
        void loadListRef.current?.(true, true);
      }, delay);
    },
    [clearMaintTimer],
  );

  const loadList = useCallback(
    async (silent = false, fromMaintProbe = false) => {
      clearMaintTimer();
      activeCtrlRef.current?.abort();
      const ctrl = new AbortController();
      activeCtrlRef.current = ctrl;
      const epoch = epochRef.current + 1;
      epochRef.current = epoch;

      if (!silent) {
        setLoading(true);
      }
      setLoadError(null);

      try {
        const list = await fetchCreationSessions(ctrl.signal);
        if (!mountedRef.current || ctrl.signal.aborted || epoch !== epochRef.current) {
          return;
        }
        maintStepRef.current = 0;
        serviceUnavailableRef.current = false;
        setServiceUnavailable(false);
        setSessions(list);
      } catch (err: unknown) {
        if (!mountedRef.current || isAbortLike(err, ctrl.signal) || epoch !== epochRef.current) {
          return;
        }
        if (
          isCreationServiceUnavailable(err) ||
          fromMaintProbe ||
          serviceUnavailableRef.current
        ) {
          serviceUnavailableRef.current = true;
          setServiceUnavailable(true);
          setSessions([]);
          setLoadError(null);
          scheduleMaintRetry(epoch);
          return;
        }
        if (!silent) {
          setLoadError(
            err instanceof CreationApiError
              ? err.message
              : "加载研究会话列表失败，请稍后重试。",
          );
        }
      } finally {
        if (mountedRef.current && activeCtrlRef.current === ctrl) {
          activeCtrlRef.current = null;
          setLoading(false);
        }
      }
    },
    [clearMaintTimer, scheduleMaintRetry],
  );

  loadListRef.current = loadList;

  // 初次加载与账号切换（匿名 <-> 已登录）重拉列表
  const prevUserIdRef = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    if (sessionStatus === "loading") return;
    if (prevUserIdRef.current !== undefined && prevUserIdRef.current !== viewerUserId) {
      setSessions([]);
    }
    prevUserIdRef.current = viewerUserId;
    void loadList(false, false);
  }, [sessionStatus, viewerUserId, reloadSeq, loadList]);

  // 正常态后台轻量状态轮询（30s）
  useEffect(() => {
    if (serviceUnavailable || sessionStatus === "loading") return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadList(true, false);
    }, LIST_POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [serviceUnavailable, sessionStatus, loadList]);

  return (
    <PageTransition testId="page-creation-online">
      <main className="creation-online-page">
        <div className="creation-online-inner">
          <div className="creation-online-topbar">
            <Link to="/creation" className="creation-online-back">
              ← 返回研究创作
            </Link>
            <button
              type="button"
              className="creation-online-refresh"
              disabled={loading}
              onClick={() => setReloadSeq((n) => n + 1)}
            >
              {loading ? "同步中…" : "↻ 刷新状态"}
            </button>
          </div>

          <header className="creation-online-hero">
            <span className="creation-online-eyebrow">LIVE RESEARCH SESSIONS</span>
            <h1 className="creation-online-headline">实时同步会话</h1>
            <p className="creation-online-subtitle">
              实时同步正在推进的课题研究与代码实验会话；任务结束后的历史会话亦永久保留供随时查阅
            </p>
          </header>

          {serviceUnavailable && (
            <div
              className="creation-online-banner creation-online-banner--warn"
              role="status"
              data-testid="creation-maintenance-banner"
            >
              <strong>研究创作实时同步服务维护中</strong>
              <span>
                后端同步通道正在升级或临时熔断维护，页面将按指数退避自动重连恢复，请稍候。
              </span>
              <button
                type="button"
                className="creation-online-retry-btn"
                disabled={loading}
                onClick={() => setReloadSeq((n) => n + 1)}
              >
                立即重试连接
              </button>
            </div>
          )}

          {!serviceUnavailable && loadError && (
            <div
              className="creation-online-banner creation-online-banner--error"
              role="alert"
              data-testid="creation-online-error"
            >
              <strong>会话列表加载异常</strong>
              <span>{loadError}</span>
              <button
                type="button"
                className="creation-online-retry-btn"
                onClick={() => setReloadSeq((n) => n + 1)}
              >
                立即重试
              </button>
            </div>
          )}

          {!serviceUnavailable && !loadError && !loading && sessions.length === 0 && (
            <div className="creation-online-empty" data-testid="creation-online-empty">
              <strong>当前暂无公开列出的研究会话</strong>
              <span>
                如持有特定课题的直达链接或专属授权账号，可直接通过会话链接访问，或先
                {" "}
                <a
                  href={`/accounts/login/?next=${encodeURIComponent("/creation/online")}`}
                  className="session-md-link"
                >
                  登录专属账号
                </a>
                。
              </span>
            </div>
          )}

          {!serviceUnavailable && sessions.length > 0 && (
            <section className="creation-online-list" aria-label="同步研究会话列表">
              {sessions.map((item) => {
                const locked = item.requiresPasscode && !item.unlocked;
                return (
                  <Link
                    key={item.slug}
                    to={`/creation/online/${encodeURIComponent(item.slug)}`}
                    className="creation-session-card"
                    data-testid={`creation-session-card-${item.slug}`}
                  >
                    <div className="creation-session-card-head">
                      <div className="creation-session-badges">
                        <span
                          className={`creation-status-chip creation-status-chip--${item.effectiveStatus}`}
                        >
                          <span className="creation-status-dot" aria-hidden="true" />
                          {formatEffectiveStatusLabel(item.effectiveStatus)}
                        </span>
                        <span className="creation-tool-chip">
                          {formatSourceToolLabel(item.sourceTool)}
                        </span>
                        <span
                          className={`creation-access-chip${locked ? " is-locked" : ""}`}
                        >
                          {locked
                            ? "需授权码或授权账号"
                            : formatUnlockMethodLabel(item.unlockMethod)}
                        </span>
                        {typeof item.isPublished === "boolean" && (
                          <span className="creation-owner-chip">
                            {item.isPublished ? "已发布" : "未发布"} ·{" "}
                            {item.isListed ? "列表可见" : "未列出"}
                          </span>
                        )}
                      </div>
                    </div>

                    <h2 className="creation-session-card-title">{item.title}</h2>
                    {item.subtitle && (
                      <p className="creation-session-card-sub">{item.subtitle}</p>
                    )}

                    <div className="creation-session-card-meta">
                      <div className="creation-session-meta-items">
                        {item.workspaceLabel && (
                          <span className="creation-session-mono">
                            {item.workspaceLabel}
                          </span>
                        )}
                        <span>累计 {item.stepCount} 步</span>
                        <span>
                          最近活跃：{formatTimestamp(item.lastActivityAt ?? item.lastHeartbeatAt)}
                        </span>
                      </div>
                      <span className="creation-session-enter">
                        {locked ? "验证并查看 →" : "进入实时终端 →"}
                      </span>
                    </div>
                  </Link>
                );
              })}
            </section>
          )}
        </div>
      </main>
    </PageTransition>
  );
}
