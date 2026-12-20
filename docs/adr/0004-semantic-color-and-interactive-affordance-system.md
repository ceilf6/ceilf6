# ADR-0004：全站直觉化语义色彩体系与操作控件默认可点击性（Affordance）规范

- **状态**：已采纳
- **日期**：2026-12-11

## 背景

在多会话实时同步列表（`/creation/online`）与飞书签名配置工坊（`/workshop/tokensig`）上线实测后，站主从普通访问者与人机交互（HCI）视角指出了全站原有的两处反直觉色彩问题：

1. **访问权限状态色彩与大众认知脱节**：
   - 原先在 `/creation/online` 中，允许直接进入的卡片标签（`公开会话`、`本机已验证授权码` 等）使用了偏黄的金色（`--accent-gold-light`），而需要授权码且当前无权限的受限标签（`需授权码或授权账号`）反而使用了暗灰色（`--text-muted`）。
   - 按照主流大型网站与大众直觉，**绿色**代表“通行 / 允许进入 / 已就绪 / 成功”，**黄色**代表“受限待验证 / 需要授权码且当前无权限 / 需留意警示”，原先的黄/灰配色既削弱了通行信号，也让受限提示不够醒目。
2. **可用次级按钮默认呈灰色，误导访问者以为“不可点击（Disabled）”**：
   - 在 `/workshop/tokensig`（如「复制规则」「复制地址」「复制短链」「取消」）以及多个二级页顶部返回/刷新胶囊、评论「回复」操作中，未禁用的按钮在默认静止态采用了中性灰蒙层（`rgba(var(--sheen-rgb), 0.08)`）或次级灰字（`var(--text-muted)`）搭配极淡容器边框，只有鼠标悬停（`:hover`）时才变为亮黄色。
   - 这种“静止置灰、悬停才亮”的做法在桌面端首眼扫读时极易与 `:disabled` 禁用态混淆，在没有 `:hover` 的手机/平板触屏设备上更是彻底丧失可点击提示（Interactive Affordance）。

## 考虑过的方案

- **方案 A（采纳）：在 `tokens.css` 建立三主题语义状态令牌（绿/黄/红）与交互按钮令牌（`--action-btn-*`），全站统一升级并写入 `color-tokens.test.ts` 自动门禁**
  - 为 `midnight`（午夜蓝）、`forest`（幽林绿）、`shore`（暖沙浅底）三套主题同步新增 `--status-ok-rgb`（语义绿）与 `--status-warn-rgb`（语义黄）及对应底色/描边复合变量，以及 `--action-btn-bg` / `--action-btn-border` / `--action-btn-fg` 与 `--action-btn-hover-*` 交互控件复合变量；
  - 所有语义状态令牌与交互按钮令牌配对（`--status-ok*`、`--status-warn*`、`--action-btn-*`、`--action-btn-hover-*`，含浅色 `shore` 主题下将警示黄 `--status-warn-rgb: 108, 84, 0` 与红棕暖金操作色拉开色相，并以实心绿点 vs 空心黄环提供双通道编码）在三套主题的三档页面渐变底色、毛玻璃面板底色及账户中心加深面板底色上做 alpha 合成对比度验算，均满足 WCAG 2.1 AA（`>= 4.5:1`）；
  - 在 `color-tokens.test.ts` 新增自动化门禁：静态校验三主题上述表面组合的 WCAG AA 对比度下限、拦截 `--action-btn-fg` 与 `--action-btn-hover-bg` 跨档混搭，并按选择器命名规则自动扫描全站操作按钮（排除显式登记的低强调外壳控件豁免），禁止静止态回退使用置灰文字或中性灰蒙层底色。
- **方案 B（放弃）：仅在 `/creation/online` 与 `/workshop/tokensig` 两个页面局部写死样式调整**
  - 无法根治全站其他次级操作控件（顶栏「登录」、会话页「查看完整轨迹 / 立即拉取更新」、评论区操作按钮、账户中心次级按钮）同类置灰体验问题，且缺少令牌层与 CI 门禁约束，后续新增页面容易再次复发。

## 决策

