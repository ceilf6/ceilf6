import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useToast } from "../components/ToastProvider";
import { CreationStatusBanner } from "../components/creation/CreationAccessGate";
import { CreationPageShell } from "../components/creation/CreationPageShell";
import { isAbortLike } from "../data/comments";
import {
  PRESET_MOOD_TAGS,
  PRESET_VOCAL_TAGS,
  SUNO_SIMPLE_MAX_CHARS,
  addCustomInspirationTag,
  codePointLength,
  composeSunoSimplePrompt,
  composeVerbatimPrompt,
  createInspirationSessionState,
  drawOpenWorldInspiration,
  extractPromptBody,
  toggleInspirationTag,
  type InspirationSourceMeta,
} from "../data/randomInspiration";
import { copyText } from "../utils/clipboard";
import "./Creation.css";
import "./CreationRandom.css";

const MAX_HISTORY_ITEMS = 8;
const PRESET_TAG_SET: ReadonlySet<string> = new Set([
  ...PRESET_VOCAL_TAGS,
  ...PRESET_MOOD_TAGS,
]);

interface InspirationHistoryItem {
  readonly id: string;
  readonly sparkText: string;
  readonly sourceMeta: InspirationSourceMeta;
  readonly tagsSnapshot: readonly string[];
  readonly promptSnapshot: string;
}

interface RecomposeComputation {
  readonly preservedBody: string;
  readonly bodyUnchangedFromDisplayed: boolean;
  readonly nextComposed: string;
  readonly hadSep: boolean;
  readonly nextDisplayedBody: string;
}

function computeRecomposedPromptState(params: {
  readonly promptText: string;
  readonly lastAppliedTags: readonly string[];
  readonly lastAppliedHadSeparator: boolean;
  readonly prevDisplayedBody: string;
  readonly targetTags: readonly string[];
  readonly currentSparkText: string;
  readonly sparkIsVerbatim: boolean;
}): RecomposeComputation {
  const preservedBody = extractPromptBody(
    params.promptText,
    params.lastAppliedTags,
    {
      hadSeparator: params.lastAppliedHadSeparator,
      previousBody: params.prevDisplayedBody,
    },
  );
  const bodyUnchangedFromDisplayed =
    Boolean(preservedBody) && preservedBody === params.prevDisplayedBody;
  const useAutoBudgetFromSpark =
    bodyUnchangedFromDisplayed && !params.sparkIsVerbatim;
  const nextComposed = useAutoBudgetFromSpark
    ? composeSunoSimplePrompt(params.currentSparkText, params.targetTags)
    : composeVerbatimPrompt(preservedBody, params.targetTags);
  const effectiveSourceBody = useAutoBudgetFromSpark
    ? params.currentSparkText
    : preservedBody;
  const hadSep =
    params.targetTags.length > 0 && effectiveSourceBody.trim().length > 0;
  const nextDisplayedBody = extractPromptBody(nextComposed, params.targetTags, {
    hadSeparator: hadSep,
  });
  return {
    preservedBody,
    bodyUnchangedFromDisplayed,
    nextComposed,
    hadSep,
    nextDisplayedBody,
  };
}

