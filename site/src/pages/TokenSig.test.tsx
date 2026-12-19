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
import {
  CATALOG_CACHE_TTL_MS,
  FALLBACK_ICON_GROUPS,
  LEGACY_ICON_EXT_ENTRIES,
  SEARCH_BATCH_SIZE,
  buildFeishuIconUrl,
  getCachedTokenSigIconCatalog,
  isKnownHostedIcon,
  loadTokenSigIconCatalog,
  resetTokenSigIconCatalogForTests,
  resolveTokenSigIconsBaseUrl,
} from "../data/tokensigIcons";
import { PUBLISHED_THEMES } from "../theme/theme";
import {
  contrast,
  loadThemeVars,
  over,
  rgbOf,
} from "../../scripts/decor-contrast.mjs";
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
    resetTokenSigIconCatalogForTests();
    vi.unstubAllEnvs();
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

    // 动图图标面板默认单组按需挂载（避免一次性挂载 1,400+ 个 <img>），未加载远端 catalog 时优雅回退内置精选分组
    const groupBar = screen.getByRole("group", { name: "动图图标分组" });
    expect(groupBar).toHaveTextContent("本月热门");
    expect(groupBar).toHaveTextContent("奥特曼专区");
    expect(groupBar).toHaveTextContent("飞书表情");
    const gallery = screen.getByTestId("tokensig-icon-gallery");
    expect(gallery).toHaveTextContent("本月热门");
    const fallbackTotal = FALLBACK_ICON_GROUPS.reduce((sum, g) => sum + g.images.length, 0);
    expect(fallbackTotal).toBe(24);
    expect(gallery.querySelectorAll("img.tokensig-feishu-tint").length).toBe(
      FALLBACK_ICON_GROUPS[0].images.length,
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
      if (url === "/api/tokensig/me/") {
        attempt += 1;
        if (attempt === 1) {
          return jsonResponse({ error: "server_error", message: "内部错误" }, 500);
        }
        return jsonResponse({ profile: makeProfile(), devices: [] });
      }
      return jsonResponse({ error: "not_found" }, 404);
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
    expect(tokenSigCss).not.toMatch(/\.tokensig-group-chip-count\s*\{[^}]*opacity\s*:/);

    // r04-seat02-R3：校验 .tokensig-group-chip 及其子计数文字在三套主题（尤以 shore 浅色底）
    // 静止、悬浮与选中三态叠加页面底 -> 面板 -> 分组栏 -> 胶囊背景后的实际 WCAG AA 对比度 >= 4.5:1
    const themeVars = loadThemeVars();
    const parseTokenColor = (
      vars: Map<string, string>,
      expr: string,
    ): { rgb: number[]; alpha: number } => {
      const t = expr.trim();
      const vMatch = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(t);
      if (vMatch) return parseTokenColor(vars, vars.get(vMatch[1])!);
      const rgbMatch = /^rgb\(\s*var\(\s*--([a-z0-9-]+)-rgb\s*\)\s*\)$/i.exec(t);
      if (rgbMatch) return { rgb: rgbOf(vars, rgbMatch[1]), alpha: 1 };
      const rgbaMatch =
        /^rgba\(\s*var\(\s*--([a-z0-9-]+)-rgb\s*\)\s*,\s*([0-9.]+)\s*\)$/i.exec(t);
      if (rgbaMatch) return { rgb: rgbOf(vars, rgbaMatch[1]), alpha: Number(rgbaMatch[2]) };
      throw new Error(`Unsupported color expr: ${expr}`);
    };

    for (const theme of PUBLISHED_THEMES) {
      const vars = themeVars[theme];
      const panelLayer = parseTokenColor(vars, vars.get("--panel-bg")!);
      const scrollBoxBg = { rgb: rgbOf(vars, "bg-ink"), alpha: 0.28 };
      const states = [
        {
          name: "rest",
          fg: parseTokenColor(vars, "var(--text-main)"),
          bg: { rgb: rgbOf(vars, "panel"), alpha: 0.65 },
        },
        {
          name: "hover",
          fg: parseTokenColor(vars, vars.get("--action-btn-fg")!),
          bg: parseTokenColor(vars, vars.get("--action-btn-bg")!),
        },
        {
          name: "active",
          fg: parseTokenColor(vars, vars.get("--action-btn-hover-fg")!),
          bg: parseTokenColor(vars, vars.get("--action-btn-hover-bg")!),
        },
      ];
      for (const pageStop of ["bg-void", "bg-deep", "bg-midnight"] as const) {
        const pageBg = rgbOf(vars, pageStop);
        const overPanel = over(pageBg, panelLayer.rgb, panelLayer.alpha);
        const overBar = over(overPanel, scrollBoxBg.rgb, scrollBoxBg.alpha);
        for (const st of states) {
          const chipBg = over(overBar, st.bg.rgb, st.bg.alpha);
          const chipFg = over(chipBg, st.fg.rgb, st.fg.alpha);
          expect(
            contrast(chipFg, chipBg),
            `${theme} (${pageStop}) group-chip (${st.name}) contrast < 4.5`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("LEGACY_ICON_EXT_ENTRIES 与 tokensig_legacy_icons.json 95 项逐一一致，且 resolveTokenSigIconsBaseUrl 严格校验协议与前缀", () => {
    const legacyManifest = JSON.parse(
      readFileSync(resolve(process.cwd(), "scripts/tokensig_legacy_icons.json"), "utf8"),
    ) as Array<{ k: string; e: "png" | "gif" }>;
    expect(LEGACY_ICON_EXT_ENTRIES.length).toBe(95);
    expect(legacyManifest.length).toBe(95);
    const entryMap = new Map(LEGACY_ICON_EXT_ENTRIES);
    for (const item of legacyManifest) {
      expect(entryMap.get(item.k)).toBe(item.e);
      expect(isKnownHostedIcon(item.k)).toBe(true);
      expect(buildFeishuIconUrl(item.k)).toBe(`/tokensig-icons/${item.k}.${item.e}`);
    }

    expect(resolveTokenSigIconsBaseUrl()).toBe("/tokensig-icons");
    expect(resolveTokenSigIconsBaseUrl("")).toBe("/tokensig-icons");
    expect(resolveTokenSigIconsBaseUrl("/tokensig-icons///")).toBe("/tokensig-icons");
    expect(resolveTokenSigIconsBaseUrl("/static-icons/v1/")).toBe("/static-icons/v1");
    expect(resolveTokenSigIconsBaseUrl("https://cdn.wangjinghong.com/tokensig-icons/")).toBe(
      "https://cdn.wangjinghong.com/tokensig-icons",
    );

    // 拒绝协议相对 URL、非 HTTPS、含凭据/查询串/锚点、路径穿越或非斜杠相对前缀
    for (const invalid of [
      "//evil.example.com/icons",
      "http://cdn.wangjinghong.com/icons",
      "javascript:alert(1)",
      "https://user:pass@cdn.wangjinghong.com/icons",
      "https://cdn.wangjinghong.com/icons?token=1",
      "https://cdn.wangjinghong.com/icons#frag",
      "https://cdn.wangjinghong.com/icons/../secret",
      "https://cdn.wangjinghong.com/icons/%2e%2e/secret",
      "/tokensig-icons/../secret",
      "/tokensig-icons/%2e%2e/secret",
      "tokensig-icons",
    ]) {
      expect(resolveTokenSigIconsBaseUrl(invalid)).toBe("/tokensig-icons");
    }

    vi.stubEnv("VITE_TOKENSIG_ICONS_BASE_URL", "https://assets.wangjinghong.com/icons/");
    expect(resolveTokenSigIconsBaseUrl()).toBe("https://assets.wangjinghong.com/icons");
    expect(
      buildFeishuIconUrl("img_v3_02e1_46ba1ab9-fb2e-4b75-b532-35cc563cc00g"),
    ).toBe(
      "https://assets.wangjinghong.com/icons/img_v3_02e1_46ba1ab9-fb2e-4b75-b532-35cc563cc00g.gif",
    );
  });

  it("parseTokenSigIconCatalog 对齐 S1 validate_catalog_data fail-closed 契约：拒绝计数失配、重复分组名与非法映射元数据", async () => {
    const validKeyA = "img_v3_02e1_cf42a888-b257-4f5a-9ad7-22317623e75g";
    const validKeyB = "img_v3_02h9_shinchan_item_0001";
    const outsideKey = "img_v3_02zz_not_in_catalog_9999";

    const baseValid = {
      version: 1,
      totalGroups: 2,
      totalItems: 2,
      uniqueIcons: 2,
      primaryAppId: "cli_ab9d1f88e2381d07",
      primaryAppMappedKeys: [validKeyA],
      primaryAppMapSha256: "a".repeat(64),
      groups: [
        { name: "本月热门", images: [{ k: validKeyA, d: "TOP 1", e: "png" }] },
        { name: "蜡笔小新", images: [{ k: validKeyB, d: "#1", e: "gif" }] },
      ],
    };

    const malformedPayloads: unknown[] = [
      // uniqueIcons 与实际唯一图标数不一致
      { ...baseValid, uniqueIcons: 999 },
      // totalGroups 与 groups.length 不一致
      { ...baseValid, totalGroups: 3 },
      // totalItems 与总条目数不一致
      { ...baseValid, totalItems: 5 },
      // 重复分组名
      {
        ...baseValid,
        groups: [
          { name: "本月热门", images: [{ k: validKeyA, d: "TOP 1", e: "png" }] },
          { name: "本月热门", images: [{ k: validKeyB, d: "#1", e: "gif" }] },
        ],
      },
      // 含 primaryAppMappedKeys 但缺有效 primaryAppId
      { ...baseValid, primaryAppId: "   " },
      // 含 primaryAppId 但 primaryAppMappedKeys 非数组
      { ...baseValid, primaryAppMappedKeys: undefined },
      // primaryAppMappedKeys 含重复 Key
      { ...baseValid, primaryAppMappedKeys: [validKeyA, validKeyA] },
      // primaryAppMappedKeys 含不在 catalog groups 内的 Key
      { ...baseValid, primaryAppMappedKeys: [outsideKey] },
      // primaryAppMapSha256 非 64 位小写十六进制或为 null
      { ...baseValid, primaryAppMapSha256: "invalid-sha" },
      { ...baseValid, primaryAppMapSha256: null },
    ];

    for (const badPayload of malformedPayloads) {
      resetTokenSigIconCatalogForTests();
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse(badPayload));
      const res = await loadTokenSigIconCatalog({ forceReload: true });
      expect(res).toBeNull();
      vi.restoreAllMocks();
    }

    resetTokenSigIconCatalogForTests();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse(baseValid));
    const okCatalog = await loadTokenSigIconCatalog({ forceReload: true });
    expect(okCatalog?.uniqueIcons).toBe(2);
    expect(isKnownHostedIcon(validKeyB)).toBe(true);

    // r04-seat02-R1：当动态导入解析器分包长期挂起时，timeoutMs 必须覆盖整个异步链路返回 null、清理 inflight 且迟到结果不写缓存
    resetTokenSigIconCatalogForTests();
    let resolveHungParser!: (mod: {
      resolveCatalogResponse: (p: Promise<Response | null>) => Promise<typeof okCatalog>;
    }) => void;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("Unavailable", { status: 503 }));
    const hungResult = await loadTokenSigIconCatalog({
      timeoutMs: 15,
      importParser: () =>
        new Promise((res) => {
          resolveHungParser = res;
        }),
    });
    expect(hungResult).toBeNull();
    expect(getCachedTokenSigIconCatalog()).toBeNull();
    // 迟到的解析器返回亦绝不污染缓存，后续正常重试可成功恢复
    resolveHungParser({
      resolveCatalogResponse: async () => okCatalog,
    });
    await Promise.resolve();
    expect(getCachedTokenSigIconCatalog()).toBeNull();

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse(baseValid));
    const recovered = await loadTokenSigIconCatalog();
    expect(recovered?.uniqueIcons).toBe(2);

    // r04-seat02-R2：成功缓存具备与 Nginx max-age=300 对齐的 TTL，过期后再次进入页面会自动重拉最新映射
    vi.restoreAllMocks();
    let fakeNow = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    resetTokenSigIconCatalogForTests();
    const unmappedV1 = {
      version: 1,
      totalGroups: 1,
      totalItems: 1,
      uniqueIcons: 1,
      groups: [{ name: "本月热门", images: [{ k: validKeyA, d: "TOP 1", e: "png" }] }],
    };
    const mappedV2 = {
      ...unmappedV1,
      primaryAppId: "cli_ab9d1f88e2381d07",
      primaryAppMappedKeys: [validKeyA],
    };
    const ttlFetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse(unmappedV1))
      .mockResolvedValueOnce(jsonResponse(mappedV2));

    const firstLoad = await loadTokenSigIconCatalog();
    expect(firstLoad?.primaryAppMappedKeys).toBeUndefined();
    expect(ttlFetchSpy).toHaveBeenCalledTimes(1);

    // TTL 窗口内复用内存缓存，不重复请求
    fakeNow += CATALOG_CACHE_TTL_MS - 1_000;
    const withinTtl = await loadTokenSigIconCatalog();
    expect(withinTtl?.primaryAppMappedKeys).toBeUndefined();
    expect(ttlFetchSpy).toHaveBeenCalledTimes(1);

    // 越过 300s TTL 后自动重新请求并拿到最新 primaryAppMappedKeys
    fakeNow += 2_000;
    expect(getCachedTokenSigIconCatalog()).toBeNull();
    const afterTtl = await loadTokenSigIconCatalog();
    expect(afterTtl?.primaryAppMappedKeys).toEqual([validKeyA]);
    expect(ttlFetchSpy).toHaveBeenCalledTimes(2);
  });

  it("异步加载 71 组 catalog.json：加载期与 503 回退态均防外链抖动、自动定位已存图标分组、真正跨组检索去重分批与失败重试恢复", async () => {
    const savedNewKey = "img_v3_02h9_shinchan_item_0001";
    const mappedLegacyKey = "img_v3_02e1_cf42a888-b257-4f5a-9ad7-22317623e75g";
    const customTenantKey = "img_v3_custom_tenant_only_99999";

    const shinchanItems = Array.from({ length: 150 }, (_, idx) => ({
      k:
        idx === 0
          ? savedNewKey
          : `img_v3_02h9_shinchan_item_${String(idx + 1).padStart(4, "0")}`,
      d: `#${idx + 1}`,
      e: idx === 0 ? ("gif" as const) : ("png" as const),
    }));
    // 扩展分组1 额外复用 mappedLegacyKey，构造跨组重复图标以检验跨组检索去重（totalItems=221, uniqueIcons=220）
    const otherGroups = Array.from({ length: 69 }, (_, idx) => ({
      name: `扩展分组${idx + 1}`,
      images:
        idx === 0
          ? [
              { k: mappedLegacyKey, d: "跨组复用热门图标", e: "png" as const },
              {
                k: `img_v3_02lk_extra_group_${String(idx + 1).padStart(4, "0")}`,
                d: `扩展描述${idx + 1}`,
                e: "png" as const,
              },
            ]
          : [
              {
                k: `img_v3_02lk_extra_group_${String(idx + 1).padStart(4, "0")}`,
                d: `扩展描述${idx + 1}`,
                e: "png" as const,
              },
            ],
    }));
    const mockCatalog = {
      version: 1,
      totalGroups: 71,
      totalItems: 1 + 150 + 70,
      uniqueIcons: 220,
      primaryAppId: "cli_ab9d1f88e2381d07",
      primaryAppMappedKeys: [mappedLegacyKey],
      groups: [
        {
          name: "本月热门",
          images: [{ k: mappedLegacyKey, d: "TOP 1 · 热门", e: "png" as const }],
        },
        {
          name: "蜡笔小新",
          images: shinchanItems,
        },
        ...otherGroups,
      ],
    };

    let resolveCatalog!: (res: Response) => void;
    let catalogCallCount = 0;
    const catalogCacheModes: Array<RequestCache | undefined> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResponse({
            user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
            csrfToken: "csrf-s2",
            guestCommentsAllowed: true,
          }),
        );
      }
      if (url === "/api/tokensig/me/") {
        return Promise.resolve(
          jsonResponse({
            profile: makeProfile({ iconKey: savedNewKey }),
            devices: [],
          }),
        );
      }
      if (url === "/tokensig-icons/catalog.json") {
        catalogCallCount += 1;
        catalogCacheModes.push(init?.cache);
        if (catalogCallCount === 1) {
          return new Promise<Response>((res) => {
            resolveCatalog = res;
          });
        }
        return Promise.resolve(jsonResponse(mockCatalog));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const user = userEvent.setup();
    const { unmount } = render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <TokenSig />
        </SessionProvider>
      </MemoryRouter>,
    );

    // 1) /api/tokensig/me/ 已先返回（保存了新增分组图标 savedNewKey），但 catalog.json 仍在加载中：
    //    预览卡片暂渲染 DefaultLinkIcon 占位，绝不提前发往 open.feishu.cn！
    expect(await screen.findByTestId("tokensig-signature-url")).toBeInTheDocument();
    expect(screen.getByLabelText("当前图标 Key")).toHaveValue(savedNewKey);
    const previewCard = screen.getByTestId("tokensig-preview-card");
    expect(previewCard.querySelector("img.tokensig-feishu-tint")).toBeNull();
    expect(previewCard.querySelector("svg.tokensig-default-link-svg")).not.toBeNull();

    // 2) 首次模拟 catalog.json 加载失败（503）-> 优雅回退 24 款内置精选并展示「重试加载」，
    //    且回退态下未知的已保存 Key 仍保持 DefaultLinkIcon 占位，绝不跳去请求 open.feishu.cn！
    await act(async () => {
      resolveCatalog(new Response("Unavailable", { status: 503 }));
    });
    const fallbackBanner = await screen.findByTestId("tokensig-catalog-fallback");
    expect(fallbackBanner).toHaveTextContent("24");
    expect(previewCard.querySelector("img.tokensig-feishu-tint")).toBeNull();
    expect(previewCard.querySelector("svg.tokensig-default-link-svg")).not.toBeNull();
    const retryCatalogBtn = screen.getByRole("button", { name: "重试加载" });

    // 3) 点击「重试加载」成功后：71 个分组就绪，预览卡片立即切换为自托管 /tokensig-icons/*.gif，
    //    且自动定位到已保存图标所属的「蜡笔小新」分组（挂载 150 张并高亮当前项）！
    await user.click(retryCatalogBtn);
    expect(await screen.findByRole("tab", { name: /动图图标（220）/ })).toBeInTheDocument();
    expect(screen.queryByTestId("tokensig-catalog-fallback")).toBeNull();
    const loadedPreviewImg = previewCard.querySelector("img.tokensig-feishu-tint");
    expect(loadedPreviewImg?.getAttribute("src")).toBe(
      `/tokensig-icons/${savedNewKey}.gif`,
    );
    const gallery = screen.getByTestId("tokensig-icon-gallery");
    expect(screen.getByRole("button", { name: /^蜡笔小新/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(gallery.querySelectorAll("img.tokensig-feishu-tint").length).toBe(150);

    // 4) 该新增预设图标尚未在 primaryAppMappedKeys 中 -> 显示主应用未同步提示 + 常驻企业自建应用隔离说明
    expect(screen.getByTestId("tokensig-icon-sync-notice")).toHaveTextContent(
      "本站默认飞书应用尚未同步此图标映射",
    );
    expect(screen.getByTestId("tokensig-app-isolation-note")).toHaveTextContent(
      "app_id",
    );

    // 5) 手动切换到仅 1 张图的「本月热门」分组后，仅按需挂载该分组的 1 张图标
    await user.click(screen.getByRole("button", { name: /^本月热门/ }));
    expect(screen.getByRole("button", { name: /^本月热门/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(gallery.querySelectorAll("img.tokensig-feishu-tint").length).toBe(1);

    // 6) 在当前激活分组为「本月热门」（不匹配查询词）的状态下执行真正跨组检索：
    //    a) 搜索带中文空格的纯分组名「蜡 笔 小 新」（组内条目描述仅为 #1..#150）：首批 120 项，加载更多后 150 项
    expect(SEARCH_BATCH_SIZE).toBe(120);
    const filterInput = screen.getByLabelText("图标过滤");
    fireEvent.change(filterInput, { target: { value: "蜡 笔 小 新" } });
    expect(gallery.querySelectorAll("img.tokensig-feishu-tint").length).toBe(120);
    await user.click(screen.getByRole("button", { name: /加载更多（剩余 30 项）/ }));
    expect(gallery.querySelectorAll("img.tokensig-feishu-tint").length).toBe(150);

    //    b) 搜索公共前缀「img_v3_」（横跨全部 71 组共 221 条记录，其中 mappedLegacyKey 跨两组重复）：
    //       去重后总计应严格为 220 项（首批 120 项，剩余 100 项，点击加载更多后挂载 220 项而非 221 项）
    fireEvent.change(filterInput, { target: { value: "img_v3_" } });
    expect(gallery.querySelectorAll("img.tokensig-feishu-tint").length).toBe(120);
    await user.click(screen.getByRole("button", { name: /加载更多（剩余 100 项）/ }));
    expect(gallery.querySelectorAll("img.tokensig-feishu-tint").length).toBe(220);

    //    c) 在跨组检索中点选「扩展分组1」图标后清空检索：自动切到「扩展分组1」使已选图标保持可见；并校验重试走 cache: no-store
    expect(catalogCacheModes).toEqual([undefined, "no-store"]);
    await user.click(
      screen.getByRole("button", { name: "动图图标 扩展描述1（扩展分组1）" }),
    );
    fireEvent.change(filterInput, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "扩展分组1" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // 7) 切回「本月热门」选中已映射旧图标时不展示未同步警告；输入真实企业自有自定义 Key 时回落至 open.feishu.cn
    await user.click(screen.getByRole("button", { name: /^本月热门/ }));
    await user.click(screen.getByRole("button", { name: /动图图标 TOP 1/ }));
    expect(screen.queryByTestId("tokensig-icon-sync-notice")).toBeNull();

    fireEvent.change(screen.getByLabelText("当前图标 Key"), {
      target: { value: customTenantKey },
    });
    expect(screen.queryByTestId("tokensig-icon-sync-notice")).toBeNull();
    expect(
      previewCard.querySelector("img.tokensig-feishu-tint")?.getAttribute("src"),
    ).toBe(`https://open.feishu.cn/open-apis/block-kit/image/${customTenantKey}`);

    // 8) 补充：在 catalog.json 尚处于 loading 挂起期间手工输入企业自定义 Key 立即渲染外链预览；
    //    且当全新源站发布不含 primaryAppMappedKeys 的基础 catalog.json（部署手册 1A）时，选中预设图标必须展示未同步提示！
    unmount();
    resetTokenSigIconCatalogForTests();
    let resolveUnmappedCatalog!: (res: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          jsonResponse({ user: null, csrfToken: "csrf-guest", guestCommentsAllowed: true }),
        );
      }
      if (url === "/tokensig-icons/catalog.json") {
        return new Promise<Response>((res) => {
          resolveUnmappedCatalog = res;
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    render(
      <MemoryRouter initialEntries={["/workshop/tokensig"]}>
        <SessionProvider>
          <TokenSig />
        </SessionProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("link", { name: "登录以开通服务" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("当前图标 Key"), {
      target: { value: customTenantKey },
    });
    expect(
      screen
        .getByTestId("tokensig-preview-card")
        .querySelector("img.tokensig-feishu-tint")
        ?.getAttribute("src"),
    ).toBe(`https://open.feishu.cn/open-apis/block-kit/image/${customTenantKey}`);

    await act(async () => {
      resolveUnmappedCatalog(
        jsonResponse({
          version: 1,
          totalGroups: 1,
          totalItems: 1,
          uniqueIcons: 1,
          groups: [
            {
              name: "本月热门",
              images: [{ k: mappedLegacyKey, d: "TOP 1", e: "png" }],
            },
          ],
        }),
      );
    });
    await user.click(await screen.findByRole("button", { name: /动图图标 TOP 1/ }));
    expect(screen.getByTestId("tokensig-icon-sync-notice")).toHaveTextContent(
      "本站默认飞书应用尚未同步此图标映射",
    );
  });
});
