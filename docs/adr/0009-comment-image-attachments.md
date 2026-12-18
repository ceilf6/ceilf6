# ADR-0009：评论图片两阶段暂存绑定、重编码清洗、私有缓存与无损回滚契约

- **状态**：已采纳
- **日期**：2026-12-18

## 背景

个人站博客文章（`/blog/:slug`）与研究创作作品（`/creation/:slug`）共用的评论区需要支持单条评论（根评论或楼中楼回复）附带最多 4 张静态图片，支持纯图评论与图文混排评论，同时必须满足以下生产安全与运维边界：

1. **零信任图片上传安全与隐私脱敏**：用户上传的截图与照片不得原样托管或回显，必须彻底阻断 SVG/HTML 脚本载体、多帧动图或超像素解压炸弹，并在落盘前完全剥离 EXIF（GPS 坐标、拍摄设备、时间戳）、ICC 与 XMP 元数据；
2. **反免费图床与删评即时生效**：阿里云标准版 CDN 仅透传 `GET`、`HEAD`、`POST`，且禁止将未绑定评论的暂存图片暴露为公开外链，也禁止评论被删除后因共享 CDN 边缘缓存而继续对外访问；
3. **单机 SQLite 写锁效率与无损纯代码回退（`sqlite_ops.py`）**：图像解码与重编码属于毫秒至百毫秒级 CPU/磁盘操作，绝不能包在 SQLite `BEGIN IMMEDIATE` 写事务内阻塞全站写请求；同时新模型与迁移必须严格满足 `sqlite_ops.py` 的无损纯代码回退校验（既有 `comments_comment` 表不改动 `CHECK` 约束、不丢失 `sqlite_sequence` 自增高水位、新表不向既有业务表引入 `NO ACTION` SQLite 外键）；
4. **灾难快照恢复（`--restore-db`）与保留备份图片保护**：SQLite 热备快照仅保存结构化库文件，需保证未删评场景下在多份数据库快照间往返恢复不误删受备份引用的 WebP 文件，主动删评物理删图后若恢复旧快照也能安全降级为 `404` 与前端占位提示而不触发 `500` 或发出缺图新评论。

## 考虑过的方案

- **方案 A（采纳）：两阶段「同源暂存上传 + JSON 发评原子绑定」+ Pillow WebP 重编码 + `db_constraint=False` 无损回滚模型 + 三向备份感知磁盘对账**
  - 图片先经 `POST /api/comments/images/`（`multipart/form-data`，CSRF 保护，独立上传限流命名空间前置拦截）在 SQLite 事务外由 Pillow 严格按 `JPEG`/`PNG`/`WEBP` 解码、剥离全部元数据、限制最长边 `2048px` 并重编码为随机文件名 `<32hex>.webp`，经目录描述符 `dir_fd` + `os.O_NOFOLLOW` 原子写入 `COMMENT_IMAGES_ROOT`（默认 `/var/lib/wangjinghong/comment-images`），再以短 `BEGIN IMMEDIATE` 写事务登记未绑定暂存行并返回高熵 `uploadToken`（2 小时有效，单登录成员未绑定暂存上限 12 张 FIFO 淘汰）；
  - 未绑定的暂存图片访问 `GET /api/comments/images/<filename>` 一律返回 `404`（`no-store`），彻底杜绝免费图床滥用；发表评论 `POST /api/notes/<slug>/comments/` 携带可选 `imageTokens`（`0..4`）在同一写事务内复核暂存有效性、归属与磁盘物理文件存在性并原子绑定 `comment_id`；
  - 已绑定图片读取返回 `200`/`304` `image/webp` + `Cache-Control: private, max-age=3600` + `ETag` + `X-Content-Type-Options: nosniff` + `Content-Security-Policy: default-src 'none'; sandbox`（浏览器私有缓存复用，共享 CDN 不跨用户缓存，删评后立即对全网返回 `404`）；
  - `comments_comment` 保留既有非空 `CHECK` 约束，新增 `body_is_placeholder`（`default=False, db_default=False`），纯图评论存 `body="[图片]"` + `body_is_placeholder=True`（线格式同时输出 `"body": "[图片]"` 与 `"bodyIsPlaceholder": true`，兼容旧静态前端、新静态前端与纯代码回退至旧版后端），迁移 `0003_comment_images` 显式保护 `sqlite_sequence` 高水位；`CommentImage` 指向 `Comment` 与 `User` 的外键全部设置 `db_constraint=False`。
- **方案 B（放弃）：将发评接口整体改为单次 `multipart/form-data` 提交，或把压缩图片直接存入 SQLite `BLOB`**
  - 单次 `multipart` 发评无法在用户输入文字期间并行预上传、单张图超限时会导致整条评论重传，且破坏既有 JSON 发评契约与新旧前后端平滑兼容；
  - SQLite `BLOB` 存储图片会使 `db.sqlite3` 与每次发布的在线热备快照迅速膨胀数倍，放大备份 I/O 与锁竞争。

## 决策

