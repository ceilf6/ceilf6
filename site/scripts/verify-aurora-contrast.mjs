#!/usr/bin/env node
/**
 * 极光生产着色器（AURORA_FRAG）真实浏览器 WebGL 时间扫描与 Hero 实测样式对比度门禁。
 *
 * 零新增 npm 依赖：仅使用 Node >= 22 标准库（http / child_process / fs / WebSocket）驱动本机 Chrome CDP：
 * 1. 挂载真实构建产物 `site/dist` 的首页 `/`（桌面 1280×800 与窄屏 375×812），读取挂载后 DOM 的真实计算样式
 *    （`body` 主文字色、`.hero-eyebrow`/`.hero-bio` 次要文字色、`.hero-content` 玻璃面板底色与 alpha、`tokens.css` 极光令牌）；
 * 2. 在浏览器真实 WebGL 上编译生产 `AURORA_FRAG`，执行 `t = 0…120s`（步长 `0.5s`，共 241 帧）全时段扫描，
 *    并在扫出的最坏帧时刻对 `1280×800` 与 `375×812` 全分辨率帧缓冲执行 `gl.readPixels`；
 * 3. 对照修改前基线提交（`a24f7626`）在同一 WebGL 采样配置下的固定回归基线（容差 <= 0.03），并校验 `.hero-content`
 *    遮罩合成后的主/次文字对比度全程 >= 4.5（WCAG AA）；
 * 4. 执行三项反向突变自检（调低 `.hero-content` 面板遮罩透明度、压暗 `--text-muted-rgb` 令牌、篡改着色器软映射公式），
 *    确认门禁在样式或着色器退化时必然失败，随后恢复干净页面状态。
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
const PRE_REFACTOR_WEBGL_BASELINE = Object.freeze({
  desktop_1280x800: Object.freeze({
    gridRawMain: 3.256,
    gridRawMuted: 2.258,
    fullRawMain: 3.256,
    fullRawMuted: 2.258,
  }),
  mobile_375x812: Object.freeze({
    gridRawMain: 3.466,
    gridRawMuted: 2.404,
    fullRawMain: 3.475,
    fullRawMuted: 2.41,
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

function extractAuroraFrag(tsxSource) {
  const match = /export const AURORA_FRAG = `([\s\S]*?)`;/.exec(tsxSource);
  if (!match) {
    throw new Error(`无法从 ${AURORA_TSX_PATH} 提取 AURORA_FRAG`);
  }
  return match[1];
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
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      rejectPromise(new Error(`等待 Chrome DevTools WebSocket 超时:\n${stderrBuf}`));
    }, 15000);

    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
      if (match) {
        clearTimeout(timer);
        resolvePromise({
          wsUrl: match[1],
          cleanup: async () => {
            if (proc.exitCode === null) {
              proc.kill("SIGTERM");
              await new Promise((r) => proc.once("exit", r));
            }
            rmSync(userDataDir, { recursive: true, force: true });
          },
        });
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectPromise(new Error(`Chrome 提前退出 (code=${code}):\n${stderrBuf}`));
    });
  });
}

async function connectCdp(browserWsUrl) {
  const connectWs = (url) =>
    new Promise((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(url);
      let nextId = 1;
      const pending = new Map();
      const listeners = new Map();

      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== undefined) {
          const entry = pending.get(msg.id);
          if (!entry) return;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error)})`));
          else entry.resolve(msg.result);
          return;
        }
        if (msg.method && listeners.has(msg.method)) {
          for (const fn of [...listeners.get(msg.method)]) fn(msg.params);
        }
      });
      ws.addEventListener("open", () => {
        resolvePromise({
          send(method, params = {}, sessionId = undefined) {
            return new Promise((res, rej) => {
              const id = nextId++;
              pending.set(id, { resolve: res, reject: rej });
              ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
            });
          },
          onceEvent(method) {
            return new Promise((res) => {
              const set = listeners.get(method) ?? new Set();
              const handler = (params) => {
                set.delete(handler);
                res(params);
              };
              set.add(handler);
              listeners.set(method, set);
            });
          },
          close: () => ws.close(),
        });
      });
      ws.addEventListener("error", (err) => rejectPromise(err));
    });

  const conn = await connectWs(browserWsUrl);
  const { targetInfos } = await conn.send("Target.getTargets");
  const pageTarget = targetInfos.find((t) => t.type === "page");
  if (!pageTarget) throw new Error("未找到 Chrome page target");
  const { sessionId } = await conn.send("Target.attachToTarget", {
    targetId: pageTarget.targetId,
    flatten: true,
  });
  await conn.send("Page.enable", {}, sessionId);
  await conn.send("Runtime.enable", {}, sessionId);
  return {
    send: (method, params = {}) => conn.send(method, params, sessionId),
    onceEvent: conn.onceEvent,
    close: conn.close,
  };
}

/** 在真实浏览器页面内执行：读取实测计算样式 + 编译真实 WebGL 着色器 + t=0…120s 扫描 + 突变自检 */
function buildBrowserProbeExpression(fragSrc) {
  return `(() => {
    const fragSource = ${JSON.stringify(fragSrc)};
    const VERT = "attribute vec2 p; varying vec2 uv; void main(){ uv = p*0.5+0.5; gl_Position = vec4(p,0.,1.); }";

    const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const relLum = ([r, g, b]) => 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
    const crFromLum = (fgLum, bg) => {
      const l2 = relLum(bg);
      return (Math.max(fgLum, l2) + 0.05) / (Math.min(fgLum, l2) + 0.05);
    };

    const parseCssColor = (raw, label) => {
      const m = /^rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([0-9.]+))?\\s*\\)$/i.exec(raw.trim());
      if (!m) throw new Error("无法解析计算颜色 " + label + ": " + raw);
      return {
        rgb: [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255],
        alpha: m[4] === undefined ? 1 : Number(m[4]),
      };
    };

    const parseTriplet = (name) => {
      const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      const parts = raw.split(",").map((s) => Number(s.trim()));
      if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        throw new Error("无效的极光通道令牌 " + name + ": " + raw);
      }
      return [parts[0] / 255, parts[1] / 255, parts[2] / 255];
    };

    const readDomStyles = () => {
      const heroContent = document.querySelector(".hero-content");
      const heroEyebrow = document.querySelector(".hero-eyebrow");
      const heroBio = document.querySelector(".hero-bio");
      if (!heroContent || !heroEyebrow || !heroBio) {
        throw new Error("首页 .hero-content / .hero-eyebrow / .hero-bio 未挂载");
      }
      const bodyFg = parseCssColor(getComputedStyle(document.body).color, "body.color");
      const eyebrowFg = parseCssColor(getComputedStyle(heroEyebrow).color, ".hero-eyebrow.color");
      const bioFg = parseCssColor(getComputedStyle(heroBio).color, ".hero-bio.color");
      const panelBg = parseCssColor(getComputedStyle(heroContent).backgroundColor, ".hero-content.backgroundColor");
      return {
        textMain: bodyFg.rgb,
        eyebrow: eyebrowFg.rgb,
        bio: bioFg.rgb,
        panelScrim: panelBg,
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
      const mainLum = relLum(styles.textMain);
      const mutedLum = Math.min(relLum(styles.eyebrow), relLum(styles.bio));
      const sRgb = styles.panelScrim.rgb;
      const sa = styles.panelScrim.alpha;
      let rawMain = Infinity, rawMuted = Infinity, heroMain = Infinity, heroMuted = Infinity;
      for (let i = 0; i < px.length; i += 4) {
        const bg = [px[i] / 255, px[i + 1] / 255, px[i + 2] / 255];
        const hbg = [
          sRgb[0] * sa + bg[0] * (1 - sa),
          sRgb[1] * sa + bg[1] * (1 - sa),
          sRgb[2] * sa + bg[2] * (1 - sa),
        ];
        rawMain = Math.min(rawMain, crFromLum(mainLum, bg));
        rawMuted = Math.min(rawMuted, crFromLum(mutedLum, bg));
        heroMain = Math.min(heroMain, crFromLum(mainLum, hbg));
        heroMuted = Math.min(heroMuted, crFromLum(mutedLum, hbg));
      }
      return { rawMain, rawMuted, heroMain, heroMuted };
    };

    const styles = readDomStyles();
    const w = window.innerWidth;
    const h = window.innerHeight;
    const gridW = w >= h ? 160 : 94;
    const gridH = w >= h ? 100 : 203;

    const sampler = createWebglSampler(fragSource);
    sampler.setPalette(styles.aurora);

    const gridBuf = new Uint8Array(gridW * gridH * 4);
    let worst = { rawMain: Infinity, rawMuted: Infinity, heroMain: Infinity, heroMuted: Infinity, worstT: 0 };
    for (let step = 0; step <= 240; step += 1) {
      const t = step * 0.5;
      sampler.renderFrame(gridW, gridH, t, gridBuf);
      const cur = evalFrameContrasts(gridBuf, styles);
      if (cur.heroMuted < worst.heroMuted) worst.worstT = t;
      worst.rawMain = Math.min(worst.rawMain, cur.rawMain);
      worst.rawMuted = Math.min(worst.rawMuted, cur.rawMuted);
      worst.heroMain = Math.min(worst.heroMain, cur.heroMain);
      worst.heroMuted = Math.min(worst.heroMuted, cur.heroMuted);
    }

    const fullBuf = new Uint8Array(w * h * 4);
    sampler.renderFrame(w, h, worst.worstT, fullBuf);
    const full = evalFrameContrasts(fullBuf, styles);

    // 反向突变自检 1：把 .hero-content 面板遮罩调浅，确认实测计算样式链路能捕获对比度跌破 4.5
    const heroEl = document.querySelector(".hero-content");
    heroEl.style.backgroundColor = "rgba(11, 18, 38, 0.05)";
    const panelMutated = evalFrameContrasts(gridBuf, readDomStyles());
    heroEl.style.removeProperty("background-color");
    if (!heroEl.getAttribute("style")) heroEl.removeAttribute("style");

    // 反向突变自检 2：把根元素 --text-muted-rgb 压暗，确认令牌继承链路能捕获对比度跌破 4.5
    document.documentElement.style.setProperty("--text-muted-rgb", "90, 100, 120");
    const tokenMutated = evalFrameContrasts(gridBuf, readDomStyles());
    document.documentElement.style.removeProperty("--text-muted-rgb");
    if (!document.documentElement.getAttribute("style")) document.documentElement.removeAttribute("style");

    // 反向突变自检 3：把生产着色器软映射篡改为过曝公式，确认真 WebGL 采样能捕获对比度跌破 4.5
    const mutatedSrc = fragSource.replace("exp(-glow)", "exp(-8.0 * glow)");
    const badSampler = createWebglSampler(mutatedSrc);
    badSampler.setPalette(styles.aurora);
    const badBuf = new Uint8Array(gridW * gridH * 4);
    badSampler.renderFrame(gridW, gridH, worst.worstT, badBuf);
    const shaderMutated = evalFrameContrasts(badBuf, styles);
    badSampler.destroy();

    // 反向突变自检 4：仅把着色器 glow 温和放大 1.25 倍（面板遮罩后仍 >= 4.5，但裸画布偏离固定基线 > 0.03）
    const subtleSrc = fragSource.replace("gl_FragColor =", "glow *= 1.25; gl_FragColor =");
    const subtleSampler = createWebglSampler(subtleSrc);
    subtleSampler.setPalette(styles.aurora);
    const subtleBuf = new Uint8Array(gridW * gridH * 4);
    subtleSampler.renderFrame(gridW, gridH, worst.worstT, subtleBuf);
    const subtleMutated = evalFrameContrasts(subtleBuf, styles);
    subtleSampler.destroy();
    sampler.destroy();

    const round3 = (n) => Number(n.toFixed(3));
    return {
      viewport: { w, h, gridW, gridH },
      worstT: worst.worstT,
      grid: {
        rawMain: round3(worst.rawMain),
        rawMuted: round3(worst.rawMuted),
        heroMain: round3(worst.heroMain),
        heroMuted: round3(worst.heroMuted),
      },
      fullResAtWorstT: {
        rawMain: round3(full.rawMain),
        rawMuted: round3(full.rawMuted),
        heroMain: round3(full.heroMain),
        heroMuted: round3(full.heroMuted),
      },
      mutations: {
        panelAlpha005HeroMuted: round3(panelMutated.heroMuted),
        darkMutedTokenHeroMuted: round3(tokenMutated.heroMuted),
        overexposedShaderHeroMuted: round3(shaderMutated.heroMuted),
        overexposedShaderRawMain: round3(shaderMutated.rawMain),
        glowScale125RawMain: round3(subtleMutated.rawMain),
      },
    };
  })()`;
}

