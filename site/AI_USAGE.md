# AI使用声明

> 本文件依据《Internet应用开发》（23306046）教师《AI使用声明（模板）》填写。因本仓库根目录 `README.md` 承担 GitHub 个人主页展示，网站工程根目录位于 `site/`，故公开仓库声明置于 `site/AI_USAGE.md`；提交课程云盘时将同步附上填写本人学号并经本人核对签字的版本。
>
> 课程原则：**可用AI、须声明、能解释**。未声明或声明不实，一经查实按学术不端处理。

## 一、基本信息

| 项目 | 内容 |
| --- | --- |
| 作业名称 | 作业1（动态网站：wangjinghong.com 登录、身份与评论系统） |
| 学号 | 见课程云盘随作业提交的 `AI_USAGE.md`；公开仓库不展示学号 |
| 姓名 | 王景宏 |
| 提交日期 | |

## 二、总体声明

以下两项请勾选且仅勾选一项：

- [ ] 本次作业我**未使用**任何AI工具。
- [ ] 本次作业我**使用了**AI工具，已在下方如实、完整声明，并能解释所提交的代码与设计。

## 三、所用AI工具清单

若勾选"未使用"，本节可留空。

| 工具名称 | 提供方/来源 | 用途概述 |
| --- | --- | --- |
| Antigravity (`Gemini 4 Carbon` / 内置订阅 `Claude Opus 5.5`) | Google DeepMind（含内置跨厂商模型订阅） | 使用 `Gemini 4 Carbon` 按分步计划执行前后端模块初稿编写、单元/集成测试与本地/公网联调验证，并通过同一账号内置订阅调用异构模型 `Claude Opus 5.5` 执行跨厂商独立代码审查（CR） |
| Claude Code | Anthropic | 前期线上建站与部署上下文梳理、全站顶栏与账号设置增量实施方案多轮评审收敛、生产邮件外发排查与 DNS/SMTP 配置核验 |
| Repo Guard (Codex) | OpenAI / GitHub Actions (`ceilf6/repo-guard`) | 针对每个 Issue 与 Pull Request 自动执行开放式代码审查、级联风险分析与边界缺陷排查 |

## 四、使用明细

请对每个主要使用AI辅助的环节填写一行；如某模块完全由AI生成初稿，务必注明。

