#!/usr/bin/env node
/**
 * 极光生产着色器（AURORA_FRAG）真实浏览器 WebGL 时间扫描与 Hero 实测样式对比度门禁。
 *
 * 零新增 npm 依赖：仅使用 Node >= 22 标准库（http / child_process / fs / WebSocket）驱动本机 Chrome CDP：
 * 1. 挂载真实构建产物 `site/dist` 的首页 `/`（桌面 1280×800 与窄屏 375×812），强制验证生产 `canvas.hero-aurora`
 *    已挂载且未回退到 `.aurora-fallback`；
 * 2. 读取挂载后 DOM 的真实计算样式（含前景 alpha 与祖先链 opacity）：`body` 正文基准色、`.hero-eyebrow`/`.hero-bio`
 *    次要文字色、`.hero-mention` 链接色、`.hero-name` 标题渐变色停点及字号、`.hero-content` 面板底色与 alpha、`tokens.css` 极光令牌；
 * 3. 在浏览器真 WebGL 上编译生产 `AURORA_FRAG`，执行 `t = 0…120s`（步长 `0.5s`，241 帧）扫描与最坏帧全画幅 `gl.readPixels`；
 * 4. 在未舍入原始浮点数上对照 `a24f7626` 固定回归基线（容差 <= 0.03）并校验 WCAG AA（正文/次要文字/链接 >= 4.5，大字号标题 >= 3.0）；
 * 5. 执行反向突变自检（静态兜底退化、面板遮罩变浅、半透明前景文字、暗化文字令牌、着色器过曝与温和增益），仅在输出报告时做小数格式化。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const DIST_DIR = resolve(SITE_DIR, "dist");
const AURORA_TSX_PATH = resolve(SITE_DIR, "src/fx/AuroraCanvas.tsx");

/**
 * 修改前基线提交（origin/main a24f7626，两位小数常量版 AURORA_FRAG）在同一 Chrome WebGL 采样配置下的固定实测结果：
 * - desktop: grid 160×100 (worstT = 38.5s), fullRes 1280×800
 * - mobile:  grid 94×203  (worstT = 39.0s), fullRes 375×812
 */
