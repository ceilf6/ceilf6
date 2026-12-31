import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate, useParams } from "react-router";
import { NoteComments } from "../components/NoteComments";
import { PageTransition } from "../components/PageTransition";
import { useToast } from "../components/ToastProvider";
import {
  claimExclusiveAudio,
  formatAudioTime,
  isIgnorablePlayError,
  releaseExclusiveAudio,
} from "../components/creation/exclusiveAudio";
import {
  findActiveLyricIndex,
  type CreationStage,
} from "../data/creationWorks";
import { getCreationWorkDetailBySlug } from "../data/creationWorksDetail";
import "./CreationWork.css";

const AUDIO_LOAD_ERROR_TEXT = "音频加载失败，请稍后重试";

const CN_STAGE_COUNT_LABELS: Readonly<Record<number, string>> = {
  2: "两轮",
  3: "三轮",
  4: "四轮",
  5: "五轮",
  6: "六轮",
  7: "七轮",
  8: "八轮",
  9: "九轮",
  10: "十轮",
};

function formatStagesHeading(stageCount: number): string {
  if (stageCount <= 1) return "听感记录与创作历程";
  const prefix = CN_STAGE_COUNT_LABELS[stageCount] ?? `${stageCount} 轮`;
  return `${prefix}听感演进与创作历程`;
}

