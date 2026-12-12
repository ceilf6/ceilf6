# ADR-0006：全站所有页面统一三主题联动自然意象矢量图标与 `/favicon.ico` 兜底

- **状态**：已采纳
- **日期**：2026-12-12

## 背景

此前站点存在三处浏览器标签页图标断层：

1. SPA 入口 `site/index.html` 将个人证件照 `/assets/Profile.jpg` 直接用作 `<link rel="icon" id="favicon">`，在 `16×16` / `32×32` 标签栏尺寸下细节糊成缩略色块，且与顶栏「海滩（`shore`）→ 森林（`forest`）→ 星夜（`midnight`）」三套自然主题语义脱节；
2. 服务端渲染页面（`/accounts/*` 全部认证与设置页、`/ops-console/*` 运维后台及弹窗回执页、`400/403/403_csrf/404/429/500` 错误页及 TokenSig 飞书爬虫 HTML 页）未声明任何 `<link rel="icon">`，而根路径 `/favicon.ico` 在静态目录中缺失，落入 Nginx `try_files $uri $uri/ /index.html` 返回 `text/html` 导致非 SPA 页面标签栏完全无图标；
3. 证书查看器 `/awards/viewer` 通过 `useDynamicFavicon` 将当前查看证书缩略为 `64×64` `data:image/png` 覆盖标签图标，使全站图标体验不一致。

站主要求将 `wangjinghong.com` 所有页面统一替换为新的站点图标，同时原地保留仓根 `assets/Profile.jpg` 不删除。

## 考虑过的方案

- **方案 A（采纳）：三套静态预烘自然意象 SVG 矢量徽章 + 跨栈 `wjh_theme` 实时联动 + 多尺寸 `/favicon.ico` 静态兜底，退役 `useDynamicFavicon`**
  - 在 `site/public/` 提供与顶栏 `SiteHeader.tsx` 主题图标同源的三枚 `64×64` 圆角方牌矢量图标 `favicon-shore.svg`（暖沙底遮阳伞与海浪）、`favicon-forest.svg`（松林深底翠叶与萤火）、`favicon-midnight.svg`（星夜深蓝底香槟金新月与四芒星），前景主体相对底板渐变全停点对比度均高于 `5.4:1`；
  - 由可复现脚本 `site/scripts/build-favicon-ico.mjs` 从默认主题 `favicon-shore.svg` 透明背景栅格化封装 `16×16` + `32×32` 8-bit RGBA PNG 双帧 `site/public/favicon.ico`，同时作为 `<link rel="icon" href="/favicon.ico" sizes="32x32">` 回退项以及无 `<link>` 的 API JSON / 静态媒体直链浏览器自动探测兜底；
  - 所有 HTML 响应统一声明 `<link rel="icon" href="/favicon.ico" sizes="32x32">` 与 `<link rel="icon" id="favicon" type="image/svg+xml" sizes="any" href="/favicon-<theme>.svg">`：SPA 首屏内联脚本在同步解析 `<head>` 阶段按解析主题原地修正 `href`（在 Chromium `ContentFaviconDriver` 下实测非默认主题 Cookie 首屏零多余 `/favicon-shore.svg` 或 `/favicon.ico` 请求），`initTheme()` 在 `href` 已匹配时保持同一节点零二次请求，页内 `setTheme()` 通过 `replaceWith` 新 `<link>` 强制浏览器即时刷新标签图标；Django 侧覆盖 `account/base.html`、递归继承的 `admin/base_site.html` 与独立弹窗回执 `admin/popup_response.html`、`400/403/403_csrf/404/429/500.html`（配零数据库依赖的 `handler500 = "config.views.server_error_view"`）以及 TokenSig `LarkUrl` 爬虫 HTML 正常与降级双分支；
  - 移除 `Viewer.tsx` 的 `useDynamicFavicon` 并删除 `site/src/hooks/useDynamicFavicon.ts`，仓根 `assets/Profile.jpg` 与 `deploy/assets.py` 原地保留不动。
- **方案 B（放弃）：单一固定配色静态图标（不随三套主题切换）**
  - 无法与顶栏主题切换器及跨栈 `wjh_theme` 同步机制形成呼应，在深浅跨越极大的「海滩」与「星夜 / 森林」切换时缺少即时的标签栏反馈。
