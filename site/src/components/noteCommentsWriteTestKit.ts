/**
 * 楼中楼写入侧（S5）测试夹具。
 *
 * 三个测试文件（store 单测 / 面板分页 / 容器路由时序）共用同一套 mock 与定位辅助，
 * 避免各文件重复维护同一份服务端状态模拟。
 */

import { expect, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";

export function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const GUEST_SESSION = {
  user: null,
  csrfToken: "csrf-guest",
  guestCommentsAllowed: true,
};

export const MEMBER_SESSION = {
  user: { id: 7, displayName: "成员甲", isCommentAdmin: false },
  csrfToken: "csrf-member",
  guestCommentsAllowed: true,
};

export function rootItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 401,
    body: "根评论正文",
    createdAt: "2026-12-04T08:00:00Z",
    canDelete: false,
    author: { kind: "member", id: 9, displayName: "成员乙" },
    parentId: null,
    replyTo: null,
    replyCount: 0,
    latestReply: null,
    ...overrides,
  };
}

export function replyItem(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    body: "回复正文-" + id,
    createdAt: "2026-12-04T09:00:00Z",
    canDelete: false,
    author: { kind: "guest", id: null, displayName: "访客丙" },
    parentId: 401,
    replyTo: null,
    replyCount: 0,
    latestReply: null,
    ...overrides,
  };
}

export interface ApiMock {
  state: {
    listItems: Record<string, unknown>[];
    nextBefore: number | null;
    repliesEnabled: boolean;
    root: Record<string, unknown>;
    replyPages: Record<string, { items: Record<string, unknown>[]; nextAfter: number | null }>;
    post?: (
      body: Record<string, unknown>,
      signal?: AbortSignal | null,
    ) => Response | Promise<Response>;
    remove?: (
      id: number,
      signal?: AbortSignal | null,
    ) => Response | Promise<Response>;
    /** 可以返回 Response，也可以返回 JSON 负载（由 mock 现场构造 Response）。 */
    list?: () => unknown;
    replies?: (after: number | null, rootId: number) => unknown;
    session?: Record<string, unknown>;
  };
  listCalls: string[];
  repliesCalls: string[];
  postBodies: Record<string, unknown>[];
  deleteIds: number[];
  /** 删除请求体（JSON 字符串）：用于断言确认时携带的回复数。 */
  deleteBodies: string[];
}

/** 服务端状态：新增一条回复后根摘要的回复数与第一页条目都要跟着变（方案 §6.3 契约）。 */
export function applyServerReply(api: ApiMock, reply: Record<string, unknown>): void {
  const root = api.state.root;
  api.state.root = {
    ...root,
    replyCount: Number(root.replyCount ?? 0) + 1,
    latestReply: reply,
  };
  const first = api.state.replyPages.first ?? { items: [], nextAfter: null };
  api.state.replyPages.first = {
    items: [...first.items, reply],
    nextAfter: first.nextAfter,
  };
}

/** 服务端状态：删除一条回复后根摘要的回复数与条目都要跟着变，指向它的前缀置空。 */
export function applyServerDelete(api: ApiMock, replyId: number): void {
  const root = api.state.root;
  const first = api.state.replyPages.first ?? { items: [], nextAfter: null };
  const remaining = first.items
    .filter((item) => Number(item.id) !== replyId)
    .map((item) =>
      item.replyTo && Number((item.replyTo as { id: number }).id) === replyId
        ? { ...item, replyTo: null }
        : item,
    );
  const latest = remaining[remaining.length - 1] ?? null;
  api.state.root = {
    ...root,
    replyCount: Math.max(0, Number(root.replyCount ?? 0) - 1),
    latestReply: latest,
  };
  api.state.replyPages.first = {
    items: remaining,
    nextAfter: first.nextAfter,
  };
}

/**
 * 延迟响应夹具：把每次回复读取排进队列，测试可逐个交付。
 *
 * 多个测试文件（分页 / 交接 / 冲突）共用同一份时序控制方式，
 * 避免各文件重复维护同一段队列代码。
 */
export function deferredReplies(): {
  queue: Array<Deferred<unknown>>;
  replies: (after: number | null, rootId: number) => Promise<unknown>;
} {
  const queue: Array<Deferred<unknown>> = [];
  return {
    queue,
    replies: () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    },
  };
}

