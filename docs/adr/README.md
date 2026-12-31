# 站点架构决策记录（ADR）

记录 `wangjinghong.com` 个人站在系统架构、数据模型、安全边界、前端交互与视觉风格上的关键决策：当时面临什么问题、权衡过哪些方案、最终为什么这样定、由谁拍板。后续新建的任何 Agent 在修改对应模块前应先查阅本目录，避免推翻既有工程与审美约束。

## 何时新增或更新

出现以下任一情况时，在同一轮变更内新建或更新 ADR 并同步维护下方索引：

- 新增或调整后端持久化模型、鉴权/Cookie 作用域、外部同步协议或无损回滚边界；
- 确定或推翻栏目定位、信息展示粒度、页面交互状态机或全站视觉文案规范；
- 生产环境排障后形成需要长期遵守的平台兼容方案（如 macOS `launchd` TCC 隔离、TLS 根证书加载等）。

被推翻的旧决策不删除，将状态改为“已被 ADR-xxxx 取代”。**“站主判断”仅记录站主本人的取舍与原意**；AI 或外部审查的分析写入“外部意见”并注明来源。

## 格式

文件名：`NNNN-kebab-case-title.md`，编号递增：

- **状态**：提议中 / 已采纳 / 已被 ADR-xxxx 取代
- **日期**
- **背景**
- **考虑过的方案**
- **决策**
- **站主判断**
- **外部意见**
- **后果与运维入口**

## 索引

| 编号 | 标题 | 状态 | 日期 |
|---|---|---|---|
| [0001](0001-creation-multi-session-live-sync-architecture.md) | 研究创作（`/creation/online`）多会话纯只读实时同步架构、三级可选鉴权与无损回滚边界 | 已采纳 | 2026-12-11 |
| [0002](0002-creation-dialogue-first-ux-and-minimal-open-copy.md) | 会话详情默认纯对话视图、视口侧边常驻双向自动跟随与全站留白去约束文案准则 | 已采纳 | 2026-12-11 |
| [0003](0003-creation-music-works-and-comment-namespace.md) | 研究创作音乐作品路由、独立媒体前缀与共用评论命名空间契约 | 已采纳 | 2026-12-11 |
| [0004](0004-semantic-color-and-interactive-affordance-system.md) | 全站直觉化语义色彩体系与操作控件默认可点击性（Affordance）规范 | 已采纳 | 2026-12-11 |
| [0005](0005-default-shore-theme-and-css-base-decoupling.md) | 新访客默认主题对齐为海滩（`shore`）并与 CSS `:root` 暗色基线解耦 | 已采纳 | 2026-12-12 |
| [0006](0006-unified-theme-linked-vector-favicons.md) | 全站所有页面统一三主题联动自然意象矢量图标与 `/favicon.ico` 兜底 | 已采纳 | 2026-12-12 |
| [0007](0007-page-analytics-privacy-and-collection-boundaries.md) | 页面访客量（UV/PV）统计的隐私最小化派生、采集契约、只读快照混合口径与连续前缀汇总边界 | 已采纳 | 2026-12-12 |
| [0008](0008-private-user-tags.md) | 用户后台的私有标签 | 已采纳 | 2026-12-13 |
| [0009](0009-comment-image-attachments.md) | 评论图片两阶段暂存绑定、重编码清洗、私有缓存与无损回滚契约 | 已采纳 | 2026-12-18 |
| [0010](0010-large-static-assets-ecs-dir-vs-object-storage.md) | 大型静态资源托管边界（ECS 独立静态目录 vs 对象存储桶 OSS / TOS） | 已采纳 | 2026-12-18 |
| [0011](0011-creation-protected-study-report-portal.md) | 受保护阶段研究可视化看板（`/creation/harness-study`）、同码会话鉴权共享与无损回滚边界 | 已采纳 | 2026-12-19 |
| [0012](0012-creation-random-music-spark-tool.md) | 研究创作「随机灵感」（`/creation/random`）零硬编码开放世界抽卡架构与隐私边界 | 已采纳 | 2026-12-21 |
| [0013](0013-creation-random-account-history-and-tag-pool.md) | 研究创作「随机灵感」（`/creation/random`）账号维度无上限存储、常用自定义标签池解耦与领域去耦合文案 | 已采纳 | 2026-12-22 |
| [0014](0014-creation-multi-source-session-page.md) | 同一在线会话页面合并任意数量的 agy / Codex / Claude Code 会话 | 已采纳 | 2026-12-23 |
| [0015](0015-creation-session-three-role-theming-and-researcher-collapse.md) | 在线多会话页的三角色主题色区分与专职研究员记录默认折叠 | 已采纳 | 2026-12-30 |
| [0016](0016-creation-session-fourth-reader-role-theming-and-sync.md) | 在线多会话页扩展第 4 角色「空白阅读员」（`reader`）主题色与按角色挂载同步 | 已采纳 | 2026-12-30 |
| [0017](0017-creation-remote-input-and-scoped-passcodes.md) | 在线会话多授权码读写分级与网页端直接输入投递架构 | 已采纳 | 2026-12-30 |
| [0018](0018-albums-gallery-reuse.md) | 一级栏目「光影图册」（`/albums`）与瀑布流/看图器复用边界 | 已采纳 | 2026-12-31 |
| [0019](0019-workshop-git-wrapped.md) | 数字工坊「GitHub 年度总结」（`/workshop/git-wrapped`）前后端聚合与纯矢量出图架构 | 已采纳 | 2026-12-31 |
