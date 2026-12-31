import { describe, expect, it } from "vitest";
import {
  isCreationPath,
  isCreationWorkPath,
  isHomePath,
  isViewerPath,
  normalizePath,
} from "./routePaths";

describe("routePaths", () => {
  it("normalizePath 解码百分号编码；非法编码整串保持原样", () => {
    expect(normalizePath("/v%69ewer")).toBe("/viewer");
    expect(normalizePath("/bad%zz")).toBe("/bad%zz");
    expect(normalizePath("/v%69ewer/bad%zz")).toBe("/v%69ewer/bad%zz");
    // 段内的 %2F 不是路径分隔符，不能被当作尾斜杠删掉
    expect(normalizePath("/viewer%2F")).toBe("/viewer%2f");
    expect(normalizePath("/%2F")).toBe("/%2f");
  });

  it("normalizePath 去尾斜杠并转小写，根路径为空串", () => {
    expect(normalizePath("/")).toBe("");
    expect(normalizePath("/Blog/")).toBe("/blog");
    expect(normalizePath("/viewer//")).toBe("/viewer");
  });

  it("isViewerPath 覆盖规范路径 /awards/viewer、/albums/viewer 与旧链 /viewer、/viewer.html", () => {
    for (const p of [
      "/awards/viewer",
      "/awards/viewer/",
      "/Awards/Viewer",
      "/awards/v%69ewer",
      "/albums/viewer",
      "/albums/viewer/",
      "/Albums/Viewer",
      "/viewer",
      "/viewer/",
      "/Viewer",
      "/viewer.html",
      "/v%69ewer",
      "/viewer%2Ehtml",
    ]) {
      expect(isViewerPath(p)).toBe(true);
    }
    for (const p of ["/", "/awards", "/albums", "/viewers", "/blog/viewer", "/viewer%2F", "/awards/viewer%2F", "/albums/viewer%2F"]) {
      expect(isViewerPath(p)).toBe(false);
    }
  });

  it("isCreationPath 与 isCreationWorkPath 覆盖 /creation、/creation/online、/creation/online/:slug 及已知作品 /creation/:slug", () => {
    for (const p of [
      "/creation",
      "/creation/",
      "/Creation/Online",
      "/creation/harness-study",
      "/Creation/Harness-Study/",
      "/creation/random",
      "/Creation/Random/",
      "/creation/online/harness-study",
      "/creation/online/harness-study/",
      "/creation/up-to-the-moon",
      "/creation/up-to-the-moon/",
      "/Creation/Up-To-The-Moon",
    ]) {
      expect(isCreationPath(p)).toBe(true);
    }
    expect(isCreationWorkPath("/creation/up-to-the-moon")).toBe(true);
    expect(isCreationWorkPath("/Creation/Up-To-The-Moon/")).toBe(true);
    expect(isCreationWorkPath("/creation/online")).toBe(false);
    expect(isCreationWorkPath("/creation/harness-study")).toBe(false);
    expect(isCreationWorkPath("/creation/random")).toBe(false);
    expect(isCreationWorkPath("/creation/other")).toBe(false);

    for (const p of ["/", "/creation/other", "/creation/online/a/b", "/blog"]) {
      expect(isCreationPath(p)).toBe(false);
    }
  });

  it("isHomePath 覆盖根路径与 /index.html", () => {
    for (const p of ["/", "", "/index.html", "/INDEX.html/"]) {
      expect(isHomePath(p)).toBe(true);
    }
    for (const p of ["/blog", "/index", "/home", "/%2F"]) {
      expect(isHomePath(p)).toBe(false);
    }
  });
});

describe("装饰相关路由判断", () => {
  it("hasPageTransition：内容页有退场动画，重定向与未知路径没有", async () => {
    const { hasPageTransition } = await import("./routePaths");
    for (const p of [
      "/",
      "/creation",
      "/creation/online",
      "/creation/harness-study",
      "/creation/random",
      "/creation/online/harness-study",
      "/creation/up-to-the-moon",
      "/Creation/Up-To-The-Moon/",
      "/awards",
      "/awards/viewer",
      "/awards/viewer/",
      "/albums",
      "/albums/viewer",
      "/albums/viewer/",
      "/blog",
      "/vlog",
      "/workshop",
      "/workshop/tokensig",
      "/workshop/tokensig/",
      "/workshop/git-wrapped",
      "/workshop/git-wrapped/",
      "/blog/student",
    ]) {
      expect(hasPageTransition(p)).toBe(true);
    }
    for (const p of [
      "/viewer",
      "/viewer/",
      "/viewer.html",
      "/tokensig",
      "/tokensig/",
      "/index.html",
      "/blog.html",
      "/vlog.html",
      "/notes/x",
      "/blog/a/b",
      "/creation/other",
      "/creation/online/a/b",
    ]) {
      expect(hasPageTransition(p)).toBe(false);
    }
  });

  it("showsGlobalDecor：首页与查看器不显示二级页全局装饰层", async () => {
    const { showsGlobalDecor } = await import("./routePaths");
    for (const p of [
      "/creation",
      "/creation/online",
      "/creation/random",
      "/creation/online/harness-study",
      "/blog",
      "/awards",
      "/albums",
      "/vlog",
      "/workshop",
      "/workshop/tokensig",
      "/workshop/git-wrapped",
      "/tokensig",
      "/blog/student",
    ]) {
      expect(showsGlobalDecor(p)).toBe(true);
    }
    for (const p of ["/", "/index.html", "/awards/viewer", "/albums/viewer", "/viewer", "/viewer.html"]) {
      expect(showsGlobalDecor(p)).toBe(false);
    }
  });
});
