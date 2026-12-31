import { useEffect } from "react";
import { Link } from "react-router";
import { PageTransition } from "../components/PageTransition";
import "./Workshop.css";

interface WorkshopItem {
  id: string;
  tag: string;
  title: string;
  subtitle: string;
  description: string;
  highlights: readonly string[];
  to: string;
  actionLabel: string;
}

const WORKSHOP_ITEMS: readonly WorkshopItem[] = [
  {
    id: "tokensig",
    tag: "FEISHU · CLI",
    title: "tokenSig · 飞书 AI Token 实时签名",
    subtitle: "只读汇聚多设备 AI 编程工具消耗，在飞书签名中实时呈现",
    description:
      "支持 Claude Code、Codex CLI、Antigravity、Gemini CLI、OpenCode 与 Cline/Roo 等主流工具的本地统计，多台电脑按上海时区统一聚合；邮箱验证登录即可生成专属短链，任意企业飞书租户 3 分钟自助接入。",
    highlights: ["多设备聚合", "纯只读回调", "自定义跳转域名"],
    to: "/workshop/tokensig",
    actionLabel: "进入配置工坊",
  },
  {
    id: "git-wrapped",
    tag: "GITHUB · RECAP",
    title: "GitHub 年度总结",
    subtitle: "输入 GitHub ID，生成 4 张不同风格的年度总结图片",
    description:
      "汇总全年贡献热力图、Commits / PRs / Issues 贡献量以及 Stars、排名与成就徽章，支持在线查看大图并下载任意一张高清 PNG。",
    highlights: ["全年热力图", "4 套视觉风格", "高清 PNG 导出"],
    to: "/workshop/git-wrapped",
    actionLabel: "进入工具",
  },
];

export default function Workshop() {
  useEffect(() => {
    document.title = "王景宏 · 数字工坊";
  }, []);

  return (
    <PageTransition testId="page-workshop">
      <main className="workshop-page">
        <div className="workshop-inner">
          <header className="workshop-hero">
            <span className="workshop-eyebrow">WORKSHOP</span>
            <h1 className="workshop-headline">数字工坊</h1>
          </header>

          <section className="workshop-grid" aria-label="工坊工具列表">
            {WORKSHOP_ITEMS.map((item) => (
              <Link
                key={item.id}
                to={item.to}
                className="workshop-card"
                data-testid={`workshop-card-${item.id}`}
              >
                <div className="workshop-card-top">
                  <span className="workshop-card-tag">{item.tag}</span>
                  <span className="workshop-card-status">在线可用</span>
                </div>
                <h2 className="workshop-card-title">{item.title}</h2>
                <p className="workshop-card-subtitle">{item.subtitle}</p>
                <p className="workshop-card-desc">{item.description}</p>
                <ul className="workshop-card-pills" aria-label="核心特性">
                  {item.highlights.map((hl) => (
                    <li key={hl} className="workshop-card-pill">
                      {hl}
                    </li>
                  ))}
                </ul>
                <span className="workshop-card-cta">
                  {item.actionLabel}
                  <span className="workshop-card-arrow" aria-hidden="true">
                    →
                  </span>
                </span>
              </Link>
            ))}
          </section>
        </div>
      </main>
    </PageTransition>
  );
}
