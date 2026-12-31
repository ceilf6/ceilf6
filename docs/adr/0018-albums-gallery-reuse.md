# ADR-0018：一级栏目「光影图册」（`/albums`）与瀑布流/看图器复用边界

- **状态**：已采纳
- **日期**：2026-12-31

## 背景

站点原有的一级栏目中，`/blog` 面向长文札记，`/awards` 专用于展示获奖证书。站主希望有一个轻量、无需撰写长文即可挂载图片与视觉回忆的独立栏目，首展挂入 2026 GitHub 年度总结海报。

## 考虑过的方案

1. **在 `/creation` 下新增二级子页**：不增加顶栏项数，但与研究创作过程记录混放，不利于直接作为图集浏览入口。
2. **新建独立组件与独立灯箱样式**：开发自由度高，但会复制 `WaterfallGallery`、`Awards.css` 与 `Viewer` 的布局和交互代码，违背全站组件复用规范并引入样式分裂。
3. **在顶栏「证书画廊」右侧新增一级栏目「光影图册」（`/albums`），复用现有瀑布流与全屏看图器**：顶栏保持四字全称与两字移动端简称（`图册`），`Albums` 与 `Awards` 共用同一套 `WaterfallGallery`、页面壳层样式与 `Viewer` 实例。

## 决策

采纳方案 3：

1. **顶栏与路由规范**：在 `SiteHeader` 的「证书画廊」右侧新增一级 Tab「光影图册」（移动端简称 `图册`，路由 `/albums`）；沉浸式看图二级路径挂于栏目路径下（`/albums/viewer?img=N`），符合全站 URL 层级规范。
2. **组件零复制复用**：
   - 将 `Award` 抽离为通用 `GalleryImage` 类型（支持可选 `date?: string` ISO 日期与 `formatGalleryDate` 点分格式化），`awards.ts` 与 `albums.ts` 共用同一结构；
   - `WaterfallGallery` 支持传入 `items`、`viewerPath`、`itemLabel`（缺省仍保持 `awards` 行为不变）；当图片包含 `date` 时，卡片在照片下方渲染极简独立日期图注条（仅展示 `YYYY.MM.DD`，不遮挡画面四角，并由 `ResizeObserver` 同步计入瀑布流 `gridRowEnd`；`RippleOverlay` 波纹覆盖层自动限定在 `.card-media` 图片区不覆盖日期条）；
   - `Viewer` 支持 `collection?: "awards" | "albums"` 切换数据源、标题、来源白名单（`/albums`）与加载文案，在单图集仅 1 张图时隐藏左右切图按钮与切图热键避免无效重载，且当图片包含 `date` 时于看图器左下角与右下角「查看原件」对称展示日期；
   - `Albums.tsx` 直接复用 `Awards.css` 的 `.awards-page` / `.awards-title` 壳层类，不额外复制样式表。
3. **路由与埋点一致**：在 `routePaths.ts` 将 `/albums/viewer` 纳入 `isViewerPath`（隐藏顶栏与主题装饰），并将 `/albums`、`/albums/viewer` 同步登记到前端 `site/src/analytics/track.ts` 与后端 `site/server/analytics/paths.py` 静态白名单。

## 站主判断

- 拒绝「瞬间」类命名，认为图片承载的感受与回忆并非转瞬即逝，拍板命名为「光影图册」（简称「图册」），放在「证书画廊」右侧并复用其瀑布流体验。
- 首展挂入 2026 GitHub 年度总结瑞士极简海报，落款指向后续建设的 `/workshop/git-wrapped`。

## 外部意见

待本步 PR 经 `review-board` 跨厂商评审后补充。

## 后果与运维入口

- 新增图册图片时按三档规格（原件、展示图、缩略图）放入独立媒体前缀 `site/public/album-media/imgs/`（避免与前端 `/albums` 路由撞目录导致 Nginx `try_files` 301/403，与 `/resume-awards/`、`/creation-media/` 惯例一致），并登记到 `site/src/data/albums.json`，由 `site/src/data/albums.test.ts` 自动守卫文件存在性、真实像素尺寸与禁止存在 `public/albums` 目录。
- 本步同时更新了 `site/server/analytics/paths.py` 静态埋点白名单，合入主线后需按部署文档执行 `DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh deploy` 同步后端白名单。