export default function CreationWork() {
  const { slug } = useParams();
  const work = getCreationWorkDetailBySlug(slug);
  const { showToast } = useToast();

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const loadedStageIdRef = useRef<string | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const errorNotifiedRef = useRef(false);
  const lyricsListRef = useRef<HTMLOListElement | null>(null);
  const lyricItemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  const [activeStageId, setActiveStageId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [loadedDuration, setLoadedDuration] = useState<number | null>(null);

  useEffect(() => {
    if (work) {
      document.title = `王景宏 · 研究创作 · ${work.title}`;
    }
  }, [work]);

  useEffect(() => {
    const audioEl = audioRef.current;
    return () => {
      releaseExclusiveAudio(audioEl);
    };
  }, []);

  // 切换不同作品 slug 时重置播放器状态
  useEffect(() => {
    const audioEl = audioRef.current;
    if (audioEl) {
      releaseExclusiveAudio(audioEl);
      audioEl.removeAttribute("src");
    }
    loadedStageIdRef.current = null;
    pendingSeekRef.current = null;
    errorNotifiedRef.current = false;
    setActiveStageId(null);
    setIsPlaying(false);
    setCurrentTime(0);
    setLoadedDuration(null);
  }, [work?.slug]);

  const notifyAudioLoadErrorOnce = useCallback(() => {
    setIsPlaying(false);
    if (errorNotifiedRef.current) return;
    errorNotifiedRef.current = true;
    showToast({ tone: "error", text: AUDIO_LOAD_ERROR_TEXT });
  }, [showToast]);

  const startStagePlayback = useCallback(
    (stage: CreationStage, seekTimeSec?: number) => {
      const audio = audioRef.current;
      if (!audio) return;

      errorNotifiedRef.current = false;
      const switchingStage =
        loadedStageIdRef.current !== stage.id || !audio.getAttribute("src");
      if (switchingStage) {
        loadedStageIdRef.current = stage.id;
        setActiveStageId(stage.id);
        setLoadedDuration(null);
        audio.src = stage.audioSrc;
      } else {
        setActiveStageId(stage.id);
      }

      if (typeof seekTimeSec === "number" && Number.isFinite(seekTimeSec)) {
        const clamped = Math.max(0, Math.min(stage.durationSec, seekTimeSec));
        pendingSeekRef.current = switchingStage ? clamped : null;
        try {
          audio.currentTime = clamped;
        } catch {
          pendingSeekRef.current = clamped;
        }
        setCurrentTime(clamped);
      } else if (switchingStage) {
        pendingSeekRef.current = null;
        setCurrentTime(0);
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
    [notifyAudioLoadErrorOnce],
  );

  const handleToggleStage = useCallback(
    (stage: CreationStage) => {
      const audio = audioRef.current;
      if (!audio) return;

      if (loadedStageIdRef.current === stage.id && isPlaying) {
        audio.pause();
        setIsPlaying(false);
        return;
      }
      startStagePlayback(stage);
    },
    [isPlaying, startStagePlayback],
  );

  const handleSeekStage = useCallback(
    (stage: CreationStage, nextSec: number) => {
      const audio = audioRef.current;
      if (!audio || !Number.isFinite(nextSec)) return;

      if (loadedStageIdRef.current !== stage.id || !audio.getAttribute("src")) {
        startStagePlayback(stage, nextSec);
        return;
      }
      const maxDur =
        loadedDuration && loadedDuration > 0 ? loadedDuration : stage.durationSec;
      const clamped = Math.max(0, Math.min(maxDur, nextSec));
      try {
        audio.currentTime = clamped;
      } catch {
        // ignore pre-metadata seek exception
      }
      setCurrentTime(clamped);
    },
    [loadedDuration, startStagePlayback],
  );

  const isFinalActive = work !== undefined && activeStageId === work.finalStageId;
  const activeLyricIdx =
    work && isFinalActive ? findActiveLyricIndex(work.lyrics, currentTime) : -1;

  // 定稿歌词容器内部平滑滚动跟随当前高亮句（不影响整页 window 滚动条）
  useEffect(() => {
    if (activeLyricIdx < 0) return;
    const container = lyricsListRef.current;
    const activeBtn = lyricItemRefs.current.get(activeLyricIdx);
    if (
      !container ||
      !activeBtn ||
      container.clientHeight <= 0 ||
      typeof container.scrollTo !== "function"
    ) {
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const activeRect = activeBtn.getBoundingClientRect();
    const relativeTop = activeRect.top - containerRect.top + container.scrollTop;
    const targetTop =
      relativeTop - container.clientHeight / 2 + activeBtn.clientHeight / 2;
    const prefersReduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: prefersReduced ? "auto" : "smooth",
    });
  }, [activeLyricIdx]);

  if (!work) {
    return <Navigate to="/creation" replace />;
  }

  const finalStage = work.finalStage;
  const isFinalPlaying = isFinalActive && isPlaying;
  const finalMaxDuration =
    isFinalActive && loadedDuration && loadedDuration > 0
      ? loadedDuration
      : finalStage.durationSec;
  const finalDisplayTime = isFinalActive
    ? Math.min(currentTime, finalMaxDuration)
    : 0;

  return (
    <PageTransition testId="page-creation-work">
      <main className="creation-work-page">
        <div className="creation-work-inner">
          <nav className="creation-work-topbar" aria-label="返回研究创作">
            <Link to="/creation" className="creation-work-back">
              ← 研究创作
            </Link>
            <time className="creation-work-date" dateTime={work.createdAt}>
              {work.createdAt}
            </time>
          </nav>

          <section
            className={`creation-work-hero${isFinalPlaying ? " is-playing" : ""}`}
            aria-labelledby="creation-work-title"
          >
            <div className="creation-work-cover-shell">
              <div className="creation-work-disc-ring" aria-hidden="true" />
              <img
                className="creation-work-cover"
                src={work.coverSrc}
                alt={work.coverAlt}
                width={220}
                height={220}
                decoding="async"
              />
            </div>

            <div className="creation-work-hero-main">
              <span className="creation-work-eyebrow">{work.tag}</span>
              <h1 id="creation-work-title" className="creation-work-title">
                {work.title}
              </h1>
              <p className="creation-work-summary">{work.summary}</p>

              <ul className="creation-work-pills" aria-label="单曲特征">
                {work.highlights.map((hl) => (
                  <li key={hl} className="creation-work-pill">
                    {hl}
                  </li>
                ))}
              </ul>

              <div
                className="creation-hero-player"
                data-testid="creation-hero-player"
              >
                <div className="creation-hero-controls">
                  <button
                    type="button"
                    className={`creation-primary-play-btn${isFinalPlaying ? " is-playing" : ""}`}
                    data-testid="creation-hero-play-btn"
                    aria-label={
                      isFinalPlaying
                        ? `暂停定稿 ${work.title}`
                        : `播放定稿 ${work.title}`
                    }
                    aria-pressed={isFinalPlaying}
                    onClick={() => handleToggleStage(finalStage)}
                  >
                    <span className="creation-play-svg" aria-hidden="true">
                      {isFinalPlaying ? (
                        <svg viewBox="0 0 16 16" width="15" height="15">
                          <rect x="3.5" y="2.5" width="3.2" height="11" rx="1" fill="currentColor" />
                          <rect x="9.3" y="2.5" width="3.2" height="11" rx="1" fill="currentColor" />
                        </svg>
                      ) : (
                        <svg viewBox="0 0 16 16" width="15" height="15">
                          <path d="M4.2 2.6L13.2 8L4.2 13.4V2.6Z" fill="currentColor" />
                        </svg>
                      )}
                    </span>
                    <span>{isFinalPlaying ? "暂停定稿" : "播放定稿"}</span>
                  </button>

                  <a
                    href={work.neteaseUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="creation-netease-link"
                  >
                    网易云音乐无损收听
                    <span aria-hidden="true">↗</span>
                  </a>
                </div>

                <div className="creation-seek-row">
                  <span className="creation-time-text">
                    {formatAudioTime(finalDisplayTime)}
                  </span>
                  <input
                    type="range"
                    className="creation-audio-range"
                    data-testid="creation-hero-seek"
                    aria-label={`${work.title} 定稿播放进度`}
                    min={0}
                    max={finalMaxDuration}
                    step={0.1}
                    value={finalDisplayTime}
                    onChange={(event) =>
                      handleSeekStage(finalStage, Number(event.target.value))
                    }
                  />
                  <span className="creation-time-text">
                    {formatAudioTime(finalMaxDuration)}
                  </span>
                </div>
              </div>
            </div>
          </section>

          {work.lyrics.length > 0 ? (
            <section
              className="creation-lyrics-section"
              aria-labelledby="creation-lyrics-heading"
            >
              <div className="creation-section-head">
                <h2
                  id="creation-lyrics-heading"
                  className="creation-section-title"
                >
                  双语时间轴歌词
                </h2>
                <span className="creation-section-hint">
                  点击任意歌词句可直接跳至对应段落试听
                </span>
              </div>

              <ol
                ref={lyricsListRef}
                className="creation-lyrics-list"
                data-testid="creation-lyrics-list"
              >
                {work.lyrics.map((line, idx) => {
                  const isLineActive = idx === activeLyricIdx;
                  const primaryText = work.lyricLang === "zh" ? line.zh : line.en;
                  const secondaryText = work.lyricLang === "zh" ? line.en : line.zh;
                  return (
                    <li key={`${line.timeSec}-${idx}`} className="creation-lyric-item">
                      <button
                        ref={(el) => {
                          if (el) {
                            lyricItemRefs.current.set(idx, el);
                          } else {
                            lyricItemRefs.current.delete(idx);
                          }
                        }}
                        type="button"
                        className={`creation-lyric-btn${isLineActive ? " is-active" : ""}`}
                        data-testid={`creation-lyric-${idx}`}
                        aria-current={isLineActive ? "true" : undefined}
                        onClick={() => startStagePlayback(finalStage, line.timeSec)}
                      >
                        <span className="creation-lyric-time">
                          {formatAudioTime(line.timeSec)}
                        </span>
                        <span className="creation-lyric-lines">
                          <span className="creation-lyric-en">{primaryText}</span>
                          <span className="creation-lyric-zh">{secondaryText}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </section>
          ) : null}

          <section
            className="creation-stages-section"
            aria-labelledby="creation-stages-heading"
          >
            <div className="creation-section-head">
              <h2
                id="creation-stages-heading"
                className="creation-section-title"
              >
                {formatStagesHeading(work.stages.length)}
              </h2>
              {work.stages.length > 1 ? (
                <span className="creation-section-hint">
                  点击任一版本试听对比（自动互斥切歌）
                </span>
              ) : null}
            </div>

            <ol className="creation-stages-list">
              {work.stages.map((stage) => {
                const isStageActive = activeStageId === stage.id;
                const isStagePlaying = isStageActive && isPlaying;
                const stageMaxDur =
                  isStageActive && loadedDuration && loadedDuration > 0
                    ? loadedDuration
                    : stage.durationSec;
                const stageDisplaySec = isStageActive
                  ? Math.min(currentTime, stageMaxDur)
                  : 0;

                return (
                  <li
                    key={stage.id}
                    className={`creation-stage-card${stage.isFinal ? " is-final" : ""}${isStagePlaying ? " is-playing" : ""}`}
                    data-testid={`creation-stage-${stage.id}`}
                  >
                    <div className="creation-stage-top">
                      <div className="creation-stage-badges">
                        <span className="creation-stage-step">
                          {stage.stepLabel}
                        </span>
                        {stage.isFinal ? (
                          <span className="creation-stage-final-badge">
                            最终定稿
                          </span>
                        ) : null}
                      </div>
                      <span className="creation-stage-verdict">
                        {stage.verdict}
                      </span>
                    </div>

                    <div className="creation-stage-heading-row">
                      <h3 className="creation-stage-title">{stage.title}</h3>
                      <span className="creation-stage-meta">{stage.meta}</span>
                    </div>

                    <p className="creation-stage-story">{stage.story}</p>

                    <div className="creation-stage-player">
                      <button
                        type="button"
                        className={`creation-stage-play-btn${isStagePlaying ? " is-playing" : ""}`}
                        data-testid={`creation-stage-play-${stage.id}`}
                        aria-label={
                          isStagePlaying
                            ? `暂停 ${stage.title}`
                            : `播放 ${stage.title}`
                        }
                        aria-pressed={isStagePlaying}
                        onClick={() => handleToggleStage(stage)}
                      >
                        <span className="creation-play-svg" aria-hidden="true">
                          {isStagePlaying ? (
                            <svg viewBox="0 0 16 16" width="13" height="13">
                              <rect x="3.5" y="2.5" width="3.2" height="11" rx="1" fill="currentColor" />
                              <rect x="9.3" y="2.5" width="3.2" height="11" rx="1" fill="currentColor" />
                            </svg>
                          ) : (
                            <svg viewBox="0 0 16 16" width="13" height="13">
                              <path d="M4.2 2.6L13.2 8L4.2 13.4V2.6Z" fill="currentColor" />
                            </svg>
                          )}
                        </span>
                        <span>{isStagePlaying ? "暂停" : "试听此版"}</span>
                      </button>

                      <div className="creation-seek-row creation-seek-row--compact">
                        <span className="creation-time-text">
                          {formatAudioTime(stageDisplaySec)}
                        </span>
                        <input
                          type="range"
                          className="creation-audio-range"
                          data-testid={`creation-stage-seek-${stage.id}`}
                          aria-label={`${stage.title} 播放进度`}
                          min={0}
                          max={stageMaxDur}
                          step={0.1}
                          value={stageDisplaySec}
                          onChange={(event) =>
                            handleSeekStage(stage, Number(event.target.value))
                          }
                        />
                        <span className="creation-time-text">
                          {formatAudioTime(stageMaxDur)}
                        </span>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          </section>

          <audio
            ref={audioRef}
            preload="none"
            data-testid="creation-work-audio"
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onLoadedMetadata={(event) => {
              const audioEl = event.currentTarget;
              const dur = audioEl.duration;
              if (Number.isFinite(dur) && dur > 0) {
                setLoadedDuration(dur);
              }
              if (pendingSeekRef.current !== null) {
                const target =
                  Number.isFinite(dur) && dur > 0
                    ? Math.max(0, Math.min(dur, pendingSeekRef.current))
                    : pendingSeekRef.current;
                pendingSeekRef.current = null;
                try {
                  audioEl.currentTime = target;
                  setCurrentTime(target);
                } catch {
                  // ignore
                }
              }
            }}
            onTimeUpdate={(event) => {
              setCurrentTime(event.currentTarget.currentTime);
            }}
            onEnded={() => {
              setIsPlaying(false);
              setCurrentTime(0);
            }}
            onError={() => {
              if (!loadedStageIdRef.current) return;
              notifyAudioLoadErrorOnce();
            }}
          />

          <div className="creation-work-comments">
            <NoteComments
              slug={work.commentSlug}
              returnPath={`/creation/${work.slug}`}
              composerPlaceholder="写下你对这首作品的想法…"
            />
          </div>
        </div>
      </main>
    </PageTransition>
  );
}
