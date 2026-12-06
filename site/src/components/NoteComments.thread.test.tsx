import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { resetCommentWriteStore } from "./commentWriteStore";
import { NoteComments } from "./NoteComments";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const GUEST_SESSION = {
  user: null,
  csrfToken: "csrf-guest",
  guestCommentsAllowed: true,
};

function rootItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 401,
    body: "带回复的根评论",
    createdAt: "2026-12-04T08:00:00Z",
    canDelete: false,
    author: { kind: "member", id: 9, displayName: "成员甲" },
    parentId: null,
    replyTo: null,
    replyCount: 3,
    latestReply: null,
    ...overrides,
  };
}

function replyItem(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    body: "回复正文-" + id,
    createdAt: "2026-12-04T09:00:00Z",
    canDelete: false,
    author: { kind: "guest", id: null, displayName: "访客乙" },
    parentId: 401,
    replyTo: null,
    replyCount: 0,
    latestReply: null,
    ...overrides,
  };
}

/** 按 id 区间生成回复条目 */
function replyRange(from: number, to: number) {
  const items: ReturnType<typeof replyItem>[] = [];
  for (let id = from; id <= to; id += 1) items.push(replyItem(id));
  return items;
}

function replyIdsIn(dialog: HTMLElement): number[] {
  return Array.from(
    dialog.querySelectorAll(".note-comment-thread-list li[data-comment-id]"),
  ).map((el) => Number(el.getAttribute("data-comment-id")));
}

