# ADR-0007：页面访客量（UV/PV）统计的隐私最小化派生、采集契约、只读快照混合口径与连续前缀汇总边界

- **状态**：已采纳
- **日期**：2026-12-12

## 背景

个人站需要采集各栏目页与内容详情页（博客文章、研究创作作品及公开在线会话）的每日独立访客数（UV）、浏览量（PV）与外部引荐域名分布，同时必须严格满足以下隐私与稳定性前提：

1. 不引入第三方统计 SDK 或追踪 Cookie，不持久化客户端 IP、User-Agent 或原始访客 UUID；
2. 单实例 SQLite（WAL）高并发或锁竞争下采集请求必须快速降级，绝不拖慢或打挂评论、鉴权与在线会话主链路；
3. 新增未收录动态路径或恶意扫描流量不得导致永久汇总表膨胀或挤占业务限流缓存池；
4. 源站手工验收查询与后续每日汇总任务必须与发布/回退排他锁及 `www-data` 运行身份严格一致，避免 `root` 误触 SQLite 生成不可写 `-wal`/`-shm` 文件，并保持无入站外键的无损纯代码回退兼容性。

## 考虑过的方案

- **方案 A（采纳）：加盐 HMAC 截断派生 + 裸主机名引荐载荷 + 独立短锁等待预算与限流缓存 + 绑定部署路径的 `analytics-manage` 包装器**
  - 客户端生成随机 UUIDv4 `vid`，仅随同源 `POST /api/analytics/collect/` 请求体发送；服务端以 `HMAC-SHA256(ANALYTICS_VISITOR_SALT, canonical_vid).hexdigest()[:32]`（128-bit）派生 `visitor_key` 落库，原始 `vid` 永不入库或写入日志；同一盐值下 `visitor_key` 在 `ANALYTICS_RETAIN_DAYS = 180` 天原始明细保留期内保持确定性，以支撑近 7 天、近 30 天与最长 180 天自定义区间的跨日精确去重 UV（`COUNT(DISTINCT visitor_key)`），超 180 天后原始明细由 `analytics_rollup` 清理，永久汇总表 `DailyPageStat` 仅保存无访客标识的日聚合计数；
  - 采集请求访问 SQLite 时将连接级 `PRAGMA busy_timeout` 临时收紧至 `ANALYTICS_COLLECT_BUSY_TIMEOUT_MS = 250`（区别于业务默认 `5000ms`），退出时无条件恢复原值，确保单 worker 多线程高竞争下采集接口在百毫秒级快速降级为 `204`，绝不拖住同进程业务线程；
  - 外部来源 `ref` 在传输层严格约定为**裸主机名**（客户端取 `new URL(document.referrer).hostname`，同站或无来源传 `null`），从源头剥离外部 URL 中的路径、查询串与凭证片段；服务端对含 URI 分隔符、端口、IP 字面量、非 LDH 标签或本站域名的 `ref` 统一置空（对误传 URI 分隔符的情形在通过访客过滤与限流后记录不含原始内容的脱敏 `WARNING`），请求本身仍以 `204` 计入访问；
  - 生产模式对 `ANALYTICS_VISITOR_SALT` 实施启动期与发布期双重 fail-closed 强校验，存量源站升级通过幂等补盐脚本写入一次后严禁轮换；
  - 采集限流使用独立缓存别名 `CACHES["analytics_ratelimit"]`（`MAX_ENTRIES = 10000`）与独立进程锁；动态路径按分源清单 `analytics/content_manifest.json`（及已发布且公开列出的在线会话）区分 `listed` 与 `unlisted`，在 `IMMEDIATE` 写事务内对每日 `unlisted` 不同路径数施加 `50` 条上限，并对当日已存在的 `RollupDay` 标记做防御性失效；
  - 发布与回退在安装 `shared/analytics-manage` 时直接绑定当前 `DeployConfig` 的 `app_root`、`var_dir`、`lock_file` 与 `etc_env`，先持排他锁并校验 `.maintenance` 屏障，再经 `systemd-run` 以与 `wangjinghong-api.service` 完全一致的 `www-data` 属性运行只读核查或汇总命令。
