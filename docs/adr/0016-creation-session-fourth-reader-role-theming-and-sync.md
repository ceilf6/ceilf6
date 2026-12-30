# ADR-0016：在线多会话页扩展第 4 角色「空白阅读员」（`reader`）主题色与按角色挂载同步

- **状态**：已采纳
- **日期**：2026-12-30

## 背景

在 [ADR-0015](0015-creation-session-three-role-theming-and-researcher-collapse.md) 建立在线多会话页（`/creation/online/<slug>`）的三角色视觉分层（青绿用户输入 / 琥珀金顶层中枢 / 紫罗兰专职研究员）后，多会话协同研究工作流进一步引入了零代码仓库记忆的**「空白阅读员」（`reader`）**会话，专门站在外部读者视角对阶段汇报、配图和决策文档做可读性与自明性把关。

若直接沿用默认的 `attach` 挂载，空白阅读员的派单与审读意见会被统一标记为专职研究员并混入紫罗兰色折叠流中，既无法在长对话流里一眼分辨技术会审与可读性把关两类不同职责的协同记录，也无法单独一键展开查看阅读员的把关反馈。

## 考虑过的方案

- **方案 A（采纳）：扩展零数据库迁移的 `modelName` 前缀与 `sources[].role` 协议 + 新增晴空钴蓝 `--role-reader-*` 三主题令牌 + 泛化既有可折叠卡片组件与角色独立批量控制**
  - 在 `site/scripts/multi_source.py` 中保持 `sources` 缺省角色为 `"researcher"`（100% 兼容存量 `config.json`，存量研究员步骤 `_rawDigest` 前缀保持 `researcher:agy:` 零变化），新增可选 `"role": "reader"` 与 `READER_PREFIX = '阅读员'`（`reader` 步骤写入 `阅读员 · <Tool>` / `阅读员 · <Tool> · <Model>`，并使用独立 `reader:agy:` 摘要前缀）；`agy_session_sync.py attach` 支持 `--role researcher|reader` 及已挂载会话的幂等原地角色升级。
  - 在 `site/src/styles/tokens.css` 为 `midnight`、`forest`、`shore` 三套主题新增晴空钴蓝色系 `--role-reader-*` 令牌，避开语义绿/黄/红状态色，并通过 `color-tokens.test.ts` WCAG AA（`>= 4.5:1`）及四角色两两欧氏色差（`>= 80`）自动门禁。
  - 在 `CreationSession.tsx` 与 `CreationSession.css` 中将原 `isResearcher` 可折叠卡片泛化为 `CollapsiblePeerRole = "researcher" | "reader"` 共用同一套 JSX 结构与 `--step-peer-*` 局部语义变量映射（严禁复制第二套折叠卡片 JSX/CSS），展示层剥离 CLI 工具名（`◇ 阅读员派单` / `◎ 空白阅读员 (<model>)`），支持 `## 阅读结论:` 摘要提炼与按角色独立批量展开/收起。
- **方案 B（放弃）：选用珊瑚玫粉或暖红色系作为第 4 角色色**
  - 玫粉/暖红在深色主题下与错误警示红（`--danger-text-rgb` / `.creation-step--error`）欧氏距离过近（`< 40`），易造成报错误读；晴空钴蓝与青绿、琥珀金、紫罗兰及错误红在三套主题下均保持显著区分。
- **方案 C（放弃）：将研究员与阅读员合并到同一个「展开全部协同记录」按钮**
  - 实际审阅时常需在保持上千字技术会审折叠的同时单独展开阅读员把关记录，按实际存在角色提供独立批量切换更符合高频阅读路径。

## 决策

1. **四角色视觉契约**：
   - 青绿色（`--accent-cyan`）：主会话真实用户输入，默认展开；
   - 琥珀金色（`--accent-gold` / `--accent-gold-light`）：主会话助手回复，在存在任一协同角色（研究员或阅读员）的页面标识为「顶层中枢」，默认展开；
   - 紫罗兰色（`--role-researcher-*`）：专职研究员派单输入与技术会审输出，默认单行折叠；
   - 晴空钴蓝色（`--role-reader-*`）：空白阅读员派单输入与可读性把关输出，默认单行折叠，与研究员共用同一套可折叠卡片组件并各自支持单条点击与头部独立批量展开/收起。
2. **同步配置与幂等升级契约**：
   - `agy_session_sync.py attach --role reader` 写入 `{"tool": ..., "id": ..., "role": "reader"}`；默认 `--role researcher` 维持两键结构不变。
   - 对已在 `sources` 中但角色不同的同一 `tool:id` 再次执行 `attach --role reader` 时，原地更新 `role` 而不改动 `slots.json` 槽位顺序，由既有无游标补丁机制自动刷新仍在档步骤的 `modelName`。

## 站主判断

- 在线多会话页需要把零仓库记忆的「空白阅读员」作为第 4 类独立协同角色接入同步并默认单行折叠，用清晰区分的第 4 套主题色与专职研究员分开展示。

## 外部意见

- 跨厂商独立代码评审（`review-board` PR #230 Round 01，`claude` + `dsh`，2026-12-30）：指出 ① 省略 `--role` 重复执行 `attach` 不应将已有 `reader` 静默降级为 `researcher`（仅显式传 `--role` 且角色变化时原地切换），② `LogSource` 多分段日志发现应缓存路径并合并递归 glob 以避免每轮询全量扫目录，③ `MultiSourceAdapter` 对手改配置中的未知 `role` 应告警回退而非中断守护进程热加载，④ `prefers-reduced-motion` 媒体查询须同步覆盖 `.creation-step--reader`；已全部采纳修正。

## 后果与运维入口

- 四角色色彩与无障碍门禁位于 `site/src/styles/tokens.css` 与 `site/src/styles/color-tokens.test.ts`；
- 挂载空白阅读员命令：`/opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py attach --slug <slug> --source-tool <agy|codex|claude|mcode> --source-id <session-id> --role reader`；
- 同步脚本更新后须执行 `/opt/homebrew/bin/python3 site/scripts/agy_session_sync.py install-launchd --python /opt/homebrew/bin/python3` 刷新本机常驻守护进程。
