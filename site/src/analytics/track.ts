import {
  CREATION_WORK_SLUGS,
  getCreationWorkBySlug,
} from "../data/creationWorks";
import { notes } from "../data/notes";
import { decodePathPreservingEncodedSlashes } from "../routePaths";
import { safeRead, safeRemove, safeSet } from "./storage";

export const VID_STORAGE_KEY = "wjh.analytics.vid";
export const OPTOUT_STORAGE_KEY = "wjh.analytics.optout";
export const OPTOUT_QUERY_PARAM = "wjh_optout";
export const COLLECT_ENDPOINT = "/api/analytics/collect/";

export const STATIC_WHITELIST_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/awards",
  "/awards/viewer",
  "/albums",
  "/albums/viewer",
  "/blog",
  "/vlog",
  "/workshop",
  "/workshop/tokensig",
  "/workshop/git-wrapped",
  "/creation",
  "/creation/online",
  "/creation/harness-study",
  "/creation/random",
]);

const NOTE_SLUG_SET: ReadonlySet<string> = new Set(notes.map((n) => n.slug));
const NOTE_PATH_RE = /^\/blog\/([-a-zA-Z0-9_]{1,120})$/;
const CREATION_WORK_PATH_RE = /^\/creation\/([^/]+)$/;
const CREATION_ONLINE_PATH_RE = /^\/creation\/online\/([^/]+)$/;
const SESSION_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWN_SITE_HOSTS: ReadonlySet<string> = new Set([
  "wangjinghong.com",
  "www.wangjinghong.com",
]);
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

let memoryVid: string | null = null;
let pendingVidPromise: Promise<string> | null = null;
let optoutOverride: boolean | null = null;
let lastKnownOptout = false;
let optoutEpoch = 0;
let lastSentPath: string | null = null;
let lastSentClaimId = 0;
let initialReferrerConsumed = false;
let storageListenerAttached = false;

function isNonLocalStorageArea(area: Storage | null): boolean {
  if (area === null || typeof window === "undefined") {
    return false;
  }
  try {
    return area !== window.localStorage;
  } catch {
    return true;
  }
}

function handleStorageSync(event: StorageEvent): void {
  try {
    if (isNonLocalStorageArea(event.storageArea)) {
      return;
    }
    if (event.key === OPTOUT_STORAGE_KEY) {
      optoutOverride = null;
      const nextDisabled = event.newValue === "1";
      if (nextDisabled) {
        optoutEpoch += 1;
      }
      lastKnownOptout = nextDisabled;
    } else if (event.key === null) {
      if (optoutOverride === null) {
        lastKnownOptout = false;
      }
    }
  } catch {
    // Ignore malformed synthetic StorageEvents
  }
}

function ensureStorageSyncListener(): void {
  if (storageListenerAttached || typeof window === "undefined") {
    return;
  }
  try {
    window.addEventListener("storage", handleStorageSync);
    storageListenerAttached = true;
  } catch {
    // Ignore restricted environments where addEventListener fails
  }
}

ensureStorageSyncListener();

/**
 * Normalize a browser pathname into the canonical path accepted by `site/server/analytics/paths.py`:
 * strip hash & query, require leading `/`, decode percent-encoded segments while preserving `%2F`,
 * strip trailing `/` (preserving `"/"`), lowercase static segments, map creation work slugs to
 * their canonical lowercase stem via `getCreationWorkBySlug`, and preserve blog note slug case.
 * Server `normalize_path` is idempotent on every output produced here.
 */
export function normalizePath(rawPath: string): string {
  if (typeof rawPath !== "string") {
    return "";
  }
  const stripped = rawPath.split("#", 1)[0].split("?", 1)[0];
  if (!stripped.startsWith("/")) {
    return "";
  }
  const decoded = decodePathPreservingEncodedSlashes(stripped);
  const cleaned = decoded.replace(/\/+$/, "") || "/";
  if (cleaned === "/") {
    return "/";
  }

  const segments = cleaned.slice(1).split("/");
  const first = segments[0].toLowerCase();
  if (segments.length === 1) {
    return `/${first}`;
  }
  if (segments.length === 2) {
    const second = segments[1];
    if (first === "blog") {
      return `/blog/${second}`;
    }
    if (first === "creation") {
      const secondLower = second.toLowerCase();
      if (
        secondLower === "online" ||
        secondLower === "harness-study" ||
        secondLower === "random"
      ) {
        return `/creation/${secondLower}`;
      }
      const canonicalWork = getCreationWorkBySlug(second);
      return `/creation/${canonicalWork ? canonicalWork.slug : second}`;
    }
    return `/${first}/${second.toLowerCase()}`;
  }
  if (
    segments.length === 3 &&
    first === "creation" &&
    segments[1].toLowerCase() === "online"
  ) {
    return `/creation/online/${segments[2]}`;
  }
  return "/" + segments.map((seg) => seg.toLowerCase()).join("/");
}

