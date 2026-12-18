import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { SessionToastBridge } from "../App";
import { useToast } from "../components/ToastProvider";
import { SessionProvider } from "../session/SessionProvider";
import {
  extractRedirectHost,
  formatShanghaiDate,
  formatTokens,
  inspectRedirectUrl,
  renderSignaturePreview,
} from "../data/tokensig";
import TokenSig from "./TokenSig";

const tokenSigCss = readFileSync(
  resolve(process.cwd(), "src/pages/TokenSig.css"),
  "utf8",
);

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeProfile(overrides: Record<string, unknown> = {}) {
  return {
    publicId: "u_abc1234567",
    signatureUrl: "https://www.wangjinghong.com/api/tokensig/u/u_abc1234567",
    writeTokenPrefix: "ts_live_a1b2…",
    template: "总计 tokens: {all} · 今日 {today}",
    unit: "en",
    iconKey: "",
    redirectUrl: "https://www.wangjinghong.com/workshop/tokensig",
    isSuspended: false,
    previewText: "总计 tokens: 1.5M · 今日 200K",
    totals: {
      todayDate: "2026-12-08",
      all: 1_500_000,
      today: 200_000,
      week: 800_000,
      month: 1_200_000,
      byTool: { "Claude Code": 1_000_000, "Codex CLI": 500_000 },
      deviceCount: 1,
    },
    deviceCount: 1,
    maxDevices: 20,
    updatedAt: "2026-12-08T10:00:00+08:00",
    ...overrides,
  };
}

function makeDevice(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: "macbook-pro-01",
    deviceName: "MacBook Pro",
    todayTokens: 200_000,
    monthTokens: 1_200_000,
    allTokens: 1_500_000,
    byTool: { "Claude Code": 1_000_000, "Codex CLI": 500_000 },
    collectedAtMs: 1_796_715_200_000,
    updatedAt: "2026-12-08T10:00:00+08:00",
    ...overrides,
  };
}