export default function CreationRandom() {
  const { showToast, dismissToast } = useToast();

  const mountedRef = useRef(true);
  const drawSeqRef = useRef(0);
  const copySeqRef = useRef(0);
  const lastCopyToastIdRef = useRef<string | null>(null);
  const drawAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionRef = useRef(createInspirationSessionState());

  const [activeTags, setActiveTags] = useState<string[]>([]);
  const activeTagsRef = useRef<string[]>([]);
  activeTagsRef.current = activeTags;
  const [lastAppliedTags, setLastAppliedTags] = useState<string[]>([]);
  const lastAppliedTagsRef = useRef<string[]>([]);
  lastAppliedTagsRef.current = lastAppliedTags;
  const [lastAppliedHadSeparator, setLastAppliedHadSeparator] = useState(false);
  const lastAppliedHadSeparatorRef = useRef(false);
  lastAppliedHadSeparatorRef.current = lastAppliedHadSeparator;
  const [lastDisplayedBody, setLastDisplayedBody] = useState("");
  const lastDisplayedBodyRef = useRef("");
  lastDisplayedBodyRef.current = lastDisplayedBody;
  const [lastComposedPrompt, setLastComposedPrompt] = useState("");
  const lastComposedPromptRef = useRef("");
  lastComposedPromptRef.current = lastComposedPrompt;
  const [manualPrefixStripped, setManualPrefixStripped] = useState(false);
  const manualPrefixStrippedRef = useRef(false);
  manualPrefixStrippedRef.current = manualPrefixStripped;

  const [customTagInput, setCustomTagInput] = useState("");
  const [currentSparkText, setCurrentSparkText] = useState("");
  const [currentSourceMeta, setCurrentSourceMeta] =
    useState<InspirationSourceMeta | null>(null);
  const [promptText, setPromptText] = useState("");
  const [isManuallyEdited, setIsManuallyEdited] = useState(false);
  const [sparkIsVerbatim, setSparkIsVerbatim] = useState(false);

  const [drawing, setDrawing] = useState(false);
  const [hasDrawnOnce, setHasDrawnOnce] = useState(false);
  const [drawError, setDrawError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [history, setHistory] = useState<InspirationHistoryItem[]>([]);

  useEffect(() => {
    document.title = "王景宏 · 随机灵感";
  }, []);

  const cancelInFlightDraw = useCallback(() => {
    drawSeqRef.current += 1;
    drawAbortRef.current?.abort();
    drawAbortRef.current = null;
    setDrawing(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      drawSeqRef.current += 1;
      copySeqRef.current += 1;
      drawAbortRef.current?.abort();
      drawAbortRef.current = null;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const resetCopiedState = useCallback(() => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
  }, []);

  const applyNextTags = useCallback(
    (nextTags: string[]) => {
      activeTagsRef.current = nextTags;
      setActiveTags(nextTags);
      resetCopiedState();
      const isFreshTagOnClearedZeroTagPrompt =
        promptText.trim() === "" && lastAppliedTagsRef.current.length === 0;
      if (!isManuallyEdited || isFreshTagOnClearedZeroTagPrompt) {
        const baseSparkText = isFreshTagOnClearedZeroTagPrompt
          ? ""
          : currentSparkText;
        const baseVerbatim = isFreshTagOnClearedZeroTagPrompt
          ? false
          : sparkIsVerbatim;
        if (isFreshTagOnClearedZeroTagPrompt) {
          setCurrentSparkText("");
          setCurrentSourceMeta(null);
          setSparkIsVerbatim(false);
        }
        const applied = [...nextTags];
        const nextComposed = baseVerbatim
          ? composeVerbatimPrompt(baseSparkText, applied)
          : composeSunoSimplePrompt(baseSparkText, applied);
        const hadSep =
          applied.length > 0 && baseSparkText.trim().length > 0;
        const nextDisplayedBody = extractPromptBody(nextComposed, applied, {
          hadSeparator: hadSep,
        });
        lastAppliedTagsRef.current = applied;
        lastAppliedHadSeparatorRef.current = hadSep;
        lastDisplayedBodyRef.current = nextDisplayedBody;
        lastComposedPromptRef.current = nextComposed;
        manualPrefixStrippedRef.current = false;
        setLastAppliedTags(applied);
        setLastAppliedHadSeparator(hadSep);
        setLastDisplayedBody(nextDisplayedBody);
        setLastComposedPrompt(nextComposed);
        setManualPrefixStripped(false);
        setIsManuallyEdited(false);
        setPromptText(nextComposed);
      }
    },
    [
      currentSparkText,
      isManuallyEdited,
      promptText,
      resetCopiedState,
      sparkIsVerbatim,
    ],
  );

  const handleToggleTag = useCallback(
    (tag: string) => {
      applyNextTags(toggleInspirationTag(activeTagsRef.current, tag));
    },
    [applyNextTags],
  );

  const handleAddCustomTag = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const prev = activeTagsRef.current;
      const next = addCustomInspirationTag(prev, customTagInput);
      setCustomTagInput("");
      if (next.length === prev.length && next.every((t, i) => t === prev[i])) {
        return;
      }
      applyNextTags(next);
    },
    [applyNextTags, customTagInput],
  );

  const handleClearTags = useCallback(() => {
    applyNextTags([]);
  }, [applyNextTags]);

  const handleRecomposeWithTags = useCallback(() => {
    cancelInFlightDraw();
    setDrawError(null);
    const latestTags = [...activeTagsRef.current];
    const effectiveLastTags = manualPrefixStrippedRef.current
      ? []
      : lastAppliedTagsRef.current;
    const effectiveHadSep = manualPrefixStrippedRef.current
      ? false
      : lastAppliedHadSeparatorRef.current;
    const recomposed = computeRecomposedPromptState({
      promptText,
      lastAppliedTags: effectiveLastTags,
      lastAppliedHadSeparator: effectiveHadSep,
      prevDisplayedBody: lastDisplayedBodyRef.current,
      targetTags: latestTags,
      currentSparkText,
      sparkIsVerbatim,
    });

    lastAppliedTagsRef.current = latestTags;
    lastAppliedHadSeparatorRef.current = recomposed.hadSep;
    lastDisplayedBodyRef.current = recomposed.nextDisplayedBody;
    lastComposedPromptRef.current = recomposed.nextComposed;
    manualPrefixStrippedRef.current = false;
    setLastAppliedTags(latestTags);
    setLastAppliedHadSeparator(recomposed.hadSep);
    setLastDisplayedBody(recomposed.nextDisplayedBody);
    setLastComposedPrompt(recomposed.nextComposed);
    setManualPrefixStripped(false);

    if (!recomposed.bodyUnchangedFromDisplayed) {
      setCurrentSourceMeta(null);
      setCurrentSparkText(recomposed.preservedBody);
      setSparkIsVerbatim(Boolean(recomposed.preservedBody));
    }
    setIsManuallyEdited(false);
    resetCopiedState();
    setPromptText(recomposed.nextComposed);
  }, [
    cancelInFlightDraw,
    currentSparkText,
    promptText,
    resetCopiedState,
    sparkIsVerbatim,
  ]);

  const handleTextareaChange = useCallback(
    (nextValue: string) => {
      cancelInFlightDraw();
      setDrawError(null);
      resetCopiedState();
      setPromptText(nextValue);

      const trimmed = nextValue.trim();
      if (trimmed === "") {
        setIsManuallyEdited(
          Boolean(lastComposedPromptRef.current) ||
            activeTagsRef.current.length > 0 ||
            lastAppliedTagsRef.current.length > 0,
        );
        return;
      }

      if (
        lastComposedPromptRef.current &&
        trimmed === lastComposedPromptRef.current
      ) {
        manualPrefixStrippedRef.current = false;
        setManualPrefixStripped(false);
        const tagsUnchanged =
          activeTagsRef.current.length === lastAppliedTagsRef.current.length &&
          activeTagsRef.current.every(
            (t, idx) => t === lastAppliedTagsRef.current[idx],
          );
        setIsManuallyEdited(!tagsUnchanged);
        return;
      }

      setIsManuallyEdited(true);
      if (
        lastAppliedHadSeparatorRef.current &&
        lastDisplayedBodyRef.current &&
        trimmed === lastDisplayedBodyRef.current
      ) {
        manualPrefixStrippedRef.current = true;
        setManualPrefixStripped(true);
      }
    },
    [cancelInFlightDraw, resetCopiedState],
  );

  const handleDraw = useCallback(async () => {
    drawAbortRef.current?.abort();
    const seq = ++drawSeqRef.current;
    const controller = new AbortController();
    drawAbortRef.current = controller;

    setDrawing(true);
    setDrawError(null);
    resetCopiedState();

    try {
      const spark = await drawOpenWorldInspiration({
        signal: controller.signal,
        session: sessionRef.current,
      });
      if (
        !mountedRef.current ||
        seq !== drawSeqRef.current ||
        controller.signal.aborted
      ) {
        return;
      }

      const latestTags = [...activeTagsRef.current];
      const composed = composeSunoSimplePrompt(spark.text, latestTags);
      const hadSep = latestTags.length > 0 && spark.text.trim().length > 0;
      const displayedBody = extractPromptBody(composed, latestTags, {
        hadSeparator: hadSep,
      });

      resetCopiedState();
      lastAppliedTagsRef.current = latestTags;
      lastAppliedHadSeparatorRef.current = hadSep;
      lastDisplayedBodyRef.current = displayedBody;
      lastComposedPromptRef.current = composed;
      manualPrefixStrippedRef.current = false;
      setLastAppliedTags(latestTags);
      setLastAppliedHadSeparator(hadSep);
      setLastDisplayedBody(displayedBody);
      setLastComposedPrompt(composed);
      setManualPrefixStripped(false);
      setCurrentSparkText(spark.text);
      setSparkIsVerbatim(false);
      setCurrentSourceMeta(spark.sourceMeta);
      setPromptText(composed);
      setIsManuallyEdited(false);
      setHasDrawnOnce(true);
      setDrawError(null);

      setHistory((prev) => {
        const entry: InspirationHistoryItem = {
          id: spark.id,
          sparkText: spark.text,
          sourceMeta: spark.sourceMeta,
          tagsSnapshot: latestTags,
          promptSnapshot: composed,
        };
        return [
          entry,
          ...prev.filter(
            (item) =>
              item.id !== spark.id && item.promptSnapshot !== composed,
          ),
        ].slice(0, MAX_HISTORY_ITEMS);
      });
    } catch (err) {
      if (
        isAbortLike(err) ||
        !mountedRef.current ||
        seq !== drawSeqRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      setDrawError(
        err instanceof Error && err.message
          ? err.message
          : "当前无法连接开放世界随机源，请检查网络后重试。",
      );
    } finally {
      if (drawAbortRef.current === controller) {
        drawAbortRef.current = null;
      }
      if (mountedRef.current && seq === drawSeqRef.current) {
        setDrawing(false);
      }
    }
  }, [resetCopiedState]);

  const handleRestoreHistory = useCallback(
    (item: InspirationHistoryItem) => {
      cancelInFlightDraw();
      setDrawError(null);
      resetCopiedState();
      const restoredTags = [...item.tagsSnapshot];
      const hadSep =
        restoredTags.length > 0 && item.sparkText.trim().length > 0;
      const displayedBody = extractPromptBody(
        item.promptSnapshot,
        restoredTags,
        { hadSeparator: hadSep },
      );
      activeTagsRef.current = restoredTags;
      lastAppliedTagsRef.current = restoredTags;
      lastAppliedHadSeparatorRef.current = hadSep;
      lastDisplayedBodyRef.current = displayedBody;
      lastComposedPromptRef.current = item.promptSnapshot;
      manualPrefixStrippedRef.current = false;
      setActiveTags(restoredTags);
      setLastAppliedTags(restoredTags);
      setLastAppliedHadSeparator(hadSep);
      setLastDisplayedBody(displayedBody);
      setLastComposedPrompt(item.promptSnapshot);
      setManualPrefixStripped(false);
      setCurrentSparkText(item.sparkText);
      setSparkIsVerbatim(false);
      setCurrentSourceMeta(item.sourceMeta);
      setPromptText(item.promptSnapshot);
      setIsManuallyEdited(false);
      setHasDrawnOnce(true);
    },
    [cancelInFlightDraw, resetCopiedState],
  );

  const handleCopyPrompt = useCallback(async () => {
    const targetText = promptText.trim();
    if (!targetText) return;
    resetCopiedState();
    const copySeq = ++copySeqRef.current;
    const isStillCurrent = () =>
      mountedRef.current && copySeq === copySeqRef.current;
    const ok = await copyText(targetText, {
      shouldFallback: isStillCurrent,
    });
    if (!isStillCurrent()) return;

    if (lastCopyToastIdRef.current) {
      dismissToast(lastCopyToastIdRef.current);
      lastCopyToastIdRef.current = null;
    }

    if (ok) {
      setCopied(true);
      copyTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || copySeq !== copySeqRef.current) return;
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
      lastCopyToastIdRef.current =
        showToast({
          tone: "ok",
          text: "提示词已复制，可直接前往粘贴生成。",
        }) || null;
    } else {
      setCopied(false);
      lastCopyToastIdRef.current =
        showToast({
          tone: "error",
          text: "复制失败，请手动选中文本框内容复制。",
        }) || null;
    }
  }, [dismissToast, promptText, resetCopiedState, showToast]);

  const customTags = activeTags.filter((tag) => !PRESET_TAG_SET.has(tag));
  const tagsChangedSinceApply =
    activeTags.length !== lastAppliedTags.length ||
    activeTags.some((tag, idx) => tag !== lastAppliedTags[idx]);
  const effectiveAppliedTagsForRead = manualPrefixStripped
    ? []
    : lastAppliedTags;
  const effectiveHadSepForRead = manualPrefixStripped
    ? false
    : lastAppliedHadSeparator;
  const recomposePreview = isManuallyEdited
    ? computeRecomposedPromptState({
        promptText,
        lastAppliedTags: effectiveAppliedTagsForRead,
        lastAppliedHadSeparator: effectiveHadSepForRead,
        prevDisplayedBody: lastDisplayedBody,
        targetTags: activeTags,
        currentSparkText,
        sparkIsVerbatim,
      })
    : null;
  const hasPendingTagSync =
    isManuallyEdited &&
    (tagsChangedSinceApply ||
      (activeTags.length > 0 &&
        recomposePreview !== null &&
        recomposePreview.nextComposed !== promptText.trim()));
  const visibleSourceMeta =
    currentSourceMeta !== null &&
    (!isManuallyEdited
      ? lastDisplayedBody.length > 0
      : lastDisplayedBody.length > 0 &&
        extractPromptBody(promptText, effectiveAppliedTagsForRead, {
          hadSeparator: effectiveHadSepForRead,
          previousBody: lastDisplayedBody,
        }) === lastDisplayedBody)
      ? currentSourceMeta
      : null;
  const charCount = codePointLength(promptText);
  const isOverLimit = charCount > SUNO_SIMPLE_MAX_CHARS;
  const isCopyDisabled = promptText.trim().length === 0;

  return (
    <CreationPageShell
      testId="page-creation-random"
      backTo="/creation"
      backLabel="← 返回研究创作"
    >
      <header className="creation-hero creation-random-hero">
        <span className="creation-eyebrow">RANDOM · SPARK</span>
        <h1 className="creation-headline">随机灵感</h1>
      </header>

      <section className="creation-random-card" aria-label="随机音乐灵感工作台">
        <div className="creation-random-section">
          <div className="creation-random-section-head">
            <span className="creation-random-label">
              可选偏好标签（不选即全随机，可多选或自由添加）
            </span>
            {activeTags.length > 0 && (
              <button
                type="button"
                className="creation-random-clear-btn"
                data-testid="creation-random-clear-tags"
                onClick={handleClearTags}
              >
                清空标签
              </button>
            )}
          </div>

          <div className="creation-random-tag-groups">
            <div
              className="creation-random-tag-row"
              role="group"
              aria-label="语种与人声偏好"
            >
              {PRESET_VOCAL_TAGS.map((tag) => {
                const active = activeTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    data-testid={`creation-random-tag-${tag}`}
                    className={`creation-random-tag-btn${active ? " is-active" : ""}`}
                    onClick={() => handleToggleTag(tag)}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>

            <div
              className="creation-random-tag-row"
              role="group"
              aria-label="情绪与气质偏好"
            >
              {PRESET_MOOD_TAGS.map((tag) => {
                const active = activeTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    data-testid={`creation-random-tag-${tag}`}
                    className={`creation-random-tag-btn${active ? " is-active" : ""}`}
                    onClick={() => handleToggleTag(tag)}
                  >
                    {tag}
                  </button>
                );
              })}

              {customTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={true}
                  aria-label={`移除自定义标签 ${tag}`}
                  data-testid={`creation-random-custom-tag-${tag}`}
                  className="creation-random-tag-btn is-active"
                  onClick={() => handleToggleTag(tag)}
                >
                  <span>{tag}</span>
                  <span
                    className="creation-random-tag-remove"
                    aria-hidden="true"
                  >
                    ×
                  </span>
                </button>
              ))}
            </div>
          </div>

          <form
            className="creation-random-custom-form"
            onSubmit={handleAddCustomTag}
          >
            <input
              type="text"
              value={customTagInput}
              onChange={(e) => setCustomTagInput(e.target.value)}
              placeholder="输入任意自定义词回车添加（如：唢呐、赛博、3/4拍）"
              aria-label="输入自定义标签"
              data-testid="creation-random-custom-input"
              className="creation-random-custom-input"
            />
            <button
              type="submit"
              disabled={customTagInput.trim().length === 0}
              data-testid="creation-random-add-tag"
              className="creation-random-add-btn"
            >
              + 添加
            </button>
          </form>

          {isManuallyEdited && hasPendingTagSync && (
            <div
              className="creation-random-edited-notice"
              data-testid="creation-random-recompose-bar"
            >
              <span>
                {tagsChangedSinceApply
                  ? "当前提示词已手动微调，标签变更未自动覆盖手改内容。"
                  : "当前提示词已手动微调，可一键将已选标签重新同步至文本框。"}
              </span>
              <button
                type="button"
                className="creation-random-recompose-btn"
                data-testid="creation-random-recompose-btn"
                onClick={handleRecomposeWithTags}
              >
                重新应用当前标签
              </button>
            </div>
          )}
        </div>

        {drawError && (
          <CreationStatusBanner
            tone="warn"
            title="随机灵感源连接未就绪"
            description={drawError}
            actionLabel="立即重试抽取"
            onAction={() => void handleDraw()}
            testId="creation-random-error-banner"
          />
        )}

        <div className="creation-random-section">
          <div className="creation-random-section-head">
            <label
              htmlFor="creation-random-prompt-box"
              className="creation-random-label"
            >
              Suno Simple 提示词（可直接微调后复制）
            </label>
            <span
              className={`creation-random-counter${isOverLimit ? " is-over-limit" : ""}`}
              data-testid="creation-random-char-count"
            >
              {charCount} / {SUNO_SIMPLE_MAX_CHARS} 字符
            </span>
          </div>

          {visibleSourceMeta && (
            <div
              className="creation-random-source-bar"
              data-testid="creation-random-source-meta"
            >
              <div className="creation-random-source-info">
                <span className="creation-random-source-badge">
                  {visibleSourceMeta.sourceLabel}
                </span>
                {visibleSourceMeta.detail && (
                  <span>{visibleSourceMeta.detail}</span>
                )}
              </div>
              {visibleSourceMeta.url && (
                <a
                  href={visibleSourceMeta.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="creation-random-source-btn"
                  data-testid="creation-random-source-link"
                >
                  查看词条 ↗
                </a>
              )}
            </div>
          )}

          <textarea
            id="creation-random-prompt-box"
            value={promptText}
            onChange={(e) => handleTextareaChange(e.target.value)}
            placeholder="点击下方「抽一次灵感」，从开放世界随机抽取一段原生态切片；也可随时叠加上方标签或直接在此自由编写…"
            data-testid="creation-random-textarea"
            className={`creation-random-textarea${isOverLimit ? " is-over-limit" : ""}`}
          />

          {isOverLimit && (
            <p
              className="creation-random-limit-warn"
              role="status"
              data-testid="creation-random-limit-warn"
            >
              当前提示词共 {charCount} 字符，已超出 Suno Simple 输入框常见的{" "}
              {SUNO_SIMPLE_MAX_CHARS} 字符上限，建议精简部分标签或正文后再复制。
            </p>
          )}

          <div className="creation-random-actions">
            <div className="creation-random-actions-main">
              <button
                type="button"
                disabled={drawing}
                data-testid="creation-random-draw-btn"
                className="creation-random-draw-btn"
                onClick={() => void handleDraw()}
              >
                {drawing
                  ? "正在抽取灵感…"
                  : hasDrawnOnce
                    ? "再抽一次"
                    : "抽一次灵感"}
              </button>

              <button
                type="button"
                disabled={isCopyDisabled}
                data-testid="creation-random-copy-btn"
                className={`creation-random-copy-btn${copied ? " is-copied" : ""}`}
                onClick={() => void handleCopyPrompt()}
              >
                {copied ? "✓ 已复制" : "复制提示词"}
              </button>
            </div>

            <div className="creation-random-actions-sub">
              <a
                href="https://suno.com/create"
                target="_blank"
                rel="noopener noreferrer"
                data-testid="creation-random-suno-link"
                className="creation-random-suno-btn"
              >
                打开 Suno 粘贴 ↗
              </a>
            </div>
          </div>
        </div>
      </section>

      {history.length > 0 && (
        <section
          className="creation-random-card"
          aria-label="本次最近抽卡记录"
          data-testid="creation-random-history"
        >
          <div className="creation-random-section-head">
            <span className="creation-random-label">
              本次最近抽过（点击即可找回）
            </span>
            <span className="creation-random-hint">
              仅保存在当前页面内存，刷新即清空
            </span>
          </div>
          <div className="creation-random-history-list">
            {history.map((item) => (
              <button
                key={item.id}
                type="button"
                className="creation-random-history-btn"
                data-testid={`creation-random-history-item-${item.id}`}
                onClick={() => handleRestoreHistory(item)}
              >
                <span className="creation-random-history-preview">
                  {item.promptSnapshot}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
    </CreationPageShell>
  );
}