- **方案 B（放弃）：直接按 `IP + User-Agent` 哈希计算 UV，或在服务端接收完整 `document.referrer` URL 后再解析主机名**
  - `IP + User-Agent` 在移动网络与校园/办公 NAT 下既会误合并同出口访客、又会在换网时重复计数，且涉及个人网络标识处理；
  - 允许客户端把完整 `document.referrer` URL 发往服务端会让外部站点 URL 路径与查询参数进入公网传输及潜在异常栈，违背数据最小化原则。

## 决策

1. **采集载荷契约（`POST /api/analytics/collect/`）**：
   - 请求体上限 `1024` 字节，严格校验 JSON 对象键集合必须精确等于 `{"v", "path", "vid", "ref"}`（`v == 1`，缺失 `ref` 返回 `400`，无来源须显式传 `"ref": null`），拒绝 `NaN`/`Infinity` 与多余字段；
   - `vid` 必须为合法 UUID 字符串，服务端规范化为小写标准 UUID 后仅在内存中按 `HMAC-SHA256(ANALYTICS_VISITOR_SALT, canonical_vid).hexdigest()[:32]` 计算 `visitor_key`（32 位十六进制），原始 `vid` 不落库、不入日志；
   - `ref` 必须为 `null` 或外部来源**裸主机名**（例如 `"news.ycombinator.com"`，支持尾点与 IDNA 国际化域名转 ASCII punycode，总长 `<= 253`）。服务端先 `strip()` 去除首尾空白并剥离末尾单个 `.`；随后若含内部空白或 URI 分隔符（`/`、`:`、`?`、`#`、`@`、`[`、`]`、`\`），均视为违反裸主机名契约，在限流后记录仅含长度的脱敏 `WARNING` 并降级为空串 `""`，绝不记录原始字符串，也不返回 `400` 丢弃有效页面访问。
2. **访客过滤、同源边界与快速降级**：
   - 依次对已登录 `is_staff` 管理员、空 UA 或命中爬虫/无头/命令行工具特征的 UA、非白名单 `Origin` 以及非 `same-origin` 的 `Sec-Fetch-Site` 返回 `204` 不入库；
   - 同源请求头采取「存在即严检、双缺兼容放行」规则：`Origin` 请求头存在时必须精确命中 `ANALYTICS_ALLOWED_ORIGINS`（包含规范主域名 `https://www.wangjinghong.com` 与裸域 `https://wangjinghong.com`，开发模式追加本地端口，显式拒绝 `"null"`）；`Sec-Fetch-Site` 请求头存在时必须为 `"same-origin"`（拒绝 `"same-site"` 与 `"cross-site"`，阻断任意非授信子域跨子域伪造写入）；当隐私或旧版浏览器在同源请求中同时省略这两个请求头时放行（非浏览器脚本已由前置 UA 过滤及后续按 IP 限流与未收录基数上限兜底）；
   - 采集链路在进入限流缓存文件锁与 SQLite 查询/写入前统一施加 `250ms`（`ANALYTICS_COLLECT_BUSY_TIMEOUT_MS`）短等待预算，SQLite 连接 `PRAGMA busy_timeout` 于 `finally` 恢复默认 `5000ms`；访客过滤（含携带 `sessionid` 触发的 `django_session` 查询）、限流进程锁/文件锁超时或缓存文件损坏（`OSError`、`zlib.error`、`pickle.UnpicklingError`、`EOFError`）、路径数据库分类与原子 `UPSERT` 全程纳入故障降级：SQLite 锁竞争或限流锁/缓存异常返回 `204` + `NO_STORE_CACHE_CONTROL`（`private, no-store, no-cache, must-revalidate`）并记 `WARNING`，其他数据库错误返回脱敏 `500 JSON` + `NO_STORE_CACHE_CONTROL` 并记 `ERROR`；
   - 采集请求在反代与应用层双重豁免日志落盘：`site/deploy/nginx-wangjinghong.conf` 对精确路径 `location = /api/analytics/collect/` 与 `location = /api/analytics/collect` 同时开启 `access_log off;` 与 `error_log /dev/null emerg;`（避免正常请求与上游瞬时故障/超限请求在 Nginx 访问或错误日志落盘客户端 IP），`site/deploy/wangjinghong-api.service` 通过 `shared/gunicorn_conf.py`（`PrivacySafeGunicornLogger`）抑制 `/api/analytics/collect/` 的 Gunicorn 访问日志，且 `remote_server.py` 在开放含 `analytics` 的发布版本前通过 `systemctl show`、`nginx -T` 与 `systemctl reload nginx` 强制校验两项宿主配置在运行态已加载生效。
