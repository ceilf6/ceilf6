# ADR-0017：在线会话多授权码读写分级与网页端直接输入投递架构

- **状态**：已采纳
- **日期**：2026-12-30

## 背景

在 [ADR-0001](0001-creation-multi-session-live-sync-architecture.md) 与 [ADR-0014](0014-creation-multi-source-session-page.md) 落地后，`/creation/online/<slug>`（如 `/creation/online/harness-study`）实现了纯只读的多会话实时同步展示。实际科研协作中，站主与导师常需要在移动端或非本机浏览器直接向本机顶层中枢 `agy` 会话下达自然语言指令，而不是每次都回到本机终端操作。

这一能力打破了早期「纯只读展示」边界，引入三类高风险约束：
1. **权限分级与存量兼容**：需要支持单会话多授权码、`read`（仅查看）与 `write`（可查看且可输入，`write` 隐含 `read`）两级权限、现有只读授权码无感原地升权，以及撤销/降级时秒级阻断滞留输入；
2. **ECS 2C2G + SQLite WAL 与无损纯代码回滚**：不能引入 WebSocket/Redis 等重型组件，且绝不能修改既有数据库表结构或外键约束，以确保 `publish-server.sh rollback`（不带 `--restore-db`）与 `sqlite_ops.py verify-schema --allow-newer-migrations` 100% 通过；
3. **本机高危命令执行的 Fail-Closed 与 At-Most-Once 保障**：网页端输入将驱动本机 `agy --conversation <id> --dangerously-skip-permissions` 执行，必须做到双端白名单、独立热熔断（不中断只读观看）、严禁注入附加研究员会话、防并发撞车、防超时毒丸重复执行。

## 考虑过的方案

- **方案 A（采纳）：四张 `db_constraint=False` 独立扩展表 + 服务端 Pull/Claim 队列 + 本机两阶段启动屏障执行器 + 前端权限/运行态拆分**
  - **数据层无损扩展**：新增 `SyncedSessionPasscode`、`SyncedSessionAccessScope`、`SyncedSessionInputPolicy`、`SyncedSessionInput` 四张独立表（迁移 `0004_session_passcodes_and_remote_input`），对既有表外键统一 `db_constraint=False`，对既有表零 DDL 变更。多授权码采用 `HMAC-SHA256` 索引实现 O(1) 常量级 PBKDF2 校验，Cookie 中多码条目显式写入 `"v": 0` 令纯代码回滚旧版自动 Fail-Closed。
  - **独立热熔断与隔离限流**：新增 `/opt/wangjinghong/shared/.creation-input-disabled`（及 `CREATION_INPUT_ENABLED` / `CREATION_INPUT_DISABLE_FILE`）独立开关，仅阻断新入队、新认领与新 `claimed -> running` 启动屏障，同时放行已在途 `running` 续租/终态收尾、允许本人撤回未认领 `queued` 指令，且**完全不影响 `/creation/online` 只读同步与观看**。机器端认领与心跳通道使用独立限流桶，不挤占主同步配额。
  - **本机严格 At-Most-Once 投递**：`site/scripts/remote_input.py` 以单会话 `fcntl.flock` + 四层保守忙检测（公开 `ConversationService/GetConversation`、进程列表精确匹配、`transcript_full.jsonl` 增量活动缓存与孤立 `running` 宽限期）确保仅在主 `agy` 会话空闲时认领；认领后必须先同步收到服务端 `claimed -> running` HTTP 200 ACK 屏障才允许 `subprocess.Popen` 启动独立进程组 `agy` 子进程，并显式剥离敏感环境变量、开启看门狗进程组终止与多源 `slots.json` 下标补算。
  - **前端零清场体验与 1-to-1 去重**：`CreationInputComposer` 仅在 `inputEnabled && requiresPasscode && accessScope === "write"` 时挂载，只读用户可见折叠式升级条（同代次原地升权、跨标签广播原地刷新，不丢失滚动位置）；`/inputs/` 错误与 `/steps/` 彻底隔离；活跃输入及结束后 60s 内将 `/steps/` 与 `/inputs/` 联动提速至 3s，并通过精确 `dispatchedStepIndex` 绑定与无下标 1-to-1 归一化正文消费 + 历史窗口外收敛避免重复展示。
- **方案 B（放弃）：ECS 建立反向 WebSocket / FRP 隧道直连本机 `agy --hub`**
  - 扩大公网攻击面、增加 ECS 常驻连接内存开销、依赖未文档化的内部 RPC 协议，且在网络抖动或本机休眠时难以提供可靠排队与幂等审计账本。
- **方案 C（放弃）：直接修改 `SyncedSession` 与 `SyncedSessionAccess` 既有表添加多码与策略列**
  - 破坏既有回滚门禁（旧版代码回滚后无法兼容新约束或新非空列），违背 [ADR-0001](0001-creation-multi-session-live-sync-architecture.md) 的无损纯代码回滚原则。