1. **存储隔离、重编码规格与跨进程上传锁**：
   - `COMMENT_IMAGES_ROOT` 默认取 `Path(SQLITE_PATH).parent / "comment-images"`（支持 `COMMENT_IMAGES_PATH` 覆盖，由 `site/deploy/fs_safe.py` 与 `runtime.py` 强制锚定于 `var_dir` 内并与 `backups/`、`cache/`、`mail/`、`SQLITE_PATH` 严格互斥，权限 `0o750`）；`runtime.py` 同时注入 `SQLITE_BACKUPS_PATH=<var_dir>/backups`；
   - 仅接受单张 `<= 5 MiB`（请求总长 `<= 6 MiB`，源站 Nginx `location = /api/comments/images/` 精确放宽 `client_max_body_size 6m;`，其余 `/api/` 维持 `64k`）、单边 `<= 8192px`、总像素 `<= 25,000,000` 的静态 `JPEG`/`PNG`/`WEBP`；经 `ImageOps.exif_transpose` 后拷贝纯像素至全新画布，最长边超 `2048px` 时 `LANCZOS` 等比缩放，统一编码为 `WEBP`（`quality=82, method=4`）；
   - 上传进程在 `<COMMENT_IMAGES_ROOT>/.upload.lock` 持有共享锁 `fcntl.LOCK_SH` 覆盖「临时文件落盘 → SQLite 短事务提交」，磁盘反向孤儿扫描持有排他锁 `fcntl.LOCK_EX`，并用 `transaction.on_commit` 精确标记事务提交成功后再解除补偿回删条件，杜绝落盘入库窗口竞态与提交后回调误删新文件。
2. **暂存身份边界与纯文本页零额外查询**：
   - 已登录成员上传的暂存凭据绑定 `uploader_id`，仅本人可绑定；未登录访客上传的暂存凭据（`uploader_id IS NULL`）支持访客态直接发表，也支持在同一会话内遇到 `409 author_state_changed` 登录升级为成员后无缝复用原 `uploadToken` 发表而无需重传；
   - 列表与回复接口通过 `Exists(CommentImage.objects.filter(comment_id=OuterRef("pk")))` 注解按需触发 `load_images_by_comment_ids`：纯文本评论页保持既有 `1` / `2` 次业务查询预算零增长，含图评论页无论多少条根评与回复带图仅增加 `1` 次批量查询。
3. **主动删评即时清理、保留备份保护与三向对账（`cleanup_comment_images`）**：
   - 用户或后台管理员主动删除已发表评论时，Django ORM 级联删除 `CommentImage` 并经 `transaction.on_commit(..., robust=True)` 立即物理删除磁盘 `.webp` 文件（`409` 删除确认拦截或事务回滚绝不删图）；
   - 自动暂存过期、成员 12 张 FIFO 淘汰及 `manage.py cleanup_comment_images` 磁盘孤儿扫描在物理删除文件前均只读检查 `SQLITE_BACKUPS_ROOT` 中受保留备份快照的引用集合加以保护，保障未主动删评场景下跨快照 `--restore-db` 往返恢复图片零丢失；主动删评后再执行 `--restore-db` 时，后端对缺失文件安全返回 `404`（并在发评绑定时拒绝缺文件暂存行），前端卡片原地降级展示「图片已失效」占位块。
4. **能力协商与共享无障碍灯箱**：
   - `GET /api/notes/<slug>/comments/` 暴露 `imagesEnabled`（支持 `COMMENT_IMAGES_ENABLED` 与 `/opt/wangjinghong/shared/.comment-images-disabled` 热熔断），`GET /api/me/` 暴露 `guestCommentImagesAllowed`；能力关闭或运行期回退时，发表框对已有附件草稿展示显式提示与「移除全部图片」入口，绝不静默丢图或向旧后端误发未知字段；
   - 抽出共享 `.note-zoom` 灯箱组件 `ImageLightbox` 供博客正文与全站评论区共用，在 `document` 捕获阶段拦截 `Escape` 防止误关下层楼中楼弹层，并在根评论删除终态自动关闭灯箱后先解除 `inert` 再回退聚焦至面板关闭按钮。

## 站主判断

- 评论区支持配图旨在方便读者在技术文章与创作作品下直接粘贴截图或照片交流，交互保持克制直观（按钮选择、粘贴截图、拖拽上传三合一，缩略图清晰可控，纯文本页面零视觉噪音），并沿用全站自托管、零第三方图床依赖与隐私最小化原则。

## 外部意见

- 跨厂商方案评审（2026-12-17）：建议在 SQLite 表重建迁移中显式恢复 `sqlite_sequence` 自增高水位、用 `body_is_placeholder` 结合线格式 `"body": "[图片]"` 消除用户手输 `"[图片]"` 歧义与旧前端空白卡片、通过 `Exists` 注解消除纯文本页额外 SQL 查询、用 `.upload.lock` 读写锁与 `SQLITE_BACKUPS_ROOT` 引用扫描闭合并发落盘及嵌套 `SQLITE_PATH` 下的 `--restore-db` 往返保护，并在 `remote_server.py` 对包含 `comments/image_storage.py` 的版本实施源站 Nginx 图片 `location` AST 预检。上述建议均已采纳并纳入自动化回归门禁。

## 后果与运维入口

- 首次将包含评论图片能力的后端版本发布至源站前，须先将 [`site/deploy/nginx-wangjinghong.conf`](../../site/deploy/nginx-wangjinghong.conf) 中的 `location = /api/comments/images/`（`client_max_body_size 6m;`）与 `location ^~ /api/comments/images/` 同步至 `/etc/nginx/snippets/wangjinghong-api.conf` 并执行 `nginx -t && systemctl reload nginx`（`remote_server.py` 发布前置预检会自动校验源站 `nginx -T` 生效状态，未同步则 fail-closed 拦截）；在源站后端升级前，已发布的静态前端通过 `imagesEnabled` 能力协商自动维持纯文本评论零报错；
- 紧急熔断评论发图可在源站创建 `/opt/wangjinghong/shared/.comment-images-disabled`（无需重启 Gunicorn），单独关闭未登录访客发图可在 `/etc/wangjinghong/server.env` 设置 `ALLOW_GUEST_COMMENT_IMAGES=false`；
- 日常巡检或 `--restore-db` 灾难恢复后，可按 `www-data` 身份运行 `manage.py cleanup_comment_images --json`（必要时附加 `--prune-missing-records`）完成数据库、保留备份与磁盘 WebP 目录的三向对账。