3. **路径分源清单、每日未收录上限与写锁内取时**：
   - `site/scripts/update-note-slugs.mjs` 同步生成分源清单 `site/server/analytics/content_manifest.json`（`notes` 与 `creations` 分离，避免评论命名空间 `creation-<stem>` 混入 `/blog/<slug>` 清单），并由 `server-verify.test.mjs` 在 CI 校验同步；
   - 写事务在 SQLite `IMMEDIATE` 模式下先获取写锁再读取 `Asia/Shanghai` 自然日 `timezone.now()`，防止跨零点并发写入失真；事务内对 `unlisted` 动态路径执行每日 `50` 个不同路径上限检查，并在跨零点迟到写入命中已汇总日期时同步删除当日 `RollupDay` 触发后续重算。
4. **访客盐 fail-closed 与禁止随意轮换**：
   - 生产模式（`DEBUG=False`）下 `config/env.py` 与 `remote_server.py` 发布前置预检强制要求 `ANALYTICS_VISITOR_SALT` 非空、非示例弱值、长度 `>= 32` 且去重字符数 `>= 5`；存量 `server.env` 升级须使用幂等追加逻辑补齐且不得轮换既有盐值。
5. **无损回滚与绑定配置的 `analytics-manage` 运维入口**：
   - `analytics.0001_initial` 的 5 张表均独立自包含、不向既有业务表添加任何外键，支持不带 `--restore-db` 的纯代码回退；
   - `deploy_release` 与 `rollback_release` 安装 `shared/analytics-manage` 时将生效的 `DeployConfig` 路径（`app_root`、`var_dir`、`lock_file`、`etc_env`）及非 `root` 服务账号/主组直接绑定至包装器默认常量；包装器对 `systemd-run` 固定传入脱敏 `--description` 并将 `--vid <uuid>` 改写为 `--vid-stdin` 经标准输入传递，确保原始访客 UUID 永不进入 `systemd`/`journald` 启动日志。
