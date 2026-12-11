import {
  TOKENSIG_CALLBACK_URL,
  TOKENSIG_PREVIEW_RULE,
  formatTokens,
  type TokenSigDevice,
  type TokenSigProfile,
  type TokenSigUnit,
} from "../../data/tokensig";
import type { SessionUser } from "../../data/comments";
import type { SessionStatus } from "../../session/SessionProvider";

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

export interface TokenSigAccountSectionProps {
  sessionStatus: SessionStatus;
  user: SessionUser | null;
  profile: TokenSigProfile | null;
  devices: TokenSigDevice[];
  unit: TokenSigUnit;
  loadingMe: boolean;
  meLoaded: boolean;
  serviceUnavailable: boolean;
  isMutating: boolean;
  initializing: boolean;
  rotating: boolean;
  deletingDeviceId: string | null;
  revealedToken: string | null;
  confirmRotate: boolean;
  copiedTarget: string | null;
  cliInitCommands: string;
  loginHref: string;
  onReload: () => void;
  onInit: () => void;
  onRequestRotate: () => void;
  onCancelRotate: () => void;
  onConfirmRotate: () => void;
  onDeleteDevice: (deviceId: string) => void;
  onCopy: (id: string, text: string) => void;
}

export function TokenSigAccountSection({
  sessionStatus,
  user,
  profile,
  devices,
  unit,
  loadingMe,
  meLoaded,
  serviceUnavailable,
  isMutating,
  initializing,
  rotating,
  deletingDeviceId,
  revealedToken,
  confirmRotate,
  copiedTarget,
  cliInitCommands,
  loginHref,
  onReload,
  onInit,
  onRequestRotate,
  onCancelRotate,
  onConfirmRotate,
  onDeleteDevice,
  onCopy,
}: TokenSigAccountSectionProps) {
  return (
    <>
      <section
        className="tokensig-panel tokensig-account-panel"
        aria-label="账号开通与设备同步管理"
      >
        <div className="tokensig-panel-head">
          <h2 className="tokensig-section-title">服务开通与多设备同步</h2>
          {profile && (
            <span className="tokensig-badge">
              已连接 {profile.deviceCount} / {profile.maxDevices} 台设备
            </span>
          )}
        </div>

        {sessionStatus === "loading" || (loadingMe && !meLoaded) ? (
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
              disabled={isMutating}
              onClick={onReload}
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
              disabled={isMutating}
              onClick={onReload}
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
              onClick={onInit}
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
                    className={`tokensig-btn tokensig-btn-secondary${copiedTarget === "write-token" ? " is-copied" : ""}`}
                    onClick={() => onCopy("write-token", revealedToken)}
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
                    className={`tokensig-btn tokensig-btn-secondary${copiedTarget === "cli-cmd" ? " is-copied" : ""}`}
                    onClick={() => onCopy("cli-cmd", cliInitCommands)}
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
                    className={`tokensig-btn tokensig-btn-secondary${copiedTarget === "sig-url" ? " is-copied" : ""}`}
                    onClick={() => onCopy("sig-url", profile.signatureUrl)}
                  >
                    {copiedTarget === "sig-url" ? "已复制" : "复制短链"}
                  </button>
                </div>
                <p className="tokensig-hint">
                  将该短链粘贴进飞书个人签名即可触发自定义链接预览（请勿保留末尾{" "}
                  <code>/</code>；若签名中已有带末尾 <code>/</code>{" "}
                  的旧短链，请去掉末尾斜杠或点击「复制短链」重新粘贴）。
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
                      onClick={onRequestRotate}
                    >
                      轮换写入密钥
                    </button>
                  ) : (
                    <div className="tokensig-confirm-row">
                      <button
                        type="button"
                        className="tokensig-btn tokensig-btn-danger"
                        disabled={isMutating}
                        onClick={onConfirmRotate}
                      >
                        {rotating ? "轮换中…" : "确认轮换"}
                      </button>
                      <button
                        type="button"
                        className="tokensig-btn tokensig-btn-ghost"
                        disabled={isMutating}
                        onClick={onCancelRotate}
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
                    className={`tokensig-btn tokensig-btn-secondary${copiedTarget === "cli-cmd-idle" ? " is-copied" : ""}`}
                    onClick={() => onCopy("cli-cmd-idle", cliInitCommands)}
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
                    disabled={loadingMe || isMutating}
                    onClick={onReload}
                  >
                    {loadingMe ? "刷新中…" : "刷新设备列表"}
                  </button>
                </div>
                <p className="tokensig-hint">
                  删除设备会释放绑定名额，其历史 Token 统计将永久保留（只增不减）；若该设备仍开启本地定时同步，下次上报会自动恢复其记录并延续高水位（不会重复叠加），如需彻底停止同步请在该设备上停用定时任务。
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
                          isMutating || serviceUnavailable || profile.isSuspended
                        }
                        onClick={() => onDeleteDevice(dev.deviceId)}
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

      <section
        className="tokensig-panel tokensig-guide"
        aria-label="任意企业飞书租户 3 分钟自助接入指引"
      >
        <div className="tokensig-panel-head">
          <h2 className="tokensig-section-title">任意企业飞书租户 3 分钟自助接入指引</h2>
        </div>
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
                className={`tokensig-btn tokensig-btn-secondary${copiedTarget === "rule" ? " is-copied" : ""}`}
                onClick={() => onCopy("rule", TOKENSIG_PREVIEW_RULE)}
              >
                {copiedTarget === "rule" ? "已复制" : "复制规则"}
              </button>
            </div>
          </li>
          <li>
            <strong>配置纯只读回调地址</strong>：在「事件与回调 → 回调配置」选择「将回调发送至开发者服务器」，将请求地址设置为下方 URL，并订阅{" "}
            <code>url.preview.get</code> 回调（<strong>请勿开启 Encrypt Key</strong>，保持默认明文回调）：
            <div className="tokensig-copy-row">
              <code className="tokensig-inline-code">{TOKENSIG_CALLBACK_URL}</code>
              <button
                type="button"
                className={`tokensig-btn tokensig-btn-secondary${copiedTarget === "callback" ? " is-copied" : ""}`}
                onClick={() => onCopy("callback", TOKENSIG_CALLBACK_URL)}
              >
                {copiedTarget === "callback" ? "已复制" : "复制地址"}
              </button>
            </div>
          </li>
          <li>
            <strong>发布正式版本</strong>：将应用可用范围设为企业全员或目标部门，创建版本并提交审核发布。
          </li>
          <li>
            <strong>粘贴专属短链验收</strong>：将上方生成的 <code>/api/tokensig/u/u_...</code>（无末尾{" "}
            <code>/</code>）短链粘贴进飞书个人签名，即刻展示实时 Token 消耗；点击签名将跳转至你在上方配置的合规目标链接（若旧签名含末尾{" "}
            <code>/</code>，请去掉末尾斜杠或重新复制粘贴）。
          </li>
        </ol>
      </section>
    </>
  );
}
