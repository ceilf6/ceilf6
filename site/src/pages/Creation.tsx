import { useEffect } from "react";
import { Link } from "react-router";
import { PageTransition } from "../components/PageTransition";
import "./Creation.css";

interface CreationEntry {
  id: string;
  tag: string;
  status: string;
  title: string;
  description: string;
  highlights: readonly string[];
  to: string;
  actionLabel: string;
}

const CREATION_ENTRIES: readonly CreationEntry[] = [
  {
    id: "online",
    tag: "LIVE · SYNC",
    status: "实时进展",
    title: "实时同步 · 在线会话",
    description:
      "本机只读增量同步正在进行的 AI 会话、核心对话与后台任务，支持按需展开完整轨迹、可选授权访问与历史归档留存。",
    highlights: ["只读零干扰", "全历史回翻", "后台任务抽屉", "可选授权保护"],
    to: "/creation/online",
    actionLabel: "查看实时进展",
  },
];

export default function Creation() {
  useEffect(() => {
    document.title = "王景宏 · 研究创作";
  }, []);

  return (
    <PageTransition testId="page-creation">
      <main className="creation-page">
        <div className="creation-inner">
          <header className="creation-hero">
            <span className="creation-eyebrow">RESEARCH &amp; CREATION</span>
            <h1 className="creation-headline">研究创作</h1>
          </header>

          <section className="creation-grid" aria-label="研究创作入口列表">
            {CREATION_ENTRIES.map((item) => (
              <Link
                key={item.id}
                to={item.to}
                className="creation-card"
                data-testid={`creation-card-${item.id}`}
              >
                <div className="creation-card-top">
                  <span className="creation-card-tag">{item.tag}</span>
                  <span className="creation-card-status">
                    <span className="creation-card-dot" aria-hidden="true" />
                    {item.status}
                  </span>
                </div>
                <h2 className="creation-card-title">{item.title}</h2>
                <p className="creation-card-desc">{item.description}</p>
                <ul className="creation-card-pills" aria-label="核心特性">
                  {item.highlights.map((hl) => (
                    <li key={hl} className="creation-card-pill">
                      {hl}
                    </li>
                  ))}
                </ul>
                <span className="creation-card-cta">
                  {item.actionLabel}
                  <span className="creation-card-arrow" aria-hidden="true">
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