/**
 * Check whether an already-normalized path is a real content route eligible for reporting.
 * Redirect aliases (`/blog.html`, `/viewer`, `/tokensig`, `/index.html`, `*`) and unknown
 * blog/creation slugs return `false` so only the post-redirect target is reported.
 */
export function isTrackablePath(normalizedPath: string): boolean {
  if (STATIC_WHITELIST_PATHS.has(normalizedPath)) {
    return true;
  }
  const noteMatch = NOTE_PATH_RE.exec(normalizedPath);
  if (noteMatch) {
    return NOTE_SLUG_SET.has(noteMatch[1]);
  }
  const creationMatch = CREATION_WORK_PATH_RE.exec(normalizedPath);
  if (creationMatch) {
    const stem = creationMatch[1];
    return stem !== "online" && CREATION_WORK_SLUGS.has(stem);
  }
  const onlineMatch = CREATION_ONLINE_PATH_RE.exec(normalizedPath);
  if (onlineMatch) {
    return SESSION_SLUG_RE.test(onlineMatch[1]);
  }
  return false;
}

function generateUuidV4(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return `${hex[0]}${hex[1]}${hex[2]}${hex[3]}-${hex[4]}${hex[5]}-${hex[6]}${hex[7]}-${hex[8]}${hex[9]}-${hex[10]}${hex[11]}${hex[12]}${hex[13]}${hex[14]}${hex[15]}`;
}

function isEpochInvalidated(expectedEpoch?: number): boolean {
  return expectedEpoch !== undefined && expectedEpoch !== optoutEpoch;
}

function resolveOrCreateVid(
  respectOptout = false,
  expectedEpoch?: number,
): string {
  if (
    respectOptout &&
    (isEpochInvalidated(expectedEpoch) || isTrackingDisabled())
  ) {
    return "";
  }
  if (memoryVid && UUID_RE.test(memoryVid)) {
    return memoryVid;
  }
  const storedRes = safeRead(VID_STORAGE_KEY);
  if (storedRes.ok && storedRes.value && UUID_RE.test(storedRes.value.trim())) {
    memoryVid = storedRes.value.trim().toLowerCase();
    return memoryVid;
  }
  if (
    respectOptout &&
    (isEpochInvalidated(expectedEpoch) || isTrackingDisabled())
  ) {
    return "";
  }
  const created = generateUuidV4();
  memoryVid = created;
  if (storedRes.ok) {
    safeSet(VID_STORAGE_KEY, created);
  }
  return created;
}

async function resolveVisitorIdInternal(
  respectOptout: boolean,
  expectedEpoch?: number,
): Promise<string> {
  if (
    respectOptout &&
    (isEpochInvalidated(expectedEpoch) || isTrackingDisabled())
  ) {
    return "";
  }
  if (memoryVid && UUID_RE.test(memoryVid)) {
    return memoryVid;
  }
  if (pendingVidPromise) {
    const waited = pendingVidPromise;
    const shared = await waited;
    if (
      respectOptout &&
      (isEpochInvalidated(expectedEpoch) || isTrackingDisabled())
    ) {
      return "";
    }
    if (shared) {
      return shared;
    }
    if (pendingVidPromise === waited) {
      pendingVidPromise = null;
    }
    return resolveVisitorIdInternal(respectOptout, expectedEpoch);
  }
  const task = (async () => {
    let locks: LockManager | undefined;
    try {
      locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    } catch {
      locks = undefined;
    }
    if (locks && typeof locks.request === "function") {
      try {
        return await locks.request(VID_STORAGE_KEY, async () =>
          resolveOrCreateVid(respectOptout, expectedEpoch),
        );
      } catch {
        return resolveOrCreateVid(respectOptout, expectedEpoch);
      }
    }
    return resolveOrCreateVid(respectOptout, expectedEpoch);
  })();
  pendingVidPromise = task;
  try {
    return await task;
  } finally {
    if (pendingVidPromise === task) {
      pendingVidPromise = null;
    }
  }
}