| 对应模块/文件 | 用途（解决了什么问题） | 提示词或交互要点 | 采用程度 |
| --- | --- | --- | --- |
| `site/server/config/`（`settings.py`、`env.py`、`middleware.py`、`http.py`、`wsgi.py`） | 搭建 Django 5.2 + SQLite WAL 后端骨架、生产环境 fail-closed 配置校验、动态路由 `Cache-Control: private, no-store` 防 CDN 缓存串号及 `.maintenance` 维护屏障（AI 生成初稿） | 指定 2C2G 服务器内存约束、同源 Cookie/CSRF 模型与阿里云 CDN 禁缓存头要求，审查修正反代头与维护态探针放行逻辑 | 修改后采用 |
| `site/server/accounts/`、`site/server/templates/` | 实现邮箱 + 密码 + 公开昵称注册、邮件验证链接确认（本地默认 `filebased.EmailBackend` 零外部密钥落盘，同时预留生产加密 SMTP 后端）、统一登录入口（收拢自定义后台路由并拦截开放重定向）、站主授权命令与 `GET /api/me/` 接口（AI 生成初稿） | 要求登录邮箱绝不对外暴露、内部 `username` 使用不透明标识、普通登录用户访问后台返回 `403` 而非循环跳转 | 修改后采用 |
| `site/server/comments/` | 实现支持 `author=NULL`（未登录访客）与已验证账号的评论模型、构建期 `note_slugs.json` 白名单同步、`before` 游标分页、文件缓存原子限频、`ALLOW_GUEST_COMMENTS` 开关、兼容标准版 CDN 的 `POST /api/comments/<id>/delete/` 删评及后台全站审核（AI 生成初稿） | 明确阿里云标准版 CDN 仅透传 `GET/POST`，要求服务端完全按会话判定署名与删评权限（访客评论显示「未登录用户」，站主可跨札记管理任意评论） | 修改后采用 |
| `site/deploy/`（`publish-server.sh`、`remote_server.py`、`sqlite_ops.py`、`nginx-wangjinghong.conf` 等） | 实现独立于 `/var/www/wangjinghong` 静态目录的后端版本化发布、SQLite 在线热备、破坏性迁移拦截、自动回退及 Nginx 同源反代配置与沙箱单测（AI 生成初稿） | 要求数据库固定在 `/var/lib/wangjinghong/` 不受静态重发版影响，按 CR 反馈补齐 `O_NOFOLLOW` 路径防护与进程隔离的 canonical DDL 对账 | 修改后采用 |
| `site/scripts/vite-local-proxy.*`、`site/vite.config.ts` | 配置本地 `vite` 与 `vite preview` 同源后端代理，保持 `changeOrigin: false` 对齐浏览器 `Origin` 与后端 `Host`（AI 生成初稿） | 要求段边界匹配不误劫持相邻前端路由、联动读取 `site/server/.env` 的后台前缀，并补齐回环代理集成测试 | 修改后采用 |
| `site/src/data/comments.ts`、`site/src/components/NoteComment*.tsx`、`site/src/pages/Note.tsx` | 实现札记详情页底部评论列表与游标分页、纯文本防 XSS 渲染、访客直发与成员发评、`sessionStorage` 按札记草稿保留、跨标签页 `409`/`403 csrf_failed` 自动同步及行内二次确认删评（AI 生成初稿） | 首期接入评论区时聚焦 `/blog/:slug` 底部挂载并保持仓库根目录统计卡片流水线零改动，按多轮 CR 修正切页首帧重复请求、分页合并、并发 `/api/me/` 重拉与非 `comment_not_found` 的 404 防误删 | 修改后采用 |
| `site/deploy/README.md`、`site/server/.env.example`（生产发信排查与运维配置） | 协助定位线上注册未收到验证邮件的根因（原生产配置仍为 `filebased.EmailBackend` 本地落盘），核对 `mail.wangjinghong.com` 子域 SPF/DKIM/DMARC/MX 解析并切换源站 `server.env` 至阿里云邮件推送 `smtpdm.aliyun.com:465` SSL（云服务开通与 DNS 记录由本人人工配置） | 排查主域名 CDN CNAME 同名记录冲突后改用独立子域发信，保持验证链接机制不改动业务代码，真实收信确认后再同步文档 | 修改后采用 |
| `site/src/pages/Awards.*`、`site/src/pages/Home.tsx`、`site/src/pages/Viewer.tsx`、`site/src/pages/Note.tsx`、`site/src/data/platforms.tsx`、`site/src/App.tsx`、`site/scripts/vite-local-proxy.mjs` | 新增证书画廊独立页 `/awards`、主页「证书画廊」「博客论坛」两节居中标题跳转、`AnimatePresence` 跨页滚动复位、看图页 `/viewer` 来源白名单锁存回跳、本地代理 `awards` 前缀保护及全站统一的 `王景宏 · …` 浏览器标签标题规范（AI 生成初稿） | 要求保持主页长卷 `sticky` 窗帘与入场编排不回归、居中标题不附加右侧箭头、上下翻页 `replace` 保留 `history.state.from`、测试环境补齐 `window.scrollTo` 桩消除 jsdom 告警 | 修改后采用 |
| `site/src/session/SessionProvider.*`、`site/src/components/SiteHeader.*`、`site/src/components/AccountPanel.*`、`site/src/components/NoteComments.tsx`、`site/src/data/comments.ts`、`site/src/data/site.ts` | 实现全站固定顶栏（`/viewer`、`/viewer.html` 除外）、三种登录态展示、32px 首字母圆形头像与常驻 DOM 的 WAI-ARIA Disclosure 账号面板、`avatarColor` 十六进制安全校验与金底深字兜底，以及顶栏与札记评论区的双向会话身份同步（AI 生成初稿） | 指定 `#account-panel[hidden] { display: none !important; }` 防作者样式覆盖、375px 窄屏两行无横向溢出；按跨厂商独立 CR 反馈补齐 `SessionProvider` 后台切回前台刷新向 `NoteComments` 的双向同步，并对齐前端回退首字母提取对 Unicode `Mc` 间距组合符的支持 | 修改后采用 |
| `site/server/accounts/avatar.py`、`site/server/accounts/forms.py`、`site/server/accounts/views.py`、`site/server/accounts/models.py`、`site/server/accounts/migrations/0004_user_avatar_color.py`、`site/server/config/urls.py`、`site/server/templates/account/base.html`、`site/server/templates/account/settings.html`、`site/deploy/tests/` | 实现受登录保护的账号设置页 `GET/POST /accounts/settings/`（公开昵称校验、PRG 保存、按列 `update_fields` 写入、未变零 `UPDATE`、站内 `next` 回跳校验）、「自动 + 8 种 WCAG AA 深色」头像调色板、无 JS 服务端首字母预览、`GET /api/me/` 输出 `avatarColor`，以及 `db_default=""` 纯代码回退兼容迁移与沙箱测试（AI 生成初稿） | 要求不做图片上传收敛攻击面、`User.avatar_color` 声明 `db_default=""` 通过 `sqlite_ops.py` 纯代码回退门禁；按跨厂商独立 CR 反馈在 `settings.html` 静默消费 Django `messages` 队列防登录提示残留或泄露确认邮箱，统一 `Mc` 间距组合符与多段 ZWJ Emoji 首字母提取并泛化回退沙箱测试迁移编号 | 修改后采用 |
| `site/README.md`、`site/AI_USAGE.md` | 编写并同步更新课程作业 1 架构说明、全站顶栏与账号设置业务规则（含改名同步历史评论署名）、零密钥干净环境复现指南、真实联调验收记录及本 AI 使用声明（AI 生成初稿） | 严格区分既有静态站点基线与本次作业新增范围，在临时干净目录从零执行文档命令复现顶栏三态、设置页改名选色与退出闭环，保留本人复核勾选与手写签名项为空 | 修改后采用 |
| `site/server/accounts/adapter.py`、`site/server/accounts/context_processors.py`、`site/server/accounts/forms.py`、`site/server/accounts/views.py`、`site/server/config/settings.py`、`site/server/config/urls.py`、`site/server/templates/account/` | 将账号页操作反馈改为视口顶部独立 toast、源头屏蔽登录/退出/确认邮件冗余或含邮箱提示、重设密码完成直跳登录页并统一提示文案、修正空昵称老账号设置页初始值与占位符（AI 生成初稿） | 指定 toast 挂载于 `.auth-card` 之外避开 `backdrop-filter` 固定定位陷阱，`prefers-reduced-motion` 使用 `step-end` 关键帧隐藏；按跨厂商独立 CR 反馈将 `account_feedback` 改为 `SimpleLazyObject` 惰性求值防止邮件模板渲染提前消费消息，并拦截确认邮箱冲突失败误跳 `?confirmed=1` | 修改后采用 |
| `site/src/session/SessionProvider.*` | 优化顶栏后台会话刷新容错：首次加载失败仍降级显示「登录」，已获取或 `syncSession` 同步过会话后若后台刷新遭遇网络波动/`5xx`/格式异常则保留已登录状态与头像，真实登出返回 `user: null` 正常切回「登录」（AI 生成初稿） | 要求将 `lastFetchedAtRef` 初值改为 `0` 避免断网恢复后被 10 秒节流拦截，并在 `refresh` 成功与 `syncSession` 两处同步置位 `hasReadySessionRef` | 修改后采用 |
| `site/src/components/SiteHeader.*`、`site/src/styles/global.css` | 将全站顶栏统一为单行 `56px` 固定高度，移除独立品牌字并将「首页」并入左侧四栏目统一导航，补充 `≤ 560px` 与 `≤ 359px` 窄屏防溢出压缩及 `text-size-adjust: 100%`（AI 生成初稿） | 保持首页点击平滑回顶与修饰键放行逻辑，基础规则保证导航点击高度 `>= 32px`，并在 `1280px`–`320px` 多档视口实测零横向溢出 | 修改后采用 |
| `site/server/comments/serializers.py`、`site/server/comments/views.py`、`site/src/data/avatar.*`、`site/src/data/comments.*`、`site/src/components/CommentAvatar.*`、`site/src/components/AccountPanel.*`、`site/src/components/NoteCommentCard.tsx`、`site/src/components/NoteComments.css` | 在评论查询/发表接口返回 `author.avatarColor`（成员 `#RRGGBB`、访客 `null`）并在 `.only()` 补齐字段防 N+1；前端抽离共享 `avatar.ts`，新增 `28px` `CommentAvatar`（成员首字母配色、访客灰色人形图标、非法色值回退兜底）与评论卡两列防溢出网格（AI 生成初稿） | 使用 `assertNumQueries` 锁定 20 条成员评论列表查询次数不增加，右列声明 `min-width: 0` 防止长无空格网址撑破窄屏布局，并同步更新 `site/README.md` 与本声明（学号、勾选框与签名留空） | 修改后采用 |
| `site/server/templates/account/base.html`、`site/server/accounts/tests/`、`site/src/components/Hero.*`、`site/src/pages/Home.css`、`site/src/styles/global.css`、`site/src/styles/global-css.test.ts` | 将账号页 toast 改为纯文字（移除关闭按钮与脚本）、删去淡出关键帧中的 `pointer-events: none` 避免提前穿透导致悬停暂停失效，并将桌面与 `≤ 480px` 两档顶部留白统一调至 `4.25rem` 防止遮挡页眉 `.auth-brand`；移除首页首屏底部「滚动认识我」提示；在 `html` 根节点设置 `overflow-y: scroll` 与 `overflow-x: hidden`（及 Firefox 滚动条配色回退 `scrollbar-color`），消除长短页切换时的横向布局跳动（AI 生成初稿） | 明确同时覆盖桌面与 `@media (max-width: 480px)` 两处留白规则，新增模板静态守卫测试禁止 toast 关键帧出现 `pointer-events`，并用剥离注释后的 CSS 边界单测锁定 `body` 不设横向/纵向 `overflow` 以保持首页 `sticky` 窗帘正常 | 修改后采用 |
| `site/src/styles/tokens.css`、`site/src/styles/color-tokens.test.ts`、`site/src/fx/*`、`site/src/components/ReadmeCards.*`、`site/src/components/readmeCardSvg.ts`、`site/src/theme/*`、`site/index.html`、`site/src/components/SiteHeader.*`、`site/src/components/PlatformStage.css`、`site/server/accounts/context_processors.py`、`site/server/templates/account/base.html`、`site/scripts/account-tokens.test.mjs`、`site/scripts/verify-aurora-contrast.mjs` | 分 6 小步将全站前端 CSS、WebGL/Canvas 画布特效、Django 账号模板与运行时 XML 白名单内联统计卡片统一收拢至 `tokens.css` 设计变量（灯箱局部锁定午夜蓝），并上线顶栏 `radiogroup` 主题切换器、首屏零闪 `<style>` + 原型安全白名单 `<script>`、跨栈 `wjh_theme` Cookie 同步以及「午夜蓝 / 森林 / 沙滩海洋（`uSign = -1` 减色极光）」三套主题（AI 生成初稿） | 按多轮跨厂商 CR（`Repo Guard` 与 `dsh`）修复首屏脚本 `Object.prototype.hasOwnProperty` 原型链绕过、补齐五源主题清单与底色自动对账守卫、收敛组件级主题特例为 `tokens.css` 语义令牌、调低 `shore` 页面径向光斑并加深次级/点缀色使非面板正文（札记正文/外链、舞台副标题、透明顶栏、账号页眉）与平台卡 hover 光晕编号均满足 WCAG AA `>= 4.5:1`，并通过真实浏览器像素采样与 WebGL `t=0…120s` 扫描核验 | 修改后采用 |
| `site/src/theme/theme.*`、`site/src/components/SiteHeader.*`、`site/scripts/verify-aurora-contrast.*`、`site/scripts/aurora-theme-switch.mjs`、`site/README.md` | 将主题展示名统一为两字「星夜 / 森林 / 海滩」，为主题浮层加入线性主题图标、选中勾号与展示字体标签，触发按钮图标跟随当前主题；极光对比度脚本改按稳定的 `data-theme-id` 选择主题，并在采样前校验切换求值异常与实际生效主题（AI 生成初稿） | 按跨厂商方案评审（`codex`、`agy` 多轮 review-board）补齐「选中不只靠颜色」与切换断言防假通过，并核对单测与构建产物实跑结果 | 修改后采用 |
| `site/src/routePaths.*`、`site/src/App.tsx`、`site/src/fx/quality.*`、`site/src/pages/Home.tsx`、`site/src/pages/Viewer.*`、`site/src/pages/Note.*`、`site/src/components/PageTransition.*` | 为主题装饰做前置基础设施：顶栏与装饰共用的路由判断、首页与二级页共用的帧率探针延迟启动及查看器期间暂停采样、页面入场就绪上下文、灯箱打开时的根元素状态类（AI 生成初稿） | 按跨厂商方案评审补齐暂停后重新完整采样、防止永久停采与只启动一次的单测，并核对单测与构建结果 | 修改后采用 |
| `site/src/components/ThemeDecor.*`、`site/src/styles/tokens.css`、`site/src/styles/color-tokens.test.ts`、`site/src/styles/decor-contrast.test.ts`、`site/scripts/decor-contrast.*`、`site/src/App.*`、`site/src/routePaths.*`、`site/src/components/Hero.tsx`、`site/src/pages/Home.*`、`site/src/components/IcpFooter.css`、`site/README.md` | 上线主题装饰层与森林场景：三主题装饰通道色、首幕/窗帘/二级页三处视口锁定挂载、外侧留白内的亮点、页面过渡与灯箱守卫，以及按取样点枚举图元覆盖组合的对比度门禁（AI 生成初稿） | 按跨厂商方案评审调整通道 α 上限写法、两层透明度分工与留白判定，用门禁反推三主题通道色（浅色主题装饰取不低于底色亮度的粉彩、深色主题取剪影），并以真实浏览器截图核对装饰位置 | 修改后采用 |
| `site/scripts/verify-theme-decor.*`、`site/scripts/theme-decor-*.mjs`、`site/scripts/verify-aurora-contrast.mjs`、`site/README.md` | 新增零外部依赖的主题装饰真实浏览器几何、对齐与交互门禁（拆分为 PNG 解码、纯几何判定、页面探针表达式与 CDP 编排四个模块，复用 Chrome CDP 与静态资源服务），覆盖 11 档视口 × 5 路由 × 3 主题几何与文字避让扫描、首幕/窗帘交界相位对齐与 `clip-path` 像素裁剪校验、首次开屏滚动条恢复宽度跨越、20fps 低帧率自动降档、配图灯箱隐藏及反例单测（AI 生成初稿） | 按跨厂商方案评审与 `Repo Guard` 代码审查补齐 `alternate` 负延迟两端极值相位采样、首幕与窗帘对称裁剪、`surface` 全图元水平视口越界拦截、`<=400px` 主体 `phaseRects` 包络高度上限校验、探针表达式语法自检及 `1920×1080` 标题对齐残差断言 | 修改后采用 |
| `site/src/components/ThemeDecor.*`、`site/src/styles/tokens.css`、`site/src/styles/decor-contrast.test.ts`、`site/scripts/theme-decor-*.mjs`、`site/scripts/verify-theme-decor.mjs`、`site/README.md` | 上线海滩场景（`ShoreScene`：双周期视差海浪、条纹遮阳伞与沙丘、羽状棕榈、中心对称旋转太阳与同心光芯、左上海鸥、浪尖星芒）与星夜场景（`MidnightScene`：实例级唯一渐变蚀月剪影、矮视口右下迁移、同心亮月牙芯、闪烁星点），升级 `midnight`/`shore` 装饰令牌色差，补齐场景渲染通道自动对账与三主题全量浏览器及可辨识度（`dRGB >= 24`）门禁（AI 生成初稿） | 按跨厂商评审定稿（v3）与两阶段代码审查统一 `useViewportMetrics` 矮视口判据、设定 `90px`/`100px` 零偏移同心光芯留白阈值、补强非 `<svg>` 波浪容器子层横向贴齐与 `.decor-spin` 四相位圆心零漂移校验，并通过无头 Chrome 全量矩阵核验 | 修改后采用 |
| `site/server/tokensig/*`、`site/server/config/ratelimit.py`、`site/deploy/tests/test_tokensig_rollback.py`、`site/src/data/tokensig.ts`、`site/src/pages/Workshop.*`、`site/src/pages/TokenSig.*`、`site/src/components/SiteHeader.*`、`site/src/routePaths.*`、`site/scripts/vite-local-proxy.*`、`site/README.md` | 新增站内 `tokenSig` 被动飞书链接预览后端 API（`db_constraint=False` 无损回滚外键、SHA-256 写入鉴权、独立限流、纯只读飞书回调、跳转域名白名单与热熔断开关）、顶栏第 5 项「数字工坊」及 320px/360px 窄屏适配、`/workshop` 总览页与 `/workshop/tokensig` 交互式签名预览和设备管理前端（AI 生成初稿） | 按多轮跨厂商评审（`review-board` 与 `Repo Guard`）对齐前后端 `formatTokens`/`{tools}` 口径、区分业务 404 与服务维护态、按稳定 `userId` 隔离会话刷新与账号切换状态、全写操作统一走 `POST` + `X-CSRFToken`，并跑通本地 Django + Vite 代理 + CLI 端到端联调 | 修改后采用 |
| `AGENTS.md`、`site/src/App.*`、`site/src/routePaths.*`、`site/src/pages/Workshop.*`、`site/src/components/WaterfallGallery.*`、`site/src/pages/TokenSig.*`、`site/src/data/tokensig.ts`、`site/server/tokensig/*`、`docs/nginx-wangjinghong.conf`、`site/README.md`、`site/deploy/README.md` | 统一全站二级页面 URL 层级规范（`/awards/viewer`、`/workshop/tokensig`），保留 `/viewer`、`/viewer.html`、`/tokensig` 兼容重定向并透传 `search`/`hash`/`state`，在不触发 SQLite 表重建迁移的前提下同步后端默认与兜底跳转路径（AI 生成初稿） | 按跨厂商评审要求锁定模型字段 `default` 不变实现零迁移，并遵循静态前端上线校验 entry bundle 后再发后端的分步发布顺序 | 修改后采用 |

