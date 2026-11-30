#!/usr/bin/env node
/**
 * 极光生产画布（dist 中挂载的 canvas.hero-aurora）真实浏览器 WebGL 时间扫描与 Hero 实测样式对比度门禁。
 *
 * 零新增 npm 依赖：仅使用 Node >= 22 标准库（http / child_process / fs / WebSocket）驱动本机 Chrome CDP：
 * 1. 在文档加载前挂钩 WebGL 上下文，直接捕获构建产物 `site/dist` 中生产 `<AuroraCanvas className="hero-aurora" />`
 *    实际编译的片元着色器与实际上传的 `uBase` / `uA1..uA4` / `uSign` uniform（拒绝旧构建产物或错误 uniform 接线蒙混过关）；
 * 2. 直接驱动生产 `canvas.hero-aurora` 的 WebGL 上下文执行 `t = 0…120s`（步长 `0.5s`，241 帧）扫描与最坏帧全分辨率 `gl.readPixels`；
 * 3. 读取挂载后 DOM 的真实计算样式（含前景 alpha 与祖先链 opacity）：`body` 正文基准色、`.hero-eyebrow`/`.hero-bio`
 *    次要文字色、`.hero-mention` 链接色、`.hero-name` 标题线性渐变停点及字号、`.hero-content` 面板遮罩；
 * 4. 浏览器与 Node 单测共用同一份 `contrastWithAlphaFg` 实现，在未舍入原始浮点数上校验 `a24f7626` 固定回归基线与 WCAG AA；
 * 5. 子进程启动即绑定唯一 `exitPromise` 并同时检查 `exitCode` 与 `signalCode`，确保信号终止或断连时立即退出并释放临时目录与端口。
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

/** 将可能带透明度的前景色（rgba）合成到背景色上后再计算 WCAG 对比度（同时注入浏览器探针执行，保证单一实现源）。 */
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

/**
 * 统一管理子进程生命周期：启动时立即注册唯一 `exitPromise`，清理时同时检查 `exitCode` 与 `signalCode`，
 * 避免进程已被 SIGKILL 等信号终止（exitCode 仍为 null、signalCode 非空）时二次等待永不到来的 `exit` 事件。
 */
export function trackChildProcessLifecycle(proc, onUnexpectedExit) {
  let cleanedUp = false;
  const exitPromise = new Promise((resolveExit) => {
    proc.once("exit", (code, signal) => {
      resolveExit({ code, signal });
      if (!cleanedUp && typeof onUnexpectedExit === "function") {
        onUnexpectedExit(new Error(`子进程已退出 (code=${code}, signal=${signal})`));
      }
    });
  });

  return {
    exitPromise,
    async terminate() {
      cleanedUp = true;
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
      }
      await exitPromise;
    },
  };
}

/** 封装带断连拒绝与超时的 CDP WebSocket RPC。 */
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

/** 校验生产画布实际捕获到的 uniform 与页面计算出的 CSS 令牌严格一致（拦截旧 dist 或错误 uniform 映射）。 */
export function assertProductionUniformWiring(capturedUniforms, expectedAurora) {
  assert.ok(capturedUniforms && typeof capturedUniforms === "object", "未捕获到生产极光 uniform");
  for (const [uName, expectedVec] of [
    ["uBase", expectedAurora.base],
    ["uA1", expectedAurora.a1],
    ["uA2", expectedAurora.a2],
    ["uA3", expectedAurora.a3],
    ["uA4", expectedAurora.a4],
  ]) {
    const actualVec = capturedUniforms[uName];
    assert.ok(
      Array.isArray(actualVec) && actualVec.length === 3,
      `构建产物未向生产画布上传 3 分量 ${uName}（可能为过期 dist）: ${JSON.stringify(actualVec)}`,
    );
    for (let i = 0; i < 3; i += 1) {
      assert.ok(
        Math.abs(actualVec[i] - expectedVec[i]) <= 1e-5,
        `生产画布 ${uName}[${i}] (${actualVec[i]}) 与 CSS 令牌期望值 (${expectedVec[i]}) 不一致`,
      );
    }
  }
  const actualSign = capturedUniforms.uSign;
  assert.ok(
    Array.isArray(actualSign) && actualSign.length === 1 && actualSign[0] === expectedAurora.sign,
    `生产画布 uSign (${JSON.stringify(actualSign)}) 与期望值 (${expectedAurora.sign}) 不一致`,
  );
}

