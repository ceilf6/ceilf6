import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALLOWED_COMMENT_IMAGE_MIME_TYPES,
  CommentApiError,
  MAX_COMMENT_IMAGE_BYTES,
  MAX_IMAGES_PER_COMMENT,
  createNoteComment,
  deleteComment,
  fetchCommentReplies,
  fetchNoteComments,
  fetchViewerSession,
  isValidAdminUrl,
  isValidAvatarColor,
  parseCommentItem,
  readCommentDraft,
  uploadCommentImage,
  writeCommentDraft,
} from "./comments";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("isValidAvatarColor 头像十六进制色值校验", () => {
  it.each([
    "#4F46E5",
    "#0f766e",
    "#7C3AED",
    "#0369A1",
    "#047857",
    "#B45309",
    "#BE123C",
    "#475569",
    "#a1B2c3",
  ])("接受合法 6 位十六进制颜色 %s", (color) => {
    expect(isValidAvatarColor(color)).toBe(true);
  });

  it.each<unknown[]>([
    [undefined],
    [null],
    [""],
    ["#fff"],
    ["#ffff"],
    ["#4F46E5FF"],
    ["4F46E5"],
    ["#4F46EG"],
    ["red"],
    ["rgb(79, 70, 229)"],
    ["var(--accent-gold)"],
    ["#4F46E5; background:url(x)"],
    ["#4F46E5; color:red"],
    ["url(javascript:alert(1))"],
    [" #4F46E5"],
    ["#4F46E5 "],
    ["#4F46E5\n"],
    [123],
    [true],
    [{}],
    [[]],
  ])("拒绝非法或含样式注入的值 %j", (invalid) => {
    expect(isValidAvatarColor(invalid)).toBe(false);
  });
});

describe("fetchViewerSession 解析可选 avatarColor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["#4F46E5", "#0f766e"])(
    "当 data.user.avatarColor 为合法色值 %s 时保留在 SessionUser 上",
    async (avatarColor) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonResponse({
          user: {
            id: 1,
            displayName: "王景宏",
            isCommentAdmin: true,
            avatarColor,
          },
          csrfToken: "csrf-ok",
          guestCommentsAllowed: true,
        }),
      );

      const session = await fetchViewerSession();
      expect(session).toEqual({
        user: {
          id: 1,
          displayName: "王景宏",
          isCommentAdmin: true,
          avatarColor,
        },
        csrfToken: "csrf-ok",
        guestCommentsAllowed: true,
        guestCommentImagesAllowed: true,
      });
    },
  );

  it("当后端未返回 avatarColor 时不报错且不挂载多余字段（兼容旧后端）", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        user: { id: 2, displayName: "读者甲", isCommentAdmin: false },
        csrfToken: "csrf-legacy",
        guestCommentsAllowed: true,
      }),
    );

    const session = await fetchViewerSession();
    expect(session).toEqual({
      user: { id: 2, displayName: "读者甲", isCommentAdmin: false },
      csrfToken: "csrf-legacy",
      guestCommentsAllowed: true,
      guestCommentImagesAllowed: true,
    });
    expect("avatarColor" in session.user!).toBe(false);
  });

  it.each([
    null,
    "",
    "#fff",
    "red",
    "#4F46E5; background:url(x)",
    "#4F46E5; color:red",
    "url(javascript:alert(1))",
    42,
  ])(
    "当 data.user.avatarColor 为非法值 %j 时静默丢弃而不抛错",
    async (badColor) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonResponse({
          user: {
            id: 3,
            displayName: "安全测试",
            isCommentAdmin: false,
            avatarColor: badColor,
          },
          csrfToken: "csrf-safe",
          guestCommentsAllowed: false,
        }),
      );

      const session = await fetchViewerSession();
      expect(session).toEqual({
        user: { id: 3, displayName: "安全测试", isCommentAdmin: false },
        csrfToken: "csrf-safe",
        guestCommentsAllowed: false,
        guestCommentImagesAllowed: false,
      });
      expect(session.user?.avatarColor).toBeUndefined();
      expect("avatarColor" in session.user!).toBe(false);
    },
  );
});

