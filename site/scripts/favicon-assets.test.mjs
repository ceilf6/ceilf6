import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { collectFiles } from "./css-rules.mjs";
import {
  SOURCE_HASH_TEXT_KEYWORD,
  computeSvgSourceSha256,
  readPngTextChunks,
  verifyFaviconIcoSourceSync,
} from "./build-favicon-ico.mjs";
import { contrast } from "./decor-contrast.mjs";
import { MIME_BY_EXT, startStaticDistServer } from "./verify-aurora-contrast.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = resolve(SCRIPTS_DIR, "..");
const REPO_ROOT = resolve(SITE_DIR, "..");
const PUBLIC_DIR = resolve(SITE_DIR, "public");
const PROFILE_JPG_PATH = resolve(REPO_ROOT, "assets/Profile.jpg");

// 门槛按当前实测最差 fg vs #bg 对比度快照锚定（实测：shore 5.43:1 / forest 8.10:1 / midnight 5.62:1，均显著高于 WCAG 3:1 图形对比度要求），防止后续配色微调静默退化。
const THEME_SVG_SPECS = Object.freeze({
  shore: { file: "favicon-shore.svg", minContrast: 5.4 },
  forest: { file: "favicon-forest.svg", minContrast: 8.0 },
  midnight: { file: "favicon-midnight.svg", minContrast: 5.6 },
});

function hexToRgb(hex) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  assert.ok(m, `非法 #rrggbb 颜色字面量: ${hex}`);
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function parseGradients(svg) {
  const gradients = new Map();
  const gradRe = /<(linearGradient|radialGradient)\b([^>]*)>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = gradRe.exec(svg)) !== null) {
    const id = /\bid="([A-Za-z0-9_-]+)"/.exec(m[2])?.[1];
    assert.ok(id, `渐变缺少合法 id: ${m[0]}`);
    const stops = [...m[3].matchAll(/\bstop-color="(#[0-9a-fA-F]{6})"/g)].map((sm) => sm[1].toLowerCase());
    assert.ok(stops.length >= 2, `渐变 #${id} 至少需要 2 个 #rrggbb stop-color`);
    gradients.set(id, stops);
  }
  return gradients;
}

function resolvePaintColors(paintValue, gradients, fileLabel) {
  if (!paintValue || paintValue === "none") return [];
  if (/^#[0-9a-fA-F]{6}$/.test(paintValue)) return [paintValue.toLowerCase()];
  const urlMatch = /^url\(#([A-Za-z0-9_-]+)\)$/.exec(paintValue);
  assert.ok(urlMatch, `${fileLabel}: fill/stroke 仅允许 #rrggbb、none 或本地 url(#id)，实际为 ${paintValue}`);
  const stops = gradients.get(urlMatch[1]);
  assert.ok(stops, `${fileLabel}: 引用了未定义的本地渐变 #${urlMatch[1]}`);
  return stops;
}

function decodePngRgba(pngBuf) {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(pngBuf.length > 33 && pngBuf.subarray(0, 8).equals(PNG_SIG), "无效 PNG 签名");

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset < pngBuf.length) {
    assert.ok(offset + 8 <= pngBuf.length, "PNG chunk 头部越界");
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    assert.ok(dataEnd + 4 <= pngBuf.length, `PNG chunk ${type} 数据越界`);
    const data = pngBuf.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const interlace = data[12];
      assert.equal(bitDepth, 8, "favicon PNG 帧须为 8-bit 位深");
      assert.equal(colorType, 6, "favicon PNG 帧须为 RGBA (colorType=6)");
      assert.equal(interlace, 0, "favicon PNG 帧禁止隔行扫描");
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  assert.ok(width > 0 && height > 0 && idatChunks.length > 0, "PNG 缺少 IHDR 或 IDAT");
  const raw = inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  assert.equal(raw.length, height * (1 + stride), "PNG 解压扫描线字节数不匹配");

  const pixels = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + stride)];
    const srcOff = y * (1 + stride) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? pixels[dstOff + x - bpp] : 0;
      const up = y > 0 ? pixels[dstOff - stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[dstOff - stride + x - bpp] : 0;
      const byte = raw[srcOff + x];
      if (filter === 0) pixels[dstOff + x] = byte;
      else if (filter === 1) pixels[dstOff + x] = (byte + left) & 0xff;
      else if (filter === 2) pixels[dstOff + x] = (byte + up) & 0xff;
      else if (filter === 3) pixels[dstOff + x] = (byte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) pixels[dstOff + x] = (byte + paeth(left, up, upLeft)) & 0xff;
      else assert.fail(`不支持的 PNG 行滤波器类型: ${filter}`);
    }
  }

  return {
    width,
    height,
    pixelAt(x, y) {
      const i = (y * width + x) * 4;
      return [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]];
    },
    pixels,
  };
}

