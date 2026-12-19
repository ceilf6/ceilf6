export type FeishuIconExt = "png" | "gif";

export interface FeishuIconItem {
  readonly k: string;
  readonly d: string;
  readonly e?: FeishuIconExt;
}

export interface FeishuIconGroup {
  readonly name: string;
  readonly images: readonly FeishuIconItem[];
}

export interface TokenSigIconCatalog {
  readonly version: number;
  readonly totalGroups: number;
  readonly totalItems: number;
  readonly uniqueIcons: number;
  readonly primaryAppId?: string;
  readonly primaryAppMappedKeys?: readonly string[];
  readonly groups: readonly FeishuIconGroup[];
}

export const DEFAULT_TOKENSIG_ICONS_BASE_URL = "/tokensig-icons";
export const SEARCH_BATCH_SIZE = 120;
export const CATALOG_FETCH_TIMEOUT_MS = 10_000;
export const CATALOG_CACHE_TTL_MS = 300_000;

const ICON_KEY_RE = /^img_[A-Za-z0-9_-]{8,100}$/;
const UNSAFE_CHAR_RE = /[\s\u0000-\u001f\u007f\\]/;

// 95 legacy keys (`img_v3_02e1_xxxxxxxx-xxxx-4xxx-xxxx-xxxxxxxxxxxg`), 15 bytes (20 base64 chars) each.
const LEGACY_PACKED_B64 =
  "Aabgs4si0ltrXiA3kZjzBlWCPwqipoh+Snb3I9YQB/lsWFsF16rEAbc6ADKoDhl3Y4ht1huXD+z9etJNFfItvOdX8XmpSjGmyJdhFt126dFYrAkDr6UXIqjHF3pXHiUSgTvCCJvXUSHpGfcpr6Ae3Qqvbn+jqpltG7oBNOZ8qJrncrhtCBmIHXckWdE5DujtRt5ChL2sJKKcfBA0N3nvIxGU+zTcJKYB57mAtph2+wntFK5uKC5iDvZP4NjBVLxYxFymKXBCq4ZGgGlcQn6ZVJ9VL386n7lNl9gb4MSvAcleL5/auUt97lmV2Hgc6KasL/OXvghv6Tn6+M3l+YkJM4kAIlW8pzou5PE4V3VBOVbUUet1MsuITg9HfHpOOl2mQCf4BRhIllWe2TewOvtNY1ObwEmVz3q/3ZY0PVoL08YiwbsWusnbaCWMPsGeGm8Zt4o0t5XYVN3iRroaufsut1tTI1zFY8wATy8U5+WDexkAhAIYGvflUW2evclOZqt1W7Tg0ZoZYIoKbGPyq1nRkrtZrrHkYbVoTZf0CupcZz4ECRO9Y8gj9hfigrloRGExlUyiZAVZfvEM/FjrnjitxWdlZNJoAHAcCykHuSutWsLUZjNoNRRlm1l8HTizOI53Zz5rvVejXdpQT5qb8UmIaFJkeL1aZij6Ld19tOe5aYWO5lIckzmA2hipHJQkb1DE8MDAMGibbrsBtAaxc3KjZQjzs+nYXbRBwBSEddIsdBpQfzibxtWlDr7qeQzdGmBpV2rFlp3qCx6/ejoL+7Lo6DjgVQK2+OHeetmdP69VTpv3nI+W0gSbfsV/qOveVJnvzLdgMMIef7LnW0IYzzpLfjkAcj1/f90cdFXjuxkKoRnxlVeNgUMzlqc7REtRyVMpeQv9g8lrDkFikfslRqGejJKGkTiPkom9QwqwP+JJpWpnkp29SWb810j6E2xW4sWNkqgk9nXb0zm3f16/mRKDky2rHDMzF/gyneSQb0cwlB8oFNmqMmm1Gk+Qvv2llaWKldpNN/n+x1JYV7zbnS6oReNFdri/7NLC4zbln1pcYCwoq0rJgMtr7sfRo70Ezhz34mr7klhTd2EKpHeSocEDrzltGEObdJUSqlbnu0at+lsRTp0Z4rS7rDqrW6EFJ3v3g8vbqmN2rEEj5bHeyXpOmPKdVHJ8rHBUVlaSkOl6VsEG+LxNrdmxQgOuQPjCjiKjwZShr3yJkIvIP1qz7aXo0QnVssOGYcUjCdtB679Hk42bs1ufQdxXFjuNIFyY8jZns30dBxGAFQpwdZLsesXeuaeoSZtCGAgN5S7H4O+Dupyxz/BVYes2+g2U7SXuvBSQy8FY/kqeFaWRCs6gvS+W8MmJv9gNq+0PKJWUvfhoim7bnSirO/G0fwX+vsyXb5guExo/W4a3vvdcxCmXjmGj+xhc7M814Ic6xL2X6e+PccrY/GKgM18vyNGRRdNhSbksKRbLIKsayX8+TfGKuNtM2VqCdCemzYibxuvmUdvW7fjyiQQuzn8qWNKS5RrNrp9NhZk2z0KoiLJX9amtciMXYj510/1MluGxakvBeYRegsGz1BRRfISCK3vIu27fbQ8r1Q5w9VySDAv1vxqDMhBT4Y5ojoiBBxiTopJHujw44dzCXoy5RehLP7TF4Cm/4vgi5t5a68tf5OZNcCE+6X5snXMHkflWYnQWlKo06xLSeIh6RWk/FGBE15JD66hDuq24Can/IvorJQpA69angTKeNNiHVB9pFy+37OOudFgCPgjt/N9v6sOI8Sm3oeT99jqyQEVLCj668mdR5ajkMTgxzuXeZumY9MKVK8VOi5nl0/nUgaSa+eTWxefBPYjRBMSa1mcg/XK/NdsJ95sSNoe/tdVv/mMNaV/I0IuLwIm13kRD";
