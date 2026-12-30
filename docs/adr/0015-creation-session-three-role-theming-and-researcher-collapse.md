# ADR-0015：在线多会话页的三角色主题色区分与专职研究员记录默认折叠

- **状态**：已采纳
- **日期**：2026-12-30

## 背景

在 [ADR-0014](0014-creation-multi-source-session-page.md) 落地后，单个 `/creation/online/<slug>` 页面（如 `/creation/online/harness-study`）可以合并主会话与多位通过 `attach` 挂载的专职研究员会话。实际阅读多方会审记录时出现两个信息层级问题：

1. **派单输入与真实用户输入视觉混同**：附加研究员会话中的 `user` 步骤（系统自动派发给研究员的评审请求）原本与主会话真实用户输入共用青绿色（`--accent-cyan`）样式，导致长流中难以一眼分辨哪些才是人类作者的真实指令；
2. **研究员长篇评审输出默认全量展开造成阅读噪音**：多轮评审每轮会产出数条上千字的研究员输入与回复，直接展开会将顶层中枢与作者的主线对话隔断，且原 `--accent-violet-rgb` 在 `forest`（`111, 214, 176`）和默认主题 `shore`（`19, 92, 107`）下与 `--accent-cyan-rgb` 近乎同色，无法直接承担第三角色区分。

## 考虑过的方案

- **方案 A（采纳）：零数据库迁移的 `modelName` 前缀协议 + 独立三主题 `--role-researcher-*` 令牌 + 研究员输入/输出统一归为紫罗兰色并默认单行折叠**
  - 复用 `SyncedSessionStep.model_name`（最大 80 字符，`user` 与 `assistant` 均可持久化），在 `site/scripts/multi_source.py` 中仅为非主会话的附加来源（`(tool, id) != (source_tool, source_session_id)`）写入 `研究员 · <Tool>` / `研究员 · <Tool> · <Model>`，主会话 `native` 保持无研究员前缀；不改动 `slots.json` 键与槽位序号，并通过既有无游标补丁机制自动刷新本地仍在档的历史步骤。
  - 在 `site/src/styles/tokens.css` 新增专用于研究员角色的 `--role-researcher-rgb` / `--role-researcher-fg-rgb` 及底色/描边复合令牌，在 `midnight`、`forest`、`shore` 三主题下均保持紫罗兰色相，并通过 `color-tokens.test.ts` WCAG AA（`>= 4.5:1`）及三角色色差门禁。
  - 在 `CreationSession.tsx` 中将研究员侧的派单输入与评审输出统一渲染为紫罗兰色紧凑单行折叠条（按步骤类型分流提炼结论/首条 `[R1]`/结构化 JSON 评审摘要/请求标题/轮次指令或首句预览与时间戳，仅在 `?view=full` 完整轨迹模式下允许回退到 `toolCalls`/`thinkingText`，遵守 [ADR-0002](0002-creation-dialogue-first-ux-and-minimal-open-copy.md) 在展示层剥离具体 CLI 工具名并仅保留角色与模型名），支持单条点击展开（完整保留 `?view=full` 下的 `Thought` 与 `toolCalls`）与头部工具栏批量展开/收起；仅当已加载窗口中存在研究员步骤时将主会话助手标识为「顶层中枢」并展示角色工具栏（历史未加载完时明确标注「已加载 N 条」），单会话普通页体验零变化。
  - 对日志已被工具清理、线上仍保留旧格式的存量附加步骤提供前端兜底识别：含非主会话工具的 `Codex · ...` / `Claude · ...` / `mcode · ...` / `agy · ...` 附加回复，以及 `modelName` 为空但带机器校验头或只读快照会审特征的历史评审派单输入。
- **方案 B（放弃）：在服务端数据库新增 `step_role` / `source_origin` 字段并扩展同步接口**
  - 需要变更数据表与回滚边界，而 `model_name` 已在现有同步协议与序列化契约中全量透传，零迁移方案即可无损兼容且可纯代码回滚。
- **方案 C（放弃）：仅折叠研究员回复，保留派单输入为青绿色展开**
  - 派单输入同样动辄数百行且并非人类手动键入指令，继续使用青绿色会破坏「青绿色 = 真实用户输入」的单一心智模型。

## 决策

1. **三角色视觉契约**：
   - 青绿色（`--accent-cyan`）：100% 专属主会话真实用户输入，默认展开；
   - 琥珀金色（`--accent-gold` / `--accent-gold-light`）：主会话助手回复，在存在研究员步骤的页面标识为「顶层中枢」，默认展开；
   - 紫罗兰色（`--role-researcher-*`）：覆盖专职研究员的派单输入与评审输出，默认折叠为单行摘要头，点击独立展开/收起，并提供头部批量切换按钮（遵循 `--action-btn-*` 静止可点击规范）。
2. **数据层与存量兼容边界**：
   - `multi_source.py` 严格将 `modelName` 截断在 80 字符以内且保持 `slots.json` 键与槽位位置不变；主会话 `native` 不再附加 `agy · ` 或研究员前缀。本地日志仍在档的全部历史步骤会在升级后由既有无游标补丁机制自动刷新。
   - **已清理日志的存量兼容边界**：`slots.json` 仅记录槽位键与顺序而不存正文，因此日志已在升级前被清理的记录不能由同步脚本改写正文；前端通过两类兜底识别覆盖历史残留——① 非主会话工具前缀 `Codex / Claude / mcode / agy` 的存量附加回复，② `modelName` 为空但具明确 Review Board 元数据或只读快照会审结构的历史派单输入。极少数在升级前即已删光本地日志的自由格式人工附加入口或 `agy` 主页上旧版无区分前缀的已删附加 `agy` 回复无法仅凭前端静态字段无歧义还原，留作零迁移边界记录。
   - 角色图例、中枢标识与批量折叠条数均按当前已加载步骤窗口计算；存在更早未加载历史（`hasMoreHistory`）时在文案中显式标注「已加载 N 条」。

## 站主判断

- 发给专职研究员的派单输入应与研究员输出同归研究员紫罗兰主题色并默认单行折叠，让青绿色 100% 专属真实用户输入；
- 保持单会话普通页体验自然不违和，同时零数据库迁移平滑兼容存量历史记录。

## 外部意见

- 跨厂商独立代码评审（`review-board` PR #222 Round 01，`codex` + `claude`，2026-12-30）：指出纯对话模式折叠摘要需隔离 `thinkingText`/`toolCalls`、展示层应遵循 ADR-0002 剥离 CLI 工具名、长模型名在宽屏与 `full` 模式下需限宽/换行防止挤压摘要与展开提示、派单与结构化 JSON 评审回复应按 `step.kind` 分流提取，以及须明确已清理日志与分页窗口条数的兼容边界；已全部采纳修正。

## 后果与运维入口

- 令牌定义位于 `site/src/styles/tokens.css`，由 `site/src/styles/color-tokens.test.ts` 守卫三主题对比度（`>= 4.5:1`）与三角色色差；
- 多会话合并标签逻辑位于 `site/scripts/multi_source.py`，修改后须执行 `/opt/homebrew/bin/python3 site/scripts/agy_session_sync.py install-launchd --python /opt/homebrew/bin/python3` 更新本机守护进程。
