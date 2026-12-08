---
title: AI 使用随记
date: 2026-12-08
summary: 昨晚睡前挂起的任务第二天下班回来还在稳定 loop —— 顺便随手记录一下高强度烧钱实测下来的个人认为的最新模型排位、Agent Harness 体感。
---

> 时效性声明：此文章为本人在 2026 年 12 月 08 日当下的主观使用体感与个人观点。

![昨晚睡前挂起的任务已稳定运行 21 小时](/notes/ai-usage-notes/01-agent-loop-21h.webp)

今晚下班回到宿舍，打开电脑发现**昨晚睡前**发起的任务竟然还在稳定 loop，一口气跑了 21 个小时没断。

看着终端里还在有条不紊推进的分片判分，心里其实挺感慨的：一方面是对 Antigravity（agy）的通用 Harness 底座，以及我自己打磨的这套 Agent Harness 设计感到一点小自豪——比如跨模型异构方案评审的 [review-board](https://github.com/ceilf6/ceilf6-skills/tree/main/review-board) 和自动化代码守门员 [repo-guard](https://github.com/ceilf6/repo-guard)；另一方面，也是真的对 Gemini 很满意。

真没有收 Google 的钱，但以我这段时间烧了这么多钱的重度体验下来，我感觉现在是：

- **按产出质量排序**：`Claude > Gemini > GPT ≈ MiniMax M4 > Kimi`

> GPT 在防御性以及套餐额度削减这块真的无人可敌。

- **按性价比排序**：`DeepSeek >> ...`

不过有个很现实的问题：即便我已经配齐了美国家宽 IP 和对应时区，只要并发用得太猛，Anthropic（`A/`）照样一言不合就封我号。所以把稳定性、抗造程度和周边权益全算进去，综合来看 **Gemini 在我这里的地位在 2026 年 12 月 08 日是最高的**（当然还有一部分原因是订阅还顺带送了 Colab CU、YouTube 会员等等）。

![多账号额度监控看板](/notes/ai-usage-notes/02-cockpit-quotas.webp)

![路由熔断队列](/notes/ai-usage-notes/03-router-queue.webp) ![各家模型存活率与体感批注](/notes/ai-usage-notes/04-account-matrix.webp)

哦对，聊到模型质量，突然想起来之前在字节的时候，公司强制要求不能用外部模型、只能用内部 Trae 里的 Seed 模型写出来的代码：

![双重循环判对角线清零的名场面](/notes/ai-usage-notes/05-seed-loop.webp)

最后顺便推广一下今天随手挂在后台 vibe 出来的小工具 —— **[tokenSig](https://github.com/ceilf6/tokenSig)**（站内也搭了交互工作台：[数字工坊 · tokenSig](https://ceilf6.top/tokensig)），一个支持任意设备、任意飞书组织都能统计 AI 使用用量的飞书实时签名标签工具：

![tokenSig 飞书 AI Token 实时签名工作台](/notes/ai-usage-notes/06-tokensig-studio.webp)
