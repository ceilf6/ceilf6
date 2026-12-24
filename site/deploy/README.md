# `site/server` 独立发布、热备份与故障回退运维指南

本目录提供 `wangjinghong.com` 动态后端（`site/server/`）的原子发布、SQLite 在线一致性热备份、健康探测与自动/手动回退工具链。动态后端与静态前端发布链路（仓库根 `deploy/publish.sh site` -> `/var/www/wangjinghong`）完全解耦，前后端任意一方发布、重启或回退均互不覆盖、互不中断持久化数据。

---

## 1. 目录与持久化隔离约定

| 路径 | 属主与权限 | 用途说明 |
| --- | --- | --- |
| `/var/www/wangjinghong` | 静态前端专用 | 由前端发布脚本管理；**后端发布与回退全程绝不触碰** |
| `/var/www/wangjinghong-icons` | `root:root` (`0755` / `0644`) | `tokenSig` 71 组 1,397 张动图图标与 `catalog.json` 独立静态目录（与前端发版目录和后端目录完全解耦，由 `site/scripts/sync_tokensig_icons.py` 按需增量同步，详见 ADR-0010） |
| `/opt/wangjinghong/releases/<release_id>/server` | `root:root` (`0755` / `0644`) | 不可变后端历史版本目录（含 `staticfiles/` 与激活标记 `.activated`） |
| `/opt/wangjinghong/shared/venvs/<req_sha>` | `root:root` (`0755`) | 按 `requirements.txt` 哈希隔离的 Python >= 3.12 虚拟环境 |
| `/opt/wangjinghong/shared/venv` | 原子软链 | 指向当前生效版本对应的 `venvs/<req_sha>`（发布与回退同步原子切换） |
| `/opt/wangjinghong/shared/tokensig-icon-map.json` | `root:root` (`0644`) | `tokenSig` 各飞书应用自有 `image_key` 隔离映射文件（`remote_server.py` 首次发布含 `tokensig` 版本时若从未写入过非空映射会幂等初始化为 `{}`；一旦曾经存在非空映射则会记录 `/opt/wangjinghong/shared/.tokensig-icon-map.populated` 历史标记，后续若映射文件意外丢失或被清空将直接拒绝部署并提示从备份恢复，防止重新放开跨应用目标键透传） |
| `/opt/wangjinghong/shared/.maintenance` | 瞬态维护屏障 | 含迁移发布或数据库恢复期间由脚本自动创建，Nginx 动态路由返回 `503 no-store`，验活通过后自动解除 |
| `/opt/wangjinghong/shared/.tokensig-disabled` | 按需热熔断标记 | 手动 `touch` 后 `/api/tokensig/*` 免重启秒级降级（API 返回 `503`，短链 `/u/` 对普通 UA `302` 跳转 `/workshop/tokensig`、对 `LarkUrl` 爬虫返回不含用户数据的 `200` 通用 HTML），主站 `/api/me/` 与评论零中断 |
| `/opt/wangjinghong/shared/.creation-disabled` | 按需热熔断标记 | 手动 `touch` 后 `/api/creation/*`（含缺 CSRF 的 `POST /unlock/`）由 `CreationKillSwitchMiddleware` 免重启秒级返回 `503 no-store`，受保护正文零下发、零写入，主站 `/api/me/`、评论与 `tokenSig` 零中断 |
| `/opt/wangjinghong/shared/.comment-images-disabled` | 按需热熔断标记 | 手动 `touch` 后评论配图上传（`POST /api/comments/images/`）与带图发评立即返回 `503 comment_images_disabled`，评论列表返回 `imagesEnabled=false` 收起上传入口；纯文字评论读写与已发表历史评论配图读取不受影响（单条违规配图通过删评即时物理删图并转为 `404 no-store`，全站动态读写止损使用 `.maintenance`） |
| `/opt/wangjinghong/current` | 原子软链 | 指向当前生效的 `releases/<release_id>`（维护 `.release-history` 激活栈） |
| `/etc/wangjinghong/server.env` | `root:root` (`0600` 或 `root:www-data 0640`) | `systemd` `EnvironmentFile` 格式生产配置（严禁 `export ` 前缀或宽于 `0640` 的权限） |
| `/var/lib/wangjinghong/db.sqlite3` | `www-data:www-data` (`0640`) | SQLite WAL 主数据库（含 `-wal`、`-shm`） |
| `/var/lib/wangjinghong/comment-images/` | `www-data:www-data` (`0750`，文件 `0640`) | Pillow 全像素清洗重编码后的单帧 WebP 评论配图持久化目录（独立于静态目录与后端版本目录） |
| `/var/lib/wangjinghong/backups/` | `www-data:www-data` (`0750`，快照 `0600`) | 每次发布及 `--restore-db` 前生成的在线一致性备份（自动按配额清理） |
| `/var/lib/wangjinghong/cache/` | `www-data:www-data` (`0700`) | Django 文件缓存（跨重启保留登录/注册与接口限流计数） |
| `/var/lib/wangjinghong/mail/` | `www-data:www-data` (`0700`) | `filebased.EmailBackend` 备用邮件落盘目录（线上启用阿里云 SMTP 发信时仅保留目录、不落盘新邮件） |
| `/var/lock/wangjinghong-server-deploy.lock` | `root:root` (`0600`) | 后端独立 `flock` 互斥锁，防止并发发布或回退冲突 |

---

## 2. 源站首次上线初始化步骤

在源站 ECS（Ubuntu 24.04，以下用 `<ECS_HOST>` 表示服务器地址）以 `root` 执行一次性初始化：

