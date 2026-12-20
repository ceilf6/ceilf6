# ADR-0011：受保护阶段研究可视化看板（`/creation/harness-study`）、同码会话鉴权共享与无损回滚边界

- **状态**：已采纳
- **日期**：2026-12-19

## 背景

在 `/creation/online/<slug>`（[ADR-0001](0001-creation-multi-session-live-sync-architecture.md)）承担实时 AI 会话流同步的基础上，长周期实证研究还产生结构化对比表、多指标交互图表、核心现象归纳、指导脉络与按日期推进的阶段性里程碑。站主希望在 `/creation` 下建立持久化、可视化的研究看板子页面 `/creation/harness-study`，与 `/creation/online/harness-study` 分工协同，并满足四项硬约束：

1. **同码双页互通**：`/creation/harness-study` 与 `/creation/online/harness-study` 100% 共用同一个会话的 12 位访问授权码与专属查看账号授权，任一页解锁一次后两页即刻同步直读；
2. **公开仓与静态构建包零未公开数据**：由于 `ceilf6/ceilf6` 为 GitHub 公开仓库，任何未公开的实验数据、模型对比结论或关联方信息均不得写入前端源码、测试样例或未解锁即可下载的静态 JS chunk；
3. **支持按日期增量更新且防迟到重放/撤下复活**：跑完新阶段实验后可从私有研究仓库直接通过机器令牌增量推送最新看板载荷，无需每次修改站点代码发版；撤下或替换会话后旧请求重放不得覆盖或复活已撤下内容；
4. **严格兼容 SQLite 热备份与纯代码无损回滚门禁**：报告持久化必须随 `sqlite_ops.py backup` / `--restore-db` 一致备份恢复，且不带 `--restore-db` 的纯代码回退必须通过 `verify-schema --allow-newer-migrations`。

## 考虑过的方案

- **存储介质**：
  - *方案 A（采纳）*：新增 SQLite 表 `SyncedSessionReport`（`OneToOneField(SyncedSession, on_delete=models.CASCADE, db_constraint=False)`，含 `session_generation`、`report_revision`、`delete_epoch`、`is_deleted` 与 `report_json`）。读写、会话改名（`--rename-to`）、删除、替换（`replace-session`）及 `--restore-db` 均在同一 SQLite 事务内具备 ACID 一致性；`db_constraint=False` 确保 `PRAGMA foreign_key_list` 不向既有表引入 `NO ACTION` 入站外键，纯代码回退 100% 通过。
  - *方案 B（放弃）*：存储在数据库外的独立磁盘目录 JSON 文件——存在数据库事务回滚与磁盘文件 rename/unlink 的双写分裂风险，且不被 `sqlite_ops.py` 在线热备份自动覆盖。
- **前端渲染耦合度**：
  - *方案 A（采纳）*：定义版本化通用报告结构 `StudyReportV1`（`schemaVersion: 1`，统一顶层 `computeUnit` 并显式过滤稀疏指标、禁止补零），前端图表与看板组件仅实现纯数据驱动的通用渲染逻辑，公开仓测试统一采用 `Scale-S*` / `Cond-C*` / `Metric-M*` 合成占位样例。
  - *方案 B（放弃）*：在前端组件内硬编码具体实验刻度、指标或高亮结论——会导致未公开研究设计进入公开 Git 历史与静态 chunk。

## 决策

1. **后端模型、撤下水位墓碑与保密边界（`site/server/creation/`）**：
   - `SyncedSessionReport` 仅允许挂载在非公开受保护会话（`requires_passcode=True`，含仅专属账号可读的空哈希会话）上；公开会话（`requires_passcode=False`）在写入端返回 `409 public_session_report_forbidden`，读取端兜底抑制 `report` 下发；
   - 当会话存在活跃报告（`is_deleted=False`）时，`set_session_passcode(..., make_public=True)` 与 Django Admin 保存逻辑在行锁下拒绝切换为公开模式，要求先执行 `manage.py creation_admin delete-report`；
   - `delete-report` 将 `is_deleted=True, report_json=""` 软清空，同时保留 `report_revision` 水位并原子递增 `delete_epoch += 1`（跨公开/加密模式切换保留该无正文墓碑，直至会话删除或 `replace-session`），防止迟到的旧版本或撤下前已构造的 `revision + 1` 在途请求复活已撤下报告。
