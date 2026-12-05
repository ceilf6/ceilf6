import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteCommentCard } from "./NoteCommentCard";
import { NoteCommentComposer } from "./NoteCommentComposer";
import {
  commentRootKey,
  getCommentRootSnapshot,
  resetCommentWriteStore,
  settleCommentWrite,
  startCommentWrite,
  type CommentWriteOutcome,
} from "./commentWriteStore";
import { GUEST_SESSION, installApi, jsonResponse } from "./noteCommentsWriteTestKit";
import type { CommentItem } from "../data/comments";

const MEMBER_VIEWER = {
  user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
  csrfToken: "csrf-member",
  guestCommentsAllowed: true,
};

const ROOT_ITEM: CommentItem = {
  id: 401,
  body: "根评论正文",
  createdAt: "2026-12-04T08:00:00Z",
  canDelete: true,
  author: { kind: "member", id: 7, displayName: "成员甲" },
  parentId: null,
  replyTo: null,
  replyCount: 0,
  latestReply: null,
};

/**
 * 写入结算必须由 finally 保证：
 * 会话刷新回调意外拒绝时也必须恰好结算一次，在途写入表不得残留。
 */
describe("札记评论楼中楼写入侧（S5）· 写入结算", () => {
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

  it("发表时会话刷新回调拒绝：恰好结算一次且在途数归零", async () => {
    const api = installApi();
    api.state.session = GUEST_SESSION;
    api.state.post = () =>
      jsonResponse({ code: "csrf_failed", message: "安全令牌已失效。" }, 403);

    const settled: CommentWriteOutcome[] = [];
    render(
      <NoteCommentComposer
        slug="cc-source-analysis"
        viewerStatus="ready"
        viewer={GUEST_SESSION}
        onRetryViewer={() => {}}
        onRefreshViewerAfterConflict={() =>
          Promise.reject(new Error("会话刷新回调意外拒绝"))
        }
        onDisableGuestComments={() => {}}
        onCommentCreated={() => {}}
        onWriteStart={(target) => startCommentWrite("cc-source-analysis", target)}
        onWriteSettled={(outcome) => {
          settled.push(outcome);
          settleCommentWrite(
            "cc-source-analysis",
            { parentId: outcome.parentId, kind: outcome.kind },
            outcome,
          );
        }}
      />,
    );

    fireEvent.change(screen.getByLabelText("评论内容"), {
      target: { value: "会话刷新被拒绝的发表" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));

    await waitFor(() => {
      expect(settled).toHaveLength(1);
    });
    expect(settled[0].status).toBe("error");

    // 在途数归零：提交按钮恢复可用（表项不得残留）
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "发表评论" }),
      ).not.toBeDisabled();
    });
    expect(
      getCommentRootSnapshot(commentRootKey("cc-source-analysis", null))
        .inFlight,
    ).toBe(0);
  });

  it("删除时会话刷新回调拒绝：恰好结算一次且在途数归零", async () => {
    const api = installApi();
    api.state.session = MEMBER_VIEWER;
    api.state.remove = () =>
      jsonResponse({ code: "csrf_failed", message: "安全令牌已失效。" }, 403);

    const settled: CommentWriteOutcome[] = [];
    render(
      <ul>
        <NoteCommentCard
          item={ROOT_ITEM}
          variant="root"
          repliesEnabled
          viewerStatus="ready"
          viewer={MEMBER_VIEWER}
          onRefreshViewerAfterConflict={() =>
            Promise.reject(new Error("会话刷新回调意外拒绝"))
          }
          onCommentDeleted={() => {}}
          onWriteStart={(target) => startCommentWrite("cc-source-analysis", target)}
          onWriteSettled={(outcome) => {
            settled.push(outcome);
            settleCommentWrite(
              "cc-source-analysis",
              { parentId: outcome.parentId, kind: outcome.kind },
              outcome,
            );
          }}
        />
      </ul>,
    );

    const card = screen.getByText("根评论正文").closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(settled).toHaveLength(1);
    });
    expect(settled[0].status).toBe("error");

    // 回调被拒绝按刷新失败处理：明确提示，且删除态已复位
    await waitFor(() => {
      expect(
        within(card).getByText("会话状态同步受阻，请点击上方「重试连接」后再试。"),
      ).toBeInTheDocument();
    });
    expect(
      within(card).getByRole("button", { name: "确认删除" }),
    ).not.toBeDisabled();
    expect(
      getCommentRootSnapshot(commentRootKey("cc-source-analysis", null))
        .inFlight,
    ).toBe(0);
  });
});
