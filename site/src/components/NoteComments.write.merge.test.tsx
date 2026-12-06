import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import { resetCommentWriteStore } from "./commentWriteStore";
import { mergeRootList } from "./noteCommentsListMerge";
import {
  MEMBER_SESSION,
  findCard,
  installApi,
  jsonResponse,
  mainCommentList,
  publishReply,
  replyItem,
  rootItem,
  threadReplyList,
} from "./noteCommentsWriteTestKit";
import type { CommentItem } from "../data/comments";

describe("札记评论楼中楼写入侧（S5）· 根列表合并", () => {
  beforeEach(() => {
    resetCommentWriteStore();
    globalThis.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    globalThis.sessionStorage.clear();
    resetCommentWriteStore();
  });

  it("面板内发表回复后主列表不出现该回复的卡片；发表后重新挂载，合并仍不带该回复", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    let createdRootId: number | null = null;
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      // 首次首屏失败：容器进入错误态
      if (listCalls === 1) {
        return jsonResponse(
          { code: "server_error", message: "服务异常。" },
          500,
        );
      }
      // 服务端首屏：已收录本页新建的根评论，摘要含刚才那条回复
      return {
        items: api.state.listItems.map((item) =>
          createdRootId !== null && Number(item.id) === createdRootId
            ? {
                ...item,
                replyCount: 1,
                latestReply: api.state.root.latestReply,
              }
            : item,
        ),
        nextBefore: null,
        repliesEnabled: true,
      };
    };

    const first = render(<NoteComments slug="cc-source-analysis" />);
    // 首屏失败：容器进入错误态
    expect(
      await screen.findByRole("button", { name: "重新读取" }),
    ).toBeInTheDocument();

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
    createdRootId = Number(created.getAttribute("data-comment-id"));

    // 同一 slug 内重拉首屏（错误态的「重新读取」）：本地新建的根评论仍保留
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await waitFor(() => {
      expect(listCalls).toBe(2);
    });
    await waitFor(() => {
      expect(
        within(mainCommentList() as HTMLElement).getAllByText("本页新建的根评论"),
      ).toHaveLength(1);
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

    // 主列表里没有这条回复的卡片：按卡片 ID 断言
    // （正文同时存在于发表框，只按文本查找无法区分主列表与面板）
    const replyCard = await findCard(
      () => threadReplyList(dialog),
      "只应出现在面板里的回复",
    );
    const replyId = replyCard.getAttribute("data-comment-id");
    expect(replyId).toBeTruthy();
    expect(
      mainCommentList()?.querySelector('[data-comment-id="' + replyId + '"]'),
    ).toBeNull();

    // 本页新建根评论的摘要同步为「共 1 条回复」
    await waitFor(() => {
      expect(
        within(created).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });

    // 发表之后重新挂载容器：同一 slug 的首屏重新读取，
    // 生产的根列表合并路径再次执行（不是重复检查同一份 DOM）
    first.unmount();
    render(<NoteComments slug="cc-source-analysis" />);
    await waitFor(() => {
      expect(listCalls).toBe(3);
    });

    // 合并后楼中楼回复仍不进入根列表
    expect(
      mainCommentList()?.querySelector('[data-comment-id="' + replyId + '"]'),
    ).toBeNull();
    const merged = await findCard(() => mainCommentList(), "本页新建的根评论");
    expect(
      within(mainCommentList() as HTMLElement).getAllByText("本页新建的根评论"),
    ).toHaveLength(1);
    await waitFor(() => {
      expect(
        within(merged).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("根列表合并：楼中楼回复不进入根列表或本地根评论缓存，未同步的新建根评论保留正确摘要", () => {
    // 面板里发表过一条回复：它属于楼中楼，永远不进入根列表
    const reply = replyItem(702, {
      parentId: 601,
      body: "只应出现在面板里的回复",
    });
    // 本页新建的根评论（服务端尚未收录）：摘要已被乐观更新同步为「共 1 条回复」
    const localRoot = rootItem({
      id: 601,
      replyCount: 1,
      latestReply: reply,
    });
    // 服务端首屏：只包含已收录的根评论
    const serverRoot = rootItem({ id: 401, replyCount: 0 });

    const result = mergeRootList({
      slug: "cc-source-analysis",
      pageItems: [serverRoot] as unknown as CommentItem[],
      existingItems: [serverRoot, localRoot] as unknown as CommentItem[],
      localCreated: [localRoot] as unknown as CommentItem[],
      cachedSummaries: new Map([[401, serverRoot as unknown as CommentItem]]),
      deletedRootIds: new Set(),
      baselineSeq: 0,
      baselineApplyCount: 0,
    });

    // 楼中楼回复不进入根列表，也不进入本地根评论缓存
    expect(result.items.some((item) => item.id === reply.id)).toBe(false);
    expect(result.localCreated.some((item) => item.id === reply.id)).toBe(false);
    // 未同步的新建根评论保留在列表头部，摘要不回退
    const kept = result.items[0];
    expect(kept.id).toBe(601);
    expect(kept.replyCount).toBe(1);
    expect(kept.latestReply?.id).toBe(reply.id);
    // 本地新建缓存里仍只有那条根评论
    expect(result.localCreated.map((item) => item.id)).toEqual([601]);
    // 服务端已收录的根评论按服务端摘要合并
    expect(result.items[1].id).toBe(401);
  });

  it("同一容器实例内新建根评论并发表回复后触发列表读取：主列表与本地新建缓存不含回复，根评论摘要不回退", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const olderRoot = rootItem({ id: 399, body: "更早的根评论", replyCount: 0 });
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls >= 2) {
        return {
          items: [olderRoot],
          nextBefore: null,
          repliesEnabled: true,
        };
      }
      return {
        items: api.state.listItems,
        nextBefore: 400,
        repliesEnabled: true,
      };
    };

    render(<NoteComments slug="cc-source-analysis" />);
    await findCard(() => mainCommentList(), "根评论正文");
    expect(listCalls).toBe(1);

    // 同一容器实例内新建根评论：进入 items 与真实 localCreatedRef
    const rootSection = document.querySelector(
      "section.note-comments",
    ) as HTMLElement;
    fireEvent.change(within(rootSection).getByLabelText("评论内容"), {
      target: { value: "同实例新建根评论" },
    });
    fireEvent.click(
      within(rootSection).getByRole("button", { name: "发表评论" }),
    );
    const createdRoot = await findCard(
      () => mainCommentList(),
      "同实例新建根评论",
    );

    // 打开该根评论的面板并发表一条回复
    fireEvent.click(
      within(createdRoot).getByRole("button", { name: "回复 访客丙" }),
    );
    const dialog = await screen.findByRole("dialog");
    await publishReply(dialog, "不应进入根列表的回复");
    const replyCard = await findCard(
      () => threadReplyList(dialog),
      "不应进入根列表的回复",
    );
    const replyId = replyCard.getAttribute("data-comment-id");
    expect(replyId).toBeTruthy();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 不卸载容器：直接触发同一容器实例内的后续列表读取（读取更多评论）
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBe(2);
    });
    await findCard(() => mainCommentList(), "更早的根评论");

    // 楼中楼回复未进入主列表或本地新建缓存，新建根评论摘要仍为 1 条回复
    expect(
      mainCommentList()?.querySelector('[data-comment-id="' + replyId + '"]'),
    ).toBeNull();
    const keptRoot = await findCard(() => mainCommentList(), "同实例新建根评论");
    expect(
      within(keptRoot).getByRole("button", { name: "查看全部 1 条回复" }),
    ).toBeInTheDocument();
  });
});
