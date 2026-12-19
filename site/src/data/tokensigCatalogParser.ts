import type {
  FeishuIconExt,
  FeishuIconGroup,
  FeishuIconItem,
  TokenSigIconCatalog,
} from "./tokensigIcons";

const ICON_KEY_RE = /^img_[A-Za-z0-9_-]{8,100}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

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
  const seenGroupNames = new Set<string>();
  const groups: FeishuIconGroup[] = [];
  let totalItems = 0;

  for (const rg of payload.groups) {
    if (!isRecord(rg) || typeof rg.name !== "string") {
      return null;
    }
    const groupName = rg.name.trim();
    if (!groupName || seenGroupNames.has(groupName)) {
      return null;
    }
    seenGroupNames.add(groupName);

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
    groups.push({ name: groupName, images });
  }

  if (
    "totalGroups" in payload &&
    payload.totalGroups !== undefined &&
    payload.totalGroups !== groups.length
  ) {
    return null;
  }
  if (
    "totalItems" in payload &&
    payload.totalItems !== undefined &&
    payload.totalItems !== totalItems
  ) {
    return null;
  }
  if ("uniqueIcons" in payload && payload.uniqueIcons !== undefined) {
    if (
      typeof payload.uniqueIcons !== "number" ||
      !Number.isInteger(payload.uniqueIcons) ||
      payload.uniqueIcons !== extByKey.size
    ) {
      return null;
    }
  }

  const hasPrimaryMeta =
    ("primaryAppMappedKeys" in payload &&
      payload.primaryAppMappedKeys !== undefined) ||
    ("primaryAppId" in payload && payload.primaryAppId !== undefined) ||
    ("primaryAppMapSha256" in payload &&
      payload.primaryAppMapSha256 !== undefined);

  let primaryAppId: string | undefined;
  let primaryAppMappedKeys: readonly string[] | undefined;

  if (hasPrimaryMeta) {
    if (
      typeof payload.primaryAppId !== "string" ||
      !payload.primaryAppId.trim()
    ) {
      return null;
    }
    primaryAppId = payload.primaryAppId.trim();

    if (!Array.isArray(payload.primaryAppMappedKeys)) {
      return null;
    }
    const seenMapped = new Set<string>();
    const mapped: string[] = [];
    for (const entry of payload.primaryAppMappedKeys) {
      if (
        typeof entry !== "string" ||
        entry !== entry.trim() ||
        !ICON_KEY_RE.test(entry) ||
        seenMapped.has(entry) ||
        !extByKey.has(entry)
      ) {
        return null;
      }
      seenMapped.add(entry);
      mapped.push(entry);
    }
    primaryAppMappedKeys = mapped;

    if (
      "primaryAppMapSha256" in payload &&
      payload.primaryAppMapSha256 !== undefined &&
      (typeof payload.primaryAppMapSha256 !== "string" ||
        !SHA256_HEX_RE.test(payload.primaryAppMapSha256.trim()))
    ) {
      return null;
    }
  }

  return {
    version:
      typeof payload.version === "number" && Number.isInteger(payload.version)
        ? payload.version
        : 1,
    totalGroups: groups.length,
    totalItems,
    uniqueIcons: extByKey.size,
    ...(primaryAppId ? { primaryAppId } : {}),
    ...(primaryAppMappedKeys !== undefined ? { primaryAppMappedKeys } : {}),
    groups,
  };
}

export async function resolveCatalogResponse(
  resPromise: Promise<Response | null>,
): Promise<TokenSigIconCatalog | null> {
  const res = await resPromise;
  if (!res || typeof res.ok !== "boolean" || !res.ok) return null;
  return parseTokenSigIconCatalog(await res.json());
}
