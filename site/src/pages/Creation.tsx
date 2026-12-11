import { useEffect } from "react";
import { Link } from "react-router";
import { PageTransition } from "../components/PageTransition";
import "./Creation.css";

interface CreationEntry {
  id: string;
  tag: string;
  status: string;
  title: string;
  subtitle: string;
  description: string;
  highlights: readonly string[];
  to: string;
  actionLabel: string;
}

const CREATION_ENTRIES: readonly CreationEntry[] = [
  {
    id: "online",
    tag: "LIVE · AGENT SYNC",
    status: "实时进展",
    title: "实时同步 · AI 研究会话终端",
    subtitle: "同步展示课题研究会话的完整推理历史、工具调用与后台实验进度",
    description:
      "本机守护进程以纯只读零干扰方式增量采集研究工作区的 AI 编程会话（支持 Antigravity CLI，并兼容多会话并行扩展），支持从最新步骤一路回翻至开篇上下文、查看实时运行中的后台评测任务，并提供可选授权码与专属账号访问保护；已结束会话亦永久归档留存。",
    highlights: ["纯只读零干扰采集", "全历史无断层回翻", "后台任务实时抽屉", "可选授权码与专属账号"],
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
            <p className="creation-subtitle">
              课题探索、实验设计与人机协同研究记录，让导师与合作者随时同步完整上下文与实时进展
            </p>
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
                <p className="creation-card-subtitle">{item.subtitle}</p>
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
