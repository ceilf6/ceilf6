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
  guestCommentImagesAllowed: true,
};

export const MEMBER_SESSION = {
  user: { id: 7, displayName: "成员甲", isCommentAdmin: false },
  csrfToken: "csrf-member",
  guestCommentsAllowed: true,
  guestCommentImagesAllowed: true,
};

export function rootItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 401,
    body: "根评论正文",
    images: [],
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
    images: [],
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

/**
 * 服务端回复快照：按 id 升序的「服务端现存的全部回复」。
 *
 * 快照是分页与根摘要的唯一事实来源：分页、`root.replyCount` 与
 * `root.latestReply` 都必须从同一份快照派生，否则夹具会自相矛盾
 * （例如 `latestReply` 为 null 而 items 里有回复，末页尾条对账会据此误判）。
 */
export type ReplySnapshot = Record<string, unknown>[];

/** 后端分页契约：每页最多 20 条。 */
export const REPLY_PAGE_SIZE = 20;

/** 连续的回复 id 区间（按 id 升序）：便于构造服务端快照。 */
export function replyRange(
  from: number,
  to: number,
  overrides: Record<string, unknown> = {},
): ReplySnapshot {
  return Array.from({ length: to - from + 1 }, (_, index) =>
    replyItem(from + index, overrides),
  );
}

/** 从快照派生的一页：按后端分页契约切分。 */
export interface ReplyPageView {
  /** 本页条目（≤ 20 条，按 id 升序）。 */
  items: Record<string, unknown>[];
  /** 有后续页时是本页最后一条的 id；没有后续页时为 null。 */
  nextAfter: number | null;
  /** 该根评论的回复总数。 */
  replyCount: number;
  /** pk 最大的那条回复（没有回复时为 null）。 */
  latestReply: Record<string, unknown> | null;
}

/**
 * 从快照派生一页（后端分页契约）：
 * 每页最多 20 条、只返回 `pk > after` 的项、按 id 升序；
 * 有后续页时 `nextAfter` 是本页最后一条的 id，没有后续页时为 null。
 */
export function replyPageView(
  snapshot: ReplySnapshot,
  after: number | null,
): ReplyPageView {
  const sorted = [...snapshot].sort((a, b) => Number(a.id) - Number(b.id));
  const eligible = sorted.filter(
    (item) => after === null || Number(item.id) > after,
  );
  const items = eligible.slice(0, REPLY_PAGE_SIZE);
  return {
    items,
    nextAfter:
      eligible.length > items.length
        ? Number(items[items.length - 1].id)
        : null,
    replyCount: sorted.length,
    latestReply: sorted.length > 0 ? sorted[sorted.length - 1] : null,
  };
}

/**
 * 由快照生成整份回复响应负载：`root` 摘要与 `items` 来自同一份快照，
 * 因此 `replyCount` / `latestReply` / `nextAfter` 不会互相矛盾。
 */
export function replyPageResponse(
  snapshot: ReplySnapshot,
  after: number | null,
  rootOverrides: Record<string, unknown> = {},
): {
  root: Record<string, unknown>;
  items: Record<string, unknown>[];
  nextAfter: number | null;
} {
  const view = replyPageView(snapshot, after);
  return {
    root: rootItem({
      replyCount: view.replyCount,
      latestReply: view.latestReply,
      ...rootOverrides,
    }),
    items: view.items,
    nextAfter: view.nextAfter,
  };
}

/** 服务端快照：新增一条回复（按 id 升序插入）。 */
export function withReply(
  snapshot: ReplySnapshot,
  reply: Record<string, unknown>,
): ReplySnapshot {
  return [...snapshot, reply].sort((a, b) => Number(a.id) - Number(b.id));
}