1. **准备生产环境变量文件 `/etc/wangjinghong/server.env`**（采用子壳 `(umask 077 && ...)` 写入，避免污染当前 root 会话的默认 `umask`；语法严格遵循 `systemd` `KEY=VALUE`，勿加 `export `）：

   ```bash
   install -d -m 0750 -o root -g root /etc/wangjinghong
   (
     umask 077
     python3 -c 'import secrets; print("DJANGO_SECRET_KEY=" + secrets.token_urlsafe(48))' > /etc/wangjinghong/server.env
     python3 -c 'import secrets; print("ANALYTICS_VISITOR_SALT=" + secrets.token_urlsafe(48))' >> /etc/wangjinghong/server.env
     cat >> /etc/wangjinghong/server.env <<'EOF'
   DJANGO_DEBUG=false
   DJANGO_ALLOWED_HOSTS=www.wangjinghong.com,wangjinghong.com,127.0.0.1,localhost
   # 直连源站单层 Nginx 反代时设为 1；若前方经过阿里云 CDN + 源站 Nginx 双层反代，请设为 2
   DJANGO_TRUSTED_PROXY_COUNT=1
   DJANGO_ADMIN_PATH=ops-console/
   SQLITE_PATH=/var/lib/wangjinghong/db.sqlite3
   DJANGO_CACHE_PATH=/var/lib/wangjinghong/cache
   DJANGO_EMAIL_BACKEND=django.core.mail.backends.smtp.EmailBackend
   DJANGO_EMAIL_HOST=smtpdm.aliyun.com
   DJANGO_EMAIL_PORT=465
   DJANGO_EMAIL_USE_SSL=true
   DJANGO_EMAIL_USE_TLS=false
   DJANGO_EMAIL_HOST_USER=noreply@mail.wangjinghong.com
   DJANGO_EMAIL_HOST_PASSWORD=
   DJANGO_EMAIL_TIMEOUT=10
   DJANGO_DEFAULT_FROM_EMAIL="wangjinghong.com <noreply@mail.wangjinghong.com>"
   EMAIL_FILE_PATH=/var/lib/wangjinghong/mail
   ALLOW_GUEST_COMMENTS=true
   ALLOW_GUEST_COMMENT_IMAGES=true
   # 评论配图可选配置（均有安全默认值）
   # COMMENT_IMAGES_ENABLED=true
   # COMMENT_IMAGES_PATH=/var/lib/wangjinghong/comment-images
   # COMMENT_IMAGES_DISABLE_FILE=/opt/wangjinghong/shared/.comment-images-disabled
   # tokenSig 站内托管可选配置（均有安全默认值）
   TOKENSIG_ENABLED=true
   # TOKENSIG_DISABLE_FILE=/opt/wangjinghong/shared/.tokensig-disabled
   # TOKENSIG_EXTRA_REDIRECT_HOSTS=
   # 留空为多企业租户免介入开放预览模式；如需锁定到特定飞书应用可填逗号分隔的 Verification Token
   # TOKENSIG_FEISHU_VERIFICATION_TOKENS=
   # 研究创作实时会话同步可选配置（均有安全默认值）
   CREATION_ENABLED=true
   # CREATION_DISABLE_FILE=/opt/wangjinghong/shared/.creation-disabled
   EOF
     chown root:root /etc/wangjinghong/server.env
     chmod 0600 /etc/wangjinghong/server.env
   )
   ```

   随后使用编辑器单独填入 SMTP 密码并校验非空（**切勿在终端交互命令行或 heredoc 中直接粘贴明文密码**，以免写入 shell history；严禁将密码提交版本库）：

   ```bash
   EDITOR=nano sudoedit /etc/wangjinghong/server.env
   grep -q '^DJANGO_EMAIL_HOST_PASSWORD=.\+' /etc/wangjinghong/server.env
   ```

   > **发信域名、真实验收与备选落盘说明**：因主域名使用 CNAME 指向阿里云 CDN（同名下 CNAME 不能与 SPF 的 TXT、MX 等记录共存），线上单独使用子域名 `mail.wangjinghong.com` 在腾讯云 DNSPod 配置 SPF、DKIM、DMARC 与 MX 记录，通过阿里云邮件推送 `smtpdm.aliyun.com:465`（SSL，触发邮件）外发注册验证链接与密码重置邮件；含空格的 `DJANGO_DEFAULT_FROM_EMAIL` 须用双引号包裹以兼容 `systemd` `EnvironmentFile` 与 `site/deploy/runtime.py` 语法校验。注意发布健康探针（`/api/health/`）不主动连接外部 SMTP，首次配置或轮换密码后须用真实邮箱执行一次注册收信或触发 `send_mail` 验证投递。若在无外部 SMTP 凭据的隔离环境演练，可按 `site/server/.env.example` 方案 A 改设 `DJANGO_EMAIL_BACKEND=django.core.mail.backends.filebased.EmailBackend`（邮件落盘至 `/var/lib/wangjinghong/mail`）。

2. **安装 Gunicorn 日志过滤模块与 systemd 服务单元**：

   ```bash
   install -d -m 0755 /opt/wangjinghong/shared
   if [ ! -f /opt/wangjinghong/shared/tokensig-icon-map.json ]; then
     printf '{}\n' > /opt/wangjinghong/shared/tokensig-icon-map.json
     chown root:root /opt/wangjinghong/shared/tokensig-icon-map.json
     chmod 0644 /opt/wangjinghong/shared/tokensig-icon-map.json
   fi
   install -m 0644 gunicorn_conf.py /opt/wangjinghong/shared/gunicorn_conf.py
   install -m 0644 wangjinghong-api.service /etc/systemd/system/wangjinghong-api.service
   systemctl daemon-reload
   systemctl enable wangjinghong-api
   ```

3. **挂载 Nginx 同域反代片段并校验重载**（必须在首次后端发布之前完成，`remote_server.py` 发布预检会通过 `systemctl show` 与 `nginx -T` 核对双层日志脱敏已生效）：

   将 `site/deploy/nginx-wangjinghong.conf` 复制至 `/etc/nginx/snippets/wangjinghong-api.conf`（初始模板刻意不含 `/tokensig-icons/` 独立目录块，避免在 `/var/www/wangjinghong-icons/` 同步就绪前提前劫持旧静态图标路径；待 §7 完成图标同步后再通过 `patch-nginx-snippet` 事务启用），确认其中后台路径（默认 `/ops-console/`）与 `/etc/wangjinghong/server.env` 中的 `DJANGO_ADMIN_PATH` 一致，然后在源站 HTTPS `server { ... }` 块中加入：

   ```nginx
   include /etc/nginx/snippets/wangjinghong-api.conf;
   ```

   校验配置无误后平滑重载 Nginx：

   ```bash
   nginx -t && systemctl reload nginx
   ```

4. **执行首次后端发布**（在开发机或 CI 中执行）：

   ```bash
   DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh deploy
   ```

   若宿主机尚未安装 `python3-venv` / `ensurepip`，`remote_server.py` 会在 root 权限下自动执行 `apt-get install -y python3-venv` 并完成虚拟环境初始化、静态收集、数据库迁移、软链切换、服务启动与本机健康检查。

---

## 3. 日常独立发布与健康验证