const LEGACY_GIF_INDICES = new Set<number>([23, 55, 61, 65]);

function unpackLegacyEntries(): readonly (readonly [string, FeishuIconExt])[] {
  const out: [string, FeishuIconExt][] = [];
  for (let i = 0; i * 20 < LEGACY_PACKED_B64.length; i += 1) {
    const bin = atob(LEGACY_PACKED_B64.slice(i * 20, i * 20 + 20));
    let hex = "";
    for (let j = 0; j < 15; j += 1) {
      hex += bin.charCodeAt(j).toString(16).padStart(2, "0");
    }
    const key = `img_v3_02e1_${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(12, 15)}-${hex.slice(15, 19)}-${hex.slice(19)}g`;
    out.push([key, LEGACY_GIF_INDICES.has(i) ? "gif" : "png"]);
  }
  return out;
}

export const LEGACY_ICON_EXT_ENTRIES = unpackLegacyEntries();

const pickFallback = (
  rows: readonly (readonly [number, string])[],
): readonly FeishuIconItem[] =>
  rows.map(([idx, d]) => ({
    k: LEGACY_ICON_EXT_ENTRIES[idx][0],
    d,
    e: LEGACY_ICON_EXT_ENTRIES[idx][1],
  }));

export const FALLBACK_ICON_GROUPS: readonly FeishuIconGroup[] = [
  {
    name: "本月热门",
    images: pickFallback([
      [77, "TOP 1"],
      [89, "TOP 2"],
      [23, "TOP 3"],
      [36, "No.4"],
      [20, "No.5"],
      [81, "No.6"],
      [55, "No.7"],
      [91, "No.8"],
      [61, "No.9"],
      [33, "No.10"],
      [19, "No.11"],
      [65, "No.15"],
    ]),
  },
  {
    name: "奥特曼专区",
    images: pickFallback([
      [84, "迪迦奥特曼"],
      [62, "迪迦奥特曼2"],
      [27, "赛罗奥特曼"],
    ]),
  },
  {
    name: "飞书表情",
    images: pickFallback([
      [64, "awesome 666"],
      [1, "awesomen_v2 牛"],
      [90, "beer 啤酒"],
      [85, "bubbletea 奶茶"],
      [76, "coffee_v2 咖啡"],
      [68, "done 完成"],
      [42, "fighton_v2 加油"],
      [51, "fingerheart_v2 比心"],
      [44, "applaud_v2 鼓掌"],
    ]),
  },
];

export const FEISHU_ICON_GROUPS = FALLBACK_ICON_GROUPS;
export const FALLBACK_ICON_COUNT = 24;

interface CachedCatalogEntry {
  readonly catalog: TokenSigIconCatalog;
  readonly expiresAt: number;
}

const hostedIconExtMap = new Map<string, FeishuIconExt>(LEGACY_ICON_EXT_ENTRIES);
const cachedCatalogByBase = new Map<string, CachedCatalogEntry>();
const inflightCatalogByBase = new Map<string, Promise<TokenSigIconCatalog | null>>();
const requestSeqByBase = new Map<string, number>();

function hasDotSegment(pathname: string): boolean {
  try {
    const decoded = decodeURIComponent(pathname);
    return (
      UNSAFE_CHAR_RE.test(decoded) ||
      [pathname, decoded].some((p) =>
        p.split("/").some((s) => s === "." || s === ".."),
      )
    );
  } catch {
    return true;
  }
}

