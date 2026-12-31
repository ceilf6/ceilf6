#!/usr/bin/env node
/**
 * 研究创作音乐作品页（/creation、/creation/up-to-the-moon 与 /creation/golden-miles）真实无头 Chrome CDP 门禁：
 * 1. 构建产物本地 HTTP 服务器原生支持 `.m4a` -> `audio/mp4` 与 HTTP `206 Partial Content`（`Range: bytes=...`），
 *    并模拟同源 `/api/me/` 与 `/api/notes/creation-<slug>/comments/` 合法 200 JSON；
 * 2. 在 `Page.navigate` 之前开启 `Network.enable` 收集网络请求：
 *    - 冷启动 `/creation`：确认音乐卡片与试听按钮挂载、点击前 `.m4a` 请求数为 0；点击试听按钮后正向断言真实触发 `stage-04-up-to-the-moon.v1.m4a` 请求且无错误 Toast；
 *    - 独立隔离上下文冷启动 `/creation/up-to-the-moon` 与 `/creation/golden-miles`：确认主播放器、演进卡片、双语歌词与对应 `creation-<slug>` 评论区 API 请求全部就绪且点击前 `.m4a` 请求数为 0；点击第 1 版试听按钮后正向断言触发对应第 1 版 `.m4a` 请求（`audio/mp4`）且无错误 Toast。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createCdpRpc,
  findChromeBinary,
  trackChildProcessLifecycle,
} from "./verify-aurora-contrast.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const DEFAULT_DIST_DIR = resolve(SITE_DIR, "dist");

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".m4a": "audio/mp4",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function parseByteRangeHeader(rangeHeader, totalSize) {
  if (!Number.isInteger(totalSize) || totalSize < 0) {
    throw new Error(`Invalid totalSize: ${totalSize}`);
  }
  if (!rangeHeader || typeof rangeHeader !== "string") {
    return {
      status: 200,
      start: 0,
      end: Math.max(0, totalSize - 1),
      contentLength: totalSize,
    };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || totalSize === 0 || (match[1] === "" && match[2] === "")) {
    return {
      status: 416,
      contentRange: `bytes */${totalSize}`,
    };
  }

  let start;
  let end;
  if (match[1] === "") {
    const suffixLen = Number(match[2]);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
      return { status: 416, contentRange: `bytes */${totalSize}` };
    }
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? totalSize - 1 : Number(match[2]);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return { status: 416, contentRange: `bytes */${totalSize}` };
    }
    end = Math.min(end, totalSize - 1);
  }

  return {
    status: 206,
    start,
    end,
    contentLength: end - start + 1,
    contentRange: `bytes ${start}-${end}/${totalSize}`,
  };
}

export function startCreationDistServer(distDir = DEFAULT_DIST_DIR) {
  const indexHtmlPath = join(distDir, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(`未找到构建产物 ${indexHtmlPath}，请先在 site/ 目录运行 npm run build`);
  }
  const indexHtml = readFileSync(indexHtmlPath);

  const server = createServer((req, res) => {
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    if (urlObj.pathname === "/api/me/") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          user: null,
          csrfToken: "verify-creation-csrf",
          guestCommentsAllowed: true,
        }),
      );
      return;
    }
    if (/^\/api\/notes\/creation-[a-z0-9-]+\/comments\/$/.test(urlObj.pathname)) {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          items: [],
          nextBefore: null,
          repliesEnabled: true,
        }),
      );
      return;
    }

    const relPath = normalize(decodeURIComponent(urlObj.pathname)).replace(
      /^(\.\.(\/|\\|$))+/,
      "",
    );
    const filePath = resolve(distDir, `.${relPath.startsWith("/") ? relPath : `/${relPath}`}`);
    if (
      urlObj.pathname !== "/" &&
      filePath.startsWith(resolve(distDir)) &&
      existsSync(filePath)
    ) {
      try {
        const st = statSync(filePath);
        if (st.isFile()) {
          const buf = readFileSync(filePath);
          const contentType =
            MIME_BY_EXT[extname(filePath).toLowerCase()] ??
            "application/octet-stream";
          const rangeSpec = parseByteRangeHeader(req.headers.range, buf.length);
          if (rangeSpec.status === 416) {
            res.writeHead(416, {
              "Content-Range": rangeSpec.contentRange,
              "Accept-Ranges": "bytes",
            });
            res.end();
            return;
          }
          if (rangeSpec.status === 206) {
            res.writeHead(206, {
              "Content-Type": contentType,
              "Content-Range": rangeSpec.contentRange,
              "Content-Length": String(rangeSpec.contentLength),
              "Accept-Ranges": "bytes",
            });
            res.end(buf.subarray(rangeSpec.start, rangeSpec.end + 1));
            return;
          }
          res.writeHead(200, {
            "Content-Type": contentType,
            "Content-Length": String(buf.length),
            "Accept-Ranges": "bytes",
          });
          res.end(buf);
          return;
        }
      } catch {
        // 回退至 SPA index.html
      }
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(indexHtml);
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

export function assertAudioLazyLoadProbe(report) {
  assert.ok(report && typeof report === "object", "缺少音频探测报告");

  const idx = report.creationIndex;
  assert.ok(idx, "缺少 /creation 探测结果");
  assert.equal(idx.pathname, "/creation", `/creation 路径异常: ${idx.pathname}`);
  assert.equal(idx.cardMounted, true, "/creation 音乐作品卡片未挂载");
  assert.equal(idx.playButtonMounted, true, "/creation 内联试听按钮未挂载");
  assert.deepEqual(idx.consoleErrors, [], `/creation 控制台报错: ${JSON.stringify(idx.consoleErrors)}`);
  assert.deepEqual(idx.pageErrors, [], `/creation 页面未捕获异常: ${JSON.stringify(idx.pageErrors)}`);
  assert.equal(
    idx.m4aRequestsBeforeClick.length,
    0,
    `/creation 首屏点击前出现意外音频请求: ${JSON.stringify(idx.m4aRequestsBeforeClick)}`,
  );
  assert.ok(
    idx.m4aRequestsAfterClick.some(
      (r) =>
        r.url.includes("/creation-media/up-to-the-moon/stage-04-up-to-the-moon.v1.m4a") &&
        (r.status === 200 || r.status === 206) &&
        r.mimeType === "audio/mp4",
    ),
    `/creation 点击试听后未捕获合法 stage-04-up-to-the-moon.v1.m4a (audio/mp4) 响应: ${JSON.stringify(idx.m4aRequestsAfterClick)}`,
  );
  assert.equal(idx.errorToastCount, 0, "/creation 点击试听后不应触发错误 Toast");

  const work = report.creationWork;
  assert.ok(work, "缺少 /creation/up-to-the-moon 探测结果");
  assert.equal(
    work.pathname,
    "/creation/up-to-the-moon",
    `/creation/up-to-the-moon 路径异常: ${work.pathname}`,
  );
  assert.equal(work.heroPlayerMounted, true, "详情页主播放器未挂载");
  assert.equal(work.stageCount, 4, `详情页演进阶段数量异常: ${work.stageCount}`);
  assert.equal(work.lyricsCount, 27, `详情页双语歌词行数异常: ${work.lyricsCount}`);
  assert.equal(work.commentsReady, true, "详情页评论区未就绪");
  assert.ok(
    Array.isArray(work.commentApiPaths),
    "Up to the Moon 缺少评论接口请求路径采集数组",
  );
  assert.deepEqual(
    [...new Set(work.commentApiPaths)],
    ["/api/notes/creation-up-to-the-moon/comments/"],
    `Up to the Moon 评论接口请求路径异常或存在串页: ${JSON.stringify(work.commentApiPaths)}`,
  );
  assert.deepEqual(work.consoleErrors, [], `详情页控制台报错: ${JSON.stringify(work.consoleErrors)}`);
  assert.deepEqual(work.pageErrors, [], `详情页未捕获异常: ${JSON.stringify(work.pageErrors)}`);
  assert.equal(
    work.m4aRequestsBeforeClick.length,
    0,
    `详情页首屏点击前出现意外音频请求: ${JSON.stringify(work.m4aRequestsBeforeClick)}`,
  );
  assert.ok(
    work.m4aRequestsAfterClick.some(
      (r) =>
        r.url.includes("/creation-media/up-to-the-moon/stage-01-tipsy-v1.v1.m4a") &&
        (r.status === 200 || r.status === 206) &&
        r.mimeType === "audio/mp4",
    ),
    `详情页点击第 1 版试听后未捕获合法 stage-01-tipsy-v1.v1.m4a (audio/mp4) 响应: ${JSON.stringify(work.m4aRequestsAfterClick)}`,
  );
  assert.equal(work.errorToastCount, 0, "详情页点击试听后不应触发错误 Toast");

  const gm = report.goldenMilesWork;
  assert.ok(gm, "缺少 /creation/golden-miles 探测结果");
  assert.equal(
    gm.pathname,
    "/creation/golden-miles",
    `/creation/golden-miles 路径异常: ${gm.pathname}`,
  );
  assert.equal(gm.heroPlayerMounted, true, "Golden Miles 主播放器未挂载");
  assert.equal(gm.stageCount, 2, `Golden Miles 演进阶段数量异常: ${gm.stageCount}`);
  assert.equal(gm.lyricsCount, 43, `Golden Miles 双语歌词行数异常: ${gm.lyricsCount}`);
  assert.equal(gm.commentsReady, true, "Golden Miles 评论区未就绪");
  assert.ok(
    Array.isArray(gm.commentApiPaths),
    "Golden Miles 缺少评论接口请求路径采集数组",
  );
  assert.deepEqual(
    [...new Set(gm.commentApiPaths)],
    ["/api/notes/creation-golden-miles/comments/"],
    `Golden Miles 评论接口请求路径异常或存在串页: ${JSON.stringify(gm.commentApiPaths)}`,
  );
  assert.deepEqual(gm.consoleErrors, [], `Golden Miles 控制台报错: ${JSON.stringify(gm.consoleErrors)}`);
  assert.deepEqual(gm.pageErrors, [], `Golden Miles 未捕获异常: ${JSON.stringify(gm.pageErrors)}`);
  assert.equal(
    gm.m4aRequestsBeforeClick.length,
    0,
    `Golden Miles 首屏点击前出现意外音频请求: ${JSON.stringify(gm.m4aRequestsBeforeClick)}`,
  );
  assert.ok(
    gm.m4aRequestsAfterClick.some(
      (r) =>
        r.url.includes("/creation-media/golden-miles/stage-01-motown-brass.v1.m4a") &&
        (r.status === 200 || r.status === 206) &&
        r.mimeType === "audio/mp4",
    ),
    `Golden Miles 点击第 1 版试听后未捕获合法 stage-01-motown-brass.v1.m4a 响应: ${JSON.stringify(gm.m4aRequestsAfterClick)}`,
  );
  assert.equal(gm.errorToastCount, 0, "Golden Miles 点击试听后不应触发错误 Toast");

  const yt = report.yutieWork;
  assert.ok(yt, "缺少 /creation/yutie 探测结果");
  assert.equal(
    yt.pathname,
    "/creation/yutie",
    `/creation/yutie 路径异常: ${yt.pathname}`,
  );
  assert.equal(yt.heroPlayerMounted, true, "驭铁 主播放器未挂载");
  assert.equal(yt.stageCount, 2, `驭铁 演进阶段数量异常: ${yt.stageCount}`);
  assert.equal(yt.lyricsCount, 35, `驭铁 双语歌词行数异常: ${yt.lyricsCount}`);
  assert.equal(yt.commentsReady, true, "驭铁 评论区未就绪");
  assert.ok(
    Array.isArray(yt.commentApiPaths),
    "驭铁 缺少评论接口请求路径采集数组",
  );
  assert.deepEqual(
    [...new Set(yt.commentApiPaths)],
    ["/api/notes/creation-yutie/comments/"],
    `驭铁 评论接口请求路径异常或存在串页: ${JSON.stringify(yt.commentApiPaths)}`,
  );
  assert.deepEqual(yt.consoleErrors, [], `驭铁 控制台报错: ${JSON.stringify(yt.consoleErrors)}`);
  assert.deepEqual(yt.pageErrors, [], `驭铁 未捕获异常: ${JSON.stringify(yt.pageErrors)}`);
  assert.equal(
    yt.m4aRequestsBeforeClick.length,
    0,
    `驭铁 首屏点击前出现意外音频请求: ${JSON.stringify(yt.m4aRequestsBeforeClick)}`,
  );
  assert.ok(
    yt.m4aRequestsAfterClick.some(
      (r) =>
        r.url.includes("/creation-media/yutie/stage-01-whammy-sample.v1.m4a") &&
        (r.status === 200 || r.status === 206) &&
        r.mimeType === "audio/mp4",
    ),
    `驭铁 点击第 1 版试听后未捕获合法 stage-01-whammy-sample.v1.m4a 响应: ${JSON.stringify(yt.m4aRequestsAfterClick)}`,
  );
  assert.equal(yt.errorToastCount, 0, "驭铁 点击试听后不应触发错误 Toast");

  const lr = report.littleRoomWork;
  assert.ok(lr, "缺少 /creation/a-little-room-for-you 探测结果");
  assert.equal(
    lr.pathname,
    "/creation/a-little-room-for-you",
    `/creation/a-little-room-for-you 路径异常: ${lr.pathname}`,
  );
  assert.equal(lr.heroPlayerMounted, true, "A Little Room for You 主播放器未挂载");
  assert.equal(lr.stageCount, 1, `A Little Room for You 演进阶段数量异常: ${lr.stageCount}`);
  assert.equal(lr.lyricsCount, 50, `A Little Room for You 双语歌词行数异常: ${lr.lyricsCount}`);
  assert.equal(lr.commentsReady, true, "A Little Room for You 评论区未就绪");
  assert.ok(
    Array.isArray(lr.commentApiPaths),
    "A Little Room for You 缺少评论接口请求路径采集数组",
  );
  assert.deepEqual(
    [...new Set(lr.commentApiPaths)],
    ["/api/notes/creation-a-little-room-for-you/comments/"],
    `A Little Room for You 评论接口请求路径异常或存在串页: ${JSON.stringify(lr.commentApiPaths)}`,
  );
  assert.deepEqual(lr.consoleErrors, [], `A Little Room for You 控制台报错: ${JSON.stringify(lr.consoleErrors)}`);
  assert.deepEqual(lr.pageErrors, [], `A Little Room for You 未捕获异常: ${JSON.stringify(lr.pageErrors)}`);
  assert.equal(
    lr.m4aRequestsBeforeClick.length,
    0,
    `A Little Room for You 首屏点击前出现意外音频请求: ${JSON.stringify(lr.m4aRequestsBeforeClick)}`,
  );
  assert.ok(
    lr.m4aRequestsAfterClick.some(
      (r) =>
        r.url.includes("/creation-media/a-little-room-for-you/stage-01-lovers-rock-dub.v1.m4a") &&
        (r.status === 200 || r.status === 206) &&
        r.mimeType === "audio/mp4",
    ),
    `A Little Room for You 点击第 1 版试听后未捕获合法 stage-01-lovers-rock-dub.v1.m4a 响应: ${JSON.stringify(lr.m4aRequestsAfterClick)}`,
  );
  assert.equal(lr.errorToastCount, 0, "A Little Room for You 点击试听后不应触发错误 Toast");
}

function launchAudioProbeChrome({ headless = true } = {}) {
  const chromeBin = findChromeBinary();
  const userDataDir = mkdtempSync(join(tmpdir(), "creation-audio-cdp-"));
  const args = [
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    "--mute-audio",
    "--window-size=1280,900",
    ...(headless ? ["--headless=new"] : []),
    "about:blank",
  ];
  const proc = spawn(chromeBin, args, { stdio: ["ignore", "ignore", "pipe"] });
  const exitSubscribers = new Set();
  const lifecycle = trackChildProcessLifecycle(proc, (err) => {
    for (const fn of [...exitSubscribers]) fn(err);
  });

  return new Promise((resolvePromise, rejectPromise) => {
    let stderrBuf = "";
    let settled = false;
    const timer = setTimeout(async () => {
      if (!settled) {
        settled = true;
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        await lifecycle.exitPromise;
        rmSync(userDataDir, { recursive: true, force: true });
        rejectPromise(new Error(`等待 Chrome DevTools WebSocket 超时:\n${stderrBuf}`));
      }
    }, 15000);

    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolvePromise({
          wsUrl: match[1],
          onExit: (fn) => exitSubscribers.add(fn),
          cleanup: async () => {
            exitSubscribers.clear();
            await lifecycle.terminate();
            rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          },
        });
      }
    });

    lifecycle.exitPromise.then(({ code, signal }) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        rmSync(userDataDir, { recursive: true, force: true });
        rejectPromise(new Error(`Chrome 提前退出 (code=${code}, signal=${signal}):\n${stderrBuf}`));
      }
    });
  });
}

async function waitForCondition(checkFn, { timeoutMs = 8000, intervalMs = 80, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await checkFn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时 (${timeoutMs}ms): ${label} (last=${JSON.stringify(lastVal)})`);
}

