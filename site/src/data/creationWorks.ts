export interface CreationLyricLine {
  readonly timeSec: number;
  readonly en: string;
  readonly zh: string;
}

export interface CreationStage {
  readonly id: string;
  readonly stepLabel: string;
  readonly title: string;
  readonly meta: string;
  readonly verdict: string;
  readonly story: string;
  readonly audioSrc: string;
  readonly durationSec: number;
  readonly isFinal: boolean;
}

export type CreationLyricLang = "en" | "zh";

export interface CreationWork {
  readonly slug: string;
  readonly commentSlug: string;
  readonly lyricLang: CreationLyricLang;
  readonly tag: string;
  readonly createdAt: string;
  readonly title: string;
  readonly summary: string;
  readonly coverSrc: string;
  readonly coverAlt: string;
  readonly neteaseUrl: string;
  readonly finalStageId: string;
  readonly highlights: readonly string[];
  readonly stages: readonly CreationStage[];
  readonly lyrics: readonly CreationLyricLine[];
  readonly finalStage: CreationStage;
}

export const CREATION_COMMENT_SLUG_PREFIX = "creation-";
export const RESERVED_CREATION_SLUGS: ReadonlySet<string> = new Set([
  "online",
  "harness-study",
  "random",
]);
const VALID_CREATION_STEM_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CREATION_STEM_LENGTH = 120 - CREATION_COMMENT_SLUG_PREFIX.length;

export function deriveCreationCommentSlug(slug: string): string {
  return `${CREATION_COMMENT_SLUG_PREFIX}${slug}`;
}

