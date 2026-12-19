# `site/` 待办任务与方案清单（TODO）

记录当前已明确方案、暂缓实施的站点功能与工程演进任务。动手开发前请先核对关联 ADR 与仓库 [AGENTS.md](../AGENTS.md)。

---

## 1. tokenSig 动图图标库全量扩容与静态资源解耦

- **状态**：已完成（S1 源站独立目录 `/var/www/wangjinghong-icons/` + Nginx `/tokensig-icons/` + 后端 fail-closed 应用级隔离、S2a 前端 71 分组异步 `catalog.json` 工作台、S2b `site/public/tokensig-icons/` 95 个存量二进制迁出均已合入上线；站主后续补充主应用差集 `image_key` 增量上传运维口令见 [`site/deploy/README.md` 第 7 节](deploy/README.md)）
- **关联决策**：[ADR-0010 大型静态资源托管边界（ECS 独立目录 vs 对象存储桶）](../docs/adr/0010-large-static-assets-ecs-dir-vs-object-storage.md)

### 背景与现状

- 当前 `/workshop/tokensig` 仅收录 3 个分组共 95 张唯一图标（`本月热门` 21、`奥特曼专区` 3、`飞书表情` 72），约 `2.4 MB`，直接随 Git 仓库放在 `site/public/tokensig-icons/`，元数据硬编码在 `site/src/data/tokensigIcons.ts`。
- 完整公开动图目录包含 **71 个分组、1,443 项、去重后 1,397 张唯一图标**（涵盖蜡笔小新、Chiikawa、线条小狗、卡皮巴拉、黑神话：悟空、黄油小熊、loopy、猫猫虫咖波、完整飞书表情等），原始清单 JSON 约 `152 KB`（gzip 约 `30 KB`），图标文件总计约 `30–35 MB`。
- 飞书开放平台 `image_key` 按应用严格隔离：新增图标除供网页预览外，还必须通过 `/open-apis/im/v1/images` 上传至目标飞书自建应用，并增量写入源站 `/opt/wangjinghong/shared/tokensig-icon-map.json`（后端 `services.py` 已有 `stat` 缓存，1,397 条映射约 `140 KB`，运行时查询为 O(1) 内存字典查找）。

### 实施方案

1. **静态图标与 Git 仓库解耦（遵循 ADR-0010）**
   - 在源站 ECS 建立独立于前端发布目录的静态图标目录（如 `/var/www/wangjinghong-icons/`），包含所有图标文件与 `catalog.json`。
   - 在源站 Nginx 增量增加 `location ^~ /tokensig-icons/` 映射至该独立目录，配置 `Cache-Control: public, max-age=31536000, immutable`（`catalog.json` 可单独使用短缓存或带内容哈希文件名），前端常规发版不覆盖该目录；`site/public/tokensig-icons/` 仅保留最小兜底或迁出 Git，避免 35 MB 二进制撑大仓库与拖慢 CI。
   - 前端将图标基础前缀抽象为环境变量 `VITE_TOKENSIG_ICONS_BASE_URL`（默认 `/tokensig-icons`），未来迁移至阿里云 OSS / 火山 TOS + CDN 时只需同步目录并切换前缀，无需重构业务代码。

2. **离线增量同步与飞书限速上传脚本**
   - 编写可重复执行的离线脚本（仅本机/运维手动运行，不进入线上运行时路径）：
     - 拉取并校验全部 71 组 1,397 张唯一图标（按文件头识别 PNG/GIF 扩展名，跳过已存在文件），生成标准化分组清单 `catalog.json`（包含分组名、图标 key、扩展名与检索描述词）。
     - `rsync` 增量同步图标目录与 `catalog.json` 至源站 `/var/www/wangjinghong-icons/`。
     - 读取源站现有 `tokensig-icon-map.json`，仅对差集（约 1,302 张）调用飞书 `/open-apis/im/v1/images` 上传：采用低并发（并发 2）、固定间隔限速、遇到频控错误码自动指数退避重试，并每批次原子落盘支持断点续传（完整跑完约 4–5 分钟，传完后永久复用）。
     - 同步完成后将更新后的映射文件原子替换至 `/opt/wangjinghong/shared/tokensig-icon-map.json`（权限 `www-data` 可读），后端通过 `mtime/size` 自动热刷新缓存，无需重启进程。

3. **前端按需异步加载与分组交互升级**
   - 移除主入口 JS 包内的大体积全量图标硬编码列表，改为进入 `/workshop/tokensig` 页面后再异步拉取 `catalog.json`，并在失败时优雅降级到内置精简列表与重试提示。
   - 在 `TokenSigPreviewStudio` 中增加**分组选择栏**（默认激活「本月热门」），仅渲染当前选定分组的图标网格；输入关键词过滤时跨全部 71 组匹配分组名与图标描述（顺带为「本月热门」等纯编号条目补齐可检索中文关键词），避免一次性挂载 1,400+ 个 `<img>` 节点。
   - 同步补充 `TokenSig.test.tsx` 单测，覆盖异步清单加载、分组切换、跨组搜索与加载失败降级路径。

### 验收标准

- Git 仓库不新增几十 MB 静态图标二进制；主站首页 JS 入口包体积不增加。
- 源站 Nginx 对 `/tokensig-icons/*` 返回 `200` 且携带长缓存响应头；前端常规重新发版后图标目录保持完整不受影响。
- `/workshop/tokensig` 可切换全部 71 个分组、检索并选中「蜡笔小新」等新增动图，保存配置后在飞书个性签名与聊天预览卡片中均能正常展示对应动图。
