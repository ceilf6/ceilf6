# ceilf6 个人站

## Harness Loop

每个开发小步交付一个可独立验证的结果。执行顺序为 Issue → 短分支开发 → PR → 独立 CR → 自动合并 → 下一步。

1. **开 Issue。** 创建或复用本步的 GitHub Issue，写明要解决的问题、预期结果和验收办法。一个小步对应一个 PR。
2. **从最新主线开发。** Fetch 后从 `origin/main` 建短分支，命名沿用仓库惯例。检查相关调用方和已有测试，只提交本步涉及的文件。SDD spec 与 plan 保留在本地。
3. **验证后提 PR。** 运行本步相关的本地检查，正常提交、推送并向 `main` 提 PR。正文用 `Closes #编号` 关联 Issue，说明实际改动和验证结果。
4. **委托独立 reviewer 开放式 CR。** 请 reviewer 自主审查整个差异及受影响路径，并给出结论和依据。Issue 的验收条件供复现用，reviewer 可以提出任何方向的问题。
5. **在原 PR 修正。** 阅读 CI 结果、review 和讨论线程。修复成立的问题，对其他意见给出可核对的处理依据。HEAD 变化后复跑相关检查，请独立 reviewer 评审新版本。
6. **每步通过后自动合并。** 开发 agent 核对最新 HEAD 的适用 CI 已通过、独立 CR 已明确通过、所有待解决问题已处理且分支可合并，随即 squash 合入 `main`，无需维护者逐步确认。可执行 `gh pr merge "$pr_number" --squash --match-head-commit "$reviewed_sha"`，将合并绑定到评审通过的 SHA。若 HEAD 变化或发生冲突，更新分支并重新验证、评审。
7. **回读后开始下一步。** 确认 PR 状态为 `MERGED`、合并提交已进入 `origin/main`、关联 Issue 已关闭。下一小步从新的主线开始，Git 历史中每步保留一个有意义的提交。

## 验证与发布

- 前端位于 `site/`。在该目录运行 `npm run type-check`、`npx vitest run` 和 `npm run build`。发布脚本变更在仓根运行 `python3 -m unittest discover -s deploy/tests -t .`。本地按本步影响范围选择命令，完整检查清单见 [Verify](.github/workflows/verify.yml)。合并前核对最新 HEAD 的全部 Verify job 成功。
- 独立 CR 优先使用本地 `review-board`（`--code` 模式，显式传入当前会话 CLI 与模型以自动排除同厂商自审）执行跨厂商交叉评审。“请求修改”回到修正步骤；“需要人工判断”涉及的真实产品决策交给站主；收敛后核对 `cr-summary.md` 的 `reviewed_head_sha` 与当前 HEAD 一致并附入 PR。
- 合并触发 ECS 静态发布时，跟踪该合并提交的发布结果。发布失败时查明源站与公网探测结果，修复并重试，依赖此次上线的工作等验证通过再继续。下一步依赖线上行为时，先从公开域名验证。发布入口和触发路径见 [deploy/README.md](deploy/README.md) 和 [部署工作流](.github/workflows/deploy-ecs.yml)。

## 前端交互规范

- **优先复用公共组件与页面布局壳层，禁止手抄近似 JSX / CSS**：新增或扩展页面前，必须先检索 `site/src/components/`、同栏目既有页面布局壳层与 `site/src/styles/tokens.css`，能复用的组件与壳层样式一律直接复用（例如受保护页面的授权码门禁卡片、未找到态与状态横幅统一使用 `site/src/components/creation/CreationAccessGate.tsx`；同栏目外层容器宽度/内边距、顶栏导航、权限徽章及标题/等宽字体排版直接复用既有页面壳层类与配套样式表；富文本/链接样式按需复用 `SessionMarkdown.css`；配图灯箱复用 `ImageLightbox.tsx`）。若既有 UI 仍嵌在单页内但新需求有相同结构，**必须先抽离为公共组件并让新旧页面共用同一实例**，严禁复制粘贴 JSX 或另起炉灶重写容器宽度与类名导致样式分裂。
- **系统通知类反馈统一使用 Toast**：全站瞬态操作与系统通知（如配置保存成功、密钥轮换成功、设备删除成功、复制失败、瞬态接口报错）统一通过顶部悬浮 Toast 展示（SPA 侧经 `site/src/components/ToastProvider.tsx` 的 `useToast()` 触发，账号中心服务端页面经 `account/base.html` 的 `.auth-toast` 展示）。Toast 由常驻 DOM 的 live region 容器承载（`polite` 用于成功/常规信息、`assertive` 用于错误），默认 `4500ms` 自动收起、悬停或键盘聚焦暂停、支持手动关闭与 `prefers-reduced-motion`、不改变页面文档流高度；层级高于顶栏（`z-index: 220` > `SiteHeader: 100`），开屏遮罩与全屏配图灯箱期间由其全屏层级覆盖。
- **持久状态与字段校验保留内联**：后端维护横幅、账号停用警示、首屏加载失败重试区以及表单字段级即时校验提示必须保留内联渲染，不得使用自动消失的 Toast 掩盖持久上下文问题。

