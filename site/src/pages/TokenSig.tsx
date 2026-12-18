import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { PageTransition } from "../components/PageTransition";
import { useToast } from "../components/ToastProvider";
import { TokenSigAccountSection } from "../components/tokensig/TokenSigAccountSection";
import { TokenSigPreviewStudio } from "../components/tokensig/TokenSigPreviewStudio";
import {
  DEFAULT_PREVIEW_ICON_KEY,
  DEFAULT_REDIRECT_URL,
  DEFAULT_TEMPLATE,
  MAX_TEMPLATE_LENGTH,
  SAMPLE_TOTALS,
  TOKENSIG_REPO_URL,
  TOKENSIG_SERVER_ORIGIN,
  TokenSigApiError,
  deleteTokenSigDevice,
  fetchTokenSigMe,
  formatShanghaiDate,
  initTokenSigProfile,
  inspectRedirectUrl,
  isServiceUnavailableError,
  isValidIconKeyInput,
  msUntilNextShanghaiMidnight,
  renderSignaturePreview,
  rotateTokenSigWriteToken,
  updateTokenSigProfile,
  type TokenSigDevice,
  type TokenSigProfile,
  type TokenSigUnit,
} from "../data/tokensig";
import { isAbortLike, type SessionUser, type ViewerSession } from "../data/comments";
import { useSession, type SessionStatus } from "../session/SessionProvider";
import "./TokenSig.css";

type ActiveMutation = "init" | "save" | "rotate" | `delete:${string}` | null;

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级到临时文本域复制
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

interface TokenSigWorkspaceProps {
  sessionStatus: SessionStatus;
  user: SessionUser | null;
  csrfToken: string;
  refreshSession: () => Promise<ViewerSession | null>;
}