test("1) 三套主题矢量 SVG 图标自包含、无外链/脚本，且基于 data-role=fg vs #bg 复算对比度全部达标", () => {
  const contents = new Set();

  for (const [themeId, spec] of Object.entries(THEME_SVG_SPECS)) {
    const fullPath = resolve(PUBLIC_DIR, spec.file);
    assert.ok(existsSync(fullPath), `缺少 ${spec.file}`);
    const size = statSync(fullPath).size;
    assert.ok(size >= 100 && size <= 2048, `${spec.file} 字节数 ${size} 超出 100..2048 预算`);

    const svg = readFileSync(fullPath, "utf8");
    contents.add(svg.trim());
    assert.match(svg, /<svg\b[^>]*\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${spec.file} 必须声明标准 SVG xmlns`);
    assert.match(svg, /<svg\b[^>]*\bviewBox="0 0 64 64"/, `${spec.file} viewBox 须为 0 0 64 64`);

    for (const forbidden of [/<script\b/i, /<image\b/i, /<foreignObject\b/i, /<use\b/i, /\bon[a-z]+\s*=/i, /\bxlink:href\s*=/i, /\bhref\s*=/i]) {
      assert.doesNotMatch(svg, forbidden, `${spec.file} 命中禁用标签或属性 ${forbidden}`);
    }

    const strippedNs = svg.replace('xmlns="http://www.w3.org/2000/svg"', "");
    assert.doesNotMatch(strippedNs, /https?:\/\/|\/\/|data:/i, `${spec.file} 除标准 xmlns 外禁止包含任何外部 URL 或 data:`);

    const gradients = parseGradients(svg);
    const bgStops = gradients.get("bg");
    assert.ok(bgStops && bgStops.length >= 2, `${spec.file} 必须定义底板渐变 <linearGradient id="bg">`);

    for (const urlRef of svg.matchAll(/url\(([^)]+)\)/g)) {
      const target = urlRef[1].trim();
      assert.match(target, /^#[A-Za-z0-9_-]+$/, `${spec.file} url() 仅允许引用文档内 #id: ${target}`);
      assert.ok(gradients.has(target.slice(1)), `${spec.file} url(${target}) 未找到对应渐变定义`);
    }

    const shapeRe = /<(rect|path|circle|ellipse|polygon|polyline|line)\b([^>]*)\/?>/g;
    let fgShapeCount = 0;
    const fgColors = new Set();
    let sm;
    while ((sm = shapeRe.exec(svg)) !== null) {
      const attrs = sm[2];
      const role = /\bdata-role="(bg|fg|detail)"/.exec(attrs)?.[1];
      assert.ok(role, `${spec.file} 绘制图元 <${sm[1]}> 必须显式声明 data-role="bg"|"fg"|"detail": ${sm[0]}`);
      if (role === "fg") {
        fgShapeCount++;
        const fill = /\bfill="([^"]+)"/.exec(attrs)?.[1];
        const stroke = /\bstroke="([^"]+)"/.exec(attrs)?.[1];
        for (const c of [
          ...resolvePaintColors(fill, gradients, spec.file),
          ...resolvePaintColors(stroke, gradients, spec.file),
        ]) {
          fgColors.add(c);
        }
      }
    }

    assert.ok(fgShapeCount >= 2, `${spec.file} 至少须包含 2 个 data-role="fg" 主体图元`);
    assert.ok(fgColors.size >= 2, `${spec.file} 未提取到足够的主体前景颜色`);

    let worstCr = Infinity;
    for (const fgHex of fgColors) {
      for (const bgHex of bgStops) {
        const cr = contrast(hexToRgb(fgHex), hexToRgb(bgHex));
        if (cr < worstCr) worstCr = cr;
      }
    }
    assert.ok(
      worstCr >= spec.minContrast,
      `${themeId} (${spec.file}) 最差 fg vs bg 对比度 ${worstCr.toFixed(2)} 低于契约下限 ${spec.minContrast}`,
    );
  }

  assert.equal(contents.size, 3, "三套主题 SVG 内容必须互不相同");
});

