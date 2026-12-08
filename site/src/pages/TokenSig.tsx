import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { PageTransition } from "../components/PageTransition";
import {
  DEFAULT_REDIRECT_URL,
  DEFAULT_TEMPLATE,
  EXPERIMENTAL_ICON_PRESETS,
  MAX_TEMPLATE_LENGTH,
  SAMPLE_TOTALS,
  TEMPLATE_PRESETS,
  TEMPLATE_VARIABLES,
  TOKENSIG_CALLBACK_URL,
  TOKENSIG_PREVIEW_RULE,
  TOKENSIG_REPO_URL,
  TOKENSIG_SERVER_ORIGIN,
  TokenSigApiError,
  deleteTokenSigDevice,
  fetchTokenSigMe,
  formatTokens,
  initTokenSigProfile,
  inspectRedirectUrl,
  isServiceUnavailableError,
  isValidIconKeyInput,
  renderSignaturePreview,
  rotateTokenSigWriteToken,
  updateTokenSigProfile,
  type TokenSigDevice,
  type TokenSigProfile,
  type TokenSigUnit,
} from "../data/tokensig";
import { isAbortLike } from "../data/comments";
import { useSession } from "../session/SessionProvider";
import "./TokenSig.css";

interface ActionFeedback {
  tone: "ok" | "error";
  text: string;
}

