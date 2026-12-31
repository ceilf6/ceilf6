import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
  schedulePageViewTracking,
  STATIC_WHITELIST_PATHS,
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

  it("normalizes paths, decodes percent-encoded segments, canonicalizes creation slugs, and enforces cross-language parity with server/analytics/paths.py", () => {
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("///")).toBe("/");
    expect(normalizePath("/?wjh_optout=0#top")).toBe("/");
    expect(normalizePath("/Blog/?page=2#sec")).toBe("/blog");
    expect(normalizePath("/Awards/Viewer/?img=foo.png")).toBe("/awards/viewer");
    expect(normalizePath("/awards/v%69ewer")).toBe("/awards/viewer");
    expect(normalizePath("/viewer%2F")).toBe("/viewer%2f");
    expect(normalizePath("/Workshop/TokenSig/")).toBe("/workshop/tokensig");
    expect(normalizePath("/Creation/Online/")).toBe("/creation/online");
    expect(normalizePath("/Creation/Harness-Study/")).toBe(
      "/creation/harness-study",
    );
    expect(normalizePath("/Creation/Random/")).toBe("/creation/random");
    expect(normalizePath("/Blog/Demo_Post-1/")).toBe("/blog/Demo_Post-1");
    expect(normalizePath("/Creation/up-to-the-moon/")).toBe(
      "/creation/up-to-the-moon",
    );
    expect(normalizePath("/Creation/Up-To-The-Moon/")).toBe(
      "/creation/up-to-the-moon",
    );
    expect(normalizePath("/Creation/Online/harness-study/")).toBe(
      "/creation/online/harness-study",
    );
    expect(normalizePath("relative/path")).toBe("");

    // Cross-language parity guard against site/server/analytics/paths.py, comments/models.py, comments/slugs.py, and creation/models.py:
    // executes backend's actual `normalize_path` AND `is_syntactically_trackable_path` ASTs!
    const serverDir = resolve(import.meta.dirname, "../../server");
    const pathsPyPath = resolve(serverDir, "analytics/paths.py");
    const commentsModelsPath = resolve(serverDir, "comments/models.py");
    const commentsSlugsPath = resolve(serverDir, "comments/slugs.py");
    const creationModelsPath = resolve(serverDir, "creation/models.py");
    expect(readFileSync(commentsModelsPath, "utf-8")).toContain(
      "MAX_NOTE_SLUG_LENGTH = 120",
    );
    expect(readFileSync(commentsSlugsPath, "utf-8")).toContain(
      'r"^[a-z0-9]+(?:-[a-z0-9]+)*$"',
    );

    const slug64 = `a${"b".repeat(62)}c`;
    const slug65 = `a${"b".repeat(63)}c`;
    const rawInputsToCheck = [
      "/",
      "///",
      "/?a=1#h",
      "/Blog/",
      "/Awards/Viewer/",
      "/awards/v%69ewer",
      "/viewer%2F",
      "/Workshop/TokenSig/",
      "/Creation/Online/",
      "/Creation/Harness-Study/",
      "/Creation/Random/",
      ...notes.map((n) => `/blog/${n.slug}`),
      ...CREATION_WORKS.map((w) => `/creation/${w.slug}`),
      ...CREATION_WORKS.map((w) => `/Creation/${w.slug.toUpperCase()}`),
      "/creation/online/a",
      `/creation/online/${slug64}`,
      `/creation/online/${slug65}`,
      "/creation/online/-bad",
      "/creation/online/bad-",
      "/creation/online/Bad_Slug",
      "/creation/live/harness-study",
      "/blog.html",
      "relative/path",
    ];
    const normalizedCandidates = Array.from(
      new Set([
        ...STATIC_WHITELIST_PATHS,
        ...rawInputsToCheck.map((v) => normalizePath(v)).filter(Boolean),
      ]),
    );

    const pyCheckScript = [
      "import ast, json, re, sys",
      "paths_src = open(sys.argv[1], encoding='utf-8').read()",
      "c_models = open(sys.argv[2], encoding='utf-8').read()",
      "c_slugs = open(sys.argv[3], encoding='utf-8').read()",
      "cr_models = open(sys.argv[4], encoding='utf-8').read()",
      "ns = {'re': re}",
      "for src, wanted in [",
      "    (c_models, {'MAX_NOTE_SLUG_LENGTH'}),",
      "    (c_slugs, {'CREATION_COMMENT_SLUG_PREFIX', 'MAX_CREATION_STEM_LENGTH', 'RESERVED_CREATION_SLUGS', 'VALID_CREATION_STEM_RE'}),",
      "    (cr_models, {'SESSION_SLUG_RE'}),",
      "]:",
      "    for node in ast.parse(src).body:",
      "        t = node.targets[0].id if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) else (node.target.id if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) else None)",
      "        if t in wanted:",
      "            val = node.value",
      "            ns[t] = eval(compile(ast.Expression(val), '<dep>', 'eval'), ns)",
      "for node in ast.parse(paths_src).body:",
      "    t = node.targets[0].id if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) else (node.target.id if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) else None)",
      "    if t in {'STATIC_WHITELIST_PATHS', 'NOTE_PATH_RE', 'CREATION_WORK_PATH_RE', 'CREATION_ONLINE_PATH_RE'}:",
      "        ns[t] = eval(compile(ast.Expression(node.value), '<paths>', 'eval'), ns)",
      "    elif isinstance(node, ast.FunctionDef) and node.name in {'normalize_path', 'is_syntactically_trackable_path'}:",
      "        exec(compile(ast.Module([node], []), '<paths>', 'exec'), ns)",
      "cands = json.loads(sys.argv[5])",
      "print(json.dumps({",
      "    'static': sorted(ns['STATIC_WHITELIST_PATHS']),",
      "    'norm': {c: ns['normalize_path'](c) for c in cands},",
      "    'syntactic': {c: ns['is_syntactically_trackable_path'](c) for c in cands},",
      "}))",
    ].join("\n");
    const pyOut = JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          pyCheckScript,
          pathsPyPath,
          commentsModelsPath,
          commentsSlugsPath,
          creationModelsPath,
          JSON.stringify(normalizedCandidates),
        ],
        { encoding: "utf-8" },
      ),
    ) as {
      static: string[];
      norm: Record<string, string>;
      syntactic: Record<string, boolean>;
    };

    expect([...STATIC_WHITELIST_PATHS].sort()).toEqual(pyOut.static);
    for (const cand of normalizedCandidates) {
      // Backend normalize_path is strictly idempotent on every frontend-normalized output
      expect(pyOut.norm[cand], `idempotent norm for ${cand}`).toBe(cand);
      if (isTrackablePath(cand)) {
        // Every path frontend considers trackable MUST pass backend syntactic admissibility!
        expect(pyOut.syntactic[cand], `backend syntactic for ${cand}`).toBe(
          true,
        );
      }
    }
    // Online session dynamic route boundary parity (1, 64, 65 chars, leading/trailing hyphen, wrong prefix)
    expect(isTrackablePath("/creation/online/a")).toBe(true);
    expect(isTrackablePath(`/creation/online/${slug64}`)).toBe(true);
    for (const rejectedOnline of [
      `/creation/online/${slug65}`,
      "/creation/online/-bad",
      "/creation/online/bad-",
      "/creation/online/Bad_Slug",
      "/creation/live/harness-study",
    ]) {
      expect(isTrackablePath(rejectedOnline)).toBe(false);
      expect(pyOut.syntactic[rejectedOnline]).toBe(false);
    }
  });

  it("validates every note slug against server regex and matches trackable dynamic & static routes", () => {
    for (const p of [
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
    ]) {
      expect(isTrackablePath(p)).toBe(true);
    }
    expect(isTrackablePath(normalizePath("/awards/v%69ewer"))).toBe(true);
    expect(isTrackablePath(normalizePath("/viewer%2F"))).toBe(false);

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
      // Mixed-case creation URLs resolve to canonical lowercase stem via normalizePath
      expect(
        isTrackablePath(normalizePath(`/Creation/${work.slug.toUpperCase()}`)),
      ).toBe(true);
      expect(normalizePath(`/Creation/${work.slug.toUpperCase()}`)).toBe(
        `/creation/${work.slug}`,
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

    // Transient getItem failure while setItem remains functional MUST NOT overwrite existing stored VID!
    const backing = new Map<string, string>([
      [VID_STORAGE_KEY, "11111111-2222-4333-8444-555555555555"],
    ]);
    let failGetVid = true;
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        length: 1,
        clear: () => backing.clear(),
        key: () => null,
        getItem: (key: string) => {
          if (failGetVid && key === VID_STORAGE_KEY) {
            throw new DOMException("Transient read error", "SecurityError");
          }
          return backing.get(key) ?? null;
        },
        setItem: (key: string, val: string) => {
          backing.set(key, val);
        },
        removeItem: (key: string) => {
          backing.delete(key);
        },
      } as unknown as Storage,
    });
    __resetTrackingStateForTests();
    const transientVid = await getVisitorId();
    expect(transientVid).toMatch(UUID_V4_LIKE_RE);
    expect(transientVid).not.toBe("11111111-2222-4333-8444-555555555555");
    failGetVid = false;
    // Underlying persisted VID was NOT overwritten!
    expect(backing.get(VID_STORAGE_KEY)).toBe(
      "11111111-2222-4333-8444-555555555555",
    );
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

  it("degrades cleanly when navigator.locks is absent, its getter throws SecurityError, or request throws/rejects", async () => {
    const beaconSpy = vi
      .spyOn(navigator, "sendBeacon")
      .mockImplementation(() => true);

    Reflect.deleteProperty(navigator, "locks");
    const vid = await getVisitorId();
    expect(vid).toMatch(UUID_V4_LIKE_RE);

    // 1. navigator.locks getter throws synchronously -> must NOT poison pendingVidPromise!
    __resetTrackingStateForTests();
    window.localStorage.clear();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      get() {
        throw new DOMException("Locks blocked", "SecurityError");
      },
    });
    await trackPageView("/");
    expect(beaconSpy).toHaveBeenCalledTimes(1);

    // Restore normal locks and navigate to /blog -> continues reporting!
    Reflect.deleteProperty(navigator, "locks");
    await trackPageView("/blog");
    expect(beaconSpy).toHaveBeenCalledTimes(2);

    // 2. locks.request throws synchronously
    __resetTrackingStateForTests();
    window.localStorage.clear();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request() {
          throw new DOMException("Sync error", "SecurityError");
        },
      },
    });
    await trackPageView("/awards");
    expect(beaconSpy).toHaveBeenCalledTimes(3);

    // 3. locks.request rejects asynchronously
    __resetTrackingStateForTests();
    window.localStorage.clear();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request() {
          return Promise.reject(new DOMException("Async error", "SecurityError"));
        },
      },
    });
    await trackPageView("/vlog");
    expect(beaconSpy).toHaveBeenCalledTimes(4);
  });

  it("aborts VID persistence and beacon send if opt-out occurs while awaiting navigator.locks, and does not suppress revisit after optout navigation", async () => {
    const beaconSpy = vi
      .spyOn(navigator, "sendBeacon")
      .mockImplementation(() => true);

    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        async request<T>(_name: string, cb: () => Promise<T> | T): Promise<T> {
          await lockGate;
          return cb();
        },
      },
    });

    const pendingTrack = trackPageView("/");
    // Another tab opts out BEFORE the Web Lock is granted!
    window.localStorage.setItem(OPTOUT_STORAGE_KEY, "1");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: OPTOUT_STORAGE_KEY,
        newValue: "1",
      }),
    );
    releaseLock();
    await pendingTrack;

    expect(beaconSpy).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(VID_STORAGE_KEY)).toBeNull();

    // Now clear lock stub, opt back in, visit / (1), opt out, visit /blog (suppressed), opt back in, revisit / (2)!
    Reflect.deleteProperty(navigator, "locks");
    applyOptoutQuery("?wjh_optout=0");
    await trackPageView("/");
    expect(beaconSpy).toHaveBeenCalledTimes(1);

    applyOptoutQuery("?wjh_optout=1");
    await trackPageView("/blog");
    expect(beaconSpy).toHaveBeenCalledTimes(1);

    applyOptoutQuery("?wjh_optout=0");
    await trackPageView("/");
    expect(beaconSpy).toHaveBeenCalledTimes(2);

    // Delayed timer scheduled DURING opt-out MUST NOT retroactively report if opt-in happens before timer fires!
    __resetTrackingStateForTests();
    window.localStorage.clear();
    beaconSpy.mockClear();
    vi.useFakeTimers();
    try {
      applyOptoutQuery("?wjh_optout=1");
      schedulePageViewTracking("/blog");
      applyOptoutQuery("?wjh_optout=0");
      await vi.runAllTimersAsync();
      expect(beaconSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }

    // Toggle opt-out -> opt-in while awaiting Web Lock MUST ALSO invalidate the pre-optout pending task!
    __resetTrackingStateForTests();
    window.localStorage.clear();
    beaconSpy.mockClear();
    let releaseToggleGate!: () => void;
    const toggleGate = new Promise<void>((resolve) => {
      releaseToggleGate = resolve;
    });
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        async request<T>(_name: string, cb: () => Promise<T> | T): Promise<T> {
          await toggleGate;
          return cb();
        },
      },
    });
    const inFlight = trackPageView("/");
    window.localStorage.setItem(OPTOUT_STORAGE_KEY, "1");
    window.dispatchEvent(
      new StorageEvent("storage", { key: OPTOUT_STORAGE_KEY, newValue: "1" }),
    );
    window.localStorage.removeItem(OPTOUT_STORAGE_KEY);
    window.dispatchEvent(
      new StorageEvent("storage", { key: OPTOUT_STORAGE_KEY, newValue: null }),
    );
    releaseToggleGate();
    await inFlight;
    expect(beaconSpy).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(VID_STORAGE_KEY)).toBeNull();

    // 1. Initial landing under opt-out MUST consume external referrer so later opt-in navigation sends ref: null!
    Reflect.deleteProperty(navigator, "locks");
    __resetTrackingStateForTests();
    window.localStorage.clear();
    const capturedPayloads: Array<Record<string, unknown>> = [];
    beaconSpy.mockImplementation((_url, data) => {
      void readBeaconJson(data).then((p) => capturedPayloads.push(p));
      return true;
    });
    beaconSpy.mockClear();
    setDocumentReferrer("https://news.example.org/story");
    applyOptoutQuery("?wjh_optout=1");
    schedulePageViewTracking("/");
    window.localStorage.removeItem(OPTOUT_STORAGE_KEY);
    window.dispatchEvent(
      new StorageEvent("storage", { key: OPTOUT_STORAGE_KEY, newValue: null }),
    );
    await trackPageView("/blog");
    await new Promise((r) => setTimeout(r, 10));
    expect(beaconSpy).toHaveBeenCalledTimes(1);
    expect(capturedPayloads[0]).toMatchObject({ path: "/blog", ref: null });

    // 2. Timer scheduled for /blog after / was sent, invalidated by opt-out -> opt-in before timer runs,
    //    MUST NOT report /blog AND MUST reset lastSentPath so revisiting / reports / a second time!
    __resetTrackingStateForTests();
    window.localStorage.clear();
    capturedPayloads.length = 0;
    beaconSpy.mockClear();
    setDocumentReferrer("");
    vi.useFakeTimers();
    try {
      await trackPageView("/");
      expect(beaconSpy).toHaveBeenCalledTimes(1);

      schedulePageViewTracking("/blog");
      window.localStorage.setItem(OPTOUT_STORAGE_KEY, "1");
      window.dispatchEvent(
        new StorageEvent("storage", { key: OPTOUT_STORAGE_KEY, newValue: "1" }),
      );
      window.localStorage.removeItem(OPTOUT_STORAGE_KEY);
      window.dispatchEvent(
        new StorageEvent("storage", { key: OPTOUT_STORAGE_KEY, newValue: null }),
      );
      await vi.runAllTimersAsync();
      expect(beaconSpy).toHaveBeenCalledTimes(1);

      await trackPageView("/");
      expect(beaconSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(capturedPayloads.map((p) => p.path)).toEqual(["/", "/"]);

    // 3. Opted-out landing on untrackable error page (/creation/online/Bad_Slug) ALSO consumes referrer!
    __resetTrackingStateForTests();
    window.localStorage.clear();
    capturedPayloads.length = 0;
    beaconSpy.mockClear();
    setDocumentReferrer("https://news.example.org/story");
    applyOptoutQuery("?wjh_optout=1");
    schedulePageViewTracking("/creation/online/Bad_Slug");
    window.localStorage.removeItem(OPTOUT_STORAGE_KEY);
    window.dispatchEvent(
      new StorageEvent("storage", { key: OPTOUT_STORAGE_KEY, newValue: null }),
    );
    await trackPageView("/creation/online");
    await new Promise((r) => setTimeout(r, 10));
    expect(beaconSpy).toHaveBeenCalledTimes(1);
    expect(capturedPayloads[0]).toMatchObject({
      path: "/creation/online",
      ref: null,
    });

    // 4. Unrelated sessionStorage clear event MUST NOT clear in-memory optoutOverride when persistence failed!
    __resetTrackingStateForTests();
    beaconSpy.mockClear();
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: {
        length: 0,
        clear() {},
        key: () => null,
        getItem: () => null,
        setItem() {
          throw new DOMException("Quota", "QuotaExceededError");
        },
        removeItem() {},
      } as unknown as Storage,
    });
    applyOptoutQuery("?wjh_optout=1");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: null,
        storageArea: window.sessionStorage,
      }),
    );
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(isTrackingDisabled()).toBe(true);
    await trackPageView("/blog");
    expect(beaconSpy).not.toHaveBeenCalled();
    if (originalLocalStorageDesc) {
      Object.defineProperty(window, "localStorage", originalLocalStorageDesc);
    }

    // 5. Stale invalidated task rollback MUST NOT wipe a newer epoch task's claim on the same path!
    __resetTrackingStateForTests();
    window.localStorage.clear();
    capturedPayloads.length = 0;
    beaconSpy.mockClear();
    let releaseSamePathLock!: () => void;
    const samePathGate = new Promise<void>((resolve) => {
      releaseSamePathLock = resolve;
    });
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        async request<T>(_name: string, cb: () => Promise<T> | T): Promise<T> {
          await samePathGate;
          return cb();
        },
      },
    });
    const staleTask = trackPageView("/blog");
    applyOptoutQuery("?wjh_optout=1");
    await trackPageView("/");
    applyOptoutQuery("?wjh_optout=0");
    const freshTask = trackPageView("/blog");
    releaseSamePathLock();
    await Promise.all([staleTask, freshTask]);
    await trackPageView("/Blog/");
    expect(beaconSpy).toHaveBeenCalledTimes(1);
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

    // Refreshing an older tab that originally booted via `/?foo=1&wjh_optout=0#top` MUST NOT
    // undo a subsequent `/?wjh_optout=1` opt-out because `wjh_optout` was stripped via replaceState!
    window.history.replaceState(
      { preservedState: 42 },
      "",
      "/?foo=1&wjh_optout=0&bar=2#top",
    );
    tabA.applyOptoutQuery(window.location.search);
    expect(window.location.search).toBe("?foo=1&bar=2");
    expect(window.location.hash).toBe("#top");
    expect(window.history.state).toEqual({ preservedState: 42 });

    // User subsequently opts out in Tab B
    tabB.applyOptoutQuery("?wjh_optout=1");
    expect(window.localStorage.getItem(OPTOUT_STORAGE_KEY)).toBe("1");

    // Simulating a reload of Tab A using its current cleaned `window.location.search` keeps opt-out intact!
    vi.resetModules();
    const tabAReloaded = await import("./track");
    tabAReloaded.applyOptoutQuery(window.location.search);
    expect(window.localStorage.getItem(OPTOUT_STORAGE_KEY)).toBe("1");
    expect(tabAReloaded.isTrackingDisabled()).toBe(true);
    await tabAReloaded.trackPageView("/");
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

    // Restricted getter on navigator.doNotTrack / globalPrivacyControl MUST NOT bypass active optout!
    applyOptoutQuery("?wjh_optout=1");
    Object.defineProperty(navigator, "doNotTrack", {
      configurable: true,
      get() {
        throw new DOMException("Restricted", "SecurityError");
      },
    });
    Object.defineProperty(navigator, "globalPrivacyControl", {
      configurable: true,
      get() {
        throw new DOMException("Restricted", "SecurityError");
      },
    });
    expect(isTrackingDisabled()).toBe(true);
    await trackPageView("/");
    expect(beaconSpy).not.toHaveBeenCalled();
    Reflect.deleteProperty(navigator, "doNotTrack");
    Reflect.deleteProperty(navigator, "globalPrivacyControl");
    applyOptoutQuery("?wjh_optout=0");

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

    // Persisting ?wjh_optout=1 succeeds first, then subsequent getItem throws SecurityError -> MUST stay opted-out!
    if (originalLocalStorageDesc) {
      Object.defineProperty(window, "localStorage", originalLocalStorageDesc);
    }
    window.localStorage.clear();
    __resetTrackingStateForTests();
    beaconSpy.mockClear();
    applyOptoutQuery("?wjh_optout=1");
    expect(window.localStorage.getItem(OPTOUT_STORAGE_KEY)).toBe("1");
    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("Transient read block", "SecurityError");
    });
    expect(isTrackingDisabled()).toBe(true);
    await trackPageView("/");
    expect(beaconSpy).not.toHaveBeenCalled();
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

    // Same-origin referrer, sibling bare/www site host, and IPv4/IPv6 literals all return null
    setDocumentReferrer(`${window.location.origin}/blog`);
    expect(externalReferrerHost()).toBeNull();
    setDocumentReferrer("https://wangjinghong.com/blog");
    expect(externalReferrerHost()).toBeNull();
    setDocumentReferrer("https://www.wangjinghong.com/blog");
    expect(externalReferrerHost()).toBeNull();
    setDocumentReferrer(`https://${[192, 0, 2, 1].join(".")}/`);
    expect(externalReferrerHost()).toBeNull();
    setDocumentReferrer("https://[2001:db8::1]/");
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
