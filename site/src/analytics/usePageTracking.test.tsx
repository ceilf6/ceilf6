import { Children, StrictMode, isValidElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Navigate, useNavigate } from "react-router";
import App, { AppRoutes } from "../App";
import { CREATION_WORKS } from "../data/creationWorks";
import { notes } from "../data/notes";
import {
  __resetTrackingStateForTests,
  COLLECT_ENDPOINT,
  isTrackablePath,
  normalizePath,
} from "./track";
import { usePageTracking } from "./usePageTracking";

async function parseBeaconBody(raw: unknown): Promise<{
  v: number;
  path: string;
  vid: string;
  ref: string | null;
}> {
  if (raw instanceof Blob) {
    if (typeof raw.text === "function") {
      return JSON.parse(await raw.text());
    }
    return JSON.parse(await new Response(raw).text());
  }
  return JSON.parse(String(raw));
}

function HarnessPage({ nextTo }: { nextTo?: string }) {
  usePageTracking();
  const navigate = useNavigate();
  return (
    <div>
      {nextTo && (
        <button type="button" onClick={() => navigate(nextTo)}>
          go
        </button>
      )}
    </div>
  );
}

describe("analytics/usePageTracking & App integration", () => {
  const originalLocalStorageDesc = Object.getOwnPropertyDescriptor(
    window,
    "localStorage",
  );
  const originalReferrerDesc = Object.getOwnPropertyDescriptor(
    document,
    "referrer",
  );
  let sentBeacons: Array<{ url: string; data: unknown }> = [];

  function setReferrer(url: string) {
    Object.defineProperty(document, "referrer", {
      configurable: true,
      get: () => url,
    });
  }

  function stubAppFetch() {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: null,
              csrfToken: "test-csrf",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/notes/")) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], nextBefore: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url.startsWith("/api/creation/sessions")) {
        return Promise.resolve(
          new Response(JSON.stringify({ sessions: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (url.startsWith("/assets/") && url.endsWith(".svg")) {
        return new Promise<Response>(() => {});
      }
      return Promise.reject(new Error(`Unexpected test fetch: ${url}`));
    });
  }

  beforeEach(() => {
    sentBeacons = [];
    window.localStorage.clear();
    sessionStorage.clear();
    __resetTrackingStateForTests();
    setReferrer("");
    stubAppFetch();
    vi.spyOn(navigator, "sendBeacon").mockImplementation((url, data) => {
      sentBeacons.push({ url: String(url), data });
      return true;
    });
  });

  afterEach(async () => {
    cleanup();
    await vi.dynamicImportSettled();
    if (originalLocalStorageDesc) {
      Object.defineProperty(window, "localStorage", originalLocalStorageDesc);
    }
    if (originalReferrerDesc) {
      Object.defineProperty(document, "referrer", originalReferrerDesc);
    } else {
      setReferrer("");
    }
    try {
      window.localStorage.clear();
    } catch {
      // ignore
    }
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("reports initial landing exactly once under React StrictMode (even while SplashScreen is active)", async () => {
    setReferrer("https://github.com/ceilf6");
    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/"]}>
          <App />
        </MemoryRouter>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(sentBeacons).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(sentBeacons).toHaveLength(1);
    expect(sentBeacons[0].url).toBe(COLLECT_ENDPOINT);
    const payload = await parseBeaconBody(sentBeacons[0].data);
    expect(payload.path).toBe("/");
    expect(payload.ref).toBe("github.com");
  });

  it("reports A -> B -> C (3 times) and A -> B -> A (3 times), without duplicating ?img= query changes", async () => {
    let navFn!: ReturnType<typeof useNavigate>;
    function NavProbe() {
      navFn = useNavigate();
      return null;
    }

    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/"]}>
          <NavProbe />
          <App />
        </MemoryRouter>
      </StrictMode>,
    );

    await waitFor(() => expect(sentBeacons).toHaveLength(1));

    // A (/) -> B (/blog) -> C (/awards/viewer?img=a)
    act(() => navFn("/blog"));
    await waitFor(() => expect(sentBeacons).toHaveLength(2));

    act(() => navFn("/awards/viewer?img=one.jpg"));
    await waitFor(() => expect(sentBeacons).toHaveLength(3));

    // Changing only ?img= on /awards/viewer must NOT report again
    act(() => navFn("/awards/viewer?img=two.jpg"));
    await new Promise((r) => setTimeout(r, 25));
    expect(sentBeacons).toHaveLength(3);

    // Back to A (/) -> reports a 4th time (proving A -> B -> A is not suppressed!)
    act(() => navFn("/"));
    await waitFor(() => expect(sentBeacons).toHaveLength(4));

    const paths = await Promise.all(
      sentBeacons.map(async (b) => (await parseBeaconBody(b.data)).path),
    );
    expect(paths).toEqual(["/", "/blog", "/awards/viewer", "/"]);
  });

  it("executes scheduled tracking callback even if component unmounts before timer fires", async () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={["/vlog"]}>
        <HarnessPage />
      </MemoryRouter>,
    );
    unmount();

    await waitFor(() => expect(sentBeacons).toHaveLength(1));
    const payload = await parseBeaconBody(sentBeacons[0].data);
    expect(payload.path).toBe("/vlog");
  });

  it("skips redirect routes and unknown note slugs, reporting only final destination with external referrer preserved", async () => {
    setReferrer("https://news.ycombinator.com/item?id=1");
    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/blog/no-such-note-404"]}>
          <App />
        </MemoryRouter>
      </StrictMode>,
    );

    await waitFor(() => expect(sentBeacons).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(sentBeacons).toHaveLength(1);

    const payload = await parseBeaconBody(sentBeacons[0].data);
    expect(payload.path).toBe("/blog");
    expect(payload.ref).toBe("news.ycombinator.com");
  });

  it("reports canonical paths when landing on percent-encoded static routes or mixed-case creation work URLs", async () => {
    let navFn!: ReturnType<typeof useNavigate>;
    function NavProbe() {
      navFn = useNavigate();
      return null;
    }

    render(
      <StrictMode>
        <MemoryRouter initialEntries={["/awards/v%69ewer"]}>
          <NavProbe />
          <App />
        </MemoryRouter>
      </StrictMode>,
    );

    await waitFor(() => expect(sentBeacons).toHaveLength(1));
    expect((await parseBeaconBody(sentBeacons[0].data)).path).toBe(
      "/awards/viewer",
    );

    const mixedCaseWork = `/Creation/${CREATION_WORKS[0].slug.toUpperCase()}`;
    act(() => navFn(mixedCaseWork));
    await waitFor(() => expect(sentBeacons).toHaveLength(2));
    expect((await parseBeaconBody(sentBeacons[1].data)).path).toBe(
      `/creation/${CREATION_WORKS[0].slug}`,
    );
  });

  it("keeps AppRoutes non-redirect routes 100% trackable and redirect routes 100% untrackable", () => {
    const tree = AppRoutes({}) as ReactElement<{ children: ReactElement[] }>;
    const routeElements = Children.toArray(tree.props.children).filter(
      isValidElement,
    ) as Array<ReactElement<{ path: string; element: ReactElement }>>;

    expect(routeElements.length).toBeGreaterThan(10);

    const sampleSlugByPattern: Record<string, string> = {
      "/blog/:slug": `/blog/${notes[0].slug}`,
      "/creation/:slug": `/creation/${CREATION_WORKS[0].slug}`,
      "/creation/online/:slug": "/creation/online/harness-study",
    };

    for (const routeEl of routeElements) {
      const routePath = routeEl.props.path;
      const targetEl = routeEl.props.element;
      const targetType = targetEl.type;
      const targetName =
        typeof targetType === "function" ? targetType.name : "";
      const isRedirectRoute =
        targetType === Navigate ||
        targetName === "LegacyViewerRedirect" ||
        targetName === "LegacyTokenSigRedirect";

      const concretePath =
        routePath === "*"
          ? "/unmatched-wildcard-probe"
          : (sampleSlugByPattern[routePath] ?? routePath);

      expect(
        isTrackablePath(normalizePath(concretePath)),
        `Route ${routePath} (concrete: ${concretePath}, redirect=${isRedirectRoute})`,
      ).toBe(!isRedirectRoute);
    }
  });

  it("main.tsx renders and reports once with in-memory vid when localStorage throws SecurityError without optout", async () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    });
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = '<div id="root"></div>';

    vi.resetModules();
    stubAppFetch();
    vi.spyOn(navigator, "sendBeacon").mockImplementation((url, data) => {
      sentBeacons.push({ url: String(url), data });
      return true;
    });

    await import("../main");

    await waitFor(() => {
      expect(screen.getByTestId("page-home")).toBeInTheDocument();
      expect(sentBeacons).toHaveLength(1);
    });
    const payload = await parseBeaconBody(sentBeacons[0].data);
    expect(payload.path).toBe("/");
    expect(payload.vid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
  });

  it("main.tsx renders with zero beacons across initial load and subsequent navigation when localStorage throws and URL has ?wjh_optout=1", async () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage disabled", "SecurityError");
      },
    });
    window.history.replaceState({}, "", "/?wjh_optout=1");
    document.body.innerHTML = '<div id="root"></div>';

    vi.resetModules();
    stubAppFetch();
    vi.spyOn(navigator, "sendBeacon").mockImplementation((url, data) => {
      sentBeacons.push({ url: String(url), data });
      return true;
    });

    await import("../main");

    await waitFor(() => {
      expect(screen.getByTestId("page-home")).toBeInTheDocument();
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(sentBeacons).toHaveLength(0);

    // Navigate in-app via header nav link to /blog -> still 0 beacons!
    const blogLinks = screen.getAllByRole("link", { name: /札记|博客|Blog/i });
    fireEvent.click(blogLinks[0]);
    await waitFor(() => {
      expect(screen.getByTestId("page-blog")).toBeInTheDocument();
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(sentBeacons).toHaveLength(0);
  });
});