function formatUpdatedAt(iso: string): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString("zh-CN", {
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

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

export default function TokenSig() {
  const { status: sessionStatus, session, refresh: refreshSession } = useSession();
  const user = session?.user ?? null;
  const userId = user?.id ?? null;

  // 交互式签名操作框状态（未登录与已登录共用）
  const [template, setTemplate] = useState(DEFAULT_TEMPLATE);
  const [unit, setUnit] = useState<TokenSigUnit>("en");
  const [iconKey, setIconKey] = useState("");
  const [redirectUrl, setRedirectUrl] = useState(DEFAULT_REDIRECT_URL);
  const dirtyRef = useRef(false);

  // 远端账户与设备状态
  const [loadingMe, setLoadingMe] = useState(false);
  const [meLoaded, setMeLoaded] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [serviceUnavailable, setServiceUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [profile, setProfile] = useState<TokenSigProfile | null>(null);
  const [devices, setDevices] = useState<TokenSigDevice[]>([]);

  // 一次性明文写入密钥（仅在 init 或 rotate-token 后临时展示，切账号立即清空）
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const activeUserIdRef = useRef<number | null>(userId);

  // 操作中与反馈状态（同一账号写操作互斥，防止保存与删除竞态覆盖）
  const [initializing, setInitializing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [deletingDeviceId, setDeletingDeviceId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null);

  const isMutating =
    initializing || saving || rotating || deletingDeviceId !== null;

  useEffect(() => {
    document.title = "王景宏 · tokenSig 飞书签名工坊";
  }, []);

  const syncFormFromProfile = useCallback((nextProfile: TokenSigProfile) => {
    setTemplate(nextProfile.template || DEFAULT_TEMPLATE);
    setUnit(nextProfile.unit === "zh" ? "zh" : "en");
    setIconKey(nextProfile.iconKey || "");
    setRedirectUrl(nextProfile.redirectUrl || DEFAULT_REDIRECT_URL);
    dirtyRef.current = false;
  }, []);

  // 按稳定 userId 隔离账号状态：同一账号后台刷新不重置未保存编辑，切换账号立即清空旧密钥与资料
  useEffect(() => {
    const switchedAccount = activeUserIdRef.current !== userId;
    activeUserIdRef.current = userId;

    if (switchedAccount) {
      setRevealedToken(null);
      setConfirmRotate(false);
      setFeedback(null);
      setProfile(null);
      setDevices([]);
      setMeLoaded(false);
      setLoadError(null);
      setServiceUnavailable(false);
      setTemplate(DEFAULT_TEMPLATE);
      setUnit("en");
      setIconKey("");
      setRedirectUrl(DEFAULT_REDIRECT_URL);
      dirtyRef.current = false;
      setInitializing(false);
      setSaving(false);
      setRotating(false);
      setDeletingDeviceId(null);
    }

    if (sessionStatus === "loading") return;
    if (userId === null) {
      setLoadingMe(false);
      return;
    }

    const ctrl = new AbortController();
    setLoadingMe(true);
    setLoadError(null);
    setServiceUnavailable(false);

    fetchTokenSigMe(ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted || activeUserIdRef.current !== userId) return;
        setProfile(res.profile);
        setDevices(res.devices);
        setMeLoaded(true);
        if (res.profile && !dirtyRef.current) {
          syncFormFromProfile(res.profile);
        }
      })
      .catch((error: unknown) => {
        if (isAbortLike(error, ctrl.signal) || activeUserIdRef.current !== userId) {
          return;
        }
        if (isServiceUnavailableError(error)) {
          setServiceUnavailable(true);
          setProfile(null);
          setDevices([]);
          return;
        }
        const message =
          error instanceof TokenSigApiError
            ? error.message
            : "加载 tokenSig 配置失败，请稍后重试。";
        setLoadError(message);
      })
      .finally(() => {
        if (!ctrl.signal.aborted && activeUserIdRef.current === userId) {
          setLoadingMe(false);
        }
      });

    return () => {
      ctrl.abort();
    };
  }, [sessionStatus, userId, reloadSeq, syncFormFromProfile]);

  const ensureCsrfToken = useCallback(async (): Promise<string> => {
    if (session?.csrfToken) return session.csrfToken;
    const latest = await refreshSession();
    return latest?.csrfToken ?? "";
  }, [session?.csrfToken, refreshSession]);

  const activeTotals = useMemo(() => {
    if (profile && (profile.deviceCount > 0 || profile.totals.all > 0)) {
      return profile.totals;
    }
    return SAMPLE_TOTALS;
  }, [profile]);

  const usingSampleTotals =
    !profile || (profile.deviceCount === 0 && profile.totals.all === 0);

  const previewTitle = useMemo(
    () => renderSignaturePreview(template, unit, activeTotals),
    [template, unit, activeTotals],
  );

  const redirectCheck = useMemo(
    () => inspectRedirectUrl(redirectUrl),
    [redirectUrl],
  );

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
    if (ok) {
      setCopiedTarget(id);
      window.setTimeout(() => {
        setCopiedTarget((prev) => (prev === id ? null : prev));
      }, 2000);
    } else {
      setFeedback({ tone: "error", text: "复制失败，请手动选中复制。" });
    }
  };

  const handleAppendVariable = (variableToken: string) => {
    dirtyRef.current = true;
    setTemplate((prev) => {
      const next = prev ? `${prev} ${variableToken}` : variableToken;
      return next.slice(0, MAX_TEMPLATE_LENGTH);
    });
  };

  const handleWriteError = (error: unknown, fallbackMessage: string) => {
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
      setFeedback({ tone: "error", text: error.message });
      setReloadSeq((n) => n + 1);
      return;
    }
    setFeedback({
      tone: "error",
      text: error instanceof TokenSigApiError ? error.message : fallbackMessage,
    });
  };

  const handleInitProfile = async () => {
    if (isMutating || serviceUnavailable || userId === null) return;
    const reqUserId = userId;
    setInitializing(true);
    setFeedback(null);
    try {
      const csrfToken = await ensureCsrfToken();
      if (!csrfToken) {
        setFeedback({ tone: "error", text: "会话凭据缺失，请刷新页面后重试。" });
        return;
      }
      const res = await initTokenSigProfile(csrfToken);
      if (activeUserIdRef.current !== reqUserId) return;
      setProfile(res.profile);
      setDevices(res.devices);
      setMeLoaded(true);
      // 保留用户在开通前已调试好的草稿，未编辑过时同步服务端默认值
      if (!dirtyRef.current) {
        syncFormFromProfile(res.profile);
      }
      setRevealedToken(res.writeToken);
      setFeedback({
        tone: "ok",
        text: dirtyRef.current
          ? "已开通 tokenSig 服务，请保存下方一次性写入密钥；点击「保存配置到云端」即可应用你刚才调试的配置。"
          : "已成功开通 tokenSig 服务，请立即保存下方一次性写入密钥。",
      });
    } catch (error: unknown) {
      if (activeUserIdRef.current !== reqUserId) return;
      handleWriteError(error, "开通失败，请稍后重试。");
    } finally {
      if (activeUserIdRef.current === reqUserId) {
        setInitializing(false);
      }
    }
  };

  const handleSaveConfig = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!profile || isMutating || serviceUnavailable || profile.isSuspended || userId === null) {
      return;
    }
    if (!iconKeyValid) {
      setFeedback({
        tone: "error",
        text: "图标 Key 格式无效，请留空或填入合法的 img_* 标识。",
      });
      return;
    }
    const reqUserId = userId;
    setSaving(true);
    setFeedback(null);
    try {
      const csrfToken = await ensureCsrfToken();
      if (!csrfToken) {
        setFeedback({ tone: "error", text: "会话凭据缺失，请刷新页面后重试。" });
        return;
      }
      const res = await updateTokenSigProfile(csrfToken, {
        template: template.trim(),
        unit,
        iconKey: iconKey.trim(),
        redirectUrl: redirectUrl.trim(),
      });
      if (activeUserIdRef.current !== reqUserId) return;
      if (res.profile) {
        setProfile(res.profile);
        syncFormFromProfile(res.profile);
      }
      setDevices(res.devices);
      setFeedback({ tone: "ok", text: "签名配置已保存并实时生效。" });
    } catch (error: unknown) {
      if (activeUserIdRef.current !== reqUserId) return;
      handleWriteError(error, "保存配置失败，请检查输入后重试。");
    } finally {
      if (activeUserIdRef.current === reqUserId) {
        setSaving(false);
      }
    }
  };

  const handleRotateToken = async () => {
    if (!profile || isMutating || serviceUnavailable || profile.isSuspended || userId === null) {
      return;
    }
    const reqUserId = userId;
    setRotating(true);
    setFeedback(null);
    try {
      const csrfToken = await ensureCsrfToken();
      if (!csrfToken) {
        setFeedback({ tone: "error", text: "会话凭据缺失，请刷新页面后重试。" });
        return;
      }
      const res = await rotateTokenSigWriteToken(csrfToken);
      if (activeUserIdRef.current !== reqUserId) return;
      setProfile(res.profile);
      setRevealedToken(res.writeToken);
      setConfirmRotate(false);
      setFeedback({
        tone: "ok",
        text: "已生成新写入密钥，旧密钥已立即失效。",
      });
    } catch (error: unknown) {
      if (activeUserIdRef.current !== reqUserId) return;
      handleWriteError(error, "轮换密钥失败，请稍后重试。");
    } finally {
      if (activeUserIdRef.current === reqUserId) {
        setRotating(false);
      }
    }
  };

  const handleDeleteDevice = async (deviceId: string) => {
    if (!profile || isMutating || serviceUnavailable || profile.isSuspended || userId === null) {
      return;
    }
    const reqUserId = userId;
    setDeletingDeviceId(deviceId);
    setFeedback(null);
    try {
      const csrfToken = await ensureCsrfToken();
      if (!csrfToken) {
        setFeedback({ tone: "error", text: "会话凭据缺失，请刷新页面后重试。" });
        return;
      }
      const res = await deleteTokenSigDevice(csrfToken, deviceId);
      if (activeUserIdRef.current !== reqUserId) return;
      if (res.profile) {
        setProfile(res.profile);
      }
      setDevices(res.devices);
      setFeedback({
        tone: "ok",
        text: `已清除设备「${deviceId}」的服务端记录。`,
      });
    } catch (error: unknown) {
      if (activeUserIdRef.current !== reqUserId) return;
      handleWriteError(error, "删除设备失败，请稍后重试。");
    } finally {
      if (activeUserIdRef.current === reqUserId) {
        setDeletingDeviceId(null);
      }
    }
  };

  const loginHref = `/accounts/login/?next=${encodeURIComponent("/tokensig")}`;

  return (
    <PageTransition testId="page-tokensig">
      <main className="tokensig-page">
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

          {/* 交互式签名操作框：未登录与已登录均实时可用 */}
          <section className="tokensig-studio-grid" aria-label="飞书签名实时预览与编辑">
            <div className="tokensig-panel tokensig-preview-panel">
              <div className="tokensig-panel-head">
                <h2 className="tokensig-section-title">飞书名片实时预览</h2>
                <span className="tokensig-badge">
                  {usingSampleTotals ? "示例数据预览" : "实时设备汇总"}
                </span>
              </div>

              <div className="tokensig-feishu-card" data-testid="tokensig-preview-card">
                <div className="tokensig-feishu-header">
                  <div className="tokensig-feishu-avatar" aria-hidden="true">
                    {user?.displayName ? user.displayName.slice(0, 1) : "你"}
                  </div>
                  <div className="tokensig-feishu-meta">
                    <div className="tokensig-feishu-name">
                      {user?.displayName || "飞书个人名片"}
                    </div>
                    <div className="tokensig-feishu-sub">个人签名 · 自定义链接预览</div>
                  </div>
                </div>

                <div className="tokensig-feishu-sig">
                  <span
                    className={`tokensig-feishu-icon ${iconKey.trim() ? "is-custom" : ""}`}
                    aria-hidden="true"
                  >
                    {iconKey.trim() ? "✦" : "🔗"}
                  </span>
                  <span
                    className="tokensig-feishu-text"
                    data-testid="tokensig-preview-text"
                  >
                    {previewTitle}
                  </span>
                </div>

                <div className="tokensig-feishu-footer">
                  <span
                    className="tokensig-redirect-chip"
                    data-testid="tokensig-redirect-host"
                  >
                    {redirectCheck.allowed && redirectCheck.host
                      ? `点击签名跳转 → ${redirectCheck.host}`
                      : redirectCheck.reason || "跳转链接格式无效"}
                  </span>
                  <span className="tokensig-icon-mode">
                    {iconKey.trim() ? "自定义图标 Key" : "飞书默认链接图标"}
                  </span>
                </div>
              </div>

              <div className="tokensig-metrics" aria-label="统计维度摘要">
                <div className="tokensig-metric">
                  <span className="tokensig-metric-label">累计总计</span>
                  <strong className="tokensig-metric-val">
                    {formatTokens(activeTotals.all, unit)}
                  </strong>
                </div>
                <div className="tokensig-metric">
                  <span className="tokensig-metric-label">今日（上海）</span>
                  <strong className="tokensig-metric-val">
                    {formatTokens(activeTotals.today, unit)}
                  </strong>
                </div>
                <div className="tokensig-metric">
                  <span className="tokensig-metric-label">近 7 天</span>
                  <strong className="tokensig-metric-val">
                    {formatTokens(activeTotals.week, unit)}
                  </strong>
                </div>
                <div className="tokensig-metric">
                  <span className="tokensig-metric-label">本月累计</span>
                  <strong className="tokensig-metric-val">
                    {formatTokens(activeTotals.month, unit)}
                  </strong>
                </div>
              </div>
            </div>

            <form
              className="tokensig-panel tokensig-form-panel"
              onSubmit={handleSaveConfig}
            >
              <div className="tokensig-panel-head">
                <h2 className="tokensig-section-title">文案与展示配置</h2>
                <span className="tokensig-char-count">
                  {template.length}/{MAX_TEMPLATE_LENGTH}
                </span>
              </div>

              <div className="tokensig-field">
                <label htmlFor="tokensig-template" className="tokensig-label">
                  签名文案模板
                </label>
                <input
                  id="tokensig-template"
                  type="text"
                  className="tokensig-input"
                  value={template}
                  maxLength={MAX_TEMPLATE_LENGTH}
                  onChange={(e) => {
                    dirtyRef.current = true;
                    setTemplate(e.target.value);
                  }}
                  placeholder={DEFAULT_TEMPLATE}
                />
                <div className="tokensig-chip-row" aria-label="可用模板变量">
                  {TEMPLATE_VARIABLES.map((v) => (
                    <button
                      key={v.token}
                      type="button"
                      className="tokensig-chip"
                      onClick={() => handleAppendVariable(v.token)}
                    >
                      <code>{v.token}</code>
                      <span>{v.label}</span>
                    </button>
                  ))}
                </div>
                <div className="tokensig-preset-row">
                  <span className="tokensig-preset-label">快速套用：</span>
                  {TEMPLATE_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      className="tokensig-preset-btn"
                      onClick={() => {
                        dirtyRef.current = true;
                        setTemplate(preset.template);
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="tokensig-field">
                <span className="tokensig-label">数字单位</span>
                <div className="tokensig-segmented" role="radiogroup" aria-label="数字单位">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={unit === "en"}
                    className={`tokensig-seg-btn ${unit === "en" ? "is-active" : ""}`}
                    onClick={() => {
                      dirtyRef.current = true;
                      setUnit("en");
                    }}
                  >
                    英文缩写（K / M / B）
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={unit === "zh"}
                    className={`tokensig-seg-btn ${unit === "zh" ? "is-active" : ""}`}
                    onClick={() => {
                      dirtyRef.current = true;
                      setUnit("zh");
                    }}
                  >
                    中文单位（万 / 亿）
                  </button>
                </div>
              </div>

              <div className="tokensig-field">
                <label htmlFor="tokensig-icon-key" className="tokensig-label">
                  签名图标 Key（可选）
                </label>
                <div className="tokensig-icon-options">
                  <button
                    type="button"
                    className={`tokensig-icon-option ${iconKey.trim() === "" ? "is-active" : ""}`}
                    onClick={() => {
                      dirtyRef.current = true;
                      setIconKey("");
                    }}
                  >
                    飞书默认链接图标（留空，推荐）
                  </button>
                  {EXPERIMENTAL_ICON_PRESETS.map((preset) => (
                    <button
                      key={preset.key}
                      type="button"
                      className={`tokensig-icon-option ${iconKey.trim() === preset.key ? "is-active" : ""}`}
                      onClick={() => {
                        dirtyRef.current = true;
                        setIconKey(preset.key);
                      }}
                    >
                      <span className="tokensig-exp-tag">实验性</span>
                      <span>{preset.label}</span>
                    </button>
                  ))}
                </div>
                <input
                  id="tokensig-icon-key"
                  type="text"
                  className={`tokensig-input tokensig-mono ${!iconKeyValid ? "is-invalid" : ""}`}
                  value={iconKey}
                  onChange={(e) => {
                    dirtyRef.current = true;
                    setIconKey(e.target.value);
                  }}
                  placeholder="留空则使用飞书默认链接图标，或填入本企业应用上传的 img_v3_..."
                />
                <p className="tokensig-hint">
                  实验性预设为跨租户验收项；若需稳定展示自定义图标，请填写你在自己企业飞书应用内上传后获得的{" "}
                  <code>img_v3_*</code>。
                </p>
              </div>

              <div className="tokensig-field">
                <label htmlFor="tokensig-redirect-url" className="tokensig-label">
                  点击签名后跳转链接
                </label>
                <input
                  id="tokensig-redirect-url"
                  type="url"
                  className="tokensig-input tokensig-mono"
                  value={redirectUrl}
                  onChange={(e) => {
                    dirtyRef.current = true;
                    setRedirectUrl(e.target.value);
                  }}
                  placeholder="https://www.wangjinghong.com/tokensig 或企业飞书云文档链接"
                />
                <p className="tokensig-hint">
                  为防范开放重定向，仅放行 <code>wangjinghong.com</code>、
                  <code>github.com</code> 与飞书云文档域名（
                  <code>*.feishu.cn</code> / <code>*.larkoffice.com</code> /{" "}
                  <code>*.larksuite.com</code> 下的 <code>/wiki/</code>、
                  <code>/docx/</code>、<code>/doc/</code>、<code>/docs/</code>、
                  <code>/base/</code>、<code>/sheets/</code> 路径）。
                </p>
              </div>

              <div className="tokensig-form-actions">
                {profile ? (
                  <button
                    type="submit"
                    className="tokensig-btn tokensig-btn-primary"
                    disabled={isMutating || serviceUnavailable || profile.isSuspended}
                  >
                    {saving ? "保存中…" : "保存配置到云端"}
                  </button>
                ) : (
                  <span className="tokensig-form-note">
                    {user
                      ? "在下方开通 tokenSig 服务后即可保存配置到云端。"
                      : "登录并开通服务后可将当前调试好的配置保存到云端。"}
                  </span>
                )}
              </div>
            </form>
          </section>

          {feedback && (
            <div
              className={`tokensig-banner ${
                feedback.tone === "ok" ? "tokensig-banner-ok" : "tokensig-banner-error"
              }`}
              role={feedback.tone === "error" ? "alert" : "status"}
            >
              <span>{feedback.text}</span>
            </div>
          )}

          {/* 账户开通、短链、密钥与设备管理区 */}
          <section className="tokensig-panel tokensig-account-panel" aria-label="账号开通与设备同步管理">
            <div className="tokensig-panel-head">
              <h2 className="tokensig-section-title">服务开通与多设备同步</h2>
              {profile && (
                <span className="tokensig-badge">
                  已连接 {profile.deviceCount} / {profile.maxDevices} 台设备
                </span>
              )}
            </div>

            {sessionStatus === "loading" || loadingMe ? (
              <p className="tokensig-muted">正在加载账号与 tokenSig 状态…</p>
            ) : !user ? (
              <div className="tokensig-empty-cta">
                <p className="tokensig-muted">
                  使用本站邮箱验证账号登录后，即可生成专属飞书签名短链与 CLI 写入密钥，支持多台电脑同时上报。
                </p>
                <a href={loginHref} className="tokensig-btn tokensig-btn-primary">
                  登录以开通服务
                </a>
              </div>
            ) : serviceUnavailable ? (
              <div className="tokensig-empty-cta">
                <p className="tokensig-muted">
                  后端服务正在维护或升级，暂时无法查询开通状态，请稍后重试。
                </p>
                <button
                  type="button"
                  className="tokensig-btn tokensig-btn-secondary"
                  onClick={() => setReloadSeq((n) => n + 1)}
                >
                  重新加载
                </button>
              </div>
            ) : !meLoaded ? (
              <div className="tokensig-empty-cta">
                <p className="tokensig-muted">
                  暂未能获取你的 tokenSig 开通状态，请重试加载后再操作。
                </p>
                <button
                  type="button"
                  className="tokensig-btn tokensig-btn-secondary"
                  onClick={() => setReloadSeq((n) => n + 1)}
                >
                  重新加载
                </button>
              </div>
            ) : !profile ? (
              <div className="tokensig-empty-cta">
                <p className="tokensig-muted">
                  你已登录（{user.displayName}），尚未开通 tokenSig 服务。点击下方按钮立即生成专属短链与一次性写入密钥（需要已完成邮箱验证）。
                </p>
                <button
                  type="button"
                  className="tokensig-btn tokensig-btn-primary"
                  onClick={handleInitProfile}
                  disabled={isMutating || serviceUnavailable}
                >
                  {initializing ? "正在开通…" : "开通 tokenSig 服务"}
                </button>
              </div>
            ) : (
              <div className="tokensig-initialized-stack">
                {revealedToken && (
                  <div
                    className="tokensig-secret-card"
                    data-testid="tokensig-revealed-token"
                  >
                    <div className="tokensig-secret-head">
                      <strong>一次性写入密钥（仅本次展示，服务端只存哈希）</strong>
                      <button
                        type="button"
                        className="tokensig-btn tokensig-btn-secondary"
                        onClick={() => handleCopy("write-token", revealedToken)}
                      >
                        {copiedTarget === "write-token" ? "已复制密钥" : "复制密钥"}
                      </button>
                    </div>
                    <code className="tokensig-code-block">{revealedToken}</code>
                    <p className="tokensig-hint">
                      请在本机终端执行下方命令（CLI 将以隐藏输入提示你粘贴上方密钥，命令行中不保留明文）：
                    </p>
                    <div className="tokensig-cmd-wrap">
                      <pre className="tokensig-code-block">{cliInitCommands}</pre>
                      <button
                        type="button"
                        className="tokensig-btn tokensig-btn-secondary"
                        onClick={() => handleCopy("cli-cmd", cliInitCommands)}
                      >
                        {copiedTarget === "cli-cmd" ? "已复制命令" : "复制命令"}
                      </button>
                    </div>
                  </div>
                )}

                <div className="tokensig-info-grid">
                  <div className="tokensig-info-box">
                    <span className="tokensig-info-label">你的专属飞书签名短链</span>
                    <div className="tokensig-copy-row">
                      <code
                        className="tokensig-inline-code"
                        data-testid="tokensig-signature-url"
                      >
                        {profile.signatureUrl}
                      </code>
                      <button
                        type="button"
                        className="tokensig-btn tokensig-btn-secondary"
                        onClick={() => handleCopy("sig-url", profile.signatureUrl)}
                      >
                        {copiedTarget === "sig-url" ? "已复制" : "复制短链"}
                      </button>
                    </div>
                    <p className="tokensig-hint">
                      将该短链粘贴进飞书个人签名即可触发自定义链接预览。
                    </p>
                  </div>

                  <div className="tokensig-info-box">
                    <span className="tokensig-info-label">CLI 写入密钥</span>
                    <div className="tokensig-copy-row">
                      <code className="tokensig-inline-code">
                        {profile.writeTokenPrefix || "已隐藏"}
                      </code>
                      {!confirmRotate ? (
                        <button
                          type="button"
                          className="tokensig-btn tokensig-btn-secondary"
                          disabled={isMutating || serviceUnavailable || profile.isSuspended}
                          onClick={() => setConfirmRotate(true)}
                        >
                          轮换写入密钥
                        </button>
                      ) : (
                        <div className="tokensig-confirm-row">
                          <button
                            type="button"
                            className="tokensig-btn tokensig-btn-danger"
                            disabled={isMutating}
                            onClick={handleRotateToken}
                          >
                            {rotating ? "轮换中…" : "确认轮换"}
                          </button>
                          <button
                            type="button"
                            className="tokensig-btn tokensig-btn-ghost"
                            disabled={isMutating}
                            onClick={() => setConfirmRotate(false)}
                          >
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                    <p className="tokensig-hint">
                      轮换后旧密钥立即失效，所有仍在同步的设备需重新配置新密钥。
                    </p>
                  </div>
                </div>

                {!revealedToken && (
                  <div className="tokensig-cli-reminder">
                    <span className="tokensig-info-label">新设备接入命令</span>
                    <div className="tokensig-cmd-wrap">
                      <pre className="tokensig-code-block">{cliInitCommands}</pre>
                      <button
                        type="button"
                        className="tokensig-btn tokensig-btn-secondary"
                        onClick={() => handleCopy("cli-cmd-idle", cliInitCommands)}
                      >
                        {copiedTarget === "cli-cmd-idle" ? "已复制命令" : "复制命令"}
                      </button>
                    </div>
                  </div>
                )}

                <div className="tokensig-devices-block">
                  <div className="tokensig-devices-head">
                    <div className="tokensig-panel-head" style={{ marginBottom: 0 }}>
                      <h3 className="tokensig-sub-title">已同步设备列表</h3>
                      <button
                        type="button"
                        className="tokensig-btn tokensig-btn-secondary"
                        disabled={loadingMe}
                        onClick={() => setReloadSeq((n) => n + 1)}
                      >
                        刷新设备列表
                      </button>
                    </div>
                    <p className="tokensig-hint">
                      删除仅清除服务端当前记录；若该设备仍开启了本地定时同步，请在该设备上停止后台任务或轮换写入密钥，防止下次同步重新写入。
                    </p>
                  </div>

                  {devices.length === 0 ? (
                    <p className="tokensig-muted">
                      暂无设备上报记录。完成本机 CLI 初始化并执行一次 <code>sync</code> 后将显示在这里。
                    </p>
                  ) : (
                    <div className="tokensig-device-list" data-testid="tokensig-device-list">
                      {devices.map((dev) => (
                        <div key={dev.deviceId} className="tokensig-device-row">
                          <div className="tokensig-device-main">
                            <div className="tokensig-device-name">{dev.deviceName}</div>
                            <div className="tokensig-device-meta">
                              <code>{dev.deviceId}</code>
                              <span>更新于 {formatUpdatedAt(dev.updatedAt)}</span>
                            </div>
                          </div>
                          <div className="tokensig-device-stats">
                            <span>今日 {formatTokens(dev.todayTokens, unit)}</span>
                            <span>本月 {formatTokens(dev.monthTokens, unit)}</span>
                            <strong>累计 {formatTokens(dev.allTokens, unit)}</strong>
                          </div>
                          <button
                            type="button"
                            className="tokensig-btn tokensig-btn-danger"
                            disabled={
                              isMutating ||
                              serviceUnavailable ||
                              profile.isSuspended
                            }
                            onClick={() => handleDeleteDevice(dev.deviceId)}
                          >
                            {deletingDeviceId === dev.deviceId ? "删除中…" : "删除设备"}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </section>

          {/* 折叠区：任意企业飞书租户 3 分钟自助接入指引 */}
          <details className="tokensig-panel tokensig-guide">
            <summary className="tokensig-guide-summary">
              <span>任意企业飞书租户 3 分钟自助接入指引</span>
              <span className="tokensig-guide-toggle">展开 / 收起</span>
            </summary>
            <ol className="tokensig-guide-steps">
              <li>
                <strong>创建企业自建应用</strong>：在所在企业的飞书开放平台创建一个企业自建应用（纯空壳即可，无需站主人工介入）。
              </li>
              <li>
                <strong>开启链接预览能力</strong>：在应用能力中启用「链接预览」，新增 URL 匹配规则：
                <div className="tokensig-copy-row">
                  <code className="tokensig-inline-code">{TOKENSIG_PREVIEW_RULE}</code>
                  <button
                    type="button"
                    className="tokensig-btn tokensig-btn-secondary"
                    onClick={() => handleCopy("rule", TOKENSIG_PREVIEW_RULE)}
                  >
                    {copiedTarget === "rule" ? "已复制" : "复制规则"}
                  </button>
                </div>
              </li>
              <li>
                <strong>配置纯只读回调地址</strong>：在「事件与回调 → 回调配置」中将请求地址设置为下方 URL，并订阅{" "}
                <code>url.preview.get</code> 回调（<strong>请勿开启 Encrypt Key</strong>，保持默认明文回调）：
                <div className="tokensig-copy-row">
                  <code className="tokensig-inline-code">{TOKENSIG_CALLBACK_URL}</code>
                  <button
                    type="button"
                    className="tokensig-btn tokensig-btn-secondary"
                    onClick={() => handleCopy("callback", TOKENSIG_CALLBACK_URL)}
                  >
                    {copiedTarget === "callback" ? "已复制" : "复制地址"}
                  </button>
                </div>
              </li>
              <li>
                <strong>发布正式版本</strong>：将应用可用范围设为企业全员或目标部门，创建版本并提交审核发布。
              </li>
              <li>
                <strong>粘贴专属短链验收</strong>：将上方生成的 <code>/api/tokensig/u/u_.../</code>{" "}
                短链粘贴进飞书个人签名，即刻展示实时 Token 消耗；点击签名将跳转至你在上方配置的合规目标链接。
              </li>
            </ol>
          </details>
        </div>
      </main>
    </PageTransition>
  );
}