2. **双端点契约与快照一致性（`/api/creation/sessions/<slug>/report/` 与 `/report/meta/`）**：
   - `GET /report/meta/?source_tool=<tool>&source_session_id=<id>`（`@csrf_exempt`，仅认 `Authorization: Bearer csync_...`）校验来源身份匹配后返回 `{generation, reportRevision, deleteEpoch, hasActiveReport, requiresPasscode}`，不回显 `sourceSessionId`；
   - `POST /report/`（`@csrf_exempt`，仅认 `Bearer csync_...`，支持 `<= 60 KiB` 原始 JSON 或 `Content-Encoding: gzip` 流式限长 `<= 256 KiB` JSON）在事务内复核活跃令牌、来源身份、`expectedGeneration`、`expectedDeleteEpoch` 与严格递增 `reportRevision`（上限 `Number.MAX_SAFE_INTEGER`）；
   - `GET /report/` 在单个 `transaction.atomic()` 快照内完成可见性（`is_published`）、`resolve_session_access` 鉴权与活跃报告行读取，与 `/creation/online/<slug>` 100% 共享 `wjh_creation_unlock` Cookie、专属账号永久授权及口令轮换失效语义。
3. **路由保留字、语义色彩与前端竞态防护**：
   - 将 `"harness-study"` 同步纳入三端 `RESERVED_CREATION_SLUGS`（`{"online", "harness-study"}`），并将 `"/creation/harness-study"` 纳入前后端同构 `STATIC_WHITELIST_PATHS`；
   - 看板数据 `Tone` 统一映射至 `--accent-cyan*`、`--accent-amber*`、`--accent-gold*` 等非状态强调令牌，严格保留 `--status-ok*` / `--status-warn*` 给权限徽章与锁定/维护横幅（遵守 [ADR-0004](0004-semantic-color-and-interactive-affordance-system.md)）；
   - 前端每次加载、解锁与登录身份变化均递增单调请求序号并中止前序 `AbortController`，收到重锁、报告撤下（`unlocked: true, report: null`）、`404` 或 `503` 时立即清空本地保密状态并丢弃晚到旧响应。

## 站主判断

- 希望 `/creation/online/harness-study` 继续同步最新实验对话进展，同时在 `/creation` 下新建 `/creation/harness-study` 用可视化的方式持久化呈现实验数据、现象、结论、指导反馈与后续可挖方向，有新阶段成果时标注日期持续追加；
- 两个页面共用同一个授权码，避免重复维护两套访问凭证。

## 外部意见

- 跨厂商方案评审（`codex` `gpt-6.3-astra` 与 `claude` `claude-opus-5-5` 四轮 `review-board` 会审，2026-12-20）：建议由外部磁盘 JSON 改为 `db_constraint=False` 的 SQLite 表以消除事务/文件双写分裂并自动纳入在线热备，补充必填 `expectedGeneration` + `delete_epoch` 撤下代次 CAS 防重放复活、Admin 取消勾选 `requires_passcode` 统一过锁校验、`BEGIN IMMEDIATE` 单快照一致性读取测试，以及纯合成测试 fixture 防止公开仓自泄漏。

## 后果与运维入口

- 新增阶段性看板数据无需修改 `ceilf6` 代码或重新构建前端，仅需从私有研究仓库执行机器令牌同步（或源站 `sudo -E -u www-data ... manage.py creation_admin upsert-report / delete-report`），完整运维命令见 [`site/deploy/README.md` §5](../../site/deploy/README.md)。
