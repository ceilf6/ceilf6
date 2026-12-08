import type { FormEvent } from "react";
import {
  DEFAULT_TEMPLATE,
  EXPERIMENTAL_ICON_PRESETS,
  MAX_TEMPLATE_LENGTH,
  TEMPLATE_PRESETS,
  TEMPLATE_VARIABLES,
  formatTokens,
  type RedirectPreviewResult,
  type TokenSigProfile,
  type TokenSigTotals,
  type TokenSigUnit,
} from "../../data/tokensig";
import type { SessionUser } from "../../data/comments";

export interface TokenSigPreviewStudioProps {
  user: SessionUser | null;
  profile: TokenSigProfile | null;
  template: string;
  unit: TokenSigUnit;
  iconKey: string;
  redirectUrl: string;
  activeTotals: TokenSigTotals;
  usingSampleTotals: boolean;
  previewTitle: string;
  redirectCheck: RedirectPreviewResult;
  iconKeyValid: boolean;
  saving: boolean;
  isMutating: boolean;
  serviceUnavailable: boolean;
  onChangeTemplate: (value: string) => void;
  onAppendVariable: (token: string) => void;
  onChangeUnit: (unit: TokenSigUnit) => void;
  onChangeIconKey: (value: string) => void;
  onChangeRedirectUrl: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
}

export function TokenSigPreviewStudio({
  user,
  profile,
  template,
  unit,
  iconKey,
  redirectUrl,
  activeTotals,
  usingSampleTotals,
  previewTitle,
  redirectCheck,
  iconKeyValid,
  saving,
  isMutating,
  serviceUnavailable,
  onChangeTemplate,
  onAppendVariable,
  onChangeUnit,
  onChangeIconKey,
  onChangeRedirectUrl,
  onSubmit,
}: TokenSigPreviewStudioProps) {
  return (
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

      <form className="tokensig-panel tokensig-form-panel" onSubmit={onSubmit}>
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
            onChange={(e) => onChangeTemplate(e.target.value)}
            placeholder={DEFAULT_TEMPLATE}
          />
          <div className="tokensig-chip-row" aria-label="可用模板变量">
            {TEMPLATE_VARIABLES.map((v) => (
              <button
                key={v.token}
                type="button"
                className="tokensig-chip"
                onClick={() => onAppendVariable(v.token)}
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
                onClick={() => onChangeTemplate(preset.template)}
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
              onClick={() => onChangeUnit("en")}
            >
              英文缩写（K / M / B）
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={unit === "zh"}
              className={`tokensig-seg-btn ${unit === "zh" ? "is-active" : ""}`}
              onClick={() => onChangeUnit("zh")}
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
              onClick={() => onChangeIconKey("")}
            >
              飞书默认链接图标（留空，推荐）
            </button>
            {EXPERIMENTAL_ICON_PRESETS.map((preset) => (
              <button
                key={preset.key}
                type="button"
                className={`tokensig-icon-option ${iconKey.trim() === preset.key ? "is-active" : ""}`}
                onClick={() => onChangeIconKey(preset.key)}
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
            onChange={(e) => onChangeIconKey(e.target.value)}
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
            onChange={(e) => onChangeRedirectUrl(e.target.value)}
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
  );
}
