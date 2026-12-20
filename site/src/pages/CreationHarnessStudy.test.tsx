import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import {
  buildLogComputeAxis,
  computeMetricDomain,
  formatComputeValue,
} from "../components/creation/HarnessCharts";
import { notifyCreationSessionUnlocked } from "../data/creationUnlockSync";
import {
  parseStudyReport,
  parseStudyReportMeta,
  type StudyMetricSpec,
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
    const loginLink = lockedCard.querySelector("a.session-md-link");
    expect(loginLink).not.toBeNull();
    expect(loginLink).toHaveTextContent("直接登录账号查看 →");
    expect(lockedCard.querySelector(".creation-lock-alt")).not.toBeNull();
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

    // Subsequent passcode rotation re-locks on refresh: unlock submit button MUST reset to enabled "解锁看板" and allow re-unlock!
    unlocked = false;
    fireEvent.click(screen.getByTestId("harness-refresh-btn"));
    expect(await screen.findByTestId("harness-locked-card")).toBeInTheDocument();
    const relockBtn = screen.getByRole("button", { name: "解锁看板" });
    expect(relockBtn).not.toBeDisabled();
    fireEvent.change(screen.getByLabelText("访问授权码"), {
      target: { value: "SYNTHPASS234" },
    });
    fireEvent.click(relockBtn);
    expect(await screen.findByTestId("harness-report-hero")).toHaveTextContent(
      "Rev #2",
    );
  });

  it("已解锁下报告撤下（report: null）立即清空旧图表展示空态，重新发布后恢复，再次重锁立即清空保密正文", async () => {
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

    // Refresh #3 -> re-locked after grant revocation
    fireEvent.click(screen.getByTestId("harness-refresh-btn"));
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

  it("同身份并发请求乱序返回时丢弃晚到的旧响应，且另一标签页解锁通知与不兼容非空报告均正确处理", async () => {
    let callIdx = 0;
    let resolveSlowUnlocked!: (res: Response) => void;
    let remoteUnlocked = false;
    let badNonNullSchema = false;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: null,
              csrfToken: "csrf-race",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/unlock/") {
        // Fast wrong passcode response (call happens while slow background revalidate is in flight)
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: "invalid_passcode",
              message: "授权码校验未通过。",
            }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/report/") {
        callIdx += 1;
        if (callIdx === 1) {
          // Initial locked load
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
        if (callIdx === 2) {
          // Slow background revalidation (ignores signal abort to simulate late network arrival)
          return new Promise<Response>((res) => {
            resolveSlowUnlocked = res;
          });
        }
        if (badNonNullSchema) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: makeUnlockedSessionJson(),
                report: { schemaVersion: 999 },
                reportMeta: makeReportMetaJson(5),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: remoteUnlocked
                ? makeUnlockedSessionJson()
                : makeLockedSessionJson(),
              report: remoteUnlocked ? syntheticFixture : null,
              reportMeta: remoteUnlocked ? makeReportMetaJson(4) : null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderHarnessRoute();
    expect(await screen.findByTestId("harness-locked-card")).toBeInTheDocument();

    // 1. Trigger slow background revalidation (#2) via cross-tab broadcast
    act(() => {
      notifyCreationSessionUnlocked("harness-study");
    });
    expect(callIdx).toBe(2);

    // 2. While #2 is still in-flight, user submits a passcode (#3 unlock -> 403), incrementing requestSeqRef!
    fireEvent.change(screen.getByLabelText("访问授权码"), {
      target: { value: "BADPASS12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "解锁看板" }));
    expect(await screen.findByTestId("harness-passcode-error")).toHaveTextContent(
      "授权码校验未通过",
    );

    // 3. Now slow request #2 resolves LATE with an unlocked report -> MUST be discarded (zero backfill)!
    await act(async () => {
      resolveSlowUnlocked(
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
    expect(screen.getByTestId("harness-locked-card")).toBeInTheDocument();
    expect(screen.queryByTestId("harness-report-hero")).toBeNull();

    // 4. Another open tab (/creation/online/harness-study) unlocks and broadcasts -> locked dashboard immediately syncs to unlocked!
    await new Promise((r) => setTimeout(r, 180));
    remoteUnlocked = true;
    act(() => {
      notifyCreationSessionUnlocked("harness-study");
    });
    expect(await screen.findByTestId("harness-report-hero")).toHaveTextContent(
      "Rev #4",
    );

    // 5. Non-null incompatible report schema renders error banner, NOT misleading "未发布/已撤下" empty state!
    badNonNullSchema = true;
    fireEvent.click(screen.getByTestId("harness-refresh-btn"));
    expect(await screen.findByTestId("harness-load-error")).toHaveTextContent(
      "看板报告数据格式与当前页面版本不兼容",
    );
    expect(screen.queryByTestId("harness-empty-report")).toBeNull();
  });

  it("覆盖负值纵轴跨度、微小数与大跨度对数刻度、Unicode 码点边界及原型同名指标键（constructor）无崩溃渲染", async () => {
    // 1. Negative, zero, single-point, and one-sided metric domain math
    const baseMetric: StudyMetricSpec = {
      key: "neg_m",
      label: "负向指标",
      shortLabel: "负向",
      description: "",
      unit: "",
      precision: 1,
      minDomain: null,
      maxDomain: null,
      higherIsBetter: true,
    };
    const [negLo, negHi] = computeMetricDomain(baseMetric, [-100, -93]);
    expect(negLo).toBeLessThan(-100);
    expect(negHi).toBeGreaterThan(-93);

    const [zeroLo, zeroHi] = computeMetricDomain(baseMetric, [0, 0, 0]);
    expect(zeroLo).toBe(0);
    expect(zeroHi).toBeGreaterThan(0);

    const [singleNegLo, singleNegHi] = computeMetricDomain(baseMetric, [-5]);
    expect(singleNegLo).toBeLessThan(-5);
    expect(singleNegHi).toBeGreaterThan(-5);

    const [oneSideMinLo, oneSideMinHi] = computeMetricDomain(
      { ...baseMetric, minDomain: -120 },
      [-100, -93],
    );
    expect(oneSideMinLo).toBe(-120);
    expect(oneSideMinHi).toBeGreaterThan(-93);

    const [oneSideMaxLo, oneSideMaxHi] = computeMetricDomain(
      { ...baseMetric, maxDomain: -80 },
      [-100, -93],
    );
    expect(oneSideMaxLo).toBeLessThan(-100);
    expect(oneSideMaxHi).toBe(-80);

    // 2. Small and large compute formatting & dynamic log10 ticks
    expect(formatComputeValue(0.001)).toBe("0.001");
    expect(formatComputeValue(0.0017)).toBe("0.0017");
    expect(formatComputeValue(0.00025)).toBe("2.50e-4");
    expect(formatComputeValue(2_500_000)).toBe("2.50e+6");

    const tinyAxis = buildLogComputeAxis([
      Math.log10(0.001),
      Math.log10(0.0017),
    ]);
    expect(tinyAxis.ticks.length).toBeGreaterThanOrEqual(2);

    const hugeAxis = buildLogComputeAxis([
      Math.log10(500_000),
      Math.log10(5_000_000),
    ]);
    expect(hugeAxis.ticks.length).toBeGreaterThanOrEqual(2);

    // 3. Unicode 160-code-point boundary (159 Hanzi + 1 emoji = 160 code points, 161 UTF-16 code units)
    const unicodeReport = structuredClone(syntheticFixture) as Record<
      string,
      unknown
    >;
    (unicodeReport.overview as Record<string, unknown>).title =
      "测".repeat(159) + "📊";
    expect(parseStudyReport(unicodeReport)).not.toBeNull();

    const tooLongUnicode = structuredClone(syntheticFixture) as Record<
      string,
      unknown
    >;
    (tooLongUnicode.overview as Record<string, unknown>).title =
      "测".repeat(160) + "📊";
    expect(parseStudyReport(tooLongUnicode)).toBeNull();

    // 4. End-to-end render with metric key `constructor`, empty `stdDevs: {}`, negative values [-100, -96, -93], and tiny compute [0.001, 0.0014, 0.0017]
    const protoNegReport = {
      ...structuredClone(syntheticFixture),
      metrics: [
        {
          key: "constructor",
          label: "原型同名负值指标",
          shortLabel: "负值指标",
          description: "验证 constructor 键与全负值区间",
          unit: "pt",
          precision: 1,
          minDomain: null,
          maxDomain: null,
          higherIsBetter: true,
        },
      ],
      scales: [
        { id: "Scale-S1", label: "Scale-S1", archTag: "Dense", order: 1 },
        { id: "Scale-S2", label: "Scale-S2", archTag: "Dense", order: 2 },
        { id: "Scale-S3", label: "Scale-S3", archTag: "Dense", order: 3 },
      ],
      conditions: [
        {
          id: "Cond-C0",
          label: "基线条件",
          shortLabel: "Cond-C0",
          description: "合成基线对照条件",
          category: "baseline",
          inMainChart: true,
        },
      ],
      zones: [],
      cells: [
        {
          scaleId: "Scale-S1",
          conditionId: "Cond-C0",
          sampleCount: 10,
          compute: 0.001,
          values: { constructor: -100 },
          stdDevs: {},
          note: "",
          tone: "neutral",
        },
        {
          scaleId: "Scale-S2",
          conditionId: "Cond-C0",
          sampleCount: 10,
          compute: 0.0014,
          values: { constructor: -96 },
          stdDevs: {},
          note: "",
          tone: "neutral",
        },
        {
          scaleId: "Scale-S3",
          conditionId: "Cond-C0",
          sampleCount: 10,
          compute: 0.0017,
          values: { constructor: -93 },
          stdDevs: {},
          note: "",
          tone: "positive",
        },
      ],
      frontierCallouts: [],
      qualityAudit: {
        title: "原型同名维度审计",
        summary: "",
        dimensions: [{ key: "constructor", label: "构造维度", probed: true }],
        rows: [
          {
            id: "row-proto",
            label: "Scale-S1",
            tag: "test",
            scores: { constructor: 88.5 },
          },
        ],
      },
    };
    expect(parseStudyReport(protoNegReport)).not.toBeNull();

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: { id: 9, displayName: "U9", isCommentAdmin: false },
              csrfToken: "csrf-9",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/report/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson(),
              report: protoNegReport,
              reportMeta: makeReportMetaJson(8),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderHarnessRoute();
    expect(await screen.findByTestId("harness-report-hero")).toBeInTheDocument();

    // Verify all 3 negative points have distinct vertical `cy` positions (no clipping to -99!)
    const cy1 = Number(
      screen
        .getByTestId("scale-point-Scale-S1-Cond-C0")
        .querySelector("circle")
        ?.getAttribute("cy"),
    );
    const cy2 = Number(
      screen
        .getByTestId("scale-point-Scale-S2-Cond-C0")
        .querySelector("circle")
        ?.getAttribute("cy"),
    );
    const cy3 = Number(
      screen
        .getByTestId("scale-point-Scale-S3-Cond-C0")
        .querySelector("circle")
        ?.getAttribute("cy"),
    );
    expect(cy1).toBeGreaterThan(cy2);
    expect(cy2).toBeGreaterThan(cy3);

    // Verify tiny compute `0.0017` is NOT displayed as `0.00` and frontier chart renders >= 2 X ticks
    expect(
      screen.getByTestId("harness-scale-point-inspector"),
    ).toHaveTextContent("0.0017");
    expect(
      screen.getAllByTestId("frontier-x-tick").length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId("harness-master-table")).toHaveTextContent(
      "0.001",
    );

    // 5. Dual-sided explicit [0, 60] domain expands cleanly when points reach 65 and 80,
    //    close compute values [100, 100.1] and [1, 1.000001] stay inside plot viewport with distinct spaced labels,
    //    and scaleId literally named "all" filters independently of "全部规模"!
    const [expLo, expHi] = computeMetricDomain(
      { ...baseMetric, minDomain: 0, maxDomain: 60 },
      [10, 65, 80],
    );
    expect(expLo).toBe(0);
    expect(expHi).toBeGreaterThan(80);

    for (const pair of [
      [Math.log10(100), Math.log10(100.1)],
      [Math.log10(1), Math.log10(1.000001)],
    ]) {
      const ax = buildLogComputeAxis(pair);
      expect(ax.ticks.length).toBeGreaterThanOrEqual(2);
      const labels = ax.ticks.map((t) => t.label);
      expect(new Set(labels).size).toBe(labels.length);
      const plotL = 64;
      const plotW = 760 - 64 - 26;
      const xs = ax.ticks.map(
        (t) => plotL + ((t.log - ax.minLog) / (ax.maxLog - ax.minLog)) * plotW,
      );
      for (const x of xs) {
        expect(x).toBeGreaterThanOrEqual(plotL);
        expect(x).toBeLessThanOrEqual(plotL + plotW);
      }
      for (let i = 1; i < xs.length; i += 1) {
        expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(80);
      }
    }
  });

  it("覆盖首屏 /api/me/ 503 后退出登录清场、焦点慢重验与跨页广播交错、解锁成功慢拉取零二次提交窗口及规模 ID 为 all 的独立筛选", async () => {
    let meFails503 = true;
    let serverUnlocked = true;
    let slowFocusProbePending = false;
    let resolveSlowFocusProbe!: (res: Response) => void;
    let slowPostUnlockLoad = false;
    let resolveSlowPostUnlockLoad!: (res: Response) => void;

    const allScaleReport = {
      ...structuredClone(syntheticFixture),
      metrics: [
        {
          ...syntheticFixture.metrics[0],
          minDomain: 0,
          maxDomain: 60,
        },
      ],
      scales: [
        { id: "all", label: "Scale-AllLiteral", archTag: "Dense", order: 1 },
        { id: "Scale-S2", label: "Scale-S2", archTag: "Dense", order: 2 },
      ],
      conditions: [syntheticFixture.conditions[0]],
      zones: [],
      cells: [
        {
          scaleId: "all",
          conditionId: "Cond-C0",
          sampleCount: 10,
          compute: 100,
          values: { "Metric-M1": 65 },
          stdDevs: {},
          note: "",
          tone: "neutral",
        },
        {
          scaleId: "Scale-S2",
          conditionId: "Cond-C0",
          sampleCount: 10,
          compute: 100.1,
          values: { "Metric-M1": 80 },
          stdDevs: {},
          note: "",
          tone: "positive",
        },
      ],
      frontierCallouts: [],
    };
    expect(parseStudyReport(allScaleReport)).not.toBeNull();

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        if (meFails503) {
          return Promise.resolve(
            new Response("<html>503</html>", {
              status: 503,
              headers: { "Content-Type": "text/html" },
            }),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: null,
              csrfToken: "csrf-anon-recovered",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/unlock/") {
        serverUnlocked = true;
        slowPostUnlockLoad = true;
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
        if (slowFocusProbePending) {
          slowFocusProbePending = false;
          return new Promise<Response>((res) => {
            resolveSlowFocusProbe = res;
          });
        }
        if (slowPostUnlockLoad) {
          slowPostUnlockLoad = false;
          return new Promise<Response>((res) => {
            resolveSlowPostUnlockLoad = res;
          });
        }
        if (!serverUnlocked) {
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
              report: allScaleReport,
              reportMeta: makeReportMetaJson(11),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderHarnessRoute();
    expect(await screen.findByTestId("harness-report-hero")).toHaveTextContent(
      "Rev #11",
    );

    // 1) Scale ID literally named "all" filters independently of "全部规模" (`scale-filter-reset`),
    //    and out-of-domain values 65 vs 80 on [0, 60] render at distinct `cy` positions!
    const cy65 = Number(
      screen
        .getByTestId("scale-point-all-Cond-C0")
        .querySelector("circle")
        ?.getAttribute("cy"),
    );
    const cy80 = Number(
      screen
        .getByTestId("scale-point-Scale-S2-Cond-C0")
        .querySelector("circle")
        ?.getAttribute("cy"),
    );
    expect(cy65).toBeGreaterThan(cy80);

    const resetBtn = screen.getByTestId("scale-filter-reset");
    const literalAllBtn = screen.getByTestId("scale-filter-all");
    expect(resetBtn.className).toContain("is-active");
    expect(literalAllBtn.className).not.toContain("is-active");
    fireEvent.click(literalAllBtn);
    expect(literalAllBtn.className).toContain("is-active");
    expect(resetBtn.className).not.toContain("is-active");
    expect(
      screen.getByTestId("harness-master-table").querySelectorAll("tbody tr"),
    ).toHaveLength(1);

    // 2) Initial `/api/me/` failed 503 (`unverified:error`), then user logs out and `/api/me/` recovers as anonymous (`ready:anon`)
    //    -> MUST immediately clear confidential report and re-fetch `/report/` returning locked!
    meFails503 = false;
    serverUnlocked = false;
    fireEvent.click(screen.getByTestId("test-refresh-viewer-session"));
    expect(await screen.findByTestId("harness-locked-card")).toBeInTheDocument();
    expect(screen.queryByTestId("harness-report-hero")).toBeNull();

    // 3) Locked tab regains focus starting a slow GET (#focus), and while in-flight another tab unlocks and broadcasts!
    //    Broadcast MUST NOT be dropped even when slow focus GET resolves stale `unlocked: false` afterwards!
    slowFocusProbePending = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    serverUnlocked = true;
    act(() => {
      notifyCreationSessionUnlocked("harness-study");
    });
    await act(async () => {
      resolveSlowFocusProbe(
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
    expect(await screen.findByTestId("harness-report-hero")).toHaveTextContent(
      "Rev #11",
    );

    // 4) Re-lock, then unlock while GET /report/ is slow: lock form MUST unmount immediately (zero duplicate submit window!)
    serverUnlocked = false;
    fireEvent.click(screen.getByTestId("harness-refresh-btn"));
    expect(await screen.findByTestId("harness-locked-card")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("访问授权码"), {
      target: { value: "SYNTHPASS234" },
    });
    fireEvent.click(screen.getByRole("button", { name: "解锁看板" }));
    await waitFor(() => {
      expect(screen.queryByTestId("harness-locked-card")).toBeNull();
    });
    expect(screen.getByTestId("harness-loading")).toBeInTheDocument();

    await act(async () => {
      resolveSlowPostUnlockLoad(
        new Response(
          JSON.stringify({
            session: makeUnlockedSessionJson(),
            report: allScaleReport,
            reportMeta: makeReportMetaJson(12),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    expect(await screen.findByTestId("harness-report-hero")).toHaveTextContent(
      "Rev #12",
    );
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
