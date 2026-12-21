# ADR-0003：研究创作音乐作品路由、独立媒体前缀与共用评论命名空间契约

- **状态**：已采纳
- **日期**：2026-12-11

## 背景

在「研究创作」（`/creation`）栏目上线原创音乐单曲及其四轮创作演进历程页（如 `/creation/up-to-the-moon`）并接入试听与评论区时，面临四项跨前后端与网关层的长期架构约束：

1. **评论系统复用与命名空间隔离**：现有 `site/server/comments/`（`Comment.note_slug` + `GET/POST /api/notes/<slug>/comments/`）已完整具备访客/成员双路径发言、游标分页、楼中楼回复、CSRF/会话漂移同步、原子限流与三级删评权限，但白名单 `site/server/comments/note_slugs.json` 原先仅由 `site/content/notes/*.md` 派生，且 `NoteCommentComposer` 默认将登录/注册/退出回跳地址拼为 `/blog/<slug>`；
2. **静态目录与 SPA 路由的 Nginx `try_files` 冲突**：源站静态站点采用 `try_files $uri $uri/ /index.html;`。若将作品封面与多版本试听音频直接置于 `site/public/creation/<slug>/` 下，构建产物会在 `/var/www/wangjinghong/creation/` 与 `/var/www/wangjinghong/creation/<slug>/` 生成真实物理目录，导致直接访问或刷新 `/creation`、`/creation/<slug>` 被 Nginx 命中 `$uri/` 目录分支而触发 `301 -> 403 Forbidden`；
3. **单点真值源防漂移**：若在作品 JSON 中额外手写 `commentSlug` 字段，极易出现文件名、路由 `slug` 与前后端评论键不一致或与静态子路由 `/creation/online` 冲突；
4. **前后端异构发布机制的零 `404` 衔接**：仓库内 `site/**` 合入 `main` 会立即触发 `.github/workflows/deploy-ecs.yml` 自动替换线上静态前端，而 `site/server/` 需通过 `site/deploy/publish-server.sh deploy` 独立发布。若前端作品页早于后端白名单上线，访客打开页面拉取评论接口会遭遇短暂 `404 note_not_found`。

## 考虑过的方案

- **评论存储与接口复用**：
  - *方案 A（采纳）*：零数据库迁移共用 `Comment.note_slug` 与 `/api/notes/<slug>/comments/`，统一由作品文件名主干 `<slug>` 自动派生 `creation-<slug>` 并合并写入 `note_slugs.json`；前端评论组件增加可选 `returnPath` 参数透传真实回跳路径（如 `/creation/<slug>`）。
  - *方案 B（放弃）*：新建独立 `CreationComment` 表或平行 `/api/creations/<slug>/comments/` 接口——需重复维护限流、游标对账、楼中楼状态机与后台审核逻辑，且引入不必要的数据库迁移与回滚耦合。
- **作品静态媒体路径**：
  - *方案 A（采纳）*：静态封面与音频统一置于与 SPA 路由完全隔离的独立前缀 `site/public/creation-media/<slug>/`，文件名带内容版本后缀（如 `*.v1.m4a`、`cover.v1.webp`），源站 Nginx 增量配置 `location ^~ /creation-media/` 显式声明 `audio/mp4` 与 30 天缓存。
  - *方案 B（放弃）*：放入 `site/public/creation/<slug>/`——与 `/creation` 及 `/creation/:slug` SPA 路由产生真实目录冲突。

## 决策

