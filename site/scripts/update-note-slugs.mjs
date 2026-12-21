import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const defaultNotesDir = new URL("../content/notes/", import.meta.url);
const defaultManifestFile = new URL(
  "../server/comments/note_slugs.json",
  import.meta.url,
);
const defaultAnalyticsManifestFile = new URL(
  "../server/analytics/content_manifest.json",
  import.meta.url,
);

export const CREATION_COMMENT_SLUG_PREFIX = "creation-";
export const RESERVED_CREATION_SLUGS = new Set([
  "online",
  "harness-study",
  "random",
]);

// 与 site/src/data/notes.ts 的 slugFromPath(path) 保持 100% 一致
export function slugFromNotePath(path) {
  return String(path).replace(/\\/g, "/").split("/").pop().replace(/\.md$/, "");
}

const VALID_NOTE_SLUG_RE = /^[-a-zA-Z0-9_]{1,120}$/;
// 研究创作作品文件名主干严格限定小写 kebab-case，且加 creation- 前缀后 <= 120 字符（主干 <= 111）
const VALID_CREATION_STEM_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CREATION_STEM_LENGTH = 120 - CREATION_COMMENT_SLUG_PREFIX.length;

function resolveDefaultCreationsDir(notesDir) {
  if (notesDir instanceof URL) {
    const normalizedHref = notesDir.href.endsWith("/")
      ? notesDir.href
      : `${notesDir.href}/`;
    return new URL("../creations/", normalizedHref);
  }
  return resolve(String(notesDir), "..", "creations");
}

function joinChildFile(dir, fileName) {
  if (dir instanceof URL) {
    const normalizedHref = dir.href.endsWith("/") ? dir.href : `${dir.href}/`;
    return new URL(fileName, normalizedHref);
  }
  return resolve(String(dir), fileName);
}

function isExistingDirectory(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function discoverCreationStems(
  creationsDir,
  { required = false } = {},
) {
  if (!isExistingDirectory(creationsDir)) {
    if (required) {
      throw new Error(
        `Creations content directory not found: ${String(creationsDir)}`,
      );
    }
    return [];
  }

  return readdirSync(creationsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.name.startsWith(".") &&
        entry.name.endsWith(".json"),
    )
    .map((entry) => {
      const stem = entry.name.slice(0, -5);
      if (
        stem.length === 0 ||
        stem.length > MAX_CREATION_STEM_LENGTH ||
        !VALID_CREATION_STEM_RE.test(stem)
      ) {
        throw new Error(
          `Invalid creation slug "${stem}" derived from "${entry.name}" under site/content/creations/ (expected lowercase kebab-case <= ${MAX_CREATION_STEM_LENGTH} chars)`,
        );
      }
      if (RESERVED_CREATION_SLUGS.has(stem)) {
        throw new Error(
          `Reserved creation slug "${stem}" in "${entry.name}" conflicts with static /creation/${stem} route`,
        );
      }

      const filePath = joinChildFile(creationsDir, entry.name);
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(filePath, "utf8"));
      } catch (err) {
        throw new Error(
          `Invalid JSON in creation file "${entry.name}": ${err.message}`,
        );
      }
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        parsed.slug !== stem
      ) {
        throw new Error(
          `Creation JSON slug "${parsed?.slug}" does not match filename stem "${stem}" in "${entry.name}"`,
        );
      }

      return stem;
    })
    .sort();
}

export function discoverCreationCommentSlugs(
  creationsDir,
  { required = false } = {},
) {
  return discoverCreationStems(creationsDir, { required }).map(
    (stem) => `${CREATION_COMMENT_SLUG_PREFIX}${stem}`,
  );
}

