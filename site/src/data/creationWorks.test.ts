import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CREATION_WORKS,
  CREATION_WORK_SLUGS,
  RESERVED_CREATION_SLUGS,
  deriveCreationCommentSlug,
  findActiveLyricIndex,
  getCreationWorkBySlug,
  parseCreationWorkRecord,
} from "./creationWorks";
import {
  CREATION_WORKS_FULL,
  getCreationWorkDetailBySlug,
} from "./creationWorksDetail";

function resolveSiteDir(): string {
  const cwd = process.cwd();
  return existsSync(resolve(cwd, "content/creations"))
    ? cwd
    : resolve(cwd, "site");
}

const SITE_DIR = resolveSiteDir();
const CREATIONS_DIR = resolve(SITE_DIR, "content", "creations");
const PUBLIC_DIR = resolve(SITE_DIR, "public");
const NOTE_SLUGS_PATH = resolve(SITE_DIR, "server", "comments", "note_slugs.json");

const FORBIDDEN_SPA_PUBLIC_DIRS = [
  "creation",
  "blog",
  "awards",
  "vlog",
  "workshop",
  "tokensig",
  "viewer",
] as const;

describe("creationWorks 研究创作作品真值源与静态目录防冲突守卫", () => {
  it("import.meta.glob 加载数量与 content/creations/*.json 文件主干完全一致，且派生 slug 已录入后端白名单", () => {
    const diskJsonFiles = readdirSync(CREATIONS_DIR, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith(".") && e.name.endsWith(".json"))
      .map((e) => e.name.slice(0, -5))
      .sort();

    expect(diskJsonFiles.length).toBeGreaterThan(0);
    expect(CREATION_WORKS.map((w) => w.slug).sort()).toEqual(diskJsonFiles);
    expect(CREATION_WORKS_FULL.map((w) => w.slug).sort()).toEqual(diskJsonFiles);

    const backendWhitelist = new Set<string>(
      JSON.parse(readFileSync(NOTE_SLUGS_PATH, "utf8")) as string[],
    );

    for (const work of CREATION_WORKS) {
      expect(work.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(work.slug.length).toBeLessThanOrEqual(111);
      expect(RESERVED_CREATION_SLUGS.has(work.slug)).toBe(false);
      expect(CREATION_WORK_SLUGS.has(work.slug)).toBe(true);
      expect(work.commentSlug).toBe(deriveCreationCommentSlug(work.slug));
      expect(backendWhitelist.has(work.commentSlug)).toBe(true);
      expect(work.lyrics).toHaveLength(0);
      expect(work.stages).toHaveLength(1);
      expect(work.finalStage.audioSrc.startsWith(`/creation-media/${work.slug}/`)).toBe(true);
    }

    const moonSummary = getCreationWorkBySlug("up-to-the-moon");
    expect(moonSummary).toBeDefined();
    expect(getCreationWorkBySlug("Up-To-The-Moon")?.slug).toBe("up-to-the-moon");
    expect(getCreationWorkBySlug("online")).toBeUndefined();
    expect(getCreationWorkBySlug("harness-study")).toBeUndefined();
    expect(getCreationWorkBySlug("random")).toBeUndefined();
    expect(getCreationWorkBySlug("non-existent")).toBeUndefined();

    const moon = getCreationWorkDetailBySlug("up-to-the-moon");
    expect(moon?.createdAt).toBe("2026-12-11");
    expect(moon?.stages).toHaveLength(4);
    expect(moon?.finalStage.id).toBe("stage-04");
    expect(moon?.lyrics).toHaveLength(27);

    const golden = getCreationWorkDetailBySlug("golden-miles");
    expect(golden?.createdAt).toBe("2026-12-20");
    expect(golden?.lyricLang).toBe("en");
    expect(golden?.stages).toHaveLength(2);
    expect(golden?.finalStage.id).toBe("stage-02");
    expect(golden?.lyrics).toHaveLength(43);

    const yutie = getCreationWorkDetailBySlug("yutie");
    expect(yutie?.createdAt).toBe("2026-12-21");
    expect(yutie?.lyricLang).toBe("zh");
    expect(yutie?.stages).toHaveLength(2);
    expect(yutie?.finalStage.id).toBe("stage-02");
    expect(yutie?.lyrics).toHaveLength(35);

    const littleRoom = getCreationWorkDetailBySlug("a-little-room-for-you");
    expect(littleRoom?.createdAt).toBe("2026-12-31");
    expect(littleRoom?.lyricLang).toBe("en");
    expect(littleRoom?.stages).toHaveLength(1);
    expect(littleRoom?.finalStage.id).toBe("stage-01");
    expect(littleRoom?.lyrics).toHaveLength(50);
  });

  it("site/public 下严禁建立与 SPA 路由同名的目录（防 Nginx try_files $uri/ 301/403），且全部作品媒体文件真实存在非空", () => {
    for (const forbidden of FORBIDDEN_SPA_PUBLIC_DIRS) {
      expect(existsSync(resolve(PUBLIC_DIR, forbidden))).toBe(false);
    }

    for (const work of CREATION_WORKS_FULL) {
      const expectedPrefix = `/creation-media/${work.slug}/`;
      expect(work.coverSrc.startsWith(expectedPrefix)).toBe(true);
      const coverDiskPath = resolve(PUBLIC_DIR, work.coverSrc.slice(1));
      expect(existsSync(coverDiskPath)).toBe(true);
      expect(statSync(coverDiskPath).size).toBeGreaterThan(1024);

      for (const stage of work.stages) {
        expect(stage.audioSrc.startsWith(expectedPrefix)).toBe(true);
        const audioDiskPath = resolve(PUBLIC_DIR, stage.audioSrc.slice(1));
        expect(existsSync(audioDiskPath)).toBe(true);
        expect(statSync(audioDiskPath).size).toBeGreaterThan(10_000);
      }

      // 隐私与去品牌化守卫（ADR-0002）
      const serialized = JSON.stringify(work);
      expect(serialized).not.toMatch(/\/Users\/|\/home\/|@[a-z0-9.-]+\.[a-z]{2,}/i);
      expect(serialized).not.toMatch(/\b(?:claude\s*code|codex|antigravity|mcode|flowmusic|suno)\b/i);
    }
  });

  it("parseCreationWorkRecord 对损坏、保留字或乱序/越界歌词记录安全返回 null（不触发模块顶层崩溃）", () => {
    expect(parseCreationWorkRecord("online", { slug: "online" })).toBeNull();
    expect(parseCreationWorkRecord("Upper", { slug: "Upper" })).toBeNull();
    expect(parseCreationWorkRecord("valid-stem", { slug: "mismatch" })).toBeNull();
    expect(parseCreationWorkRecord("valid-stem", null)).toBeNull();

    const validBase = {
      slug: "demo-song",
      tag: "MUSIC",
      createdAt: "2026-12-11",
      title: "Demo",
      summary: "Demo summary",
      coverSrc: "/creation-media/demo-song/cover.v1.webp",
      coverAlt: "Cover",
      neteaseUrl: "https://music.163.com/song?id=1",
      finalStageId: "stage-01",
      highlights: ["Demo"],
      stages: [
        {
          id: "stage-01",
          stepLabel: "STAGE 01",
          title: "Demo",
          meta: "80 BPM",
          verdict: "OK",
          story: "Story",
          audioSrc: "/creation-media/demo-song/s1.v1.m4a",
          durationSec: 120,
          isFinal: true,
        },
      ],
      lyrics: [
        { timeSec: 10, en: "a", zh: "甲" },
        { timeSec: 20, en: "b", zh: "乙" },
      ],
    };
    expect(parseCreationWorkRecord("demo-song", validBase)?.lyricLang).toBe("en");
    // 其余字段全部合法但命中静态子路由保留字 random / harness-study 时必须拒绝返回 null
    expect(
      parseCreationWorkRecord("random", { ...validBase, slug: "random" }),
    ).toBeNull();
    expect(
      parseCreationWorkRecord("harness-study", {
        ...validBase,
        slug: "harness-study",
      }),
    ).toBeNull();
    expect(
      parseCreationWorkRecord("demo-song", { ...validBase, lyricLang: "zh" })
        ?.lyricLang,
    ).toBe("zh");
    expect(
      parseCreationWorkRecord("demo-song", { ...validBase, lyricLang: "jp" }),
    ).toBeNull();
    expect(
      parseCreationWorkRecord("demo-song", {
        ...validBase,
        lyrics: [
          { timeSec: 20, en: "a", zh: "甲" },
          { timeSec: 15, en: "b", zh: "乙" },
        ],
      }),
    ).toBeNull();
    expect(
      parseCreationWorkRecord("demo-song", {
        ...validBase,
        lyrics: [{ timeSec: 150, en: "a", zh: "甲" }],
      }),
    ).toBeNull();
  });

  it("findActiveLyricIndex 按时间轴二分查找当前高亮句索引", () => {
    const sampleLyrics = [
      { timeSec: 12.0, en: "Line 1", zh: "第一句" },
      { timeSec: 15.0, en: "Line 2", zh: "第二句" },
      { timeSec: 22.5, en: "Line 3", zh: "第三句" },
    ];
    expect(findActiveLyricIndex([], 15)).toBe(-1);
    expect(findActiveLyricIndex(sampleLyrics, Number.NaN)).toBe(-1);
    expect(findActiveLyricIndex(sampleLyrics, 0)).toBe(-1);
    expect(findActiveLyricIndex(sampleLyrics, 11.99)).toBe(-1);
    expect(findActiveLyricIndex(sampleLyrics, 12.0)).toBe(0);
    expect(findActiveLyricIndex(sampleLyrics, 14.99)).toBe(0);
    expect(findActiveLyricIndex(sampleLyrics, 15.0)).toBe(1);
    expect(findActiveLyricIndex(sampleLyrics, 22.5)).toBe(2);
    expect(findActiveLyricIndex(sampleLyrics, 179.0)).toBe(2);
  });
});
