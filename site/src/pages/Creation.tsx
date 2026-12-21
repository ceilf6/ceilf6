import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { PageTransition } from "../components/PageTransition";
import { useToast } from "../components/ToastProvider";
import {
  claimExclusiveAudio,
  formatAudioTime,
  isIgnorablePlayError,
  releaseExclusiveAudio,
} from "../components/creation/exclusiveAudio";
import { CREATION_WORKS, type CreationWork } from "../data/creationWorks";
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
  {
    id: "harness-study",
    tag: "EMPIRICAL · ATLAS",
    status: "阶段看板",
    title: "阶段数据 · 实验可视化看板",
    description:
      "按日期持续沉淀阶段性实验数据、交互式对比图表、核心现象结论与后续候选研究方向，与对应实时会话共享同一访问授权保护。",
    highlights: ["多指标交互图表", "消融与多维审计", "按日期持续追加", "同码双页互通"],
    to: "/creation/harness-study",
    actionLabel: "查看实验看板",
  },
  {
    id: "random",
    tag: "RANDOM · SPARK",
    status: "灵感盲盒",
    title: "随机灵感 · 音乐盲盒",
    description:
      "直连多路开放世界百科与文学诗句随机源的零预设灵感抽卡器，支持可选多维标签与自由词叠加，一键复制投入简单模式生成。",
    highlights: ["零预设不设限", "开放世界随机源", "可选与自由标签", "一键复制直投"],
    to: "/creation/random",
    actionLabel: "抽取随机灵感",
  },
];

const AUDIO_LOAD_ERROR_TEXT = "音频加载失败，请稍后重试";

export default function Creation() {
  const { showToast } = useToast();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const loadedSlugRef = useRef<string | null>(null);
  const errorNotifiedRef = useRef(false);

  const [activeWorkSlug, setActiveWorkSlug] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);

  useEffect(() => {
    document.title = "王景宏 · 研究创作";
  }, []);

  useEffect(() => {
    const audioEl = audioRef.current;
    return () => {
      releaseExclusiveAudio(audioEl);
    };
  }, []);

  const notifyAudioLoadErrorOnce = useCallback(() => {
    setIsPlaying(false);
    if (errorNotifiedRef.current) return;
    errorNotifiedRef.current = true;
    showToast({ tone: "error", text: AUDIO_LOAD_ERROR_TEXT });
  }, [showToast]);

  const handleToggleWorkAudio = useCallback(
    (work: CreationWork) => {
      const audio = audioRef.current;
      if (!audio) return;

      const isSameWork = loadedSlugRef.current === work.slug;
      if (isSameWork && isPlaying) {
        audio.pause();
        setIsPlaying(false);
        return;
      }

      errorNotifiedRef.current = false;
      if (!isSameWork || !audio.getAttribute("src")) {
        loadedSlugRef.current = work.slug;
        setActiveWorkSlug(work.slug);
        setCurrentTime(0);
        audio.src = work.finalStage.audioSrc;
      } else {
        setActiveWorkSlug(work.slug);
      }

      claimExclusiveAudio(audio);
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch((err: unknown) => {
          if (isIgnorablePlayError(err)) return;
          notifyAudioLoadErrorOnce();
        });
      }
    },
    [isPlaying, notifyAudioLoadErrorOnce],
  );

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

            {CREATION_WORKS.map((work) => {
              const isThisActive = activeWorkSlug === work.slug;
              const isThisPlaying = isThisActive && isPlaying;
              const timeLabel = isThisActive
                ? `${formatAudioTime(currentTime)} / ${formatAudioTime(work.finalStage.durationSec)}`
                : formatAudioTime(work.finalStage.durationSec);

              return (
                <article
                  key={work.slug}
                  className={`creation-card creation-card--music${isThisPlaying ? " is-playing" : ""}`}
                  data-testid={`creation-card-${work.slug}`}
                >
                  <div className="creation-card-top">
                    <span className="creation-card-tag">{work.tag}</span>
                    <time
                      className="creation-card-date"
                      dateTime={work.createdAt}
                    >
                      {work.createdAt}
                    </time>
                  </div>

                  <div className="creation-card-music-body">
                    <div className="creation-card-cover-wrap" aria-hidden="true">
                      <img
                        className="creation-card-cover"
                        src={work.coverSrc}
                        alt=""
                        width={112}
                        height={112}
                        loading="lazy"
                        decoding="async"
                      />
                    </div>
                    <div className="creation-card-music-copy">
                      <h2 className="creation-card-title">
                        <Link
                          to={`/creation/${work.slug}`}
                          className="creation-card-main-link"
                        >
                          {work.title}
                        </Link>
                      </h2>
                      <p className="creation-card-desc">{work.summary}</p>
                      <ul className="creation-card-pills" aria-label="作品标签">
                        {work.highlights.map((hl) => (
                          <li key={hl} className="creation-card-pill">
                            {hl}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  <div className="creation-card-music-foot">
                    <button
                      type="button"
                      className={`creation-card-play-btn${isThisPlaying ? " is-playing" : ""}`}
                      data-testid={`creation-play-${work.slug}`}
                      aria-label={
                        isThisPlaying
                          ? `暂停 ${work.title}`
                          : `播放 ${work.title}`
                      }
                      aria-pressed={isThisPlaying}
                      onClick={() => handleToggleWorkAudio(work)}
                    >
                      <span className="creation-card-play-icon" aria-hidden="true">
                        {isThisPlaying ? (
                          <svg viewBox="0 0 16 16" width="14" height="14">
                            <rect x="3.5" y="2.5" width="3.2" height="11" rx="1" fill="currentColor" />
                            <rect x="9.3" y="2.5" width="3.2" height="11" rx="1" fill="currentColor" />
                          </svg>
                        ) : (
                          <svg viewBox="0 0 16 16" width="14" height="14">
                            <path d="M4.2 2.6L13.2 8L4.2 13.4V2.6Z" fill="currentColor" />
                          </svg>
                        )}
                      </span>
                      <span className="creation-card-play-text">
                        {isThisPlaying ? "暂停试听" : "试听单曲"}
                      </span>
                      <span className="creation-card-play-time">{timeLabel}</span>
                    </button>

                    <span className="creation-card-cta" aria-hidden="true">
                      查看创作历程
                      <span className="creation-card-arrow">→</span>
                    </span>
                  </div>
                </article>
              );
            })}
          </section>

          <audio
            ref={audioRef}
            preload="none"
            data-testid="creation-inline-audio"
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={() => {
              setIsPlaying(false);
              setCurrentTime(0);
            }}
            onTimeUpdate={(event) => {
              setCurrentTime(event.currentTarget.currentTime);
            }}
            onError={() => {
              if (!loadedSlugRef.current) return;
              notifyAudioLoadErrorOnce();
            }}
          />
        </div>
      </main>
    </PageTransition>
  );
}