describe("TokenSig 飞书签名工坊页", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("格式化与预览辅助函数与后端 tokensig/services.py 口径逐项一致", () => {
    // 与后端 test_tokensig.py 边界值逐一对齐
    expect(formatTokens(2_521_000_000, "en")).toBe("2.52B");
    expect(formatTokens(25_210_000_000, "en")).toBe("25.21B");
    expect(formatTokens(48_600_000, "en")).toBe("48.6M");
    expect(formatTokens(1_234, "en")).toBe("1.2K");
    expect(formatTokens(1_250, "en")).toBe("1.2K");
    expect(formatTokens(1_350, "en")).toBe("1.4K");
    expect(formatTokens(100_500, "en")).toBe("100K");
    expect(formatTokens(150_000, "en")).toBe("150K");
    expect(formatTokens(1_125_000, "en")).toBe("1.12M");
    expect(formatTokens(2_521_000_000, "zh")).toBe("25.21亿");
    expect(formatTokens(12_340_000_000, "zh")).toBe("123.4亿");
    expect(formatTokens(48_600_000, "zh")).toBe("4860万");
    expect(formatTokens(12_345, "zh")).toBe("1.2万");
    expect(formatTokens(12_500, "zh")).toBe("1.2万");

    // 后端同组数据与模板对齐（含 byTool 去 CLI 后缀、{total} 别名、空白折叠与固定时间）
    const baseTotals = {
      todayDate: "2026-12-08",
      all: 1_000,
      today: 1_000,
      week: 1_000,
      month: 1_000,
      byTool: { "Claude Code": 1_000, "Codex CLI": 500 },
      deviceCount: 1,
    };
    expect(
      renderSignaturePreview(
        "All  { total } · Tools {tools} · {updated}",
        "en",
        baseTotals,
        new Date("2026-12-08T01:05:00Z"),
      ),
    ).toBe("All 1K · Tools Claude Code 1K / Codex 500 · 09:05");

    // 日期天计占位符：{day:...} / {days:...} / {until:...} 按上海时区计算且与后端边界逐项一致
    const shanghaiDec18 = new Date("2026-12-18T02:30:00Z"); // 2026-12-18 10:30 Asia/Shanghai
    expect(formatShanghaiDate(shanghaiDec18)).toBe("2026-12-18");
    expect(
      renderSignaturePreview(
        "第 {day:2026-12-02} 天 · 已过 {days:2026-12-02} 天 · 当天 {day:2026-12-18}/{days:2026-12-18} · 倒计时 {until:2026-12-25}",
        "en",
        baseTotals,
        shanghaiDec18,
      ),
    ).toBe("第 17 天 · 已过 16 天 · 当天 1/0 · 倒计时 7");

    // 未来起始日与已过期倒计时钳位为 0；大小写与冒号空白兼容
    expect(
      renderSignaturePreview(
        "{day:2026-12-19} {days:2026-12-19} {until:2026-12-18} {until:2026-12-01} { DAY : 2026-12-02 }",
        "en",
        baseTotals,
        shanghaiDec18,
      ),
    ).toBe("0 0 0 0 17");

    // 闰年跨月与上海 0 点跨日边界（UTC 15:59:59 vs 16:00:00）
    expect(
      renderSignaturePreview(
        "{day:2024-02-28} {days:2024-02-28} {day:2024-02-29}",
        "en",
        baseTotals,
        new Date("2024-02-29T16:00:00Z"), // 2024-03-01 00:00 Asia/Shanghai
      ),
    ).toBe("3 2 2");
    expect(
      renderSignaturePreview(
        "第 {day:2026-12-02} 天 ({updated})",
        "en",
        baseTotals,
        new Date("2026-12-17T15:59:59Z"), // 2026-12-17 23:59 Asia/Shanghai
      ),
    ).toBe("第 16 天 (23:59)");
    expect(
      renderSignaturePreview(
        "第 {day:2026-12-02} 天 ({updated})",
        "en",
        baseTotals,
        new Date("2026-12-17T16:00:00Z"), // 2026-12-18 00:00 Asia/Shanghai
      ),
    ).toBe("第 17 天 (00:00)");

    // 非法公历日、越界年份、缺日期参数或非日期键带冒号保持原样不替换
    const untouchedDateTpl =
      "{day:2026-02-30} {day:1900-02-29} {day:1899-12-31} {day:2101-01-01} {day} {days} {until} {all:2026-12-02} {unknown:2026-12-02}";
    expect(
      renderSignaturePreview(untouchedDateTpl, "en", baseTotals, shanghaiDec18),
    ).toBe(untouchedDateTpl);

    // 超长截断补省略号
    const longRendered = renderSignaturePreview(
      "x".repeat(220),
      "en",
      {
        todayDate: "2026-12-08",
        all: 0,
        today: 0,
        week: 0,
        month: 0,
        byTool: {},
        deviceCount: 0,
      },
      "09:05",
    );
    expect(longRendered.length).toBe(200);
    expect(longRendered.endsWith("…")).toBe(true);

    expect(extractRedirectHost("https://acme.feishu.cn/wiki/Abc123")).toBe(
      "acme.feishu.cn",
    );
    expect(inspectRedirectUrl("https://evil.example.com/phish").allowed).toBe(false);
    expect(inspectRedirectUrl("http://www.wangjinghong.com/workshop/tokensig").allowed).toBe(false);
    expect(inspectRedirectUrl("https://www.wangjinghong.com/tokensig").allowed).toBe(true);
    expect(inspectRedirectUrl("https://applink.feishu.cn/wiki/Abc").allowed).toBe(false);
    expect(extractRedirectHost("javascript:alert(1)")).toBeNull();
  });

  it("未登录状态下可实时操作签名预览框、切换单位与跳转链接预览，并引导原生登录", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ user: null, csrfToken: "csrf-guest", guestCommentsAllowed: true }),
    );

    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <TokenSig />
        </SessionProvider>
      </MemoryRouter>,
    );

    const loginLink = await screen.findByRole("link", { name: "登录以开通服务" });
    expect(loginLink).toHaveAttribute(
      "href",
      `/accounts/login/?next=${encodeURIComponent("/workshop/tokensig")}`,
    );

    const preview = screen.getByTestId("tokensig-preview-text");
    expect(preview).toHaveTextContent("总计 tokens: 2.52B · 今日 48.6M");

    await user.click(screen.getByRole("radio", { name: /中文单位/ }));
    expect(preview).toHaveTextContent("总计 tokens: 25.21亿 · 今日 4860万");

    const redirectInput = screen.getByLabelText("跳转目标");
    fireEvent.change(redirectInput, {
      target: { value: "https://acme.feishu.cn/wiki/DocToken123" },
    });
    expect(screen.getByTestId("tokensig-redirect-host")).toHaveTextContent(
      "点击签名跳转 → acme.feishu.cn",
    );

    fireEvent.change(redirectInput, {
      target: { value: "https://untrusted.example.com/foo" },
    });
    expect(screen.getByTestId("tokensig-redirect-host")).toHaveTextContent(
      "该域名不在允许白名单内",
    );

    // 动图图标面板默认展示 96+ 飞书官方动图，支持关键词搜索过滤与文案预设切换
    const gallery = screen.getByTestId("tokensig-icon-gallery");
    expect(gallery).toHaveTextContent("本月热门");
    expect(gallery).toHaveTextContent("奥特曼专区");
    expect(gallery).toHaveTextContent("飞书表情");
    expect(gallery.querySelectorAll("img.tokensig-feishu-tint").length).toBeGreaterThanOrEqual(
      96,
    );

    const filterInput = screen.getByLabelText("图标过滤");
    fireEvent.change(filterInput, { target: { value: "奥特曼" } });
    const ultramanBtn = screen.getByRole("button", { name: /动图图标 赛罗奥特曼/ });
    await user.click(ultramanBtn);
    expect(screen.getByLabelText("当前图标 Key")).toHaveValue(
      "img_v3_02e1_61b5684d-97f4-40ae-a5c6-73e040913bdg",
    );
    const previewImg = screen
      .getByTestId("tokensig-preview-card")
      .querySelector("img.tokensig-feishu-tint");
    expect(previewImg?.getAttribute("src")).toBe(
      "/tokensig-icons/img_v3_02e1_61b5684d-97f4-40ae-a5c6-73e040913bdg.png",
    );

    await user.click(screen.getByRole("tab", { name: "文案预设" }));
    await user.click(screen.getByRole("button", { name: /烧 Token 风/ }));
    expect(preview).toHaveTextContent("🔥 今日已烧 4860万 · 本月 9.85亿");

    // 点击「+ 第N天」变量胶囊会自动填入当天上海日期并在预览区立刻算出 1
    await user.click(screen.getByRole("button", { name: /\+ 第N天 \{day:YYYY-MM-DD\}/ }));
    const todayShanghai = formatShanghaiDate();
    expect(screen.getByLabelText("签名文案")).toHaveValue(
      `🔥 今日已烧 {today} · 本月 {month} {day:${todayShanghai}}`,
    );
    expect(preview).toHaveTextContent("🔥 今日已烧 4860万 · 本月 9.85亿 1");

    // 任意企业接入指引直接平铺展示，无折叠开关或 details 容器，且步骤 5 展示无末尾斜杠规范短链
    const guideHeading = screen.getByText("任意企业飞书租户 3 分钟自助接入指引");
    expect(guideHeading).toBeInTheDocument();
    expect(guideHeading.closest("details")).toBeNull();
    expect(screen.queryByText(/展开\s*\/\s*收起/)).toBeNull();
    expect(screen.getByText("/api/tokensig/u/u_...")).toBeInTheDocument();
    expect(screen.queryByText("/api/tokensig/u/u_.../")).toBeNull();
    expect(screen.getByText(/请去掉末尾斜杠或重新复制粘贴/)).toBeInTheDocument();
  });

  it("已登录未开通时开通走 POST 并携带 X-CSRFToken，保留开通前草稿且命令不含明文密钥", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/me/") {
          return jsonResponse({
            user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
            csrfToken: "csrf-from-session-provider",
            guestCommentsAllowed: true,
          });
        }
        if (url === "/api/tokensig/me/" && (!init?.method || init.method === "GET")) {
          return jsonResponse({ profile: null, devices: [] });
        }
        if (url === "/api/tokensig/me/init/" && init?.method === "POST") {
          return jsonResponse(
            {
              profile: makeProfile({ deviceCount: 0 }),
              devices: [],
              writeToken: "ts_live_secret_once_9999",
            },
            201,
          );
        }
        throw new Error(`Unexpected fetch: ${init?.method ?? "GET"} ${url}`);
      },
    );

    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <TokenSig />
        </SessionProvider>
      </MemoryRouter>,
    );

    const initBtn = await screen.findByRole("button", { name: "开通 tokenSig 服务" });
    // 开通前先调整模板，开通后应保留草稿
    const tplInput = screen.getByLabelText("签名文案");
    fireEvent.change(tplInput, { target: { value: "我的草稿 {all}" } });

    await user.click(initBtn);

    const secretCard = await screen.findByTestId("tokensig-revealed-token");
    expect(secretCard).toHaveTextContent("ts_live_secret_once_9999");
    expect(secretCard).toHaveTextContent("node ./bin/tokensig.mjs init --server");
    const cmdPre = secretCard.querySelector("pre");
    expect(cmdPre?.textContent).not.toContain("ts_live_secret_once_9999");
    expect(tplInput).toHaveValue("我的草稿 {all}");

    const initCall = fetchSpy.mock.calls.find(
      ([url, init]) => url === "/api/tokensig/me/init/" && init?.method === "POST",
    );
    expect(initCall).toBeDefined();
    const headers = initCall?.[1]?.headers as Record<string, string> | undefined;
    expect(headers?.["X-CSRFToken"]).toBe("csrf-from-session-provider");
  });

  it("已开通时保存配置、删除设备与轮换密钥均走 POST 且携带 X-CSRFToken", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/me/") {
          return jsonResponse({
            user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
            csrfToken: "csrf-member-token",
            guestCommentsAllowed: true,
          });
        }
        if (url === "/api/tokensig/me/" && method === "GET") {
          return jsonResponse({
            profile: makeProfile(),
            devices: [makeDevice()],
          });
        }
        if (url === "/api/tokensig/me/" && method === "POST") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          return jsonResponse({
            profile: makeProfile({
              template: body.template,
              unit: body.unit,
              redirectUrl: body.redirectUrl,
            }),
            devices: [makeDevice()],
          });
        }
        if (
          url === "/api/tokensig/me/devices/macbook-pro-01/delete/" &&
          method === "POST"
        ) {
          return jsonResponse({
            ok: true,
            profile: makeProfile({ deviceCount: 0 }),
            devices: [],
          });
        }
        if (url === "/api/tokensig/me/rotate-token/" && method === "POST") {
          return jsonResponse({
            profile: makeProfile({ deviceCount: 0, writeTokenPrefix: "ts_live_new1…" }),
            writeToken: "ts_live_new1_rotated_token",
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      },
    );

    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <SessionToastBridge>
            <TokenSig />
          </SessionToastBridge>
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("tokensig-signature-url")).toHaveTextContent(
      "https://www.wangjinghong.com/api/tokensig/u/u_abc1234567",
    );
    expect(screen.getByText(/请勿保留末尾/)).toBeInTheDocument();
    expect(screen.getByText(/历史 Token 统计将永久保留/)).toBeInTheDocument();
    expect(screen.getByText(/不会重复叠加/)).toBeInTheDocument();
    expect(screen.getByTestId("tokensig-device-list")).toHaveTextContent("MacBook Pro");

    // 输入非法图标 Key 时在字段下方显示常驻内联错误提示，不弹出 Toast
    const iconInput = screen.getByLabelText("当前图标 Key");
    fireEvent.change(iconInput, { target: { value: "invalid-key" } });
    expect(iconInput).toHaveAttribute("aria-invalid", "true");
    expect(
      screen.getByText("图标 Key 格式无效，请留空或填入合法的 img_* 标识。"),
    ).toHaveAttribute("id", "tokensig-icon-key-error");
    await user.click(screen.getByRole("button", { name: "保存配置到云端" }));
    expect(screen.queryByTestId("site-toast")).toBeNull();

    // 恢复合法图标 Key 后提交保存：经顶部悬浮 Toast 展示成功通知
    fireEvent.change(iconInput, { target: { value: "" } });
    await user.click(screen.getByRole("radio", { name: /中文单位/ }));
    await user.click(screen.getByRole("button", { name: "保存配置到云端" }));
    const saveToast = await screen.findByTestId("site-toast");
    expect(saveToast).toHaveAttribute("data-toast-tone", "ok");
    expect(saveToast).toHaveTextContent("签名配置已保存并实时生效。");

    const saveCall = fetchSpy.mock.calls.find(
      ([url, init]) => url === "/api/tokensig/me/" && init?.method === "POST",
    );
    expect(saveCall).toBeDefined();
    expect(
      (saveCall?.[1]?.headers as Record<string, string> | undefined)?.["X-CSRFToken"],
    ).toBe("csrf-member-token");

    await user.click(screen.getByRole("button", { name: "删除设备" }));
    const deleteToast = await screen.findByTestId("site-toast");
    expect(deleteToast).toHaveAttribute("data-toast-tone", "ok");
    expect(deleteToast).toHaveTextContent("已清除设备「macbook-pro-01」的服务端记录。");
    expect(screen.queryByText("签名配置已保存并实时生效。")).toBeNull();
    const deleteCall = fetchSpy.mock.calls.find(
      ([url, init]) =>
        url === "/api/tokensig/me/devices/macbook-pro-01/delete/" &&
        init?.method === "POST",
    );
    expect(deleteCall).toBeDefined();
    expect(
      (deleteCall?.[1]?.headers as Record<string, string> | undefined)?.["X-CSRFToken"],
    ).toBe("csrf-member-token");

    await user.click(screen.getByRole("button", { name: "轮换写入密钥" }));
    await user.click(screen.getByRole("button", { name: "确认轮换" }));
    expect(await screen.findByTestId("tokensig-revealed-token")).toHaveTextContent(
      "ts_live_new1_rotated_token",
    );
    const rotateCall = fetchSpy.mock.calls.find(
      ([url, init]) =>
        url === "/api/tokensig/me/rotate-token/" && init?.method === "POST",
    );
    expect(rotateCall).toBeDefined();
    expect(
      (rotateCall?.[1]?.headers as Record<string, string> | undefined)?.["X-CSRFToken"],
    ).toBe("csrf-member-token");
  });

  it("删除设备返回业务 404 device_not_found 时仅提示并刷新列表，不锁死为维护态", async () => {
    let getMeCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/me/") {
        return jsonResponse({
          user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
          csrfToken: "csrf-del-404",
          guestCommentsAllowed: true,
        });
      }
      if (url === "/api/tokensig/me/" && method === "GET") {
        getMeCount += 1;
        return jsonResponse({
          profile: makeProfile({ deviceCount: getMeCount === 1 ? 1 : 0 }),
          devices: getMeCount === 1 ? [makeDevice()] : [],
        });
      }
      if (
        url === "/api/tokensig/me/devices/macbook-pro-01/delete/" &&
        method === "POST"
      ) {
        return jsonResponse(
          { error: "device_not_found", message: "未找到该设备记录。" },
          404,
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <SessionToastBridge>
            <TokenSig />
          </SessionToastBridge>
        </SessionProvider>
      </MemoryRouter>,
    );

    const delBtn = await screen.findByRole("button", { name: "删除设备" });
    await user.click(delBtn);

    const notFoundToast = await screen.findByTestId("site-toast");
    expect(notFoundToast).toHaveAttribute("data-toast-tone", "error");
    expect(notFoundToast).toHaveTextContent("未找到该设备记录。");
    expect(screen.queryByTestId("tokensig-maintenance-banner")).toBeNull();
    expect(screen.getByRole("button", { name: "保存配置到云端" })).toBeEnabled();
  });

  it("首次加载 /api/tokensig/me/ 报 500 时展示重新加载按钮而不误显尚未开通", async () => {
    let attempt = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return jsonResponse({
          user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
          csrfToken: "csrf-500",
          guestCommentsAllowed: true,
        });
      }
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ error: "server_error", message: "内部错误" }, 500);
      }
      return jsonResponse({ profile: makeProfile(), devices: [] });
    });

    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <TokenSig />
        </SessionProvider>
      </MemoryRouter>,
    );

    const retryBtn = await screen.findByRole("button", { name: "重新加载" });
    expect(screen.queryByRole("button", { name: "开通 tokenSig 服务" })).toBeNull();

    await user.click(retryBtn);
    expect(await screen.findByTestId("tokensig-signature-url")).toBeInTheDocument();
  });

  it("同账号切标签页刷新会话时保留未保存编辑，切换账号后立即清除旧账号明文密钥与 Toast", async () => {
    let nowMs = 1_796_700_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    let activeUser = { id: 7, displayName: "用户A", isCommentAdmin: false };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/me/") {
        return jsonResponse({
          user: { ...activeUser },
          csrfToken: `csrf-${activeUser.id}`,
          guestCommentsAllowed: true,
        });
      }
      if (url === "/api/tokensig/me/" && method === "GET") {
        return jsonResponse({
          profile: makeProfile({
            publicId: activeUser.id === 7 ? "u_user_a" : "u_user_b",
            template: activeUser.id === 7 ? "用户A模板 {all}" : "用户B模板 {all}",
            signatureUrl: `https://www.wangjinghong.com/api/tokensig/u/${
              activeUser.id === 7 ? "u_user_a" : "u_user_b"
            }`,
          }),
          devices: [],
        });
      }
      if (url === "/api/tokensig/me/rotate-token/" && method === "POST") {
        return jsonResponse({
          profile: makeProfile({ publicId: "u_user_a" }),
          writeToken: "ts_live_user_a_secret",
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <SessionToastBridge>
            <TokenSig />
          </SessionToastBridge>
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("tokensig-signature-url")).toHaveTextContent(
      "u_user_a",
    );

    // 1) 编辑模板，触发同一账号 visibilitychange 刷新（越过 10s 节流），草稿不被冲掉
    const tplInput = screen.getByLabelText("签名文案");
    fireEvent.change(tplInput, { target: { value: "未保存编辑 {all}" } });
    await act(async () => {
      nowMs += 11_000;
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(tplInput).toHaveValue("未保存编辑 {all}");

    // 2) 账号 A 轮换密钥弹出 Toast（真实定时器未超时，仅推进 Date.now 越过 10s 节流）
    fireEvent.click(screen.getByRole("button", { name: "轮换写入密钥" }));
    fireEvent.click(screen.getByRole("button", { name: "确认轮换" }));
    expect(await screen.findByTestId("tokensig-revealed-token")).toHaveTextContent(
      "ts_live_user_a_secret",
    );
    expect(screen.getByTestId("site-toast")).toHaveTextContent(
      "已生成新写入密钥，旧密钥已立即失效。",
    );

    // 3) 另一标签页切换到账号 B，再次切回时立即清空 A 的明文密钥与 Toast 并加载 B
    activeUser = { id: 8, displayName: "用户B", isCommentAdmin: false };
    await act(async () => {
      nowMs += 11_000;
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(await screen.findByTestId("tokensig-signature-url")).toHaveTextContent(
      "u_user_b",
    );
    expect(screen.queryByTestId("tokensig-revealed-token")).toBeNull();
    expect(screen.queryByTestId("site-toast")).toBeNull();
    // 旧账号工作区已通过 key 同步卸载，新账号展示独立表单与服务端模板
    expect(tplInput.isConnected).toBe(false);
    expect(screen.getByLabelText("签名文案")).toHaveValue("用户B模板 {all}");
  });

  it("后端未部署（非 JSON 404）或熔断（503）时优雅降级显示维护提示，交互式预览仍可用", async () => {
    for (const makeErr of [
      () => new Response("Not Found", { status: 404 }),
      () => jsonResponse({ error: "service_unavailable" }, 503),
    ]) {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/api/me/") {
          return jsonResponse({
            user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
            csrfToken: "csrf-maint",
            guestCommentsAllowed: true,
          });
        }
        return makeErr();
      });

      const { unmount } = render(
        <MemoryRouter initialEntries={["/workshop/tokensig"]}>
          <SessionProvider>
            <TokenSig />
          </SessionProvider>
        </MemoryRouter>,
      );

      expect(
        await screen.findByTestId("tokensig-maintenance-banner"),
      ).toHaveTextContent("后端服务维护/升级中");
      expect(screen.queryByRole("button", { name: "开通 tokenSig 服务" })).toBeNull();
      expect(screen.getByRole("button", { name: "重新加载" })).toBeInTheDocument();
      expect(screen.getByTestId("tokensig-preview-text")).toHaveTextContent(
        "总计 tokens: 2.52B · 今日 48.6M",
      );
      unmount();
      vi.restoreAllMocks();
    }
  });

  it("较早的 GET 刷新响应晚于写操作返回时不会覆盖最新设备列表，且写操作期间禁用刷新按钮", async () => {
    let resolveDelayedGet: ((res: Response) => void) | null = null;
    let getCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResponse({
            user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
            csrfToken: "csrf-race",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url === "/api/tokensig/me/" && method === "GET") {
        getCount += 1;
        if (getCount === 1) {
          return Promise.resolve(
            jsonResponse({ profile: makeProfile(), devices: [makeDevice()] }),
          );
        }
        return new Promise<Response>((resolve) => {
          resolveDelayedGet = resolve;
        });
      }
      if (
        url === "/api/tokensig/me/devices/macbook-pro-01/delete/" &&
        method === "POST"
      ) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            profile: makeProfile({ deviceCount: 0 }),
            devices: [],
          }),
        );
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <SessionToastBridge>
            <TokenSig />
          </SessionToastBridge>
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("tokensig-device-list")).toHaveTextContent(
      "MacBook Pro",
    );

    // 触发一次较慢的手动刷新，随后立即点击保存触发写操作（中止并淘汰旧 GET）
    fireEvent.click(screen.getByRole("button", { name: "刷新设备列表" }));
    expect(resolveDelayedGet).not.toBeNull();

    // 在旧 GET 未返回前发起删除
    fireEvent.click(screen.getByRole("button", { name: "删除设备" }));
    expect(
      await screen.findByText("已清除设备「macbook-pro-01」的服务端记录。"),
    ).toBeInTheDocument();

    // 较早的旧 GET 携带删除前的数据晚到，不应回滚已删除结果
    await act(async () => {
      resolveDelayedGet?.(
        jsonResponse({ profile: makeProfile(), devices: [makeDevice()] }),
      );
    });
    expect(screen.queryByTestId("tokensig-device-list")).toBeNull();
  });

  it("复制 Promise 在页面卸载后才失败时不会向全局 ToastProvider 弹旧通知，且写操作仅清理本页上次通知", async () => {
    let rejectClipboard: ((err: Error) => void) | null = null;
    const origClipboard = navigator.clipboard;
    const origExecCommand = document.execCommand;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectClipboard = reject;
            }),
        ),
      },
    });
    document.execCommand = vi.fn(() => false);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/me/") {
        return jsonResponse({
          user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
          csrfToken: "csrf-copy",
          guestCommentsAllowed: true,
        });
      }
      if (url === "/api/tokensig/me/" && method === "GET") {
        return jsonResponse({ profile: makeProfile(), devices: [makeDevice()] });
      }
      if (url === "/api/tokensig/me/" && method === "POST") {
        return jsonResponse({ profile: makeProfile(), devices: [makeDevice()] });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    function ExternalNotifier() {
      const { showToast } = useToast();
      return (
        <button
          type="button"
          onClick={() => showToast({ tone: "info", text: "其他模块通知" })}
        >
          trigger-external
        </button>
      );
    }

    try {
      const { rerender } = render(
        <MemoryRouter initialEntries={["/workshop/tokensig"]}>
          <SessionProvider>
            <SessionToastBridge>
              <ExternalNotifier />
              <TokenSig />
            </SessionToastBridge>
          </SessionProvider>
        </MemoryRouter>,
      );

      expect(await screen.findByTestId("tokensig-signature-url")).toBeInTheDocument();

      // 1) 外部模块发出的 Toast 不应被 TokenSig 写操作误清
      fireEvent.click(screen.getByRole("button", { name: "trigger-external" }));
      expect(screen.getByText("其他模块通知")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "保存配置到云端" }));
      expect(await screen.findByText("签名配置已保存并实时生效。")).toBeInTheDocument();
      expect(screen.getByText("其他模块通知")).toBeInTheDocument();

      // 2) 点击复制短链，Promise 挂起期间卸载 TokenSig，随后 reject 不应弹出「复制失败」Toast
      fireEvent.click(screen.getByRole("button", { name: "复制短链" }));
      expect(rejectClipboard).not.toBeNull();

      rerender(
        <MemoryRouter initialEntries={["/workshop"]}>
          <SessionProvider>
            <SessionToastBridge>
              <ExternalNotifier />
              <div data-testid="other-page" />
            </SessionToastBridge>
          </SessionProvider>
        </MemoryRouter>,
      );
      expect(screen.getByTestId("other-page")).toBeInTheDocument();

      await act(async () => {
        rejectClipboard?.(new Error("clipboard denied"));
        await Promise.resolve();
      });
      expect(screen.queryByText("复制失败，请手动选中复制。")).toBeNull();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: origClipboard,
      });
      document.execCommand = origExecCommand;
    }
  });

  it("设备数为 0 但存在归档历史累计（totals.all > 0）时预览区展示真实历史累计而非示例数据", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return jsonResponse({
          user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
          csrfToken: "csrf-archived",
          guestCommentsAllowed: true,
        });
      }
      if (url === "/api/tokensig/me/") {
        return jsonResponse({
          profile: makeProfile({
            deviceCount: 0,
            totals: {
              todayDate: "2026-12-09",
              all: 5_000_000,
              today: 300_000,
              week: 900_000,
              month: 1_200_000,
              byTool: { "Claude Code": 5_000_000 },
              deviceCount: 0,
            },
          }),
          devices: [],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <SessionToastBridge>
            <TokenSig />
          </SessionToastBridge>
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("tokensig-signature-url")).toBeInTheDocument();
    const preview = screen.getByTestId("tokensig-preview-text");
    expect(preview).toHaveTextContent("总计 tokens: 5M · 今日 300K");
    expect(preview).not.toHaveTextContent("2.52B");
  });

  it("复制规则与复制地址默认具备明确可点击样式，点击复制成功后切换语义绿 .is-copied 反馈", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ user: null, csrfToken: "csrf-guest", guestCommentsAllowed: true }),
    );
    const origClipboard = navigator.clipboard;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    try {
      render(
        <MemoryRouter initialEntries={["/workshop/tokensig"]}>
          <SessionProvider>
            <SessionToastBridge>
              <TokenSig />
            </SessionToastBridge>
          </SessionProvider>
        </MemoryRouter>,
      );

      const copyRuleBtn = await screen.findByRole("button", { name: "复制规则" });
      const copyAddrBtn = screen.getByRole("button", { name: "复制地址" });
      expect(copyRuleBtn).toHaveClass("tokensig-btn-secondary");
      expect(copyRuleBtn).not.toHaveClass("is-copied");
      expect(copyAddrBtn).toHaveClass("tokensig-btn-secondary");

      fireEvent.click(copyRuleBtn);
      const copiedBtn = await screen.findByRole("button", { name: "已复制" });
      expect(copiedBtn).toHaveClass("is-copied");
      expect(writeText).toHaveBeenCalledWith("https://www.wangjinghong.com/api/tokensig/u/*");
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: origClipboard,
      });
    }
  });

  it("页面保持挂载跨越上海零点及恢复可见时自动刷新日期占位符，并在卸载时清理定时器与监听", async () => {
    vi.useFakeTimers();
    try {
      // 2026-12-17 23:59:59 Asia/Shanghai
      vi.setSystemTime(new Date("2026-12-17T15:59:59Z"));
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonResponse({ user: null, csrfToken: "csrf-guest", guestCommentsAllowed: true }),
      );
      const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
      const removeDocListenerSpy = vi.spyOn(document, "removeEventListener");
      const removeWinListenerSpy = vi.spyOn(window, "removeEventListener");

      const { unmount } = render(
        <MemoryRouter initialEntries={["/workshop/tokensig"]}>
          <SessionProvider>
            <SessionToastBridge>
              <TokenSig />
            </SessionToastBridge>
          </SessionProvider>
        </MemoryRouter>,
      );

      await act(async () => {
        await Promise.resolve();
      });

      const tplInput = screen.getByLabelText("签名文案");
      fireEvent.change(tplInput, {
        target: {
          value: "{day:2026-12-17} {days:2026-12-17} {until:2026-12-18}",
        },
      });
      const preview = screen.getByTestId("tokensig-preview-text");
      expect(preview).toHaveTextContent("1 0 1");

      // 定时推进跨过上海零点（2026-12-18 00:00:01 Asia/Shanghai），无需重新编辑模板即自动刷新
      await act(async () => {
        vi.advanceTimersByTime(2_000);
      });
      expect(preview).toHaveTextContent("2 1 0");

      // 模拟休眠跳变到下一天（2026-12-19 09:00:00 Asia/Shanghai）后恢复页面可见
      vi.setSystemTime(new Date("2026-12-19T01:00:00Z"));
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(preview).toHaveTextContent("3 2 0");

      unmount();
      expect(clearTimeoutSpy).toHaveBeenCalled();
      expect(removeDocListenerSpy).toHaveBeenCalledWith(
        "visibilitychange",
        expect.any(Function),
      );
      expect(removeWinListenerSpy).toHaveBeenCalledWith("focus", expect.any(Function));
    } finally {
      vi.useRealTimers();
    }
  });

  it("点击追加变量在长度恰好 200 字时完整插入，差 1 字超限时保持原模板并弹错误 Toast 不截断占位符", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ user: null, csrfToken: "csrf-guest", guestCommentsAllowed: true }),
    );

    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <SessionToastBridge>
            <TokenSig />
          </SessionToastBridge>
        </SessionProvider>
      </MemoryRouter>,
    );

    const todayShanghai = formatShanghaiDate();
    const expectedToken = `{day:${todayShanghai}}`; // 16 chars
    const tplInput = await screen.findByLabelText("签名文案");
    const dayBtn = screen.getByRole("button", { name: /\+ 第N天 \{day:YYYY-MM-DD\}/ });

    // 1) 差 1 字放不下：184 + 1(space) + 16 = 201 > 200 -> 保留原值不截断，并提示错误 Toast
    const tooLongBase = "a".repeat(200 - expectedToken.length); // 184 chars
    fireEvent.change(tplInput, { target: { value: tooLongBase } });
    fireEvent.click(dayBtn);
    expect(tplInput).toHaveValue(tooLongBase);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      `签名文案最多 200 字，当前剩余空间不足以插入 ${expectedToken}`,
    );

    // 2) 恰好 200 字：183 + 1(space) + 16 = 200 -> 完整插入且无残缺花括号
    const exactFitBase = "b".repeat(200 - expectedToken.length - 1); // 183 chars
    fireEvent.change(tplInput, { target: { value: exactFitBase } });
    fireEvent.click(dayBtn);
    expect(tplInput).toHaveValue(`${exactFitBase} ${expectedToken}`);
    expect((tplInput as HTMLInputElement).value.length).toBe(200);
    expect((tplInput as HTMLInputElement).value.endsWith("}")).toBe(true);
  });

  it("TokenSig.css 全部颜色复用 tokens.css 变量，不含裸十六进制或裸 rgb/hsl 色值，且保留预览卡片山景类与交互按钮令牌绑定", () => {
    expect(tokenSigCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(tokenSigCss).not.toMatch(/\brgba?\(\s*\d+/i);
    expect(tokenSigCss).not.toMatch(/\bhsla?\(\s*\d+/i);
    expect(tokenSigCss).toContain(".tokensig-banner-sky");
    expect(tokenSigCss).toContain(".tokensig-banner-mtn-far");
    expect(tokenSigCss).toContain(".tokensig-banner-mtn-near");
    expect(tokenSigCss).toContain(".tokensig-banner-mist");
    expect(tokenSigCss).toContain("var(--action-btn-bg)");
    expect(tokenSigCss).toContain("var(--status-ok-bg)");
  });
});