- **发布新版本后端**（严禁硬编码真实 IP，统一通过环境变量注入 `DEPLOY_HOST`）：

  ```bash
  DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh deploy
  ```

  可选环境变量：`DEPLOY_KEY`（默认 `~/.ssh/wangjinghong-mac-2026.pem`）、`DEPLOY_USER`（默认 `root`）、`RELEASE_ID`（默认 `<UTC时间>-<git短SHA>`）。

  发布流程会自动完成：
  1. 本地运行 `node site/scripts/update-note-slugs.mjs --check` 校验札记与研究创作作品 slug 白名单同步；
  2. 远端获取 `/var/lock/wangjinghong-server-deploy.lock` 排他锁并校验 `/etc/wangjinghong/server.env` 权限与语法；
  3. 按 `requirements.txt` 哈希准备独立虚拟环境 `shared/venvs/<req_sha>`（不干扰正在运行的旧进程），在新版本目录执行 `collectstatic --noinput` 与 `check --deploy`；
  4. 通过 `manage.py migrate --check --noinput` 检测是否存在待执行迁移：
     - **无新迁移**：在线生成常规备份 `db-<ts>-<release_id>.sqlite3` 后直接切换 `shared/venv` 与 `current`、重启并探测健康接口；
     - **含新迁移或首次建库**：先暂停旧服务关闭写入窗口，生成迁移前快照后执行 `migrate --noinput`，再切换软链、重启并探测健康接口；
  5. 激活成功后写入 `.activated` 与 `.release-history`，并自动清理超配额的旧版本、未引用 `shared/venvs/*` 及历史备份（`db-*.sqlite3` 与 `pre-rollback-*.sqlite3`）。

