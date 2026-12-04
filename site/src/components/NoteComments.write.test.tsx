import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import type { CommentItem } from "../data/comments";
import {
  commentRootKey,
  getCommentRootEventsAfter,
  getCommentRootSnapshot,
  resetCommentWriteStore,
  settleCommentWrite,
  startCommentWrite,
  subscribeCommentRootEvents,
  subscribeCommentSlugEvents,
  type CommentWriteEvent,
} from "./commentWriteStore";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const GUEST_SESSION = {
  user: null,
  csrfToken: "csrf-guest",
  guestCommentsAllowed: true,
};

const MEMBER_SESSION = {
  user: { id: 7, displayName: "成员甲", isCommentAdmin: false },
  csrfToken: "csrf-member",
  guestCommentsAllowed: true,
};

function rootItem(overrides: Record<string, unknown> = {}) {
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

function replyItem(id: number, overrides: Record<string, unknown> = {}) {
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

interface ApiMock {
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
}

/** 服务端状态：新增一条回复后根摘要的回复数与第一页条目都要跟着变（方案 §6.3 契约）。 */
function applyServerReply(api: ApiMock, reply: Record<string, unknown>): void {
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
function applyServerDelete(api: ApiMock, replyId: number): void {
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

function installApi(): ApiMock {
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
async function openThreadViaReply(): Promise<HTMLElement> {
  const card = (await screen.findByText("根评论正文")).closest("li")!;
  fireEvent.click(within(card).getByRole("button", { name: "回复 成员乙" }));
  return screen.findByRole("dialog");
}

function panelComposer(dialog: HTMLElement): HTMLTextAreaElement {
  return within(dialog).getByLabelText("评论内容") as HTMLTextAreaElement;
}

/** 主列表（评论区的根评论列表）：不包含面板内的回复列表。 */
function mainCommentList(): HTMLElement {
  return document.querySelector(
    "section.note-comments ol.note-comments-list",
  ) as HTMLElement;
}

/** 面板内的回复列表。 */
function threadReplyList(dialog: HTMLElement): HTMLElement {
  return dialog.querySelector("ol.note-comment-thread-list") as HTMLElement;
}

/** 在给定范围内按正文定位评论卡片（正文同时存在于发表框，需限定范围）。 */
async function findCard(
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

async function publishReply(dialog: HTMLElement, body: string): Promise<void> {
  fireEvent.change(panelComposer(dialog), { target: { value: body } });
  fireEvent.click(within(dialog).getByRole("button", { name: "发表回复" }));
}

describe("札记评论楼中楼写入侧（S5）", () => {
  beforeEach(() => {
    resetCommentWriteStore();
    globalThis.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.sessionStorage.clear();
    resetCommentWriteStore();
  });

  it("根评论卡渲染「回复」入口，点击后打开面板且焦点落在面板内回复输入框", async () => {
    installApi();
    render(<NoteComments slug="cc-source-analysis" />);

    const card = (await screen.findByText("根评论正文")).closest("li")!;
    const replyBtn = within(card).getByRole("button", { name: "回复 成员乙" });
    expect(replyBtn).toBeInTheDocument();

    fireEvent.click(replyBtn);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(panelComposer(dialog)).toHaveFocus();
    });
    expect(
      within(dialog).getByRole("button", { name: "发表回复" }),
    ).toBeInTheDocument();
  });

  it("服务端不支持楼中楼时不渲染「回复」入口", async () => {
    const api = installApi();
    api.state.repliesEnabled = false;
    render(<NoteComments slug="cc-source-analysis" />);

    const card = (await screen.findByText("根评论正文")).closest("li")!;
    expect(
      within(card).queryByRole("button", { name: "回复 成员乙" }),
    ).toBeNull();
  });

  it("面板发表回复成功：请求携带 parentId 且省略 replyToId，主卡片摘要同步为「共 1 条回复」", async () => {
    const api = installApi();

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await publishReply(dialog, "我的第一条回复");

    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    expect(api.postBodies[0].parentId).toBe(401);
    expect(Object.prototype.hasOwnProperty.call(api.postBodies[0], "replyToId")).toBe(
      false,
    );

    // 面板内出现新回复，计数同步
    await waitFor(() => {
      expect(within(dialog).getByText("我的第一条回复")).toBeInTheDocument();
    });
    expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();

    // 主卡片摘要同步
    await waitFor(() => {
      const card = screen
        .getAllByText("根评论正文")
        .map((el) => el.closest("li")!)
        .find((li) => li.querySelector(".note-comment-preview"))!;
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("回复他人回复时请求携带 parentId 与 replyToId，正文前显示「回复 XXX：」", async () => {
    const api = installApi();
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: {
        items: [
          replyItem(402, {
            author: { kind: "member", id: 3, displayName: "被回复者" },
          }),
        ],
        nextAfter: null,
      },
    };
    api.state.post = () =>
      Promise.resolve(
        jsonResponse(
          replyItem(503, {
            body: "回复被回复者",
            replyTo: { id: 402, author: { kind: "member", id: 3, displayName: "被回复者" } },
          }),
          201,
        ),
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "回复 被回复者" }),
    );

    await waitFor(() => {
      expect(within(dialog).getByText("回复 被回复者")).toBeInTheDocument();
    });

    await publishReply(dialog, "回复被回复者");

    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    expect(api.postBodies[0].parentId).toBe(401);
    expect(api.postBodies[0].replyToId).toBe(402);
  });
  it("面板内发表回复后主列表不出现该回复的卡片，本页新建根评论的摘要同步更新，列表重拉后仍然没有", async () => {
    const api = installApi();
    api.state.nextBefore = 500;

    render(<NoteComments slug="cc-source-analysis" />);
    await waitFor(() => {
      expect(mainCommentList()).toBeTruthy();
    });

    // 本页新建一条根评论：进入列表与 localCreatedRef
    const rootSection = document.querySelector(
      "section.note-comments",
    ) as HTMLElement;
    fireEvent.change(
      within(rootSection).getByLabelText("评论内容"),
      { target: { value: "本页新建的根评论" } },
    );
    fireEvent.click(
      within(rootSection).getByRole("button", { name: "发表评论" }),
    );

    const created = await findCard(() => mainCommentList(), "本页新建的根评论");
    await waitFor(() => {
      expect(
        within(created).getByRole("button", { name: "回复 访客丙" }),
      ).toBeInTheDocument();
    });

    // 打开面板并发表一条回复
    fireEvent.click(
      within(created).getByRole("button", { name: "回复 访客丙" }),
    );
    const dialog = await screen.findByRole("dialog");
    await publishReply(dialog, "只应出现在面板里的回复");

    await waitFor(() => {
      expect(
        within(dialog).getByText("只应出现在面板里的回复"),
      ).toBeInTheDocument();
    });

    // 主列表里没有这条回复的卡片
    expect(
      within(mainCommentList()).queryByText("只应出现在面板里的回复"),
    ).toBeNull();

    // 本页新建根评论的摘要同步为「共 1 条回复」
    await waitFor(() => {
      expect(
        within(created).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });

    // 触发一次列表重拉：回复仍然不在主列表里，根评论也不重复
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(api.listCalls.length).toBeGreaterThan(1);
    });
    expect(
      within(mainCommentList()).queryByText("只应出现在面板里的回复"),
    ).toBeNull();
    expect(
      within(mainCommentList()).getAllByText("本页新建的根评论"),
    ).toHaveLength(1);
  });

  it("陈旧分页响应整包丢弃：引用已删除回复的条目不复活「回复 XXX：」前缀，游标以重发响应为准", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    const target = { id: 402, author };
    const stalePage = deferred<Response>();

    const freshPage = jsonResponse({
      root: rootItem({ replyCount: 1 }),
      items: [replyItem(403)],
      nextAfter: null,
    });
    let page2Calls = 0;
    api.state.replies = (after) => {
      if (after === 99) {
        page2Calls += 1;
        if (page2Calls === 1) return stalePage.promise;
        return Promise.resolve(freshPage);
      }
      return Promise.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 2 }),
          items: [replyItem(402, { author })],
          nextAfter: 99,
        }),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");

    // 展开更多回复：陈旧响应在途
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(
        api.repliesCalls.filter((url) => url.includes("after=99")).length,
      ).toBe(1);
    });

    // 删除被回复的那条：写入结算使在途分页失效
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(api.deleteIds).toEqual([402]);
    });

    // 结算后只发出一次重发 GET（重发同一游标）
    await waitFor(() => {
      expect(
        api.repliesCalls.filter((url) => url.includes("after=99")).length,
      ).toBe(2);
    });

    // 陈旧响应此刻到达：整包丢弃，不得让「回复 XXX：」前缀复活
    await act(async () => {
      stalePage.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 2 }),
          items: [replyItem(403, { replyTo: target })],
          nextAfter: null,
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog).getByText("回复正文-403")).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 成员甲：")).toBeNull();
    // 陈旧响应不得触发额外重发
    expect(
      api.repliesCalls.filter((url) => url.includes("after=99")).length,
    ).toBe(2);
  });

  it("写入与分页交叉：POST 在途时先交付已含新回复的 GET，最终回复数恰为 N+1", async () => {
    const api = installApi();
    const pageDeferred = deferred<Response>();
    const postDeferred = deferred<Response>();
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) return pageDeferred.promise;
      return Promise.resolve(
        jsonResponse({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        }),
      );
    };
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    fireEvent.change(panelComposer(dialog), { target: { value: "交叉回复" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "发表回复" }));
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // GET 在 POST 落定前到达：响应已含新回复（服务端已计数）
    await act(async () => {
      pageDeferred.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 1 }),
          items: [replyItem(500, { body: "交叉回复" })],
          nextAfter: null,
        }),
      );
      await Promise.resolve();
    });

    // POST 落定
    await act(async () => {
      const reply = replyItem(500, { body: "交叉回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).getAllByText("交叉回复").length,
    ).toBe(1);
  });

  it("一次写入恰好触发一次结算处理且只发一次重发 GET，落定后提交按钮恢复可用", async () => {
    const api = installApi();
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("相关回复共 0 条");

    const before = api.repliesCalls.length;
    await publishReply(dialog, "只结算一次");

    await waitFor(() => {
      expect(within(dialog).getByText("只结算一次")).toBeInTheDocument();
    });
    // 本轮结算只发一次重发 GET
    expect(api.repliesCalls.length - before).toBe(1);

    // 落定后在途计数归零：写入新草稿后提交按钮恢复可用
    fireEvent.change(panelComposer(dialog), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
  });

  it("删除在途时面板发表按钮仍可用（inFlight 只看发表类写入）", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );

    // 删除在途：发表按钮仍可用
    fireEvent.change(panelComposer(dialog), { target: { value: "删除期间的草稿" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });

    await act(async () => {
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
  });

  it("末页他人删除：本地条数与服务端不符时从第 1 页重建，发表目标复位且线程草稿保留", async () => {
    const api = installApi();
    const range = (from: number, to: number) => {
      const items = [];
      for (let id = from; id <= to; id += 1) items.push(replyItem(id));
      return items;
    };
    let repliesCalls = 0;
    api.state.replies = (after) => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        return Promise.resolve(
          jsonResponse({
            root: rootItem({ replyCount: 21 }),
            items: range(1, 20),
            nextAfter: 99,
          }),
        );
      }
      if (after === 99) {
        // 他人删除了 A：服务端剩 20 条，末页只剩一条
        return Promise.resolve(
          jsonResponse({
            root: rootItem({ replyCount: 20 }),
            items: [replyItem(21)],
            nextAfter: null,
          }),
        );
      }
      // 重建：第 1 页覆盖全部剩余回复（A 已被删除）
      return Promise.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 20 }),
          items: range(2, 21),
          nextAfter: null,
        }),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const firstReply = (await within(dialog).findByText("回复正文-1")).closest(
      "li",
    )!;

    // 先把第 1 页的 A 选为发表目标，并写下线程草稿
    fireEvent.click(
      within(firstReply).getByRole("button", { name: "回复 访客丙" }),
    );
    fireEvent.change(panelComposer(dialog), { target: { value: "线程草稿" } });

    // 展开末页：服务端说 20 条，本地合并后 21 条
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 重建后条目数与服务端一致
    expect(within(dialog).queryByText("回复正文-1")).toBeNull();
    // 发表目标复位到根评论并提示
    await waitFor(() => {
      expect(
        within(dialog).getByText("被回复的评论已被删除，已改为回复主评论。"),
      ).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 访客丙")).toBeNull();
    // 线程草稿保留
    expect(panelComposer(dialog)).toHaveValue("线程草稿");
  });

  it("面板关闭时的在途发表：请求不中止，落定后重开面板只见一条回复、草稿已清空、主列表摘要已更新", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "关闭面板前发出的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：在途请求不中止
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 服务端此时才返回 201
    await act(async () => {
      const reply = replyItem(500, { body: "关闭面板前发出的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 主列表摘要被容器刷新更新
    await waitFor(async () => {
      const card = await findCard(() => mainCommentList(), "根评论正文");
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });

    // 重开面板：只见一条回复，已发表的草稿已清空
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(threadReplyList(dialog2).querySelectorAll("li").length).toBe(1);
    });
    expect(panelComposer(dialog2)).toHaveValue("");
  });

  it("重开前 201 未送达：草稿未改写时只产生一次 POST，落定后正文框为空且按钮恢复可用", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "草稿 A");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭后立即重开：提交按钮仍被在途写入禁用
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).toBeDisabled();
    });

    // 旧请求落定
    await act(async () => {
      const reply = replyItem(500, { body: "草稿 A" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 落定后正文框为空、提交按钮恢复可用
    await waitFor(() => {
      expect(panelComposer(dialog2)).toHaveValue("");
    });
    fireEvent.change(panelComposer(dialog2), { target: { value: "第二条" } });
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
    // 再次点击不会产生第二个 POST（草稿为空时按钮禁用）
    expect(api.postBodies).toHaveLength(1);
  });

  it("重开前 201 未送达且草稿被改写为 B：正文框仍显示 B，sessionStorage 中该 scope 仍是 B", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "草稿 A");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 等待期间把草稿改写成 B
    fireEvent.change(panelComposer(dialog), { target: { value: "草稿 B" } });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    await act(async () => {
      const reply = replyItem(500, { body: "草稿 A" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(panelComposer(dialog2)).toHaveValue("草稿 B");
    });
    expect(
      globalThis.sessionStorage.getItem(
        "wangjinghong:note-comment-draft:cc-source-analysis:reply:401",
      ),
    ).toBe("草稿 B");
  });

  it("离开札记页后在途发表落定：重新挂载并打开同一楼，计数归零、正文框不再显示草稿 A、不产生第二个 POST", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开前发出的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 离开札记页
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 在途发表落定（清草稿由 store 内部执行，与组件是否挂载无关）
    await act(async () => {
      const reply = replyItem(500, { body: "离开前发出的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        globalThis.sessionStorage.getItem(
          "wangjinghong:note-comment-draft:cc-source-analysis:reply:401",
        ),
      ).toBeNull();
    });

    // 回到同一篇札记并打开同一楼
    api.state.listItems = [rootItem({ replyCount: 1 })];
    rerender(<NoteComments slug="cc-source-analysis" />);
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(threadReplyList(dialog2).querySelectorAll("li").length).toBe(1);
    });
    expect(panelComposer(dialog2)).toHaveValue("");
    fireEvent.change(panelComposer(dialog2), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
    // 不产生第二个 POST
    expect(api.postBodies).toHaveLength(1);
    // 主列表摘要已更新
    const card = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card).getByRole("button", { name: "查看全部 1 条回复" }),
    ).toBeInTheDocument();
  });

  it("离开札记页后在途写入落定且不打开面板（列表响应先到）：主卡片摘要不停在写入前的值", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    const refreshDeferred = deferred<unknown>();
    let phase: "panel" | "after" = "panel";
    api.state.list = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem()],
            nextBefore: null,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };
    api.state.replies = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return refreshDeferred.promise;
    };

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "after";
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    rerender(<NoteComments slug="cc-source-analysis" />);

    await act(async () => {
      const reply = replyItem(500, { body: "离开后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
      refreshDeferred.resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    console.log("[dbg] listCalls", api.listCalls.length, "repliesCalls", api.repliesCalls.length);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("离开札记页后在途写入落定且不打开面板（容器刷新先到）：主卡片摘要不停在写入前的值", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    const refreshDeferred = deferred<unknown>();
    let phase: "panel" | "after" = "panel";
    api.state.list = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem()],
            nextBefore: null,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };
    api.state.replies = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return refreshDeferred.promise;
    };

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "after";
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    rerender(<NoteComments slug="cc-source-analysis" />);

    await act(async () => {
      const reply = replyItem(500, { body: "离开后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await act(async () => {
      refreshDeferred.resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("容器刷新遇到 404 comment_not_found：根评论卡片被移除", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let phase: "open" | "closed" = "open";
    api.state.replies = () => {
      if (phase === "open") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return Promise.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到对应的评论。" },
          404,
        ),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "会被 404 的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "closed";
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    await act(async () => {
      const reply = replyItem(500, { body: "会被 404 的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });
  });

  it("两次写入先后落定且第一次刷新最后返回：主卡片摘要以最新发起的那次刷新为准", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    const postDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    api.state.post = () => postDeferred.promise;
    const refreshQueue: Array<Deferred<unknown>> = [];
    let panelOpen = true;
    api.state.replies = () => {
      if (panelOpen) {
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      const pending = deferred<unknown>();
      refreshQueue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 删除在途（写一）
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(api.deleteIds).toEqual([402]);
    });

    // 发表在途（写二）：删除在途时提交按钮仍可用
    await publishReply(dialog, "第二次写入");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：容器独占刷新
    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 写二先落定 → 容器发起第一次刷新
    await act(async () => {
      const reply = replyItem(500, { body: "第二次写入" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 写一后落定 → 容器发起第二次刷新
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(2);
    });

    // 第二次刷新的响应先到
    await act(async () => {
      refreshQueue[1].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 2 条回复" }),
      ).toBeInTheDocument();
    });

    // 第一次刷新的响应最后到：不得把摘要改回旧值
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(
      within(card).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
  });

  it("面板关闭时未完成的权威刷新移交给容器：乐观值与权威值不同，容器确实发出刷新", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
    api.state.replyPages = {
      first: { items: [replyItem(402)], nextAfter: null },
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let panelOpen = true;
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        // 面板首屏
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      if (panelOpen) {
        // 面板的权威刷新：挂起，等面板关闭后由容器接手
        return new Promise(() => {});
      }
      // 容器接手后的刷新：权威值与乐观值不同
      return Promise.resolve({
        root: rootItem({ replyCount: 3 }),
        items: [],
        nextAfter: null,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");

    await publishReply(dialog, "移交回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // POST 落定：面板应用乐观摘要（2 条）并发起权威刷新（挂起）
    await act(async () => {
      const reply = replyItem(500, { body: "移交回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 2 条回复" }),
      ).toBeInTheDocument();
    });

    // 关闭面板：面板中止自己的刷新，未完成的刷新移交给容器
    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 容器确实发出刷新，主卡片最终停在权威值
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });
    expect(repliesCalls).toBeGreaterThanOrEqual(3);
  });

  it("两个写入在同一 tick 落定：两次结算都被处理", async () => {
    const api = installApi();
    void api;
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    const postDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await publishReply(dialog, "同一 tick 的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 两个写入在同一 tick 落定
    await act(async () => {
      const reply = replyItem(500, { body: "同一 tick 的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    // 两次结算都被处理：删除生效、新回复在列
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });
    expect(within(dialog).getByText("同一 tick 的回复")).toBeInTheDocument();
  });

  it("StrictMode 下重复订阅不会重复处理同一次结算", async () => {
    installApi();
    render(
      <StrictMode>
        <NoteComments slug="cc-source-analysis" />
      </StrictMode>,
    );

    const dialog = await openThreadViaReply();
    await publishReply(dialog, "只处理一次");
    await waitFor(() => {
      expect(within(dialog).getByText("只处理一次")).toBeInTheDocument();
    });
    expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    expect(
      threadReplyList(dialog).querySelectorAll("li").length,
    ).toBe(1);
  });

  it("store 事件通道：补发快照序号之后的事件，事件自带完整载荷，失败与中止同样移除表项", () => {
    const rootKey = commentRootKey("cc-source-analysis", 401);
    const seen: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentRootEvents(rootKey, (event) => {
      seen.push(event);
    });

    startCommentWrite("cc-source-analysis", { parentId: 401, kind: "create" });
    expect(getCommentRootSnapshot(rootKey).inFlight).toBe(1);

    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "create" },
      {
        status: "created",
        kind: "create",
        parentId: 401,
        comment: replyItem(500) as unknown as CommentItem,
        submitted: { parentId: 401, replyToId: null, body: "正文" },
      },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].outcome?.status).toBe("created");
    // 事件自带完整载荷
    const created = seen[0].outcome as { comment: { id: number } };
    expect(created.comment.id).toBe(500);
    // 补发：快照序号之后的事件
    const replayed = getCommentRootEventsAfter(rootKey, 0);
    expect(replayed).toHaveLength(1);
    expect(replayed[0].seq).toBe(seen[0].seq);
    // 表项在落定后移除
    expect(getCommentRootSnapshot(rootKey).inFlight).toBe(0);

    // 失败与中止同样移除表项
    startCommentWrite("cc-source-analysis", {
      parentId: 401,
      kind: "delete",
      commentId: 402,
    });
    expect(getCommentRootSnapshot(rootKey).inFlight).toBe(1);
    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "delete", commentId: 402 },
      {
        status: "aborted",
        kind: "delete",
        parentId: 401,
        commentId: 402,
      },
    );
    expect(getCommentRootSnapshot(rootKey).inFlight).toBe(0);

    unsubscribe();
  });

  it("重开后旧请求以 error 落定：计数归零、第 1 页被应用、提交按钮恢复可用", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "会失败的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();

    // 旧请求以失败落定
    await act(async () => {
      postDeferred.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });

    // 计数归零、提交按钮恢复可用
    fireEvent.change(panelComposer(dialog2), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
    // 第 1 页被应用
    expect(within(dialog2).getByText("相关回复共 0 条")).toBeInTheDocument();
  });

  it("重开时有删除在途：删除落定后新面板移除该条回复并刷新摘要", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();

    // 删除落定（删除在途期间分页响应整包丢弃，落定后由结算刷新重新取回）
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog2).queryByText("回复正文-402")).toBeNull();
    });
    await waitFor(() => {
      expect(within(dialog2).getByText("相关回复共 0 条")).toBeInTheDocument();
    });
  });

  it("面板关闭时的在途删除：主列表预览与「共 N 条回复」同步消失", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });

    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        within(card).queryByRole("button", { name: /查看全部/ }),
      ).toBeNull();
    });
  });

  it("发表回复失败路径：身份冲突、限频与访客暂停都有明确提示且写入结算", async () => {
    const api = installApi();
    let mode: "conflict" | "rate" | "guest" = "conflict";
    api.state.post = () => {
      if (mode === "conflict") {
        return Promise.resolve(
          jsonResponse(
            {
              code: "author_state_changed",
              message: "发言身份已变化。",
              actualAuthorKind: "member",
            },
            409,
          ),
        );
      }
      if (mode === "rate") {
        return Promise.resolve(
          jsonResponse(
            { code: "rate_limited", message: "发言太频繁，请稍后再试。" },
            429,
          ),
        );
      }
      return Promise.resolve(
        jsonResponse(
          { code: "guest_comments_disabled", message: "当前已暂停访客评论。" },
          403,
        ),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await publishReply(dialog, "身份冲突的回复");
    await waitFor(() => {
      expect(
        within(dialog).getByText(/草稿已保留，请确认身份后再次点击发表/),
      ).toBeInTheDocument();
    });
    // 写入已结算：提交按钮恢复可用
    fireEvent.change(panelComposer(dialog), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });

    mode = "rate";
    await publishReply(dialog, "限频的回复");
    await waitFor(() => {
      expect(
        within(dialog).getByText(/发言太频繁，请稍后再试/),
      ).toBeInTheDocument();
    });

    mode = "guest";
    await publishReply(dialog, "访客暂停的回复");
    await waitFor(() => {
      expect(
        within(dialog).getByText(/当前已暂停未登录访客发表评论/),
      ).toBeInTheDocument();
    });
  });

  it("他人删除 A 后本地发表回复 A 得到 404 reply_target_not_found：草稿保留、A 移除、前缀消失、摘要刷新", async () => {
    const api = installApi();
    const author = { kind: "member", id: 3, displayName: "被回复者" };
    api.state.root = rootItem({ replyCount: 2 });
    api.state.replyPages = {
      first: {
        items: [
          replyItem(402, { author }),
          replyItem(403, {
            replyTo: { id: 402, author },
          }),
        ],
        nextAfter: null,
      },
    };
    api.state.post = () => {
      // 服务端侧：被回复的那条回复已被他人删除
      applyServerDelete(api, 402);
      return Promise.resolve(
        jsonResponse(
          { code: "reply_target_not_found", message: "未找到被回复的评论。" },
          404,
        ),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const targetCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 被回复者" }),
    );
    await publishReply(dialog, "回复已删除的 A");

    // 提示与草稿保留
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          "被回复的评论已删除，已改为回复主评论，请再次确认发表。",
        ),
      ).toBeInTheDocument();
    });
    expect(panelComposer(dialog)).toHaveValue("回复已删除的 A");

    // A 从列表移除、引用 A 的前缀消失、发表目标复位
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });
    expect(within(dialog).queryByText("回复 被回复者：")).toBeNull();
    expect(within(dialog).queryByText("回复 被回复者")).toBeNull();
  });

  it("回复删除：跨分页的 A/B 前缀清空、发表目标复位、摘要刷新", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 2 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: 99 },
      "99": {
        items: [
          replyItem(403, {
            replyTo: { id: 402, author },
          }),
        ],
        nextAfter: null,
      },
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const targetCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 展开到第 2 页：B 引用 A
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await within(dialog).findByText("回复正文-403");
    expect(within(dialog).getByText("回复 成员甲：")).toBeInTheDocument();

    // 把 A 选为发表目标
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 成员甲" }),
    );
    expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();

    // 删除 A
    fireEvent.click(within(targetCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "确认删除" }),
    );

    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });
    // 引用 A 的前缀清空、发表目标复位
    expect(within(dialog).queryByText("回复 成员甲：")).toBeNull();
    expect(within(dialog).queryByText("回复 成员甲")).toBeNull();
    // 摘要刷新
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
  });

  it("根评论已被删除（发表 404）：面板保活、焦点移到关闭按钮，关闭后焦点回退到评论区标题", async () => {
    const api = installApi();
    api.state.post = () =>
      Promise.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到对应的评论。" },
          404,
        ),
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "根评论已被删除");

    await waitFor(() => {
      expect(
        within(dialog).getByText("该评论已被删除"),
      ).toBeInTheDocument();
    });
    const closeBtn = within(dialog).getByRole("button", { name: "关闭评论详情" });
    await waitFor(() => {
      expect(closeBtn).toHaveFocus();
    });
    // 根评论卡片被容器移除
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });

    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.activeElement).toBe(
      document.getElementById("note-comments-heading"),
    );
  });

  it("两个发表框同时挂载时无重复控件 id，面板 label 关联到面板输入框", async () => {
    installApi();
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    const labels = Array.from(
      document.querySelectorAll("label.note-comment-sr-only"),
    );
    const ids = labels.map((label) => label.getAttribute("for"));
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
    ids.forEach((id) => {
      expect(id).toBeTruthy();
      expect(document.getElementById(id!)).toBeTruthy();
    });

    // 面板的 label 关联到面板内的输入框
    const panelLabel = labels.find(
      (label) => label.getAttribute("for") === panelComposer(dialog).id,
    );
    expect(panelLabel).toBeTruthy();
    expect(panelLabel!.textContent).toBe("评论内容");
  });

  it("权威摘要刷新只覆盖 root、不写 nextAfter：游标不被重发响应改写", async () => {
    const api = installApi();
    let page1Calls = 0;
    api.state.replies = () => {
      page1Calls += 1;
      if (page1Calls === 1) {
        // 首屏：服务端游标 99
        return Promise.resolve({
          root: rootItem({ replyCount: 1 }),
          items: [replyItem(402)],
          nextAfter: 99,
        });
      }
      // 结算后的权威刷新：服务端此时已有更多回复（游标 199），但刷新不得写游标
      return Promise.resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402)],
        nextAfter: 199,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");

    await publishReply(dialog, "触发权威刷新");
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });

    // 展开更多回复仍然按服务端首屏游标 99 请求
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(
        api.repliesCalls.some((url) => url.includes("after=99")),
      ).toBe(true);
    });
    expect(
      api.repliesCalls.some((url) => url.includes("after=199")),
    ).toBe(false);
  });

  it("末页本地条数少于权威回复数时从第 1 页重建，缺失回复可被取回", async () => {
    const api = installApi();
    let page1Calls = 0;
    api.state.replies = () => {
      page1Calls += 1;
      if (page1Calls === 1) {
        // 首屏只拿到 1 条，服务端说共有 2 条
        return Promise.resolve({
          root: rootItem({ replyCount: 2 }),
          items: [replyItem(402)],
          nextAfter: null,
        });
      }
      // 重建后拿到完整的两条
      return Promise.resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402), replyItem(403)],
        nextAfter: null,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(2);
    });
    expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    expect(within(dialog).getByText("回复正文-403")).toBeInTheDocument();
  });

  it("刷新被第二次写入打断后再重发：被丢弃的刷新重新发出并只覆盖 root", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    const postDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    api.state.post = () => postDeferred.promise;
    const refreshQueue: Array<Deferred<unknown>> = [];
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        // 面板首屏
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      const pending = deferred<unknown>();
      refreshQueue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await publishReply(dialog, "第二次写入");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 第一次写入落定：面板发起权威刷新（响应挂起）
    await act(async () => {
      const reply = replyItem(500, { body: "第二次写入" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBeGreaterThanOrEqual(1);
    });
    const refreshCountBefore = refreshQueue.length;

    // 第二次写入落定：第一次刷新被打断
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    // 被丢弃的刷新响应到达 → 重新发出一次刷新
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBeGreaterThan(refreshCountBefore);
    });

    // 重发的刷新只覆盖 root，不写 nextAfter
    await act(async () => {
      const last = refreshQueue[refreshQueue.length - 1];
      last.resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: 199,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });
    expect(
      api.repliesCalls.some((url) => url.includes("after=199")),
    ).toBe(false);
  });

  it("写入失败后待重发的分页仍能继续：失败结算后重发同一游标并合并条目", async () => {
    const api = installApi();
    const range = (from: number, to: number) => {
      const items = [];
      for (let id = from; id <= to; id += 1) items.push(replyItem(id));
      return items;
    };
    const page2 = deferred<unknown>();
    let page2Calls = 0;
    api.state.replies = (after) => {
      if (after === 99) {
        page2Calls += 1;
        if (page2Calls === 1) return page2.promise;
        return Promise.resolve({
          root: rootItem({ replyCount: 40 }),
          items: range(21, 40),
          nextAfter: null,
        });
      }
      return Promise.resolve({
        root: rootItem({ replyCount: 40 }),
        items: range(1, 20),
        nextAfter: 99,
      });
    };
    api.state.post = () =>
      Promise.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-1");

    // 展开更多回复（响应挂起），同时发表失败
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(page2Calls).toBe(1);
    });
    await publishReply(dialog, "会失败的回复");
    await waitFor(() => {
      expect(within(dialog).getByText("服务异常。")).toBeInTheDocument();
    });

    // 失败结算后待重发的分页继续：同一游标被重发并合并
    await waitFor(() => {
      expect(page2Calls).toBe(2);
    });
    await act(async () => {
      page2.resolve({
        root: rootItem({ replyCount: 40 }),
        items: range(21, 40),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("回复正文-40")).toBeInTheDocument();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
  });

  it("发表第 41 条回复后再展开 21–40：最终严格升序且无缺失", async () => {
    const api = installApi();
    const range = (from: number, to: number) => {
      const items = [];
      for (let id = from; id <= to; id += 1) items.push(replyItem(id));
      return items;
    };
    api.state.replies = (after) => {
      if (after === 99) {
        return Promise.resolve({
          root: rootItem({ replyCount: 41 }),
          items: range(21, 40),
          nextAfter: null,
        });
      }
      return Promise.resolve({
        root: rootItem({ replyCount: 41 }),
        items: range(1, 20),
        nextAfter: 99,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-1");

    // 先发表第 41 条
    await publishReply(dialog, "第 41 条回复");
    await waitFor(() => {
      expect(within(dialog).getByText("第 41 条回复")).toBeInTheDocument();
    });

    // 再展开 21–40
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(within(dialog).getByText("回复正文-40")).toBeInTheDocument();
    });

    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toHaveLength(41);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(ids.slice(0, 40)).toEqual(
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
    expect(ids[40]).toBe(501);
  });

  it("列表在写入落定前到达：不发补刷新、主卡片保持现值，写入落定后由结算刷新更新", async () => {
    const api = installApi();
    api.state.nextBefore = 500;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem({ replyCount: 0 })],
            nextBefore: 500,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "在途的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板（写入继续在途），触发一次列表读取
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(1);
    });

    // 列表响应在写入落定前到达：保持现值，不发补刷新
    const refreshCallsBefore = api.repliesCalls.length;
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(api.listCalls.length).toBeGreaterThan(1);
    });
    expect(api.repliesCalls.length).toBe(refreshCallsBefore);

    // 写入落定后由结算刷新更新主卡片
    await act(async () => {
      const reply = replyItem(500, { body: "在途的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("StrictMode：首次成功后提交按钮恢复可用，失败后显示错误并可重试", async () => {
    const api = installApi();
    let fail = false;
    api.state.post = () =>
      fail
        ? Promise.resolve(
            jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
          )
        : Promise.resolve(jsonResponse(replyItem(500, { body: "StrictMode 回复" }), 201));

    render(
      <StrictMode>
        <NoteComments slug="cc-source-analysis" />
      </StrictMode>,
    );

    const dialog = await openThreadViaReply();
    await publishReply(dialog, "StrictMode 回复");
    await waitFor(() => {
      expect(within(dialog).getByText("StrictMode 回复")).toBeInTheDocument();
    });
    // 首次成功后提交态复位：按钮恢复可用
    fireEvent.change(panelComposer(dialog), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });

    // 失败后显示错误并可重试
    fail = true;
    await publishReply(dialog, "会失败的回复");
    await waitFor(() => {
      expect(within(dialog).getByText("服务异常。")).toBeInTheDocument();
    });
    fireEvent.change(panelComposer(dialog), { target: { value: "重试一次" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
  });

  it("发表请求被中止时恰好结算一次（真实表单提交后卸载）", async () => {
    const api = installApi();
    api.state.post = (_body, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("请求已中止", "AbortError"));
        });
      });

    const events: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => events.push(event),
    );

    const { unmount } = render(<NoteComments slug="cc-source-analysis" />);
    const composer = await screen.findByLabelText("评论内容");
    fireEvent.change(composer, { target: { value: "将被中止的发表" } });
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    unmount();

    await waitFor(() => {
      expect(events.filter((event) => event.type === "aborted")).toHaveLength(1);
    });
    expect(
      events.filter(
        (event) =>
          event.type === "created" ||
          event.type === "deleted" ||
          event.type === "error",
      ),
    ).toHaveLength(0);
    unsubscribe();
  });

  it("删除请求被中止时恰好结算一次（真实删除按钮后卸载）", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.remove = (_id, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("请求已中止", "AbortError"));
        });
      });

    const events: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => events.push(event),
    );

    const { unmount } = render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    unmount();

    await waitFor(() => {
      expect(events.filter((event) => event.type === "aborted")).toHaveLength(1);
    });
    expect(
      events.filter(
        (event) =>
          event.type === "created" ||
          event.type === "deleted" ||
          event.type === "error",
      ),
    ).toHaveLength(0);
    unsubscribe();
  });

  it("安全令牌失效时刷新会话后恰好结算一次（真实表单提交）", async () => {
    const api = installApi();
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      return jsonResponse(
        { code: "csrf_failed", message: "安全令牌已失效。" },
        403,
      );
    };

    const events: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => events.push(event),
    );

    render(<NoteComments slug="cc-source-analysis" />);
    const composer = await screen.findByLabelText("评论内容");
    fireEvent.change(composer, { target: { value: "令牌失效的发表" } });
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));

    await waitFor(() => {
      expect(screen.getByText(/安全令牌已更新/)).toBeInTheDocument();
    });
    const settled = events.filter(
      (event) =>
        event.type === "created" ||
        event.type === "deleted" ||
        event.type === "error" ||
        event.type === "aborted",
    );
    expect(settled).toHaveLength(1);
    expect(settled[0].type).toBe("error");
    expect(postCalls).toBe(1);
    unsubscribe();
  });

  it("删除时安全令牌失效：刷新会话后恰好结算一次（真实删除按钮）", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.remove = () =>
      jsonResponse({ code: "csrf_failed", message: "安全令牌已失效。" }, 403);

    const events: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => events.push(event),
    );

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(screen.getByText(/安全令牌已更新，请再次点击/)).toBeInTheDocument();
    });
    const settled = events.filter(
      (event) =>
        event.type === "created" ||
        event.type === "deleted" ||
        event.type === "error" ||
        event.type === "aborted",
    );
    expect(settled).toHaveLength(1);
    expect(settled[0].type).toBe("error");
    unsubscribe();
  });

  it("回复他人的回复在目标被删除后才送达：前缀不复活，条目仍在列", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 回复「成员甲」：发表请求在途
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "回复 成员甲" }),
    );
    await publishReply(dialog, "晚到的回复");

    // 目标被删除：前缀立即消失
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });

    // 201 晚到：不得复活「回复 成员甲：」前缀
    await act(async () => {
      const reply = replyItem(500, {
        body: "晚到的回复",
        replyTo: { id: 402, author },
      });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog).getByText("晚到的回复")).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 成员甲：")).toBeNull();
  });

  it("重建被写入打断后重发仍是替换语义：多出的旧条目被移除", async () => {
    const api = installApi();
    const serverItems = () =>
      Array.from({ length: 20 }, (_, index) => replyItem(402 + index));
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      return jsonResponse(
        replyItem(500 + postCalls, { body: "重建期间的回复" }),
        201,
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏 21 条，权威 21 条：一致，不重建
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 21 }),
        items: [...serverItems(), replyItem(422)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    });

    // 发表一条：乐观计数 22，落定后发起权威刷新
    await publishReply(dialog, "重建期间的回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });

    // 权威刷新返回 20 条：本地 22 条 ≠ 权威 20 条 → 触发重建
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 20 }),
        items: serverItems(),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 重建在途时再写入一次：重建响应被丢弃，重发必须保持替换语义
    await publishReply(dialog, "第二条回复");
    await waitFor(() => {
      expect(queue.length).toBe(4);
    });
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 20 }),
        items: serverItems(),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await act(async () => {
      queue[3].resolve({
        root: rootItem({ replyCount: 20 }),
        items: serverItems(),
        nextAfter: null,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
  });

  it("同一轮里的旧刷新后到时不得覆盖较新的分页摘要", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "同轮回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 20 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: 20,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    });

    // 发表 → 结算刷新（挂起）；随后展开更多回复（分页请求，同一写入序号）
    await publishReply(dialog, "同轮回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 分页响应先到：权威摘要 22 条
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 22 }),
        items: [replyItem(422)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
    });

    // 同一轮里更早发起的刷新后到：不得把摘要改回 21 条
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 21 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
  });

  it("面板关闭后写入失败：仍欠的权威刷新被补做，摘要不停在旧值", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 3 })];
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let panelOpen = true;
    const refreshQueue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      if (panelOpen) {
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      const pending = deferred<unknown>();
      refreshQueue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(api.deleteIds).toEqual([402]);
    });
    await publishReply(dialog, "面板关闭后失败的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 删除落定：容器发起权威刷新（挂起）
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 发表失败：写入序号变化，第一次刷新被丢弃；失败结算必须补做仍欠的刷新
    await act(async () => {
      postDeferred.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(2);
    });

    // 第一次刷新的响应即便送达也不得改写摘要
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 补做的刷新返回权威值
    await act(async () => {
      refreshQueue[1].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 2 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("根评论被服务端确认删除后，晚到的列表响应不再把它加回来", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.listItems = [rootItem()];
    const listDeferred = deferred<unknown>();
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve({
          items: api.state.listItems,
          nextBefore: 500,
          repliesEnabled: true,
        });
      }
      return listDeferred.promise;
    };
    api.state.remove = () =>
      jsonResponse({ code: "comment_not_found", message: "评论不存在。" }, 404);

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");

    // 「读取更多评论」在途
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBe(2);
    });

    // 删除：服务端返回 404，根评论被移除
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });

    // 晚到的列表响应：不得把已删除的根评论加回来
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem()],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });

    expect(screen.queryByText("根评论正文")).toBeNull();
  });

});