export function resolveTokenSigIconsBaseUrl(raw?: string): string {
  const source =
    raw !== undefined ? raw : import.meta.env.VITE_TOKENSIG_ICONS_BASE_URL;
  const trimmed = typeof source === "string" ? source.trim() : "";
  if (!trimmed || UNSAFE_CHAR_RE.test(trimmed)) {
    return DEFAULT_TOKENSIG_ICONS_BASE_URL;
  }

  if (trimmed.startsWith("/")) {
    const stripped = trimmed.replace(/\/+$/, "");
    return !trimmed.startsWith("//") &&
      !trimmed.includes("?") &&
      !trimmed.includes("#") &&
      stripped &&
      !hasDotSegment(stripped)
      ? stripped
      : DEFAULT_TOKENSIG_ICONS_BASE_URL;
  }

  if (/^https:\/\//i.test(trimmed)) {
    const rawAfterAuthority = trimmed.replace(/^https:\/\/[^/?#]*/i, "");
    if (hasDotSegment(rawAfterAuthority)) {
      return DEFAULT_TOKENSIG_ICONS_BASE_URL;
    }
    try {
      const u = new URL(trimmed);
      if (
        u.protocol === "https:" &&
        u.hostname &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        !hasDotSegment(u.pathname)
      ) {
        return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
      }
    } catch {
      // fall through
    }
  }
  return DEFAULT_TOKENSIG_ICONS_BASE_URL;
}

export function isKnownHostedIcon(iconKey: string): boolean {
  return hostedIconExtMap.has(iconKey.trim());
}

export function registerHostedIconGroups(
  groups: readonly FeishuIconGroup[],
): void {
  for (const group of groups) {
    for (const item of group.images) {
      const key = item.k.trim();
      if (!ICON_KEY_RE.test(key)) continue;
      if (item.e === "gif" || item.e === "png") {
        hostedIconExtMap.set(key, item.e);
      } else if (!hostedIconExtMap.has(key)) {
        hostedIconExtMap.set(key, "png");
      }
    }
  }
}

export function buildFeishuIconUrl(iconKey: string, rawBase?: string): string {
  const cleaned = iconKey.trim();
  const ext = hostedIconExtMap.get(cleaned);
  return ext
    ? `${resolveTokenSigIconsBaseUrl(rawBase)}/${encodeURIComponent(cleaned)}.${ext}`
    : `https://open.feishu.cn/open-apis/block-kit/image/${encodeURIComponent(cleaned)}`;
}

export function normalizeIconSearchText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, "$1");
}

export function getCachedTokenSigIconCatalog(
  rawBase?: string,
): TokenSigIconCatalog | null {
  const base = resolveTokenSigIconsBaseUrl(rawBase);
  const entry = cachedCatalogByBase.get(base);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    cachedCatalogByBase.delete(base);
    return null;
  }
  return entry.catalog;
}

export interface CatalogParserModule {
  resolveCatalogResponse: (
    resPromise: Promise<Response | null>,
  ) => Promise<TokenSigIconCatalog | null>;
}

const defaultImportParser = (): Promise<CatalogParserModule> =>
  import("./tokensigCatalogParser");

export async function loadTokenSigIconCatalog(options?: {
  baseUrl?: string;
  forceReload?: boolean;
  timeoutMs?: number;
  importParser?: () => Promise<CatalogParserModule>;
}): Promise<TokenSigIconCatalog | null> {
  const base = resolveTokenSigIconsBaseUrl(options?.baseUrl);
  const forceReload = Boolean(options?.forceReload);
  if (!forceReload) {
    const cached = getCachedTokenSigIconCatalog(base);
    if (cached) return cached;
    const inflight = inflightCatalogByBase.get(base);
    if (inflight) return inflight;
  }

  const seq = (requestSeqByBase.get(base) ?? 0) + 1;
  requestSeqByBase.set(base, seq);
  const timeoutMs =
    typeof options?.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : CATALOG_FETCH_TIMEOUT_MS;
  const loadParser = options?.importParser ?? defaultImportParser;

  const task = (async (): Promise<TokenSigIconCatalog | null> => {
    const ctrl = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

    const timeoutPromise = new Promise<null>((resolve) => {
      timer = globalThis.setTimeout(() => {
        timedOut = true;
        ctrl.abort();
        resolve(null);
      }, timeoutMs);
    });

    const workPromise = (async (): Promise<TokenSigIconCatalog | null> => {
      try {
        const safeFetchPromise = fetch(`${base}/catalog.json`, {
          signal: ctrl.signal,
          ...(forceReload ? { cache: "no-store" } : {}),
        }).catch(() => null);
        const parserMod = await loadParser();
        if (timedOut) return null;
        const parsed = await parserMod.resolveCatalogResponse(safeFetchPromise);
        if (!parsed || timedOut) return null;
        if (requestSeqByBase.get(base) === seq) {
          registerHostedIconGroups(parsed.groups);
          cachedCatalogByBase.set(base, {
            catalog: parsed,
            expiresAt: Date.now() + CATALOG_CACHE_TTL_MS,
          });
        }
        return parsed;
      } catch {
        return null;
      }
    })();

    try {
      return await Promise.race([workPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) {
        globalThis.clearTimeout(timer);
      }
      if (requestSeqByBase.get(base) === seq) {
        inflightCatalogByBase.delete(base);
      }
    }
  })();

  inflightCatalogByBase.set(base, task);
  return task;
}

export function resetTokenSigIconCatalogForTests(): void {
  cachedCatalogByBase.clear();
  inflightCatalogByBase.clear();
  requestSeqByBase.clear();
  hostedIconExtMap.clear();
  for (const [k, ext] of LEGACY_ICON_EXT_ENTRIES) {
    hostedIconExtMap.set(k, ext);
  }
}