## 决策

1. **权限与安全边界**：
   - 授权码支持 `read` / `write` 两级权限，`write` 自动包含 `read`；公开会话（`requires_passcode=False`）与非 `agy` 主会话硬禁止启用远程输入；
   - 网页输入必须同时满足服务端 `SyncedSessionInputPolicy.input_enabled=True`、本机配置 `remote_input.enabled=True` 且 `source_tool == "agy"` 双端显式白名单，仅投递顶层主会话，严禁投递多源页面附加的研究员会话；
   - 客户端与服务端双端 Fail-Closed 拦截前导 `/` 斜杠命令（含前置空白与 Unicode `Cf` 零宽字符剥离）与 10000 UTF-8 字节上限；撤销/降级授权码或禁用输入时同事务取消滞留 `queued`/`claimed` 任务并擦除原文为脱敏预览。
2. **协议与状态机**：
   - 访客接口：`GET/POST /api/creation/sessions/<slug>/inputs/`、`POST /api/creation/sessions/<slug>/inputs/<input_id>/cancel/`，以及 `POST /unlock/` 可选 `requireScope: "read" | "write"`；
   - 机器接口：`POST /api/creation/sync/inputs/claim/`、`POST /api/creation/sync/inputs/heartbeat/`（`Bearer csync_...`，独立限流桶）；
   - 输入生命周期遵循 `queued -> claimed -> running -> completed | failed`，支持 `queued -> cancelled | expired`；进入终态后擦除敏感原文仅保留与 `agy_session_sync.py` 同源的脱敏预览（`creation/redaction.py`）。
3. **无损回滚边界**：
   - 四张新增表对既有表的外键一律 `db_constraint=False`，保留 `SyncedSession.passcode_hash` 兼容旧版只读校验；多码 Cookie `"v": 0` 保证代码回滚旧版后自动拒绝多码并退回安全锁屏，已纳入迁移回滚自动化回归测试。

## 站主判断

- 网页端输入体验应贴近本机直接向主中枢会话输入的多轮上下文效果；
- 授权码权限采用 `read`（只读）与 `write`（可读可写，写包含读）两级设计，支持将既有授权码平滑升级为读写权限；
- 开发与代码评审阶段严格限定仅使用 `agy` CLI 下的 Gemini 模型，避免触碰研究团队在用的其他 CLI 订阅额度。

## 外部意见

- 方案与分拆 PR 评审（`review-board` 方案 4 轮 + 后端 PR #224 5 轮 + 守护进程 PR #226 多轮 + 前端 PR 评审，`agy-carbon` + `agy-neon` 独立双席）：重点收紧了 Django Admin 撤销联动与只读字段防篡改、`creation/redaction.py` 与本机脱敏规则逐行对齐、`http.client.HTTPException` 与看门狗线程异常隔离、主线程 `post_result_hang` 快速终止、启动屏障前 `shutdown_event` 二次复验、以及前端匿名/登录态 CSRF 刷新账号一致性与 `/inputs/` 错误隔离；已全部采纳落地。

## 后果与运维入口

- **服务端管理命令（ECS 须严格以 `www-data` 执行）**：
  - 升级既有授权码：`sudo -E -u www-data /opt/wangjinghong/shared/venv/bin/python /opt/wangjinghong/current/server/manage.py creation_admin upgrade-legacy-passcode --slug <slug> --scope write --label "<备注>" --passcode-stdin`
  - 新增/查看/撤销多码：`creation_admin add-passcode`、`list-passcodes`、`revoke-passcode`
  - 开关远程输入策略：`creation_admin set-input-policy --slug <slug> --enable|--disable [--input-ttl 600] [--max-pending-inputs 5]`
  - 独立秒级熔断（不中断只读观看）：`touch /opt/wangjinghong/shared/.creation-input-disabled`（恢复则 `rm`）
- **本机守护进程**：
  - 通过 `python3 site/scripts/agy_session_sync.py install-launchd --python /opt/homebrew/bin/python3` 同步安装 `agy_session_sync.py`、`multi_source.py` 与 `remote_input.py`（仅在明确需保留未合入的本地 `multi_source.py` 时才附加 `--keep-multi-source`）；
  - 在 `~/.config/agy-session-sync/config.json` 目标会话下显式配置 `"remote_input": {"enabled": true, ...}` 后生效。

## 补充修订（2026-12-31）：`agy --hub` 活跃会话零脑裂桥接模式（`delivery_mode: "bridge"`）

### 根因与问题

上线后首次在 `harness-study`（由本机 `agy --hub` 常驻内存持有的活跃会话）真实投递时暴露出架构级脑裂冲突：Antigravity CLI 的无头参数 `-p/--prompt` 只能启动独立嵌入式服务端进程（无法附着到已运行的 `agy --hub`），导致独立进程与 `agy --hub` 各自持有内存中的旧 `step_index` 游标并向同一份 `transcript_full.jsonl` 并发覆写相同步号，进而覆盖用户消息并使前端「已投递待同步」卡片永久停滞。