| `site/server/creation/*`、`site/server/accounts/{services.py,management/commands/*}`、`site/deploy/tests/test_creation_rollback.py`、`site/src/components/SiteHeader.*`、`site/src/components/creation/SessionMarkdown.*`、`site/src/data/creation.*`、`site/src/pages/Creation*`、`site/scripts/agy_session_sync.py`、`site/scripts/agy-session-sync.test.mjs`、`site/README.md`、`site/deploy/README.md` | 新增顶栏第 2 项「研究创作」（`/creation`、`/creation/online`、`/creation/online/:slug`）多会话实时同步系统：后端三级可选访问控制（公开、匿名签名 `HttpOnly` Cookie、账号永久授权或兑码绑定）、连续单调游标摄取与免重启热熔断中间件、`db_constraint=False` 无损回滚迁移；前端运行时零 `dangerouslySetInnerHTML`/禁外部图片请求的 `SessionMarkdown` 安全渲染器、默认纯对话精简视图与完整 ReAct 轨迹按需切换（服务端原生 `mode=dialogue|full` 分页）、连续无断层历史翻页与单飞轮询状态机；本机纯只读多会话同步守护脚本（三阶段双层出站脱敏 + 四级 UTF-8 裁剪 + 按会话独立状态锁文件）（AI 生成初稿） | 按跨厂商方案评审与 `Claude Opus 5.5` 独立代码审查对齐前后端 `payload_hash` 黄金向量、补齐 `320px–1280px` 15 档视口双登录态顶栏零溢出校验、单飞轮询与维护态指数退避及研究超参豁免脱敏矩阵，保留复核勾选与签名项为空 | 修改后采用 |
| `site/content/creations/up-to-the-moon.json`、`site/public/creation-media/up-to-the-moon/*`、`site/scripts/update-note-slugs.mjs`、`site/server/comments/{slugs.py,note_slugs.json}`、`site/src/data/creationWorks.*`、`site/src/components/creation/exclusiveAudio.*`、`site/src/components/NoteComment*`、`site/src/pages/Creation*`、`site/src/routePaths.*`、`site/src/App.*`、`site/scripts/verify-creation-audio.*`、`docs/adr/0003-*` | 在「研究创作」上线原创音乐单曲《Up to the Moon》列表卡片内联试听与 `/creation/up-to-the-moon` 四轮演进历程详情页（定稿主播放器、27 句时间轴英汉双语同步高亮可跳播歌词、四版演进小样单实例互斥播放），零数据库迁移复用 `Comment.note_slug`（`creation-<slug>` 命名空间）并扩展 `NoteComments` 站内 `returnPath` 回跳，新增无头 Chrome CDP 首屏零音频请求与按需 `206` 播放门禁（AI 生成初稿） | 按跨厂商评审将静态媒体隔离至 `/creation-media/` 规避 Nginx `try_files $uri/` 目录冲突、按“先后端白名单发布验活 → 再静态媒体与页面上线”两步消除评论 404 时间窗、严格遵守 HTML5 无 `<a>` 嵌套 `<button>` 与 `tokens.css` 三主题令牌纯洁性门禁，保留复核勾选与签名项为空 | 修改后采用 |
| `site/src/components/ThemeDecor.*`、`site/src/styles/tokens.css`、`site/src/styles/decor-contrast.test.ts`、`site/scripts/decor-contrast.mjs`、`site/scripts/theme-decor-*.mjs`、`site/README.md` | 将星夜主题右上装饰升级为固定 `56×56` 暖象牙白满月 `accent`（`gutter >= 62px` 常驻挂载，无暗圈，右侧星点 `top` 下限调至 `156px` 避让月面，三套主题同步补齐 `--decor-moon*-rgb` 令牌），并新增底边全宽常驻远近双层远山地平线剪影 `surface`（`midnight-horizon`），同步迁移对比度、几何探测与真实浏览器正反例门禁（AI 生成初稿） | 按多轮跨厂商 `review-board` 方案与四席位代码审查补齐 `gutter >= 62px` 圆月挂载契约、真实浏览器月面渲染像素及 `opacity: 0` 反例校验，并清理已废弃的 `.decor-stop-1` 渐变停靠点探针死分支，保留复核勾选与签名项为空 | 修改后采用 |
| `site/src/components/ThemeDecor.*`、`site/README.md` | 在星夜主题两侧留白（`gutter >= 64px`）新增置于 `midnight-horizon` 之前的像素级斜拱星河 `accent`（`midnight-river-left` / `midnight-river-right`），按实际留白像素宽度 `W = min(floor(gutter) - 12, 280)` 动态生成共用 `--decor-glow-rgb` 径向渐变的旋转雾带椭圆、确定性高斯星尘复合路径与错相闪烁亮星，并通过 `overflow: hidden` 与 `156px` 顶距上限严守留白盒边界及圆月避让（AI 生成初稿） | 对照 `1920×1080` 60 节点上限预算（实测 54 节点）、`gutter` 63/64 翻转单测与真实无头浏览器 11 档视口几何及文字零相交门禁逐项复核，保留复核勾选与签名项为空 | 修改后采用 |
| `site/src/styles/tokens.css`、`site/src/styles/color-tokens.test.ts`、`site/src/styles/primary-button-contrast.test.ts`、`site/src/fx/palette.ts`、`site/server/templates/account/base.html`、`site/src/pages/{TokenSig,CreationWork,CreationSession}.css`、`docs/adr/0004-*`、`site/README.md` | 将星夜主题 4 个金色通道升级为等明度香槟金并同步灯箱、`fx/palette.ts` 与 Django 账号模板副本，三套主题新增 `--accent-gold-deep-rgb` 与 `--btn-primary-*` 主按钮复合令牌（星夜为 `180deg` 三段金属渐变配不透明底色兜底及上下内高光/暗缘外发光，悬停直接切换渐变色标；森林与海滩保持原纯色及零尺寸透明阴影并保留 `.creation-lock-submit` / `.tokensig-btn` 的 `0.18s` `background-color` 过渡），同时新增逐色标主按钮 WCAG AA 对比度及纯色过渡契约门禁与反例单测（AI 生成初稿） | 按跨厂商评审定稿与代码审查补齐星夜切主题不透明底色兜底及纯色主题过渡可证伪断言，核验星夜金属渐变三态截图及森林、海滩改前改后静态逐像素零变化与解锁按钮 `0.18s` 颜色插值逐帧采样，保留复核勾选与签名项为空 | 修改后采用 |

"采用程度"取其一：直接采用 / 修改后采用 / 仅作参考。

## 五、可解释性确认

- [ ] 我能说明本作业的整体设计、各模块作用与关键代码的实现思路；
- [ ] 教师抽查答辩时，我能复现并回答与AI生成内容相关的问题。

本人确认以上声明真实、准确。

学号/姓名：＿＿＿＿＿＿＿＿　日期：＿＿＿＿＿＿＿＿
