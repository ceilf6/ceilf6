import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { albums } from "./albums";

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(buf.toString("ascii", 12, 16)).toBe("IHDR");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe("albums manifest", () => {
  it("每条图册记录路径与尺寸字段完整有效（采用独立媒体前缀 /album-media/，禁止与 /albums 路由撞名）", () => {
    expect(albums.length).toBeGreaterThan(0);
    for (const item of albums) {
      expect(item.src).toMatch(/^\/album-media\/imgs\/[^/]+\.(png|jpe?g|webp)$/i);
      expect(item.thumb).toMatch(/^\/album-media\/imgs\/thumbs\/[^/]+\.(png|jpe?g|webp)$/i);
      expect(item.display).toMatch(/^\/album-media\/imgs\/display\/[^/]+\.(png|jpe?g|webp)$/i);
      expect(item.alt).toBeTruthy();
      expect(item.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const [y, m, d] = item.date!.split("-").map(Number);
      const utc = new Date(Date.UTC(y, m - 1, d));
      expect(utc.getUTCFullYear()).toBe(y);
      expect(utc.getUTCMonth() + 1).toBe(m);
      expect(utc.getUTCDate()).toBe(d);
      for (const n of [item.width, item.height, item.thumbWidth, item.thumbHeight]) {
        expect(n).toBeGreaterThan(0);
      }
    }
  });

  it("清单里的每个文件都真实存在于 public/ 且宽高与实际图片一致，同时禁止存在 public/albums 目录", () => {
    const publicDir = join(__dirname, "../../public");
    expect(existsSync(join(publicDir, "albums"))).toBe(false);
    for (const item of albums) {
      for (const rel of [item.src, item.thumb, item.display]) {
        expect(existsSync(join(publicDir, rel)), rel).toBe(true);
      }
      if (item.src.toLowerCase().endsWith(".png")) {
        const origSize = readPngDimensions(readFileSync(join(publicDir, item.src)));
        expect(item.width).toBe(origSize.width);
        expect(item.height).toBe(origSize.height);
      }
      if (item.thumb.toLowerCase().endsWith(".png")) {
        const thumbSize = readPngDimensions(readFileSync(join(publicDir, item.thumb)));
        expect(item.thumbWidth).toBe(thumbSize.width);
        expect(item.thumbHeight).toBe(thumbSize.height);
      }
    }
  });
});