## 全站语义色彩与交互可点击性（Affordance）规范

全站状态色与交互控件视觉遵循主流产品直觉与无障碍对比度准则，由 [`site/src/styles/tokens.css`](site/src/styles/tokens.css) 单点定义并经 [`site/src/styles/color-tokens.test.ts`](site/src/styles/color-tokens.test.ts) 自动门禁守卫（详见 [ADR-0004](docs/adr/0004-semantic-color-and-interactive-affordance-system.md)）：

- **状态与访问权限语义色严格遵循大众直觉（绿 = 允许/可用/成功，黄 = 需鉴权/警示，红 = 错误/危险）**：
  - **语义绿（`--status-ok` / `--status-ok-bg` / `--status-ok-border`）**：专用于**允许直接进入或已获授权**的状态（如 `公开会话`、`本机已验证授权码`、`专属账号永久授权`、`账号已绑定授权码`、`站主全局权限`、`进入实时终端 →`）、功能**在线可用**标记（如 `● 实时进展`、`在线可用`）以及**操作成功即时反馈**（如复制按钮 `.is-copied`「已复制」、`site-toast--ok`、侧栏自动跟随激活态）。
  - **语义黄（`--status-warn` / `--status-warn-bg` / `--status-warn-border`）**：专用于**需要授权码且当前尚未获得访问权限**的受限态（如 `需授权码或授权账号`、`验证并查看 →`）以及服务维护/退避重连等**非致命警示横幅**。
  - **语义红（`--danger-bg-rgb` / `--danger-border-rgb` / `--danger-text-rgb`）**：专用于加载/校验错误、不可逆破坏性操作（如删除设备、确认轮换密钥）及错误 Toast。
- **禁止将可用操作按钮与外链胶囊在默认静止态做成“置灰禁用感”**：
  - 所有未禁用的主次操作按钮、复制/刷新/重试胶囊、分段切换按钮、返回与外链操作胶囊（含看图页「查看原件」胶囊与顶栏「登录」入口）在**默认静止态（无需依赖 `:hover`）**必须具备一眼可辨的交互视觉提示——常规操作控件统一消费 `--action-btn-bg`、`--action-btn-border`、`--action-btn-fg`（悬浮/聚焦与分段选中态消费 `--action-btn-hover-*`）；阅读页行内返回导航与已嵌在毛玻璃胶囊内的紧凑辅助动作（`.note-back`、`.note-toc-mobile-top-btn`）采用静止透明底 + `color: var(--action-btn-fg)` 的无框子变体（由 `color-tokens.test.ts` 的 `action-btn-text-only` 三主题 WCAG AA 门禁与 `textOnlyActionSelectors` 守卫），兼顾桌面端首眼扫读、卡片视觉克制与无 hover 的移动端触屏体验。
  - 禁止对上述可用操作按钮使用 `--text-muted*`、`--text-faint*`、`--comment-meta-fg` 置灰文字色或中性灰蒙层 `rgba(var(--sheen-rgb), ...)` 底色；仅允许四类常规低强调外壳控件保留中性灰静止态：顶栏非激活导航项/图标触发器、弹层/Toast 关闭图标（`*-close`）、下拉菜单项（如退出登录项）以及二次确认前有意弱化的破坏性文字入口（如评论「删除」触发文字）。其余场景下，低对比度灰色与降透明度严格保留给静态辅助元信息与真 `:disabled` 禁用控件（配 `cursor: not-allowed`）。
- **三主题全量对齐与 WCAG AA 门禁**：新增或调整任何语义色与按钮令牌时，必须同时覆盖 `midnight`、`forest`、`shore` 三套已发布主题（及服务端账户模板 `site/server/templates/account/base.html`），确保页面底与卡片面板底合成对比度均满足 WCAG AA（`>= 4.5:1`）。

## 站点工程的文件范围