/** 服务端快照：删除一条回复，并把指向它的「回复 XXX：」前缀置空。 */
export function withoutReply(
  snapshot: ReplySnapshot,
  replyId: number,
): ReplySnapshot {
  return snapshot
    .filter((item) => Number(item.id) !== replyId)
    .map((item) =>
      item.replyTo && Number((item.replyTo as { id: number }).id) === replyId
        ? { ...item, replyTo: null }
        : item,
    );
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
    replies?: (
      after: number | null,
      rootId: number,
      signal?: AbortSignal | null,
    ) => unknown;
    session?: Record<string, unknown>;
    /**
     * 会话读取的钩子：可以返回 Response，也可以返回 JSON 负载或 Promise。
     *
     * 用于「同一次挂载里会话先后不同」的用例：容器与共享会话提供方各自发一次 GET，
     * 测试需要逐次决定返回哪一份会话，或把某一次挂起后择机交付。
     */
    sessionRequest?: (signal?: AbortSignal | null) => unknown;
  };
  listCalls: string[];
  repliesCalls: string[];
  /** 会话读取请求的 URL：用于断言「不得再发一次会话 GET」。 */
  sessionCalls: string[];
  postBodies: Record<string, unknown>[];
  /** 每次 POST 评论携带的 X-CSRFToken 请求头。 */
  postCsrfTokens: Array<string | null>;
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

/**
 * 一次回复读取请求：请求发出时捕获的服务端快照与交付手段。
 *
 * 快照在「请求发出」这一刻捕获，响应一律从它按后端分页契约派生。
 * 迟到的旧响应因此天然带着旧快照（旧计数、旧游标、旧条目），
 * 测试里不再需要「同一次请求既当新快照又当旧快照」的两套模型。
 */
export interface CapturedReplyRequest {
  /** 请求游标（after 参数；首屏为 null）。 */
  after: number | null;
  /** 请求发出时捕获的服务端快照。 */
  snapshot: ReplySnapshot;
  /** 从捕获的快照按分页契约派生响应并交付。 */
  resolve: (rootOverrides?: Record<string, unknown>) => void;
  /**
   * 交付一份故意违反分页契约的载荷。
   *
   * 只用于专门验证「服务端违约时客户端如何容错」的用例；
   * 常规用例一律用 resolve()，避免夹具自相矛盾。
   */
  resolveWith: (payload: unknown) => void;
  /** 让这次请求失败（默认 500）。 */
  fail: (
    status?: number,
    body?: Record<string, unknown>,
  ) => void;
}

/**
 * 快照捕获式回复读取：交给 api.state.replies。
 *
 * getSnapshot 每次请求发出时被调用一次，测试可以在两次请求之间
 * 改变服务端快照（他人删除 / 他人发表），以模拟「请求到达服务端时的状态」。
 */
export function snapshotReplies(getSnapshot: () => ReplySnapshot): {
  calls: CapturedReplyRequest[];
  replies: (after: number | null, rootId: number) => unknown;
} {
  const calls: CapturedReplyRequest[] = [];
  return {
    calls,
    replies: (after: number | null) => {
      // 请求时捕获服务端快照：这份快照就是这次请求的「服务端状态」
      const snapshot = getSnapshot();
      const pending = deferred<unknown>();
      calls.push({
        after,
        snapshot,
        resolve: (rootOverrides) => {
          pending.resolve(replyPageResponse(snapshot, after, rootOverrides));
        },
        resolveWith: (payload) => {
          pending.resolve(payload);
        },
        fail: (
          status = 500,
          body: Record<string, unknown> = {
            code: "server_error",
            message: "服务异常。",
          },
        ) => {
          pending.resolve(jsonResponse(body, status));
        },
      });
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
    sessionCalls: [],
    postBodies: [],
    postCsrfTokens: [],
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
      api.sessionCalls.push(url);
      if (api.state.sessionRequest) {
        const result = await api.state.sessionRequest(init?.signal);
        return result instanceof Response ? result : jsonResponse(result);
      }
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
      const headers = new Headers(init?.headers);
      api.postCsrfTokens.push(headers.get("X-CSRFToken"));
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
        const result = await api.state.replies(after, rootId, init?.signal);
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