6. **只读快照连接、精确/混合双口径统计与连续前缀汇总清理不变量**：
   - **独立只读快照连接（`DATABASES["analytics_ro"]`）**：正常运行的文件型 SQLite 注册只读别名 `analytics_ro`（`transaction_mode="DEFERRED"` + `PRAGMA query_only=ON`），Django Admin 统计看板与 `analytics_inspect`（`--summary` / `--rollup` / `--raw-day` / `--vid-stdin`）统一在单一 `DEFERRED` 事务快照内完成全部查询——首条 `SELECT` 建立一致快照、全程不抢占 `IMMEDIATE` 写锁、不阻塞并发 `/api/analytics/collect/` 写入与 `analytics_rollup`；内存库或常规单元测试在无独立连接时自动降级为在只读守卫内以 `DEFERRED` 模式开启快照；
   - **测试数据库环境变量隔离**：`DJANGO_TEST_SQLITE_FILE` 仅在 `manage.py test` 测试入口显式执行文件型 WAL 并发快照验证时生效，所有常规运行入口（WSGI/Gunicorn、`migrate`、`check`、`analytics_rollup` 等）一律忽略该变量并严格使用 `SQLITE_PATH`；且当 `DJANGO_TEST_SQLITE_FILE` 解析后与 `SQLITE_PATH`（或默认 `var/db.sqlite3`）重合时启动即 fail-closed 报错，防止测试建库/销毁误触业务数据库文件；
   - **`exact` 与 `hybrid` 双口径、PV 守恒不变量及 `range=all` 历史总计有界趋势契约**：当 `State(id=1).raw_floor` 为 `NULL` 或查询 `start >= raw_floor` 时走 `exact` 口径，从 `PageVisit` 计算跨日精确去重 UV（`COUNT(DISTINCT visitor_key)`）、PV、人均浏览页数、未收录路径折叠（每页 50 条分页）与近保留期 Top 10 外部引荐域名；当 `start < raw_floor` 时走 `hybrid` 口径——若为**单日归档查询**（`start == end < raw_floor`），不存在跨日去重问题，直接从当日 `DailyPageStat` 精确恢复全站、各页面及未收录折叠的日 UV、日 PV 与 PV/UV（与趋势表及 `--rollup --day` 一致）；若为**多日跨归档区间**（`start < raw_floor` 且 `start < end`），因超保留期原始明细已清理、跨日去重 UV 不可由日 UV 相加恢复，区间 UV 与 PV/UV 明确显示 `—`（`None`），PV 由 `[start, min(end, raw_floor - 1)]` 的 `DailyPageStat` 与 `[raw_floor, end]` 的 `PageVisit` 分段精确相加；曾在归档段入表、后从 `content_manifest.json` 下架的历史文章将其原始保留段访问一并归入该 `historical` 行并从未收录汇总/趋势中剔除，严格保证 `全站 PV == 各页面行 PV 之和 + 未收录折叠 PV`，且在跨度 `<= 180` 天的未截断区间内各路径日趋势求和与表格明细一致；单页趋势对归档日依据 `RollupDay.manifest_digest -> Manifest.slugs` 严格区分真实 `0` 访问（当日已在清单内）与不可恢复 `—`（当日尚未纳入清单，SVG 折线在此处断开不伪造零点）。当看板请求 **`?range=all`（历史总计）** 或运维执行 **`analytics_inspect --summary --all`** 时，不新增任何跨保留期的访客标识持久化表，而是在读取 `State` 建立单一 `DEFERRED` 只读快照后，于同一快照内按权威数据源（`day < raw_floor` 查 `DailyPageStat`、`day >= raw_floor` 或 `raw_floor is None` 查 `PageVisit`，均限定 `day <= end`）解析最早记录自然日（空库退化为 `[end, end]`）：总览与各页面明细全量覆盖 `[start, end]` 并保持全历史 PV 守恒；当 `(end - start).days + 1 > 180` 时（先判跨度再做日期减法以防 `0001-01-01` 等极早期合法日期下溢），每日趋势恒定有界为最近 180 天窗口 `[trend_start, end]` 并展示区间提示徽标与自定义表单安全起点预填——对 `*`、`static`、`listed` 及单条 `historical` 路径该有界趋势与独立查询 `[trend_start, end]` 逐点一致，对 `/blog/*unlisted` 则继续剔除全历史归档段发现的 `historical_paths_seen` 在保留段内的访问以维持整份历史总计报表的归类自洽（区别于无更早归档上下文的独立短区间查询）；
   - **清单摘要与正文校验、逐行汇总完整性校验及单调连续前缀清理**：`analytics_rollup` 仅处理已结束的 `Asia/Shanghai` 自然日（`day < today` 且 `day >= raw_floor`）；当保留期内清单摘要变化、`Manifest.slugs` 规范化 JSON 与 `digest` 不匹配或 `DailyPageStat` 逐行 `(path, uv, pv)` 完整性校验未通过时自动修复当前 `Manifest` 并按原始明细重算汇总；`analytics_inspect --rollup` 总览同步统计已结束但缺失 `RollupDay` 标记的原始保留日（`missing_markers` 计入 `pending_recompute`）；过期原始明细清理（`> ANALYTICS_RETAIN_DAYS = 180`）在写事务内仅扫描 `day <= cutoff` 的过期候选日（无过期数据时零全表聚合即刻返回，绝不长持写锁超过采集预算），并在校验 `Manifest.slugs` SHA-256 一致且使用独立 SQL 聚合逐日逐行核验汇总 `(path, uv, pv)` 完全相等后，仅删除首个未就绪日之前的**连续前缀**（`day <= cutoff` 且 `day < first_unready`），单调推进 `State(id=1).raw_floor = max(existing_floor, max_deleted_day + 1)`；`analytics_inspect --raw-day` 采用同一套独立于汇总器的 SQL `COUNT(DISTINCT)` / `SUM()` 聚合路径，供线上验收与巡检做双实现交叉核对。

