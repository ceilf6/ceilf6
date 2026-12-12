#!/usr/bin/env node
/**
 * 从默认海滩矢量图标 `site/public/favicon-shore.svg` 可复现生成多尺寸 `site/public/favicon.ico`（16x16 + 32x32 8-bit RGBA PNG 帧）。
 *
 * 每一帧内嵌标准 PNG `tEXt` 元数据块（`favicon-source-sha256\0<hex>`），使 `favicon-assets.test.mjs` 与
 * `node site/scripts/build-favicon-ico.mjs --check` 无需外部渲染二进制即可在 CI 上确定性拦截源 SVG 与 `.ico` 失配。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCdpRpc, findChromeBinary, launchChromeWithCdp } from "./verify-aurora-contrast.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const PUBLIC_DIR = resolve(SITE_DIR, "public");
const DEFAULT_SRC_SVG = resolve(PUBLIC_DIR, "favicon-shore.svg");
const DEFAULT_OUT_ICO = resolve(PUBLIC_DIR, "favicon.ico");
const ICO_SIZES = [16, 32];
export const SOURCE_HASH_TEXT_KEYWORD = "favicon-source-sha256";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function computeSvgSourceSha256(svgContent) {
  const normalized = String(svgContent).replace(/\r\n/g, "\n").trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function injectPngTextChunk(pngBuf, keyword, textValue) {
  assert.ok(pngBuf.length > 33 && pngBuf.subarray(0, 8).equals(PNG_SIG), "无效 PNG 签名");
  const payload = Buffer.concat([
    Buffer.from(keyword, "latin1"),
    Buffer.from([0]),
    Buffer.from(textValue, "latin1"),
  ]);
  const typeBuf = Buffer.from("tEXt", "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, payload])), 0);
  const textChunk = Buffer.concat([lenBuf, typeBuf, payload, crcBuf]);

  let offset = 8;
  const beforeIend = [pngBuf.subarray(0, 8)];
  let iendChunk = null;
  while (offset < pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkEnd = offset + 12 + len;
    const rawChunk = pngBuf.subarray(offset, chunkEnd);
    if (type === "IEND") {
      iendChunk = rawChunk;
      break;
    }
    if (type === "tEXt") {
      const data = pngBuf.subarray(offset + 8, offset + 8 + len);
      const nul = data.indexOf(0);
      const existingKey = nul >= 0 ? data.subarray(0, nul).toString("latin1") : "";
      if (existingKey === keyword) {
        offset = chunkEnd;
        continue;
      }
    }
    beforeIend.push(rawChunk);
    offset = chunkEnd;
  }
  assert.ok(iendChunk, "PNG 缺少 IEND chunk");
  return Buffer.concat([...beforeIend, textChunk, iendChunk]);
}

export function readPngTextChunks(pngBuf) {
  assert.ok(pngBuf.length > 33 && pngBuf.subarray(0, 8).equals(PNG_SIG), "无效 PNG 签名");
  const out = {};
  let offset = 8;
  while (offset + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > pngBuf.length) break;
    if (type === "tEXt") {
      const data = pngBuf.subarray(dataStart, dataEnd);
      const nul = data.indexOf(0);
      if (nul > 0) {
        out[data.subarray(0, nul).toString("latin1")] = data.subarray(nul + 1).toString("latin1");
      }
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  return out;
}

export function packPngFramesIntoIco(frames) {
  assert.ok(Array.isArray(frames) && frames.length > 0, "ICO 至少需要 1 个 PNG 帧");
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = 1 (icon)
  header.writeUInt16LE(frames.length, 4);

  const dirSize = frames.length * 16;
  const directory = Buffer.alloc(dirSize);
  let offset = 6 + dirSize;

  frames.forEach(({ size, png }, idx) => {
    assert.ok(size >= 1 && size <= 256, `非法 ICO 帧尺寸: ${size}`);
    assert.ok(Buffer.isBuffer(png) && png.length > 33, `非法 PNG 缓冲区 (size=${size})`);
    const entryOff = idx * 16;
    directory[entryOff] = size === 256 ? 0 : size;
    directory[entryOff + 1] = size === 256 ? 0 : size;
    directory[entryOff + 2] = 0; // palette count
    directory[entryOff + 3] = 0; // reserved
    directory.writeUInt16LE(1, entryOff + 4); // color planes
    directory.writeUInt16LE(32, entryOff + 6); // 32 bpp RGBA
    directory.writeUInt32LE(png.length, entryOff + 8);
    directory.writeUInt32LE(offset, entryOff + 12);
    offset += png.length;
  });

  return Buffer.concat([header, directory, ...frames.map((f) => f.png)]);
}

export async function rasterizeSvgWithChrome(svgMarkup, sizes) {
  const chrome = await launchChromeWithCdp({ headless: true });
  let rpc;
  const sessionWaiters = new Set();
  try {
    const ws = await new Promise((resolvePromise, rejectPromise) => {
      const sock = new WebSocket(chrome.wsUrl);
      sock.addEventListener("open", () => resolvePromise(sock), { once: true });
      sock.addEventListener("error", () => rejectPromise(new Error("无法连接 Chrome CDP WebSocket")), {
        once: true,
      });
    });
    rpc = createCdpRpc(ws);
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.method) {
          for (const fn of [...sessionWaiters]) fn(msg);
        }
      } catch {
        // createCdpRpc 已负责协议级中断
      }
    });
    chrome.onExit((err) => rpc.abort(err));

    const { targetInfos } = await rpc.send("Target.getTargets");
    const pageTarget = targetInfos.find((t) => t.type === "page");
    if (!pageTarget) throw new Error("未找到 Chrome page target");
    const { sessionId } = await rpc.send("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    const send = (method, params = {}) => rpc.send(method, params, sessionId);
    const onceLoadForSession = (timeoutMs = 10000) =>
      new Promise((res, rej) => {
        const timer = setTimeout(() => {
          sessionWaiters.delete(handler);
          rej(new Error(`等待 session=${sessionId} Page.loadEventFired 超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        const handler = (msg) => {
          if (msg.sessionId === sessionId && msg.method === "Page.loadEventFired") {
            clearTimeout(timer);
            sessionWaiters.delete(handler);
            res(msg.params);
          }
        };
        sessionWaiters.add(handler);
      });

    await send("Page.enable");
    await send("Emulation.setDefaultBackgroundColorOverride", {
      color: { r: 0, g: 0, b: 0, a: 0 },
    });
    const out = [];
    for (const size of sizes) {
      await send("Emulation.setDeviceMetricsOverride", {
        width: size,
        height: size,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:${size}px;height:${size}px;background:transparent;overflow:hidden}svg{display:block;width:${size}px;height:${size}px}</style></head><body>${svgMarkup}</body></html>`;
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      const loadDone = onceLoadForSession(10000);
      await send("Page.navigate", { url: dataUrl });
      await loadDone;
      const { data } = await send("Page.captureScreenshot", {
        format: "png",
        omitBackground: true,
        captureBeyondViewport: false,
        clip: { x: 0, y: 0, width: size, height: size, scale: 1 },
      });
      out.push({ size, png: Buffer.from(data, "base64") });
    }
    return out;
  } finally {
    sessionWaiters.clear();
    if (rpc) rpc.close();
    await chrome.cleanup();
  }
}

function rasterizeSvgWithCliFallback(svgPath, sizes) {
  const tmpDir = mkdtempSync(join(tmpdir(), "fav-ico-cli-"));
  try {
    const hasCmd = (cmd) => spawnSync("which", [cmd], { stdio: "ignore" }).status === 0;
    if (hasCmd("rsvg-convert")) {
      return sizes.map((size) => {
        const outPng = join(tmpDir, `${size}.png`);
        const res = spawnSync(
          "rsvg-convert",
          ["-w", String(size), "-h", String(size), "-f", "png", "-o", outPng, svgPath],
          { encoding: "utf8" },
        );
        if (res.status !== 0) throw new Error(`rsvg-convert 失败: ${res.stderr}`);
        return { size, png: readFileSync(outPng) };
      });
    }
    for (const magickBin of ["magick", "convert"]) {
      if (!hasCmd(magickBin)) continue;
      return sizes.map((size) => {
        const outPng = join(tmpDir, `${size}.png`);
        const res = spawnSync(
          magickBin,
          ["-background", "none", svgPath, "-resize", `${size}x${size}`, `PNG32:${outPng}`],
          { encoding: "utf8" },
        );
        if (res.status !== 0) throw new Error(`${magickBin} 失败: ${res.stderr}`);
        return { size, png: readFileSync(outPng) };
      });
    }
    throw new Error("未找到 Chrome、rsvg-convert 或 ImageMagick，无法栅格化 favicon.ico");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function verifyFaviconIcoSourceSync({
  srcSvgPath = DEFAULT_SRC_SVG,
  outIcoPath = DEFAULT_OUT_ICO,
} = {}) {
  assert.ok(existsSync(srcSvgPath), `缺少源 SVG: ${srcSvgPath}`);
  assert.ok(existsSync(outIcoPath), `缺少 favicon.ico: ${outIcoPath}`);
  const expectedHash = computeSvgSourceSha256(readFileSync(srcSvgPath, "utf8"));
  const buf = readFileSync(outIcoPath);
  const count = buf.readUInt16LE(4);
  assert.ok(count >= 1, "favicon.ico 无有效图像帧");
  for (let i = 0; i < count; i++) {
    const entryOff = 6 + i * 16;
    const bytesInRes = buf.readUInt32LE(entryOff + 8);
    const imageOff = buf.readUInt32LE(entryOff + 12);
    const chunks = readPngTextChunks(buf.subarray(imageOff, imageOff + bytesInRes));
    assert.equal(
      chunks[SOURCE_HASH_TEXT_KEYWORD],
      expectedHash,
      `favicon.ico 第 #${i} 帧源哈希 (${chunks[SOURCE_HASH_TEXT_KEYWORD] ?? "missing"}) 与当前 favicon-shore.svg (${expectedHash}) 不一致，请运行 node site/scripts/build-favicon-ico.mjs`,
    );
  }
  return { expectedHash, count };
}

export async function buildFaviconIco({
  srcSvgPath = DEFAULT_SRC_SVG,
  outIcoPath = DEFAULT_OUT_ICO,
  sizes = ICO_SIZES,
} = {}) {
  const svgMarkup = readFileSync(srcSvgPath, "utf8");
  const sourceHash = computeSvgSourceSha256(svgMarkup);
  let hasChrome = false;
  try {
    findChromeBinary();
    hasChrome = true;
  } catch {
    hasChrome = false;
  }
  const rawFrames = hasChrome
    ? await rasterizeSvgWithChrome(svgMarkup, sizes)
    : rasterizeSvgWithCliFallback(srcSvgPath, sizes);
  const frames = rawFrames.map(({ size, png }) => ({
    size,
    png: injectPngTextChunk(png, SOURCE_HASH_TEXT_KEYWORD, sourceHash),
  }));
  const icoBuf = packPngFramesIntoIco(frames);
  writeFileSync(outIcoPath, icoBuf);
  return { outIcoPath, bytes: icoBuf.length, sizes: frames.map((f) => f.size), sourceHash };
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const checked = verifyFaviconIcoSourceSync();
    process.stdout.write(
      `[build-favicon-ico --check] OK (${checked.count} frames match favicon-shore.svg sha256=${checked.expectedHash})\n`,
    );
  } else {
    const result = await buildFaviconIco();
    process.stdout.write(
      `Generated ${result.outIcoPath} (${result.bytes} bytes, sizes=${result.sizes.join(",")}, sha256=${result.sourceHash})\n`,
    );
  }
}