/**
 * Resolve or initialize the browser visitor UUID.
 * Coordinates concurrent first-visit tabs via Web Locks (`navigator.locks`) when supported,
 * and falls back cleanly to an in-memory document-lifetime UUID if storage or locks fail.
 */
export async function getVisitorId(): Promise<string> {
  return resolveVisitorIdInternal(false);
}

function hasBrowserPrivacyOptOutSignal(): boolean {
  if (typeof navigator !== "undefined") {
    const nav = navigator as Navigator & {
      globalPrivacyControl?: boolean | string;
      msDoNotTrack?: string;
    };
    try {
      if (
        nav.globalPrivacyControl === true ||
        nav.globalPrivacyControl === "1"
      ) {
        return true;
      }
    } catch {
      // Ignore restricted getter
    }
    try {
      if (nav.doNotTrack === "1" || nav.doNotTrack === "yes") {
        return true;
      }
    } catch {
      // Ignore restricted getter
    }
    try {
      if (nav.msDoNotTrack === "1") {
        return true;
      }
    } catch {
      // Ignore restricted getter
    }
  }
  if (typeof window !== "undefined") {
    try {
      const win = window as Window & { doNotTrack?: string };
      if (win.doNotTrack === "1") {
        return true;
      }
    } catch {
      // Ignore restricted getter
    }
  }
  return false;
}

export function isTrackingDisabled(): boolean {
  ensureStorageSyncListener();
  if (hasBrowserPrivacyOptOutSignal()) {
    return true;
  }
  if (optoutOverride !== null) {
    return optoutOverride;
  }
  const stored = safeRead(OPTOUT_STORAGE_KEY);
  if (!stored.ok) {
    return lastKnownOptout;
  }
  const disabled = stored.value === "1";
  lastKnownOptout = disabled;
  return disabled;
}

