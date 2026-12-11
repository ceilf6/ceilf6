# ADR-0001：研究创作（`/creation/online`）多会话纯只读实时同步架构、三级可选鉴权与无损回滚边界

- **状态**：已采纳
- **日期**：2026-12-11

## 背景

站主希望将本机正在运行的 AI 会话（以及未来可能并行推进的多个不同项目会话）实时同步到个人站 `https://www.wangjinghong.com/creation/online/<slug>`，方便协作者随时查看完整历史上下文与实时进展，同时满足五项硬约束：

1. **对源会话 100% 物理零干扰**：不得向目标工作区写入任何文件、不得触碰会话锁文件或向相关进程发送任何信号；
2. **断网/合盖/跨天续跑幂等恢复**：携带 Mac 脱离 Wi-Fi、暂停会话后隔天继续，或同时同步多个会话时，均能自动续传且零丢步、零重复；
3. **会话结束后永久归档留存**：实时同步过的会话在任务结束后绝不从网站消失，自动转为归档状态长期保留；
4. **按会话可选的访问保护**：保密课题可同时提供「12 位授权码直读」与「站主预建专属账号永久授权免输码直读」两种方式供查看者自选；公开项目则可直接设为无授权码公开（`--public`）；
5. **契合 2C2G ECS + SQLite 架构与纯代码无损回滚门禁**：不引入 Redis/WebSocket 常驻进程，新建表不得破坏 `publish-server.sh rollback` 纯代码回退门禁。

## 考虑过的方案

- **方案 A（采纳）：本机 `launchd` 纯只读增量守护进程 + HTTPS 连续游标批量摄取 + SQLite 持久化 + 前端 15s 单飞增量轮询**
  - *优点*：守护进程安装于 `~/.local/share/agy-session-sync/agy_session_sync.py`（避开 macOS `~/Desktop` TCC 弹窗），仅只读扫描会话日志字节尾部与 `ps` 快照；服务端通过 `(ack_step_index, open_step_indices)` 连续游标与 `generation` 代次隔离实现严格幂等续传；2C2G Gunicorn 单进程多线程无额外内存负担；会话结束后数据永久保存在 SQLite。
  - *缺点*：轮询存在数秒级延迟（守护进程 5s 增量推送 + 前端 15s 单飞拉取/手动立即拉取），对阅读长周期研究与工程进展完全足够。
- **方案 B（放弃）：WebSocket 长连接流式网关 + 内存态转发**
  - *优点*：亚秒级推送。
  - *缺点*：需在 2C2G ECS 额外部署 ASGI/Redis 组件，且断网期间与会话结束后的全历史回翻仍需落库，架构复杂度与维护成本不成正比。
- **方案 C（放弃）：在目标工作区挂载 Git Hook 或导出脚本落盘推送**
  - *缺点*：违反“对目标工作区与运行中会话 100% 零干扰”红线。

## 决策

1. **后端模型与无损回滚兼容（`site/server/creation/`）**：
   - 建立 `CreationSyncToken`（仅存 `csync_` 令牌的 SHA-256 哈希）、`SyncedSession`、`SyncedSessionStep`、`SyncedSessionAccess`、`SyncedSessionTombstone`；
   - `SyncedSessionAccess.user` 指向 `accounts_user` 显式声明 `db_constraint=False`，确保不带 `--restore-db` 的纯代码回退完全通过 `sqlite_ops.py verify-schema --allow-newer-migrations`；
   - 支持 `/opt/wangjinghong/shared/.creation-disabled` 免重启秒级热熔断（返回 `503 service_unavailable`）。
2. **三级可选访问控制与零泄漏未解锁态**：
   - 未解锁请求访问列表或详情接口时，仅返回白名单公开摘要字段，严禁返回 `steps`、`dialogueCount`、`runtime`、`sourceSessionId`、`generation`、`currentRevision`；
   - 支持三种解锁身份：① 公开会话（`requires_passcode=False`）；② 匿名访客输入 12 位 60-bit 授权码，签发 `HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/api/creation/` 的签名 Cookie `wjh_creation_unlock`（绑定 `auth_nonce` 与 `passcode_version`，轮换授权码即刻失效）；③ 已登录验证账号匹配 `SyncedSessionAccess` 永久授权（`permanent_grant`）或兑码绑定（`account_passcode`）。
3. **本机纯只读多会话同步守护脚本（`site/scripts/agy_session_sync.py`）**：
   - 按会话独立 `fcntl.flock` 状态锁文件（`~/.cache/agy-session-sync/sessions/<slug>--<hash>.json`）与文件 `inode + offset` 增量尾部扫描，热加载 `~/.config/agy-session-sync/config.json` 中的 `sessions` 数组；
   - 出站前执行三阶段双层脱敏（环境变量名发现、高熵令牌/私钥 PEM/URL 凭据/Cookie/中文口令正则清洗，同时豁免 `lr`、`seed`、`pass_at_1`、`slot`、`session_tag` 等科研实验参数）与四级 UTF-8 字节预算裁剪；
   - macOS Homebrew Python 下自动检测 `cert_store_stats()["x509_ca"] == 0` 并补充加载 `/etc/ssl/cert.pem`，保持严格 TLS 校验；
   - `ps` 后台子任务归属采用「显式 `--conversation`/`--resume` ID 隔离 + 全量多行非样板命令指纹打分」，杜绝多会话并行时跨会话后台任务混入。

## 站主判断

- 必须对正在跑实验的工作区完全无感、零干扰；
- 脱离 Wi-Fi 或会话阶段性跑完后续跑都要能接着同步，同步过的会话结束后也要一直留在网站上；
- 保密项目同时准备好授权码与预建授权账号给查看者二选一，以后没有保密需求的新项目也要能直接免授权码公开，多会话扩展要稳健。

## 外部意见

- 跨厂商方案评审（Claude / Codex / MiniMax `review-board` 多轮收敛，2026-12-10 ~ 2026-12-11）与独立代码审查（`agy --model claude-opus-5-5-high`，PR #139 / #141 / #143 / #144）：建议采用连续游标 + `openStepIndices` 两阶段对账消除乱序断层、匿名解锁 Cookie 严格收敛至 `Path=/api/creation/`、单步超大载荷降级占位防卡死游标，并补齐 `replace-session` / `--restore-db` 游标回退自动对账与 `reset` CLI。

## 后果与运维入口

- 新增任意会话到 `/creation/online` 无需改代码或发版，仅需两步 CLI（服务端 `manage.py creation_admin upsert-session` 登记 + 本机 `agy_session_sync.py add` 热加载），完整 SOP 见 [`AGENTS.md`](../../AGENTS.md) 与 [`site/deploy/README.md`](../../site/deploy/README.md)。