describe("isValidAdminUrl 后台同源入口路径校验", () => {
  it.each([
    "/admin/",
    "/ops-console/",
    "/ops_console_2026/",
    "/internal/admin-panel/",
  ])("接受与后端 SAFE_ADMIN_PATH_RE 对齐的合法同源后台根路径 %s", (validPath) => {
    expect(isValidAdminUrl(validPath)).toBe(true);
  });

  it.each<unknown[]>([
    [undefined],
    [null],
    [""],
    ["admin/"],
    ["/admin"],
    ["/"],
    ["//evil.example/"],
    ["///evil.example/"],
    ["/\\evil.example/"],
    ["https://evil.example/ops-console/"],
    ["http://localhost:8000/admin/"],
    ["javascript:alert(1)"],
    ["data:text/html,boom"],
    ["/../admin/"],
    ["/./admin/"],
    ["/ops-console//nested/"],
    ["/ops-console/?next=/"],
    ["/ops-console/#hash"],
    [" /ops-console/"],
    ["/ops-console/ "],
    ["/ops-console/\n"],
    [123],
    [true],
    [{}],
  ])("拒绝跨源、协议注入、路径穿越或非规范路径 %j", (invalid) => {
    expect(isValidAdminUrl(invalid)).toBe(false);
  });
});

describe("fetchViewerSession 解析可选 adminUrl", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["/admin/", "/ops-console/"])(
    "当 data.user.avatarColor 缺省且 data.user.adminUrl 为合法同源路径 %s 时保留在 SessionUser 上",
    async (adminUrl) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonResponse({
          user: {
            id: 12,
            displayName: "测试账号2",
            isCommentAdmin: false,
            adminUrl,
          },
          csrfToken: "csrf-ok",
          guestCommentsAllowed: true,
        }),
      );

      const session = await fetchViewerSession();
      expect(session.user).toEqual({
        id: 12,
        displayName: "测试账号2",
        isCommentAdmin: false,
        adminUrl,
      });
    },
  );

  it.each([
    undefined,
    null,
    "",
    "//evil.example/",
    "https://evil.example/admin/",
    "javascript:alert(1)",
    "/admin",
    123,
  ])(
    "当 data.user.adminUrl 为缺失或非法值 %j 时静默忽略且不挂载多余字段（兼容旧后端回滚）",
    async (badAdminUrl) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonResponse({
          user: {
            id: 12,
            displayName: "测试账号2",
            isCommentAdmin: false,
            ...(badAdminUrl !== undefined ? { adminUrl: badAdminUrl } : {}),
          },
          csrfToken: "csrf-ok",
          guestCommentsAllowed: true,
        }),
      );

      const session = await fetchViewerSession();
      expect(session.user).toEqual({
        id: 12,
        displayName: "测试账号2",
        isCommentAdmin: false,
      });
      expect("adminUrl" in session.user!).toBe(false);
    },
  );
});

describe("parseCommentItem 解析可选 author.avatarColor", () => {
  it("成员评论带合法 #RRGGBB avatarColor 时保留，缺失或非法时静默丢弃而不使整条评论报错", () => {
    const valid = parseCommentItem({
      id: 10,
      body: "正常评论",
      createdAt: "2026-11-26T00:00:00Z",
      canDelete: false,
      author: {
        kind: "member",
        id: 5,
        displayName: "竹林听雨",
        avatarColor: "#0F766E",
      },
    });
    expect(valid.author).toEqual({
      kind: "member",
      id: 5,
      displayName: "竹林听雨",
      avatarColor: "#0F766E",
    });

    for (const bad of [
      undefined,
      null,
      "",
      "red",
      "#fff",
      "#fff; background:url(x)",
      42,
    ]) {
      const parsed = parseCommentItem({
        id: 11,
        body: "兜底测试",
        createdAt: "2026-11-26T00:00:00Z",
        canDelete: false,
        author: {
          kind: "member",
          id: 5,
          displayName: "竹林听雨",
          ...(bad !== undefined ? { avatarColor: bad } : {}),
        },
      });
      expect(parsed.author).toEqual({
        kind: "member",
        id: 5,
        displayName: "竹林听雨",
      });
      expect("avatarColor" in parsed.author).toBe(false);
    }
  });

  it("访客评论无论 avatarColor 为 null 还是伪造色值，一律不保留 avatarColor", () => {
    for (const guestColor of [undefined, null, "#4F46E5", "red"]) {
      const guest = parseCommentItem({
        id: 12,
        body: "访客留言",
        createdAt: "2026-11-26T00:00:00Z",
        canDelete: false,
        author: {
          kind: "guest",
          id: null,
          displayName: "未登录用户",
          ...(guestColor !== undefined ? { avatarColor: guestColor } : {}),
        },
      });
      expect(guest.author).toEqual({
        kind: "guest",
        id: null,
        displayName: "未登录用户",
      });
      expect("avatarColor" in guest.author).toBe(false);
    }
  });
});

