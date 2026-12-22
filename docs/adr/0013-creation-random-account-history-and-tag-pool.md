# ADR-0013：研究创作「随机灵感」（`/creation/random`）账号维度无上限存储、常用自定义标签池解耦与领域去耦合文案

- **状态**：已采纳
- **日期**：2026-12-22

## 背景

在 [ADR-0012](0012-creation-random-music-spark-tool.md) 首版上线实测后，站主提出了三项核心演进需求与两处体验缺陷：

1. **历史记录与自定义标签需按账号维度跨设备持久保存**：仅保存在当前页面内存（8 条刷新即丢）会导致抽到或微调出的好灵感跨端丢失，希望绑定站内账号（`accounts.User`）无条数上限保存，支持抽卡自动入库、微调并复制/跳转粘贴时原地更新同一条记录，以及单条删除与二次确认清空；同时保持未登录访客零门槛即开即用，登录后平滑合并访客暂存。
2. **自定义标签「切换选中」与「永久删除（`×`）」职责混淆，以及空框（`0/500`）点标签残留手改横幅**：首版将自定义标签直接由 `activeTags` 派生，点击标签胶囊本身即把标签删除而非切换选中态；且手动清空文本框后点击标签因残留 `isManuallyEdited` 保护而无法填入空框。
3. **标题与文案去除画蛇添足的音乐耦合**：`/creation` 入口卡片标题被写成「随机灵感 · 音乐盲盒」，而「研究创作」涵盖论文、游戏、音乐等多元创作，随机灵感不应强行耦合音乐。

## 考虑过的方案

- **方案 A（采纳）：`db_constraint=False` 三表模型 + 单调微秒水位 `knownHeadTs` 增量补拉无上限翻页 + 常用标签池与激活态物理拆分**
  - 在 `site/server/creation/` 新增 `RandomSparkSyncState`、`RandomSparkRecord`（乐观锁 `record_rev` + 同清空代次不淘汰墓碑 `is_deleted`）与 `RandomSparkCustomTag`，全部对 `AUTH_USER_MODEL` 设置 `db_constraint=False` 以保障纯代码回滚兼容；
  - 任何新建、编辑与单删转墓碑均在 SQLite `BEGIN IMMEDIATE` 写事务内分配严格递增的 `sort_ts_us`，只读 `GET /api/creation/random/state/` 运行在 `read_snapshot_atomic`（`DEFERRED` + `PRAGMA query_only=ON`）一致性读事务内：向下游标 `cursor` 以下的未变更行顺序恒定不变，跨设备增量通过 `knownHeadTs` + `deltaCursor` 分页补拉顶部变更集，实现万级深度零截断、零整表重拉；
  - 自定义标签独立存储在 `customTagPool`（首屏 `activeTags` 恒为 `[]` 不默认勾选），UI 拆分为非嵌套的「点字切换 `aria-pressed`」与「点 `×` 永久删除」兄弟按钮，历史回填已删旧标签以临时激活胶囊展示而不污染常用标签池。
- **方案 B（放弃）：单账号 JSON 大字段整包覆盖存储**
  - 受限于 Nginx `/api/` `client_max_body_size 64k` 与多设备整包最后写入覆盖丢稿风险，无法兑现无上限历史存储承诺。
- **方案 C（放弃）：基于 `OFFSET` 分页或版本跳变整表重置为前 N 条**
  - 跨设备编辑或新增记录会导致 `OFFSET` 漏行/重行，或将用户已深翻至上千条的列表强制截断回前几页。

## 决策

1. **领域去耦合命名与文案**：
   - `/creation` 卡片标题定为纯粹的 **`「随机灵感」`**，移除「· 音乐盲盒」，工作区标签统一改为领域中立的「随机灵感工作台」「灵感提示词（可直接微调后复制）」。
2. **前后端 100% 同构显式码点清洗与纯 `POST` 接口契约**：
   - 前后端共用 `site/src/data/__fixtures__/random_spark_norm_cases.json`，剥离孤立 UTF-16 代理项并采用零 `\s` 显式空白/边界码点集实现数学幂等的 `sanitizeTagText` 与支持英文撇号词条的 `WIKIPEDIA_URL_RE`；
   - 兼容阿里云全站加速 DCDN 写方法约束，所有变更接口统一采用 `POST`（`/api/creation/random/records/save/`、`/records/delete/`、`/tags/`）+ `@csrf_protect` + `expectedUserId` 同账号强校验，并与 `creation` 子系统共享热熔断开关（`503`）。
3. **双槽位访客暂存、编辑链基准锁定与跨清空代次零复活**：
   - `sessionStorage` 拆分未登录 `guest-unclaimed` 与按 `userId` 物理隔离的 `claimed-batches:${uid}` 及 `user-unsynced:${uid}`：在全站全部真实退出登录入口（顶栏 `AccountPanel` 退出表单、评论区 `NoteCommentComposer` 退出表单与服务端 `/accounts/logout/` 确认页）提交时同步中止在途请求并清理该账号 `sessionStorage` 键；而在 SPA 内被动检测到会话过期（`user -> null`）时仅清空内存列表与编辑器文稿，保留 `user-unsynced:${uid}` 以便同一账号重新登录后无缝恢复未同步草稿；
   - 后台管理权限与同步会话审计员严格隔离：`RandomSparkSyncState`、`RandomSparkRecord` 与 `RandomSparkCustomTag` 三张私人灵感表在 Django Admin 中仅限超级管理员（`is_superuser`）访问，仅持有 `creation.view_syncedsession` 的会话审计员不可读取任何用户的私人提示词与标签池；
   - 认领批次与在途草稿均记录派发时的 `clearEpoch`，一旦检测到跨端 `clearAll` 推进了 `clearEpoch`，一律停止自动重放落库并转入本地待用户显式确认状态，杜绝已清空旧记录静默复活；
   - 历史回填锁定编辑链初始 `baseRev`，同链连续快速保存按 `editChainId` 在出队时刻动态衔接新 `recordRev` 并通过已发指纹识别超时自冲突，兼顾跨端防覆盖与单端零假冲突。

## 站主判断

- 不要仅保存在当前页面内存，按账号维度存储记录；
- 新建的自定义标签创建后长久存在，只有点击 `×` 才删去，点击标签本身只切换是否放入当前随机标签列表；
- 去掉标题「随机灵感 · 音乐盲盒」中的「音乐盲盒」，创作不应耦合音乐。

## 外部意见

- 四轮跨厂商方案会审（`claude-opus-5-5` + `gpt-6.3-astra`）：确立了 `read_snapshot_atomic` 只读一致性快照、`knownHeadTs` + `deltaNextCursor` 无限增量补拉、`prevHeadSortTs === consumedHeadSortTs` 水位推进条件、显式 Unicode 码点集与孤立代理项清洗、按用户隔离的认领批次防串号/防跨代次复活，以及编辑链固定基准与超时自冲突指纹消解机制。

## 后果与运维入口

- 包含 Django 迁移 `creation/migrations/0003_random_spark_account_sync.py`（三张表均带 `db_constraint=False`，通过 `site/deploy/tests/test_creation_rollback.py` `0003 -> 0002` 纯代码无损回滚门禁）；
- 合入 `main` 后须同步执行静态前端构建部署与 `DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh deploy` 动态后端迁移验活。