网站前端、后端服务、发布与验证脚本及运行说明统一放在 `site/` 子目录；仓库根目录 `README.md`、`stats/` 与 `assets/` 用于 GitHub Profile 个人主页展示。提交前以 PR 相对 `main` 的文件清单核对范围。

主线优先交付开发 agent 能自行实现、验证、评审并合并的小步。需要站主开通付费服务、提供密钥或完成第三方审核的能力单独排入后续 Issue。先用可复现的本地配置走通完整流程，分别记录本地验证与真实公网验收结果。

## 全站 URL 层级规范

- 凡从一级导航 Tab 进入的二级页面，规范路径必须挂在该一级栏目路径之下（`/<一级栏目>/<子页面>`），例如 `/blog/:slug`、`/awards/viewer`、`/workshop/tokensig`；禁止将附属二级页面新增到根路径。
- 存量旧路径（如 `/viewer`、`/viewer.html`、`/tokensig`）须保留站内兼容重定向（`replace`），并完整透传 `search`、`hash` 与 `location.state`，避免破坏外部书签或历史链接。

## 架构决策记录（ADR）与极简留白文案准则

- 站点关键架构、安全边界与交互视觉决策沉淀在 [`docs/adr/`](docs/adr/README.md)。修改既有子系统或新增栏目页前须先查阅相关 ADR；选定或推翻关键设计时在同一轮更新 `docs/adr/`。
- **栏目页眉保持开阔留白，禁止堆砌自我设限的解释性副标题**：如 `/creation`、`/workshop`、`/creation/online` 仅展示简洁标题，不添加限定创作范畴的口号或定义句（见 [ADR-0002](docs/adr/0002-creation-dialogue-first-ux-and-minimal-open-copy.md)）。
- **去工具品牌化与隐私最小化**：不在公开或受保护会话页面强调具体 AI CLI 名称，不在 URL `slug`、标题、副标题或全仓测试样例中暴露协作者/指导老师个人信息、学校院系或本机私密目录路径。

## 在线实时同步会话（`/creation/online`）快速接入 SOP

将本机任意新的或正在运行的 AI 会话接入 `https://www.wangjinghong.com/creation/online/<slug>` **无需修改站点代码或重新发版**，按以下三步纯只读零干扰接入（详细参数与故障排查见 [`site/deploy/README.md` §5](site/deploy/README.md) 及 [ADR-0001](docs/adr/0001-creation-multi-session-live-sync-architecture.md)）：

1. **只读发现本机目标会话 UUID**（绝不向目标工作区写入或触碰锁文件）：
   ```bash
   /opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py discover
   ```
2. **在源站登记会话元数据与访问策略**（公开会话传 `--public`；保密会话传 `--generate-passcode`，并可按需执行 `provision-viewer` 预建免输码专属授权账号；默认传 `--subtitle "" --workspace-label ""` 避免暴露本地路径与关联方信息）：
   ```bash
   ssh root@<ECS_HOST> 'set -a && . /etc/wangjinghong/server.env && set +a &&      export DJANGO_DOTENV_PATH=/dev/null DJANGO_DEBUG=false        SQLITE_PATH=/var/lib/wangjinghong/db.sqlite3        DJANGO_CACHE_PATH=/var/lib/wangjinghong/cache        EMAIL_FILE_PATH=/var/lib/wangjinghong/mail &&      cd /opt/wangjinghong/current/server &&      sudo -E -u www-data /opt/wangjinghong/shared/venv/bin/python manage.py creation_admin upsert-session        --slug <slug> --source-tool agy --source-id <session-uuid>        --title "<简洁中性标题>" --subtitle "" --workspace-label ""        --published --listed --public'
   ```
3. **加入本机常驻守护进程配置并核验状态**（`com.wangjinghong.agy-session-sync` 每 5 秒自动热加载 `~/.config/agy-session-sync/config.json`，与既有会话并行增量同步，无需重启守护进程）：
   ```bash
   /opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py add      --slug <slug> --source-tool agy --source-id <session-uuid>      --workspace /abs/path/to/workspace --workspace-label ""      --title "<简洁中性标题>" --subtitle ""
   /opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py status
   ```

向已有页面追加会话时跳过上述步骤，执行一条命令即可，来源种类（`agy` / `codex` / `claude`）和数量不限（见 [ADR-0014](docs/adr/0014-creation-multi-source-session-page.md)）：

```bash
/opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py attach --slug <slug> --source-tool <agy|codex|claude> --source-id <session-id>
```