function stripConsumedOptoutFromLocation(expectedFlag: string): void {
  if (typeof window === "undefined" || !window.location || !window.history) {
    return;
  }
  const currentSearch = window.location.search;
  if (!currentSearch) {
    return;
  }
  const liveParams = new URLSearchParams(
    currentSearch.startsWith("?") ? currentSearch.slice(1) : currentSearch,
  );
  if (liveParams.get(OPTOUT_QUERY_PARAM) !== expectedFlag) {
    return;
  }
  liveParams.delete(OPTOUT_QUERY_PARAM);
  const nextQuery = liveParams.toString();
  const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash || ""}`;
  if (typeof window.history.replaceState === "function") {
    window.history.replaceState(window.history.state, "", nextUrl);
  }
}

/**
 * Synchronously apply `?wjh_optout=1|0` before React renders.
 * Sets in-memory `optoutOverride` first, then persists to `localStorage`; once persistence
 * succeeds, clears `optoutOverride` back to `null` so cross-tab `localStorage` remains
 * the single source of truth and strips `wjh_optout` from the current URL via
 * `history.replaceState` so refreshing an older tab cannot undo a subsequent opt-out choice.
 */
export function applyOptoutQuery(search: string): void {
  try {
    ensureStorageSyncListener();
    const rawSearch = typeof search === "string" ? search : "";
    const params = new URLSearchParams(
      rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch,
    );
    const flag = params.get(OPTOUT_QUERY_PARAM);
    if (flag === "1") {
      optoutEpoch += 1;
      lastKnownOptout = true;
      optoutOverride = true;
      if (safeSet(OPTOUT_STORAGE_KEY, "1")) {
        optoutOverride = null;
        stripConsumedOptoutFromLocation("1");
      }
    } else if (flag === "0") {
      lastKnownOptout = false;
      optoutOverride = false;
      if (safeRemove(OPTOUT_STORAGE_KEY)) {
        optoutOverride = null;
        stripConsumedOptoutFromLocation("0");
      }
    }
  } catch {
    // Never block app rendering
  }
}

export function externalReferrerHost(): string | null {
  try {
    if (typeof document === "undefined" || !document.referrer) {
      return null;
    }
    const parsed = new URL(document.referrer);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const refHost = parsed.hostname.trim().replace(/\.$/, "").toLowerCase();
    if (
      !refHost ||
      refHost.startsWith("[") ||
      refHost.includes(":") ||
      IPV4_HOST_RE.test(refHost) ||
      OWN_SITE_HOSTS.has(refHost)
    ) {
      return null;
    }
    const currentHost =
      typeof window !== "undefined" && window.location?.hostname
        ? window.location.hostname.trim().replace(/\.$/, "").toLowerCase()
        : "";
    if (refHost === currentHost) {
      return null;
    }
    return refHost;
  } catch {
    return null;
  }
}

function sendCollectPayload(payload: {
  v: 1;
  path: string;
  vid: string;
  ref: string | null;
}): void {
  const body = JSON.stringify(payload);
  let sentViaBeacon = false;
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.sendBeacon === "function"
  ) {
    try {
      const blob = new Blob([body], { type: "text/plain;charset=UTF-8" });
      sentViaBeacon = navigator.sendBeacon(COLLECT_ENDPOINT, blob) === true;
    } catch {
      sentViaBeacon = false;
    }
  }
  if (!sentViaBeacon && typeof fetch === "function") {
    try {
      void Promise.resolve(
        fetch(COLLECT_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=UTF-8" },
          body,
          keepalive: true,
          credentials: "same-origin",
        }),
      ).catch(() => {});
    } catch {
      // Silent failure
    }
  }
}

function recordDisabledNavigationTransition(normalized: string): void {
  if (lastSentPath !== null && normalized !== lastSentPath) {
    lastSentPath = null;
  }
}

export function schedulePageViewTracking(pathname: string): void {
  try {
    const normalized = normalizePath(pathname);
    if (!normalized) {
      return;
    }
    if (isTrackingDisabled()) {
      optoutEpoch += 1;
      initialReferrerConsumed = true;
      if (isTrackablePath(normalized)) {
        recordDisabledNavigationTransition(normalized);
      }
      return;
    }
    if (!isTrackablePath(normalized)) {
      return;
    }
    const scheduledEpoch = optoutEpoch;
    setTimeout(() => {
      void trackPageView(pathname, scheduledEpoch);
    }, 0);
  } catch {
    // Silent failure
  }
}

export async function trackPageView(
  pathname: string,
  expectedEpoch?: number,
): Promise<void> {
  try {
    const normalized = normalizePath(pathname);
    if (!normalized) {
      return;
    }
    if (isTrackingDisabled()) {
      optoutEpoch += 1;
      initialReferrerConsumed = true;
      if (isTrackablePath(normalized)) {
        recordDisabledNavigationTransition(normalized);
      }
      return;
    }
    if (!isTrackablePath(normalized)) {
      return;
    }
    if (isEpochInvalidated(expectedEpoch)) {
      initialReferrerConsumed = true;
      recordDisabledNavigationTransition(normalized);
      return;
    }
    if (normalized === lastSentPath) {
      return;
    }
    const activeEpoch = expectedEpoch ?? optoutEpoch;
    lastSentPath = normalized;
    lastSentClaimId += 1;
    const claimId = lastSentClaimId;
    const candidateRef = initialReferrerConsumed
      ? null
      : externalReferrerHost();
    initialReferrerConsumed = true;

    const vid = await resolveVisitorIdInternal(true, activeEpoch);
    if (!vid || isEpochInvalidated(activeEpoch) || isTrackingDisabled()) {
      if (lastSentClaimId === claimId) {
        lastSentPath = null;
      }
      return;
    }
    sendCollectPayload({
      v: 1,
      path: normalized,
      vid,
      ref: candidateRef,
    });
  } catch {
    // Silent failure: analytics must never disrupt page rendering or navigation
  }
}

export function __resetTrackingStateForTests(): void {
  memoryVid = null;
  pendingVidPromise = null;
  optoutOverride = null;
  lastKnownOptout = false;
  optoutEpoch = 0;
  lastSentPath = null;
  lastSentClaimId = 0;
  initialReferrerConsumed = false;
  ensureStorageSyncListener();
}