1. **全站统一状态与权限语义色映射**：
   - **语义绿（`--status-ok*`）**：用于一切“允许直接访问 / 已通过鉴权 / 在线可用 / 操作成功”场景，包括 `/creation/online` 与 `/creation/online/:slug` 已解锁会话的权限胶囊（`公开会话`、`本机已验证授权码`、`专属账号永久授权`、`账号已绑定授权码`、`站主全局权限`）及入口提示 `进入实时终端 →`、`/creation` 的 `● 实时进展`、`/workshop` 的 `在线可用`、复制按钮点击后的 `.is-copied`「已复制」状态、侧栏自动跟随开启态及成功 Toast（`.site-toast--ok`）。
   - **语义黄（`--status-warn*`）**：用于“需要授权码且当前无访问权限”的受限胶囊（`.creation-access-chip.is-locked`：`需授权码或授权账号`）及入口提示 `验证并查看 →`，以及服务维护/退避重连警示横幅。
   - **语义红（`--danger-*`）**：保持专用于报错提示、字段校验错误与高危破坏性操作按钮。
2. **确立全站操作控件四级交互视觉层次，根除“可用按钮默认置灰”**：
   - **主行动按钮（Primary CTA）**：全站前后端统一通过主题级主按钮复合令牌（`--btn-primary-bg`、`--btn-primary-hover-bg`、`--btn-primary-shadow`，播放按钮悬停另配 `--btn-primary-play-hover-shadow`）搭配高反差前景字（`--on-accent`）驱动，覆盖主站 SPA（`.tokensig-btn-primary`「登录以开通服务 / 保存配置」、`.creation-primary-play-btn` 作品详情播放按钮、`.creation-lock-submit`「解锁会话」，以及试听胶囊 `.creation-card-play-btn` 与 `.creation-stage-play-btn` 的 `:hover` / `.is-playing` 实心激活态）与 Django 账户中心全部表单/错误页主按钮（`account/base.html` 的 `.btn-primary`：「登录」「注册并发送验证邮件」「保存设置」「确认退出」「403 返回站点首页」等；头像底色、进度条、指示点与文字链接等非主按钮填充保持纯色 `--accent-gold`）。其中 `midnight`（星夜，CSS `:root` 基线；原运行期默认，现新访客默认已由 [ADR-0005](0005-default-shore-theme-and-css-base-decoupling.md) 切换为 `shore`）主题采用香槟金色系（`--accent-gold-rgb: 236, 200, 120` 及暗面 `--accent-gold-deep-rgb: 196, 154, 72`）的 `180deg` 三段金属渐变（附不透明 `<'background-color'>` 底色兜底防止切主题时闪透明）与上下内高光/暗缘加柔和外发光以消除纯色平涂或橘色拼接塑料感，在组件/模板 CSS 零 `[data-theme]` 约束下因 `background-image` 渐变不参与 CSS 插值，星夜悬停/聚焦时直接切换渐变色标；`forest` 与 `shore` 主题的 `--btn-primary-bg` / `--btn-primary-hover-bg` 保持纯色 `--accent-gold` / `--accent-gold-light` 与零尺寸透明阴影 `0 0 0 0 rgba(var(--shadow-rgb), 0)`（不写 `none` 以保证逗号拼接安全），经 `background:` 简写落入 `background-color`，使静止态即为不透明实心底色的 `.creation-lock-submit`、`.tokensig-btn-primary` 与账户页 `.btn-primary` 在这两个纯色主题下完整保留 `background-color 0.18s ease` 悬停/聚焦平滑过渡（静止态为半透明微底色的试听胶囊 `.creation-card-play-btn` 与 `.creation-stage-play-btn` 则在三套主题下进出激活态时让背景与前景文字同帧切换、仅对 `border-color` 与 `box-shadow` 做过渡，消除双向瞬态低对比窗口）；
   - **次级/工具操作按钮（Secondary / Utility Action）**：默认静止态即采用带明确交互倾向的暖金微底色、清晰描边与高亮文字（`--action-btn-bg` / `--action-btn-border` / `--action-btn-fg`），悬停与键盘聚焦进一步提亮（`--action-btn-hover-*`），无需 hover 即可一眼识别为可点击控件；对于阅读页纯文字返回导航及已嵌在毛玻璃外框胶囊内的紧凑辅助动作（如 `.note-back`、`.note-toc-mobile-top-btn`），采用**无框暖金文字/图标子变体**（静止态 `background: transparent` + `color: var(--action-btn-fg)`，悬停/聚焦提亮为 `--action-btn-hover-*`），避免“胶囊套胶囊”或卡片顶栏双焦点冲突，并由 `color-tokens.test.ts` 的 `action-btn-text-only` 三主题合成对比度（`>= 4.5:1`）与 `textOnlyActionSelectors` 绑定守卫联合约束；
   - **激活态切换/导航指示（Active Toggle）**：采用清透青色（`--accent-cyan`）或语义绿（`--status-ok`）标示当前开启状态；
   - **低强调外壳控件豁免与真禁用边界**：除顶栏非激活导航/图标触发器、弹层/Toast 关闭按钮（`*-close`）、下拉菜单项及二次确认前有意弱化的评论删除触发文字外，低对比度灰色（`--text-muted`）与低不透明度 + `cursor: not-allowed` 严格保留给真正的 `:disabled` 控件及非交互辅助元信息，确保“可点操作按钮”与“不可点禁用态”边界分明。
