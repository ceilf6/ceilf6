import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  DEFAULT_REDIRECT_URL,
  DEFAULT_TEMPLATE,
  MAX_TEMPLATE_LENGTH,
  TEMPLATE_PRESETS,
  TEMPLATE_VARIABLES,
  formatTokens,
  type RedirectPreviewResult,
  type TokenSigProfile,
  type TokenSigTotals,
  type TokenSigUnit,
} from "../../data/tokensig";
import {
  FALLBACK_ICON_COUNT,
  FALLBACK_ICON_GROUPS,
  SEARCH_BATCH_SIZE,
  buildFeishuIconUrl,
  getCachedTokenSigIconCatalog,
  isKnownHostedIcon,
  loadTokenSigIconCatalog,
  normalizeIconSearchText,
  type FeishuIconItem,
  type TokenSigIconCatalog,
} from "../../data/tokensigIcons";
import type { SessionUser } from "../../data/comments";

type StudioTab = "icons" | "presets";
type CatalogLoadState = "loading" | "ready" | "fallback";

interface SearchMatchItem extends FeishuIconItem {
  readonly groupName: string;
}

function DefaultLinkIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="tokensig-default-link-svg"
    >
      <path
        d="M18.85 2.7a5.04 5.04 0 0 0-7.1.97L8.97 7.37a4.78 4.78 0 0 0 .96 6.7l.97.73a1 1 0 0 0 1.2-1.6l-.97-.73a2.78 2.78 0 0 1-.56-3.9l2.78-3.7a3.04 3.04 0 1 1 4.8 3.72l-1.43 1.79a1 1 0 1 0 1.56 1.25l1.43-1.79a5.04 5.04 0 0 0-.86-7.14ZM5.15 21.3a5.04 5.04 0 0 0 7.1-.97l2.78-3.7a4.78 4.78 0 0 0-.96-6.7L13.1 9.2a1 1 0 0 0-1.2 1.6l.97.73a2.78 2.78 0 0 1 .56 3.9l-2.78 3.7a3.04 3.04 0 1 1-4.8-3.72l1.43-1.79a1 1 0 0 0-1.56-1.25l-1.43 1.79a5.04 5.04 0 0 0 .86 7.14Z"
        fill="currentColor"
      />
    </svg>
  );
}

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
  const [activeTab, setActiveTab] = useState<StudioTab>("icons");
  const [iconQuery, setIconQuery] = useState("");
  const [searchLimit, setSearchLimit] = useState<number>(SEARCH_BATCH_SIZE);
  const [catalog, setCatalog] = useState<TokenSigIconCatalog | null>(() =>
    getCachedTokenSigIconCatalog(),
  );
  const [catalogState, setCatalogState] = useState<CatalogLoadState>(() =>
    getCachedTokenSigIconCatalog() ? "ready" : "loading",
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const [pickedGroupName, setPickedGroupName] = useState<string | null>(null);
  const [manualIconKey, setManualIconKey] = useState<string | null>(null);

  useEffect(() => {
    const forceReload = reloadNonce > 0;
    if (!forceReload) {
      const existing = getCachedTokenSigIconCatalog();
      if (existing) {
        setCatalog(existing);
        setCatalogState("ready");
        return;
      }
    }

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setCatalogState("loading");
      void loadTokenSigIconCatalog({ forceReload }).then((loaded) => {
        if (cancelled) return;
        if (loaded) {
          setCatalog(loaded);
          setCatalogState("ready");
        } else {
          setCatalogState("fallback");
        }
      });
    });

    return () => {
      cancelled = true;
    };
  }, [reloadNonce]);

  const trimmedIconKey = iconKey.trim();
  const activeGroups = catalog ? catalog.groups : FALLBACK_ICON_GROUPS;
  const matchedSavedGroup = trimmedIconKey
    ? activeGroups.find((g) => g.images.some((i) => i.k === trimmedIconKey))
    : undefined;
  const activeSelectedGroup =
    (pickedGroupName
      ? activeGroups.find((g) => g.name === pickedGroupName)
      : undefined) ??
    matchedSavedGroup ??
    activeGroups.find((g) => g.name === "本月热门") ??
    activeGroups[0] ??
    null;
  const normalizedQuery = normalizeIconSearchText(iconQuery);

  const searchMatches = useMemo<readonly SearchMatchItem[]>(() => {
    if (!normalizedQuery) return [];
    const seen = new Set<string>();
    const results: SearchMatchItem[] = [];
    for (const group of activeGroups) {
      const groupMatched = normalizeIconSearchText(group.name).includes(
        normalizedQuery,
      );
      for (const item of group.images) {
        if (
          !seen.has(item.k) &&
          (groupMatched ||
            normalizeIconSearchText(item.d).includes(normalizedQuery) ||
            item.k.toLowerCase().includes(normalizedQuery))
        ) {
          seen.add(item.k);
          results.push({ ...item, groupName: group.name });
        }
      }
    }
    return results;
  }, [activeGroups, normalizedQuery]);

  const visibleSearchMatches = searchMatches.slice(0, searchLimit);
  const remainingSearchCount = searchMatches.length - visibleSearchMatches.length;

  const primaryAppMappedSet = useMemo(
    () =>
      catalog?.primaryAppMappedKeys
        ? new Set<string>(catalog.primaryAppMappedKeys)
        : null,
    [catalog],
  );

  // catalog 未就绪（loading 或 fallback）时，未知的已保存 Key 继续以默认图标占位，避免误请求 open.feishu.cn；
  // 用户在输入框手工填入的企业自定义 Key 则在任意加载态立即渲染预览。
  const canRenderPreviewImage =
    Boolean(trimmedIconKey) &&
    iconKeyValid &&
    (isKnownHostedIcon(trimmedIconKey) ||
      catalogState === "ready" ||
      manualIconKey === trimmedIconKey);

  // 若 catalog 未携带 primaryAppMappedKeys（如全新空映射源站 1A 基础清单），同样视为默认应用尚未同步映射
  const showPrimaryAppSyncNotice =
    catalogState === "ready" &&
    Boolean(trimmedIconKey) &&
    iconKeyValid &&
    isKnownHostedIcon(trimmedIconKey) &&
    (primaryAppMappedSet === null || !primaryAppMappedSet.has(trimmedIconKey));

  const handleQueryChange = (nextQuery: string) => {
    setIconQuery(nextQuery);
    setSearchLimit(SEARCH_BATCH_SIZE);
    if (activeTab !== "icons") {
      setActiveTab("icons");
    }
  };

  const handleSelectGroup = (groupName: string) => {
    setPickedGroupName(groupName);
    if (iconQuery) {
      setIconQuery("");
      setSearchLimit(SEARCH_BATCH_SIZE);
    }
  };

  const handlePickPresetIcon = (nextKey: string, groupName?: string) => {
    setManualIconKey(null);
    setPickedGroupName(groupName ?? null);
    onChangeIconKey(nextKey);
  };

  const handleRetryCatalog = () => {
    setCatalogState("loading");
    setReloadNonce((n) => n + 1);
  };

  const renderIconCell = (
    itemKey: string,
    reactKey: string,
    ariaLabel: string,
    title: string,
    groupName?: string,
  ) => {
    const selected = trimmedIconKey === itemKey;
    return (
      <button
        key={reactKey}
        type="button"
        aria-pressed={selected}
        className={`tokensig-icon-cell ${selected ? "is-selected" : ""}`}
        title={title}
        aria-label={ariaLabel}
        onClick={() => handlePickPresetIcon(itemKey, groupName)}
      >
        <img
          className="tokensig-feishu-tint"
          loading="lazy"
          src={buildFeishuIconUrl(itemKey)}
          alt=""
        />
      </button>
    );
  };

  return (
    <form
      className="tokensig-panel tokensig-studio-shell"
      onSubmit={onSubmit}
      aria-label="飞书签名实时预览与编辑"
    >
      <div className="tokensig-studio-grid">
        {/* 左栏：原版双栏控制区（跳转目标、文案+变量胶囊、单位、动图搜索与 71 分组面板 / 预设 Tab） */}
        <div className="tokensig-controls-col">
          <div className="tokensig-row">
            <label htmlFor="tokensig-redirect-url" className="tokensig-row-label">
              跳转目标
            </label>
            <div className="tokensig-input-wrap">
              <input
                id="tokensig-redirect-url"
                type="url"
                className="tokensig-input tokensig-input-with-clear tokensig-mono"
                value={redirectUrl}
                onChange={(e) => onChangeRedirectUrl(e.target.value)}
                placeholder="https://www.wangjinghong.com/workshop/tokensig 或企业飞书云文档链接"
              />
              {redirectUrl && (
                <button
                  type="button"
                  className="tokensig-clear-btn"
                  aria-label="重置跳转目标"
                  title="恢复默认跳转链接"
                  onClick={() => onChangeRedirectUrl(DEFAULT_REDIRECT_URL)}
                >
                  ×
                </button>
              )}
            </div>
          </div>

          <div className="tokensig-row">
            <label htmlFor="tokensig-template" className="tokensig-row-label">
              签名文案
            </label>
            <div className="tokensig-input-wrap">
              <input
                id="tokensig-template"
                type="text"
                className="tokensig-input tokensig-input-with-clear"
                value={template}
                maxLength={MAX_TEMPLATE_LENGTH}
                onChange={(e) => onChangeTemplate(e.target.value)}
                placeholder={DEFAULT_TEMPLATE}
              />
              <button
                type="button"
                className="tokensig-clear-btn"
                aria-label="恢复默认签名文案"
                title="恢复默认文案"
                onClick={() => onChangeTemplate(DEFAULT_TEMPLATE)}
              >
                ×
              </button>
            </div>
          </div>

          <div className="tokensig-var-bar" aria-label="可用模板变量">
            {TEMPLATE_VARIABLES.map((v) => (
              <button
                key={v.token}
                type="button"
                className="tokensig-var-pill"
                title={v.title}
                onClick={() =>
                  onAppendVariable(v.insertToken ? v.insertToken() : v.token)
                }
              >
                + {v.label} {v.token}
              </button>
            ))}
          </div>

          <div className="tokensig-row">
            <span className="tokensig-row-label">数字单位</span>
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

          <div className="tokensig-row">
            <label htmlFor="tokensig-icon-filter" className="tokensig-row-label">
              图标过滤
            </label>
            <div className="tokensig-input-wrap">
              <input
                id="tokensig-icon-filter"
                type="text"
                className="tokensig-input tokensig-input-with-clear"
                value={iconQuery}
                onChange={(e) => handleQueryChange(e.target.value)}
                placeholder="搜索分组或图标（如：蜡笔小新 / 奥特曼 / 666 / 牛 / 加油）"
              />
              {iconQuery && (
                <button
                  type="button"
                  className="tokensig-clear-btn"
                  aria-label="清空图标搜索"
                  onClick={() => handleQueryChange("")}
                >
                  ×
                </button>
              )}
            </div>
          </div>

          <div className="tokensig-tabs" role="tablist" aria-label="图标与文案预设">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "icons"}
              className={`tokensig-tab-btn ${activeTab === "icons" ? "is-active" : ""}`}
              onClick={() => setActiveTab("icons")}
            >
              {catalog
                ? `动图图标（${catalog.uniqueIcons.toLocaleString("en-US")}）`
                : "动图图标（精选）"}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "presets"}
              className={`tokensig-tab-btn ${activeTab === "presets" ? "is-active" : ""}`}
              onClick={() => setActiveTab("presets")}
            >
              文案预设
            </button>
          </div>

          {catalogState === "fallback" && (
            <div
              className="tokensig-catalog-fallback"
              data-testid="tokensig-catalog-fallback"
              role="status"
            >
              <span>
                完整动图目录暂未就绪，已回退展示内置精选（{FALLBACK_ICON_COUNT}{" "}
                款）。
              </span>
              <button
                type="button"
                className="tokensig-inline-retry-btn"
                onClick={handleRetryCatalog}
              >
                重试加载
              </button>
            </div>
          )}

          {activeTab === "icons" ? (
            <>
              <div
                className="tokensig-group-bar"
                role="group"
                aria-label="动图图标分组"
              >
                {activeGroups.map((group, idx) => {
                  const isActive =
                    !normalizedQuery && activeSelectedGroup?.name === group.name;
                  return (
                    <button
                      key={`${idx}-${group.name}`}
                      type="button"
                      aria-pressed={isActive}
                      className={`tokensig-group-chip ${isActive ? "is-active" : ""}`}
                      onClick={() => handleSelectGroup(group.name)}
                    >
                      <span>{group.name}</span>
                      <span className="tokensig-group-chip-count" aria-hidden="true">
                        {group.images.length}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="tokensig-scroll-box" data-testid="tokensig-icon-gallery">
                <div className="tokensig-group-tag">基础图标</div>
                <div className="tokensig-icon-grid">
                  <button
                    type="button"
                    aria-pressed={trimmedIconKey === ""}
                    className={`tokensig-icon-cell ${trimmedIconKey === "" ? "is-selected" : ""}`}
                    title="默认飞书链接图标（不传 image_key）"
                    aria-label="默认飞书链接图标"
                    onClick={() => handlePickPresetIcon("")}
                  >
                    <DefaultLinkIcon />
                  </button>
                </div>

                {normalizedQuery ? (
                  searchMatches.length > 0 ? (
                    <div>
                      <div className="tokensig-group-tag">
                        检索结果（{visibleSearchMatches.length}/{searchMatches.length}）
                      </div>
                      <div className="tokensig-icon-grid">
                        {visibleSearchMatches.map((item) =>
                          renderIconCell(
                            item.k,
                            `search-${item.k}`,
                            `动图图标 ${item.d}（${item.groupName}）`,
                            `${item.groupName} · ${item.d}`,
                            item.groupName,
                          ),
                        )}
                      </div>
                      {remainingSearchCount > 0 && (
                        <button
                          type="button"
                          className="tokensig-load-more-btn"
                          onClick={() =>
                            setSearchLimit((prev) => prev + SEARCH_BATCH_SIZE)
                          }
                        >
                          加载更多（剩余 {remainingSearchCount} 项）
                        </button>
                      )}
                    </div>
                  ) : (
                    <p className="tokensig-hint">未找到匹配的动图，换个关键词试试。</p>
                  )
                ) : (
                  activeSelectedGroup && (
                    <div>
                      <div className="tokensig-group-tag">
                        {activeSelectedGroup.name}
                      </div>
                      <div className="tokensig-icon-grid">
                        {activeSelectedGroup.images.map((item, idx) =>
                          renderIconCell(
                            item.k,
                            `${activeSelectedGroup.name}-${item.k}-${idx}`,
                            `动图图标 ${item.d}`,
                            item.d,
                            activeSelectedGroup.name,
                          ),
                        )}
                      </div>
                    </div>
                  )
                )}
              </div>
            </>
          ) : (
            <div className="tokensig-scroll-box" data-testid="tokensig-preset-list">
              <div className="tokensig-preset-stack">
                {TEMPLATE_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className="tokensig-preset-item"
                    onClick={() => onChangeTemplate(preset.template)}
                  >
                    <span className="tokensig-preset-name">{preset.label}</span>
                    <code className="tokensig-preset-val">{preset.template}</code>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="tokensig-custom-icon-row">
            <label htmlFor="tokensig-icon-key" className="tokensig-custom-icon-label">
              当前图标 Key
            </label>
            <input
              id="tokensig-icon-key"
              type="text"
              className={`tokensig-input tokensig-mono ${!iconKeyValid ? "is-invalid" : ""}`}
              aria-invalid={!iconKeyValid}
              aria-describedby={!iconKeyValid ? "tokensig-icon-key-error" : undefined}
              value={iconKey}
              onChange={(e) => {
                setManualIconKey(e.target.value.trim());
                setPickedGroupName(null);
                onChangeIconKey(e.target.value);
              }}
              placeholder="点选上方动图自动填入，留空则使用默认链接图标，也可粘贴自定义 img_v3_*"
            />
          </div>
          {!iconKeyValid && (
            <p
              id="tokensig-icon-key-error"
              className="tokensig-field-error"
              aria-live="polite"
            >
              图标 Key 格式无效，请留空或填入合法的 img_* 标识。
            </p>
          )}
          {showPrimaryAppSyncNotice && (
            <p
              className="tokensig-sync-notice"
              data-testid="tokensig-icon-sync-notice"
              role="status"
            >
              本站默认飞书应用尚未同步此图标映射：网页可正常预览，默认应用暂回退链接图标；企业自建应用请填自有{" "}
              <code>image_key</code>。
            </p>
          )}
          <p className="tokensig-hint" data-testid="tokensig-app-isolation-note">
            飞书 <code>image_key</code> 按 <code>app_id</code>{" "}
            隔离：预设供本站默认应用映射；企业自建应用可将自有{" "}
            <code>img_*</code> 填入上方输入框。
          </p>

          <p className="tokensig-hint">
            跳转白名单：支持 <code>wangjinghong.com</code>、<code>github.com</code> 与飞书官方云文档域名（
            <code>*.feishu.cn</code> / <code>*.larkoffice.com</code> /{" "}
            <code>*.larksuite.com</code> 的 <code>/wiki/</code>、<code>/docx/</code>、
            <code>/doc/</code>、<code>/docs/</code>、<code>/base/</code>、
            <code>/sheets/</code> 路径）。
          </p>
        </div>

        {/* 右栏：山水头图飞书个人名片实时动图预览 + 指标摘要 + 保存操作 */}
        <div className="tokensig-preview-col">
          <div className="tokensig-panel-head">
            <h2 className="tokensig-section-title">飞书名片实时预览</h2>
            <span className="tokensig-badge">
              {usingSampleTotals ? "示例数据预览" : "实时设备汇总"}
            </span>
          </div>

          <div className="tokensig-profile-card" data-testid="tokensig-preview-card">
            <div className="tokensig-card-banner" aria-hidden="true">
              <svg viewBox="0 0 400 110" preserveAspectRatio="none">
                <rect width="400" height="110" className="tokensig-banner-sky" />
                <polygon
                  points="0,80 75,38 155,75 240,28 335,68 400,42 400,110 0,110"
                  className="tokensig-banner-mtn-far"
                />
                <polygon
                  points="40,86 135,45 225,84 310,46 400,82 400,110 0,110"
                  className="tokensig-banner-mtn-near"
                />
                <rect y="86" width="400" height="24" className="tokensig-banner-mist" />
              </svg>
            </div>

            <div className="tokensig-card-body">
              <div className="tokensig-avatar-ring" aria-hidden="true">
                <div className="tokensig-avatar-core">
                  {user?.displayName ? user.displayName.slice(0, 1) : "飞"}
                </div>
              </div>

              <div className="tokensig-card-username">
                {user?.displayName || "飞书用户"}
              </div>

              <div className="tokensig-sig-line">
                <span className="tokensig-sig-icon-slot" aria-hidden="true">
                  {canRenderPreviewImage ? (
                    <img
                      className="tokensig-feishu-tint"
                      src={buildFeishuIconUrl(trimmedIconKey)}
                      alt=""
                    />
                  ) : (
                    <DefaultLinkIcon />
                  )}
                </span>
                <span
                  className="tokensig-sig-text"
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
                <span className="tokensig-char-count">
                  {template.length}/{MAX_TEMPLATE_LENGTH}
                </span>
              </div>
            </div>
          </div>

          <div className="tokensig-metrics" aria-label="统计维度摘要">
            {(
              [
                ["累计总计", activeTotals.all],
                ["今日（上海）", activeTotals.today],
                ["近 7 天", activeTotals.week],
                ["本月累计", activeTotals.month],
              ] as const
            ).map(([label, val]) => (
              <div key={label} className="tokensig-metric">
                <span className="tokensig-metric-label">{label}</span>
                <strong className="tokensig-metric-val">
                  {formatTokens(val, unit)}
                </strong>
              </div>
            ))}
          </div>

          <div className="tokensig-form-actions">
            {profile ? (
              <button
                type="submit"
                className="tokensig-btn tokensig-btn-primary tokensig-btn-full"
                disabled={isMutating || serviceUnavailable || profile.isSuspended}
              >
                {saving ? "保存中…" : "保存配置到云端"}
              </button>
            ) : (
              <span className="tokensig-form-note">
                {user
                  ? "在下方开通 tokenSig 服务后即可保存当前动图与文案配置到云端。"
                  : "登录并开通服务后可将当前挑选的动图与文案配置保存到云端。"}
              </span>
            )}
          </div>
        </div>
      </div>
    </form>
  );
}
