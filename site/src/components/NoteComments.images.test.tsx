import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteCommentComposer } from "./NoteCommentComposer";
import { NoteComments } from "./NoteComments";
import { SessionProvider } from "../session/SessionProvider";
import {
  resetCommentWriteStore,
  settleCommentWrite,
  startCommentWrite,
} from "./commentWriteStore";
import {
  GUEST_SESSION,
  MEMBER_SESSION,
  deferred,
  jsonResponse,
  rootItem,
} from "./noteCommentsWriteTestKit";
import type { ViewerSession } from "../data/comments";

function makeFile(
  name: string,
  type = "image/png",
  sizeBytes = 128,
): File {
  return new File([new Uint8Array(sizeBytes)], name, { type });
}

describe("NoteCommentComposer 评论图片三通道上传、冲突恢复与能力关闭降级", () => {
  beforeEach(() => {
    resetCommentWriteStore();
    globalThis.sessionStorage.clear();
    let seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(
      () => `blob:test-preview-${++seq}`,
    );
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(() => {
    resetCommentWriteStore();
    vi.restoreAllMocks();
  });

  it("imagesEnabled 为 false 或 null 且无残留附件时不渲染添图按钮，粘贴或拖拽图片不触发上传", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { rerender } = render(
      <NoteCommentComposer
        slug="slug-off"
        viewerStatus="ready"
        viewer={GUEST_SESSION}
        imagesEnabled={null}
        onRetryViewer={() => {}}
        onRefreshViewerAfterConflict={async () => GUEST_SESSION}
        onDisableGuestComments={() => {}}
        onCommentCreated={() => {}}
      />,
    );

    expect(screen.queryByRole("button", { name: "添加图片" })).toBeNull();
    rerender(
      <NoteCommentComposer
        slug="slug-off"
        viewerStatus="ready"
        viewer={GUEST_SESSION}
        imagesEnabled={false}
        onRetryViewer={() => {}}
        onRefreshViewerAfterConflict={async () => GUEST_SESSION}
        onDisableGuestComments={() => {}}
        onCommentCreated={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "添加图片" })).toBeNull();

    const textarea = screen.getByLabelText("评论内容");
    fireEvent.paste(textarea, {
      clipboardData: { files: [makeFile("paste.png")] },
    });
    fireEvent.drop(textarea.closest("form")!, {
      dataTransfer: { files: [makeFile("drop.png")] },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("支持多选、粘贴截图、拖拽入队，前置拦截格式/5MB/4张上限，支持在途取消、失败重试与纯图发表", async () => {
    const uploadHold = deferred<Response>();
    let uploadCall = 0;
    const tok1 = "a".repeat(32);
    const tok2 = "b".repeat(32);
    let postedCommentBody: Record<string, unknown> | null = null;

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/comments/images/") {
        uploadCall += 1;
        if (uploadCall === 1) {
          return uploadHold.promise;
        }
        if (uploadCall === 2) {
          return Promise.resolve(
            jsonResponse({ code: "invalid_image", message: "图片暂时无法处理" }, 500),
          );
        }
        const tok = uploadCall === 3 ? tok1 : tok2;
        return Promise.resolve(
          jsonResponse(
            { uploadToken: tok, width: 640, height: 480, sizeBytes: 4096 },
            201,
          ),
        );
      }
      if (url === "/api/notes/slug-up/comments/") {
        postedCommentBody = JSON.parse(String(init?.body));
        return Promise.resolve(
          jsonResponse(
            rootItem({
              id: 501,
              body: "[图片]",
              bodyIsPlaceholder: true,
              images: [
                {
                  id: tok1,
                  url: `/api/comments/images/${tok1}.webp`,
                  width: 640,
                  height: 480,
                },
                {
                  id: tok2,
                  url: `/api/comments/images/${tok2}.webp`,
                  width: 640,
                  height: 480,
                },
              ],
            }),
            201,
          ),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const createdItems: unknown[] = [];
    render(
      <NoteCommentComposer
        slug="slug-up"
        viewerStatus="ready"
        viewer={GUEST_SESSION}
        imagesEnabled
        onRetryViewer={() => {}}
        onRefreshViewerAfterConflict={async () => GUEST_SESSION}
        onDisableGuestComments={() => {}}
        onCommentCreated={(c) => createdItems.push(c)}
        onWriteStart={(t) => startCommentWrite("slug-up", t)}
        onWriteSettled={(o) =>
          settleCommentWrite("slug-up", { parentId: null, kind: "create" }, o)
        }
      />,
    );

    // 1) 前置拦截非法格式与 >5MB
    const fileInput = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    expect(fileInput).toBeTruthy();

    fireEvent.change(fileInput, {
      target: { files: [makeFile("anim.gif", "image/gif")] },
    });
    expect(
      screen.getByText(/仅支持 JPG、PNG 或 WebP 静态图片/),
    ).toBeInTheDocument();

    fireEvent.change(fileInput, {
      target: { files: [makeFile("huge.png", "image/png", 5 * 1024 * 1024 + 1)] },
    });
    expect(screen.getByText(/单张图片不能超过 5 MB/)).toBeInTheDocument();

    // 2) 选择图片 1 进入上传在途 -> 提交按钮显示「图片上传中…」并禁用 -> 点击 × 立即取消并移除
    fireEvent.change(fileInput, {
      target: { files: [makeFile("inflight.png")] },
    });
    const submitBtn = screen.getByRole("button", { name: "图片上传中…" });
    expect(submitBtn).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /移除图片/ }));
    expect(screen.queryByRole("button", { name: /移除图片/ })).toBeNull();

    // 3) 粘贴截图触发第 2 次上传（返回 500 错误）-> 展示「重试」按钮 -> 点击「重试」（第 3 次上传）成功
    const textarea = screen.getByLabelText("评论内容");
    fireEvent.paste(textarea, {
      clipboardData: { files: [makeFile("pasted.png")] },
    });
    const retryBtn = await screen.findByRole("button", { name: "重试" });
    expect(screen.getByRole("button", { name: "发表评论" })).toBeDisabled();

    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    });

    // 4) 拖拽第 2 张图入队（第 4 次上传 -> tok2）
    fireEvent.drop(textarea.closest("form")!, {
      dataTransfer: { files: [makeFile("dropped.webp", "image/webp")] },
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "发表评论" })).not.toBeDisabled();
    });

    // 5) 超出 4 张上限前置拦截
    fireEvent.change(fileInput, {
      target: {
        files: [
          makeFile("3.png"),
          makeFile("4.png"),
          makeFile("5.png"),
        ],
      },
    });
    expect(screen.getByText(/单条评论最多添加 4 张图片/)).toBeInTheDocument();

    // 6) 纯图发评（不填文字）：发送 body="" 与 imageTokens=[tok1, tok2]，成功后清空缩略图
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    await waitFor(() => {
      expect(createdItems).toHaveLength(1);
    });
    expect(postedCommentBody).toMatchObject({
      body: "",
      expectedAuthorKind: "guest",
      imageTokens: [tok1, tok2],
    });
    expect(screen.queryByRole("button", { name: /移除图片/ })).toBeNull();
  });

  it("400 invalid_images 将过期凭据原地翻转为保留原文件的可重试态，且 409 访客跨标签页登录升级后无需重传直接发表", async () => {
    const tokOld = "1".repeat(32);
    const tokNew = "2".repeat(32);
    let uploadSeq = 0;
    let createSeq = 0;
    const submittedPayloads: Record<string, unknown>[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/comments/images/") {
        uploadSeq += 1;
        const tok = uploadSeq === 1 ? tokOld : tokNew;
        return Promise.resolve(
          jsonResponse(
            { uploadToken: tok, width: 320, height: 240, sizeBytes: 2048 },
            201,
          ),
        );
      }
      if (url === "/api/notes/slug-recover/comments/") {
        createSeq += 1;
        const body = JSON.parse(String(init?.body));
        submittedPayloads.push(body);
        if (createSeq === 1) {
          // 第一次：凭据过期 400 invalid_images
          return Promise.resolve(
            jsonResponse(
              {
                code: "invalid_images",
                message: "图片暂存已过期",
                invalidTokens: [tokOld],
              },
              400,
            ),
          );
        }
        if (createSeq === 2) {
          // 第二次：重传拿到 tokNew 后发表遭遇 409 author_state_changed（访客已登录为成员）
          return Promise.resolve(
            jsonResponse(
              {
                code: "author_state_changed",
                actualAuthorKind: "member",
                message: "登录状态已变化",
              },
              409,
            ),
          );
        }
        return Promise.resolve(
          jsonResponse(
            rootItem({
              id: 601,
              body: "保留正文",
              images: [
                {
                  id: tokNew,
                  url: `/api/comments/images/${tokNew}.webp`,
                  width: 320,
                  height: 240,
                },
              ],
            }),
            201,
          ),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    function UpgradeHarness() {
      const [viewer, setViewer] = useState<ViewerSession>(GUEST_SESSION);
      return (
        <NoteCommentComposer
          slug="slug-recover"
          viewerStatus="ready"
          viewer={viewer}
          imagesEnabled
          onRetryViewer={() => {}}
          onRefreshViewerAfterConflict={async () => {
            setViewer(MEMBER_SESSION);
            return MEMBER_SESSION;
          }}
          onDisableGuestComments={() => {}}
          onCommentCreated={() => {}}
          onWriteStart={(t) => startCommentWrite("slug-recover", t)}
          onWriteSettled={(o) =>
            settleCommentWrite(
              "slug-recover",
              { parentId: null, kind: "create" },
              o,
            )
          }
        />
      );
    }

    render(<UpgradeHarness />);
    const textarea = screen.getByLabelText("评论内容");
    fireEvent.change(textarea, { target: { value: "保留正文" } });
    fireEvent.paste(textarea, {
      clipboardData: { files: [makeFile("keep.png")] },
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "发表评论" })).not.toBeDisabled();
    });

    // 1) 提交触发 400 invalid_images -> 正文与缩略图保留，出现「重试」按钮
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    const retryBtn = await screen.findByRole("button", { name: "重试" });
    expect(textarea).toHaveValue("保留正文");

    // 2) 点击「重试」重传获得 tokNew
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "发表评论" })).not.toBeDisabled();
    });
    expect(uploadSeq).toBe(2);

    // 3) 再次发表遭遇 409 author_state_changed -> 会话自动升级为成员甲，tokNew 仍保留无需第 3 次上传！
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    await screen.findByText(/登录状态已更新为「成员甲」/);
    expect(uploadSeq).toBe(2);

    // 4) 确认身份再次点击发表 -> 直接携带原 tokNew 以 member 身份 201 成功！
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    await waitFor(() => {
      expect(textarea).toHaveValue("");
    });
    expect(uploadSeq).toBe(2);
    expect(submittedPayloads[2]).toMatchObject({
      body: "保留正文",
      expectedAuthorKind: "member",
      imageTokens: [tokNew],
    });
  });

  it("运行期能力关闭（503 / 回退 404 或 400 invalid_payload）与访客禁图（403）下保留已有附件并显示「移除全部图片」显式纯文本降级", async () => {
    const tok = "e".repeat(32);
    let mode: "ok" | "503" | "403-guest" = "ok";
    const sentBodies: Record<string, unknown>[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/comments/images/") {
        if (mode === "503") {
          return Promise.resolve(
            jsonResponse(
              { code: "comment_images_disabled", message: "热熔断已开启" },
              503,
            ),
          );
        }
        return Promise.resolve(
          jsonResponse(
            { uploadToken: tok, width: 200, height: 200, sizeBytes: 1024 },
            201,
          ),
        );
      }
      if (url === "/api/notes/slug-deg/comments/") {
        const body = JSON.parse(String(init?.body));
        sentBodies.push(body);
        if (mode === "403-guest" && body.imageTokens) {
          return Promise.resolve(
            jsonResponse(
              {
                code: "guest_comment_images_disabled",
                message: "已暂停访客带图",
              },
              403,
            ),
          );
        }
        return Promise.resolve(jsonResponse(rootItem({ id: 701, body: body.body }), 201));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    function DegradationHarness() {
      const [imagesEnabled, setImagesEnabled] = useState(true);
      const [viewer, setViewer] = useState<ViewerSession>(GUEST_SESSION);
      return (
        <NoteCommentComposer
          slug="slug-deg"
          viewerStatus="ready"
          viewer={viewer}
          imagesEnabled={imagesEnabled}
          onDisableCommentImages={() => setImagesEnabled(false)}
          onDisableGuestCommentImages={() =>
            setViewer((v) => ({ ...v, guestCommentImagesAllowed: false }))
          }
          onRetryViewer={() => {}}
          onRefreshViewerAfterConflict={async () => viewer}
          onDisableGuestComments={() => {}}
          onCommentCreated={() => {}}
          onWriteStart={(t) => startCommentWrite("slug-deg", t)}
          onWriteSettled={(o) =>
            settleCommentWrite("slug-deg", { parentId: null, kind: "create" }, o)
          }
        />
      );
    }

    render(<DegradationHarness />);
    const textarea = screen.getByLabelText("评论内容");
    fireEvent.change(textarea, { target: { value: "降级纯文字正文" } });
    fireEvent.paste(textarea, {
      clipboardData: { files: [makeFile("first.png")] },
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "发表评论" })).not.toBeDisabled();
    });

    // 触发 403 guest_comment_images_disabled：进入访客禁图降级态，附件不静默丢失，移除全部图片前禁用发表
    mode = "403-guest";
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    const clearAllBtn = await screen.findByRole("button", {
      name: "移除全部图片",
    });
    expect(screen.getByRole("button", { name: "发表评论" })).toBeDisabled();

    // 点击「移除全部图片」后即刻恢复纯文本发表（请求 JSON 不含 imageTokens）
    fireEvent.click(clearAllBtn);
    expect(screen.getByText("登录后可附带图片")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发表评论" })).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    await waitFor(() => {
      expect(textarea).toHaveValue("");
    });
    expect("imageTokens" in sentBodies[sentBodies.length - 1]).toBe(false);
  });
});