const ROOT_RAW = {
  id: 21,
  body: "根评论正文",
  createdAt: "2026-12-04T00:00:00Z",
  canDelete: true,
  author: { kind: "member", id: 7, displayName: "楼主" },
};

const REPLY_RAW = {
  id: 22,
  body: "回复正文",
  createdAt: "2026-12-04T01:00:00Z",
  canDelete: false,
  author: { kind: "guest", id: null, displayName: "未登录用户" },
  parentId: 21,
  replyTo: null,
};

describe("parseCommentItem 解析楼中楼新字段", () => {
  it("旧后端缺少新字段时取默认值（parentId/replyTo/latestReply 为 null，replyCount 为 0）", () => {
    const parsed = parseCommentItem({ ...ROOT_RAW });
    expect(parsed.parentId).toBeNull();
    expect(parsed.replyTo).toBeNull();
    expect(parsed.replyCount).toBe(0);
    expect(parsed.latestReply).toBeNull();
  });

  it("新字段存在时按服务端形状解析，replyTo.author 复用作者解析", () => {
    const parsed = parseCommentItem({
      ...ROOT_RAW,
      parentId: 21,
      replyTo: {
        id: 22,
        author: {
          kind: "member",
          id: 9,
          displayName: "被回复者",
          avatarColor: "#0F766E",
        },
      },
      replyCount: 3,
      latestReply: { ...REPLY_RAW },
    });
    expect(parsed.parentId).toBe(21);
    expect(parsed.replyTo).toEqual({
      id: 22,
      author: {
        kind: "member",
        id: 9,
        displayName: "被回复者",
        avatarColor: "#0F766E",
      },
    });
    expect(parsed.replyCount).toBe(3);
    expect(parsed.latestReply?.id).toBe(22);
    expect(parsed.latestReply?.parentId).toBe(21);
  });

  it("latestReply 只解析一层：其自身的 replyCount 与 latestReply 一律归零与置空", () => {
    const parsed = parseCommentItem({
      ...ROOT_RAW,
      replyCount: 2,
      latestReply: {
        ...REPLY_RAW,
        replyCount: 99,
        latestReply: { ...REPLY_RAW, id: 23 },
      },
    });
    expect(parsed.latestReply?.replyCount).toBe(0);
    expect(parsed.latestReply?.latestReply).toBeNull();
  });

  it.each([
    ["parentId", 0],
    ["parentId", "21"],
    ["parentId", 1.5],
    ["replyCount", -1],
    ["replyCount", "3"],
    ["replyCount", null],
    ["replyTo", 5],
    ["replyTo", { id: 0, author: { kind: "guest", id: null, displayName: "访客" } }],
    ["replyTo", { id: 5, author: "非法作者" }],
    ["latestReply", 7],
    ["latestReply", { id: 22 }],
  ])("新字段 %s 存在但类型非法时抛 CommentApiError", (field, value) => {
    expect(() => parseCommentItem({ ...ROOT_RAW, [field]: value })).toThrowError(
      CommentApiError,
    );
  });
});

describe("fetchNoteComments repliesEnabled 能力标记", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("旧后端缺少 repliesEnabled 时按 false 处理", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ items: [], nextBefore: null }),
    );
    const page = await fetchNoteComments("slug-a");
    expect(page.repliesEnabled).toBe(false);
  });

  it("服务端返回 true 时透传该能力标记", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ items: [], nextBefore: null, repliesEnabled: true }),
    );
    const page = await fetchNoteComments("slug-a");
    expect(page.repliesEnabled).toBe(true);
  });

  it("repliesEnabled 类型非法时抛结构异常", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ items: [], nextBefore: null, repliesEnabled: "yes" }),
    );
    await expect(fetchNoteComments("slug-a")).rejects.toMatchObject({
      code: "invalid_comment_page",
    });
  });
});