async function main() {
  if (!existsSync(join(DIST_DIR, "index.html"))) {
    throw new Error(`未找到构建产物 ${DIST_DIR}/index.html，请先运行 npm run build`);
  }
  const headless = process.argv.includes("--headless");
  const fragSrc = extractAuroraFrag(readFileSync(AURORA_TSX_PATH, "utf8"));

  const server = await startStaticDistServer(DIST_DIR);
  const chrome = await launchChromeWithCdp({ headless });
  try {
    const cdp = await connectCdp(chrome.wsUrl);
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
      const loadDone = cdp.onceEvent("Page.loadEventFired");
      await cdp.send("Page.navigate", { url: `${server.origin}/` });
      await loadDone;
      // 等待 React 首帧提交与字体/样式就绪
      await cdp.send("Runtime.evaluate", {
        expression: `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
        awaitPromise: true,
      });

      const evalRes = await cdp.send("Runtime.evaluate", {
        expression: buildBrowserProbeExpression(fragSrc),
        returnByValue: true,
      });
      if (evalRes.exceptionDetails) {
        throw new Error(
          `浏览器极光采样执行异常 (${key}): ${JSON.stringify(evalRes.exceptionDetails)}`,
        );
      }
      results[key] = evalRes.result.value;
    }

    cdp.close();

    // 对照固定基线与 WCAG AA 门禁断言
    for (const [key, baseline] of Object.entries(PRE_REFACTOR_WEBGL_BASELINE)) {
      const actual = results[key];
      assert.ok(
        Math.abs(actual.grid.rawMain - baseline.gridRawMain) <= 0.03,
        `${key} grid.rawMain (${actual.grid.rawMain}) 偏离固定基线 (${baseline.gridRawMain}) 超过 0.03`,
      );
      assert.ok(
        Math.abs(actual.grid.rawMuted - baseline.gridRawMuted) <= 0.03,
        `${key} grid.rawMuted (${actual.grid.rawMuted}) 偏离固定基线 (${baseline.gridRawMuted}) 超过 0.03`,
      );
      assert.ok(
        Math.abs(actual.fullResAtWorstT.rawMain - baseline.fullRawMain) <= 0.03,
        `${key} fullRes.rawMain (${actual.fullResAtWorstT.rawMain}) 偏离固定基线 (${baseline.fullRawMain}) 超过 0.03`,
      );
      assert.ok(
        Math.abs(actual.fullResAtWorstT.rawMuted - baseline.fullRawMuted) <= 0.03,
        `${key} fullRes.rawMuted (${actual.fullResAtWorstT.rawMuted}) 偏离固定基线 (${baseline.fullRawMuted}) 超过 0.03`,
      );

      assert.ok(
        actual.grid.heroMain >= 4.5 && actual.fullResAtWorstT.heroMain >= 4.5,
        `${key} Hero 主文字最坏帧对比度未达 WCAG AA 4.5: ${JSON.stringify(actual)}`,
      );
      assert.ok(
        actual.grid.heroMuted >= 4.5 && actual.fullResAtWorstT.heroMuted >= 4.5,
        `${key} Hero 次要文字最坏帧对比度未达 WCAG AA 4.5: ${JSON.stringify(actual)}`,
      );

      // 三项反向突变必须全部跌破 4.5（且着色器过曝必须同时触发基线偏离 > 0.03）
      assert.ok(
        actual.mutations.panelAlpha005HeroMuted < 4.5,
        `${key} 面板遮罩突变自检未触发失败: ${actual.mutations.panelAlpha005HeroMuted}`,
      );
      assert.ok(
        actual.mutations.darkMutedTokenHeroMuted < 4.5,
        `${key} 文字令牌突变自检未触发失败: ${actual.mutations.darkMutedTokenHeroMuted}`,
      );
      assert.ok(
        actual.mutations.overexposedShaderHeroMuted < 4.5 &&
          Math.abs(actual.mutations.overexposedShaderRawMain - baseline.gridRawMain) > 0.5,
        `${key} 着色器过曝突变自检未触发失败: ${JSON.stringify(actual.mutations)}`,
      );
      assert.ok(
        Math.abs(actual.mutations.glowScale125RawMain - baseline.gridRawMain) > 0.03,
        `${key} 着色器温和增益 (glow*=1.25) 突变自检未偏离固定基线: ${JSON.stringify(actual.mutations)}`,
      );
    }

    console.log(JSON.stringify({ ok: true, baseline: "a24f7626", results }, null, 2));
  } finally {
    await chrome.cleanup();
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
