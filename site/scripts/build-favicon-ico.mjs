#!/usr/bin/env node
/**
 * 从默认海滩矢量图标 `site/public/favicon-shore.svg` 可复现生成多尺寸 `site/public/favicon.ico`（16x16 + 32x32 8-bit RGBA PNG 帧）。
 *
 * 栅格化优先级：
 * 1) 优先复用仓库浏览器门禁既有的 `launchChromeWithCdp({ headless: true })`，以透明默认背景 + 精确 1x 视口截图；
 * 2) 无 Chrome 环境时依次探测 `rsvg-convert` / `magick` / `convert`；全部缺失立即报错退出。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectCdp, findChromeBinary, launchChromeWithCdp } from "./verify-aurora-contrast.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const PUBLIC_DIR = resolve(SITE_DIR, "public");
const DEFAULT_SRC_SVG = resolve(PUBLIC_DIR, "favicon-shore.svg");
const DEFAULT_OUT_ICO = resolve(PUBLIC_DIR, "favicon.ico");
const ICO_SIZES = [16, 32];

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
  let cdp;
  try {
    cdp = await connectCdp(chrome.wsUrl, chrome.onExit);
    await cdp.send("Emulation.setDefaultBackgroundColorOverride", {
      color: { r: 0, g: 0, b: 0, a: 0 },
    });
    const out = [];
    for (const size of sizes) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: size,
        height: size,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:${size}px;height:${size}px;background:transparent;overflow:hidden}svg{display:block;width:${size}px;height:${size}px}</style></head><body>${svgMarkup}</body></html>`;
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      const loadDone = cdp.onceEvent("Page.loadEventFired", 10000);
      await cdp.send("Page.navigate", { url: dataUrl });
      await loadDone;
      const { data } = await cdp.send("Page.captureScreenshot", {
        format: "png",
        omitBackground: true,
        captureBeyondViewport: false,
        clip: { x: 0, y: 0, width: size, height: size, scale: 1 },
      });
      out.push({ size, png: Buffer.from(data, "base64") });
    }
    return out;
  } finally {
    if (cdp) cdp.close();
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
        const res = spawnSync("rsvg-convert", ["-w", String(size), "-h", String(size), "-f", "png", "-o", outPng, svgPath], {
          encoding: "utf8",
        });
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

export async function buildFaviconIco({
  srcSvgPath = DEFAULT_SRC_SVG,
  outIcoPath = DEFAULT_OUT_ICO,
  sizes = ICO_SIZES,
} = {}) {
  const svgMarkup = readFileSync(srcSvgPath, "utf8");
  let hasChrome = false;
  try {
    findChromeBinary();
    hasChrome = true;
  } catch {
    hasChrome = false;
  }
  const frames = hasChrome
    ? await rasterizeSvgWithChrome(svgMarkup, sizes)
    : rasterizeSvgWithCliFallback(srcSvgPath, sizes);
  const icoBuf = packPngFramesIntoIco(frames);
  writeFileSync(outIcoPath, icoBuf);
  return { outIcoPath, bytes: icoBuf.length, sizes: frames.map((f) => f.size) };
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const result = await buildFaviconIco();
  process.stdout.write(
    `Generated ${result.outIcoPath} (${result.bytes} bytes, sizes=${result.sizes.join(",")})\n`,
  );
}
