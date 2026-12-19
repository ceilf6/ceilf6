import type {
  FeishuIconExt,
  FeishuIconGroup,
  FeishuIconItem,
  TokenSigIconCatalog,
} from "./tokensigIcons";

const ICON_KEY_RE = /^img_[A-Za-z0-9_-]{8,100}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export function parseTokenSigIconCatalog(
  payload: unknown,
): TokenSigIconCatalog | null {
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.groups) ||
    !payload.groups.length
  ) {
    return null;
  }

  const extByKey = new Map<string, FeishuIconExt>();
  const groups: FeishuIconGroup[] = [];
  let totalItems = 0;

  for (const rg of payload.groups) {
    if (!isRecord(rg) || typeof rg.name !== "string" || !rg.name.trim()) {
      return null;
    }
    if (!Array.isArray(rg.images) || !rg.images.length) {
      return null;
    }
    const images: FeishuIconItem[] = [];
    for (const ri of rg.images) {
      if (!isRecord(ri) || typeof ri.k !== "string") return null;
      if (ri.k !== ri.k.trim() || !ICON_KEY_RE.test(ri.k)) return null;
      const ext = ri.e === undefined ? "png" : ri.e;
      if (ext !== "png" && ext !== "gif") return null;
      const prev = extByKey.get(ri.k);
      if (prev && prev !== ext) return null;
      extByKey.set(ri.k, ext);
      images.push({
        k: ri.k,
        d: typeof ri.d === "string" && ri.d.trim() ? ri.d.trim() : ri.k,
        e: ext,
      });
      totalItems += 1;
    }
    groups.push({ name: rg.name.trim(), images });
  }

  let primaryAppMappedKeys: readonly string[] | undefined;
  if (
    "primaryAppMappedKeys" in payload &&
    payload.primaryAppMappedKeys !== undefined
  ) {
    if (!Array.isArray(payload.primaryAppMappedKeys)) return null;
    const mapped: string[] = [];
    for (const entry of payload.primaryAppMappedKeys) {
      if (typeof entry !== "string" || !ICON_KEY_RE.test(entry.trim())) {
        return null;
      }
      mapped.push(entry.trim());
    }
    primaryAppMappedKeys = mapped;
  }

  const primaryAppId =
    typeof payload.primaryAppId === "string" && payload.primaryAppId.trim()
      ? payload.primaryAppId.trim()
      : undefined;

  const uniqueIcons =
    typeof payload.uniqueIcons === "number" &&
    Number.isInteger(payload.uniqueIcons) &&
    payload.uniqueIcons > 0
      ? payload.uniqueIcons
      : extByKey.size;

  return {
    version: typeof payload.version === "number" ? payload.version : 1,
    totalGroups: groups.length,
    totalItems,
    uniqueIcons,
    ...(primaryAppId ? { primaryAppId } : {}),
    ...(primaryAppMappedKeys !== undefined ? { primaryAppMappedKeys } : {}),
    groups,
  };
}