## 站主判断

- 统计系统服务于个人站长期内容复盘，坚持隐私最小化（不追踪个人身份、不存原始访客标识或完整来源 URL；GPC/DNT 与本地退出开关由 S2 前端在上报前直接拦截生效，服务端不解析 `Sec-GPC` / `DNT` 请求头），采集链路对正常浏览零打扰、故障时宁可静默丢弃单次计数也不影响站点可用性。

## 外部意见

- 跨厂商多模型方案与代码评审（2026-12-12）：建议将博客与创作作品清单从共用评论清单拆分为分源 `content_manifest.json`、把携带会话 Cookie 时的 `django_session` 查询一并纳入锁竞争 `204` 降级、统一存量 `server.env` 无末尾换行及带缩进键名的幂等补盐逻辑、在安装 `analytics-manage` 时绑定实际 `DeployConfig` 锁路径，并将 `ref` 裸主机名传输契约及同源过滤边界沉淀至本 ADR 与脱敏告警日志。上述建议均已落地并由自动化回归测试守卫。

## 后果与运维入口

- 在 `ANALYTICS_RETAIN_DAYS = 180` 天的原始明细保留期内，`analytics_pagevisit` 中同一浏览器存储上下文的 `visitor_key` 跨天保持一致以支持最长 180 天区间精确去重 UV；超过保留期后原始明细由 `analytics_rollup` 删除，永久保留的 `analytics_dailypagestat` 不含任何 `visitor_key`；限流缓存仅按 `HMAC-SHA256(ANALYTICS_VISITOR_SALT, client_ip)` 保存窗口内带密钥摘要，且路径或引荐域名若内嵌本次 `vid` 会被自动丢弃或清空来源；
- 源站 Nginx 与 Gunicorn 双层日志豁免仅约束源站 ECS 落盘行为，不覆盖阿里云 CDN 边缘节点访问日志（如需调整 CDN 边缘日志留存策略，由站主在阿里云 CDN 控制台单独配置）；
- 新增前端静态页面路由或内容分类时，须保持前端上报白名单与 `site/server/analytics/paths.py` 同构，并通过 `node site/scripts/update-note-slugs.mjs` 同步 `content_manifest.json`；
- 首次将包含 `analytics` 的后端版本发布至存量源站前，须按 [`site/deploy/README.md`](../../site/deploy/README.md) §3 先完成幂等补盐与 `gunicorn_conf.py` / systemd unit / Nginx 片段访问日志豁免同步（`remote_server.py` 发布前置预检强制拦截未就绪环境）；日常线上交互核查推荐通过隐藏输入与标准输入执行 `read -rs WJH_VID && printf '%s\n' "$WJH_VID" | /opt/wangjinghong/shared/analytics-manage analytics_inspect --vid-stdin && unset WJH_VID`（详见 `site/deploy/README.md` §6）。