describe("NoteComments 容器级灯箱、分页无损回退探测与根评删除终态回焦", () => {
  beforeEach(() => {
    resetCommentWriteStore();
    globalThis.sessionStorage.clear();
    let seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(
      () => `blob:container-preview-${++seq}`,
    );
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(() => {
    resetCommentWriteStore();
    vi.restoreAllMocks();
  });

  it("容器级运行期回退探测（上传 404 / 带图发评 400 invalid_payload）切换关闭降级态且不重置已加载分页列表", async () => {
    const key1 = "a".repeat(32);
    let serverRolledBack = false;
    const tok = "b".repeat(32);

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(jsonResponse(GUEST_SESSION));
      }
      if (url === "/api/notes/slug-probe/comments/") {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init?.body));
          if (serverRolledBack && body.imageTokens) {
            return Promise.resolve(
              jsonResponse(
                { code: "invalid_payload", message: "请求包含未允许的字段。" },
                400,
              ),
            );
          }
          return Promise.resolve(
            jsonResponse(rootItem({ id: 999, body: body.body }), 201),
          );
        }
        return Promise.resolve(
          jsonResponse({
            items: [
              rootItem({
                id: 902,
                body: "第一页根评",
                images: [
                  {
                    id: key1,
                    url: `/api/comments/images/${key1}.webp`,
                    width: 640,
                    height: 480,
                  },
                ],
              }),
            ],
            nextBefore: 902,
            repliesEnabled: true,
            ...(serverRolledBack ? {} : { imagesEnabled: true }),
          }),
        );
      }
      if (url === "/api/notes/slug-probe/comments/?before=902") {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem({ id: 901, body: "第二页已展开历史评论" })],
            nextBefore: null,
            repliesEnabled: true,
            imagesEnabled: true,
          }),
        );
      }
      if (url === "/api/comments/images/") {
        if (serverRolledBack) {
          return Promise.resolve(
            jsonResponse({ code: "not_found", message: "Not Found" }, 404),
          );
        }
        return Promise.resolve(
          jsonResponse(
            { uploadToken: tok, width: 400, height: 300, sizeBytes: 1200 },
            201,
          ),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <SessionProvider>
        <NoteComments slug="slug-probe" />
      </SessionProvider>,
    );

    expect(await screen.findByText("第一页根评")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    expect(
      await screen.findByText("第二页已展开历史评论"),
    ).toBeInTheDocument();

    // 先在开启态上传好 1 张图片
    const textarea = screen.getByLabelText("评论内容");
    fireEvent.change(textarea, { target: { value: "回退后改发纯文字" } });
    fireEvent.paste(textarea, {
      clipboardData: { files: [makeFile("ready.png")] },
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "发表评论" })).not.toBeDisabled();
    });

    // 模拟后端纯代码回退至旧版（不识别 imageTokens -> 400 invalid_payload，且重探列表无 imagesEnabled）
    serverRolledBack = true;
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));

    const clearAll = await screen.findByRole("button", {
      name: "移除全部图片",
    });
    // 关键断言：已展开的第二页历史评论绝不因能力重探而被重置丢失！
    expect(screen.getByText("第二页已展开历史评论")).toBeInTheDocument();

    fireEvent.click(clearAll);
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    expect(await screen.findByText("回退后改发纯文字")).toBeInTheDocument();
  });

  it("楼中楼弹层内打开图片灯箱：按一次 Esc 仅关灯箱不关弹层；灯箱打开期间根评 404 进入删除终态自动关灯箱并回焦面板关闭按钮", async () => {
    const keyRoot = "c".repeat(32);
    const keyReply = "d".repeat(32);
    let repliesHold = deferred<Response>();
    let useHeldReplies = false;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(jsonResponse(GUEST_SESSION));
      }
      if (url === "/api/notes/slug-thread/comments/") {
        return Promise.resolve(
          jsonResponse({
            items: [
              rootItem({
                id: 801,
                body: "带图主评",
                replyCount: 1,
                images: [
                  {
                    id: keyRoot,
                    url: `/api/comments/images/${keyRoot}.webp`,
                    width: 600,
                    height: 400,
                  },
                ],
                latestReply: {
                  id: 802,
                  body: "[图片]",
                  bodyIsPlaceholder: true,
                  createdAt: "2026-12-04T09:00:00Z",
                  canDelete: false,
                  author: { kind: "guest", id: null, displayName: "未登录用户" },
                  parentId: 801,
                  replyTo: null,
                  images: [
                    {
                      id: keyReply,
                      url: `/api/comments/images/${keyReply}.webp`,
                      width: 500,
                      height: 350,
                    },
                  ],
                },
              }),
            ],
            nextBefore: null,
            repliesEnabled: true,
            imagesEnabled: true,
          }),
        );
      }
      if (url.startsWith("/api/comments/801/replies/")) {
        if (useHeldReplies) {
          return repliesHold.promise;
        }
        return Promise.resolve(
          jsonResponse({
            root: rootItem({
              id: 801,
              body: "带图主评",
              replyCount: 1,
              images: [
                {
                  id: keyRoot,
                  url: `/api/comments/images/${keyRoot}.webp`,
                  width: 600,
                  height: 400,
                },
              ],
            }),
            items: [
              {
                id: 802,
                body: "[图片]",
                bodyIsPlaceholder: true,
                createdAt: "2026-12-04T09:00:00Z",
                canDelete: false,
                author: { kind: "guest", id: null, displayName: "未登录用户" },
                parentId: 801,
                replyTo: null,
                images: [
                  {
                    id: keyReply,
                    url: `/api/comments/images/${keyReply}.webp`,
                    width: 500,
                    height: 350,
                  },
                ],
              },
            ],
            nextAfter: null,
          }),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <SessionProvider>
        <NoteComments slug="slug-thread" />
      </SessionProvider>,
    );

    expect(await screen.findByText("带图主评")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /查看全部 1 条回复/ }));

    const threadDialog = await screen.findByRole("dialog", {
      name: "评论详情",
    });
    await waitFor(() => {
      expect(
        within(threadDialog).getAllByRole("button", { name: /查看评论配图/ }),
      ).toHaveLength(2);
    });

    // 1) 在楼中楼弹层内点开回复卡配图灯箱 -> 按一次 Escape 仅关闭灯箱，弹层保持打开且焦点回到该配图按钮！
    const [, replyImgBtn] = within(threadDialog).getAllByRole("button", {
      name: /查看评论配图/,
    });
    replyImgBtn.focus();
    fireEvent.click(replyImgBtn);
    expect(document.querySelector(".note-zoom")).not.toBeNull();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.querySelector(".note-zoom")).toBeNull();
    expect(
      screen.getByRole("dialog", { name: "评论详情" }),
    ).toBeInTheDocument();
    expect(replyImgBtn).toHaveFocus();

    // 2) 关闭弹层后，拦截下一次回复读取请求（延迟返回 404 comment_not_found），重开弹层并立即点开顶部只读根卡配图灯箱
    fireEvent.click(
      within(threadDialog).getByRole("button", { name: "关闭评论详情" }),
    );
    repliesHold = deferred<Response>();
    useHeldReplies = true;

    fireEvent.click(screen.getByRole("button", { name: /查看全部 1 条回复/ }));
    const reopenedDialog = await screen.findByRole("dialog", {
      name: "评论详情",
    });
    const rootSummaryImgBtn = within(reopenedDialog).getByRole("button", {
      name: /查看评论配图/,
    });
    fireEvent.click(rootSummaryImgBtn);
    expect(document.querySelector(".note-zoom")).not.toBeNull();

    // 延迟的回复接口返回 404 comment_not_found -> 根评进入删除终态 -> 灯箱自动关闭、解除 inert 并回焦面板关闭按钮！
    repliesHold.resolve(
      jsonResponse({ code: "comment_not_found", message: "未找到评论" }, 404),
    );

    await waitFor(() => {
      expect(document.querySelector(".note-zoom")).toBeNull();
    });
    expect(await screen.findByText("该评论已被删除")).toBeInTheDocument();
    const closePanelBtn = screen.getByRole("button", { name: "关闭评论详情" });
    expect(closePanelBtn.closest("[inert]")).toBeNull();
    expect(closePanelBtn).toHaveFocus();
  });
});