describe("fetchCommentReplies 回复列表与权威根摘要", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("读取根评论的回复页并解析 root/items/nextAfter", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        root: { ...ROOT_RAW, replyCount: 2, latestReply: { ...REPLY_RAW } },
        items: [{ ...REPLY_RAW }],
        nextAfter: null,
      }),
    );

    const page = await fetchCommentReplies(21);
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/comments/21/replies/",
      expect.objectContaining({ method: "GET", credentials: "same-origin" }),
    );
    expect(page.root.id).toBe(21);
    expect(page.root.replyCount).toBe(2);
    expect(page.root.latestReply?.id).toBe(22);
    expect(page.items).toHaveLength(1);
    expect(page.items[0].parentId).toBe(21);
    expect(page.nextAfter).toBeNull();
  });

  it("带 after 游标时按游标请求后续页", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ root: { ...ROOT_RAW }, items: [], nextAfter: null }),
    );

    await fetchCommentReplies(21, { after: 22 });
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/comments/21/replies/?after=22",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("目标不存在时抛出可识别的 comment_not_found", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse(
        { code: "comment_not_found", message: "未找到对应的评论。" },
        404,
      ),
    );
    await expect(fetchCommentReplies(21)).rejects.toMatchObject({
      status: 404,
      code: "comment_not_found",
    });
  });

  it("非法游标在请求前即被拒绝", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.reject(new Error("不应发起请求")));
    await expect(fetchCommentReplies(21, { after: 0 })).rejects.toMatchObject({
      code: "invalid_cursor",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("createNoteComment 回复目标请求体形状", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("回复根评论时携带 parentId 且不含 replyToId 键", async () => {
    let capturedBody: string | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      capturedBody = String(init?.body);
      return Promise.resolve(jsonResponse({ ...REPLY_RAW }, 201));
    });

    await createNoteComment(
      "slug-a",
      { body: "回复根评论", expectedAuthorKind: "member", parentId: 21 },
      "csrf-1",
    );
    const payload = JSON.parse(capturedBody ?? "{}");
    expect(payload.parentId).toBe(21);
    expect("replyToId" in payload).toBe(false);
  });

  it("回复某条回复时携带正整数 replyToId", async () => {
    let capturedBody: string | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      capturedBody = String(init?.body);
      return Promise.resolve(jsonResponse({ ...REPLY_RAW }, 201));
    });

    await createNoteComment(
      "slug-a",
      {
        body: "回复回复",
        expectedAuthorKind: "member",
        parentId: 21,
        replyToId: 22,
      },
      "csrf-1",
    );
    const payload = JSON.parse(capturedBody ?? "{}");
    expect(payload.parentId).toBe(21);
    expect(payload.replyToId).toBe(22);
  });

  it.each([undefined, 0, -1])(
    "replyToId 为 %j 时省略该键（后端不接受 null / 非正整数）",
    async (replyToId) => {
      let capturedBody: string | undefined;
      vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
        capturedBody = String(init?.body);
        return Promise.resolve(jsonResponse({ ...REPLY_RAW }, 201));
      });

      await createNoteComment(
        "slug-a",
        {
          body: "只回复根评论",
          expectedAuthorKind: "member",
          parentId: 21,
          ...(replyToId === undefined ? {} : { replyToId }),
        },
        "csrf-1",
      );
      const payload = JSON.parse(capturedBody ?? "{}");
      expect("replyToId" in payload).toBe(false);
    },
  );

  it("发表根评论时不携带任何回复目标字段", async () => {
    let capturedBody: string | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      capturedBody = String(init?.body);
      return Promise.resolve(jsonResponse({ ...ROOT_RAW }, 201));
    });

    await createNoteComment(
      "slug-a",
      { body: "根评论", expectedAuthorKind: "guest" },
      "csrf-1",
    );
    const payload = JSON.parse(capturedBody ?? "{}");
    expect("parentId" in payload).toBe(false);
    expect("replyToId" in payload).toBe(false);
  });
});

describe("deleteComment 删除保护参数与 409 错误对象", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("携带 expectedReplyCount 时同时发送 JSON 请求头与请求体", async () => {
    let captured: RequestInit | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      captured = init;
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    await deleteComment(21, "csrf-1", undefined, 3);
    const headers = (captured?.headers ?? {}) as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(captured?.body).toBe(JSON.stringify({ expectedReplyCount: 3 }));
  });

  it("缺省 expectedReplyCount 时不发送请求体也不带 Content-Type（兼容旧后端）", async () => {
    let captured: RequestInit | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      captured = init;
      return Promise.resolve(new Response(null, { status: 204 }));
    });

    await deleteComment(21, "csrf-1");
    const headers = (captured?.headers ?? {}) as Record<string, string>;
    expect(headers["Content-Type"]).toBeUndefined();
    expect(captured?.body).toBeUndefined();
  });

  it("409 reply_count_changed 抛出可识别的 CommentApiError 并带出 replyCount", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse(
        {
          code: "reply_count_changed",
          message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
          replyCount: 5,
        },
        409,
      ),
    );

    await expect(deleteComment(21, "csrf-1", undefined, 3)).rejects.toMatchObject({
      name: "CommentApiError",
      status: 409,
      code: "reply_count_changed",
      replyCount: 5,
      message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
    });
  });
});

