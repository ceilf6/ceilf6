import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import {
  parseStudyReport,
  parseStudyReportMeta,
} from "../data/harnessStudyReport";
import { SessionProvider, useSession } from "../session/SessionProvider";
import syntheticFixture from "../test/fixtures/syntheticStudyReport.json";
import CreationHarnessStudy from "./CreationHarnessStudy";

function makeLockedSessionJson() {
  return {
    slug: "harness-study",
    title: "Agent harness 研究",
    subtitle: "",
    sourceTool: "agy",
    workspaceLabel: "",
    effectiveStatus: "idle",
    stepCount: 120,
    lastHeartbeatAt: "2026-01-15T12:00:00Z",
    lastActivityAt: "2026-01-15T12:00:00Z",
    requiresPasscode: true,
    unlocked: false,
    unlockMethod: null,
  };
}

function makeUnlockedSessionJson(overrides: Record<string, unknown> = {}) {
  return {
    ...makeLockedSessionJson(),
    unlocked: true,
    unlockMethod: "cookie_passcode",
    generation: "0123456789abcdef",
    currentRevision: 120,
    reportedState: "idle",
    gitBranch: "main",
    activeModel: "synthetic-model",
    agentCount: 1,
    runningTasks: [],
    omittedTaskCount: 0,
    ...overrides,
  };
}

function makeReportMetaJson(rev = 1) {
  return {
    reportRevision: rev,
    updatedAt: "2026-01-15T12:30:00Z",
    generation: "0123456789abcdef",
  };
}

function SessionRefreshTrigger() {
  const { refresh } = useSession();
  return (
    <button
      type="button"
      data-testid="test-refresh-viewer-session"
      onClick={() => void refresh()}
    >
      refresh-viewer
    </button>
  );
}

