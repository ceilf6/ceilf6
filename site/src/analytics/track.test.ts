import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREATION_WORKS } from "../data/creationWorks";
import { notes } from "../data/notes";
import {
  __resetTrackingStateForTests,
  applyOptoutQuery,
  COLLECT_ENDPOINT,
  externalReferrerHost,
  getVisitorId,
  isTrackablePath,
  isTrackingDisabled,
  normalizePath,
  OPTOUT_STORAGE_KEY,
  trackPageView,
  VID_STORAGE_KEY,
} from "./track";

const UUID_V4_LIKE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function readBeaconJson(blobOrBody: unknown): Promise<Record<string, unknown>> {
  if (blobOrBody instanceof Blob) {
    // jsdom Blob supports .text() or FileReader / arrayBuffer
    if (typeof blobOrBody.text === "function") {
      return JSON.parse(await blobOrBody.text()) as Record<string, unknown>;
    }
    const buf = await new Response(blobOrBody).text();
    return JSON.parse(buf) as Record<string, unknown>;
  }
  return JSON.parse(String(blobOrBody)) as Record<string, unknown>;
}

describe("analytics/track", () => {
  const originalLocalStorageDesc = Object.getOwnPropertyDescriptor(
    window,
    "localStorage",
  );
  const originalReferrerDesc = Object.getOwnPropertyDescriptor(
    document,
    "referrer",
  );
  const originalLocksDesc = Object.getOwnPropertyDescriptor(navigator, "locks");
  const originalGpcDesc = Object.getOwnPropertyDescriptor(
    navigator,
    "globalPrivacyControl",
  );
  const originalDntDesc = Object.getOwnPropertyDescriptor(
    navigator,
    "doNotTrack",
  );
  const originalWinDntDesc = Object.getOwnPropertyDescriptor(
    window,
    "doNotTrack",
  );
  const originalSendBeaconDesc = Object.getOwnPropertyDescriptor(
    navigator,
    "sendBeacon",
  );

  function setDocumentReferrer(value: string) {
    Object.defineProperty(document, "referrer", {
      configurable: true,
      get: () => value,
    });
  }

  beforeEach(() => {
    window.localStorage.clear();
    __resetTrackingStateForTests();
    setDocumentReferrer("");
  });

  afterEach(() => {
    if (originalLocalStorageDesc) {
      Object.defineProperty(window, "localStorage", originalLocalStorageDesc);
    }
    if (originalReferrerDesc) {
      Object.defineProperty(document, "referrer", originalReferrerDesc);
    } else {
      setDocumentReferrer("");
    }
    if (originalLocksDesc) {
      Object.defineProperty(navigator, "locks", originalLocksDesc);
    } else {
      Reflect.deleteProperty(navigator, "locks");
    }
    if (originalGpcDesc) {
      Object.defineProperty(navigator, "globalPrivacyControl", originalGpcDesc);
    } else {
      Reflect.deleteProperty(navigator, "globalPrivacyControl");
    }
    if (originalDntDesc) {
      Object.defineProperty(navigator, "doNotTrack", originalDntDesc);
    } else {
      Reflect.deleteProperty(navigator, "doNotTrack");
    }
    if (originalWinDntDesc) {
      Object.defineProperty(window, "doNotTrack", originalWinDntDesc);
    } else {
      Reflect.deleteProperty(window, "doNotTrack");
    }
    if (originalSendBeaconDesc) {
      Object.defineProperty(navigator, "sendBeacon", originalSendBeaconDesc);
    }
    try {
      window.localStorage.clear();
    } catch {
      // ignore
    }
    vi.restoreAllMocks();
  });

  it("normalizes paths isomorphically with server/analytics/paths.py", () => {
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("///")).toBe("/");
    expect(normalizePath("/?wjh_optout=0#top")).toBe("/");
    expect(normalizePath("/Blog/?page=2#sec")).toBe("/blog");
    expect(normalizePath("/Awards/Viewer/?img=foo.png")).toBe("/awards/viewer");
    expect(normalizePath("/Workshop/TokenSig/")).toBe("/workshop/tokensig");
    expect(normalizePath("/Creation/Online/")).toBe("/creation/online");
    expect(normalizePath("/Blog/Demo_Post-1/")).toBe("/blog/Demo_Post-1");
    expect(normalizePath("/Creation/up-to-the-moon/")).toBe(
      "/creation/up-to-the-moon",
    );
    expect(normalizePath("/Creation/Online/harness-study/")).toBe(
      "/creation/online/harness-study",
    );
    expect(normalizePath("relative/path")).toBe("");
  });

  it("validates every note slug against server regex and matches trackable dynamic & static routes", () => {
    for (const p of [
      "/",
      "/awards",
      "/awards/viewer",
      "/blog",
      "/vlog",
      "/workshop",
      "/workshop/tokensig",
      "/creation",
      "/creation/online",
    ]) {
      expect(isTrackablePath(p)).toBe(true);
    }

    expect(notes.length).toBeGreaterThan(0);
    const backendNotePathRe = /^\/blog\/[-a-zA-Z0-9_]{1,120}$/;
    for (const note of notes) {
      const notePath = `/blog/${note.slug}`;
      expect(backendNotePathRe.test(notePath)).toBe(true);
      expect(isTrackablePath(notePath)).toBe(true);
      const flippedCase =
        note.slug !== note.slug.toUpperCase()
          ? note.slug.toUpperCase()
          : `${note.slug}_missing`;
      expect(isTrackablePath(`/blog/${flippedCase}`)).toBe(false);
    }

    expect(CREATION_WORKS.length).toBeGreaterThan(0);
    for (const work of CREATION_WORKS) {
      expect(isTrackablePath(`/creation/${work.slug}`)).toBe(true);
      expect(isTrackablePath(`/creation/${work.slug.toUpperCase()}`)).toBe(
        false,
      );
    }

    expect(isTrackablePath("/creation/online/harness-study")).toBe(true);
    expect(isTrackablePath("/creation/online/Invalid_Slug")).toBe(false);
    expect(isTrackablePath("/blog/no-such-note-ever")).toBe(false);
    expect(isTrackablePath("/creation/no-such-work-ever")).toBe(false);

    for (const untrackable of [
      "/blog.html",
      "/vlog.html",
      "/viewer",
      "/viewer.html",
      "/tokensig",
      "/index.html",
      "/unknown-route",
    ]) {
      expect(isTrackablePath(untrackable)).toBe(false);
    }
  });

  it("generates, persists, and reuses vid; falls back to stable memory vid when storage throws", async () => {
    const v1 = await getVisitorId();
    expect(v1).toMatch(UUID_V4_LIKE_RE);
    expect(window.localStorage.getItem(VID_STORAGE_KEY)).toBe(v1);

    __resetTrackingStateForTests();
    const v2 = await getVisitorId();
    expect(v2).toBe(v1);

    // Malformed stored vid is replaced
    window.localStorage.setItem(VID_STORAGE_KEY, "not-a-uuid");
    __resetTrackingStateForTests();
    const v3 = await getVisitorId();
    expect(v3).toMatch(UUID_V4_LIKE_RE);
    expect(v3).not.toBe("not-a-uuid");

    // Storage throws SecurityError -> stable in-memory vid within document lifetime
    __resetTrackingStateForTests();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
    const mem1 = await getVisitorId();
    const mem2 = await getVisitorId();
    expect(mem1).toMatch(UUID_V4_LIKE_RE);
    expect(mem2).toBe(mem1);
  });

  it("coordinates interleaved first-visit initialization across two module instances via navigator.locks", async () => {
    let lockChain: Promise<unknown> = Promise.resolve();
    const lockCalls: string[] = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request<T>(name: string, cb: () => Promise<T> | T): Promise<T> {
          lockCalls.push(name);
          const next = lockChain.then(async () => {
            await new Promise((r) => setTimeout(r, 5));
            return cb();
          });
          lockChain = next.catch(() => {});
          return next;
        },
      },
    });

    vi.resetModules();
    const tabA = await import("./track");
    vi.resetModules();
    const tabB = await import("./track");
    expect(tabA.getVisitorId).not.toBe(tabB.getVisitorId);

    const [vidA, vidB] = await Promise.all([
      tabA.getVisitorId(),
      tabB.getVisitorId(),
    ]);
    expect(vidA).toMatch(UUID_V4_LIKE_RE);
    expect(vidB).toBe(vidA);
    expect(lockCalls).toEqual([VID_STORAGE_KEY, VID_STORAGE_KEY]);
  });

  it("degrades cleanly when navigator.locks is absent", async () => {
    Reflect.deleteProperty(navigator, "locks");
    const vid = await getVisitorId();
    expect(vid).toMatch(UUID_V4_LIKE_RE);
  });

  it("clears optoutOverride after successful persistence and syncs optout across dual tabs via storage event", async () => {
    const beaconSpy = vi
      .spyOn(navigator, "sendBeacon")
      .mockImplementation(() => true);

    vi.resetModules();
    const tabA = await import("./track");
    vi.resetModules();
    const tabB = await import("./track");

    // Tab A boots with ?wjh_optout=0; after successful persistence optoutOverride MUST clear to null
    tabA.applyOptoutQuery("?wjh_optout=0");
    await tabA.trackPageView("/");
    expect(beaconSpy).toHaveBeenCalledTimes(1);

    // Tab B opts out and fires cross-tab StorageEvent
    tabB.applyOptoutQuery("?wjh_optout=1");
    expect(window.localStorage.getItem(OPTOUT_STORAGE_KEY)).toBe("1");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: OPTOUT_STORAGE_KEY,
        newValue: "1",
      }),
    );

    // Tab A's next navigation MUST NOT report!
    await tabA.trackPageView("/blog");
    expect(beaconSpy).toHaveBeenCalledTimes(1);

    // Tab B restores tracking (?wjh_optout=0) and fires StorageEvent
    tabB.applyOptoutQuery("?wjh_optout=0");
    expect(window.localStorage.getItem(OPTOUT_STORAGE_KEY)).toBeNull();
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: OPTOUT_STORAGE_KEY,
        newValue: null,
      }),
    );

    // Tab A resumes reporting on next navigation!
    await tabA.trackPageView("/awards");
    expect(beaconSpy).toHaveBeenCalledTimes(2);
  });

  it("honors GPC, DNT, stored optout, and in-memory optoutOverride when storage throws", async () => {
    const beaconSpy = vi
      .spyOn(navigator, "sendBeacon")
      .mockImplementation(() => true);

    Object.defineProperty(navigator, "globalPrivacyControl", {
      configurable: true,
      value: true,
    });
    expect(isTrackingDisabled()).toBe(true);
    await trackPageView("/");
    expect(beaconSpy).not.toHaveBeenCalled();

    Reflect.deleteProperty(navigator, "globalPrivacyControl");
    Object.defineProperty(navigator, "doNotTrack", {
      configurable: true,
      value: "1",
    });
    expect(isTrackingDisabled()).toBe(true);
    await trackPageView("/blog");
    expect(beaconSpy).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, "doNotTrack");

    // Storage throws SecurityError + ?wjh_optout=1 -> consecutive navigations never report; ?wjh_optout=0 restores
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
    applyOptoutQuery("?wjh_optout=1");
    expect(isTrackingDisabled()).toBe(true);
    await trackPageView("/");
    await trackPageView("/blog");
    await trackPageView("/awards");
    expect(beaconSpy).not.toHaveBeenCalled();

    applyOptoutQuery("?wjh_optout=0");
    expect(isTrackingDisabled()).toBe(false);
    await trackPageView("/awards");
    expect(beaconSpy).toHaveBeenCalledTimes(1);
  });

  it("sends text/plain beacon payload with external referrer hostname only once, and falls back to fetch", async () => {
    setDocumentReferrer("https://News.YCombinator.com/item?id=42");
    expect(externalReferrerHost()).toBe("news.ycombinator.com");

    const beaconCalls: Array<{ url: string; data: unknown }> = [];
    vi.spyOn(navigator, "sendBeacon").mockImplementation((url, data) => {
      beaconCalls.push({ url: String(url), data });
      return true;
    });

    await trackPageView("/Blog/?utm=1");
    expect(beaconCalls).toHaveLength(1);
    expect(beaconCalls[0].url).toBe(COLLECT_ENDPOINT);
    expect((beaconCalls[0].data as Blob).type.toLowerCase()).toBe(
      "text/plain;charset=utf-8",
    );
    const firstPayload = await readBeaconJson(beaconCalls[0].data);
    expect(Object.keys(firstPayload).sort()).toEqual(["path", "ref", "v", "vid"]);
    expect(firstPayload).toMatchObject({
      v: 1,
      path: "/blog",
      ref: "news.ycombinator.com",
    });

    // Second page navigation must send ref: null even though document.referrer still points to external page
    await trackPageView("/awards");
    expect(beaconCalls).toHaveLength(2);
    const secondPayload = await readBeaconJson(beaconCalls[1].data);
    expect(secondPayload.path).toBe("/awards");
    expect(secondPayload.ref).toBeNull();
    expect(secondPayload.vid).toBe(firstPayload.vid);

    // Same-origin referrer returns null
    setDocumentReferrer(`${window.location.origin}/blog`);
    expect(externalReferrerHost()).toBeNull();

    // When sendBeacon returns false (or is absent), falls back to fetch with keepalive & same-origin
    vi.spyOn(navigator, "sendBeacon").mockImplementation(() => false);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("offline"));

    await expect(trackPageView("/vlog")).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [fetchUrl, fetchInit] = fetchSpy.mock.calls[0];
    expect(fetchUrl).toBe(COLLECT_ENDPOINT);
    expect(fetchInit).toMatchObject({
      method: "POST",
      keepalive: true,
      credentials: "same-origin",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
    });
    const fallbackPayload = JSON.parse(String(fetchInit?.body)) as Record<
      string,
      unknown
    >;
    expect(fallbackPayload.path).toBe("/vlog");
    expect(fallbackPayload.ref).toBeNull();
  });
});