describe("评论草稿 scope 分区", () => {
  afterEach(() => {
    globalThis.sessionStorage.clear();
  });

  it("根评论草稿与回复草稿互不覆盖", () => {
    writeCommentDraft("slug-a", "根评论草稿");
    writeCommentDraft("slug-a", "回复草稿", "reply:21");
    expect(readCommentDraft("slug-a")).toBe("根评论草稿");
    expect(readCommentDraft("slug-a", "reply:21")).toBe("回复草稿");
  });

  it("同一楼内切换被回复者共用同一份回复草稿", () => {
    writeCommentDraft("slug-a", "线程草稿", "reply:21");
    expect(readCommentDraft("slug-a", "reply:21")).toBe("线程草稿");
    expect(readCommentDraft("slug-a", "reply:22")).toBe("");
  });

  it("清空回复草稿不影响根评论草稿", () => {
    writeCommentDraft("slug-a", "根评论草稿");
    writeCommentDraft("slug-a", "回复草稿", "reply:21");
    writeCommentDraft("slug-a", "", "reply:21");
    expect(readCommentDraft("slug-a")).toBe("根评论草稿");
    expect(readCommentDraft("slug-a", "reply:21")).toBe("");
  });

  it("根评论草稿沿用原有存储键，兼容既有草稿", () => {
    writeCommentDraft("slug-a", "旧版草稿");
    expect(
      globalThis.sessionStorage.getItem(
        "wangjinghong:note-comment-draft:slug-a",
      ),
    ).toBe("旧版草稿");
  });
});