- **存量源站首次升级补齐访客盐（引入 `analytics` 模块版本的前置步骤，幂等不覆盖既有密钥）**：

  已上线的 `/etc/wangjinghong/server.env` 不含 `ANALYTICS_VISITOR_SALT`，`remote_server.py` 会在建目录与收集静态前做前置预检并拒绝缺盐发布。首次升级前请在源站以 `root` 执行以下幂等追加脚本（按与 `runtime.load_and_validate_env_file` 一致的空白/注释规则判断键是否已存在，自动补齐末行缺失的换行符，**若该键已存在则原样保留、严禁覆盖既有 `server.env` 或轮换已有盐值**）：

  ```bash
  (
    umask 077
    python3 - /etc/wangjinghong/server.env <<'PY'
  import secrets, sys
  from pathlib import Path

  env_path = Path(sys.argv[1])
  raw = env_path.read_text(encoding="utf-8")
  existing = None
  for line in raw.splitlines():
      stripped = line.strip()
      if not stripped or stripped.startswith("#") or "=" not in stripped:
          continue
      key, val = stripped.split("=", 1)
      if key.strip() == "ANALYTICS_VISITOR_SALT":
          existing = val.strip().strip("'\"")
  if existing is None:
      sep = "" if (not raw or raw.endswith("\n")) else "\n"
      with env_path.open("a", encoding="utf-8") as fh:
          fh.write(f"{sep}ANALYTICS_VISITOR_SALT={secrets.token_urlsafe(48)}\n")
  elif len(existing) < 32 or len(set(existing)) < 5 or existing.startswith("analytics-insecure-"):
      raise SystemExit("ANALYTICS_VISITOR_SALT exists in server.env but is empty or too weak")
  PY
  )
  ```

  同时，**在首次执行 `publish-server.sh deploy` 发布含 `analytics` 的版本之前**，`remote_server.py` 会通过磁盘配置 + `systemctl show`（核对 `NeedDaemonReload=no` 与运行态 `ExecStart`）及 `nginx -T` + `systemctl reload nginx` 强制核对宿主机 `/etc/systemd/system/wangjinghong-api.service`（须含 `--config /opt/wangjinghong/shared/gunicorn_conf.py`）与 `/etc/nginx/snippets/wangjinghong-api.conf`（须在 `location ^~ /api/` 之前对精确路径 `location = /api/analytics/collect/` 与 `location = /api/analytics/collect` 同时开启 `access_log off;` 与 `error_log /dev/null emerg;`），确保新接口开放瞬间即生效双层日志豁免、零未脱敏日志窗口。首次升级前请先在源站安装兼容新旧版本的 `gunicorn_conf.py` 并同步重载上述两份配置（注意保留源站自定义的 `DJANGO_ADMIN_PATH` 片段路径）：

  ```bash
  install -d -m 0755 /opt/wangjinghong/shared
  install -m 0644 gunicorn_conf.py /opt/wangjinghong/shared/gunicorn_conf.py
  install -m 0644 wangjinghong-api.service /etc/systemd/system/wangjinghong-api.service
  systemctl daemon-reload
  # 将 nginx-wangjinghong.conf 中 `/api/analytics/collect` 精确 location 块与 `/api/comments/images/` 两段 location 块同步至 /etc/nginx/snippets/wangjinghong-api.conf 后校验重载
  # （注意：若源站此前已启用 `/tokensig-icons/` 独立目录块，整份覆盖 snippet 后必须立即重新执行 §7 第 2 步幂等的 `patch-nginx-snippet` 恢复 `# BEGIN/END tokensig-icons` 标记块！）：
  nginx -t && systemctl reload nginx
  ```

  > **评论配图 Nginx 块前置门禁**：`remote_server.py` 发布预检会解析 `nginx -T` 生效 AST，核对 `location ^~ /api/` 之前已声明精确上传块 `location = /api/comments/images/`（`client_max_body_size` 至少 `6m` 且保留 `Cache-Control: private, no-store, no-cache, must-revalidate`）以及已绑定配图读取前缀块 `location ^~ /api/comments/images/`（反代至 `127.0.0.1:8000` 且不在 Nginx 层覆盖源站输出的 `Cache-Control` 响应头，以便 `200`/`304` 保持 `Cache-Control: private, max-age=3600` 仅供浏览器私有缓存复用、禁止共享 CDN 跨访客缓存，`404`/`405` 保持 `Cache-Control: private, no-store, no-cache, must-revalidate` 确保删评后立即全网不可读）。

- **手工健康检查命令**：

  ```bash
  # 源站本机回环探测
  curl -i --noproxy '*' -H 'Host: www.wangjinghong.com' -H 'X-Forwarded-Proto: https' http://127.0.0.1:8000/api/health/

  # 公网同域反代探测
  curl -i https://www.wangjinghong.com/api/health/
  ```

- **tokenSig 免重启秒级热熔断与恢复**（上线前须确保包含 `/workshop` 与 `/workshop/tokensig` 路由的静态前端已先行发布，以免默认跳转与熔断兜底落回首页）：

  在生产目录布局（`/opt/wangjinghong/releases/<release_id>/server`）下，未显式配置 `TOKENSIG_DISABLE_FILE` 时默认监测 `/opt/wangjinghong/shared/.tokensig-disabled`（无需重启 `wangjinghong-api`，主站登录与评论接口不受影响）：

  ```bash
  # 立即熔断（me* / report / feishu/callback 返回 503，短链 /u/ 对普通 UA 302 跳转 /workshop/tokensig、对 LarkUrl 爬虫返回 200 通用 HTML）
  touch /opt/wangjinghong/shared/.tokensig-disabled

  # 立即恢复
  rm -f /opt/wangjinghong/shared/.tokensig-disabled
  ```

- **研究创作（`/api/creation/*`）免重启秒级热熔断与恢复**：

  在生产目录布局下，未显式配置 `CREATION_DISABLE_FILE` 时默认监测 `/opt/wangjinghong/shared/.creation-disabled`（`touch` / `rm -f` 即刻生效，无需重启 `wangjinghong-api`；若通过修改 `/etc/wangjinghong/server.env` 中的 `CREATION_ENABLED=false/true` 切换，则需执行 `systemctl restart wangjinghong-api` 重载环境变量）：

  ```bash
  # 立即熔断全部 /api/creation/* 读写与解锁端点（统一返回 503 service_unavailable）
  touch /opt/wangjinghong/shared/.creation-disabled

  # 立即恢复
  rm -f /opt/wangjinghong/shared/.creation-disabled
  ```

  若本机同步守护进程因会话被站主删除（`410 session_deleted`）或来源冲突（`409 source_mismatch`）进入单会话暂停态（`haltedReason`），在排障或重建会话后可执行 `python3 ~/.local/share/agy-session-sync/agy_session_sync.py reset --slug <slug>`（加 `--full` 同时清空本地游标摘要缓存）恢复同步。

  对于关联了阶段研究可视化看板（如 `/creation/harness-study`，详见 `docs/adr/0011-creation-protected-study-report-portal.md`）的受保护会话，可通过机器同步令牌 `Bearer csync_...` 先查询 `GET /api/creation/sessions/<slug>/report/meta/?source_tool=<tool>&source_session_id=<id>` 获取当前 `{generation, reportRevision, deleteEpoch}`，再以 `Content-Encoding: gzip` 调用 `POST /api/creation/sessions/<slug>/report/` 增量发布新阶段数据；亦可在源站以 `www-data` 身份执行管理命令导入或撤下报告（存在活跃报告时禁止直接将会话切换为 `--public`，须先执行 `delete-report`）：

  ```bash
  # 源站从标准输入导入或更新受保护研究报告
  set -a && . /etc/wangjinghong/server.env && set +a && \
    export DJANGO_DOTENV_PATH=/dev/null DJANGO_DEBUG=false \
      SQLITE_PATH=/var/lib/wangjinghong/db.sqlite3 \
      DJANGO_CACHE_PATH=/var/lib/wangjinghong/cache \
      EMAIL_FILE_PATH=/var/lib/wangjinghong/mail && \
    cd /opt/wangjinghong/current/server && \
    sudo -E -u www-data /opt/wangjinghong/shared/venv/bin/python manage.py creation_admin upsert-report \
      --slug "<slug>" --file - < /tmp/report-envelope.json

  # 撤下阶段报告（保留版本水位并递增 delete_epoch 防止旧在途请求复活）
  sudo -E -u www-data /opt/wangjinghong/shared/venv/bin/python manage.py creation_admin delete-report \
    --slug "<slug>"
  ```

- **评论配图免重启秒级热熔断、访客发图开关与三方对账清理**：

  在生产目录布局下，未显式配置 `COMMENT_IMAGES_DISABLE_FILE` 时默认监测 `/opt/wangjinghong/shared/.comment-images-disabled`（`touch` / `rm -f` 即刻生效，无需重启 `wangjinghong-api`，纯文字评论发表与浏览零中断；若只需限制未登录访客发图而保留注册成员发图，可在 `/etc/wangjinghong/server.env` 设置 `ALLOW_GUEST_COMMENT_IMAGES=false` 并重启 `wangjinghong-api`）：

  ```bash
  # 立即熔断评论发图（上传与带图发评返回 503 comment_images_disabled，列表返回 imagesEnabled=false；纯文字发评与已发历史配图读取保持正常）
  touch /opt/wangjinghong/shared/.comment-images-disabled

  # 立即恢复
  rm -f /opt/wangjinghong/shared/.comment-images-disabled
  ```

  评论删除、暂存超时或执行 `--restore-db` 快照恢复后，可在源站以 `www-data` 身份加载生产环境执行三方对账清理命令 `cleanup_comment_images`（自动清理超过 2 小时的未关联暂存行与悬空记录、回收磁盘上超过 `--grace-seconds` 默认 900 秒且当前库与 `/var/lib/wangjinghong/backups` 保留快照均未引用的孤立 `.webp`/`.tmp.*` 文件，并报告缺失磁盘文件的已绑定记录；需要一并清理失效已绑定记录时可加 `--prune-missing-records`）：

  ```bash
  set -a && . /etc/wangjinghong/server.env && set +a && \
    export DJANGO_DOTENV_PATH=/dev/null DJANGO_DEBUG=false \
      SQLITE_PATH=/var/lib/wangjinghong/db.sqlite3 \
      SQLITE_BACKUPS_PATH=/var/lib/wangjinghong/backups \
      COMMENT_IMAGES_PATH=/var/lib/wangjinghong/comment-images \
      DJANGO_CACHE_PATH=/var/lib/wangjinghong/cache \
      EMAIL_FILE_PATH=/var/lib/wangjinghong/mail && \
    cd /opt/wangjinghong/current/server && \
    sudo -E -u www-data /opt/wangjinghong/shared/venv/bin/python manage.py cleanup_comment_images --json
  ```

---

## 4. 自动回退机制与手动故障回退

- **发布期失败自动回退**：
  - 若本次发布**未执行数据库迁移**（`migrate --check` 为空）而重启或健康探测失败：仅将 `shared/venv` 与 `current` 原子切回上一稳定版本并重启验活，**绝不覆盖数据库**，100% 保留发布窗口内新产生的线上评论、注册与会话；
  - 若本次发布**已进入迁移阶段**且失败：自动停止异常进程，使用停服后生成的迁移前快照通过 `sqlite3.Connection.backup()` 恢复数据库（首次建库失败则清理脏库文件），切回旧版 `shared/venv` 与 `current` 并重启验活，同时清理失败版本目录。

- **手动回退到上一稳定版本**（沿 `.release-history` 激活栈依次回退，连续执行可从 `v3 -> v2 -> v1` 逐级后退）：

  ```bash
  DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh rollback
  ```

  > **表结构兼容性提示**：不带 `--restore-db` 的 `rollback` 仅回退后端代码与 `shared/venv` 依赖，保留当前数据库中的全部新评论与用户数据（适用于常规代码回退或向后兼容的新增列/索引迁移）。若待回退的新版本曾执行过**不向后兼容的表结构破坏性变更**（如重命名/删除旧代码仍依赖的列），请按下述命令配合 `--restore-db` 同步恢复对应版本的迁移前数据库快照。

  > **评论楼中楼迁移（`comments.0002_comment_replies`）的回退影响**：该迁移为 `comments_comment` 新增 `parent` / `reply_to` 两个自引用外键、`comments_parent_id_id_idx` 复合索引与合并 CHECK `comments_reply_thread_shape`，因此**纯代码回退到引入回复功能之前的版本会被 schema 门禁拒绝**（`fks constraints differ` / `checks constraints differ`），只能向前修复，或用 `rollback --to <上一版本> --restore-db <迁移前快照>`（会丢弃迁移后产生的数据）。同一迁移下的**纯代码回退（schema 相同）是安全的**：S1 已落地根列表 `parent__isnull=True` 过滤与删除端点的 `expectedReplyCount` 核对，有回复的根评论在未携带确认数时返回 `409 reply_count_changed`，整楼不会被无声删除。该迁移还会在 SQLite 表重建前后保存并恢复 `sqlite_sequence` 高水位，避免复用已删除评论的主键 id。

  > **tokenSig 表迁移（`tokensig.0001_initial`）的回退兼容**：`TokenSigProfile.user` 对 `accounts_user` 采用 `db_constraint=False`，不会在 SQLite 中引入指向既有表的 `NO ACTION` 入站外键，因此不带 `--restore-db` 的纯代码回退可通过 `sqlite_ops.py verify-schema --allow-newer-migrations` 门禁（回归测试见 `site/deploy/tests/test_tokensig_rollback.py`）。

  > **研究创作表迁移（`creation.0001_initial`）的回退兼容**：`SyncedSessionAccess.user` 对 `accounts_user` 同样采用 `db_constraint=False`，不会在 SQLite 中向既有 `accounts_user` 表引入入站外键约束，因此不带 `--restore-db` 的纯代码回退可通过 `sqlite_ops.py verify-schema --allow-newer-migrations` 门禁且旧版登录/设置/评论读写无损（回归测试见 `site/deploy/tests/test_creation_rollback.py`）。

  > **评论配图表迁移（`comments.0003_comment_images`）的回退兼容**：`CommentImage.comment` 与 `CommentImage.uploader` 均采用 `db_constraint=False`（级联清理在业务删除事务与 `cleanup_comment_images` 对账命令中显式执行），不会向既有 `comments_comment` 或 `accounts_user` 表引入入站外键约束；纯图评论在 `Comment.body` 持久化写入非空哨兵 `"[图片]"` 以满足 `comments_body_non_empty` 既有约束。因此不带 `--restore-db` 的纯代码回退可通过 `sqlite_ops.py verify-schema --allow-newer-migrations` 门禁且旧版读写删无损（回归测试见 `site/deploy/tests/test_comment_images_rollback.py`）。若执行带 `--restore-db` 的数据库快照回退，回退后运行 `cleanup_comment_images` 即可回收快照之后落盘的孤立 WebP 文件，前端卡片对失效图片 URL 自动原地降级为「图片已失效」占位块。

- **回退到指定历史版本并恢复指定数据库快照**（注意：`db-<timestamp>-<migrating_release_id>.sqlite3` 保存的是 `<migrating_release_id>` **执行迁移之前**的数据库状态，因此 `--to` 应指定与之表结构匹配的**前一稳定版本 `<previous_release_id>`**；工具会在开放流量前对目标版本强制执行 `sqlite_ops.py verify-schema` 校验双向迁移图与 ORM 业务表读取兼容性，不匹配或中途异常将自动自愈恢复原版本与原服务）：

  ```bash
  DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh rollback \
    --to <previous_release_id> \
    --restore-db db-<timestamp>-<migrating_release_id>.sqlite3
  ```

---

## 5. 研究创作在线会话（`/creation/online`）日常接入与运维 SOP

架构与安全边界详见 [`docs/adr/0001-creation-multi-session-live-sync-architecture.md`](../../docs/adr/0001-creation-multi-session-live-sync-architecture.md) 与 [`docs/adr/0002-creation-dialogue-first-ux-and-minimal-open-copy.md`](../../docs/adr/0002-creation-dialogue-first-ux-and-minimal-open-copy.md)。

### 5.1 本机守护进程布局（macOS LaunchAgent）

- **运行副本路径**：`~/.local/share/agy-session-sync/agy_session_sync.py`（故意部署在 `~/Desktop` 之外以规避 macOS TCC 权限拦截；仓内源码位于 `site/scripts/agy_session_sync.py`，更新脚本后执行 `/opt/homebrew/bin/python3 site/scripts/agy_session_sync.py install-launchd --python /opt/homebrew/bin/python3` 同步副本并重载；同目录的 `multi_source.py` 负责合并多个会话，会一并安装）。
- **LaunchAgent 标识**：`com.wangjinghong.agy-session-sync`（`~/Library/LaunchAgents/com.wangjinghong.agy-session-sync.plist`）。
- **配置文件（权限 `0600`）**：`~/.config/agy-session-sync/config.json`（保存 `server_origin`、`sync_token` 及 `sessions` 列表；守护进程按文件 `mtime` 自动热加载新增或修改的会话条目，严禁在日志或回答中打印 `csync_` 写入令牌）。
- **游标状态与日志目录**：`~/.cache/agy-session-sync/sessions/`（每会话独立 `fcntl.flock` 状态文件）与 `~/.cache/agy-session-sync/logs/daemon.{out,err}.log`。

### 5.2 新增同步会话标准流程（支持多会话同时在线，会话结束后永久归档）

1. **查看本机可同步会话 UUID**：
   ```bash
   /opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py discover --limit 20
   ```

2. **在 ECS 源站创建/更新会话记录**（必须以 `sudo -E -u www-data` 运行，防止 `/var/lib/wangjinghong/db.sqlite3*` 属主变为 `root`）：
   - **场景 A：公开会话（免授权码）**
     ```bash
     ssh root@<ECS_HOST> 'set -a && . /etc/wangjinghong/server.env && set +a &&        export DJANGO_DOTENV_PATH=/dev/null DJANGO_DEBUG=false          SQLITE_PATH=/var/lib/wangjinghong/db.sqlite3          DJANGO_CACHE_PATH=/var/lib/wangjinghong/cache          EMAIL_FILE_PATH=/var/lib/wangjinghong/mail &&        cd /opt/wangjinghong/current/server &&        sudo -E -u www-data /opt/wangjinghong/shared/venv/bin/python manage.py creation_admin upsert-session          --slug <slug> --source-tool agy --source-id <session-uuid>          --title "<简洁中性标题>" --subtitle "" --workspace-label ""          --published --listed --public'
     ```
   - **场景 B：受保护会话（生成 12 位 60-bit 授权码，并可选预建永久授权账号）**
     ```bash
     # 1) 创建受保护会话并在 stderr 一次性输出 12 位授权码
     ssh root@<ECS_HOST> 'set -a && . /etc/wangjinghong/server.env && set +a &&        export DJANGO_DOTENV_PATH=/dev/null DJANGO_DEBUG=false          SQLITE_PATH=/var/lib/wangjinghong/db.sqlite3          DJANGO_CACHE_PATH=/var/lib/wangjinghong/cache          EMAIL_FILE_PATH=/var/lib/wangjinghong/mail &&        cd /opt/wangjinghong/current/server &&        sudo -E -u www-data /opt/wangjinghong/shared/venv/bin/python manage.py creation_admin upsert-session          --slug <slug> --source-tool agy --source-id <session-uuid>          --title "<简洁中性标题>" --subtitle "" --workspace-label ""          --published --listed --generate-passcode'

     # 2) （可选）为指定账号开通免输授权码的永久直读权限（新账号用 --generate-password，已有账号追加会话用 --grant-only）
     ssh root@<ECS_HOST> 'set -a && . /etc/wangjinghong/server.env && set +a &&        export DJANGO_DOTENV_PATH=/dev/null DJANGO_DEBUG=false          SQLITE_PATH=/var/lib/wangjinghong/db.sqlite3          DJANGO_CACHE_PATH=/var/lib/wangjinghong/cache          EMAIL_FILE_PATH=/var/lib/wangjinghong/mail &&        cd /opt/wangjinghong/current/server &&        sudo -E -u www-data /opt/wangjinghong/shared/venv/bin/python manage.py creation_admin provision-viewer          --email "<viewer@example.com>" --display-name "<显示昵称>"          --grant-slug <slug> --grant-only'
     ```

3. **加入本机同步配置并验证同步进度**：
   ```bash
   # --workspace 仅供本机只读识别 Git 分支，--workspace-label "" 确保不在网页展示本地目录路径
   /opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py add      --slug <slug> --source-tool agy --source-id <session-uuid>      --workspace /abs/path/to/workspace --workspace-label ""      --title "<简洁中性标题>" --subtitle ""

   # 等待 5 秒后检查 ackStepIndex 推进且 haltedReason 为 null
   sleep 5
   /opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py status

   # 公网核验列表与会话页（本机代理可能抖动时加 --noproxy '*'）
   curl -sS --noproxy '*' "https://www.wangjinghong.com/api/creation/sessions/<slug>/?mode=dialogue"
   ```

4. **向已有页面追加会话**（可选，来源种类和数量不限，见 [ADR-0014](../../docs/adr/0014-creation-multi-source-session-page.md)）：
   ```bash
   /opt/homebrew/bin/python3 ~/.local/share/agy-session-sync/agy_session_sync.py attach --slug <slug> --source-tool <agy|codex|claude> --source-id <session-id>
   ```
   - 当前会话 ID：Codex 取 `CODEX_THREAD_ID`，Claude Code 取 `CLAUDE_CODE_SESSION_ID`。
   - 该会话已有的可见文字会全部回填到页面末尾，追加前先核对页面受众。
   - `~/.config/agy-session-sync/paired/<slug>/slots.json` 记录每条合并消息的固定位置，**不能清空、回退或手工重建**，请与 `config.json` 一同备份。丢失后该页面会停止同步并报错。
   - 已合并的页面不能再用 `add` 或 `reset --full`。

### 5.3 会话无损改名、归档与异常恢复

- **无损改名或修改标题/可见性**（保留全部已同步步骤、授权码哈希与永久授权关系）：
  先暂停或同步更新本机 `~/.config/agy-session-sync/config.json` 中的 `slug`，再在源站执行：
  ```bash
  ... manage.py creation_admin upsert-session --slug <old-slug> --rename-to <new-slug> --title "<新标题>" --subtitle "" --workspace-label ""
  ```
- **停止采集但永久保留线上历史**：在 `~/.config/agy-session-sync/config.json` 中将该会话的 `"enabled"` 设为 `false`（或设 `"archived": true` 推送一次归档态后再设 `"enabled": false`），线上历史记录将永久保留在 `/creation/online/<slug>`。
- **清除单会话异常暂停态**：`python3 ~/.local/share/agy-session-sync/agy_session_sync.py reset --slug <slug>`（加 `--full` 重置本地全量游标摘要缓存）。

---

## 6. 访问统计生产管理命令与采集载荷规范

架构决策与隐私安全边界详见 [`docs/adr/0007-page-analytics-privacy-and-collection-boundaries.md`](../../docs/adr/0007-page-analytics-privacy-and-collection-boundaries.md)。采集接口 `POST /api/analytics/collect/` 仅接受 `<= 1024` 字节的严格 JSON 载荷 `{"v": 1, "path": "<站内路径>", "vid": "<UUID>", "ref": "<外部来源裸主机名>" | null}`（`ref` 严禁传入含协议、路径、端口或查询串的完整 URL，违约值会在限流后记脱敏 `WARNING` 并降级为空串 `""`，访问本身仍以 `204` 入库）。

每次发布或回退仅在健康探测通过、版本正式提交时才会将 `site/deploy/analytics_manage.py` 绑定当前生效的 `DeployConfig` 路径与非 `root` 服务账号/主组后原子安装至 `/opt/wangjinghong/shared/analytics-manage`（`root:root 0755`，已安装脚本默认禁止路径覆盖环境变量）。源站交互式运维与验收查询推荐通过隐藏读取与标准输入 `--vid-stdin` 执行，使原始访客 UUID 既不进入交互式 Shell 历史与包装器自身 `ps` 参数，也不进入 `systemd-run`/`journald`：

```bash
# 推荐：交互隐藏输入访客 UUID 并经 stdin 只读查询当日或指定日期的访问明细
read -rs WJH_VID && printf '%s\n' "$WJH_VID" | /opt/wangjinghong/shared/analytics-manage analytics_inspect --vid-stdin [--day YYYY-MM-DD]; unset WJH_VID
```

> 注：非交互自动化验收脚本也可传入 `--vid <uuid>`（包装器会严格校验参数白名单并自动改写为 `--vid-stdin` 经标准输入传给子进程）。包装器白名单同时支持以下只读核查与每日汇总命令：
> - `/opt/wangjinghong/shared/analytics-manage analytics_inspect --summary --day YYYY-MM-DD`（与 Django Admin 统计看板共用同一 `stats.py` 只读快照引擎输出单日摘要）
> - `/opt/wangjinghong/shared/analytics-manage analytics_inspect --summary --all`（与 Django Admin 统计看板「历史总计」预设共用同一 `stats.py` 只读快照引擎输出全量历史累计摘要）
> - `/opt/wangjinghong/shared/analytics-manage analytics_inspect --rollup [--day YYYY-MM-DD]`（独立于 `stats.py` 校验 `RollupDay` 标记、汇总行完整性、`pending_recompute` / `corrupt` 状态与 `raw_floor` 水位）
> - `/opt/wangjinghong/shared/analytics-manage analytics_inspect --raw-day YYYY-MM-DD`（以独立 SQL `COUNT(DISTINCT)` / `SUM()` 直接聚合原始 `PageVisit` 表，供与 `--rollup --day` 逐行交叉核对）
> - `/opt/wangjinghong/shared/analytics-manage analytics_rollup [--retain-days 180]`（在发布排他锁下汇总已结束自然日、重算保留期内清单变更或损坏日，并在逐日核验汇总完整性后按连续前缀清理超期原始行、单调推进 `raw_floor`）

- 包装器内部先获取 `/var/lock/wangjinghong-server-deploy.lock` 排他锁（与发布、回退、恢复互斥），在锁内检查 `/opt/wangjinghong/shared/.maintenance` 维护屏障，再通过 `systemd-run --wait --pipe --collect` 以与 `wangjinghong-api.service` 完全一致的 `User=www-data`、`Environment=` 及 `EnvironmentFile=/etc/wangjinghong/server.env` 属性运行当前激活版本的 `manage.py`。
- **严禁**以 `root` 身份直接执行 `manage.py` 打开生产 SQLite 数据库（会生成 `root` 属主的 `-wal`/`-shm` 文件，导致 `www-data` API 进程失去写权限）；也**严禁**在未加载 `/etc/wangjinghong/server.env` 的情况下直接执行 `manage.py`（会落入开发默认库与开发默认盐）。

### 6.1 每日汇总与超期清理定时任务（`systemd` timer）一次性安装

在源站以 `root` 身份一次性安装并启用 `site/deploy/wangjinghong-analytics-rollup.service` 与 `site/deploy/wangjinghong-analytics-rollup.timer`（通过 `OnCalendar=*-*-* 03:30:00 Asia/Shanghai` 显式锁定 `Asia/Shanghai` 时区每日 `03:30:00` 执行，`Persistent=true` 补跑停机错过的触发；unit 内不设置任何 `ANALYTICS_MANAGE_*` 覆盖变量）：

```bash
scp site/deploy/wangjinghong-analytics-rollup.service \
    site/deploy/wangjinghong-analytics-rollup.timer \
    root@<ECS_HOST>:/etc/systemd/system/

ssh root@<ECS_HOST> '
  chown root:root /etc/systemd/system/wangjinghong-analytics-rollup.service \
                  /etc/systemd/system/wangjinghong-analytics-rollup.timer &&
  chmod 0644 /etc/systemd/system/wangjinghong-analytics-rollup.service \
             /etc/systemd/system/wangjinghong-analytics-rollup.timer &&
  systemctl daemon-reload &&
  systemctl enable --now wangjinghong-analytics-rollup.timer &&
  systemctl list-timers wangjinghong-analytics-rollup.timer --no-pager
'

# 手动立即触发一次汇总并对账验证
ssh root@<ECS_HOST> '
  systemctl start wangjinghong-analytics-rollup.service &&
  /opt/wangjinghong/shared/analytics-manage analytics_inspect --rollup
'

# 日常巡检定时汇总最近退出状态与水位推进（确认 Result=success、ExecMainStatus=0、pending_recompute=0、corrupt_markers=0）
ssh root@<ECS_HOST> '
  systemctl show wangjinghong-analytics-rollup.service -p Result -p ExecMainStatus -p ExecMainExitTimestamp &&
  /opt/wangjinghong/shared/analytics-manage analytics_inspect --rollup
'
```

---

## 7. `tokenSig` 独立静态图标库同步、事务型 Nginx 切换与飞书增量上传

架构选型详见 [`docs/adr/0010-large-static-assets-ecs-dir-vs-object-storage.md`](../../docs/adr/0010-large-static-assets-ecs-dir-vs-object-storage.md)。`site/scripts/sync_tokensig_icons.py` 提供零第三方依赖的离线同步、白名单发布、事务型 Nginx 增量补丁（reload 后源站直连验活失败自动回滚备份并重载）与飞书差集限速上传：

```bash
# 0. 前置准备：先发布最新主线后端（确保源站 /opt/wangjinghong/current/server/tokensig/preset_icon_keys.json SHA-256 与仓内一致；
#    remote_server.py 若发现 /opt/wangjinghong/shared/tokensig-icon-map.json 尚未创建会自动幂等初始化为 0644 `{}`，保留既有映射不变），
#    首次离线拉取并按锁文件校验冻结上游原始清单与 1,397 张图标
DEPLOY_HOST=<ECS_HOST> DEPLOY_KEY=<SSH_KEY_PATH> bash site/deploy/publish-server.sh deploy
mkdir -p ~/.cache/wangjinghong-tokensig-meta
python3 site/scripts/sync_tokensig_icons.py build-catalog \
  --out-dir ~/.cache/wangjinghong-tokensig-icons \
  --write-presets-file ~/.cache/wangjinghong-tokensig-meta/presets-raw.json \
  --lock-file site/scripts/tokensig_catalog_lock.json \
  --preset-keys-file site/server/tokensig/preset_icon_keys.json \
  --legacy-manifest site/scripts/tokensig_legacy_icons.json

# 1A. 【全新空映射源站（tokensig-icon-map.json 为空 `{}`）】：无需 --icon-map-file，直接将步骤 0 构建的基础 catalog.json 与 1,397 张图标同步至独立目录
python3 site/scripts/sync_tokensig_icons.py rsync-ecs \
  --out-dir ~/.cache/wangjinghong-tokensig-icons \
  --ssh-key <SSH_KEY_PATH> \
  --remote-host root@<ECS_HOST>

# 1B. 【存量源站已包含 <PRIMARY_FEISHU_APP_ID> 映射】：先拉取线上映射快照（禁止对传输失败静默忽略），
#     构建绑定映射 SHA-256（primaryAppMapSha256）的 catalog.json 并同步（rsync-ecs 会在远端锁内核验线上映射未被更新任务推进）
scp -i <SSH_KEY_PATH> root@<ECS_HOST>:/opt/wangjinghong/shared/tokensig-icon-map.json \
  ~/.cache/wangjinghong-tokensig-meta/tokensig-icon-map.snapshot.json
python3 site/scripts/sync_tokensig_icons.py build-catalog \
  --out-dir ~/.cache/wangjinghong-tokensig-icons \
  --presets-file ~/.cache/wangjinghong-tokensig-meta/presets-raw.json \
  --lock-file site/scripts/tokensig_catalog_lock.json \
  --preset-keys-file site/server/tokensig/preset_icon_keys.json \
  --legacy-manifest site/scripts/tokensig_legacy_icons.json \
  --icon-map-file ~/.cache/wangjinghong-tokensig-meta/tokensig-icon-map.snapshot.json \
  --primary-app-id <PRIMARY_FEISHU_APP_ID>
python3 site/scripts/sync_tokensig_icons.py rsync-ecs \
  --out-dir ~/.cache/wangjinghong-tokensig-icons \
  --ssh-key <SSH_KEY_PATH> \
  --remote-host root@<ECS_HOST> \
  --remote-map /opt/wangjinghong/shared/tokensig-icon-map.json

# 1C. 【存量多应用源站仅包含其他企业应用映射，尚未为 <PRIMARY_FEISHU_APP_ID> 上传映射】：
#     若已具备 <APP_SECRET>，可直接先执行第 3 步（upload-feishu --refresh-remote-catalog 会一并上传映射并同步 1,397 张图标与带映射的 catalog.json），再执行第 2 步启用 Nginx；
#     若暂未提供 <APP_SECRET> 但需先行托管静态图标，可在 1B 的 build-catalog 命令中追加 --allow-missing-primary-app（生成绑定远端映射 SHA-256 且 primaryAppMappedKeys=[] 的清单）后再执行 rsync-ecs。

# 2. 幂等备份并增量更新 /etc/nginx/snippets/wangjinghong-api.conf 内的 # BEGIN/END tokensig-icons 标记块（内置源站直连全量验活与失败自动回滚）
python3 site/scripts/sync_tokensig_icons.py patch-nginx-snippet \
  --ssh-key <SSH_KEY_PATH> \
  --remote-host root@<ECS_HOST> \
  --origin-ip <ECS_HOST> \
  --legacy-manifest site/scripts/tokensig_legacy_icons.json

# 3. 飞书自建应用差集限速上传（自动读取并合并源站既有映射与并发变更、刷新 tenant_access_token、指数退避、断点续传，
#    经 flock CAS 与 systemd-run 校验替换 /opt/wangjinghong/shared/tokensig-icon-map.json，并同步重建与发布最新 catalog.json）
FEISHU_APP_ID=<PRIMARY_FEISHU_APP_ID> FEISHU_APP_SECRET=<APP_SECRET> \
  python3 site/scripts/sync_tokensig_icons.py upload-feishu \
  --out-dir ~/.cache/wangjinghong-tokensig-icons \
  --checkpoint-dir ~/.cache/wangjinghong-tokensig-meta \
  --map-file ~/.cache/wangjinghong-tokensig-meta/tokensig-icon-map.snapshot.json \
  --ssh-key <SSH_KEY_PATH> \
  --remote-host root@<ECS_HOST> \
  --remote-map /opt/wangjinghong/shared/tokensig-icon-map.json \
  --refresh-remote-catalog

# 4. 核验源站与公网公开清单的 primaryAppId、primaryAppMappedKeys 已完整唯一覆盖 1,397 项且全部 1,397 张图标均可达
python3 site/scripts/sync_tokensig_icons.py verify-public \
  --base-url https://www.wangjinghong.com \
  --origin-ip <ECS_HOST> \
  --legacy-manifest site/scripts/tokensig_legacy_icons.json \
  --all-icons \
  --expect-primary-app-id <PRIMARY_FEISHU_APP_ID> \
  --expect-primary-mapped-count 1397
python3 site/scripts/sync_tokensig_icons.py verify-public \
  --base-url https://www.wangjinghong.com \
  --legacy-manifest site/scripts/tokensig_legacy_icons.json \
  --all-icons \
  --expect-primary-app-id <PRIMARY_FEISHU_APP_ID> \
  --expect-primary-mapped-count 1397
```

- **映射备份恢复与有意重置（下线全部飞书应用映射，所有映射替换操作必须持有同目录映射锁 `/opt/wangjinghong/shared/.tokensig-icon-map.lock` 排他锁）**：
  - `upload-feishu` 每次原子替换并验活成功后，会自动将本次已验证的非空映射保存为最新 `.bak-*-verified` 已知良好快照、清理空 `{}` 旧备份、按时间仅保留最近 3 份 `/opt/wangjinghong/shared/tokensig-icon-map.json.bak-*` 并写入 `.tokensig-icon-map.populated` 历史标记；若映射文件意外丢失或损坏，可在源站执行 `flock -w 30 /opt/wangjinghong/shared/.tokensig-icon-map.lock bash -c 'latest=$(ls -1t /opt/wangjinghong/shared/tokensig-icon-map.json.bak-* | head -n 1) && test -n "$latest" && cp -p "$latest" /opt/wangjinghong/shared/tokensig-icon-map.json.restore && mv -f /opt/wangjinghong/shared/tokensig-icon-map.json.restore /opt/wangjinghong/shared/tokensig-icon-map.json'` 原子恢复。
  - 若站主**有意**下线全部飞书应用并重置为空映射 `{}`，须在同一把锁内显式移除历史标记与备份后再原子写入 `{}`（运行中的 Gunicorn worker 检测到新 inode 且磁盘无历史标记/备份后会立即热切换为空映射，无需重启服务）：`flock -w 30 /opt/wangjinghong/shared/.tokensig-icon-map.lock bash -c 'rm -f /opt/wangjinghong/shared/.tokensig-icon-map.populated /opt/wangjinghong/shared/tokensig-icon-map.json.bak-* && printf "{}\n" > /opt/wangjinghong/shared/tokensig-icon-map.json.reset && chmod 0644 /opt/wangjinghong/shared/tokensig-icon-map.json.reset && mv -f /opt/wangjinghong/shared/tokensig-icon-map.json.reset /opt/wangjinghong/shared/tokensig-icon-map.json'`。