describe("札记评论楼中楼只读视图（S4）", () => {
  afterEach(() => {
    resetCommentWriteStore();
    vi.restoreAllMocks();
    globalThis.sessionStorage.clear();
  });

  it("replyCount > 0 且 latestReply 为空时只有「共 N 条回复 ›」入口，没有最新回复文本行", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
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

    const entry = within(card).getByRole("button", { name: "查看全部 3 条回复" });
    expect(entry).toBeInTheDocument();
    expect(entry.textContent).toBe("共 3 条回复 ›");
  });

  it("latestReply 存在时预览框渲染「昵称：正文」，点击入口触发面板", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      if (url === "/api/comments/401/replies/") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return Promise.resolve(
        jsonResponse({
          items: [
            rootItem({
              latestReply: replyItem(410, {
                author: { kind: "member", id: 3, displayName: "最新回复者" },
              }),
            }),
          ],
          nextBefore: null,
          repliesEnabled: true,
        }),
      );
    });

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;

    const entry = within(card).getByRole("button", { name: "查看全部 3 条回复" });
    expect(
      within(entry).getByText("最新回复者：回复正文-410"),
    ).toBeInTheDocument();

    fireEvent.click(entry);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("服务端不支持楼中楼时不渲染任何回复入口（无预览框、无「共 N 条回复」按钮）", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      // 旧后端：响应里没有 repliesEnabled 能力标记
      return Promise.resolve(
        jsonResponse({ items: [rootItem()], nextBefore: null }),
      );
    });

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;

    expect(
      within(card).queryByRole("button", { name: /查看全部/ }),
    ).toBeNull();
    expect(within(card).queryByText(/共 3 条回复/)).toBeNull();
  });

  it("打开面板后焦点落在关闭按钮、背景 inert，Esc 关闭并把焦点还原到触发入口", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      if (url === "/api/comments/401/replies/") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [replyItem(402)], nextAfter: null }),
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

    const { container } = render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;
    const entry = within(card).getByRole("button", { name: "查看全部 3 条回复" });

    entry.focus();
    fireEvent.click(entry);

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("aria-labelledby", "note-comment-thread-title");

    const closeBtn = within(dialog).getByRole("button", { name: "关闭评论详情" });
    await waitFor(() => {
      expect(closeBtn).toHaveFocus();
    });

    // 背景整体 inert，面板自身不被 inert
    expect(container).toHaveAttribute("inert");
    expect(dialog.closest(".note-comment-thread-backdrop")).not.toHaveAttribute(
      "inert",
    );

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    // inert 已解除，焦点还原到触发入口
    expect(container).not.toHaveAttribute("inert");
    expect(document.activeElement).toBe(entry);
  });

  it("根评论已被删除（拉取 404）时面板保活、焦点移到关闭按钮，关闭后焦点回退到评论区标题", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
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
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;
    const entry = within(card).getByRole("button", { name: "查看全部 3 条回复" });

    entry.focus();
    fireEvent.click(entry);

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText("该评论已被删除"),
    ).toBeInTheDocument();

    const closeBtn = within(dialog).getByRole("button", { name: "关闭评论详情" });
    await waitFor(() => {
      expect(closeBtn).toHaveFocus();
    });

    // 根评论卡片已被移除，触发入口随之卸载
    await waitFor(() => {
      expect(card).not.toBeInTheDocument();
    });

    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.activeElement).toBe(
      document.getElementById("note-comments-heading"),
    );
  });

  it("不预先聚焦触发入口时，关闭面板后焦点仍回到该入口", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      if (url === "/api/comments/401/replies/") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [replyItem(402)], nextAfter: null }),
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
    const entry = within(card).getByRole("button", { name: "查看全部 3 条回复" });

    // 不预先 focus：焦点还原不能依赖浏览器点击后自动聚焦按钮的行为
    fireEvent.click(entry);

    const dialog = await screen.findByRole("dialog");
    const closeBtn = within(dialog).getByRole("button", { name: "关闭评论详情" });
    await waitFor(() => {
      expect(closeBtn).toHaveFocus();
    });

    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.activeElement).toBe(entry);
  });

  it("翻页途中根评论被删除（分页返回 404）时同样进入已删除态并移除根卡片", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      if (url.startsWith("/api/comments/401/replies/")) {
        if (url.includes("after=99")) {
          return Promise.resolve(
            jsonResponse(
              { code: "comment_not_found", message: "未找到对应的评论。" },
              404,
            ),
          );
        }
        return Promise.resolve(
          jsonResponse({
            root: rootItem(),
            items: [replyItem(402)],
            nextAfter: 99,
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
    fireEvent.click(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    );

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("回复正文-402");

    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));

    // 分页 404 与首屏 404 同样进入「该评论已被删除」状态
    expect(
      await within(dialog).findByText("该评论已被删除"),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
    expect(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    ).toHaveFocus();

    // 根评论卡片被容器移除
    await waitFor(() => {
      expect(card).not.toBeInTheDocument();
    });
  });

  it("展开更多回复按服务端游标分页，合并后严格升序且不丢条目", async () => {
    const requested: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      if (url.startsWith("/api/comments/401/replies/")) {
        requested.push(url);
        if (url.includes("after=99")) {
          return Promise.resolve(
            jsonResponse({
              root: rootItem({ replyCount: 40 }),
              items: replyRange(21, 40),
              nextAfter: null,
            }),
          );
        }
        // 服务端游标 99 与本地最后一条 id（20）刻意不同：游标只能取服务端返回值
        return Promise.resolve(
          jsonResponse({
            root: rootItem({ replyCount: 40 }),
            items: replyRange(1, 20),
            nextAfter: 99,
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
    fireEvent.click(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    );

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("回复正文-1");

    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await within(dialog).findByText("回复正文-40");

    expect(requested).toContain("/api/comments/401/replies/?after=99");
    const ids = replyIdsIn(dialog);
    expect(ids).toHaveLength(40);
    expect(ids).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(within(dialog).queryByRole("button", { name: "展开更多回复" })).toBeNull();
  });

  it("分页响应乱序到达（后一页内容先到）时最终仍严格升序且无缺失", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      if (url.startsWith("/api/comments/401/replies/")) {
        if (url.includes("after=40")) {
          // 迟到的第 1 页内容
          return Promise.resolve(
            jsonResponse({
              root: rootItem({ replyCount: 40 }),
              items: replyRange(1, 20),
              nextAfter: null,
            }),
          );
        }
        // 先到的是后一页内容
        return Promise.resolve(
          jsonResponse({
            root: rootItem({ replyCount: 40 }),
            items: replyRange(21, 40),
            nextAfter: 40,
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
    fireEvent.click(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    );

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("回复正文-21");

    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await within(dialog).findByText("回复正文-1");

    const ids = replyIdsIn(dialog);
    expect(ids).toHaveLength(40);
    expect(ids).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it("回复项正文前渲染「回复 XXX：」，且用户内容一律以纯文本渲染（阻断 XSS）", async () => {
    const payload = '<img src=x onerror="window.__xss=1">';
    const payloadScript = "<script>alert(1)</script>";
    const payloadSvg = "<svg onload=alert(2)>";

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      if (url === "/api/comments/401/replies/") {
        return Promise.resolve(
          jsonResponse({
            root: rootItem({
              body: payload,
              author: { kind: "member", id: 9, displayName: payloadSvg },
            }),
            items: [
              replyItem(402, {
                body: payloadScript,
                author: { kind: "guest", id: null, displayName: payload },
                replyTo: {
                  id: 405,
                  author: { kind: "member", id: 3, displayName: payloadSvg },
                },
              }),
            ],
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

    const { container } = render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;
    fireEvent.click(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    );

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(payloadScript);

    expect(within(dialog).getByText("回复 " + payloadSvg + "：")).toBeInTheDocument();
    // 同一载荷同时出现在根评论正文与回复昵称上，均以纯文本节点渲染
    expect(within(dialog).getAllByText(payload).length).toBeGreaterThan(0);
    expect(within(dialog).getByText(payloadScript)).toBeInTheDocument();

    expect(dialog.querySelector("script")).toBeNull();
    expect(dialog.querySelector("img[onerror]")).toBeNull();
    expect(dialog.querySelector("svg[onload]")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img[onerror]")).toBeNull();
  });

  it("切换札记后楼中楼面板关闭，回复能力按新札记重新判定", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") return Promise.resolve(jsonResponse(GUEST_SESSION));
      if (url.startsWith("/api/comments/401/replies/")) {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [replyItem(402)], nextAfter: null }),
        );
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
      // 另一篇札记仍是旧后端：没有 repliesEnabled 能力标记
      return Promise.resolve(
        jsonResponse({
          items: [rootItem({ body: "另一篇札记的根评论" })],
          nextBefore: null,
        }),
      );
    });

    const { rerender } = render(<NoteComments slug="slug-a" />);
    const card = (await screen.findByText("带回复的根评论")).closest("li")!;
    fireEvent.click(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    );
    expect(await screen.findByRole("dialog")).toBeInTheDocument();

    rerender(<NoteComments slug="slug-b" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    const cardB = (await screen.findByText("另一篇札记的根评论")).closest("li")!;
    expect(
      within(cardB).queryByRole("button", { name: /查看全部/ }),
    ).toBeNull();
  });
});
