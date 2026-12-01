/**
 * 零外部依赖 PNG RGBA 解码器（服务于 Chromium `Page.captureScreenshot({ format: "png" })` 像素采样）。
 */
import { inflateSync } from "node:zlib";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 解码 8-bit 非交错 RGB（colorType=2）或 RGBA（colorType=6）PNG，完整支持 0..4 五类扫描线滤波器。 */
export function decodePngRgba(pngBuffer) {
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("无效的 PNG 字节流签名");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`PNG chunk ${type} 长度越界`);
    const chunk = buf.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === "IDAT") {
      idatChunks.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(
      `不支持的 PNG 格式参数: ${width}x${height} bitDepth=${bitDepth} colorType=${colorType} interlace=${interlace}`,
    );
  }
  if (colorType !== 6 && colorType !== 2) {
    throw new Error(`不支持的 PNG colorType=${colorType}（仅支持 RGB=2 / RGBA=6）`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const expectedLen = height * (stride + 1);
  if (raw.length < expectedLen) {
    throw new Error(`解压后 PNG 扫描线长度不足: ${raw.length} < ${expectedLen}`);
  }

  const rgba = new Uint8Array(width * height * 4);
  let prevRow = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const curRow = new Uint8Array(stride);
    for (let i = 0; i < stride; i += 1) {
      const x = raw[rowStart + 1 + i];
      const a = i >= bpp ? curRow[i - bpp] : 0;
      const b = prevRow[i];
      const c = i >= bpp ? prevRow[i - bpp] : 0;
      if (filter === 0) {
        curRow[i] = x;
      } else if (filter === 1) {
        curRow[i] = (x + a) & 0xff;
      } else if (filter === 2) {
        curRow[i] = (x + b) & 0xff;
      } else if (filter === 3) {
        curRow[i] = (x + ((a + b) >> 1)) & 0xff;
      } else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        curRow[i] = (x + pr) & 0xff;
      } else {
        throw new Error(`未知的 PNG 扫描线滤波器类型: ${filter}`);
      }
    }
    for (let px = 0; px < width; px += 1) {
      const src = px * bpp;
      const dst = (y * width + px) * 4;
      rgba[dst] = curRow[src];
      rgba[dst + 1] = curRow[src + 1];
      rgba[dst + 2] = curRow[src + 2];
      rgba[dst + 3] = bpp === 4 ? curRow[src + 3] : 255;
    }
    prevRow = curRow;
  }

  return { width, height, rgba };
}

/** 在已解码 PNG 上按整数夹取坐标读取 [r, g, b] 像素值。 */
export function readPngRgbAt(decoded, x, y) {
  const ix = Math.max(0, Math.min(decoded.width - 1, Math.round(x)));
  const iy = Math.max(0, Math.min(decoded.height - 1, Math.round(y)));
  const idx = (iy * decoded.width + ix) * 4;
  return [decoded.rgba[idx], decoded.rgba[idx + 1], decoded.rgba[idx + 2]];
}