export function discoverContentSlugsBySource(
  notesDir = defaultNotesDir,
  options = {},
) {
  const noteSlugs = readdirSync(notesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.name.startsWith(".") &&
        entry.name.endsWith(".md"),
    )
    .map((entry) => {
      const slug = slugFromNotePath(`/content/notes/${entry.name}`);
      if (!VALID_NOTE_SLUG_RE.test(slug)) {
        throw new Error(
          `Invalid note slug "${slug}" derived from "${entry.name}" under site/content/notes/ (expected ${VALID_NOTE_SLUG_RE})`,
        );
      }
      return slug;
    })
    .sort();

  const hasExplicitCreationsDir =
    options !== null &&
    typeof options === "object" &&
    options.creationsDir !== undefined;
  const effectiveCreationsDir = hasExplicitCreationsDir
    ? options.creationsDir
    : resolveDefaultCreationsDir(notesDir);

  const creationStems = discoverCreationStems(effectiveCreationsDir, {
    required: hasExplicitCreationsDir,
  });
  const creationCommentSlugs = creationStems.map(
    (stem) => `${CREATION_COMMENT_SLUG_PREFIX}${stem}`,
  );

  const seen = new Set();
  const commentSlugs = [];
  for (const slug of [...noteSlugs, ...creationCommentSlugs]) {
    if (seen.has(slug)) {
      throw new Error(
        `Duplicate comment slug "${slug}" across site/content/notes/ and site/content/creations/`,
      );
    }
    seen.add(slug);
    commentSlugs.push(slug);
  }
  commentSlugs.sort();

  return {
    noteSlugs,
    creationStems,
    commentSlugs,
  };
}

export function discoverNoteSlugs(notesDir = defaultNotesDir, options = {}) {
  return discoverContentSlugsBySource(notesDir, options).commentSlugs;
}

export function formatNoteSlugs(slugs) {
  return `${JSON.stringify(slugs, null, 2)}\n`;
}

export function formatAnalyticsManifest({ noteSlugs, creationStems }) {
  return `${JSON.stringify({ notes: noteSlugs, creations: creationStems }, null, 2)}\n`;
}

export function updateNoteSlugs({
  check = false,
  notesDir = defaultNotesDir,
  creationsDir,
  manifestFile = defaultManifestFile,
  analyticsManifestFile,
} = {}) {
  const discovered = discoverContentSlugsBySource(
    notesDir,
    creationsDir !== undefined ? { creationsDir } : {},
  );
  const slugs = discovered.commentSlugs;
  if (discovered.noteSlugs.length === 0) {
    throw new Error("No markdown notes found under site/content/notes/");
  }

  const nextSource = formatNoteSlugs(slugs);
  const currentSource = existsSync(manifestFile)
    ? readFileSync(manifestFile, "utf8")
    : "";

  const effectiveAnalyticsFile =
    analyticsManifestFile !== undefined
      ? analyticsManifestFile
      : manifestFile === defaultManifestFile
        ? defaultAnalyticsManifestFile
        : null;

  const nextAnalyticsSource = effectiveAnalyticsFile
    ? formatAnalyticsManifest(discovered)
    : null;
  const currentAnalyticsSource =
    effectiveAnalyticsFile && existsSync(effectiveAnalyticsFile)
      ? readFileSync(effectiveAnalyticsFile, "utf8")
      : "";

  const commentsChanged = currentSource !== nextSource;
  const analyticsChanged =
    effectiveAnalyticsFile !== null &&
    currentAnalyticsSource !== nextAnalyticsSource;

  if (!commentsChanged && !analyticsChanged) {
    return false;
  }

  if (check) {
    throw new Error(
      "site/server/comments/note_slugs.json or site/server/analytics/content_manifest.json is out of sync with site/content/notes/*.md and site/content/creations/*.json. Run: node site/scripts/update-note-slugs.mjs",
    );
  }

  if (commentsChanged) {
    writeFileSync(manifestFile, nextSource, "utf8");
  }
  if (analyticsChanged && effectiveAnalyticsFile && nextAnalyticsSource) {
    writeFileSync(effectiveAnalyticsFile, nextAnalyticsSource, "utf8");
  }
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const changed = updateNoteSlugs({
      check: process.argv.includes("--check"),
    });
    console.log(
      changed
        ? "Updated note slugs manifest"
        : "Note slugs manifest already up to date",
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
