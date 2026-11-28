import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { readmeCards } from "../data/site";
import { ReadmeCards } from "./ReadmeCards";

function resolveRepoRoot(): string {
  const cwd = process.cwd();
  return existsSync(resolve(cwd, "assets/github-stats-card.svg"))
    ? cwd
    : resolve(cwd, "..");
}

const REPO_ROOT = resolveRepoRoot();
const GLOBAL_CSS = readFileSync(resolve(REPO_ROOT, "site/src/styles/global.css"), "utf8");

function readRealCardSvg(imgUrl: string): string {
  const rel = imgUrl.replace(/^\//, "");
  return readFileSync(resolve(REPO_ROOT, rel), "utf8");
}

const MINIMAL_CARD_SVG = `<svg xmlns="http://www.w3.org/2000/svg" class="rc-card" width="340" height="200" viewBox="0 0 340 200"><rect x="1" y="1" width="338" height="198" style="fill: var(--rc-bg, #1a1b27);" /></svg>`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ReadmeCards", () => {
  it("渲染 4 张卡，外链卡新开页、站内卡走路由且保留无障碍名称", () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    render(
      <MemoryRouter>
        <ReadmeCards />
      </MemoryRouter>,
    );

    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(4);
    expect(screen.getByRole("link", { name: "Stats" })).toBe(links[0]);
    expect(screen.getByRole("link", { name: "Blog" })).toBe(links[1]);
    expect(screen.getByRole("link", { name: "Vlog" })).toBe(links[2]);
    expect(screen.getByRole("link", { name: "Hugging Face" })).toBe(links[3]);
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    expect(links[1]).toHaveAttribute("href", "/blog");
    expect(links[1]).not.toHaveAttribute("target");
  });

  it("fetch 完成前显示加载态，成功解析内联 SVG 后切换为 is-loaded 并隐藏加载文案", async () => {
    let resolveStats!: (res: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/assets/github-stats-card.svg") {
        return new Promise<Response>((res) => {
          resolveStats = res;
        });
      }
      return new Promise<Response>(() => {});
    });

    render(
      <MemoryRouter>
        <ReadmeCards />
      </MemoryRouter>,
    );

    const statsLink = screen.getByRole("link", { name: "Stats" });
    expect(statsLink).toHaveClass("is-loading");
    expect(screen.getAllByText("加载中")).toHaveLength(4);

    await act(async () => {
      resolveStats(
        new Response(MINIMAL_CARD_SVG, {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        }),
      );
    });

    await waitFor(() => {
      expect(statsLink).toHaveClass("is-loaded");
    });
    expect(statsLink.querySelector("svg.rc-card")).not.toBeNull();
    expect(screen.getAllByText("加载中")).toHaveLength(3);
  });

  it("HTTP 失败或网络拒绝时进入 is-error 并显示加载失败", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/assets/blog-card.svg") {
        return Promise.resolve(new Response("Not Found", { status: 404 }));
      }
      if (url === "/assets/vlog-card.svg") {
        return Promise.reject(new Error("network down"));
      }
      return new Promise<Response>(() => {});
    });

    render(
      <MemoryRouter>
        <ReadmeCards />
      </MemoryRouter>,
    );

    const blogLink = screen.getByRole("link", { name: "Blog" });
    const vlogLink = screen.getByRole("link", { name: "Vlog" });
    await waitFor(() => {
      expect(blogLink).toHaveClass("is-error");
      expect(vlogLink).toHaveClass("is-error");
    });
    expect(screen.getAllByText("加载失败")).toHaveLength(2);
    expect(blogLink.querySelector("svg")).toBeNull();
    expect(vlogLink.querySelector("svg")).toBeNull();
  });

  it("防回归 1（字体污染）：内联全部 4 张真实卡片及未限定 * 选择器 SVG 后，卡片外普通 <p> 计算字体仍为 Azeret Mono 开头", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      // 专门给其中一张卡喂旧版未限定 `* { font-family: ... }`，其余三张喂真实产物，同时验证生成器与前端双防线
      if (url === "/assets/blog-card.svg") {
        const legacyUnscoped = readRealCardSvg(url).replace(
          /\.rc-card text,\s*\.rc-card tspan/,
          "*",
        );
        return Promise.resolve(
          new Response(legacyUnscoped, {
            status: 200,
            headers: { "Content-Type": "image/svg+xml" },
          }),
        );
      }
      return Promise.resolve(
        new Response(readRealCardSvg(url), {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        }),
      );
    });

    render(
      <MemoryRouter>
        <style>{GLOBAL_CSS}</style>
        <p data-testid="outside-paragraph">卡片外靠继承字体的普通正文段落</p>
        <ReadmeCards />
      </MemoryRouter>,
    );

    await waitFor(() => {
      for (const card of readmeCards) {
        expect(screen.getByRole("link", { name: card.alt })).toHaveClass("is-loaded");
      }
    });

    const outsideParagraph = screen.getByTestId("outside-paragraph");
    expect(outsideParagraph.getAttribute("style")).toBeNull();
    expect(window.getComputedStyle(outsideParagraph).fontFamily).toMatch(/^"?Azeret Mono"?/);

    // 反向控制验证：在同一个段落上确认若插入未限定作用域的 `* { font-family: 'Segoe UI'... }`，jsdom 会立刻识别到污染
    const unscopedStyle = document.createElement("style");
    unscopedStyle.textContent = "* { font-family: 'Segoe UI', Ubuntu, sans-serif }";
    document.head.appendChild(unscopedStyle);
    try {
      expect(window.getComputedStyle(outsideParagraph).fontFamily).toMatch(/^['"]?Segoe UI['"]?/);
    } finally {
      unscopedStyle.remove();
    }
  });

  it("防回归 2（命名空间）：4 张真实卡片内联后 <path> 节点数与源文件完全一致，且带 ns0: 前缀的 XML SVG 也不会丢失路径", async () => {
    const expectedPathCounts = new Map<string, number>();
    for (const card of readmeCards) {
      const raw = readRealCardSvg(card.img);
      const count = (raw.match(/<(?:[A-Za-z0-9_]+:)?path\b/g) ?? []).length;
      expect(count).toBeGreaterThan(0);
      expectedPathCounts.set(card.alt, count);
    }

    vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
      Promise.resolve(
        new Response(readRealCardSvg(String(input)), {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        }),
      ),
    );

    const { unmount } = render(
      <MemoryRouter>
        <ReadmeCards />
      </MemoryRouter>,
    );

    await waitFor(() => {
      for (const card of readmeCards) {
        const link = screen.getByRole("link", { name: card.alt });
        expect(link).toHaveClass("is-loaded");
        expect(link.querySelectorAll("path")).toHaveLength(expectedPathCounts.get(card.alt)!);
      }
    });
    unmount();

    // 第二道保障：即便输入含 <ns0:path xmlns:ns0="http://www.w3.org/2000/svg">，XML 解析器也能完整保留 SVGPathElement
    const prefixedSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="340" height="200" viewBox="0 0 340 200"><g><ns0:path xmlns:ns0="http://www.w3.org/2000/svg" d="M0 0h10v10z" /><ns0:path xmlns:ns0="http://www.w3.org/2000/svg" d="M20 20h10v10z" /></g></svg>`;
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(new Response(prefixedSvg, { status: 200 })),
    );

    render(
      <MemoryRouter>
        <ReadmeCards />
      </MemoryRouter>,
    );

    await waitFor(() => {
      const hfLink = screen.getByRole("link", { name: "Hugging Face" });
      expect(hfLink).toHaveClass("is-loaded");
      expect(hfLink.querySelectorAll("path")).toHaveLength(2);
    });
  });

  it("防回归 3（解析失败与安全清洗）：喂 HTML 或非法 XML 进入 is-error 不挂载半截文档，恶意节点与事件被剥除", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/assets/github-stats-card.svg") {
        // 静态站 SPA fallback 返回 200 HTML
        return Promise.resolve(
          new Response("<!doctype html><html><body><div id='root'></div></body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          }),
        );
      }
      if (url === "/assets/blog-card.svg") {
        // 合法 XML 但根节点是 XHTML <html> 而非 SVG
        return Promise.resolve(
          new Response('<html xmlns="http://www.w3.org/1999/xhtml"><body>fallback</body></html>', {
            status: 200,
            headers: { "Content-Type": "application/xhtml+xml" },
          }),
        );
      }
      if (url === "/assets/vlog-card.svg") {
        // 非法截断 XML
        return Promise.resolve(
          new Response('<svg xmlns="http://www.w3.org/2000/svg"><g><path d="M0 0"</svg>', {
            status: 200,
            headers: { "Content-Type": "image/svg+xml" },
          }),
        );
      }
      // 含恶意标签、事件与外部引用的 SVG
      return Promise.resolve(
        new Response(
          `<svg xmlns="http://www.w3.org/2000/svg" onload="window.__xss=1" width="340" height="200" viewBox="0 0 340 200">
            <script>window.__xss=2</script>
            <foreignObject><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://evil.example" /></foreignObject>
            <use href="https://evil.example/icon.svg#x" />
            <path d="M0 0h10v10z" onclick="alert(1)" style="fill: var(--rc-icon, #bf91f3); background: url(https://evil.example/p.png);" />
          </svg>`,
          { status: 200, headers: { "Content-Type": "image/svg+xml" } },
        ),
      );
    });

    const { container } = render(
      <MemoryRouter>
        <ReadmeCards />
      </MemoryRouter>,
    );

    const statsLink = screen.getByRole("link", { name: "Stats" });
    const blogLink = screen.getByRole("link", { name: "Blog" });
    const vlogLink = screen.getByRole("link", { name: "Vlog" });
    const hfLink = screen.getByRole("link", { name: "Hugging Face" });

    await waitFor(() => {
      expect(statsLink).toHaveClass("is-error");
      expect(blogLink).toHaveClass("is-error");
      expect(vlogLink).toHaveClass("is-error");
      expect(hfLink).toHaveClass("is-loaded");
    });

    expect(container.querySelector("parsererror")).toBeNull();
    expect(statsLink.querySelector("svg")).toBeNull();
    expect(blogLink.querySelector("svg")).toBeNull();
    expect(vlogLink.querySelector("svg")).toBeNull();

    const hfSvg = hfLink.querySelector("svg.rc-card")!;
    expect(hfSvg).not.toBeNull();
    expect(hfSvg.hasAttribute("onload")).toBe(false);
    expect(hfSvg.querySelector("script")).toBeNull();
    expect(hfSvg.querySelector("foreignObject")).toBeNull();
    expect(hfSvg.querySelector("use")).toBeNull();
    const hfPath = hfSvg.querySelector("path")!;
    expect(hfPath.hasAttribute("onclick")).toBe(false);
    expect(hfPath.getAttribute("style")).toBe("fill: var(--rc-icon, #bf91f3);");
  });
});
