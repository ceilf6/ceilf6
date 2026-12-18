#!/usr/bin/env node
/**
 * 评论图片（上传/纯图发表/共享灯箱叠层 Esc 隔离/根评 404 删除终态解除 inert 后真实焦点落点）
 * 无头 Chromium (`--headless=new`) 真实浏览器验收门禁。
 *
 * JSDOM 不会拦截对 `[inert]` 子树内元素的 `.focus()` 调用，而真实 Chromium 会静默丢弃处于
 * `[inert]` 祖先下的焦点转移。本脚本在真实无头 Chromium 中挂载 `site/dist` 生产构建产物，
 * 端到端验证：
 * 1) 粘贴截图上传（`POST /api/comments/images/`）-> 纯图发表（`POST /api/notes/<slug>/comments/`）
 *    -> 卡片渲染无空 `<p>` 的单图网格且 WebP 真实解码完成 -> 打开 `.note-zoom` 灯箱并按原生 `Escape`
 *    关闭后焦点精确归还触发缩略图按钮；
 * 2) 打开楼中楼详情弹层 `.note-comment-thread-panel` -> 点击回复配图打开 `.note-zoom`（下层弹层标记 `inert`）
 *    -> 按一次原生 `Escape` 仅关闭灯箱、保留详情弹层且解除弹层 `inert`、焦点归还回复配图按钮；
 * 3) 灯箱打开期间（下层弹层处于 `inert`），延迟的 `GET /api/comments/801/replies/` 返回
 *    `404 comment_not_found` -> 根评进入「该评论已被删除」终态、灯箱自动卸载、下层弹层 `inert` 解除，
 *    且真实 Chromium `document.activeElement` 精确落在 `.note-comment-thread-close`。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MIME_BY_EXT,
  createCdpRpc,
  launchChromeWithCdp,
} from "./verify-aurora-contrast.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const DIST_DIR = resolve(SITE_DIR, "dist");

// 经 Pillow 生成并校验的 2x2 静态 WebP 二进制（Chromium 真实解码 naturalWidth=2, naturalHeight=2）
const VALID_2X2_WEBP = Buffer.from(
  "524946463600000057454250565038202a0000007001009d012a0200020001402625a0027401400000fef0531eacb510e47ffe760ffef47fe98f8cc00000",
  "hex",
);

const KEY_ROOT = "a".repeat(32);
const KEY_REPLY = "b".repeat(32);
const KEY_UPLOADED = "c".repeat(32);
const KEY_MISSING = "f".repeat(32);
const BOUND_IMAGE_KEYS = new Set([KEY_ROOT, KEY_REPLY]);
const TEST_SLUG = "cc-source-analysis";

function createDeferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function startCommentImagesVerifyServer(distDir) {
  const indexHtmlPath = join(distDir, "index.html");
  assert.ok(
    existsSync(indexHtmlPath),
    "缺少 site/dist/index.html，请先运行 npm run build",
  );
  const indexHtml = readFileSync(indexHtmlPath);

  let holdReplies404 = null;
  let createdComments = [];

  const root801 = () => ({
    id: 801,
    body: "带图主评论",
    createdAt: "2026-12-17T08:00:00Z",
    canDelete: false,
    author: {
      kind: "member",
      id: 1,
      displayName: "测试成员",
      avatarColor: "#0F766E",
    },
    parentId: null,
    replyTo: null,
    replyCount: 1,
    images: [
      {
        id: KEY_ROOT,
        url: `/api/comments/images/${KEY_ROOT}.webp`,
        width: 2,
        height: 2,
      },
    ],
    latestReply: {
      id: 802,
      body: "[图片]",
      bodyIsPlaceholder: true,
      createdAt: "2026-12-17T08:05:00Z",
      canDelete: false,
      author: {
        kind: "guest",
        id: null,
        displayName: "未登录用户",
        avatarColor: null,
      },
      parentId: 801,
      replyTo: null,
      images: [
        {
          id: KEY_REPLY,
          url: `/api/comments/images/${KEY_REPLY}.webp`,
          width: 2,
          height: 2,
        },
      ],
    },
  });

  const readBody = (req) =>
    new Promise((res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => res(Buffer.concat(chunks)));
    });

  const server = createServer(async (req, res) => {
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    const sendJson = (status, payload) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(payload));
    };

    if (pathname === "/api/me/") {
      sendJson(200, {
        user: null,
        csrfToken: "verify-csrf-token-123456",
        guestCommentsAllowed: true,
        guestCommentImagesAllowed: true,
      });
      return;
    }

    if (pathname === "/api/analytics/collect" || pathname === "/api/analytics/collect/") {
      await readBody(req);
      res.writeHead(204, { "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (pathname === `/api/notes/${TEST_SLUG}/comments/`) {
      if (req.method === "POST") {
        const raw = await readBody(req);
        const bodyObj = JSON.parse(raw.toString("utf8"));
        const tokens = Array.isArray(bodyObj.imageTokens)
          ? bodyObj.imageTokens
          : [];
        const text = String(bodyObj.body ?? "").trim();
        const isPlaceholder = text.length === 0 && tokens.length > 0;
        const created = {
          id: 900 + createdComments.length + 1,
          body: isPlaceholder ? "[图片]" : text,
          ...(isPlaceholder ? { bodyIsPlaceholder: true } : {}),
          createdAt: "2026-12-17T09:00:00Z",
          canDelete: false,
          author: {
            kind: "guest",
            id: null,
            displayName: "未登录用户",
            avatarColor: null,
          },
          parentId: null,
          replyTo: null,
          replyCount: 0,
          latestReply: null,
          images: tokens.map((tok) => ({
            id: tok,
            url: `/api/comments/images/${tok}.webp`,
            width: 2,
            height: 2,
          })),
        };
        for (const tok of tokens) {
          BOUND_IMAGE_KEYS.add(tok);
        }
        createdComments = [created, ...createdComments];
        sendJson(201, created);
        return;
      }

      sendJson(200, {
        items: [...createdComments, root801()],
        nextBefore: null,
        repliesEnabled: true,
        imagesEnabled: true,
      });
      return;
    }

    if (pathname === "/api/comments/images/" && req.method === "POST") {
      await readBody(req);
      sendJson(201, {
        uploadToken: KEY_UPLOADED,
        width: 2,
        height: 2,
        sizeBytes: VALID_2X2_WEBP.length,
      });
      return;
    }

    const imageMatch = /^\/api\/comments\/images\/([0-9a-f]{32})\.webp$/.exec(
      pathname,
    );
    if (imageMatch) {
      const key = imageMatch[1];
      if (!BOUND_IMAGE_KEYS.has(key)) {
        res.writeHead(404, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, no-store, no-cache, must-revalidate",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(
          JSON.stringify({
            code: "image_not_found",
            message: "未找到该图片。",
          }),
        );
        return;
      }
      const filename = `${key}.webp`;
      const etag = `"${filename}-${VALID_2X2_WEBP.length}"`;
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304, {
          ETag: etag,
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Content-Length": String(VALID_2X2_WEBP.length),
        ETag: etag,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Content-Disposition": "inline",
      });
      res.end(VALID_2X2_WEBP);
      return;
    }

    if (pathname === "/api/comments/801/replies/") {
      if (holdReplies404) {
        await holdReplies404.promise;
        sendJson(404, {
          code: "comment_not_found",
          message: "未找到该评论。",
        });
        return;
      }
      sendJson(200, {
        root: root801(),
        items: [root801().latestReply],
        nextAfter: null,
      });
      return;
    }

    const relPath = normalize(decodeURIComponent(pathname)).replace(
      /^(\.\.(\/|\\|$))+/,
      "",
    );
    const filePath = join(distDir, relPath);
    if (pathname !== "/" && existsSync(filePath)) {
      try {
        const buf = readFileSync(filePath);
        const ext = extname(filePath).toLowerCase();
        const contentType =
          MIME_BY_EXT[ext] ??
          (ext === ".webp" ? "image/webp" : "application/octet-stream");
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
        });
        res.end(buf);
        return;
      } catch {
        // 目录或不可读路径回退 SPA 入口
      }
    }

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(indexHtml);
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        origin: `http://127.0.0.1:${addr.port}`,
        armHeldReplies404() {
          holdReplies404 = createDeferred();
          return holdReplies404;
        },
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    });
  });
}

async function connectBrowserRootCdp(browserWsUrl, onProcessExit) {
  const sessionEventListeners = new Set();
  const ws = await new Promise((resolvePromise, rejectPromise) => {
    const sock = new WebSocket(browserWsUrl);
    sock.addEventListener("open", () => resolvePromise(sock), { once: true });
    sock.addEventListener(
      "error",
      () => rejectPromise(new Error("无法连接 Chrome CDP WebSocket")),
      { once: true },
    );
  });
  const rpc = createCdpRpc(ws);
  ws.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(String(ev.data));
      if (msg.method) {
        for (const fn of [...sessionEventListeners]) fn(msg);
      }
    } catch {
      // createCdpRpc 已负责协议级错误中断
    }
  });
  onProcessExit((err) => rpc.abort(err));
  return {
    rpc,
    onceSessionEvent(sessionId, method, timeoutMs = 15000) {
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          sessionEventListeners.delete(handler);
          rej(
            new Error(
              `等待 session=${sessionId} CDP 事件超时 (${timeoutMs}ms): ${method}`,
            ),
          );
        }, timeoutMs);
        const handler = (msg) => {
          if (msg.sessionId === sessionId && msg.method === method) {
            clearTimeout(timer);
            sessionEventListeners.delete(handler);
            res(msg.params);
          }
        };
        sessionEventListeners.add(handler);
      });
    },
    close: () => {
      sessionEventListeners.clear();
      rpc.close();
    },
  };
}

async function main() {
  const srv = await startCommentImagesVerifyServer(DIST_DIR);
  let chrome = null;
  let browserClient = null;
  let browserContextId = null;
  let targetId = null;

  try {
    chrome = await launchChromeWithCdp({ headless: true });
    browserClient = await connectBrowserRootCdp(chrome.wsUrl, chrome.onExit);
    const { rpc, onceSessionEvent } = browserClient;

    const ctx = await rpc.send("Target.createBrowserContext");
    browserContextId = ctx.browserContextId;
    const created = await rpc.send("Target.createTarget", {
      url: "about:blank",
      browserContextId,
    });
    targetId = created.targetId;
    const { sessionId } = await rpc.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });

    const send = (method, params = {}, timeoutMs = undefined) =>
      rpc.send(method, params, sessionId, timeoutMs);

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const evalJs = async (expression) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (exceptionDetails) {
        throw new Error(
          `页面脚本执行异常 (${expression}): ${JSON.stringify(exceptionDetails)}`,
        );
      }
      return result?.value;
    };

    const waitForDom = async (predicateExpr, label, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      let lastVal = null;
      while (Date.now() < deadline) {
        lastVal = await evalJs(predicateExpr);
        if (lastVal) return lastVal;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(
        `等待 DOM 条件超时 (${label}, ${timeoutMs}ms): last=${JSON.stringify(lastVal)}`,
      );
    };

    const pressEscape = async () => {
      await send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
        key: "Escape",
        code: "Escape",
      });
      await send("Input.dispatchKeyEvent", {
        type: "keyUp",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
        key: "Escape",
        code: "Escape",
      });
    };

    const loaded = onceSessionEvent(sessionId, "Page.loadEventFired", 15000);
    await send("Page.navigate", {
      url: `${srv.origin}/blog/${TEST_SLUG}`,
    });
    await loaded;

    await waitForDom(
      `Boolean(document.querySelector(".note-comment-attach-btn") && document.querySelector('.note-comment-card[data-comment-id="801"]'))`,
      "评论区能力协商完成且初始带图根评 801 渲染就绪",
    );

    // 将页面底部的评论区滚入视口，使 loading="lazy" 的评论配图进入 Chromium 视口加载区
    await evalJs(`document.querySelector(".note-comments")?.scrollIntoView({ block: "start" })`);

    // 校验已绑定图片 200/304 私有缓存头（private, max-age=3600 + sandbox CSP）与未绑定/已删图片 404（private, no-store）
    const cacheHeadersCheck = await evalJs(`(async () => {
      const okRes = await fetch("/api/comments/images/${KEY_ROOT}.webp", { cache: "no-store" });
      const etag = okRes.headers.get("etag") ?? "";
      const revalRes = await fetch("/api/comments/images/${KEY_ROOT}.webp", {
        cache: "no-store",
        headers: { "If-None-Match": etag },
      });
      const missingRes = await fetch("/api/comments/images/${KEY_MISSING}.webp", { cache: "no-store" });
      return {
        okStatus: okRes.status,
        okCacheControl: okRes.headers.get("cache-control"),
        okCsp: okRes.headers.get("content-security-policy"),
        okNosniff: okRes.headers.get("x-content-type-options"),
        revalStatus: revalRes.status,
        revalCacheControl: revalRes.headers.get("cache-control"),
        missingStatus: missingRes.status,
        missingCacheControl: missingRes.headers.get("cache-control"),
      };
    })()`);
    assert.equal(cacheHeadersCheck.okStatus, 200);
    assert.equal(cacheHeadersCheck.okCacheControl, "private, max-age=3600");
    assert.equal(cacheHeadersCheck.okCsp, "default-src 'none'; sandbox");
    assert.equal(cacheHeadersCheck.okNosniff, "nosniff");
    assert.equal(cacheHeadersCheck.revalStatus, 304);
    assert.equal(cacheHeadersCheck.revalCacheControl, "private, max-age=3600");
    assert.equal(cacheHeadersCheck.missingStatus, 404);
    assert.equal(
      cacheHeadersCheck.missingCacheControl,
      "private, no-store, no-cache, must-revalidate",
    );

    // —— 场景 1：粘贴图片上传 -> 纯图发表 -> 打开灯箱并按原生 Escape 归还焦点 ——
    await evalJs(`(() => {
      const textarea = document.querySelector(".note-comment-textarea");
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "paste.png", { type: "image/png" }));
      const evt = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt });
      textarea.dispatchEvent(evt);
    })()`);

    await waitForDom(
      `(() => {
        const ready = document.querySelector('.note-comment-attachment[data-status="ready"]');
        const submit = document.querySelector(".note-comment-submit-btn");
        return Boolean(ready && submit && !submit.disabled);
      })()`,
      "粘贴图片上传完成且纯图状态下发表按钮解锁",
    );

    await evalJs(`document.querySelector(".note-comment-submit-btn").click()`);

    const pureCardCheck = await waitForDom(
      `(() => {
        const card = document.querySelector('.note-comment-card[data-comment-id="901"]');
        if (!card) return null;
        card.scrollIntoView({ block: "center" });
        const img = card.querySelector(".note-comment-image-btn img");
        if (!img || !img.complete || img.naturalWidth <= 0) return null;
        return {
          hasBodyParagraph: Boolean(card.querySelector(".note-comment-body")),
          gridCount: card.querySelector(".note-comment-images")?.getAttribute("data-count"),
          naturalWidth: img.naturalWidth,
        };
      })()`,
      "新建纯图评论 901 渲染完成且 WebP 图片真实解码",
    );
    assert.equal(pureCardCheck.hasBodyParagraph, false, "纯图根评不得渲染空正文段落");
    assert.equal(pureCardCheck.gridCount, "1");
    assert.equal(pureCardCheck.naturalWidth, 2);

    await evalJs(`(() => {
      const btn = document.querySelector('.note-comment-card[data-comment-id="901"] .note-comment-image-btn');
      btn.focus();
      btn.click();
    })()`);

    const lightboxOpen1 = await waitForDom(
      `(() => {
        const zoom = document.querySelector(".note-zoom");
        if (!zoom) return null;
        return {
          htmlHasClass: document.documentElement.classList.contains("is-lightbox-open"),
          focusedClose: document.activeElement === zoom.querySelector(".note-zoom-close"),
        };
      })()`,
      "根评配图灯箱打开并聚焦关闭按钮",
    );
    assert.equal(lightboxOpen1.htmlHasClass, true);
    assert.equal(lightboxOpen1.focusedClose, true);

    await pressEscape();
    const afterEsc1 = await waitForDom(
      `(() => {
        if (document.querySelector(".note-zoom")) return null;
        const btn = document.querySelector('.note-comment-card[data-comment-id="901"] .note-comment-image-btn');
        return {
          htmlHasClass: document.documentElement.classList.contains("is-lightbox-open"),
          restoredToTrigger: document.activeElement === btn,
        };
      })()`,
      "原生 Escape 关闭根评灯箱并归还焦点",
    );
    assert.equal(afterEsc1.htmlHasClass, false);
    assert.equal(afterEsc1.restoredToTrigger, true, "关闭灯箱后焦点必须精确归还原配图按钮");

    // —— 场景 2：楼中楼弹层内点开回复配图灯箱 -> 原生 Escape 仅关灯箱不关弹层 ——
    await evalJs(`document.querySelector('.note-comment-card[data-comment-id="801"] .note-comment-preview-btn').click()`);

    await waitForDom(
      `(() => {
        const replyBtn = document.querySelector('.note-comment-thread-list .note-comment-card[data-comment-id="802"] .note-comment-image-btn');
        const img = replyBtn?.querySelector("img");
        return Boolean(replyBtn && img && img.complete && img.naturalWidth > 0);
      })()`,
      "楼中楼弹层打开且纯图回复 802 配图解码完成",
    );

    await evalJs(`(() => {
      const replyBtn = document.querySelector('.note-comment-thread-list .note-comment-card[data-comment-id="802"] .note-comment-image-btn');
      replyBtn.focus();
      replyBtn.click();
    })()`);

    const stackedState = await waitForDom(
      `(() => {
        const zoom = document.querySelector(".note-zoom");
        const backdrop = document.querySelector(".note-comment-thread-backdrop");
        if (!zoom || !backdrop) return null;
        return {
          backdropInert: backdrop.hasAttribute("inert"),
          focusedZoomClose: document.activeElement === zoom.querySelector(".note-zoom-close"),
        };
      })()`,
      "叠层灯箱打开且下层楼中楼弹层标记 inert",
    );
    assert.equal(stackedState.backdropInert, true);
    assert.equal(stackedState.focusedZoomClose, true);

    await pressEscape();
    const afterStackedEsc = await waitForDom(
      `(() => {
        if (document.querySelector(".note-zoom")) return null;
        const backdrop = document.querySelector(".note-comment-thread-backdrop");
        const panel = document.querySelector(".note-comment-thread-panel");
        const replyBtn = document.querySelector('.note-comment-thread-list .note-comment-card[data-comment-id="802"] .note-comment-image-btn');
        if (!backdrop || !panel || !replyBtn) return null;
        return {
          backdropInert: backdrop.hasAttribute("inert"),
          restoredToReplyImg: document.activeElement === replyBtn,
        };
      })()`,
      "叠层灯箱按一次 Escape 关闭后弹层保留且焦点归还回复配图按钮",
    );
    assert.equal(afterStackedEsc.backdropInert, false);
    assert.equal(afterStackedEsc.restoredToReplyImg, true);

    // —— 场景 3：灯箱打开期间根评 404 comment_not_found 进入删除终态 -> 自动关灯箱、解除 inert、真实焦点落 .note-comment-thread-close ——
    await evalJs(`document.querySelector(".note-comment-thread-close").click()`);
    await waitForDom(
      `!document.querySelector(".note-comment-thread-panel")`,
      "关闭楼中楼弹层",
    );

    const held404 = srv.armHeldReplies404();
    await evalJs(`document.querySelector('.note-comment-card[data-comment-id="801"] .note-comment-preview-btn').click()`);

    await waitForDom(
      `Boolean(document.querySelector(".note-comment-thread-root .note-comment-image-btn"))`,
      "重开楼中楼弹层并在回复请求挂起期间渲染顶部只读根卡配图",
    );

    await evalJs(`(() => {
      const rootImgBtn = document.querySelector(".note-comment-thread-root .note-comment-image-btn");
      rootImgBtn.focus();
      rootImgBtn.click();
    })()`);

    await waitForDom(
      `Boolean(document.querySelector(".note-zoom") && document.querySelector(".note-comment-thread-backdrop")?.hasAttribute("inert"))`,
      "回复读取挂起期间打开顶部根卡灯箱且下层弹层标记 inert",
    );

    // 放行服务端 404 comment_not_found 响应
    held404.resolve();

    const deletedTerminalFocus = await waitForDom(
      `(() => {
        const stateEl = document.querySelector(".note-comment-thread-state");
        if (!stateEl || !stateEl.textContent?.includes("该评论已被删除")) return null;
        if (document.querySelector(".note-zoom")) return null;
        const backdrop = document.querySelector(".note-comment-thread-backdrop");
        const closeBtn = document.querySelector(".note-comment-thread-close");
        return {
          htmlLightboxClass: document.documentElement.classList.contains("is-lightbox-open"),
          backdropInert: backdrop?.hasAttribute("inert") ?? true,
          activeTag: document.activeElement?.tagName ?? null,
          activeClass: document.activeElement?.className ?? null,
          focusedThreadClose: document.activeElement === closeBtn,
        };
      })()`,
      "根评 404 进入删除终态、灯箱自动关闭且解除 inert 后回焦面板关闭按钮",
    );

    assert.equal(deletedTerminalFocus.htmlLightboxClass, false);
    assert.equal(
      deletedTerminalFocus.backdropInert,
      false,
      "灯箱自动卸载后必须先行解除楼中楼弹层 inert",
    );
    assert.equal(
      deletedTerminalFocus.focusedThreadClose,
      true,
      `真实 Chromium 焦点必须落在 .note-comment-thread-close（实际 activeElement=${deletedTerminalFocus.activeTag}.${deletedTerminalFocus.activeClass}）`,
    );

    process.stdout.write(
      "[verify-comment-images-browser] PASS: paste/upload/pure-image post + stacked Escape isolation + root-deleted 404 inert focus restoration verified in headless Chromium.\n",
    );
  } finally {
    if (browserClient && targetId) {
      try {
        await browserClient.rpc.send("Target.closeTarget", { targetId });
      } catch {
        // ignore cleanup race
      }
    }
    if (browserClient && browserContextId) {
      try {
        await browserClient.rpc.send("Target.disposeBrowserContext", {
          browserContextId,
        });
      } catch {
        // ignore cleanup race
      }
    }
    if (browserClient) browserClient.close();
    if (chrome) await chrome.cleanup();
    await srv.close();
  }
}

await main();