- **方案 C（放弃）：运行时 Canvas 动态绘制 `data:image/png` 图标**
  - 依赖客户端 JavaScript 执行，无法覆盖无脚本或纯服务端渲染的 `/accounts/*`、Django Admin、错误页及爬虫 HTML，且在高清屏与多尺寸缩放下不如原生矢量 SVG 锐利。

## 决策

1. **双 `<link rel="icon">` 标准声明**：全站所有 HTML 页面统一输出 `sizes="32x32"` 的 `/favicon.ico` 与 `type="image/svg+xml" sizes="any"` 的 `/favicon-<theme>.svg`（显式 `sizes="any"` 防止 Chromium 在同时存在精确尺寸 `.ico` 与无 `sizes` `.svg` 时优先抓取位图）。
2. **前后端全页面同源联动**：前端由 `site/index.html` 唯一首屏内联脚本与 `site/src/theme/theme.ts` `syncFavicon()` 驱动，证书查看页 `/awards/viewer` 不再覆盖标签图标；后端所有 HTML 模板与 `handler500` / TokenSig 爬虫响应均统一经 `resolve_site_theme(request)` 白名单解析 `wjh_theme` Cookie（缺失或非法回落 `shore`）。
3. **保留原证件照资产与自动化浏览器门禁**：按站主要求原地保留仓根 `assets/Profile.jpg`（本次改动后 `site/` 生产源码已零 `Profile.jpg` 引用，仅 `deploy/assets.py` 继续随静态发布分发该文件）；通过 `favicon-assets.test.mjs`（SVG 安全自包含、`data-role` 对比度复算、源哈希对账、`node:zlib` PNG 像素解码）与 `verify-favicons-browser.mjs`（Chrome `--headless=new` 独立 `BrowserContext` 自主图标请求精确计数）锁定全链路契约。

## 站主判断

- 原证件照作为浏览器标签页小图标过于抽象，希望换成清晰的新图标并覆盖 `wangjinghong.com` 的所有页面（包括此前无图标的 `/accounts` 等页面）；原 `assets/Profile.jpg` 文件保留在原处不删除。

## 外部意见

- 多模型跨厂商方案评审（2026-12-12）：指出 SVG `<link rel="icon">` 必须补充 `sizes="any"` 以避免 Chromium 回退请求 `32×32` `.ico`、服务端 `500.html` 需注册零数据库依赖的自定义 `handler500` 以支持主题 Cookie 联动且兼容空 `Context()` 安全降级，以及浏览器验收应通过隔离 `BrowserContext` 观测 `ContentFaviconDriver` 真实自主请求计数，均已采纳落地。

## 后果与运维入口

- 全站任意 SPA 路由、`/accounts/*`、`/ops-console/*`、服务端 `400/403/403_csrf/404/500` 错误页、TokenSig 爬虫 HTML 页以及直接打开静态资源或 API JSON 时均拥有清晰的自然意象图标；
- 若后续调整默认主题 `favicon-shore.svg` 的图形或配色，需重新运行 `node site/scripts/build-favicon-ico.mjs` 更新 `site/public/favicon.ico`（每帧内嵌 `favicon-source-sha256` PNG `tEXt` 元数据块，未重跑时会被 CI 中的 `favicon-assets.test.mjs` 与 `node site/scripts/build-favicon-ico.mjs --check` 直接拦截）；
- **CI 自动门禁与本地无头浏览器门禁分工**：GitHub Actions `Verify`（`.github/workflows/verify.yml`）自动执行前端 Vitest 单测、`site/scripts/favicon-assets.test.mjs`（SVG 自包含/对比度、源哈希同步与 `node:zlib` PNG 像素校验）以及经 `site/scripts/server-verify.test.mjs` 驱动的 Django 全套 `manage.py test`（覆盖 `/accounts/*`、`admin:index`、`400/403/403_csrf/404`、`config.urls.handler500` 真实路由异常与 TokenSig 爬虫全页面模板断言）；`node site/scripts/verify-favicons-browser.mjs` 与仓库既有的 `verify-theme-decor.mjs`、`verify-aurora-contrast.mjs` 同属本地无头 Chromium（`--headless=new`）门禁，`Verify` CI 不内置运行，须由开发 Agent 或维护者在修改图标/主题/路由模板提 PR 前及发版前人工执行核验；
- 本变更同时涉及静态 `site/public/` 产物与 Django 模板/视图，上线时须依次完成静态站点发布（`deploy/publish.sh site`）与 Django 服务发布（`DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh deploy`）。