### 决策更新

1. **双投递模式（`delivery_mode: "headless" | "bridge"`，未知值 Fail-Closed）**：
   - **`bridge` 模式（活跃 `agy --hub` / 交互式 TUI 会话推荐）**：在目标会话内部以零 token 后台 `run_command` 挂载轻量监听 `agy_session_sync.py bridge-wait --slug <slug>`（绑定 `ANTIGRAVITY_CONVERSATION_ID` 并持独占 `waiter.lock` + 5 秒心跳）；LaunchAgent 通过非阻塞 `flock` 与心跳确认桥接在线后才认领队列，通过 `claimed -> running` 200 ACK 屏障后仅写入 `0600` 权限的 `tokens.json`（单次 16 位随机 hex 防伪令牌）与 `inbox/<input_id>.json`（绝不另起或终止 `agy` 进程）；`bridge-wait` 原子接单、打印带令牌信封及自动续挂指引并退出 0，经由 Antigravity 原生后台任务回调在同一内存上下文中唤醒主会话。
   - **防伪提权展示**：`AgyTranscriptAdapter` 与 `MultiSourceAdapter` 在解析 `SYSTEM_MESSAGE` 时仅对通过 `tokens.json` 常量时间（`hmac.compare_digest`）校验的 `<<<WJH_WEB_INPUT>>>` 区块提权为干净的 `kind="user"` 气泡，并将 `bridge-wait` 排除在 `runningTasks` 展示与忙检测进程指纹之外。
   - **离线自动反映（零后端改造）**：桥接未挂载或心跳超时时守护进程跳过 `claim`，服务端 `last_input_poll_at` 自然超过 60s，前端自动呈现「本机接收通道离线或桥接未挂载」且保留服务端排队。
2. **`headless` 模式 `active` 活跃会话硬防脑裂守卫**：
   - 在 `is_session_busy` 第 0 层与启动屏障前无缓存复验中调用官方只读命令 `agy conversations list --limit 0`；一旦目标会话状态为 `active`，立即拒绝启动无头 `agy -p` 子进程，彻底杜绝双写脑裂。
3. **前端陈旧 `completed` 卡片自动收敛**：
   - `selectVisibleQueueInputs` 新增 120 秒同步宽限期收敛：当 `completed` 终态距 `finishedAt` 已超过 120 秒且页面流已推进越过其锚点下标（`anchorIndex < maxLoadedStepIndex`），自动收敛不再永久挂滞。

## 补充修订（2027-01-02）：`bridge` 模式支持忙时直投（`bridge_allow_busy_delivery`）

- **背景**：长周期科研中枢会话（如 `harness-study`）单轮连续工具调用常持续 15–30 分钟，若 `bridge` 模式沿用 `headless` 模式的「仅空闲态认领」策略，网页端在长回合中发出的消息会持续排队直至触发 10 分钟 TTL 过期，体验不及本机 `localhost:4400` 随时插话。
- **决策**：`RemoteInputConfig` 新增严格布尔配置项 `bridge_allow_busy_delivery`（默认 `True`，显式配置 `false` 或非法类型则 Fail-Closed 退回空闲串行模式）：
  - 在 `delivery_mode == "bridge"` 且 `bridge_allow_busy_delivery is True` 时，只要 `bridge-wait` 持有活跃排他锁与新鲜心跳，守护进程跳过每 2 秒 `ps`/RPC 忙检轮询并向服务端上报 `busy=False`，将网页输入立即投递进 `agy --hub` 同一内存的原生 `<SYSTEM_MESSAGE>` 回调队列（绝不另起进程、零脑裂），主会话在当前单个工具步完成后即可立即感知；
  - `bridge-wait` 默认持锁静默驻留 `--min-dwell 1.0` 秒（跨过 `WaitMsBeforeAsync=500ms` 确保转入后台）后再宣告就绪，同时 `_scan_transcript_for_bridge_step` 与 `AgyTranscriptAdapter` 在 `GENERIC` 分支亦支持经 `tokens.json` 验签通过的同步返回兜底提权为 `kind="user"`；
  - Stage 2 在忙时认领场景采用 `bridge_busy_inject_timeout_sec`（默认 900s）并在触发超时前与 Stage 3 对称复核可选 RPC 与非 `bridge-wait` 子进程活跃度，避免超长单步同步工具导致误报 `bridge_inject_timeout`；
  - 唤醒指引提示主会话优先重新挂回 `bridge-wait`；Stage 3 在确认 `native_idx` 已落盘、主会话已推进越过 `native_idx` 且检测到新 `nonce` 的活跃 `bridge-wait` 就绪时，立即映射 `remote_idx` 并收敛本条指令，使长回合中的后续追问同样能够即时投递；未重挂前则继续维持 `running` 心跳与既有收敛/300s 宽限逻辑。