3. **跨主题无障碍对比度与测试门禁固化**：
   - `site/src/styles/color-tokens.test.ts` 第 9 项守卫在每次测试与 CI 中自动核算 `midnight`、`forest`、`shore` 三主题在三档页面底、毛玻璃面板底及账户中心面板底上的语义/按钮配对合成对比度（`>= 4.5:1`），自动扫描全站操作按钮选择器拦截静止态置灰与跨档令牌混搭；`site/src/styles/primary-button-contrast.test.ts` 专门解析三主题 `--btn-primary-bg` 与 `--btn-primary-hover-bg`（覆盖静止、悬停与键盘聚焦态）中的每一个渐变/纯色色标及底色兜底，逐一核算其与 `--on-accent` 的 WCAG AA 对比度（`>= 4.5:1`，星夜最暗色标 `196, 154, 72` 对比 `11, 18, 38` 实测 `7.14:1`），同时校验 `forest`/`shore` 必须保持两态相异纯色、`midnight` 必须附不透明底色兜底，并自动扫描前端全部按钮选择器拦截绕过 `--btn-primary-*` / `--action-btn-*` 手写渐变或不透明强调色；Django 账户中心模板 `site/server/templates/account/base.html` 完整同步 `--accent-gold-deep-rgb`、`--btn-primary-*` 与 `--action-btn-*`，由 `site/scripts/account-tokens.test.mjs` 的 `REQUIRED_SHARED_BUTTON_TOKENS` 与 `findTemplateButtonTokenViolations` 强制跨栈 1:1 对齐并拦截服务端模板手写按钮渐变。

## 站主判断

- 允许进入的会话应当用绿色，需要授权码并且当前没有权限时再展示黄色，符合大网站和一般访问者的直觉理解；
- 像 `tokenSig` 里「复制规则」「复制地址」默认展示成灰色、只有 hover 时才变黄的体验不好，因为灰色会让人觉得没法点击；应当更新全站颜色规范，提升人机交互与访问者体验。

## 外部意见

- 前端无障碍与多端 HCI 核查（Antigravity 审计，2026-12-11）：触屏移动设备不存在鼠标 `:hover` 状态，依赖 hover 才显露交互色的次级按钮在移动端会永久呈现为置灰态；同时浅色主题 `shore`（暖沙纸底）若直接沿用亮绿/亮黄会跌破 WCAG AA 4.5:1 对比度，需通过 `tokens.css` 主题通道分别标定深底高明度翡翠绿/琥珀黄与浅底高饱和深翠绿/深琥珀色。

## 后果与运维入口

- 全站色彩唯一真值源继续保持在 `site/src/styles/tokens.css`，组件 CSS 零硬编码色值、零私自 `[data-theme]` 选择器；
- 后续新增任何页面或交互组件时，开发与代码审查均须遵守 `AGENTS.md` 中的「全站语义色彩与交互可点击性（Affordance）规范」并通过 `npx vitest run src/styles/color-tokens.test.ts`。