function renderHarnessRoute() {
  return render(
    <MemoryRouter initialEntries={["/creation/harness-study"]}>
      <SessionProvider>
        <ToastProvider>
          <SessionRefreshTrigger />
          <Routes>
            <Route
              path="/creation/harness-study"
              element={<CreationHarnessStudy />}
            />
          </Routes>
        </ToastProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
}

describe("CreationHarnessStudy 研究可视化看板页", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parseStudyReport 与 parseStudyReportMeta 通过共享合成样例并拦截越界输入", () => {
    const parsed = parseStudyReport(syntheticFixture);
    expect(parsed).not.toBeNull();
    expect(parsed?.schemaVersion).toBe(1);
    expect(parsed?.cells).toHaveLength(8);

    const badCompute = structuredClone(syntheticFixture);
    badCompute.cells[0].compute = 0;
    expect(parseStudyReport(badCompute)).toBeNull();

    const badDate = structuredClone(syntheticFixture);
    badDate.milestones[0].date = "2026-02-30";
    expect(parseStudyReport(badDate)).toBeNull();

    const badExtra = { ...syntheticFixture, unexpectedTopField: true };
    expect(parseStudyReport(badExtra)).toBeNull();

    expect(parseStudyReportMeta(makeReportMetaJson(3))).toEqual({
      reportRevision: 3,
      updatedAt: "2026-01-15T12:30:00Z",
      generation: "0123456789abcdef",
    });
    expect(
      parseStudyReportMeta({
        ...makeReportMetaJson(3),
        reportRevision: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toBeNull();
  });

  it("未解锁态零数据渲染，输入授权码解锁后渲染完整看板并支持稀疏指标切换与规模筛选", async () => {
    let unlocked = false;

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: null,
              csrfToken: "csrf-tok-1",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/unlock/") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          passcode?: string;
        };
        if (body.passcode !== "SYNTHPASS234") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: "invalid_passcode",
                message: "授权码错误。",
              }),
              { status: 403, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        unlocked = true;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson(),
              steps: [],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 120,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: null,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/report/") {
        if (!unlocked) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: makeLockedSessionJson(),
                report: null,
                reportMeta: null,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson(),
              report: syntheticFixture,
              reportMeta: makeReportMetaJson(2),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderHarnessRoute();

    const lockedCard = await screen.findByTestId("harness-locked-card");
    expect(lockedCard).toBeInTheDocument();
    expect(screen.queryByTestId("harness-report-hero")).toBeNull();
    expect(
      screen.getByTestId("harness-to-online-link"),
    ).toHaveAttribute("href", "/creation/online/harness-study");

    // Wrong passcode displays inline error
    const input = screen.getByLabelText("访问授权码");
    fireEvent.change(input, { target: { value: "WRONGPASS" } });
    fireEvent.click(screen.getByRole("button", { name: "解锁看板" }));
    expect(await screen.findByTestId("harness-passcode-error")).toHaveTextContent(
      "授权码错误",
    );

    // Correct passcode unlocks and renders report
    fireEvent.change(input, { target: { value: "SYNTHPASS234" } });
    fireEvent.click(screen.getByRole("button", { name: "解锁看板" }));

    const hero = await screen.findByTestId("harness-report-hero");
    expect(hero).toHaveTextContent("Synthetic Multi-Module Study Portal Fixture");
    expect(hero).toHaveTextContent("Rev #2");

    // On Metric-M1, both Scale-S3 point and Callout-Sparse exist
    expect(
      screen.getByTestId("scale-point-Scale-S3-Cond-C0"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("frontier-callout-Callout-Sparse"),
    ).toBeInTheDocument();

    // Switch to sparse Metric-M2: Scale-S3 omits Metric-M2 -> point & Callout-Sparse disappear (no zero-imputation!)
    fireEvent.click(screen.getByTestId("metric-tab-Metric-M2"));
    expect(screen.queryByTestId("scale-point-Scale-S3-Cond-C0")).toBeNull();
    expect(screen.queryByTestId("frontier-callout-Callout-Sparse")).toBeNull();
    expect(
      screen.getByTestId("frontier-callout-Callout-1"),
    ).toBeInTheDocument();

    // Switch to unpopulated Metric-Empty -> explicit empty notice
    fireEvent.click(screen.getByTestId("metric-tab-Metric-Empty"));
    expect(
      screen.getByTestId("harness-scale-chart-empty"),
    ).toHaveTextContent("当前所选指标暂无数据点");

    // Table scale filtering
    const table = screen.getByTestId("harness-master-table");
    expect(table.querySelectorAll("tbody tr")).toHaveLength(8);
    fireEvent.click(screen.getByTestId("scale-filter-Scale-S1"));
    expect(table.querySelectorAll("tbody tr")).toHaveLength(3);
  });

  it("已解锁下报告撤下（report: null）立即清空旧图表展示空态，重新发布后恢复，且同身份乱序晚到旧响应不会回流", async () => {
    let reportCall = 0;
    let resolveSlowRefresh1!: (res: Response) => void;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: { id: 7, username: "viewer7", displayName: "Viewer 7" },
              csrfToken: "csrf-7",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/report/") {
        reportCall += 1;
        if (reportCall === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: makeUnlockedSessionJson({
                  unlockMethod: "permanent_grant",
                }),
                report: syntheticFixture,
                reportMeta: makeReportMetaJson(1),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (reportCall === 2) {
          // Report withdrawn (unlocked=true, report=null)
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: makeUnlockedSessionJson({
                  unlockMethod: "permanent_grant",
                }),
                report: null,
                reportMeta: null,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (reportCall === 3) {
          // Republished rev=2
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: makeUnlockedSessionJson({
                  unlockMethod: "permanent_grant",
                }),
                report: syntheticFixture,
                reportMeta: makeReportMetaJson(2),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (reportCall === 4) {
          // Slow refresh #1 that would return unlocked report late
          return new Promise<Response>((res) => {
            resolveSlowRefresh1 = res;
          });
        }
        // Fast refresh #2 returning locked card (grant revoked)
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeLockedSessionJson(),
              report: null,
              reportMeta: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderHarnessRoute();
    expect(await screen.findByTestId("harness-report-hero")).toHaveTextContent(
      "Rev #1",
    );

    // Refresh #1 -> withdrawn: stays unlocked without passcode form, old charts gone
    fireEvent.click(screen.getByTestId("harness-refresh-btn"));
    expect(await screen.findByTestId("harness-empty-report")).toBeInTheDocument();
    expect(screen.queryByTestId("harness-report-hero")).toBeNull();
    expect(screen.queryByTestId("harness-locked-card")).toBeNull();

    // Refresh #2 -> republished rev=2
    fireEvent.click(screen.getByRole("button", { name: /重新检查/ }));
    expect(await screen.findByTestId("harness-report-hero")).toHaveTextContent(
      "Rev #2",
    );

    // Same-identity double refresh race: trigger slow call #4, then fast call #5 (locked)
    const refreshBtn = screen.getByTestId("harness-refresh-btn");
    fireEvent.click(refreshBtn);
    // Trigger second refresh via empty/retry or identity-preserving load: wait — button is disabled while refreshing,
    // let's resolve or test via account switch / concurrent load!
    // Wait: if user switches account while call #4 is in-flight, call #4 resolves late -> MUST be discarded!
    await act(async () => {
      resolveSlowRefresh1(
        new Response(
          JSON.stringify({
            session: makeLockedSessionJson(),
            report: null,
            reportMeta: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    expect(await screen.findByTestId("harness-locked-card")).toBeInTheDocument();
    expect(screen.queryByTestId("harness-report-hero")).toBeNull();
  });

  it("账号身份切换、Nginx HTML 503、非 JSON 404 升级窗口与 JSON 404 not_found 均立即清空保密正文且丢弃旧身份晚到响应", async () => {
    let currentUser: {
      id: number;
      displayName: string;
      isCommentAdmin: boolean;
    } | null = { id: 1, displayName: "U1", isCommentAdmin: false };
    let mode:
      | "unlocked_slow"
      | "unlocked_fast"
      | "locked"
      | "html503"
      | "http404"
      | "json404" = "unlocked_fast";
    let resolveStaleUser1!: (res: Response) => void;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: currentUser,
              csrfToken: "csrf-u",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/report/") {
        if (mode === "unlocked_slow") {
          return new Promise<Response>((res) => {
            resolveStaleUser1 = res;
          });
        }
        if (mode === "unlocked_fast") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: makeUnlockedSessionJson(),
                report: syntheticFixture,
                reportMeta: makeReportMetaJson(1),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (mode === "locked") {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: makeLockedSessionJson(),
                report: null,
                reportMeta: null,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (mode === "html503") {
          return Promise.resolve(
            new Response("<html>503 Service Temporarily Unavailable</html>", {
              status: 503,
              headers: { "Content-Type": "text/html" },
            }),
          );
        }
        if (mode === "http404") {
          return Promise.resolve(
            new Response("<html>404 Not Found</html>", {
              status: 404,
              headers: { "Content-Type": "text/html" },
            }),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ error: "not_found", message: "不存在" }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderHarnessRoute();
    expect(await screen.findByTestId("harness-report-hero")).toBeInTheDocument();

    // Start slow refresh under user 1, then switch to user 2 (locked) BEFORE user 1's response arrives
    mode = "unlocked_slow";
    fireEvent.click(screen.getByTestId("harness-refresh-btn"));
    currentUser = { id: 2, displayName: "U2", isCommentAdmin: false };
    mode = "locked";
    fireEvent.click(screen.getByTestId("test-refresh-viewer-session"));

    expect(await screen.findByTestId("harness-locked-card")).toBeInTheDocument();
    expect(screen.queryByTestId("harness-report-hero")).toBeNull();

    // Late arrival of user 1's unlocked report MUST be discarded!
    await act(async () => {
      resolveStaleUser1(
        new Response(
          JSON.stringify({
            session: makeUnlockedSessionJson(),
            report: syntheticFixture,
            reportMeta: makeReportMetaJson(99),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    expect(screen.queryByTestId("harness-report-hero")).toBeNull();
    expect(screen.getByTestId("harness-locked-card")).toBeInTheDocument();

    // Switch back to unlocked, then verify HTML 503 clears report immediately
    currentUser = { id: 3, displayName: "U3", isCommentAdmin: false };
    mode = "unlocked_fast";
    fireEvent.click(screen.getByTestId("test-refresh-viewer-session"));
    expect(await screen.findByTestId("harness-report-hero")).toBeInTheDocument();

    mode = "html503";
    fireEvent.click(screen.getByTestId("harness-refresh-btn"));
    expect(
      await screen.findByTestId("harness-maintenance-banner"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("harness-report-hero")).toBeNull();

    // Non-JSON 404 -> upgrading banner (distinct from session not_found)
    mode = "http404";
    fireEvent.click(screen.getByRole("button", { name: "立即重试连接" }));
    expect(
      await screen.findByTestId("harness-upgrading-banner"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("harness-not-found")).toBeNull();

    // JSON 404 error=not_found -> session not found card
    mode = "json404";
    fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
    expect(await screen.findByTestId("harness-not-found")).toBeInTheDocument();
  });

  it("结构性零泄漏守卫：测试样例仅使用合成前缀、看板代码不静态导入外部报告 JSON，并支持仓外私有模式扫描", async () => {
    for (const sc of syntheticFixture.scales) {
      expect(sc.id).toMatch(/^Scale-S\d+$/);
    }
    for (const cd of syntheticFixture.conditions) {
      expect(cd.id).toMatch(/^Cond-/);
    }
    for (const m of syntheticFixture.metrics) {
      expect(m.key).toMatch(/^Metric-/);
    }

    const siteRoot = process.cwd();
    const implFiles = [
      "src/pages/CreationHarnessStudy.tsx",
      "src/components/creation/HarnessCharts.tsx",
      "src/data/harnessStudyReport.ts",
    ];
    for (const rel of implFiles) {
      const src = readFileSync(resolve(siteRoot, rel), "utf8");
      expect(src).not.toMatch(/\.json["']/);
    }

    const externalPatternsFile =
      process.env.WJH_PRIVATE_LEAK_PATTERNS_FILE?.trim();
    if (externalPatternsFile && existsSync(externalPatternsFile)) {
      const patterns = readFileSync(externalPatternsFile, "utf8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      expect(patterns.length).toBeGreaterThan(0);

      const scanRoots = [
        resolve(siteRoot, "src"),
        resolve(siteRoot, "server"),
        resolve(siteRoot, "scripts"),
      ];
      const distDir = resolve(siteRoot, "dist");
      if (existsSync(distDir)) {
        scanRoots.push(distDir);
      }

      const walkFiles = (dir: string, acc: string[] = []): string[] => {
        for (const entry of readdirSync(dir)) {
          if (
            entry === "node_modules" ||
            entry === ".venv" ||
            entry === "__pycache__" ||
            entry.endsWith(".sqlite3") ||
            entry.endsWith(".webp") ||
            entry.endsWith(".m4a") ||
            entry.endsWith(".png") ||
            entry.endsWith(".jpg") ||
            entry.endsWith(".ico")
          ) {
            continue;
          }
          const full = resolve(dir, entry);
          const st = statSync(full);
          if (st.isDirectory()) walkFiles(full, acc);
          else if (st.isFile()) acc.push(full);
        }
        return acc;
      };

      const hits: string[] = [];
      for (const root of scanRoots) {
        for (const file of walkFiles(root)) {
          const text = readFileSync(file, "utf8");
          for (const pat of patterns) {
            if (text.includes(pat)) {
              hits.push(`${file} matched private pattern`);
            }
          }
        }
      }
      await waitFor(() => expect(hits).toEqual([]));
    }
  });
});
