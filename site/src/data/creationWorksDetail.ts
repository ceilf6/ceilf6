import {
  parseCreationWorkRecord,
  RESERVED_CREATION_SLUGS,
  stemFromCreationGlobPath,
  type CreationWork,
} from "./creationWorks";

const rawFullCreationModules = import.meta.glob(
  "../../content/creations/*.json",
  {
    eager: true,
    import: "default",
  },
);

export const CREATION_WORKS_FULL: readonly CreationWork[] = Object.entries(
  rawFullCreationModules,
)
  .map(([globPath, raw]) =>
    parseCreationWorkRecord(stemFromCreationGlobPath(globPath), raw),
  )
  .filter((item): item is CreationWork => item !== null)
  .sort((a, b) => {
    const byDate = b.createdAt.localeCompare(a.createdAt);
    return byDate !== 0 ? byDate : a.slug.localeCompare(b.slug);
  });

const FULL_WORKS_BY_SLUG = new Map<string, CreationWork>(
  CREATION_WORKS_FULL.map((work) => [work.slug, work]),
);

export function getCreationWorkDetailBySlug(
  slug: string | undefined,
): CreationWork | undefined {
  if (!slug) return undefined;
  const normalized = slug.trim().toLowerCase();
  if (!normalized || RESERVED_CREATION_SLUGS.has(normalized)) return undefined;
  return FULL_WORKS_BY_SLUG.get(normalized);
}
