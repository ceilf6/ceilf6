import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { SessionProvider } from "../session/SessionProvider";
import {
  extractRedirectHost,
  formatTokens,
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
    signatureUrl: "https://www.wangjinghong.com/api/tokensig/u/u_abc1234567/",
    writeTokenPrefix: "ts_live_a1b2…",
    template: "总计 tokens: {all} · 今日 {today}",
    unit: "en",
    iconKey: "",
    redirectUrl: "https://www.wangjinghong.com/tokensig",
    isSuspended: false,
    previewText: "总计 tokens: 1.5M · 今日 200K",
    totals: {
      all: 1_500_000,
      today: 200_000,
      week: 800_000,
      month: 1_200_000,
      tools: 2,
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

  it("格式化与预览辅助函数与后端/CLI 口径一致", () => {
    expect(formatTokens(2_521_000_000, "en")).toBe("2.52B");
    expect(formatTokens(48_600_000, "en")).toBe("48.6M");
    expect(formatTokens(2_521_000_000, "zh")).toBe("25.2亿");
    expect(formatTokens(48_600_000, "zh")).toBe("4860万");
    expect(
      renderSignaturePreview(
        "AI { all } / 今日 {today} ({tools})",
        "en",
        { all: 1_500_000, today: 25_000, week: 0, month: 0, tools: 3 },
      ),
    ).toBe("AI 1.5M / 今日 25K (3)");
    expect(extractRedirectHost("https://acme.feishu.cn/wiki/Abc123")).toBe(
      "acme.feishu.cn",
    );
    expect(extractRedirectHost("javascript:alert(1)")).toBeNull();
  });

  it("未登录状态下可实时操作签名预览框、切换单位与跳转链接预览，并引导原生登录", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ user: null, csrfToken: "csrf-guest", guestCommentsAllowed: true }),
    );

    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/tokensig"]}>
        <SessionProvider>
          <TokenSig />
        </SessionProvider>
      </MemoryRouter>,
    );

    const loginLink = await screen.findByRole("link", { name: "登录以开通服务" });
    expect(loginLink).toHaveAttribute(
      "href",
      `/accounts/login/?next=${encodeURIComponent("/tokensig")}`,
    );

    const preview = screen.getByTestId("tokensig-preview-text");
    expect(preview).toHaveTextContent("总计 tokens: 2.52B · 今日 48.6M");

    await user.click(screen.getByRole("radio", { name: /中文单位/ }));
    expect(preview).toHaveTextContent("总计 tokens: 25.2亿 · 今日 4860万");

    const redirectInput = screen.getByLabelText("点击签名后跳转链接");
    fireEvent.change(redirectInput, {
      target: { value: "https://acme.feishu.cn/wiki/DocToken123" },
    });
    expect(screen.getByTestId("tokensig-redirect-host")).toHaveTextContent(
      "点击签名跳转 → acme.feishu.cn",
    );

    expect(
      screen.getByText("任意企业飞书租户 3 分钟自助接入指引"),
    ).toBeInTheDocument();
  });

  it("已登录未开通时点击开通走 POST 并携带 SessionProvider 的 X-CSRFToken，单次展示密钥且命令不含明文", async () => {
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
      <MemoryRouter initialEntries={["/tokensig"]}>
        <SessionProvider>
          <TokenSig />
        </SessionProvider>
      </MemoryRouter>,
    );

    const initBtn = await screen.findByRole("button", { name: "开通 tokenSig 服务" });
    await user.click(initBtn);

    const secretCard = await screen.findByTestId("tokensig-revealed-token");
    expect(secretCard).toHaveTextContent("ts_live_secret_once_9999");
    expect(secretCard).toHaveTextContent("node ./bin/tokensig.mjs init --server");
    const cmdPre = secretCard.querySelector("pre");
    expect(cmdPre?.textContent).not.toContain("ts_live_secret_once_9999");

    const initCall = fetchSpy.mock.calls.find(
      ([url, init]) => url === "/api/tokensig/me/init/" && init?.method === "POST",
    );
    expect(initCall).toBeDefined();
    const headers = initCall![1]?.headers as Record<string, string>;
    expect(headers["X-CSRFToken"]).toBe("csrf-from-session-provider");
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
      <MemoryRouter initialEntries={["/tokensig"]}>
        <SessionProvider>
          <TokenSig />
        </SessionProvider>
      </MemoryRouter>,
    );

    expect(await screen.findByTestId("tokensig-signature-url")).toHaveTextContent(
      "https://www.wangjinghong.com/api/tokensig/u/u_abc1234567/",
    );
    expect(screen.getByTestId("tokensig-device-list")).toHaveTextContent("MacBook Pro");

    // 1) 修改并保存配置（POST /api/tokensig/me/）
    await user.click(screen.getByRole("radio", { name: /中文单位/ }));
    await user.click(screen.getByRole("button", { name: "保存配置到云端" }));
    expect(await screen.findByText("签名配置已保存并实时生效。")).toBeInTheDocument();

    const saveCall = fetchSpy.mock.calls.find(
      ([url, init]) => url === "/api/tokensig/me/" && init?.method === "POST",
    );
    expect(saveCall).toBeDefined();
    expect((saveCall?.[1]?.headers as Record<string, string> | undefined)?.["X-CSRFToken"]).toBe(
      "csrf-member-token",
    );

    // 2) 删除设备（POST /api/tokensig/me/devices/macbook-pro-01/delete/）
    await user.click(screen.getByRole("button", { name: "删除设备" }));
    expect(
      await screen.findByText("已清除设备「macbook-pro-01」的服务端记录。"),
    ).toBeInTheDocument();
    const deleteCall = fetchSpy.mock.calls.find(
      ([url, init]) =>
        url === "/api/tokensig/me/devices/macbook-pro-01/delete/" &&
        init?.method === "POST",
    );
    expect(deleteCall).toBeDefined();
    expect((deleteCall?.[1]?.headers as Record<string, string> | undefined)?.["X-CSRFToken"]).toBe(
      "csrf-member-token",
    );

    // 3) 轮换写入密钥（POST /api/tokensig/me/rotate-token/）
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
    expect((rotateCall?.[1]?.headers as Record<string, string> | undefined)?.["X-CSRFToken"]).toBe(
      "csrf-member-token",
    );
  });

  it("后端返回 404 或 503 时优雅降级显示维护提示，交互式预览仍可用", async () => {
    for (const status of [404, 503]) {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url === "/api/me/") {
          return jsonResponse({
            user: { id: 7, displayName: "测试成员", isCommentAdmin: false },
            csrfToken: "csrf-maint",
            guestCommentsAllowed: true,
          });
        }
        return jsonResponse({ error: "service_unavailable" }, status);
      });

      const { unmount } = render(
        <MemoryRouter initialEntries={["/tokensig"]}>
          <SessionProvider>
            <TokenSig />
          </SessionProvider>
        </MemoryRouter>,
      );

      expect(
        await screen.findByTestId("tokensig-maintenance-banner"),
      ).toHaveTextContent("后端服务维护/升级中");
      expect(screen.getByTestId("tokensig-preview-text")).toHaveTextContent(
        "总计 tokens: 2.52B · 今日 48.6M",
      );
      unmount();
      vi.restoreAllMocks();
    }
  });

  it("TokenSig.css 全部颜色复用 tokens.css 变量，不含裸十六进制或裸 rgb/hsl 色值", () => {
    expect(tokenSigCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(tokenSigCss).not.toMatch(/\brgba?\(\s*\d+/i);
    expect(tokenSigCss).not.toMatch(/\bhsla?\(\s*\d+/i);
  });
});
