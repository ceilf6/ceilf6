#!/usr/bin/env node
/**
 * 全站三主题矢量图标与 `/favicon.ico` 真实 Chrome (`--headless=new`) 自主图标请求验收门禁。
 *
 * 验证覆盖：
 * 1) Python 侧在 `TemporaryDirectory` + `DJANGO_DEBUG=false` 生产配置下执行隔离库迁移与临时 staff 初始化，
 *    真实渲染并校验 6 类服务端 HTML：`/accounts/login/`、已认证 `admin:index`、`404.html`、`403_csrf.html`、
 *    经 `config.urls.handler500` 真实路由异常触发的 `500.html` 与 TokenSig `LarkUrl` 爬虫 HTML；
 * 2) 自建 `node:http` 验证服务器挂载 `/__bare_no_link__`、`/__ssr/*` 与 `site/dist` 构建产物，记录全部真实请求；
 * 3) 使用独立 `Target.createBrowserContext` 无缓存隔离 + 按 `sessionId` 绑定的 CDP 事件验证 Chrome `ContentFaviconDriver`：
 *    - 场景 A：无 `<link>` 裸页精确请求 1 次 `/favicon.ico`（`200 image/x-icon`）；
 *    - 场景 B：预置 `wjh_theme=forest` Cookie 首屏打开 `/` 精确请求 1 次 `/favicon-forest.svg`，零 `/favicon-shore.svg`、零 `/favicon.ico`、零 `Profile.jpg`；
 *    - 场景 C：页内点击顶栏主题切换器 `forest -> midnight -> shore` 每次精确请求 1 次目标 SVG 且零 `.ico`；随后经真实路由进入 `/awards` -> `/awards/viewer?img=1` 等待查看器与图片加载完成、翻页至 `?img=2` 等待新图就绪、按 `Escape` 等待返回 `/awards` 且查看器完全卸载，全程由 `MutationObserver` 守卫零图标篡改；
 *    - 场景 D：6 类 Django 服务端页面在各自独立 `BrowserContext` 中均精确请求 1 次对应主题 `/favicon-<theme>.svg` 且零 `/favicon.ico`。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildThemeSwitchExpression } from "./aurora-theme-switch.mjs";
import { MIME_BY_EXT, createCdpRpc, launchChromeWithCdp } from "./verify-aurora-contrast.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const DIST_DIR = resolve(SITE_DIR, "dist");
const SERVER_DIR = resolve(SITE_DIR, "server");

function resolvePythonBin() {
  const candidates = [
    resolve(SITE_DIR, ".venv/bin/python"),
    resolve(SERVER_DIR, ".venv/bin/python"),
    process.env.PYTHON_BIN ?? "",
    "python3",
  ].filter(Boolean);
  for (const bin of candidates) {
    if (bin === "python3" || existsSync(bin)) return bin;
  }
  throw new Error("未找到可用的 Python 解释器（需安装 Django 5 依赖）");
}

const DJANGO_SSR_EXPORTER_PY = `
import json
import os
import secrets
import tempfile

with tempfile.TemporaryDirectory(prefix="fav-browser-verify-") as td:
    os.environ["DJANGO_SETTINGS_MODULE"] = "config.settings"
    os.environ["DJANGO_DOTENV_PATH"] = "/dev/null"
    os.environ["DJANGO_DEBUG"] = "false"
    os.environ["DJANGO_SECRET_KEY"] = secrets.token_hex(32)
    os.environ["DJANGO_ALLOWED_HOSTS"] = "testserver,127.0.0.1,localhost"
    os.environ["DJANGO_TRUSTED_PROXY_COUNT"] = "0"
    os.environ["DJANGO_EMAIL_BACKEND"] = "django.core.mail.backends.filebased.EmailBackend"
    os.environ["SQLITE_PATH"] = os.path.join(td, "verify.sqlite3")
    os.environ["DJANGO_CACHE_PATH"] = os.path.join(td, "cache")
    os.environ["EMAIL_FILE_PATH"] = os.path.join(td, "mail")

    import django
    django.setup()

    from django.conf import settings
    assert settings.DEBUG is False, "导出器必须在 DEBUG=False 生产配置下运行"

    import config.urls as root_urlconf
    from django.contrib.auth import get_user_model
    from django.core.management import call_command
    from django.test import Client
    from django.test.utils import setup_test_environment, teardown_test_environment
    from django.urls import clear_url_caches, path, reverse

    setup_test_environment()
    try:
        call_command("migrate", "--run-syncdb", verbosity=0)
        User = get_user_model()
        staff = User.objects.create_user(
            username="u_fav_verify_staff",
            email="fav_verify_staff@example.com",
            password=secrets.token_urlsafe(24),
            is_staff=True,
            is_active=True,
        )

        pages = {}

        # 1) /accounts/login/ with wjh_theme=forest
        c_login = Client()
        c_login.cookies["wjh_theme"] = "forest"
        r_login = c_login.get("/accounts/login/")
        html_login = r_login.content.decode("utf-8")
        assert r_login.status_code == 200, f"login status={r_login.status_code}"
        assert 'data-theme="forest"' in html_login
        assert 'href="/favicon-forest.svg"' in html_login
        pages["login_forest"] = {"status": 200, "expectedTheme": "forest", "html": html_login}

        # 2) Authenticated staff hitting reverse("admin:index") with wjh_theme=midnight
        c_admin = Client()
        c_admin.force_login(staff)
        c_admin.cookies["wjh_theme"] = "midnight"
        r_admin = c_admin.get(reverse("admin:index"))
        html_admin = r_admin.content.decode("utf-8")
        assert r_admin.status_code == 200, f"admin status={r_admin.status_code}"
        assert '<div id="site-name">' in html_admin
        assert 'href="/favicon-midnight.svg"' in html_admin
        pages["admin_midnight"] = {"status": 200, "expectedTheme": "midnight", "html": html_admin}

        # 3) Nonexistent route 404.html without cookie -> default shore
        c_404 = Client()
        r_404 = c_404.get("/accounts/nonexistent-route/")
        html_404 = r_404.content.decode("utf-8")
        assert r_404.status_code == 404, f"404 status={r_404.status_code}"
        assert 'data-theme="shore"' in html_404
        assert 'href="/favicon-shore.svg"' in html_404
        pages["not_found_default"] = {"status": 404, "expectedTheme": "shore", "html": html_404}

        # 4) CSRF failure 403_csrf.html with wjh_theme=forest
        c_csrf = Client(enforce_csrf_checks=True)
        c_csrf.cookies["wjh_theme"] = "forest"
        r_csrf = c_csrf.post("/accounts/logout/")
        html_csrf = r_csrf.content.decode("utf-8")
        assert r_csrf.status_code == 403, f"csrf status={r_csrf.status_code}"
        assert 'data-theme="forest"' in html_csrf
        assert 'href="/favicon-forest.svg"' in html_csrf
        pages["csrf_forest"] = {"status": 403, "expectedTheme": "forest", "html": html_csrf}

        # 5) Real URLconf handler500 dispatch via Client(raise_request_exception=False) under DEBUG=False
        def _controlled_boom(_request):
            raise RuntimeError("controlled 500 probe for handler500 verification")

        orig_patterns = list(root_urlconf.urlpatterns)
        root_urlconf.urlpatterns = orig_patterns + [path("__fav_verify_500__/", _controlled_boom)]
        clear_url_caches()
        try:
            c_500 = Client(raise_request_exception=False)
            c_500.cookies["wjh_theme"] = "forest"
            r_500 = c_500.get("/__fav_verify_500__/")
        finally:
            root_urlconf.urlpatterns = orig_patterns
            clear_url_caches()
        html_500 = r_500.content.decode("utf-8")
        assert r_500.status_code == 500, f"500 status={r_500.status_code}"
        assert 'data-theme="forest"' in html_500, "handler500 未生效或未透传 forest 主题"
        assert 'href="/favicon-forest.svg"' in html_500
        pages["error500_forest"] = {"status": 500, "expectedTheme": "forest", "html": html_500}

        # 6) TokenSig LarkUrl crawler HTML with wjh_theme=midnight
        c_ts = Client()
        c_ts.cookies["wjh_theme"] = "midnight"
        r_ts = c_ts.get("/api/tokensig/u/nonexistent/", HTTP_USER_AGENT="LarkUrl/1.0")
        html_ts = r_ts.content.decode("utf-8")
        assert r_ts.status_code == 200, f"tokensig status={r_ts.status_code}"
        assert 'href="/favicon-midnight.svg"' in html_ts
        pages["tokensig_midnight"] = {"status": 200, "expectedTheme": "midnight", "html": html_ts}

        # 7) Allauth rate-limit 429.html with wjh_theme=forest
        from django.core.cache import cache
        from django.test import override_settings
        with override_settings(ACCOUNT_RATE_LIMITS={"signup": "1/m/ip"}):
            cache.clear()
            c_429 = Client()
            c_429.cookies["wjh_theme"] = "forest"
            assert c_429.post("/accounts/signup/", data={}).status_code == 200
            r_429 = c_429.post("/accounts/signup/", data={})
            html_429 = r_429.content.decode("utf-8")
            cache.clear()
        assert r_429.status_code == 429, f"429 status={r_429.status_code}"
        assert 'data-theme="forest"' in html_429
        assert 'href="/favicon-forest.svg"' in html_429
        pages["ratelimit_429_forest"] = {"status": 429, "expectedTheme": "forest", "html": html_429}

        print(json.dumps(pages))
    finally:
        teardown_test_environment()
`;

function exportDjangoSsrPages() {
  const pyBin = resolvePythonBin();
  const res = spawnSync(pyBin, ["-c", DJANGO_SSR_EXPORTER_PY], {
    cwd: SERVER_DIR,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(
      `Django 隔离测试库导出 SSR 页面失败 (code=${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return JSON.parse(res.stdout.trim());
}

function startFaviconVerifyServer(distDir, ssrPages) {
  const indexHtmlPath = join(distDir, "index.html");
  assert.ok(existsSync(indexHtmlPath), "缺少 site/dist/index.html，请先运行 npm run build");
  const indexHtml = readFileSync(indexHtmlPath);

  const serverHits = [];
  const hitWaiters = new Set();

  const recordHit = (entry) => {
    serverHits.push(entry);
    for (const waiter of [...hitWaiters]) {
      if (waiter.predicate(entry)) {
        clearTimeout(waiter.timer);
        hitWaiters.delete(waiter);
        waiter.resolve(entry);
      }
    }
  };

  const server = createServer((req, res) => {
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = urlObj.pathname;

    const respond = (status, contentType, body) => {
      res.writeHead(status, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      });
      res.end(body);
      recordHit({ method: req.method ?? "GET", pathname, status, contentType, at: Date.now() });
    };

    if (pathname === "/__bare_no_link__") {
      respond(
        200,
        "text/html; charset=utf-8",
        '<!doctype html><html><head><meta charset="utf-8"><title>bare-no-link</title></head><body>bare</body></html>',
      );
      return;
    }

    if (pathname.startsWith("/__ssr/")) {
      const key = pathname.slice("/__ssr/".length);
      const page = ssrPages[key];
      if (!page) {
        respond(404, "text/plain; charset=utf-8", "unknown ssr key");
        return;
      }
      respond(page.status, "text/html; charset=utf-8", page.html);
      return;
    }

    if (pathname === "/api/me/") {
      respond(
        200,
        "application/json; charset=utf-8",
        JSON.stringify({ user: null, csrfToken: "verify", guestCommentsAllowed: true }),
      );
      return;
    }

    const relPath = normalize(decodeURIComponent(pathname)).replace(/^(\.\.(\/|\\|$))+/, "");
    const filePath = join(distDir, relPath);
    if (pathname !== "/" && existsSync(filePath)) {
      try {
        const buf = readFileSync(filePath);
        const contentType = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
        respond(200, contentType, buf);
        return;
      } catch {
        // 目录或不可读路径回退 SPA 入口
      }
    }

    respond(200, "text/html; charset=utf-8", indexHtml);
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolvePromise({
        origin: `http://127.0.0.1:${addr.port}`,
        serverHits,
        resetHits() {
          serverHits.length = 0;
        },
        countHits(pathname) {
          return serverHits.filter((h) => h.pathname === pathname).length;
        },
        waitForHit(pathname, timeoutMs = 5000) {
          const existing = serverHits.find((h) => h.pathname === pathname);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const waiter = {
              predicate: (h) => h.pathname === pathname,
              resolve: res,
              timer: setTimeout(() => {
                hitWaiters.delete(waiter);
                rej(
                  new Error(
                    `等待浏览器自主请求 ${pathname} 超时 (${timeoutMs}ms)，当前请求记录: ${JSON.stringify(
                      serverHits.map((h) => h.pathname),
                    )}`,
                  ),
                );
              }, timeoutMs),
            };
            hitWaiters.add(waiter);
          });
        },
        async waitForFaviconQuietWindow(quietMs = 80, maxWaitMs = 2000) {
          const isFavPath = (p) => /^\/favicon(?:-[a-z]+)?\.(?:svg|ico)$/.test(p) || p === "/assets/Profile.jpg";
          const deadline = Date.now() + maxWaitMs;
          while (Date.now() < deadline) {
            const favHits = serverHits.filter((h) => isFavPath(h.pathname));
            const lastAt = favHits.length > 0 ? favHits[favHits.length - 1].at : 0;
            if (Date.now() - lastAt >= quietMs) return;
            await new Promise((r) => setTimeout(r, 25));
          }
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
    sock.addEventListener("error", () => rejectPromise(new Error("无法连接 Chrome CDP WebSocket")), {
      once: true,
    });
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
          rej(new Error(`等待 session=${sessionId} CDP 事件超时 (${timeoutMs}ms): ${method}`));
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

async function withIsolatedBrowserContext(browserClient, fn) {
  const { rpc, onceSessionEvent } = browserClient;
  const { browserContextId } = await rpc.send("Target.createBrowserContext");
  let targetId = null;
  try {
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
    await send("Network.enable");

    const evalJs = async (expression) => {
      const { result, exceptionDetails } = await send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (exceptionDetails) {
        throw new Error(`页面脚本执行异常 (${expression}): ${JSON.stringify(exceptionDetails)}`);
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
      throw new Error(`等待 DOM 条件超时 (${label}, ${timeoutMs}ms): last=${JSON.stringify(lastVal)}`);
    };

    const navigateAndWaitLoad = async (url) => {
      const loaded = onceSessionEvent(sessionId, "Page.loadEventFired", 15000);
      await send("Page.navigate", { url });
      await loaded;
    };

    return await fn({ send, evalJs, waitForDom, navigateAndWaitLoad, browserContextId });
  } finally {
    if (targetId) {
      try {
        await rpc.send("Target.closeTarget", { targetId });
      } catch {
        // ignore cleanup race
      }
    }
    try {
      await rpc.send("Target.disposeBrowserContext", { browserContextId });
    } catch {
      // ignore cleanup race
    }
  }
}

async function main() {
  const ssrPages = exportDjangoSsrPages();
  const srv = await startFaviconVerifyServer(DIST_DIR, ssrPages);
  let chrome = null;
  let browserClient = null;

  try {
    chrome = await launchChromeWithCdp({ headless: true });
    browserClient = await connectBrowserRootCdp(chrome.wsUrl, chrome.onExit);

    // 场景 A：无 <link rel="icon"> 裸页 -> ContentFaviconDriver 精确自主请求 1 次 /favicon.ico (200 image/x-icon)
    await withIsolatedBrowserContext(browserClient, async ({ navigateAndWaitLoad }) => {
      srv.resetHits();
      await navigateAndWaitLoad(`${srv.origin}/__bare_no_link__`);
      const icoHit = await srv.waitForHit("/favicon.ico", 5000);
      await srv.waitForFaviconQuietWindow();
      assert.equal(icoHit.status, 200);
      assert.equal(icoHit.contentType, "image/x-icon");
      assert.equal(srv.countHits("/favicon.ico"), 1, "裸页 /favicon.ico 请求次数须精确为 1");
      assert.equal(srv.countHits("/favicon-shore.svg"), 0);
      assert.equal(srv.countHits("/favicon-forest.svg"), 0);
      assert.equal(srv.countHits("/favicon-midnight.svg"), 0);
    });

    // 场景 B & C：预置 wjh_theme=forest Cookie 打开 SPA 首页 -> 零多余请求；随后页内切换 midnight -> shore 并真实进出 /awards/viewer
    await withIsolatedBrowserContext(browserClient, async ({ send, evalJs, waitForDom, navigateAndWaitLoad }) => {
      srv.resetHits();
      await send("Network.setCookie", {
        name: "wjh_theme",
        value: "forest",
        url: srv.origin,
        path: "/",
      });
      await navigateAndWaitLoad(`${srv.origin}/`);
      const forestHit = await srv.waitForHit("/favicon-forest.svg", 5000);
      await srv.waitForFaviconQuietWindow();

      const initialState = await evalJs(`({
        theme: document.documentElement.dataset.theme,
        favHref: document.getElementById("favicon")?.getAttribute("href"),
        favSizes: document.getElementById("favicon")?.getAttribute("sizes"),
      })`);
      assert.equal(initialState.theme, "forest");
      assert.equal(initialState.favHref, "/favicon-forest.svg");
      assert.equal(initialState.favSizes, "any");
      assert.equal(forestHit.status, 200);
      assert.equal(forestHit.contentType, "image/svg+xml");
      assert.equal(srv.countHits("/favicon-forest.svg"), 1, "首屏 forest SVG 请求须精确为 1 次");
      assert.equal(srv.countHits("/favicon-shore.svg"), 0, "首屏不得误拉默认 shore SVG");
      assert.equal(srv.countHits("/favicon-midnight.svg"), 0);
      assert.equal(srv.countHits("/favicon.ico"), 0, "sizes=any 生效时不得回退请求 /favicon.ico");
      assert.equal(srv.countHits("/assets/Profile.jpg"), 0, "不得请求旧证件照作为图标");

      // 页内点击顶栏切换至 midnight -> shore
      for (const nextTheme of ["midnight", "shore"]) {
        srv.resetHits();
        const switchedTheme = await evalJs(buildThemeSwitchExpression(nextTheme));
        assert.equal(switchedTheme, nextTheme, `顶栏主题切换未生效: ${switchedTheme}`);
        const hit = await srv.waitForHit(`/favicon-${nextTheme}.svg`, 5000);
        await srv.waitForFaviconQuietWindow();
        assert.equal(hit.status, 200);
        assert.equal(hit.contentType, "image/svg+xml");
        assert.equal(srv.countHits(`/favicon-${nextTheme}.svg`), 1, `切至 ${nextTheme} 须精确请求 1 次新 SVG`);
        assert.equal(srv.countHits("/favicon.ico"), 0, `切至 ${nextTheme} 不得请求 /favicon.ico`);
        assert.equal(srv.countHits("/assets/Profile.jpg"), 0);
      }

      // 场景 C 后半：挂载 MutationObserver 监听 <head>，真实点击顶栏「证书画廊」-> 点击第 2 张卡片进入 /awards/viewer?img=1
      // 等待 AnimatePresence (320ms) 退场完成、查看器挂载且原图加载完成 -> ArrowRight 翻至 ?img=2 并等待新图加载 -> Escape 返回 /awards 并等待查看器卸载
      srv.resetHits();
      await evalJs(`(() => {
        window.__favObservedHrefs = [document.getElementById("favicon")?.getAttribute("href") ?? null];
        const obs = new MutationObserver(() => {
          window.__favObservedHrefs.push(document.getElementById("favicon")?.getAttribute("href") ?? null);
        });
        obs.observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ["href"] });
        window.__favObserver = obs;
        const awardsNav = document.querySelector('a[href="/awards"]');
        if (!awardsNav) throw new Error("未找到顶栏 /awards 导航链接");
        awardsNav.click();
      })()`);

      await waitForDom(
        `window.location.pathname === "/awards" && document.querySelectorAll('[data-testid="page-awards"] .waterfall .card').length >= 3`,
        "进入 /awards 且 page-awards 证书卡片列表渲染完成",
      );

      await evalJs(`(() => {
        const cards = document.querySelectorAll('[data-testid="page-awards"] .waterfall .card');
        cards[1].click();
      })()`);

      const img1Ready = await waitForDom(
        `(() => {
          if (window.location.pathname + window.location.search !== "/awards/viewer?img=1") return null;
          const viewer = document.querySelector('[data-testid="page-viewer"] .viewer-screen');
          const origLink = viewer?.querySelector("a.original-link");
          const mainImg = viewer?.querySelector(".viewer img:not(.viewer-preview)");
          if (!viewer || !origLink || !mainImg || !mainImg.complete || mainImg.naturalWidth <= 0) return null;
          return {
            origHref: origLink.getAttribute("href"),
            favHref: document.getElementById("favicon")?.getAttribute("href"),
          };
        })()`,
        "进入 /awards/viewer?img=1 且第 2 张证书展示图加载完成",
      );
      assert.equal(img1Ready.favHref, "/favicon-shore.svg");

      await evalJs(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
      const img2Ready = await waitForDom(
        `(() => {
          if (window.location.pathname + window.location.search !== "/awards/viewer?img=2") return null;
          const viewer = document.querySelector('[data-testid="page-viewer"] .viewer-screen');
          const origLink = viewer?.querySelector("a.original-link");
          const mainImg = viewer?.querySelector(".viewer img:not(.viewer-preview)");
          if (!viewer || !origLink || !mainImg || !mainImg.complete || mainImg.naturalWidth <= 0) return null;
          const nextOrigHref = origLink.getAttribute("href");
          if (!nextOrigHref || nextOrigHref === ${JSON.stringify(img1Ready.origHref)}) return null;
          return {
            origHref: nextOrigHref,
            favHref: document.getElementById("favicon")?.getAttribute("href"),
          };
        })()`,
        "ArrowRight 翻页至 /awards/viewer?img=2 且第 3 张证书展示图加载完成",
      );
      assert.equal(img2Ready.favHref, "/favicon-shore.svg");

      await evalJs(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      const afterExit = await waitForDom(
        `(() => {
          if (window.location.pathname !== "/awards") return null;
          if (document.querySelector('[data-testid="page-viewer"]')) return null;
          window.__favObserver?.disconnect();
          return {
            favHref: document.getElementById("favicon")?.getAttribute("href"),
            observedHrefs: window.__favObservedHrefs,
          };
        })()`,
        "Escape 退出返回 /awards 且查看器完全卸载",
      );
      await srv.waitForFaviconQuietWindow();
      assert.equal(afterExit.favHref, "/favicon-shore.svg");
      assert.ok(
        Array.isArray(afterExit.observedHrefs) &&
          afterExit.observedHrefs.every((h) => h === "/favicon-shore.svg"),
        `查看器生命周期内观测到非预期 #favicon href 突变: ${JSON.stringify(afterExit.observedHrefs)}`,
      );
      assert.equal(srv.countHits("/assets/Profile.jpg"), 0);
      assert.equal(srv.countHits("/favicon.ico"), 0);
    });

    // 场景 D：6 类 Django SSR / 错误 / Admin / TokenSig 爬虫 HTML 页面在各自独立无缓存 BrowserContext 中精确请求对应主题 SVG
    const allThemes = ["shore", "forest", "midnight"];
    for (const [key, pageSpec] of Object.entries(ssrPages)) {
      await withIsolatedBrowserContext(browserClient, async ({ navigateAndWaitLoad }) => {
        srv.resetHits();
        await navigateAndWaitLoad(`${srv.origin}/__ssr/${key}`);
        const targetPath = `/favicon-${pageSpec.expectedTheme}.svg`;
        const hit = await srv.waitForHit(targetPath, 5000);
        await srv.waitForFaviconQuietWindow();
        assert.equal(hit.status, 200);
        assert.equal(hit.contentType, "image/svg+xml");
        assert.equal(srv.countHits(targetPath), 1, `SSR 页面 ${key} 须精确请求 1 次 ${targetPath}`);
        for (const other of allThemes.filter((t) => t !== pageSpec.expectedTheme)) {
          assert.equal(srv.countHits(`/favicon-${other}.svg`), 0, `SSR 页面 ${key} 不得请求其他主题 /favicon-${other}.svg`);
        }
        assert.equal(srv.countHits("/favicon.ico"), 0, `SSR 页面 ${key} 不得回退请求 /favicon.ico`);
        assert.equal(srv.countHits("/assets/Profile.jpg"), 0);
      });
    }

    process.stdout.write(
      `[verify-favicons-browser] PASS: bare(.ico) + SPA(cookie/switch/viewer-e2e) + ${Object.keys(ssrPages).length} SSR surfaces verified in isolated BrowserContexts.\n`,
    );
  } finally {
    if (browserClient) browserClient.close();
    if (chrome) await chrome.cleanup();
    await srv.close();
  }
}

await main();