/** 在未舍入原始数值上执行全部生产接线、基线与 WCAG AA 门禁断言。 */
export function assertContrastReport(results, baselines = PRE_REFACTOR_WEBGL_BASELINE) {
  for (const [key, baseline] of Object.entries(baselines)) {
    const actual = results[key];
    assert.ok(actual, `缺少视口结果: ${key}`);
    assert.equal(
      actual.liveHeroAuroraMounted,
      true,
      `${key} 首页 canvas.hero-aurora 未挂载或触发了静态兜底`,
    );
    assertProductionUniformWiring(actual.productionUniforms, actual.expectedAuroraFromCss);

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
      actual.mutations.wrongUniformWiringRawBodyText < 2.0,
      `${key} 生产画布 uniform 误写突变自检未改变采样结果: ${actual.mutations.wrongUniformWiringRawBodyText}`,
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
            rmSync(userDataDir, { recursive: true, force: true });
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

/** 在文档脚本执行前挂钩 HTMLCanvasElement.prototype.getContext，记录生产画布实际编译的程序和上传的 uniform。 */
const PRELOAD_WEBGL_HOOK_SCRIPT = `(() => {
  sessionStorage.setItem("wjh-splash-seen", "1");
  const records = new WeakMap();
  window.__auroraGlRecords = records;
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type === "webgl" || type === "experimental-webgl") {
      const gl = origGetContext.call(this, type, Object.assign({}, attrs || {}, {
        preserveDrawingBuffer: true,
        antialias: false,
      }));
      if (!gl || records.has(this)) return gl;
      const rec = {
        gl,
        fragSource: null,
        locToName: new Map(),
        nameToLoc: new Map(),
        uniformValues: {},
      };
      const origShaderSource = gl.shaderSource.bind(gl);
      gl.shaderSource = (shader, src) => {
        if (typeof src === "string" && src.includes("gl_FragColor")) rec.fragSource = src;
        return origShaderSource(shader, src);
      };
      const origGetUniformLocation = gl.getUniformLocation.bind(gl);
      gl.getUniformLocation = (prog, name) => {
        const loc = origGetUniformLocation(prog, name);
        if (loc) {
          rec.locToName.set(loc, name);
          rec.nameToLoc.set(name, loc);
        }
        return loc;
      };
      for (const fn of ["uniform1f", "uniform2f", "uniform3f"]) {
        const orig = gl[fn].bind(gl);
        gl[fn] = (loc, ...vals) => {
          const name = rec.locToName.get(loc);
          if (name) rec.uniformValues[name] = vals;
          return orig(loc, ...vals);
        };
      }
      records.set(this, rec);
      return gl;
    }
    return origGetContext.call(this, type, attrs);
  };
})();`;

/** 直接把 Node 模块已测试的 3 个色彩数学函数注入页面执行，杜绝双份实现漂移。 */
function buildBrowserProbeExpression() {
  return `(() => {
    const srgbToLinear = ${srgbToLinear.toString()};
    const relativeLuminance = ${relativeLuminance.toString()};
    const contrastWithAlphaFg = ${contrastWithAlphaFg.toString()};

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

    const getLiveHeroCanvasAndRecord = () => {
      const fallback = document.querySelector(".hero .aurora-fallback, .aurora-fallback.hero-aurora");
      if (fallback) {
        throw new Error("首页极光触发了静态兜底 (.aurora-fallback)");
      }
      const liveCanvas = document.querySelector("canvas.hero-aurora");
      if (!liveCanvas || liveCanvas.width <= 0 || liveCanvas.height <= 0) {
        throw new Error("首页生产 canvas.hero-aurora 未挂载或尺寸为 0");
      }
      const rec = window.__auroraGlRecords?.get(liveCanvas);
      if (!rec || !rec.gl || !rec.fragSource) {
        throw new Error("未捕获到生产 canvas.hero-aurora 的 WebGL 上下文与着色器");
      }
      return { liveCanvas, rec };
    };

    const readDomStyles = () => {
      getLiveHeroCanvasAndRecord();
      const heroContent = document.querySelector(".hero-content");
      const heroEyebrow = document.querySelector(".hero-eyebrow");
      const heroName = document.querySelector(".hero-name");
      const heroBio = document.querySelector(".hero-bio");
      const heroMention = document.querySelector(".hero-mention");
      if (!heroContent || !heroEyebrow || !heroName || !heroBio || !heroMention) {
        throw new Error("首页 Hero 关键节点缺失");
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
        expectedAuroraFromCss: {
          base: parseTriplet("--aurora-base-rgb"),
          a1: parseTriplet("--aurora-1-rgb"),
          a2: parseTriplet("--aurora-2-rgb"),
          a3: parseTriplet("--aurora-3-rgb"),
          a4: parseTriplet("--aurora-4-rgb"),
          sign: document.documentElement.dataset.theme === "shore" ? -1.0 : 1.0,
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
        rawBodyText = Math.min(rawBodyText, contrastWithAlphaFg(styles.bodyText, bg));
        rawSecondary = Math.min(
          rawSecondary,
          contrastWithAlphaFg(styles.eyebrow, bg),
          contrastWithAlphaFg(styles.bio, bg),
        );
        panelBodyText = Math.min(panelBodyText, contrastWithAlphaFg(styles.bodyText, hbg));
        panelSecondary = Math.min(
          panelSecondary,
          contrastWithAlphaFg(styles.eyebrow, hbg),
          contrastWithAlphaFg(styles.bio, hbg),
        );
        panelMention = Math.min(panelMention, contrastWithAlphaFg(styles.mention, hbg));
        for (const stop of styles.titleStops) {
          panelHeroTitleGradient = Math.min(panelHeroTitleGradient, contrastWithAlphaFg(stop, hbg));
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

    const { liveCanvas, rec } = getLiveHeroCanvasAndRecord();
    // 拷贝挂载时生产代码实际上传的初始颜色/符号 uniform 快照（避免扫描循环改动 time/res 冲掉其余校验）
    const productionUniforms = JSON.parse(JSON.stringify(rec.uniformValues));
    const styles = readDomStyles();

    const gl = rec.gl;
    const uTime = rec.nameToLoc.get("time");
    const uRes = rec.nameToLoc.get("res");
    if (!uTime || !uRes) {
      throw new Error("生产画布缺少 time / res uniform");
    }

    const origW = liveCanvas.width;
    const origH = liveCanvas.height;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const gridW = w >= h ? 160 : 94;
    const gridH = w >= h ? 100 : 203;

    // 直接在生产 canvas.hero-aurora 自身的 WebGL 上下文与已绑定的生产着色器/颜色 uniform 上采样！
    const renderProductionFrame = (fw, fh, tSec, outBuf) => {
      if (liveCanvas.width !== fw || liveCanvas.height !== fh) {
        liveCanvas.width = fw;
        liveCanvas.height = fh;
      }
      gl.viewport(0, 0, fw, fh);
      gl.uniform1f(uTime, tSec);
      gl.uniform2f(uRes, fw, fh);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, fw, fh, gl.RGBA, gl.UNSIGNED_BYTE, outBuf);
    };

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
      renderProductionFrame(gridW, gridH, t, gridBuf);
      const cur = evalFrameContrasts(gridBuf, styles);
      if (cur.panelSecondary < worst.panelSecondary) worst.worstT = t;
      worst.rawBodyText = Math.min(worst.rawBodyText, cur.rawBodyText);
      worst.rawSecondary = Math.min(worst.rawSecondary, cur.rawSecondary);
      worst.panelBodyText = Math.min(worst.panelBodyText, cur.panelBodyText);
      worst.panelSecondary = Math.min(worst.panelSecondary, cur.panelSecondary);
      worst.panelMention = Math.min(worst.panelMention, cur.panelMention);
      worst.panelHeroTitleGradient = Math.min(worst.panelHeroTitleGradient, cur.panelHeroTitleGradient);
    }

    renderProductionFrame(gridW, gridH, worst.worstT, gridBuf);

    const fullBuf = new Uint8Array(w * h * 4);
    renderProductionFrame(w, h, worst.worstT, fullBuf);
    const full = evalFrameContrasts(fullBuf, styles);

    // 反向突变自检 0：模拟首页极光降级为 .aurora-fallback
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

    // 反向突变自检 2：保持 RGB 不变，仅把 .hero-bio 改为半透明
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

    // 反向突变自检 4：直接在生产画布上覆写错误的 uBase uniform 并重绘，证明采样结果直接受生产 WebGL 状态支配
    const uBaseLoc = rec.nameToLoc.get("uBase");
    const badUniformBuf = new Uint8Array(gridW * gridH * 4);
    gl.uniform3f(uBaseLoc, 0.92, 0.92, 0.92);
    renderProductionFrame(gridW, gridH, worst.worstT, badUniformBuf);
    const wrongUniformMutated = evalFrameContrasts(badUniformBuf, styles);
    // 恢复生产画布原状态与尺寸
    gl.uniform3f(uBaseLoc, ...productionUniforms.uBase);
    liveCanvas.width = origW;
    liveCanvas.height = origH;

    return {
      viewport: { w, h, gridW, gridH },
      liveHeroAuroraMounted: true,
      productionUniforms,
      expectedAuroraFromCss: styles.expectedAuroraFromCss,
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
        wrongUniformWiringRawBodyText: wrongUniformMutated.rawBodyText,
      },
    };
  })()`;
}

/** 非默认主题的极光 uSign 期望值：森林加色（1），海滩减色（-1） */
export const THEME_EXPECTED_AURORA_SIGN = Object.freeze({ forest: 1, shore: -1 });
export const DEFAULT_SWITCH_THEMES = Object.freeze(["forest", "shore"]);

/**
 * 生成在页面内点击主题选项的表达式。按稳定的 data-theme-id 查询，不依赖展示名；
 * 等待颜色过渡后返回 <html> 上实际生效的 data-theme，供 Node 端核对。
 */
export function buildThemeSwitchExpression(themeId) {
  const id = JSON.stringify(String(themeId));
  return `(() => {
    const trigger = document.querySelector('button[aria-label="切换主题"]');
    if (!trigger) throw new Error("未找到顶栏切换主题按钮");
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
    const opt = document.querySelector('[role="radio"][data-theme-id="' + CSS.escape(${id}) + '"]');
    if (!opt) throw new Error("未找到主题选项: " + ${id});
    opt.click();
    return new Promise((r) =>
      setTimeout(
        () => requestAnimationFrame(() => requestAnimationFrame(() => r(document.documentElement.dataset.theme ?? null))),
        260,
      ),
    );
  })()`;
}

/**
 * 解析 --themes=a,b。省略参数时返回 undefined，沿用默认的 forest/shore；
 * 显式传入空列表会让切换与采样循环执行零次却报告通过，因此直接报参数错误。
 */
export function parseThemesArg(argv) {
  const arg = argv.find((a) => a.startsWith("--themes="));
  if (arg === undefined) return undefined;
  const themes = arg
    .slice("--themes=".length)
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (themes.length === 0) {
    throw new Error("--themes= 不能为空：省略该参数即使用默认主题 forest,shore");
  }
  return themes;
}

/** 切换求值抛错或实际主题与目标不符时立即失败，绝不在旧主题上继续采样 */
export function assertThemeSwitched(evalRes, themeId, label = "") {
  const where = label ? `${label} / ${themeId}` : themeId;
  if (!evalRes || evalRes.exceptionDetails) {
    throw new Error(
      `主题切换执行异常 (${where}): ${JSON.stringify(evalRes?.exceptionDetails ?? evalRes)}`,
    );
  }
  const actual = evalRes.result?.value;
  if (actual !== themeId) {
    throw new Error(`主题切换未生效 (${where}): 期望 ${themeId}，实际 ${JSON.stringify(actual)}`);
  }
}

export async function runAuroraContrastVerification({
  distDir = DIST_DIR,
  headless = false,
  themes = DEFAULT_SWITCH_THEMES,
} = {}) {
  if (!Array.isArray(themes) || themes.length === 0) {
    throw new Error("themes 至少包含一个待切换的主题，否则非默认主题不会被采样");
  }
  if (!existsSync(join(distDir, "index.html"))) {
    throw new Error(`未找到构建产物 ${distDir}/index.html，请先运行 npm run build`);
  }

  const server = await startStaticDistServer(distDir);
  let chrome;
  try {
    chrome = await launchChromeWithCdp({ headless });
    const cdp = await connectCdp(chrome.wsUrl, chrome.onExit);
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: PRELOAD_WEBGL_HOOK_SCRIPT,
    });

    const results = {};
    const themeResults = {};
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
      // 确保每个视口起始回到默认 midnight，先校验 a24f7626 固定基线与突变门禁，再在同一个页面原地切换扫描 forest 与 shore
      await cdp.send("Network.enable");
      await cdp.send("Network.clearBrowserCookies");
      const loadDone = cdp.onceEvent("Page.loadEventFired", 15000);
      await cdp.send("Page.navigate", { url: `${server.origin}/` }, 15000);
      await loadDone;
      await cdp.send("Runtime.evaluate", {
        expression: `window.localStorage.removeItem("wjh-theme"); document.cookie = "wjh_theme=midnight;path=/";`,
      });
      const reloadDone = cdp.onceEvent("Page.loadEventFired", 15000);
      await cdp.send("Page.reload", {}, 15000);
      await reloadDone;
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
          expression: buildBrowserProbeExpression(),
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
      themeResults[key] = { midnight: evalRes.result.value };

      for (const themeId of themes) {
        const expectedSign = THEME_EXPECTED_AURORA_SIGN[themeId];
        const switchEval = await cdp.send(
          "Runtime.evaluate",
          {
            expression: buildThemeSwitchExpression(themeId),
            awaitPromise: true,
            returnByValue: true,
          },
          10000,
        );
        assertThemeSwitched(switchEval, themeId, key);
        const themeEval = await cdp.send(
          "Runtime.evaluate",
          {
            expression: buildBrowserProbeExpression(),
            returnByValue: true,
          },
          30000,
        );
        if (themeEval.exceptionDetails) {
          throw new Error(
            `浏览器极光采样执行异常 (${key} / ${themeId}): ${JSON.stringify(themeEval.exceptionDetails)}`,
          );
        }
        const tv = themeEval.result.value;
        assert.equal(tv.expectedAuroraFromCss.sign, expectedSign);
        assertProductionUniformWiring(tv.productionUniforms, tv.expectedAuroraFromCss);
        assert.ok(
          tv.grid.panelBodyText >= 4.5 && tv.fullResAtWorstT.panelBodyText >= 4.5,
          `${key}/${themeId} .hero-content 正文色对比度未达 4.5: ${JSON.stringify(tv)}`,
        );
        assert.ok(
          tv.grid.panelSecondary >= 4.5 && tv.fullResAtWorstT.panelSecondary >= 4.5,
          `${key}/${themeId} .hero-eyebrow/.hero-bio 次要文字对比度未达 4.5: ${JSON.stringify(tv)}`,
        );
        if (themeId === "shore") {
          // 浅色主题额外强制校验无遮罩裸极光上的正文与次级文字（覆盖透明顶栏 .site-header-nav-link 等非面板文字）
          assert.ok(
            tv.grid.rawBodyText >= 4.5 &&
              tv.fullResAtWorstT.rawBodyText >= 4.5 &&
              tv.grid.rawSecondary >= 4.5 &&
              tv.fullResAtWorstT.rawSecondary >= 4.5,
            `${key}/shore 无遮罩裸极光文字对比度未达 4.5: ${JSON.stringify(tv)}`,
          );
        }
        assert.ok(
          tv.grid.panelMention >= 4.5 && tv.fullResAtWorstT.panelMention >= 4.5,
          `${key}/${themeId} .hero-mention 链接对比度未达 4.5: ${JSON.stringify(tv)}`,
        );
        assert.ok(
          tv.heroTitleFontSizePx >= 24 &&
            tv.grid.panelHeroTitleGradient >= 3.0 &&
            tv.fullResAtWorstT.panelHeroTitleGradient >= 3.0,
          `${key}/${themeId} .hero-name 大字号渐变标题对比度未达 3.0: ${JSON.stringify(tv)}`,
        );
        themeResults[key][themeId] = tv;
      }
    }

    cdp.close();
    assertContrastReport(results);
    return {
      ok: true,
      baseline: "a24f7626",
      results: roundDeep(results),
      themeResults: roundDeep(themeResults),
    };
  } finally {
    if (chrome) await chrome.cleanup();
    await server.close();
  }
}

const isDirectCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectCli) {
  let themes;
  try {
    themes = parseThemesArg(process.argv);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  runAuroraContrastVerification({
    headless: process.argv.includes("--headless"),
    ...(themes ? { themes } : {}),
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