test("2) site/public/favicon.ico 包含 16x16 与 32x32 RGBA PNG 帧、像素圆角透明且具海滩主题色，且静态验收服务器返回 image/x-icon", async () => {
  const icoPath = resolve(PUBLIC_DIR, "favicon.ico");
  assert.ok(existsSync(icoPath), "缺少 site/public/favicon.ico");
  const buf = readFileSync(icoPath);
  assert.ok(buf.length >= 100 && buf.length <= 16384, `favicon.ico 大小异常: ${buf.length}`);

  assert.equal(buf.readUInt16LE(0), 0, "ICO reserved 须为 0");
  assert.equal(buf.readUInt16LE(2), 1, "ICO type 须为 1");
  const count = buf.readUInt16LE(4);
  assert.equal(count, 2, "favicon.ico 须包含 16x16 与 32x32 两帧");

  const seenSizes = new Set();
  const expectedShoreSvgHash = computeSvgSourceSha256(
    readFileSync(resolve(PUBLIC_DIR, "favicon-shore.svg"), "utf8"),
  );
  verifyFaviconIcoSourceSync();
  for (let i = 0; i < count; i++) {
    const entryOff = 6 + i * 16;
    const entryW = buf[entryOff] || 256;
    const entryH = buf[entryOff + 1] || 256;
    const bytesInRes = buf.readUInt32LE(entryOff + 8);
    const imageOff = buf.readUInt32LE(entryOff + 12);
    assert.ok(imageOff >= 6 + count * 16 && imageOff + bytesInRes <= buf.length, `ICO 帧 #${i} 字节范围越界`);

    const frameSlice = buf.subarray(imageOff, imageOff + bytesInRes);
    assert.equal(
      readPngTextChunks(frameSlice)[SOURCE_HASH_TEXT_KEYWORD],
      expectedShoreSvgHash,
      `ICO 帧 #${i} 源 SVG 哈希与当前 favicon-shore.svg 失配`,
    );
    const decoded = decodePngRgba(frameSlice);
    assert.equal(decoded.width, entryW, `ICO 目录宽 ${entryW} 与 PNG IHDR 宽 ${decoded.width} 不一致`);
    assert.equal(decoded.height, entryH, `ICO 目录高 ${entryH} 与 PNG IHDR 高 ${decoded.height} 不一致`);
    seenSizes.add(`${decoded.width}x${decoded.height}`);

    // 圆角四角外沿像素必须完全透明
    for (const [cx, cy] of [
      [0, 0],
      [decoded.width - 1, 0],
      [0, decoded.height - 1],
      [decoded.width - 1, decoded.height - 1],
    ]) {
      assert.equal(decoded.pixelAt(cx, cy)[3], 0, `${decoded.width}x${decoded.height} 角点 (${cx},${cy}) alpha 须为 0`);
    }

    // 内部须同时存在暖沙浅底像素与高对比深色主体像素
    let sandCount = 0;
    let darkMotifCount = 0;
    const sandRef = [245, 236, 214];
    for (let y = 2; y < decoded.height - 2; y++) {
      for (let x = 2; x < decoded.width - 2; x++) {
        const [r, g, b, a] = decoded.pixelAt(x, y);
        if (a < 240) continue;
        if (r > 220 && g > 200 && b > 170) sandCount++;
        const dRgb = Math.hypot(r - sandRef[0], g - sandRef[1], b - sandRef[2]);
        if (dRgb >= 80) darkMotifCount++;
      }
    }
    assert.ok(sandCount >= 8, `${decoded.width}x${decoded.height} 未检出足够的暖沙底板像素 (sandCount=${sandCount})`);
    assert.ok(darkMotifCount >= 6, `${decoded.width}x${decoded.height} 未检出足够的遮阳伞/海浪主体像素 (darkMotifCount=${darkMotifCount})`);
  }

  assert.deepEqual([...seenSizes].sort(), ["16x16", "32x32"]);

  // 共享静态验收服务器 MIME 校验（使用带最小 index.html 的临时目录，不传无 index.html 的 site/public）
  assert.equal(MIME_BY_EXT?.[".ico"], "image/x-icon", "verify-aurora-contrast.mjs 须导出含 .ico 的 MIME_BY_EXT");
  const tmpDist = mkdtempSync(join(tmpdir(), "fav-ico-mime-"));
  let srv;
  try {
    writeFileSync(join(tmpDist, "index.html"), "<!doctype html><title>mime-probe</title>");
    copyFileSync(icoPath, join(tmpDist, "favicon.ico"));
    srv = await startStaticDistServer(tmpDist);
    const res = await fetch(`${srv.origin}/favicon.ico`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/x-icon");
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(buf));
  } finally {
    if (srv) await srv.close();
    rmSync(tmpDist, { recursive: true, force: true });
  }
});