async function probeSingleRoute({
  ws,
  rpc,
  url,
  waitReadyExpr,
  clickButtonSelector,
  expectedAudioSubstr,
}) {
  const { browserContextId } = await rpc.send("Target.createBrowserContext");
  const { targetId } = await rpc.send("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  const { sessionId } = await rpc.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });

  const sentM4aUrls = [];
  const receivedM4aResponses = [];
  const commentApiPaths = [];
  const consoleErrors = [];
  const pageErrors = [];

  const onMessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (msg.sessionId !== sessionId || !msg.method) return;
    if (msg.method === "Network.requestWillBeSent") {
      const reqUrl = String(msg.params?.request?.url ?? "");
      if (reqUrl.includes(".m4a")) {
        sentM4aUrls.push(reqUrl);
      }
      try {
        const parsedPath = new URL(reqUrl).pathname;
        if (parsedPath.startsWith("/api/notes/") && parsedPath.endsWith("/comments/")) {
          commentApiPaths.push(parsedPath);
        }
      } catch {
        // ignore non-HTTP URLs
      }
    } else if (msg.method === "Network.responseReceived") {
      const resUrl = String(msg.params?.response?.url ?? "");
      if (resUrl.includes(".m4a")) {
        receivedM4aResponses.push({
          url: resUrl,
          status: Number(msg.params?.response?.status ?? 0),
          mimeType: String(msg.params?.response?.mimeType ?? ""),
        });
      }
    } else if (msg.method === "Runtime.consoleAPICalled") {
      if (msg.params?.type === "error") {
        const text = (msg.params?.args ?? [])
          .map((a) => a.value ?? a.description ?? "")
          .join(" ");
        consoleErrors.push(text);
      }
    } else if (msg.method === "Runtime.exceptionThrown") {
      pageErrors.push(
        String(msg.params?.exceptionDetails?.text ?? "uncaught exception"),
      );
    }
  };

  ws.addEventListener("message", onMessage);

  try {
    await rpc.send("Page.enable", {}, sessionId);
    await rpc.send("Runtime.enable", {}, sessionId);
    await rpc.send("Network.enable", {}, sessionId);
    await rpc.send(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: 'sessionStorage.setItem("wjh-splash-seen", "1");' },
      sessionId,
    );

    await rpc.send("Page.navigate", { url }, sessionId);

    const domSnapshot = await waitForCondition(
      async () => {
        const evalRes = await rpc.send(
          "Runtime.evaluate",
          { expression: waitReadyExpr, returnByValue: true },
          sessionId,
        );
        return evalRes?.result?.value ?? null;
      },
      { label: `DOM ready for ${url}` },
    );

    // 额外静置 250ms 确保无异步预取偷跑音频请求
    await new Promise((r) => setTimeout(r, 250));
    const m4aRequestsBeforeClick = [...sentM4aUrls];

    // 真实点击播放按钮
    const clicked = await rpc.send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const btn = document.querySelector(${JSON.stringify(clickButtonSelector)});
          if (!btn) return false;
          btn.scrollIntoView({ block: "center" });
          btn.click();
          return true;
        })()`,
        returnByValue: true,
      },
      sessionId,
    );
    assert.equal(
      clicked?.result?.value,
      true,
      `未找到播放按钮: ${clickButtonSelector}`,
    );

    await waitForCondition(
      async () =>
        receivedM4aResponses.some((r) => r.url.includes(expectedAudioSubstr)),
      { label: `Audio response for ${expectedAudioSubstr}` },
    );

    await new Promise((r) => setTimeout(r, 200));
    const toastRes = await rpc.send(
      "Runtime.evaluate",
      {
        expression:
          'document.querySelectorAll(\'[data-testid="site-toast"][data-toast-tone="error"]\').length',
        returnByValue: true,
      },
      sessionId,
    );

    return {
      ...domSnapshot,
      commentApiPaths: [...commentApiPaths],
      consoleErrors,
      pageErrors,
      m4aRequestsBeforeClick,
      m4aRequestsAfterClick: [...receivedM4aResponses],
      errorToastCount: Number(toastRes?.result?.value ?? 0),
    };
  } finally {
    ws.removeEventListener("message", onMessage);
    await rpc.send("Target.closeTarget", { targetId }).catch(() => {});
    await rpc
      .send("Target.disposeBrowserContext", { browserContextId })
      .catch(() => {});
  }
}

export async function runCreationAudioVerification({
  distDir = DEFAULT_DIST_DIR,
  headless = true,
} = {}) {
  const srv = await startCreationDistServer(distDir);
  let chrome = null;
  let rpc = null;

  try {
    chrome = await launchAudioProbeChrome({ headless });
    const ws = await new Promise((resolveWs, rejectWs) => {
      const sock = new WebSocket(chrome.wsUrl);
      sock.addEventListener("open", () => resolveWs(sock), { once: true });
      sock.addEventListener(
        "error",
        () => rejectWs(new Error("无法连接 Chrome CDP WebSocket")),
        { once: true },
      );
    });
    rpc = createCdpRpc(ws);
    chrome.onExit((err) => rpc.abort(err));

    const creationIndex = await probeSingleRoute({
      ws,
      rpc,
      url: `${srv.origin}/creation`,
      waitReadyExpr: `(() => {
        const card = document.querySelector('[data-testid="creation-card-up-to-the-moon"]');
        const btn = document.querySelector('[data-testid="creation-play-up-to-the-moon"]');
        if (!card || !btn) return null;
        return {
          pathname: location.pathname,
          cardMounted: true,
          playButtonMounted: true,
        };
      })()`,
      clickButtonSelector: '[data-testid="creation-play-up-to-the-moon"]',
      expectedAudioSubstr:
        "/creation-media/up-to-the-moon/stage-04-up-to-the-moon.v1.m4a",
    });

    const creationWork = await probeSingleRoute({
      ws,
      rpc,
      url: `${srv.origin}/creation/up-to-the-moon`,
      waitReadyExpr: `(() => {
        const page = document.querySelector('[data-testid="page-creation-work"]');
        const hero = document.querySelector('[data-testid="creation-hero-play-btn"]');
        const stages = document.querySelectorAll('[data-testid^="creation-stage-stage-"]');
        const lyrics = document.querySelectorAll('[data-testid^="creation-lyric-"]');
        const emptyComments = document.querySelector(".note-comments-empty");
        if (!page || !hero || stages.length < 4 || !emptyComments) return null;
        return {
          pathname: location.pathname,
          heroPlayerMounted: true,
          stageCount: stages.length,
          lyricsCount: lyrics.length,
          commentsReady: true,
        };
      })()`,
      clickButtonSelector: '[data-testid="creation-stage-play-stage-01"]',
      expectedAudioSubstr:
        "/creation-media/up-to-the-moon/stage-01-tipsy-v1.v1.m4a",
    });

    const report = {
      creationIndex,
      creationWork,
      goldenMilesWork: await probeSingleRoute({
        ws,
        rpc,
        url: `${srv.origin}/creation/golden-miles`,
        waitReadyExpr: `(() => {
          const page = document.querySelector('[data-testid="page-creation-work"]');
          const hero = document.querySelector('[data-testid="creation-hero-play-btn"]');
          const stages = document.querySelectorAll('[data-testid^="creation-stage-stage-"]');
          const lyrics = document.querySelectorAll('[data-testid^="creation-lyric-"]');
          const emptyComments = document.querySelector(".note-comments-empty");
          if (!page || !hero || stages.length < 2 || !emptyComments) return null;
          return {
            pathname: location.pathname,
            heroPlayerMounted: true,
            stageCount: stages.length,
            lyricsCount: lyrics.length,
            commentsReady: true,
          };
        })()`,
        clickButtonSelector: '[data-testid="creation-stage-play-stage-01"]',
        expectedAudioSubstr:
          "/creation-media/golden-miles/stage-01-motown-brass.v1.m4a",
      }),
      yutieWork: await probeSingleRoute({
        ws,
        rpc,
        url: `${srv.origin}/creation/yutie`,
        waitReadyExpr: `(() => {
          const page = document.querySelector('[data-testid="page-creation-work"]');
          const hero = document.querySelector('[data-testid="creation-hero-play-btn"]');
          const stages = document.querySelectorAll('[data-testid^="creation-stage-stage-"]');
          const lyrics = document.querySelectorAll('[data-testid^="creation-lyric-"]');
          const emptyComments = document.querySelector(".note-comments-empty");
          if (!page || !hero || stages.length < 2 || !emptyComments) return null;
          return {
            pathname: location.pathname,
            heroPlayerMounted: true,
            stageCount: stages.length,
            lyricsCount: lyrics.length,
            commentsReady: true,
          };
        })()`,
        clickButtonSelector: '[data-testid="creation-stage-play-stage-01"]',
        expectedAudioSubstr:
          "/creation-media/yutie/stage-01-whammy-sample.v1.m4a",
      }),
      littleRoomWork: await probeSingleRoute({
        ws,
        rpc,
        url: `${srv.origin}/creation/a-little-room-for-you`,
        waitReadyExpr: `(() => {
          const page = document.querySelector('[data-testid="page-creation-work"]');
          const hero = document.querySelector('[data-testid="creation-hero-play-btn"]');
          const stages = document.querySelectorAll('[data-testid^="creation-stage-stage-"]');
          const lyrics = document.querySelectorAll('[data-testid^="creation-lyric-"]');
          const emptyComments = document.querySelector(".note-comments-empty");
          if (!page || !hero || stages.length < 1 || !emptyComments) return null;
          return {
            pathname: location.pathname,
            heroPlayerMounted: true,
            stageCount: stages.length,
            lyricsCount: lyrics.length,
            commentsReady: true,
          };
        })()`,
        clickButtonSelector: '[data-testid="creation-stage-play-stage-01"]',
        expectedAudioSubstr:
          "/creation-media/a-little-room-for-you/stage-01-lovers-rock-dub.v1.m4a",
      }),
    };
    assertAudioLazyLoadProbe(report);
    return report;
  } finally {
    if (rpc) rpc.close();
    if (chrome) await chrome.cleanup();
    await srv.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const headless = !process.argv.includes("--headed");
  runCreationAudioVerification({ headless })
    .then((report) => {
      console.log(
        JSON.stringify(
          {
            ok: true,
            creationIndexAfterClick: report.creationIndex.m4aRequestsAfterClick,
            creationWorkAfterClick: report.creationWork.m4aRequestsAfterClick,
            goldenMilesWorkAfterClick: report.goldenMilesWork.m4aRequestsAfterClick,
            yutieWorkAfterClick: report.yutieWork.m4aRequestsAfterClick,
            littleRoomWorkAfterClick: report.littleRoomWork.m4aRequestsAfterClick,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