export const PRE_REFACTOR_WEBGL_BASELINE = Object.freeze({
  desktop_1280x800: Object.freeze({
    gridRawBodyText: 3.2557,
    gridRawSecondary: 2.2579,
    fullRawBodyText: 3.2557,
    fullRawSecondary: 2.2579,
  }),
  mobile_375x812: Object.freeze({
    gridRawBodyText: 3.4659,
    gridRawSecondary: 2.4037,
    fullRawBodyText: 3.4751,
    fullRawSecondary: 2.4101,
  }),
});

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
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance([r, g, b]) {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/** 将可能带透明度的前景色（rgba）合成到背景色上后再计算 WCAG 对比度，避免半透明文字被误判为不透明高对比度。 */
export function contrastWithAlphaFg(fg, bgRgb) {
  const a = Math.max(0, Math.min(1, fg.alpha ?? 1));
  const compositedFg =
    a >= 1
      ? fg.rgb
      : [
          fg.rgb[0] * a + bgRgb[0] * (1 - a),
          fg.rgb[1] * a + bgRgb[1] * (1 - a),
          fg.rgb[2] * a + bgRgb[2] * (1 - a),
        ];
  const l1 = relativeLuminance(compositedFg);
  const l2 = relativeLuminance(bgRgb);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function extractAuroraFrag(tsxSource) {
  const match = /export const AURORA_FRAG = `([\s\S]*?)`;/.exec(tsxSource);
  if (!match) {
    throw new Error(`无法从 ${AURORA_TSX_PATH} 提取 AURORA_FRAG`);
  }
  return match[1];
}

/**
 * 封装带断连拒绝与超时的 CDP WebSocket RPC，防止 Chrome 意外退出或断线时挂起进程。
 * 导出供 `verify-aurora-contrast.test.mjs` 直接用本地 WebSocket 做断连与超时回归测试。
 */
export function createCdpRpc(ws, { defaultTimeoutMs = 20000 } = {}) {
  let nextId = 1;
  let closedReason = null;
  const pending = new Map();
  const listeners = new Map();

  const rejectAllPending = (reason) => {
    if (closedReason) return;
    closedReason = reason instanceof Error ? reason : new Error(String(reason));
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(closedReason);
    }
    pending.clear();
    for (const [, waiters] of listeners) {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.reject(closedReason);
      }
      waiters.clear();
    }
    listeners.clear();
  };

  ws.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch (err) {
      rejectAllPending(new Error(`CDP JSON 解析失败: ${err}`));
      return;
    }
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error)})`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method && listeners.has(msg.method)) {
      const waiters = listeners.get(msg.method);
      for (const w of [...waiters]) {
        waiters.delete(w);
        clearTimeout(w.timer);
        w.resolve(msg.params);
      }
    }
  });

  ws.addEventListener("close", (ev) => {
    rejectAllPending(new Error(`CDP WebSocket 已关闭 (code=${ev?.code ?? "unknown"})`));
  });
  ws.addEventListener("error", () => {
    rejectAllPending(new Error("CDP WebSocket 发生连接错误"));
  });

  return {
    send(method, params = {}, sessionId = undefined, timeoutMs = defaultTimeoutMs) {
      if (closedReason) return Promise.reject(closedReason);
      return new Promise((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP 命令超时 (${timeoutMs}ms): ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve: res, reject: rej, timer });
        try {
          ws.send(
            JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }),
          );
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          rej(err);
        }
      });
    },
    onceEvent(method, timeoutMs = defaultTimeoutMs) {
      if (closedReason) return Promise.reject(closedReason);
      return new Promise((res, rej) => {
        const set = listeners.get(method) ?? new Set();
        const waiter = {
          resolve: res,
          reject: rej,
          timer: setTimeout(() => {
            set.delete(waiter);
            rej(new Error(`等待 CDP 事件超时 (${timeoutMs}ms): ${method}`));
          }, timeoutMs),
        };
        set.add(waiter);
        listeners.set(method, set);
      });
    },
    abort: rejectAllPending,
    close: () => {
      rejectAllPending(new Error("CDP 客户端主动关闭"));
      ws.close();
    },
  };
}

/** 在未舍入原始数值上执行全部基线与 WCAG AA 门禁断言（避免 4.4996 四舍五入为 4.500 误放行）。 */
export function assertContrastReport(results, baselines = PRE_REFACTOR_WEBGL_BASELINE) {
  for (const [key, baseline] of Object.entries(baselines)) {
    const actual = results[key];
    assert.ok(actual, `缺少视口结果: ${key}`);
    assert.equal(actual.liveHeroAuroraMounted, true, `${key} 首页 canvas.hero-aurora 未挂载或触发了静态兜底`);

    assert.ok(
      Math.abs(actual.grid.rawBodyText - baseline.gridRawBodyText) <= 0.03,
      `${key} grid.rawBodyText (${actual.grid.rawBodyText}) 偏离固定基线 (${baseline.gridRawBodyText}) 超过 0.03`,
    );
    assert.ok(
      Math.abs(actual.grid.rawSecondary - baseline.gridRawSecondary) <= 0.03,
      `${key} grid.rawSecondary (${actual.grid.rawSecondary}) 偏离固定基线 (${baseline.gridRawSecondary}) 超过 0.03`,
    );
    assert.ok(
      Math.abs(actual.fullResAtWorstT.rawBodyText - baseline.fullRawBodyText) <= 0.03,
      `${key} fullRes.rawBodyText (${actual.fullResAtWorstT.rawBodyText}) 偏离固定基线 (${baseline.fullRawBodyText}) 超过 0.03`,
    );
    assert.ok(
      Math.abs(actual.fullResAtWorstT.rawSecondary - baseline.fullRawSecondary) <= 0.03,
      `${key} fullRes.rawSecondary (${actual.fullResAtWorstT.rawSecondary}) 偏离固定基线 (${baseline.fullRawSecondary}) 超过 0.03`,
    );

    assert.ok(
      actual.grid.panelBodyText >= 4.5 && actual.fullResAtWorstT.panelBodyText >= 4.5,
      `${key} .hero-content 正文色基准未达 WCAG AA 4.5: ${JSON.stringify(actual)}`,
    );
    assert.ok(
      actual.grid.panelSecondary >= 4.5 && actual.fullResAtWorstT.panelSecondary >= 4.5,
      `${key} .hero-eyebrow/.hero-bio 次要文字对比度未达 WCAG AA 4.5: ${JSON.stringify(actual)}`,
    );
    assert.ok(
      actual.grid.panelMention >= 4.5 && actual.fullResAtWorstT.panelMention >= 4.5,
      `${key} .hero-mention 链接对比度未达 WCAG AA 4.5: ${JSON.stringify(actual)}`,
    );
    assert.ok(
      actual.heroTitleFontSizePx >= 24 &&
        actual.grid.panelHeroTitleGradient >= 3.0 &&
        actual.fullResAtWorstT.panelHeroTitleGradient >= 3.0,
      `${key} .hero-name 大字号渐变标题对比度未达 WCAG AA 大字 3.0: ${JSON.stringify(actual)}`,
    );

    assert.equal(
      actual.mutations.fallbackDetectedAsFailure,
      true,
      `${key} 静态兜底 (.aurora-fallback) 突变自检未触发失败`,
    );
    assert.ok(
      actual.mutations.panelAlpha005Secondary < 4.5,
      `${key} 面板遮罩突变自检未触发失败: ${actual.mutations.panelAlpha005Secondary}`,
    );
    assert.ok(
      actual.mutations.semiTransparentBioSecondary < 4.5,
      `${key} 半透明前景文字突变自检未触发失败: ${actual.mutations.semiTransparentBioSecondary}`,
    );
    assert.ok(
      actual.mutations.darkMutedTokenSecondary < 4.5,
      `${key} 文字令牌突变自检未触发失败: ${actual.mutations.darkMutedTokenSecondary}`,
    );
    assert.ok(
      actual.mutations.overexposedShaderSecondary < 4.5 &&
        Math.abs(actual.mutations.overexposedShaderRawBodyText - baseline.gridRawBodyText) > 0.5,
      `${key} 着色器过曝突变自检未触发失败: ${JSON.stringify(actual.mutations)}`,
    );
    assert.ok(
      Math.abs(actual.mutations.glowScale125RawBodyText - baseline.gridRawBodyText) > 0.03,
      `${key} 着色器温和增益 (glow*=1.25) 突变自检未偏离固定基线: ${JSON.stringify(actual.mutations)}`,
    );
  }
}

function roundDeep(val) {
  if (typeof val === "number") return Number.isInteger(val) ? val : Number(val.toFixed(3));
  if (Array.isArray(val)) return val.map(roundDeep);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = roundDeep(v);
    return out;
  }
  return val;
}

function findChromeBinary() {
  const explicit = (process.env.CHROME_BIN ?? "").trim();
  if (explicit && existsSync(explicit)) return explicit;
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
        ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error("未找到可用的 Chrome/Chromium 可执行文件，可通过 CHROME_BIN 指定路径。");
}

function startStaticDistServer(distDir) {
  const indexHtml = readFileSync(join(distDir, "index.html"));
  const server = createServer((req, res) => {
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    if (urlObj.pathname === "/api/me/") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ user: null, csrfToken: "verify", guestCommentsAllowed: true }));
      return;
    }
    const relPath = normalize(decodeURIComponent(urlObj.pathname)).replace(/^(\.\.(\/|\\|$))+/, "");
    const filePath = join(distDir, relPath);
    if (urlObj.pathname !== "/" && existsSync(filePath)) {
      try {
        const buf = readFileSync(filePath);
        res.writeHead(200, {
          "Content-Type": MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream",
        });
        res.end(buf);
        return;
      } catch {
        // 目录或不可读路径回退 SPA 入口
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

function launchChromeWithCdp({ headless }) {
  const chromeBin = findChromeBinary();
  const userDataDir = mkdtempSync(join(tmpdir(), "aurora-webgl-verify-"));
  const args = [
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--window-size=1280,800",
    ...(headless ? ["--headless=new"] : []),
    "about:blank",
  ];
  const proc = spawn(chromeBin, args, { stdio: ["ignore", "ignore", "pipe"] });

  return new Promise((resolvePromise, rejectPromise) => {
    let stderrBuf = "";
    let settled = false;
    const onExitCallbacks = new Set();
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill("SIGKILL");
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
          onExit: (fn) => onExitCallbacks.add(fn),
          cleanup: async () => {
            onExitCallbacks.clear();
            if (proc.exitCode === null) {
              proc.kill("SIGTERM");
              await new Promise((r) => proc.once("exit", r));
            }
            rmSync(userDataDir, { recursive: true, force: true });
          },
        });
      }
    });
    proc.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        rejectPromise(new Error(`Chrome 提前退出 (code=${code}, signal=${signal}):\n${stderrBuf}`));
      } else {
        for (const fn of [...onExitCallbacks]) {
          fn(new Error(`Chrome 进程在采样期间退出 (code=${code}, signal=${signal})`));
        }
      }
    });
  });
}

async function connectCdp(browserWsUrl, onProcessExit) {
  const rpc = await new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(browserWsUrl);
    const created = createCdpRpc(ws);
    ws.addEventListener("open", () => resolvePromise(created), { once: true });
    ws.addEventListener("error", () => rejectPromise(new Error("无法连接 Chrome CDP WebSocket")), {
      once: true,
    });
  });
  onProcessExit((err) => rpc.abort(err));

  const { targetInfos } = await rpc.send("Target.getTargets");
  const pageTarget = targetInfos.find((t) => t.type === "page");
  if (!pageTarget) throw new Error("未找到 Chrome page target");
  const { sessionId } = await rpc.send("Target.attachToTarget", {
    targetId: pageTarget.targetId,
    flatten: true,
  });
  await rpc.send("Page.enable", {}, sessionId);
  await rpc.send("Runtime.enable", {}, sessionId);
  return {
    send: (method, params = {}, timeoutMs = undefined) => rpc.send(method, params, sessionId, timeoutMs),
    onceEvent: rpc.onceEvent,
    close: rpc.close,
  };
}

function buildBrowserProbeExpression(fragSrc) {
  return `(() => {
    const fragSource = ${JSON.stringify(fragSrc)};
    const VERT = "attribute vec2 p; varying vec2 uv; void main(){ uv = p*0.5+0.5; gl_Position = vec4(p,0.,1.); }";

    const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const relLum = ([r, g, b]) => 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
    const contrastFgOverBg = (fg, bg) => {
      const a = Math.max(0, Math.min(1, fg.alpha));
      const eff = a >= 1 ? fg.rgb : [
        fg.rgb[0] * a + bg[0] * (1 - a),
        fg.rgb[1] * a + bg[1] * (1 - a),
        fg.rgb[2] * a + bg[2] * (1 - a),
      ];
      const l1 = relLum(eff);
      const l2 = relLum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    const parseCssColor = (raw, label) => {
      const m = /^rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([0-9.]+))?\\s*\\)$/i.exec(raw.trim());
      if (!m) throw new Error("无法解析计算颜色 " + label + ": " + raw);
      return {
        rgb: [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255],
        alpha: m[4] === undefined ? 1 : Number(m[4]),
      };
    };

    const effectiveOpacity = (el) => {
      let op = 1;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const v = Number(getComputedStyle(cur).opacity);
        if (Number.isFinite(v)) op *= v;
        if (cur.classList?.contains("hero")) break;
        cur = cur.parentElement;
      }
      return Math.max(0, Math.min(1, op));
    };

    const readElementColor = (el, label) => {
      const parsed = parseCssColor(getComputedStyle(el).color, label);
      return { rgb: parsed.rgb, alpha: parsed.alpha * effectiveOpacity(el) };
    };

    const extractGradientStops = (el, label) => {
      const bgImg = getComputedStyle(el).backgroundImage;
      const op = effectiveOpacity(el);
      const stops = [];
      const re = /rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([0-9.]+))?\\s*\\)/gi;
      let m;
      while ((m = re.exec(bgImg)) !== null) {
        const a = m[4] === undefined ? 1 : Number(m[4]);
        stops.push({
          rgb: [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255],
          alpha: a * op,
        });
      }
      if (stops.length === 0) {
        throw new Error("未能从 " + label + " 提取渐变色停点: " + bgImg);
      }
      return stops;
    };

    const parseTriplet = (name) => {
      const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      const parts = raw.split(",").map((s) => Number(s.trim()));
      if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        throw new Error("无效的极光通道令牌 " + name + ": " + raw);
      }
      return [parts[0] / 255, parts[1] / 255, parts[2] / 255];
    };

    const assertLiveHeroAurora = () => {
      const fallback = document.querySelector(".hero .aurora-fallback, .aurora-fallback.hero-aurora");
      if (fallback) {
        throw new Error("首页极光触发了静态兜底 (.aurora-fallback)");
      }
      const liveCanvas = document.querySelector("canvas.hero-aurora");
      if (!liveCanvas || liveCanvas.width <= 0 || liveCanvas.height <= 0) {
        throw new Error("首页生产 canvas.hero-aurora 未挂载或尺寸为 0");
      }
      return true;
    };

    const readDomStyles = () => {
      assertLiveHeroAurora();
      const heroContent = document.querySelector(".hero-content");
      const heroEyebrow = document.querySelector(".hero-eyebrow");
      const heroName = document.querySelector(".hero-name");
      const heroBio = document.querySelector(".hero-bio");
      const heroMention = document.querySelector(".hero-mention");
      if (!heroContent || !heroEyebrow || !heroName || !heroBio || !heroMention) {
        throw new Error("首页 Hero 关键节点 (.hero-content/.hero-eyebrow/.hero-name/.hero-bio/.hero-mention) 缺失");
      }
      const panelBg = parseCssColor(getComputedStyle(heroContent).backgroundColor, ".hero-content.backgroundColor");
      const panelOp = effectiveOpacity(heroContent);
      return {
        bodyText: readElementColor(document.body, "body.color"),
        eyebrow: readElementColor(heroEyebrow, ".hero-eyebrow.color"),
        bio: readElementColor(heroBio, ".hero-bio.color"),
        mention: readElementColor(heroMention, ".hero-mention.color"),
        titleStops: extractGradientStops(heroName, ".hero-name.backgroundImage"),
        titleFontSizePx: parseFloat(getComputedStyle(heroName).fontSize),
        panelScrim: { rgb: panelBg.rgb, alpha: panelBg.alpha * panelOp },
        aurora: {
          base: parseTriplet("--aurora-base-rgb"),
          a1: parseTriplet("--aurora-1-rgb"),
          a2: parseTriplet("--aurora-2-rgb"),
          a3: parseTriplet("--aurora-3-rgb"),
          a4: parseTriplet("--aurora-4-rgb"),
          sign: 1.0,
        },
      };
    };

    const createWebglSampler = (shaderSrc) => {
      const cv = document.createElement("canvas");
      const gl = cv.getContext("webgl", { preserveDrawingBuffer: true, antialias: false, depth: false });
      if (!gl) throw new Error("浏览器 WebGL 上下文不可用");
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          const info = gl.getShaderInfoLog(s);
          gl.deleteShader(s);
          throw new Error("WebGL shader 编译失败: " + info);
        }
        return s;
      };
      const vs = compile(gl.VERTEX_SHADER, VERT);
      const fs = compile(gl.FRAGMENT_SHADER, shaderSrc);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error("WebGL program 链接失败: " + gl.getProgramInfoLog(prog));
      }
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.useProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, "p");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      const uTime = gl.getUniformLocation(prog, "time");
      const uRes = gl.getUniformLocation(prog, "res");
      const uBase = gl.getUniformLocation(prog, "uBase");
      const uA1 = gl.getUniformLocation(prog, "uA1");
      const uA2 = gl.getUniformLocation(prog, "uA2");
      const uA3 = gl.getUniformLocation(prog, "uA3");
      const uA4 = gl.getUniformLocation(prog, "uA4");
      const uSign = gl.getUniformLocation(prog, "uSign");

      return {
        setPalette(pal) {
          gl.uniform3f(uBase, ...pal.base);
          gl.uniform3f(uA1, ...pal.a1);
          gl.uniform3f(uA2, ...pal.a2);
          gl.uniform3f(uA3, ...pal.a3);
          gl.uniform3f(uA4, ...pal.a4);
          gl.uniform1f(uSign, pal.sign);
        },
        renderFrame(w, h, tSec, outBuf) {
          if (cv.width !== w || cv.height !== h) {
            cv.width = w;
            cv.height = h;
          }
          gl.viewport(0, 0, w, h);
          gl.uniform1f(uTime, tSec);
          gl.uniform2f(uRes, w, h);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
          gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, outBuf);
        },
        destroy() {
          gl.deleteProgram(prog);
          gl.deleteBuffer(buf);
        },
      };
    };

    const evalFrameContrasts = (px, styles) => {
      const sRgb = styles.panelScrim.rgb;
      const sa = styles.panelScrim.alpha;
      let rawBodyText = Infinity;
      let rawSecondary = Infinity;
      let panelBodyText = Infinity;
      let panelSecondary = Infinity;
      let panelMention = Infinity;
      let panelHeroTitleGradient = Infinity;

      for (let i = 0; i < px.length; i += 4) {
        const bg = [px[i] / 255, px[i + 1] / 255, px[i + 2] / 255];
        const hbg = [
          sRgb[0] * sa + bg[0] * (1 - sa),
          sRgb[1] * sa + bg[1] * (1 - sa),
          sRgb[2] * sa + bg[2] * (1 - sa),
        ];
        rawBodyText = Math.min(rawBodyText, contrastFgOverBg(styles.bodyText, bg));
        rawSecondary = Math.min(
          rawSecondary,
          contrastFgOverBg(styles.eyebrow, bg),
          contrastFgOverBg(styles.bio, bg),
        );
        panelBodyText = Math.min(panelBodyText, contrastFgOverBg(styles.bodyText, hbg));
        panelSecondary = Math.min(
          panelSecondary,
          contrastFgOverBg(styles.eyebrow, hbg),
          contrastFgOverBg(styles.bio, hbg),
        );
        panelMention = Math.min(panelMention, contrastFgOverBg(styles.mention, hbg));
        for (const stop of styles.titleStops) {
          panelHeroTitleGradient = Math.min(panelHeroTitleGradient, contrastFgOverBg(stop, hbg));
        }
      }
      return {
        rawBodyText,
        rawSecondary,
        panelBodyText,
        panelSecondary,
        panelMention,
        panelHeroTitleGradient,
      };
    };

    const styles = readDomStyles();
    const w = window.innerWidth;
    const h = window.innerHeight;
    const gridW = w >= h ? 160 : 94;
    const gridH = w >= h ? 100 : 203;

    const sampler = createWebglSampler(fragSource);
    sampler.setPalette(styles.aurora);

    const gridBuf = new Uint8Array(gridW * gridH * 4);
    const worst = {
      rawBodyText: Infinity,
      rawSecondary: Infinity,
      panelBodyText: Infinity,
      panelSecondary: Infinity,
      panelMention: Infinity,
      panelHeroTitleGradient: Infinity,
      worstT: 0,
    };

    for (let step = 0; step <= 240; step += 1) {
      const t = step * 0.5;
      sampler.renderFrame(gridW, gridH, t, gridBuf);
      const cur = evalFrameContrasts(gridBuf, styles);
      if (cur.panelSecondary < worst.panelSecondary) worst.worstT = t;
      worst.rawBodyText = Math.min(worst.rawBodyText, cur.rawBodyText);
      worst.rawSecondary = Math.min(worst.rawSecondary, cur.rawSecondary);
      worst.panelBodyText = Math.min(worst.panelBodyText, cur.panelBodyText);
      worst.panelSecondary = Math.min(worst.panelSecondary, cur.panelSecondary);
      worst.panelMention = Math.min(worst.panelMention, cur.panelMention);
      worst.panelHeroTitleGradient = Math.min(worst.panelHeroTitleGradient, cur.panelHeroTitleGradient);
    }

    // 固定最坏帧重新渲染进 gridBuf 供突变对照使用
    sampler.renderFrame(gridW, gridH, worst.worstT, gridBuf);

    const fullBuf = new Uint8Array(w * h * 4);
    sampler.renderFrame(w, h, worst.worstT, fullBuf);
    const full = evalFrameContrasts(fullBuf, styles);

    // 反向突变自检 0：模拟首页极光降级为 .aurora-fallback，确认 assertLiveHeroAurora 立即拒绝
    let fallbackDetectedAsFailure = false;
    const fakeFallback = document.createElement("div");
    fakeFallback.className = "hero-aurora aurora-fallback";
    document.querySelector(".hero-bg").appendChild(fakeFallback);
    try {
      readDomStyles();
    } catch {
      fallbackDetectedAsFailure = true;
    } finally {
      fakeFallback.remove();
    }

    // 反向突变自检 1：把 .hero-content 面板遮罩调浅
    const heroEl = document.querySelector(".hero-content");
    heroEl.style.backgroundColor = "rgba(11, 18, 38, 0.05)";
    const panelMutated = evalFrameContrasts(gridBuf, readDomStyles());
    heroEl.style.removeProperty("background-color");
    if (!heroEl.getAttribute("style")) heroEl.removeAttribute("style");

    // 反向突变自检 2：保持 RGB 不变，仅把 .hero-bio 文字改为半透明 rgba(..., 0.2)
    const bioEl = document.querySelector(".hero-bio");
    bioEl.style.color = "rgba(194, 210, 234, 0.2)";
    const semiTransparentMutated = evalFrameContrasts(gridBuf, readDomStyles());
    bioEl.style.removeProperty("color");
    if (!bioEl.getAttribute("style")) bioEl.removeAttribute("style");

    // 反向突变自检 3：把根元素 --text-muted-rgb 压暗
    document.documentElement.style.setProperty("--text-muted-rgb", "90, 100, 120");
    const tokenMutated = evalFrameContrasts(gridBuf, readDomStyles());
    document.documentElement.style.removeProperty("--text-muted-rgb");
    if (!document.documentElement.getAttribute("style")) document.documentElement.removeAttribute("style");

    // 反向突变自检 4：着色器过曝突变
    const mutatedSrc = fragSource.replace("exp(-glow)", "exp(-8.0 * glow)");
    const badSampler = createWebglSampler(mutatedSrc);
    badSampler.setPalette(styles.aurora);
    const badBuf = new Uint8Array(gridW * gridH * 4);
    badSampler.renderFrame(gridW, gridH, worst.worstT, badBuf);
    const shaderMutated = evalFrameContrasts(badBuf, styles);
    badSampler.destroy();

    // 反向突变自检 5：着色器温和增益 (glow *= 1.25) 突变
    const subtleSrc = fragSource.replace("gl_FragColor =", "glow *= 1.25; gl_FragColor =");
    const subtleSampler = createWebglSampler(subtleSrc);
    subtleSampler.setPalette(styles.aurora);
    const subtleBuf = new Uint8Array(gridW * gridH * 4);
    subtleSampler.renderFrame(gridW, gridH, worst.worstT, subtleBuf);
    const subtleMutated = evalFrameContrasts(subtleBuf, styles);
    subtleSampler.destroy();
    sampler.destroy();

    return {
      viewport: { w, h, gridW, gridH },
      liveHeroAuroraMounted: true,
      heroTitleFontSizePx: styles.titleFontSizePx,
      worstT: worst.worstT,
      grid: {
        rawBodyText: worst.rawBodyText,
        rawSecondary: worst.rawSecondary,
        panelBodyText: worst.panelBodyText,
        panelSecondary: worst.panelSecondary,
        panelMention: worst.panelMention,
        panelHeroTitleGradient: worst.panelHeroTitleGradient,
      },
      fullResAtWorstT: full,
      mutations: {
        fallbackDetectedAsFailure,
        panelAlpha005Secondary: panelMutated.panelSecondary,
        semiTransparentBioSecondary: semiTransparentMutated.panelSecondary,
        darkMutedTokenSecondary: tokenMutated.panelSecondary,
        overexposedShaderSecondary: shaderMutated.panelSecondary,
        overexposedShaderRawBodyText: shaderMutated.rawBodyText,
        glowScale125RawBodyText: subtleMutated.rawBodyText,
      },
    };
  })()`;
}

export async function runAuroraContrastVerification({ headless = false } = {}) {
  if (!existsSync(join(DIST_DIR, "index.html"))) {
    throw new Error(`未找到构建产物 ${DIST_DIR}/index.html，请先运行 npm run build`);
  }
  const fragSrc = extractAuroraFrag(readFileSync(AURORA_TSX_PATH, "utf8"));

  const server = await startStaticDistServer(DIST_DIR);
  let chrome;
  try {
    chrome = await launchChromeWithCdp({ headless });
    const cdp = await connectCdp(chrome.wsUrl, chrome.onExit);
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: 'sessionStorage.setItem("wjh-splash-seen", "1");',
    });

    const results = {};
    for (const [key, vp] of [
      ["desktop_1280x800", { width: 1280, height: 800, mobile: false }],
      ["mobile_375x812", { width: 375, height: 812, mobile: true }],
    ]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.mobile,
      });
      const loadDone = cdp.onceEvent("Page.loadEventFired", 15000);
      await cdp.send("Page.navigate", { url: `${server.origin}/` }, 15000);
      await loadDone;
      await cdp.send(
        "Runtime.evaluate",
        {
          expression: `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
          awaitPromise: true,
        },
        10000,
      );

      const evalRes = await cdp.send(
        "Runtime.evaluate",
        {
          expression: buildBrowserProbeExpression(fragSrc),
          returnByValue: true,
        },
        30000,
      );
      if (evalRes.exceptionDetails) {
        throw new Error(
          `浏览器极光采样执行异常 (${key}): ${JSON.stringify(evalRes.exceptionDetails)}`,
        );
      }
      results[key] = evalRes.result.value;
    }

    cdp.close();
    assertContrastReport(results);
    return { ok: true, baseline: "a24f7626", results: roundDeep(results) };
  } finally {
    if (chrome) await chrome.cleanup();
    await server.close();
  }
}

const isDirectCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectCli) {
  runAuroraContrastVerification({ headless: process.argv.includes("--headless") })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
