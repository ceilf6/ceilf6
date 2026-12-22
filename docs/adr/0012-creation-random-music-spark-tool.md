# ADR-0012：研究创作「随机灵感」（`/creation/random`）零硬编码开放世界抽卡架构与隐私边界

- **状态**：已采纳（持久化与领域去耦合扩展见 [ADR-0013](0013-creation-random-account-history-and-tag-pool.md)）
- **日期**：2026-12-21

## 背景

在原创音乐探索中，当创作者希望不做前置构思、直接抽取随机灵感投入音乐生成平台（如简单描述模式）时，面临两类常见问题：

1. **平台自带空框随机的“模式坍缩”**：大模型在缺少外部现实锚点时，会高频坍缩至“霓虹灯、午夜雨声、暗影回声”等训练语料峰值意象与同质化流行套路；
2. **本地硬编码词表/模板引擎的“人为设限”**：若在代码中预置固定数量的曲风口袋、配器词表、英文八股填空句式或题材审查白名单，短期内看似工整，长期却会把创作路径框窄、使音乐产出公式化。

因此，需要在 `/creation`（研究创作）栏目的「实时同步」（`/creation/online`）与「阶段数据」（`/creation/harness-study`）置顶入口之后、所有单曲作品列表之前，构建一个**零曲风硬编码、零题材设限**的「随机灵感」子页面 `/creation/random`。

## 考虑过的方案

- **方案 A（采纳）：纯开放世界原生态随机源直通 + 可选/自由标签极简拼装（零大模型密钥、零曲风词表）**
  - 代码中不内置任何曲风表、乐器池、BPM 区间、固定句式模板或题材白名单/敏感词审查表；
  - 首屏挂载零外部网络请求；用户点击抽卡时，使用浏览器密码学随机数 `crypto.getRandomValues` 洗牌直连多路公开 CORS 随机接口抽取真实世界百科与文学诗句切片，仅做纯技术文本清洗（空白控制字符转空格、剥离 HTML/其余控制字符/裸 URL/脚注、500 字符上限内自然句读或 Unicode 码点收束），把曲风与配器决策权 100% 留给生成模型自身；
  - 页面提供默认零勾选的可选多选快捷胶囊与无数量限制的自由自定义标签输入框。
- **方案 B（放弃）：前端硬编码声学口袋 + 三频配器词表 + 受控题材过滤**
  - 人为限制了流派、乐器与题材空间，违背站主“不硬编码、不设限”的创作原则，抽卡数十次后即暴露模板边界。
- **方案 C（放弃）：新增 Django 后端外部抓取代理接口**
  - 源站位于中国大陆，无法访问海外维基百科接口，而浏览器侧直连可自动适配访客本地网络（大陆直连秒开诗词/一言/PoetryDB，具备国际网络环境时额外命中中英文维基百科百万词条），且纯静态前端抽卡免除了 Gunicorn 出站阻塞与限流维护成本。

## 决策

1. **静态子路由、三端保留字与前后端同构埋点白名单**：
   - 规范路径定为 `/creation/random`，按需懒加载 `CreationRandom` 组件，并在 `App.tsx` 中置于动态作品路由 `/creation/:slug` 之前；
   - 将 `"random"` 同步加入 `site/src/data/creationWorks.ts`、`site/scripts/update-note-slugs.mjs` 与 `site/server/comments/slugs.py` 三处 `RESERVED_CREATION_SLUGS`（`{"online", "harness-study", "random"}`）；
   - 将 `"/creation/random"` 同步加入前后端 `STATIC_WHITELIST_PATHS`（`site/src/analytics/track.ts` 与 `site/server/analytics/paths.py`），大小写不敏感归一化为 `"/creation/random"`。
2. **首屏零第三方请求、开放世界五路随机源与大陆网络会话级自适应后置**：
   - 页面挂载与静态浏览期间**不向任何第三方域名发起请求**（与 [ADR-0007](0007-page-analytics-privacy-and-collection-boundaries.md) 隐私最小化一致）；
   - 仅当用户主动点击抽卡按钮时，才以 `credentials: "omit"`、`referrerPolicy: "no-referrer"` 按密码学洗牌顺序请求以下公开只读 JSON 随机接口：
     - `v1.jinrishici.com`（古典诗词，大陆直连可达）；
     - `v1.hitokoto.cn`（全开放句子库，大陆直连可达）；
     - `poetrydb.org`（世界诗歌库，大陆直连可达）；
     - `zh.wikipedia.org` / `en.wikipedia.org`（全领域百科随机词条摘要，国际网络/代理环境可达；单源超时 `1800ms`，任意网络、HTTP 非 2xx 或 JSON 解析失败时自动顺延至下一源并在当前会话内后置降权，`60s` 冷却期满或一旦正常响应即自动移出降权集恢复首选洗牌，绝不永久封禁）；
   - 出处与维基百科词条署名链接（CC BY-SA）在工作区静态辅助栏展示并随历史记录同步恢复，不强制注入剪贴板正文；
   - 当五路跨域名随机源同时不可达时，属于客户端离线或受限网络等持续性连通异常（而非单接口瞬态抖动），因此在工作区内保留持久可重试的 `CreationStatusBanner`（对齐 `AGENTS.md` 持久上下文状态保留内联规范），避免自动收起的 Toast 消失后丢失重试上下文。
3. **公共组件抽离复用**：
   - 抽离 `site/src/utils/clipboard.ts`（`copyText`，`finally` 无条件清空并移除回退 `<textarea>`），由 `/workshop/tokensig` 与 `/creation/random` 共用；
   - 抽离 `site/src/components/creation/CreationPageShell.tsx`（含独立 `CreationPageShell.css`），由 `/creation/online/:slug`、`/creation/harness-study` 与 `/creation/random` 三页共用。

## 站主判断

- 盲盒工具挂在 `/creation` 的「阶段数据」下方，后续每次发布新歌固定排在「随机灵感」下面；
- 提供「中文」「英文」「纯音乐」「欢快」等可选且可多选的标签按钮（也可以什么都不选直接随机）；
- **不应该硬编码、不应该设限**：采用纯开放世界原生态直通方案，不内置死板的曲风词表、八股模板或题材限制。

## 外部意见

- 跨厂商方案会审（`claude-opus-5-5` + `gpt-6.3-astra`）：补充了超多自定义标签与早期句号场景下的 `>= min(120, 原文码点数)` 正文保底截断契约、空白控制字符先转空格防跨行单词粘连、`Promise.race` 单源硬超时与整次取消信号隔离、抽卡途中切换标签/手动编辑/恢复历史的竞态保护、全量 `-btn` 选择器接入三主题 WCAG AA 门禁，以及混合大小写路径上报的防假阳性线上埋点核验方案。

## 后果与运维入口

- `/creation/random` 首期作为纯前端按需分包随 `main` 自动构建发布（后续账号维度无上限历史存储、持久自定义标签池与去音乐耦合标题在 [ADR-0013](0013-creation-random-account-history-and-tag-pool.md) 中扩展）；
- 静态路由白名单与保留字变更涉及 `site/server/`，合入后按标准流程执行 `DEPLOY_HOST=<ECS_HOST> bash site/deploy/publish-server.sh deploy` 同步动态后端。
