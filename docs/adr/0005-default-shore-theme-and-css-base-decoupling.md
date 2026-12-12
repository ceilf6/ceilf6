# ADR-0005：新访客默认主题对齐为海滩（`shore`）并与 CSS `:root` 暗色基线解耦

- **状态**：已采纳
- **日期**：2026-12-12

## 背景

PR #104 将顶栏主题切换浮层的展示顺序调整为「海滩（`shore`）→ 森林（`forest`）→ 星夜（`midnight`）」，将日间暖沙浅色主题「海滩」置于首位；但前后端五源契约（`site/src/theme/theme.ts`、`site/index.html`、`site/server/accounts/context_processors.py`、`site/server/templates/account/base.html`）中的无 Cookie / 无 `localStorage` 回退默认值仍停留在 `midnight`，导致首次访问的新访客默认落在菜单末位的星夜主题。

与此同时，`site/src/styles/tokens.css` 与 `site/server/templates/account/base.html` 的 `:root` 选择器承担着全站暗色基础层（灯箱 `.viewer-screen` / `.note-zoom` 锁定暗色阅读环境、`--card-action-fg` 仅在 `:root[data-theme="shore"]` 局部定义以保护深色主题平台卡品牌色回退，以及 `decor-contrast.mjs` 与 `primary-button-contrast.test.ts` 的 `:root` 基准解析）。

## 考虑过的方案

- **方案 A（采纳）：显式解耦 CSS 基础层（`CSS_BASE_THEME = "midnight"`）与运行期新访客默认主题（`DEFAULT_THEME = "shore"`），静态 HTML 根节点直出 `data-theme="shore"`**
  - 保留 `tokens.css` 与 `account/base.html` 中 `:root` 为 `midnight` 暗色令牌基线，`:root[data-theme="forest"]` 与 `:root[data-theme="shore"]` 作为规范主题覆盖块，零改动既有颜色令牌级联、灯箱锁定与对比度计算器；
  - 将 `theme.ts`（`DEFAULT_THEME`）、`index.html`（静态 `<html lang="zh-CN" data-theme="shore">`、默认 `<meta name="theme-color" content="#f7f0e1" />`、首屏防闪 `html { background-color: #f7f0e1 }` 与内联脚本无存储回退 `t = "shore"`）、Django `context_processors.py`（`DEFAULT_SITE_THEME = "shore"`）与 `account/base.html`（`data-theme="{{ site_theme|default:'shore' }}"`）统一更新为 `shore`；
  - 在 `theme.test.ts` 与 `account-tokens.test.mjs` 中将「HTML 首屏防闪默认底色 / 模板属性默认回退」（绑定 `DEFAULT_THEME`）与「CSS `:root` 基础块及 `:root[data-theme=...]` 覆盖块集合」（绑定 `CSS_BASE_THEME`）拆分为两套独立守卫。
- **方案 B（放弃）：将 `tokens.css` 与 `account/base.html` 的 `:root` 直接改写为 `shore` 浅色令牌，把 `midnight` 拆成 `:root[data-theme="midnight"]`**
  - 会破坏 `--card-action-fg` 禁止出现在 `:root` 的品牌色回退契约（必须在 `midnight` 与 `forest` 显式重置或改写组件级联），并影响锁定暗色语义的配图与证书灯箱以及既有装饰/主按钮对比度解析器，改动面与回归风险远大于收益。

## 决策

1. **运行期新访客默认主题统一为 `shore`（海滩）**：当请求无合法 `wjh_theme` Cookie 且浏览器无合法 `wjh-theme` `localStorage` 时，SPA 首屏脚本、`initTheme()` / `normalizeTheme()` 以及 Django `resolve_site_theme()` 与服务端 HTML 模板统一采用 `shore`（`#f7f0e1`），与顶栏「海滩 → 森林 → 星夜」首位严格一致。
2. **静态 HTML 根节点预置 `data-theme="shore"` 保障无 JS 可读性**：`site/index.html` 静态声明 `<html lang="zh-CN" data-theme="shore">`，确保即使客户端禁用 JavaScript，浅色首屏底色 `#f7f0e1` 也始终命中 `:root[data-theme="shore"]` 深色正文令牌，不会退回 `:root` 亮白文字；启用 JavaScript 时由 `<head>` 唯一同步内联脚本在首次绘制前按 `Cookie -> localStorage -> "shore"` 覆写。
3. **固化 `CSS_BASE_THEME` 与 `DEFAULT_THEME` 双常量跨源门禁**：`theme.ts` 同时导出 `CSS_BASE_THEME = "midnight"` 与 `DEFAULT_THEME = "shore"`；极光 WebGL 对比度门禁 `verify-aurora-contrast.mjs` 继续通过显式注入 `wjh_theme=midnight` Cookie 校验加色回归基线后再切换采样 `forest` 与 `shore`。

## 站主判断

- 按照顶栏「海滩 → 森林 → 星夜」的顺序，新访客首次打开网站应当默认看到排在第一位的「海滩」主题（此前调整菜单顺序时遗漏了同步更新默认主题）。

## 外部意见

- 多模型跨厂商方案评审（2026-12-12）：指出若保持 CSS `:root` 为 `midnight` 而仅把 `index.html` 默认底色改为 `#f7f0e1`，在禁用 JS 或脚本执行前的静态 DOM 上若缺少 `data-theme="shore"` 属性会导致浅底配亮字对比度失守；同时指出跨源测试需显式区分 `nonDefaultThemes` 与 `nonCssBaseThemes` 及主题装饰探针的默认回退表达式，均已纳入实现与自动化单测。

## 后果与运维入口

- 全新无存储访客首次打开全站 SPA 各路由或 `/accounts/*` 认证页均零闪烁呈现「海滩」浅色主题；注意本次上线前曾访问过站点的浏览器已被旧版首屏脚本自动写入 1 年期 `wjh_theme=midnight` Cookie（或用户主动选择的其他主题），在既有 Cookie 过期或清除前将继续维持原记录主题，公网验证默认主题须在无痕窗口或无 Cookie 条件下执行（例如 `curl --noproxy '*' -sS https://www.wangjinghong.com/accounts/login/ | grep -o 'data-theme="[a-z]*"'` 断言输出 `data-theme="shore"`）；
- 静态前端（`deploy/publish.sh site`）与 Django 后端（`DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh deploy`）须同步发布，防止无 Cookie 新访客在 SPA 与 `/accounts/*` 间出现主题不一致（本地验证命令：`npm test`、`.venv/bin/python server/manage.py test`、`node site/scripts/verify-theme-decor.mjs --headless`、`node site/scripts/verify-aurora-contrast.mjs --headless`）。