export function stemFromCreationGlobPath(globPath: string): string {
  return (
    globPath
      .replace(/\\/g, "/")
      .split("/")
      .pop()
      ?.replace(/\.json$/, "") ?? ""
  );
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * 安全解析单条作品记录（运行时不抛模块顶层异常以避免单文件异常导致整站白屏；
 * 构建与 CI 由 creationWorks.test.ts、update-note-slugs.mjs 与 comments/slugs.py 三重校验）。
 */
export function parseCreationWorkRecord(
  stem: string,
  raw: unknown,
): CreationWork | null {
  if (
    !stem ||
    stem.length > MAX_CREATION_STEM_LENGTH ||
    !VALID_CREATION_STEM_RE.test(stem) ||
    RESERVED_CREATION_SLUGS.has(stem)
  ) {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (rec.slug !== stem || "commentSlug" in rec) {
    return null;
  }
  let lyricLang: CreationLyricLang = "en";
  if ("lyricLang" in rec && rec.lyricLang !== undefined) {
    if (rec.lyricLang !== "en" && rec.lyricLang !== "zh") {
      return null;
    }
    lyricLang = rec.lyricLang;
  }
  if (
    !isNonEmptyString(rec.tag) ||
    !isNonEmptyString(rec.createdAt) ||
    !isNonEmptyString(rec.title) ||
    !isNonEmptyString(rec.summary) ||
    !isNonEmptyString(rec.coverSrc) ||
    !isNonEmptyString(rec.coverAlt) ||
    !isNonEmptyString(rec.neteaseUrl) ||
    !isNonEmptyString(rec.finalStageId)
  ) {
    return null;
  }
  if (!Array.isArray(rec.highlights) || !Array.isArray(rec.stages) || !Array.isArray(rec.lyrics)) {
    return null;
  }
  const highlights = rec.highlights.filter(isNonEmptyString);
  if (highlights.length === 0) {
    return null;
  }

  const stages: CreationStage[] = [];
  const seenStageIds = new Set<string>();
  for (const s of rec.stages) {
    if (!s || typeof s !== "object" || Array.isArray(s)) return null;
    const item = s as Record<string, unknown>;
    if (
      !isNonEmptyString(item.id) ||
      seenStageIds.has(item.id) ||
      !isNonEmptyString(item.stepLabel) ||
      !isNonEmptyString(item.title) ||
      !isNonEmptyString(item.meta) ||
      !isNonEmptyString(item.verdict) ||
      !isNonEmptyString(item.story) ||
      !isNonEmptyString(item.audioSrc) ||
      typeof item.durationSec !== "number" ||
      !Number.isFinite(item.durationSec) ||
      item.durationSec <= 0 ||
      typeof item.isFinal !== "boolean"
    ) {
      return null;
    }
    seenStageIds.add(item.id);
    stages.push({
      id: item.id,
      stepLabel: item.stepLabel,
      title: item.title,
      meta: item.meta,
      verdict: item.verdict,
      story: item.story,
      audioSrc: item.audioSrc,
      durationSec: item.durationSec,
      isFinal: item.isFinal,
    });
  }

  const finalStage = stages.find((st) => st.id === rec.finalStageId && st.isFinal);
  if (!finalStage) {
    return null;
  }

  const lyrics: CreationLyricLine[] = [];
  let prevLyricTime = -1;
  for (const l of rec.lyrics) {
    if (!l || typeof l !== "object" || Array.isArray(l)) return null;
    const line = l as Record<string, unknown>;
    if (
      typeof line.timeSec !== "number" ||
      !Number.isFinite(line.timeSec) ||
      line.timeSec < 0 ||
      line.timeSec <= prevLyricTime ||
      line.timeSec > finalStage.durationSec ||
      !isNonEmptyString(line.en) ||
      !isNonEmptyString(line.zh)
    ) {
      return null;
    }
    prevLyricTime = line.timeSec;
    lyrics.push({
      timeSec: line.timeSec,
      en: line.en,
      zh: line.zh,
    });
  }

  return {
    slug: stem,
    commentSlug: deriveCreationCommentSlug(stem),
    lyricLang,
    tag: rec.tag,
    createdAt: rec.createdAt,
    title: rec.title,
    summary: rec.summary,
    coverSrc: rec.coverSrc,
    coverAlt: rec.coverAlt,
    neteaseUrl: rec.neteaseUrl,
    finalStageId: rec.finalStageId,
    highlights,
    stages,
    lyrics,
    finalStage,
  };
}

// 主包仅通过 ?meta 加载卡片与路由摘要（剥离长篇 stages[].story 与双语 lyrics）；
// 完整详情仅在懒加载路由 CreationWork 中经 creationWorksDetail.ts 按需拆包引入。
const rawCreationModules = import.meta.glob("../../content/creations/*.json", {
  eager: true,
  import: "default",
  query: "?meta",
});

export const CREATION_WORKS: readonly CreationWork[] = Object.entries(
  rawCreationModules,
)
  .map(([globPath, raw]) =>
    parseCreationWorkRecord(stemFromCreationGlobPath(globPath), raw),
  )
  .filter((item): item is CreationWork => item !== null)
  .sort((a, b) => {
    const byDate = b.createdAt.localeCompare(a.createdAt);
    return byDate !== 0 ? byDate : a.slug.localeCompare(b.slug);
  });

const WORKS_BY_SLUG = new Map<string, CreationWork>(
  CREATION_WORKS.map((work) => [work.slug, work]),
);

export const CREATION_WORK_SLUGS: ReadonlySet<string> = new Set(
  WORKS_BY_SLUG.keys(),
);

export function getCreationWorkBySlug(
  slug: string | undefined,
): CreationWork | undefined {
  if (!slug) return undefined;
  const normalized = slug.trim().toLowerCase();
  if (!normalized || RESERVED_CREATION_SLUGS.has(normalized)) return undefined;
  return WORKS_BY_SLUG.get(normalized);
}

/** 二分查找当前播放秒数对应的同步歌词行索引；前奏阶段或无歌词时返回 -1。 */
export function findActiveLyricIndex(
  lyrics: readonly CreationLyricLine[],
  currentTimeSec: number,
): number {
  if (
    lyrics.length === 0 ||
    !Number.isFinite(currentTimeSec) ||
    currentTimeSec < lyrics[0].timeSec
  ) {
    return -1;
  }
  let lo = 0;
  let hi = lyrics.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lyrics[mid].timeSec <= currentTimeSec) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}