export function installApi(): ApiMock {
  const api: ApiMock = {
    state: {
      listItems: [rootItem()],
      nextBefore: null,
      repliesEnabled: true,
      root: rootItem(),
      replyPages: { first: { items: [], nextAfter: null } },
    },
    listCalls: [],
    repliesCalls: [],
    postBodies: [],
    deleteIds: [],
    deleteBodies: [],
  };

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }

    if (url === "/api/me/") {
      return jsonResponse(api.state.session ?? GUEST_SESSION);
    }

    if (method === "POST" && url.includes("/delete/")) {
      const id = Number(/comments\/(\d+)\/delete/.exec(url)?.[1] ?? "0");
      api.deleteIds.push(id);
      api.deleteBodies.push(typeof init?.body === "string" ? init.body : "");
      if (api.state.remove) return api.state.remove(id, init?.signal);
      applyServerDelete(api, id);
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && url.endsWith("/comments/")) {
      api.postBodies.push(body ?? {});
      if (api.state.post) return api.state.post(body ?? {}, init?.signal);
      const bodyText = String(body?.body ?? "");
      const parentId = body?.parentId;
      if (typeof parentId !== "number") {
        // 根评论：进入根列表
        const created = rootItem({
          id: 600 + api.postBodies.length,
          body: bodyText,
          author: { kind: "guest", id: null, displayName: "访客丙" },
        });
        api.state.listItems = [created, ...api.state.listItems];
        return jsonResponse(created, 201);
      }
      const reply = replyItem(500 + api.postBodies.length, {
        body: bodyText,
        ...(typeof body?.replyToId === "number"
          ? {
              replyTo: {
                id: Number(body.replyToId),
                author: { kind: "member", id: 3, displayName: "被回复者" },
              },
            }
          : {}),
      });
      applyServerReply(api, reply);
      return jsonResponse(reply, 201);
    }

    if (url.includes("/replies/")) {
      api.repliesCalls.push(url);
      const rootId = Number(/comments\/(\d+)\/replies/.exec(url)?.[1] ?? "0");
      const after = url.includes("after=")
        ? Number(url.slice(url.indexOf("after=") + 6))
        : null;
      if (api.state.replies) {
        const result = await api.state.replies(after, rootId);
        return result instanceof Response ? result : jsonResponse(result);
      }
      const key = after === null ? "first" : String(after);
      const page = api.state.replyPages[key] ?? { items: [], nextAfter: null };
      return jsonResponse({
        root: { ...api.state.root, id: rootId },
        items: page.items,
        nextAfter: page.nextAfter,
      });
    }

    api.listCalls.push(url);
    if (api.state.list) {
      const result = await api.state.list();
      return result instanceof Response ? result : jsonResponse(result);
    }
    return jsonResponse({
      items: api.state.listItems,
      nextBefore: api.state.nextBefore,
      repliesEnabled: api.state.repliesEnabled,
    });
  });

  return api;
}

/** 打开楼中楼面板：从根评论卡的「回复」入口进入（焦点落在面板输入框）。 */
export async function openThreadViaReply(): Promise<HTMLElement> {
  const card = (await screen.findByText("根评论正文")).closest("li")!;
  fireEvent.click(within(card).getByRole("button", { name: "回复 成员乙" }));
  return screen.findByRole("dialog");
}

/** 关闭当前楼中楼面板：等待面板卸载完成。 */
export async function closeThread(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "关闭评论详情" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
  });
}

/** 关闭并重新打开同一楼中楼：返回新面板。 */
export async function reopenThread(): Promise<HTMLElement> {
  await closeThread();
  return openThreadViaReply();
}

export function panelComposer(dialog: HTMLElement): HTMLTextAreaElement {
  return within(dialog).getByLabelText("评论内容") as HTMLTextAreaElement;
}

/** 主列表（评论区的根评论列表）：不包含面板内的回复列表。 */
export function mainCommentList(): HTMLElement {
  return document.querySelector(
    "section.note-comments ol.note-comments-list",
  ) as HTMLElement;
}

/** 面板内的回复列表。 */
export function threadReplyList(dialog: HTMLElement): HTMLElement {
  return dialog.querySelector("ol.note-comment-thread-list") as HTMLElement;
}

/** 在给定范围内按正文定位评论卡片（正文同时存在于发表框，需限定范围）。 */
export async function findCard(
  getScope: () => HTMLElement | null,
  text: string,
): Promise<HTMLElement> {
  return waitFor(() => {
    const scope = getScope();
    if (!scope) throw new Error("列表尚未出现");
    const el = within(scope).queryByText(text);
    if (!el) throw new Error("未找到评论正文：" + text);
    const card = el.closest("li");
    if (!card) throw new Error("未找到评论卡片：" + text);
    return card;
  });
}

export async function publishReply(dialog: HTMLElement, body: string): Promise<void> {
  fireEvent.change(panelComposer(dialog), { target: { value: body } });
  fireEvent.click(within(dialog).getByRole("button", { name: "发表回复" }));
}
