import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CommentItem, ViewerSession } from "../data/comments";
import { NoteCommentCard } from "./NoteCommentCard";

const MEMBER_VIEWER: ViewerSession = {
  user: { id: 7, displayName: "成员甲", isCommentAdmin: false },
  csrfToken: "csrf-card-test",
  guestCommentsAllowed: true,
};

const GUEST_VIEWER: ViewerSession = {
  user: null,
  csrfToken: "csrf-guest-test",
  guestCommentsAllowed: true,
};

function makeItem(overrides: Partial<CommentItem> = {}): CommentItem {
  return {
    id: 101,
    body: "测试评论正文",
    createdAt: "2026-12-06T13:50:00Z",
    canDelete: false,
    author: { kind: "guest", id: null, displayName: "未登录用户" },
    parentId: null,
    replyTo: null,
    replyCount: 0,
    latestReply: null,
    ...overrides,
  };
}

describe("NoteCommentCard 操作行布局", () => {
  it("回复卡将「回复」放在正文下方独立操作行，元信息行只保留身份与时间", () => {
    const onReply = vi.fn();
    const { container } = render(
      <ul>
        <NoteCommentCard
          variant="reply"
          item={makeItem({ id: 201, parentId: 101 })}
          viewerStatus="ready"
          viewer={GUEST_VIEWER}
          onRefreshViewerAfterConflict={vi.fn(async () => GUEST_VIEWER)}
          onCommentDeleted={vi.fn()}
          onReply={onReply}
        />
      </ul>,
    );

    const meta = container.querySelector(".note-comment-meta") as HTMLElement;
    const body = container.querySelector(".note-comment-body") as HTMLElement;
    const actions = container.querySelector(".note-comment-actions") as HTMLElement;

    expect(meta).not.toBeNull();
    expect(actions).not.toBeNull();
    expect(within(meta).queryByRole("button")).toBeNull();
    expect(
      body.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const replyBtn = within(actions).getByRole("button", { name: "回复 未登录用户" });
    fireEvent.click(replyBtn);
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  it("同时存在「删除」与「回复」时操作行位于正文与预览框之间，且「回复」固定在最右侧", () => {
    const item = makeItem({
      id: 102,
      author: { kind: "member", id: 7, displayName: "成员甲" },
      canDelete: true,
      replyCount: 2,
      latestReply: makeItem({
        id: 202,
        parentId: 102,
        body: "最新一条回复",
        createdAt: "2026-12-06T13:55:00Z",
        author: { kind: "guest", id: null, displayName: "访客乙" },
      }),
    });
    const { container } = render(
      <ul>
        <NoteCommentCard
          variant="root"
          item={item}
          viewerStatus="ready"
          viewer={MEMBER_VIEWER}
          repliesEnabled={true}
          onRefreshViewerAfterConflict={vi.fn(async () => MEMBER_VIEWER)}
          onCommentDeleted={vi.fn()}
          onOpenThread={vi.fn()}
          onReply={vi.fn()}
        />
      </ul>,
    );

    const meta = container.querySelector(".note-comment-meta") as HTMLElement;
    const body = container.querySelector(".note-comment-body") as HTMLElement;
    const actions = container.querySelector(".note-comment-actions") as HTMLElement;
    const preview = container.querySelector(".note-comment-preview") as HTMLElement;

    expect(within(meta).queryByRole("button")).toBeNull();
    expect(
      body.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      actions.compareDocumentPosition(preview) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const buttons = within(actions).getAllByRole("button");
    expect(buttons.map((btn) => btn.textContent)).toEqual(["删除", "回复"]);

    // 展开删除确认仍在操作行内，不挤压顶部时间行，且「回复」仍固定在最右侧
    fireEvent.click(buttons[0]);
    expect(within(meta).queryByRole("button")).toBeNull();
    expect(within(actions).getByText("确认删除？（含 2 条回复）")).toBeInTheDocument();
    expect(
      within(actions)
        .getAllByRole("button")
        .map((btn) => btn.textContent),
    ).toEqual(["确认删除", "取消", "回复"]);
  });

  it("只读摘要卡或无可用操作时不渲染空的操作行", () => {
    const readOnlyRender = render(
      <ul>
        <NoteCommentCard
          variant="root"
          readOnly
          item={makeItem({ author: { kind: "member", id: 7, displayName: "成员甲" } })}
          viewerStatus="ready"
          viewer={MEMBER_VIEWER}
        />
      </ul>,
    );
    expect(readOnlyRender.container.querySelector(".note-comment-actions")).toBeNull();
    readOnlyRender.unmount();

    const noActionRender = render(
      <ul>
        <NoteCommentCard
          variant="root"
          item={makeItem()}
          viewerStatus="ready"
          viewer={GUEST_VIEWER}
          repliesEnabled={false}
          onRefreshViewerAfterConflict={vi.fn(async () => GUEST_VIEWER)}
          onCommentDeleted={vi.fn()}
          onReply={vi.fn()}
        />
      </ul>,
    );
    expect(noActionRender.container.querySelector(".note-comment-actions")).toBeNull();
  });

  it("样式约束：操作行右对齐且所有操作按钮统一 inline-flex 与行高消除偏移", () => {
    const css = readFileSync(resolve(__dirname, "NoteComments.css"), "utf-8");
    expect(css).toMatch(
      /\.note-comment-actions\s*\{[^}]*display:\s*flex\b[^}]*align-items:\s*center\b[^}]*justify-content:\s*flex-end\b/s,
    );
    expect(css).toMatch(
      /\.note-comment-reply-btn,\s*\.note-comment-delete-trigger,\s*\.note-comment-cancel-btn,\s*\.note-comment-danger-btn\s*\{[^}]*display:\s*inline-flex\b[^}]*align-items:\s*center\b[^}]*font:\s*inherit\b[^}]*line-height:\s*1\.4\b/s,
    );
  });
});