test("3) 仓根 assets/Profile.jpg 原地保留完好，useDynamicFavicon 已退场且全仓生产源码零 Profile.jpg 图标引用", () => {
  assert.ok(existsSync(PROFILE_JPG_PATH), "仓根 assets/Profile.jpg 必须保留，不得删除");
  assert.ok(statSync(PROFILE_JPG_PATH).size > 1000, "仓根 assets/Profile.jpg 字节数异常");

  assert.equal(
    existsSync(resolve(SITE_DIR, "src/hooks/useDynamicFavicon.ts")),
    false,
    "src/hooks/useDynamicFavicon.ts 必须已移除",
  );

  const indexHtml = readFileSync(resolve(SITE_DIR, "index.html"), "utf8");
  assert.doesNotMatch(indexHtml, /Profile\.jpg/i, "site/index.html 不得再将 Profile.jpg 用作图标");

  const srcProdFiles = collectFiles(
    resolve(SITE_DIR, "src"),
    (name) => /\.(ts|tsx|js|jsx|css)$/.test(name) && !/\.test\./.test(name),
  );
  for (const file of srcProdFiles) {
    const rel = relative(SITE_DIR, file).replace(/\\/g, "/");
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /useDynamicFavicon/, `${rel} 仍残留 useDynamicFavicon 引用`);
    assert.doesNotMatch(text, /Profile\.jpg/i, `${rel} 仍残留 Profile.jpg 引用`);
    if (rel !== "src/theme/theme.ts") {
      assert.doesNotMatch(text, /getElementById\(\s*["']favicon["']\s*\)/, `${rel} 不得私自篡改 #favicon`);
    }
  }

  const serverProdFiles = collectFiles(
    resolve(SITE_DIR, "server"),
    (name) => /\.(py|html)$/.test(name) && !name.startsWith("test_") && name !== "tests.py",
  ).filter((full) => !full.replace(/\\/g, "/").includes("/tests/"));
  for (const file of serverProdFiles) {
    const rel = relative(SITE_DIR, file).replace(/\\/g, "/");
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /Profile\.jpg/i, `${rel} 不得引用 Profile.jpg 作为图标`);
  }

  const tokensigServices = readFileSync(resolve(SITE_DIR, "server/tokensig/services.py"), "utf8");
  assert.doesNotMatch(
    tokensigServices,
    /favicon-(?:midnight|forest)\.svg/,
    "tokensig/services.py 不得硬编码非默认主题图标路径",
  );
});
