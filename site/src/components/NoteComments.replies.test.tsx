import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const MEMBER_SESSION = {
  user: { id: 9, displayName: "成员甲", isCommentAdmin: false },
  csrfToken: "csrf-member-9",
  guestCommentsAllowed: true,
};

function rootItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 401,
    body: "带回复的根评论",
    createdAt: "2026-12-04T08:00:00Z",
    canDelete: true,
    author: { kind: "member", id: 9, displayName: "成员甲" },
    parentId: null,
    replyTo: null,
    replyCount: 3,
    latestReply: null,
    ...overrides,
  };
}

interface CapturedRequest {
  url: string;
  body?: BodyInit | null;
  headers: Record<string, string>;
}

function captureRequest(url: string, init: RequestInit | undefined): CapturedRequest {
  return {
    url,
    body: init?.body,
    headers: (init?.headers ?? {}) as Record<string, string>,
  };
}

describe("NoteComments 楼中楼删除保护接线（S3）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.sessionStorage.clear();
  });

  it("根评论删除确认文案带回复数，随后发出的请求体恰好携带该 N", async () => {
    const deletes: CapturedRequest[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(jsonResponse(MEMBER_SESSION));
      }
      if (url === "/api/comments/401/delete/" && init?.method === "POST") {
        deletes.push(captureRequest(url, init));
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(
        jsonResponse({
          items: [rootItem()],
          nextBefore: null,
          repliesEnabled: true,
        }),
      );
    });

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;

    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    expect(within(card).getByText("确认删除？（含 3 条回复）")).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.queryByText("带回复的根评论")).toBeNull();
    });

    expect(deletes).toHaveLength(1);
    expect(deletes[0].headers["Content-Type"]).toBe("application/json");
    expect(deletes[0].body).toBe(JSON.stringify({ expectedReplyCount: 3 }));
  });

  it("409 reply_count_changed 后补拉权威摘要、容器项更新并要求用户重新确认", async () => {
    const deletes: CapturedRequest[] = [];
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/me/") {
        return Promise.resolve(jsonResponse(MEMBER_SESSION));
      }
      if (url === "/api/comments/401/delete/" && init?.method === "POST") {
        deletes.push(captureRequest(url, init));
        return Promise.resolve(
          jsonResponse(
            {
              code: "reply_count_changed",
              message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
              replyCount: 5,
            },
            409,
          ),
        );
      }
      if (url === "/api/comments/401/replies/") {
        return Promise.resolve(
          jsonResponse({
            root: rootItem({ replyCount: 5 }),
            items: [],
            nextAfter: null,
          }),
        );
      }
      return Promise.resolve(
        jsonResponse({
          items: [rootItem()],
          nextBefore: null,
          repliesEnabled: true,
        }),
      );
    });

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;

    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));

    // 补拉权威摘要后，容器里的条目已更新为 5 条回复并再次要求确认
    expect(
      await within(card).findByText("确认删除？（含 5 条回复）"),
    ).toBeInTheDocument();
    expect(
      within(card).getByText("该评论下已有 5 条回复，请再次确认删除。"),
    ).toBeInTheDocument();
    expect(requestedUrls).toContain("/api/comments/401/replies/");

    // 用户重新确认时携带更新后的回复数
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(deletes.length).toBe(2);
    });
    expect(deletes[1].body).toBe(JSON.stringify({ expectedReplyCount: 5 }));
  });

  it("409 后补拉回复列表返回 404 时移除该根评论卡片", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(jsonResponse(MEMBER_SESSION));
      }
      if (url === "/api/comments/401/delete/" && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse(
            {
              code: "reply_count_changed",
              message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
              replyCount: 5,
            },
            409,
          ),
        );
      }
      if (url === "/api/comments/401/replies/") {
        return Promise.resolve(
          jsonResponse(
            { code: "comment_not_found", message: "未找到对应的评论。" },
            404,
          ),
        );
      }
      return Promise.resolve(
        jsonResponse({
          items: [rootItem()],
          nextBefore: null,
          repliesEnabled: true,
        }),
      );
    });

    render(<NoteComments slug="cc-source-analysis" />);
    expect(await screen.findByText("带回复的根评论")).toBeInTheDocument();
    const card = screen.getByText("带回复的根评论").closest("li")!;

    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(screen.queryByText("带回复的根评论")).toBeNull();
    });
  });

  it("服务端不支持楼中楼时：删除请求不带 expectedReplyCount 与 Content-Type，也不渲染任何回复入口", async () => {
    const deletes: CapturedRequest[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(jsonResponse(MEMBER_SESSION));
      }
      if (url === "/api/comments/401/delete/" && init?.method === "POST") {
        deletes.push(captureRequest(url, init));
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      // 旧后端：没有 repliesEnabled 能力标记
      return Promise.resolve(
        jsonResponse({ items: [rootItem({ replyCount: 0 })], nextBefore: null }),
      );
    });

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;

    expect(within(card).queryByRole("button", { name: /回复/ })).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    expect(within(card).getByText("确认删除？")).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(screen.queryByText("带回复的根评论")).toBeNull();
    });
    expect(deletes).toHaveLength(1);
    expect(deletes[0].body).toBeUndefined();
    expect(deletes[0].headers["Content-Type"]).toBeUndefined();
  });

  it("服务端不支持楼中楼时收到 409：展示服务端提示、退出确认态、不补拉也不重试", async () => {
    const requestedUrls: string[] = [];
    const deletes: CapturedRequest[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/me/") {
        return Promise.resolve(jsonResponse(MEMBER_SESSION));
      }
      if (url === "/api/comments/401/delete/" && init?.method === "POST") {
        deletes.push(captureRequest(url, init));
        return Promise.resolve(
          jsonResponse(
            {
              code: "reply_count_changed",
              message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
              replyCount: 5,
            },
            409,
          ),
        );
      }
      return Promise.resolve(
        jsonResponse({ items: [rootItem({ replyCount: 0 })], nextBefore: null }),
      );
    });

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;

    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));

    expect(
      await within(card).findByText("该评论下已有 5 条回复，请刷新后重新确认删除。"),
    ).toBeInTheDocument();
    // 确认态已退出：不再提供「确认删除」按钮，避免同样的 409 死循环
    expect(within(card).queryByRole("button", { name: "确认删除" })).toBeNull();
    expect(within(card).queryByText("确认删除？")).toBeNull();
    // 不补拉回复列表
    expect(requestedUrls.some((url) => url.includes("/replies/"))).toBe(false);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].body).toBeUndefined();
    expect(deletes[0].headers["Content-Type"]).toBeUndefined();
  });

  it("切换札记后回复能力按新札记的能力标记重新判定，不残留旧札记的状态", async () => {
    const deletes: CapturedRequest[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(jsonResponse(MEMBER_SESSION));
      }
      if (url.includes("/delete/") && init?.method === "POST") {
        deletes.push(captureRequest(url, init));
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (url.startsWith("/api/notes/slug-a/")) {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem()],
            nextBefore: null,
            repliesEnabled: true,
          }),
        );
      }
      // 另一篇札记仍旧后端：没有 repliesEnabled 能力标记
      return Promise.resolve(
        jsonResponse({
          items: [rootItem({ body: "另一篇札记的根评论" })],
          nextBefore: null,
        }),
      );
    });

    const { rerender } = render(<NoteComments slug="slug-a" />);
    const cardA = (await screen.findByText("带回复的根评论")).closest("li")!;
    fireEvent.click(within(cardA).getByRole("button", { name: "删除" }));
    fireEvent.click(within(cardA).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(deletes.length).toBe(1);
    });
    expect(deletes[0].body).toBe(JSON.stringify({ expectedReplyCount: 3 }));

    rerender(<NoteComments slug="slug-b" />);
    const cardB = (await screen.findByText("另一篇札记的根评论")).closest("li")!;
    fireEvent.click(within(cardB).getByRole("button", { name: "删除" }));
    fireEvent.click(within(cardB).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(deletes.length).toBe(2);
    });
    expect(deletes[1].url).toBe("/api/comments/401/delete/");
    expect(deletes[1].body).toBeUndefined();
    expect(deletes[1].headers["Content-Type"]).toBeUndefined();
  });
});