1. **作品元数据单一真值源（`site/content/creations/<slug>.json`）**：
   - 每个研究创作静态作品对应 `site/content/creations/<slug>.json`；文件名主干 `<slug>` 严格限定小写 `kebab-case`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`，长度 `1..111` 字符，确保加 `creation-` 前缀后不超过 `Comment.note_slug` 的 `120` 字符上限）；
   - JSON 内置 `"slug"` 必须与文件名主干严格相等（`json.slug === <slug>`），**禁止在 JSON 中冗余声明 `commentSlug`**；
   - 保留静态子路由黑名单 `RESERVED_CREATION_SLUGS = {"online", "harness-study", "random"}`（`harness-study` 由 [ADR-0011](0011-creation-protected-study-report-portal.md) 增补，`random` 由 [ADR-0012](0012-creation-random-music-spark-tool.md) 增补），防止作品动态路由 `/creation/:slug` 与既有 `/creation/online` 在线会话子系统、`/creation/harness-study` 阶段研究看板及 `/creation/random` 随机灵感工作台产生歧义。
2. **双端评论白名单自动同步与碰撞拦截**：
   - `site/scripts/update-note-slugs.mjs` 与 `site/server/comments/slugs.py`（`discover_content_note_slugs`）以完全一致的规则扫描 `site/content/notes/*.md` 与兄弟目录 `site/content/creations/*.json`，自动派生 `creation-<slug>`，并在发现任何与既有札记 slug 重名的碰撞时直接报错阻断构建与 Django 单测；
   - `site/server/comments/note_slugs.json` 为提交入仓的统一运行时白名单真值（生产后端独立部署包不依赖 `site/content/` 目录存在）。
3. **评论组件 `returnPath` 回跳契约（下一步前端接入必守约束）**：
   - `NoteComments` -> `NoteCommentThread` -> `NoteCommentComposer` 支持传入站内相对路径 `returnPath`（须满足 `/^\/(?!\/)/`，缺省回退 `/blog/<slug>`），统一驱动根评论与楼中楼面板中的 `loginHref`、`signupHref`、`logoutAction` 及登出表单隐藏域 `next`，确保从 `/creation/<slug>` 登录或退出后准确回到作品页而非 `/blog/creation-<slug>`。
4. **独立静态媒体前缀、首屏零音频预取与源站 Nginx 增量规则**：
   - 作品封面与各演进阶段音频统一存放在 `site/public/creation-media/<slug>/` 并附带 `.v<N>` 版本后缀（AAC-LC `+faststart` `.m4a` 与 `.webp`）；严禁在 `site/public/` 下建立与 SPA 一级栏目同名的目录；
   - 页面 `<audio preload="none">` 初始不挂载 `src`，仅在用户首次点击试听或点击时间轴歌词时按需赋值并发起 HTTP Range 请求；跨卡片/跨阶段保持单实例互斥播放；
   - 仓库内 `docs/nginx-wangjinghong.conf` 仅作静态规则参考镜像（不含源站 `/etc/nginx/snippets/wangjinghong-api.conf` 动态反代），更新源站 Nginx 时只允许备份后增量插入 `location ^~ /creation-media/` 块，严禁整份覆盖。
5. **两步串行零 `404` 上线顺序**：
   - **第一步 PR**：先行提交 `site/content/creations/<slug>.json` 与双端 `note_slugs.json` 白名单同步逻辑，合入后等待该次静态发布工作流收尾并执行 `publish-server.sh deploy` 使线上 `/api/notes/creation-<slug>/comments/` 先行就绪（`200`）；
   - **第二步 PR**：上线媒体资源、`/creation` 卡片内联试听、`/creation/:slug` 创作历程详情页与 `NoteComments` 的 `returnPath` 接线。

## 站主判断

- 在 `/creation` 页展示作品创作日期等简洁信息并支持直接在卡片上点击播放按钮试听，点进 `/creation/up-to-the-moon` 完整呈现从《微醺在云端》第一版、第二版到《Bounce on the Moon》再到定稿《Up to the Moon》的四轮演进历程；
- 作品页底部评论区直接复用博客论坛既有评论系统，不另造重复轮子。

## 外部意见

- 跨厂商方案与代码审查（Anthropic Claude Opus 5.5 异构评审席）：指出必须在 `try_files $uri $uri/ /index.html` 下隔离 `/creation-media/` 静态媒体目录避免 `301/403` 目录冲突、从单一文件名主干派生 `creation-<slug>` 消除双源漂移、显式透传评论区 `returnPath` 覆盖根评论与楼中楼抽屉回跳，并在首步白名单入仓时同步落盘本 ADR 固化跨 PR 契约。

## 后果与运维入口

- 日常新增研究创作作品时，放入 `site/content/creations/<slug>.json` 后运行 `node site/scripts/update-note-slugs.mjs` 即可同步更新 `site/server/comments/note_slugs.json`，并由 `node site/scripts/update-note-slugs.mjs --check`、`site/scripts/server-verify.test.mjs` 与 Django `NoteSlugManifestTests` 三重门禁自动守卫；
- 评论数据与既有札记共用后台审核入口与 SQLite 在线备份/回滚链路，零迁移、可随时纯代码无损回滚。
