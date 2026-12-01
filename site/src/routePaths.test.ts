import { describe, expect, it } from "vitest";
import { isHomePath, isViewerPath, normalizePath } from "./routePaths";

describe("routePaths", () => {
  it("normalizePath 去尾斜杠并转小写，根路径为空串", () => {
    expect(normalizePath("/")).toBe("");
    expect(normalizePath("/Blog/")).toBe("/blog");
    expect(normalizePath("/viewer//")).toBe("/viewer");
  });

  it("isViewerPath 覆盖新路由与旧直链", () => {
    for (const p of ["/viewer", "/viewer/", "/Viewer", "/viewer.html"]) {
      expect(isViewerPath(p)).toBe(true);
    }
    for (const p of ["/", "/awards", "/viewers", "/blog/viewer"]) {
      expect(isViewerPath(p)).toBe(false);
    }
  });

  it("isHomePath 覆盖根路径与 /index.html", () => {
    for (const p of ["/", "", "/index.html", "/INDEX.html/"]) {
      expect(isHomePath(p)).toBe(true);
    }
    for (const p of ["/blog", "/index", "/home"]) {
      expect(isHomePath(p)).toBe(false);
    }
  });
});