/** 按稳定 userId 挂载的独立工作区：切换账号时 React 同步卸载旧状态，杜绝跨账号密钥或草稿闪现。 */
function TokenSigWorkspace({
  sessionStatus,
  user,
  csrfToken,
  refreshSession,
}: TokenSigWorkspaceProps) {
  const userId = user?.id ?? null;
  const { showToast, dismissToast } = useToast();
  const lastToastIdRef = useRef<string | null>(null);

  const notify = useCallback(
    (input: Parameters<typeof showToast>[0]) => {
      const id = showToast(input);
      lastToastIdRef.current = id || null;
      return id;
    },
    [showToast],
  );

  const [template, setTemplate] = useState(DEFAULT_TEMPLATE);
  const [unit, setUnit] = useState<TokenSigUnit>("en");
  const [iconKey, setIconKey] = useState(DEFAULT_PREVIEW_ICON_KEY);
  const [redirectUrl, setRedirectUrl] = useState(DEFAULT_REDIRECT_URL);
  const [shanghaiDateKey, setShanghaiDateKey] = useState(() => formatShanghaiDate());
  const dirtyRef = useRef(false);
  const templateRef = useRef(template);
  templateRef.current = template;

  const [loadingMe, setLoadingMe] = useState(false);
  const [meLoaded, setMeLoaded] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [serviceUnavailable, setServiceUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [profile, setProfile] = useState<TokenSigProfile | null>(null);
  const [devices, setDevices] = useState<TokenSigDevice[]>([]);

  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [activeMutation, setActiveMutation] = useState<ActiveMutation>(null);
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);

  // 单调递增代数：任何写操作递增并中止在途 GET，确保过期 GET 绝不覆盖最新写结果
  const requestGenRef = useRef(0);
  const activeGetCtrlRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeGetCtrlRef.current?.abort();
    };
  }, []);

  const isMutating = activeMutation !== null;

  const syncFormFromProfile = useCallback((nextProfile: TokenSigProfile) => {
    setTemplate(nextProfile.template || DEFAULT_TEMPLATE);
    setUnit(nextProfile.unit === "zh" ? "zh" : "en");
    setIconKey(nextProfile.iconKey || "");
    setRedirectUrl(nextProfile.redirectUrl || DEFAULT_REDIRECT_URL);
    dirtyRef.current = false;
  }, []);

  useEffect(() => {
    if (sessionStatus === "loading" || userId === null) {
      setLoadingMe(false);
      return;
    }

    activeGetCtrlRef.current?.abort();
    const ctrl = new AbortController();
    activeGetCtrlRef.current = ctrl;
    const genAtStart = requestGenRef.current;

    setLoadingMe(true);
    setLoadError(null);
    setServiceUnavailable(false);

    fetchTokenSigMe(ctrl.signal)
      .then((res) => {
        if (
          !mountedRef.current ||
          ctrl.signal.aborted ||
          requestGenRef.current !== genAtStart
        ) {
          return;
        }
        setProfile(res.profile);
        setDevices(res.devices);
        setMeLoaded(true);
        if (res.profile && !dirtyRef.current) {
          syncFormFromProfile(res.profile);
        }
      })
      .catch((error: unknown) => {
        if (
          !mountedRef.current ||
          isAbortLike(error, ctrl.signal) ||
          requestGenRef.current !== genAtStart
        ) {
          return;
        }
        if (isServiceUnavailableError(error)) {
          setServiceUnavailable(true);
          setProfile(null);
          setDevices([]);
          return;
        }
        setLoadError(
          error instanceof TokenSigApiError
            ? error.message
            : "加载 tokenSig 配置失败，请稍后重试。",
        );
      })
      .finally(() => {
        if (mountedRef.current && activeGetCtrlRef.current === ctrl) {
          activeGetCtrlRef.current = null;
          setLoadingMe(false);
        }
      });

    return () => {
      ctrl.abort();
    };
  }, [sessionStatus, userId, reloadSeq, syncFormFromProfile]);

  const ensureCsrfToken = useCallback(async (): Promise<string> => {
    if (csrfToken) return csrfToken;
    const latest = await refreshSession();
    return latest?.csrfToken ?? "";
  }, [csrfToken, refreshSession]);

  /** 统一写请求守卫：互斥并发写、中止在途 GET、递增代数、统一错误归类。 */
  const runWrite = useCallback(
    async (
      kind: Exclude<ActiveMutation, null>,
      fallbackMessage: string,
      action: (token: string) => Promise<void>,
    ) => {
      if (isMutating || serviceUnavailable || userId === null) return;
      activeGetCtrlRef.current?.abort();
      activeGetCtrlRef.current = null;
      requestGenRef.current += 1;
      setLoadingMe(false);
      setActiveMutation(kind);
      if (lastToastIdRef.current) {
        dismissToast(lastToastIdRef.current);
        lastToastIdRef.current = null;
      }

      try {
        const token = await ensureCsrfToken();
        if (!mountedRef.current) return;
        if (!token) {
          notify({ tone: "error", text: "会话凭据缺失，请刷新页面后重试。" });
          return;
        }
        await action(token);
      } catch (error: unknown) {
        if (!mountedRef.current) return;
        if (isServiceUnavailableError(error)) {
          setServiceUnavailable(true);
          return;
        }
        if (
          error instanceof TokenSigApiError &&
          (error.code === "device_not_found" ||
            error.code === "profile_not_found" ||
            error.code === "already_initialized")
        ) {
          notify({ tone: "error", text: error.message });
          setReloadSeq((n) => n + 1);
          return;
        }
        notify({
          tone: "error",
          text: error instanceof TokenSigApiError ? error.message : fallbackMessage,
        });
      } finally {
        if (mountedRef.current) {
          setActiveMutation(null);
        }
      }
    },
    [dismissToast, ensureCsrfToken, isMutating, notify, serviceUnavailable, userId],
  );

  const activeTotals = useMemo(() => {
    if (profile && (profile.deviceCount > 0 || profile.totals.all > 0)) {
      return profile.totals;
    }
    return SAMPLE_TOTALS;
  }, [profile]);

  const usingSampleTotals =
    !profile || (profile.deviceCount === 0 && profile.totals.all === 0);

  useEffect(() => {
    let timerId: number | null = null;
    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };
    const syncDate = () => {
      const nextKey = formatShanghaiDate();
      setShanghaiDateKey((prev) => (prev === nextKey ? prev : nextKey));
    };
    const scheduleNext = () => {
      clearTimer();
      timerId = window.setTimeout(() => {
        syncDate();
        scheduleNext();
      }, msUntilNextShanghaiMidnight());
    };
    const resyncAndReschedule = () => {
      syncDate();
      scheduleNext();
    };
    const handleVisible = () => {
      if (document.visibilityState === "visible") {
        resyncAndReschedule();
      }
    };
    scheduleNext();
    document.addEventListener("visibilitychange", handleVisible);
    window.addEventListener("focus", resyncAndReschedule);
    return () => {
      clearTimer();
      document.removeEventListener("visibilitychange", handleVisible);
      window.removeEventListener("focus", resyncAndReschedule);
    };
  }, []);

  const previewTitle = useMemo(() => {
    void shanghaiDateKey;
    return renderSignaturePreview(template, unit, activeTotals);
  }, [template, unit, activeTotals, shanghaiDateKey]);

  const redirectCheck = useMemo(() => inspectRedirectUrl(redirectUrl), [redirectUrl]);
  const iconKeyValid = useMemo(() => isValidIconKeyInput(iconKey), [iconKey]);

  const cliServerOrigin =
    typeof window !== "undefined" &&
    window.location.origin &&
    window.location.origin !== "null"
      ? window.location.origin
      : TOKENSIG_SERVER_ORIGIN;

  const cliInitCommands = `git clone ${TOKENSIG_REPO_URL}.git && cd tokenSig\nnode ./bin/tokensig.mjs init --server ${cliServerOrigin}`;

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyText(text);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedTarget(id);
      window.setTimeout(() => {
        if (!mountedRef.current) return;
        setCopiedTarget((prev) => (prev === id ? null : prev));
      }, 2000);
    } else {
      notify({ tone: "error", text: "复制失败，请手动选中复制。" });
    }
  };

  const handleAppendVariable = (variableToken: string) => {
    const prev = templateRef.current;
    const next = prev ? `${prev} ${variableToken}` : variableToken;
    if (next.length > MAX_TEMPLATE_LENGTH) {
      notify({
        tone: "error",
        text: `签名文案最多 ${MAX_TEMPLATE_LENGTH} 字，当前剩余空间不足以插入 ${variableToken}。`,
      });
      return;
    }
    dirtyRef.current = true;
    templateRef.current = next;
    setTemplate(next);
  };

  const handleInitProfile = () =>
    runWrite("init", "开通失败，请稍后重试。", async (token) => {
      const res = await initTokenSigProfile(token);
      if (!mountedRef.current) return;
      setProfile(res.profile);
      setDevices(res.devices);
      setMeLoaded(true);
      if (!dirtyRef.current) {
        syncFormFromProfile(res.profile);
      }
      setRevealedToken(res.writeToken);
      notify({
        tone: "ok",
        text: dirtyRef.current
          ? "已开通 tokenSig 服务，请保存下方一次性写入密钥；点击「保存配置到云端」即可应用你刚才调试的配置。"
          : "已成功开通 tokenSig 服务，请立即保存下方一次性写入密钥。",
      });
    });

  const handleSaveConfig = (event: React.FormEvent) => {
    event.preventDefault();
    if (!profile || profile.isSuspended || !iconKeyValid) return;
    void runWrite("save", "保存配置失败，请检查输入后重试。", async (token) => {
      const res = await updateTokenSigProfile(token, {
        template: template.trim(),
        unit,
        iconKey: iconKey.trim(),
        redirectUrl: redirectUrl.trim(),
      });
      if (!mountedRef.current) return;
      if (res.profile) {
        setProfile(res.profile);
        syncFormFromProfile(res.profile);
      }
      setDevices(res.devices);
      notify({ tone: "ok", text: "签名配置已保存并实时生效。" });
    });
  };

  const handleRotateToken = () => {
    if (!profile || profile.isSuspended) return;
    void runWrite("rotate", "轮换密钥失败，请稍后重试。", async (token) => {
      const res = await rotateTokenSigWriteToken(token);
      if (!mountedRef.current) return;
      setProfile(res.profile);
      setRevealedToken(res.writeToken);
      setConfirmRotate(false);
      notify({
        tone: "ok",
        text: "已生成新写入密钥，旧密钥已立即失效。",
      });
    });
  };

  const handleDeleteDevice = (deviceId: string) => {
    if (!profile || profile.isSuspended) return;
    void runWrite(`delete:${deviceId}`, "删除设备失败，请稍后重试。", async (token) => {
      const res = await deleteTokenSigDevice(token, deviceId);
      if (!mountedRef.current) return;
      if (res.profile) {
        setProfile(res.profile);
      }
      setDevices(res.devices);
      notify({
        tone: "ok",
        text: `已清除设备「${deviceId}」的服务端记录。`,
      });
    });
  };

  const handleReload = () => {
    if (isMutating) return;
    setReloadSeq((n) => n + 1);
  };

  const deletingDeviceId =
    activeMutation && activeMutation.startsWith("delete:")
      ? activeMutation.slice("delete:".length)
      : null;

  return (
    <div className="tokensig-container">
      <div className="tokensig-breadcrumb">
        <Link to="/workshop" className="tokensig-back-link">
          ← 返回数字工坊
        </Link>
        <a
          href={TOKENSIG_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="tokensig-repo-link"
        >
          GitHub · ceilf6/tokenSig ↗
        </a>
      </div>

      <header className="tokensig-hero">
        <span className="tokensig-eyebrow">TOKENSIG STUDIO</span>
        <h1 className="tokensig-headline">飞书 AI Token 实时签名</h1>
        <p className="tokensig-subtitle">
          本机 CLI 只读汇总 Claude Code、Codex CLI、Antigravity、Gemini CLI、OpenCode 与
          Cline/Roo 用量，支持多设备聚合与任意企业飞书租户自助接入。
        </p>
      </header>

      {serviceUnavailable && (
        <div
          className="tokensig-banner tokensig-banner-warn"
          role="status"
          data-testid="tokensig-maintenance-banner"
        >
          <strong>后端服务维护/升级中</strong>
          <span>
            当前暂不可开通账号或保存云端配置；下方的交互式预览操作框与企业飞书接入指引仍可正常试用。
          </span>
        </div>
      )}

      {loadError && (
        <div className="tokensig-banner tokensig-banner-error" role="alert">
          <strong>配置加载异常</strong>
          <span>{loadError}</span>
        </div>
      )}

      {profile?.isSuspended && (
        <div className="tokensig-banner tokensig-banner-error" role="alert">
          <strong>当前 tokenSig 服务已停用</strong>
          <span>该账号已被管理员暂停写入与配置修改，请联系站点管理员处理。</span>
        </div>
      )}

      <TokenSigPreviewStudio
        user={user}
        profile={profile}
        template={template}
        unit={unit}
        iconKey={iconKey}
        redirectUrl={redirectUrl}
        activeTotals={activeTotals}
        usingSampleTotals={usingSampleTotals}
        previewTitle={previewTitle}
        redirectCheck={redirectCheck}
        iconKeyValid={iconKeyValid}
        saving={activeMutation === "save"}
        isMutating={isMutating}
        serviceUnavailable={serviceUnavailable}
        onChangeTemplate={(val) => {
          dirtyRef.current = true;
          setTemplate(val);
        }}
        onAppendVariable={handleAppendVariable}
        onChangeUnit={(nextUnit) => {
          dirtyRef.current = true;
          setUnit(nextUnit);
        }}
        onChangeIconKey={(val) => {
          dirtyRef.current = true;
          setIconKey(val);
        }}
        onChangeRedirectUrl={(val) => {
          dirtyRef.current = true;
          setRedirectUrl(val);
        }}
        onSubmit={handleSaveConfig}
      />

      <TokenSigAccountSection
        sessionStatus={sessionStatus}
        user={user}
        profile={profile}
        devices={devices}
        unit={unit}
        loadingMe={loadingMe}
        meLoaded={meLoaded}
        serviceUnavailable={serviceUnavailable}
        isMutating={isMutating}
        initializing={activeMutation === "init"}
        rotating={activeMutation === "rotate"}
        deletingDeviceId={deletingDeviceId}
        revealedToken={revealedToken}
        confirmRotate={confirmRotate}
        copiedTarget={copiedTarget}
        cliInitCommands={cliInitCommands}
        loginHref={`/accounts/login/?next=${encodeURIComponent("/workshop/tokensig")}`}
        onReload={handleReload}
        onInit={() => void handleInitProfile()}
        onRequestRotate={() => setConfirmRotate(true)}
        onCancelRotate={() => setConfirmRotate(false)}
        onConfirmRotate={handleRotateToken}
        onDeleteDevice={handleDeleteDevice}
        onCopy={(id, text) => void handleCopy(id, text)}
      />
    </div>
  );
}

export default function TokenSig() {
  const { status, session, refresh } = useSession();
  const user = session?.user ?? null;

  useEffect(() => {
    document.title = "王景宏 · tokenSig 飞书签名工坊";
  }, []);

  return (
    <PageTransition testId="page-tokensig">
      <main className="tokensig-page">
        <TokenSigWorkspace
          key={user?.id ?? "guest"}
          sessionStatus={status}
          user={user}
          csrfToken={session?.csrfToken ?? ""}
          refreshSession={refresh}
        />
      </main>
    </PageTransition>
  );
}
