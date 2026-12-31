# ADR-0019：数字工坊「GitHub 年度总结」（`/workshop/git-wrapped`）前后端聚合与纯矢量出图架构

- **状态**：已采纳
- **日期**：2026-12-31

## 背景

站主希望在「数字工坊」下提供在线工具 `/workshop/git-wrapped`，供访问者输入任意 GitHub ID 后一键生成 4 张不同风格的年度总结图片（支持在线查看与下载任意一张高清 PNG），每张图右下角统一落款 `wangjinghong.com/workshop/git-wrapped`。

## 考虑过的方案

1. **纯前端直连 GitHub API**：匿名 REST 限流仅 60 次/小时、无法读取 GraphQL 完整 365 天贡献日历，且浏览器绘制第三方头像到 Canvas 易触发 CORS 污染导致无法导出 PNG。
2. **服务端引入 Headless Browser 截图**：需在 ECS 常驻 Chromium，内存开销与运维复杂度高。
3. **Django 轻量只读聚合接口 + 前端纯原生 SVG 矢量渲染与离屏 Canvas 2× 导出**：服务端通过 `api.github.com` 聚合年度结构化数据并经 Pillow 清洗头像转 Data URL，前端零 `<foreignObject>` 纯 SVG 构建 4 套风格海报，既支持实时无损预览与 `ImageLightbox` 全屏查看，又能跨浏览器零跨域导出 `2160×2880` PNG。

## 决策

采纳方案 3：

1. **无库表、零迁移的独立 `workshop` App**：新增 `GET /api/workshop/git-wrapped/?username=<id>&year=<year>`（仅 GET 只读），零数据库迁移，支持无损回滚与 `GIT_WRAPPED_ENABLED` / `.git-wrapped-disabled` 应急关停开关。
2. **上游通道与安全边界**：
   - 严格校验 GitHub 用户名正则（1–39 位字母、数字或单连字符）与年份区间（`2008..当前年`）；
   - 配置 `GITHUB_TOKEN` 时走 `api.github.com/graphql` 单次查询（国内 ECS 实测可直连 `api.github.com` 与 `avatars.githubusercontent.com`），未配置 token 时降级走公开 REST API；
   - 头像拉取严格限制白名单域名（`avatars.githubusercontent.com`、`github.com`）、HTTPS 与 2 MiB 上限，经 Pillow 重编码为 `160×160` PNG Data URL 消除 SSRF 与 Canvas 跨域污染；
   - 接入每 IP 滑动限流（`20/min`, `120/hour`）与缓存（成功 30 分钟、404 5 分钟）。
3. **前端内容聚焦与极简文案**：
   - 页面仅保留「GitHub 年度总结」极简输入与 4 图展示区（暖沙刊物、星夜流金、瑞士极简、森林 3D 天际线），不堆砌解释性文案，不出现限定分享平台的词汇；
   - 4 张海报严格聚焦全年贡献热力图、贡献量（Commits / PRs / Issues）与成就（Stars / 排名 / 勋章），统一落款 `wangjinghong.com/workshop/git-wrapped`；
   - 看图直接复用公共 `ImageLightbox` 组件，样式 100% 消费 `tokens.css` 令牌。

## 站主判断

- 明确海报只保留「全年热力图、贡献量（commits / issues / PRs）、成就（stars / 排名）」，不展示常用语言等无关维度。
- 明确工坊文案极简，不出现「朋友圈」等场景限定词，交互纯粹为输入 GitHub ID → 输出 4 张图片供查看与下载。
- 指定输出图片右下角统一印制 `wangjinghong.com/workshop/git-wrapped`。

## 外部意见

待本步 PR 经 `review-board` 评审后补充。

## 后果与运维入口

- 新增环境变量 `GITHUB_TOKEN`（可选，仅需公开只读权限；线上 ECS 配置后即可启用 GraphQL 完整 365 天贡献日历，未配置时仍可走公开 REST 降级）。
- 本步修改了 `site/server/`，合入主线后需执行 `DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh deploy` 发布动态后端并验活。