describe("评论图片契约：能力协商、同源 URL 白名单、占位正文还原与上传接口", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("导出图片限制常量且 fetchViewerSession 正确解析 guestCommentImagesAllowed（缺失时回退 guestCommentsAllowed）", async () => {
    expect(MAX_IMAGES_PER_COMMENT).toBe(4);
    expect(MAX_COMMENT_IMAGE_BYTES).toBe(5 * 1024 * 1024);
    expect(ALLOWED_COMMENT_IMAGE_MIME_TYPES).toEqual([
      "image/jpeg",
      "image/png",
      "image/webp",
    ]);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        user: null,
        csrfToken: "csrf-1",
        guestCommentsAllowed: true,
        guestCommentImagesAllowed: false,
      }),
    );
    const session = await fetchViewerSession();
    expect(session.guestCommentsAllowed).toBe(true);
    expect(session.guestCommentImagesAllowed).toBe(false);
  });

  it("fetchNoteComments 解析 imagesEnabled（旧后端缺失时为 false，非法类型抛错）及评论项 images（缺失时为 []）", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ items: [{ ...ROOT_RAW }], nextBefore: null }),
    );
    const legacyPage = await fetchNoteComments("slug-a");
    expect(legacyPage.imagesEnabled).toBe(false);
    expect(legacyPage.items[0].images).toEqual([]);

    const validKey = "a".repeat(32);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        items: [
          {
            ...ROOT_RAW,
            body: "[图片]",
            bodyIsPlaceholder: true,
            images: [
              {
                id: validKey,
                url: `/api/comments/images/${validKey}.webp`,
                width: 1200,
                height: 800,
              },
            ],
          },
        ],
        nextBefore: null,
        repliesEnabled: true,
        imagesEnabled: true,
      }),
    );
    const enabledPage = await fetchNoteComments("slug-a");
    expect(enabledPage.imagesEnabled).toBe(true);
    expect(enabledPage.items[0].body).toBe("");
    expect(enabledPage.items[0].images).toEqual([
      {
        id: validKey,
        url: `/api/comments/images/${validKey}.webp`,
        width: 1200,
        height: 800,
      },
    ]);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ items: [], nextBefore: null, imagesEnabled: "yes" }),
    );
    await expect(fetchNoteComments("slug-a")).rejects.toMatchObject({
      code: "invalid_comment_page",
    });
  });

  it("parseCommentItem 仅当 bodyIsPlaceholder === true 时将纯图占位还原为空串，手输 [图片] 原样保留", () => {
    const key = "b".repeat(32);
    const imageItem = {
      id: key,
      url: `/api/comments/images/${key}.webp`,
      width: 640,
      height: 480,
    };

    const pureImage = parseCommentItem({
      ...ROOT_RAW,
      body: "[图片]",
      bodyIsPlaceholder: true,
      images: [imageItem],
    });
    expect(pureImage.body).toBe("");

    const literalTyped = parseCommentItem({
      ...ROOT_RAW,
      body: "[图片]",
      bodyIsPlaceholder: false,
      images: [imageItem],
    });
    expect(literalTyped.body).toBe("[图片]");

    const placeholderWithoutImages = parseCommentItem({
      ...ROOT_RAW,
      body: "[图片]",
      bodyIsPlaceholder: true,
      images: [],
    });
    expect(placeholderWithoutImages.body).toBe("[图片]");
  });

  it.each([
    ["https://evil.example/a.webp", 100, 100],
    ["//evil.example/api/comments/images/" + "a".repeat(32) + ".webp", 100, 100],
    ["javascript:alert(1)", 100, 100],
    ["/api/comments/images/../" + "a".repeat(32) + ".webp", 100, 100],
    ["/api/comments/images/" + "a".repeat(32) + ".svg", 100, 100],
    ["/api/comments/images/" + "A".repeat(32) + ".webp", 100, 100],
    ["/api/comments/images/" + "a".repeat(32) + ".webp", 0, 100],
    ["/api/comments/images/" + "a".repeat(32) + ".webp", 100, 9000],
  ])(
    "parseCommentItem 拒绝非法图片 URL 或越界尺寸 (%s, %d, %d)",
    (badUrl, width, height) => {
      expect(() =>
        parseCommentItem({
          ...ROOT_RAW,
          images: [
            {
              id: "a".repeat(32),
              url: badUrl,
              width,
              height,
            },
          ],
        }),
      ).toThrowError(CommentApiError);
    },
  );

  it("createNoteComment 未传或传空 imageTokens 时省略该键，非空时携带并在 400 invalid_images 解析 invalidTokens", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce((_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Promise.resolve(jsonResponse({ ...ROOT_RAW }, 201));
      })
      .mockImplementationOnce((_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Promise.resolve(jsonResponse({ ...ROOT_RAW }, 201));
      })
      .mockImplementationOnce((_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Promise.resolve(
          jsonResponse(
            {
              code: "invalid_images",
              message: "部分图片已过期",
              invalidTokens: ["c".repeat(32)],
            },
            400,
          ),
        );
      });

    await createNoteComment(
      "slug-a",
      { body: "纯文字一", expectedAuthorKind: "guest" },
      "csrf-1",
    );
    await createNoteComment(
      "slug-a",
      { body: "纯文字二", expectedAuthorKind: "guest", imageTokens: [] },
      "csrf-1",
    );
    expect("imageTokens" in bodies[0]).toBe(false);
    expect("imageTokens" in bodies[1]).toBe(false);

    await expect(
      createNoteComment(
        "slug-a",
        {
          body: "",
          expectedAuthorKind: "guest",
          imageTokens: ["c".repeat(32)],
        },
        "csrf-1",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "invalid_images",
      invalidTokens: ["c".repeat(32)],
    });
    expect(bodies[2].imageTokens).toEqual(["c".repeat(32)]);
  });

  it("uploadCommentImage 发送 FormData + X-CSRFToken 并解析 201 凭据及 409/413/429 错误", async () => {
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", {
      type: "image/png",
    });
    const tok = "d".repeat(32);

    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementationOnce((input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return Promise.resolve(
        jsonResponse(
          { uploadToken: tok, width: 800, height: 600, sizeBytes: 12345 },
          201,
        ),
      );
    });

    const uploaded = await uploadCommentImage(
      "harness-cold-start",
      file,
      "guest",
      "csrf-up",
    );
    expect(capturedUrl).toBe("/api/comments/images/");
    expect(capturedInit?.method).toBe("POST");
    const headers = (capturedInit?.headers ?? {}) as Record<string, string>;
    expect(headers["X-CSRFToken"]).toBe("csrf-up");
    expect(headers["Content-Type"]).toBeUndefined();
    const form = capturedInit?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("slug")).toBe("harness-cold-start");
    expect(form.get("expectedAuthorKind")).toBe("guest");
    expect(form.get("image")).toBe(file);
    expect(uploaded).toEqual({
      uploadToken: tok,
      width: 800,
      height: 600,
      sizeBytes: 12345,
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({ code: "rate_limited", message: "上传过于频繁" }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "18",
          },
        },
      ),
    );
    await expect(
      uploadCommentImage("harness-cold-start", file, "guest", "csrf-up"),
    ).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfterSeconds: 18,
    });
  });
});
