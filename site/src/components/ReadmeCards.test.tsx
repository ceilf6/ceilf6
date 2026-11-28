import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { readmeCards } from "../data/site";
import { ReadmeCards } from "./ReadmeCards";
import {
  ALLOWED_CHILD_SVG_ELEMENTS,
  ALLOWED_CSS_PROPS,
  ALLOWED_SVG_ATTRS,
  SAFE_CHILD_CLASS_RE,
  SAFE_PAINT_VALUE_RE,
  SAFE_SELECTOR_CHAR_RE,
  UNSAFE_CSS_OR_ATTR_VALUE_RE,
  parseAndSanitizeCardSvg,
  scopeSvgStyleText,
} from "./readmeCardSvg";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const GLOBAL_CSS = readFileSync(resolve(REPO_ROOT, "site/src/styles/global.css"), "utf8");
const TOKENS_CSS = readFileSync(resolve(REPO_ROOT, "site/src/styles/tokens.css"), "utf8");
const PYTHON_CARD_SCRIPT = resolve(REPO_ROOT, "stats/scripts/fetch-github-stats-card.py");
const RAW_UPSTREAM_FIXTURE = readFileSync(
  resolve(REPO_ROOT, "stats/tests/fixtures/raw-upstream-github-stats.svg"),
  "utf8",
);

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

  it("卸载时通过 AbortController 取消挂起的 fetch 与 res.text()，不触发卸载后状态更新或异常", async () => {
    const signals: AbortSignal[] = [];
    let resolveText!: (v: string) => void;

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (init?.signal) signals.push(init.signal);
      const url = String(input);
      if (url === "/assets/github-stats-card.svg") {
        // 模拟 fetch 已返回 200，但在读取 res.text() 期间组件被卸载
        return Promise.resolve({
          ok: true,
          text: () =>
            new Promise<string>((res) => {
              resolveText = res;
            }),
        } as unknown as Response);
      }
      return new Promise<Response>(() => {});
    });

    const importSpy = vi.spyOn(document, "importNode");
    const { container, unmount } = render(
      <MemoryRouter>
        <ReadmeCards />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(signals).toHaveLength(4);
      expect(resolveText).toBeTypeOf("function");
    });

    unmount();
    for (const sig of signals) {
      expect(sig.aborted).toBe(true);
    }

    await act(async () => {
      resolveText(MINIMAL_CARD_SVG);
    });
    expect(importSpy).not.toHaveBeenCalled();
    expect(container.querySelector("svg")).toBeNull();
  });

  it("防回归 1（字体污染）：内联全部 4 张真实卡片及未限定 * 选择器 SVG 后，卡片外普通 <p> 计算字体仍为 Azeret Mono 开头", async () => {
    const blogRaw = readRealCardSvg("/assets/blog-card.svg");
    const legacyUnscoped = blogRaw.replace(/\.rc-card text,\s*\.rc-card tspan/, "*");
    expect(legacyUnscoped).not.toBe(blogRaw);
    expect(legacyUnscoped).toMatch(/<style>[\s\S]*?\*\s*\{/);

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/assets/blog-card.svg") {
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

    // 直接核对 scopeSvgStyleText 与实际挂载进 DOM 的 SVG <style> 文本，不依赖 jsdom 对 SVG <style> 级联的实现细节
    expect(scopeSvgStyleText("* { font-family: 'Segoe UI', Ubuntu, sans-serif }")).toBe(
      ".rc-card text, .rc-card tspan { font-family: 'Segoe UI', Ubuntu, sans-serif; }",
    );
    const blogSvgStyle = screen
      .getByRole("link", { name: "Blog" })
      .querySelector("svg style")?.textContent;
    expect(blogSvgStyle).toBeDefined();
    expect(blogSvgStyle).toContain(".rc-card text, .rc-card tspan");
    expect(blogSvgStyle).not.toMatch(/(?:^|[},])\s*\*\s*\{/);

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

  it("防回归 2（命名空间、绘制属性与 --rc-* 令牌闭环）：4 张真实卡片 <path> 数、关键属性及 tokens.css 5 个 --rc-* 变量一一对齐", async () => {
    const usedRcVars = new Set<string>();
    const expectedPathCounts = new Map<string, number>();
    for (const card of readmeCards) {
      const raw = readRealCardSvg(card.img);
      const count = (raw.match(/<(?:[A-Za-z0-9_]+:)?path\b/g) ?? []).length;
      expect(count).toBeGreaterThan(0);
      expectedPathCounts.set(card.alt, count);
      for (const m of raw.matchAll(/var\(\s*(--rc-[a-z0-9-]+)/g)) {
        usedRcVars.add(m[1]);
      }
    }

    const definedRcVars = new Set<string>();
    for (const m of TOKENS_CSS.matchAll(/^\s*(--rc-[a-z0-9-]+)\s*:/gm)) {
      if (!m[1].endsWith("-rgb")) definedRcVars.add(m[1]);
    }
    expect(usedRcVars).toEqual(
      new Set(["--rc-bg", "--rc-title", "--rc-icon", "--rc-text", "--rc-badge-fg"]),
    );
    expect(definedRcVars).toEqual(usedRcVars);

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
        <style>{TOKENS_CSS}</style>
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

    const statsSvg = screen.getByRole("link", { name: "Stats" }).querySelector("svg.rc-card")!;
    expect(statsSvg.querySelectorAll('path[fill-rule="evenodd"]')).toHaveLength(5);
    expect(statsSvg.querySelectorAll('[style*="--gpsc-i"]')).toHaveLength(15);
    const circle = statsSvg.querySelector("circle")!;
    expect(circle).toHaveAttribute("cx", "48");
    expect(circle).toHaveAttribute("cy", "48");
    expect(circle).toHaveAttribute("r", "40");
    expect(circle).toHaveAttribute("fill", "none");
    expect(circle.getAttribute("style")).toContain("stroke: var(--rc-icon, #bf91f3)");
    const badgeText = statsSvg.querySelector('text[x="48"][y="48"]')!;
    expect(badgeText).toHaveAttribute("text-anchor", "middle");
    expect(badgeText).toHaveAttribute("alignment-baseline", "central");
    expect(badgeText).toHaveAttribute("dominant-baseline", "central");

    const hfSvg = screen.getByRole("link", { name: "Hugging Face" }).querySelector("svg.rc-card")!;
    expect(hfSvg.querySelector('[data-hugging-face-mark="true"]')).not.toBeNull();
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

  it("防回归 3（解析失败与深度安全清洗）：HTML/非法 XML 进 is-error，恶意标签、转义 url()、image-set()、xml:base、大写属性、全局类名/ID 与 @keyframes 全部剥除，安全颜色保留", async () => {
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
      // 含恶意标签、事件、CSS 十六进制转义 url()、image-set()、xml:base、大写 STYLE/CLASS、全局类名/ID、@keyframes 及合法 rgb/命名色/transparent 的 SVG
      return Promise.resolve(
        new Response(
          `<svg xmlns="http://www.w3.org/2000/svg" xml:base="https://evil.example/" id="root" class="splash site-header" onload="window.__xss=1" width="340" height="200" viewBox="0 0 340 200">
            <style>
              @keyframes loaderSpin { to { transform: scale(5); } }
              .rc-card + * { opacity: 0; }
              svg > text { font-size: 14px; }
            </style>
            <script>window.__xss=2</script>
            <foreignObject><iframe xmlns="http://www.w3.org/1999/xhtml" src="https://evil.example" /></foreignObject>
            <use href="https://evil.example/icon.svg#x" />
            <svg width="10" height="10"><path d="M0 0h5v5z" /></svg>
            <rect id="dup-id" CLASS="splash gpsc-item" class="splash gpsc-item" x="0" y="0" width="10" height="10" fill="url(#x)" STYLE="opacity: 0.5; fill: url(https://evil.example/upper.svg#p);" style="fill: u\\72l(https://evil.example/a.svg#p); stroke: -webkit-image-set(url('https://evil.example/x.png') 1x); opacity: 0.9;" />
            <circle cx="5" cy="5" r="4" fill="transparent" style="fill: image-set('https://evil.example/b.png' 1x); stroke: src('https://evil.example/c.svg');" />
            <text x="10" y="10" fill="white" style="stroke: rgb(255, 0, 0);">ok</text>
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
    expect(hfSvg.getAttribute("class")).toBe("rc-card");
    expect(hfSvg.hasAttribute("id")).toBe(false);
    expect(hfSvg.hasAttribute("xml:base")).toBe(false);
    expect(hfSvg.hasAttribute("onload")).toBe(false);
    expect(hfSvg.querySelector("script")).toBeNull();
    expect(hfSvg.querySelector("foreignObject")).toBeNull();
    expect(hfSvg.querySelector("use")).toBeNull();
    expect(hfSvg.querySelectorAll("svg")).toHaveLength(0);

    const styleText = hfSvg.querySelector("style")!.textContent ?? "";
    expect(styleText).not.toContain("loaderSpin");
    expect(styleText).not.toContain("+");
    expect(styleText).toContain(".rc-card > text { font-size: 14px; }");

    const hfRect = hfSvg.querySelector("rect")!;
    expect(hfRect.hasAttribute("id")).toBe(false);
    expect(hfRect.hasAttribute("CLASS")).toBe(false);
    expect(hfRect.hasAttribute("STYLE")).toBe(false);
    expect(hfRect.getAttribute("class")).toBe("gpsc-item");
    expect(hfRect.hasAttribute("fill")).toBe(false);
    expect(hfRect.getAttribute("style")).toBe("opacity: 0.9;");

    const hfCircle = hfSvg.querySelector("circle")!;
    expect(hfCircle.getAttribute("fill")).toBe("transparent");
    expect(hfCircle.hasAttribute("style")).toBe(false);

    const hfText = hfSvg.querySelector("text")!;
    expect(hfText.getAttribute("fill")).toBe("white");
    expect(hfText.getAttribute("style")).toBe("stroke: rgb(255, 0, 0);");

    const hfPath = hfSvg.querySelector("path")!;
    expect(hfPath.hasAttribute("onclick")).toBe(false);
    expect(hfPath.getAttribute("style")).toBe("fill: var(--rc-icon, #bf91f3);");

    const serialized = hfSvg.outerHTML;
    expect(serialized).not.toMatch(/url\s*\(/i);
    expect(serialized).not.toMatch(/image-set/i);
    expect(serialized).not.toContain("splash");
    expect(serialized).not.toContain("evil.example");
    expect(serialized).not.toMatch(/\b(?:STYLE|CLASS|Style|Class)=/);
  });

  it("防回归 4（Python 与 TypeScript 双端清洗白名单及全语料一致性）：双端集合/正则逐项 1:1 对齐，且合成语料、原始上游 fixture 与 4 张真实卡片清洗结果一致", () => {
    const sharedFixture = `<svg xmlns="http://www.w3.org/2000/svg" xml:base="https://evil.example/" class="splash" width="340" height="200" viewBox="0 0 340 200"><style style="fill: url(#bad); opacity: 1;">* { font-family: Ubuntu } .rc-card#foo { opacity: 0.9 } @keyframes loaderSpin { to { opacity: 0; } } @media screen { .rc-card + * { opacity: 0 } .gpsc-item { opacity: 1 } }</style><defs><clipPath id="c" /></defs><ellipse cx="5" cy="5" rx="2" ry="3" /><g class="gpsc-item splash"><rect id="r1" CLASS="splash" STYLE="fill: url(#bad)" x="1" y="1" width="10" height="10" fill="NONE" style="stroke: red; stroke: rgb(255, 0, 0); background: url(https://evil.example/a.png);" /><text x="10" y="20" fill="white" style="--gpsc-i: 2; fill: u\\72l(https://evil.example/b.svg);">Hi</text></g></svg>`;
    const corpus: Array<[string, string]> = [
      ["sharedFixture", sharedFixture],
      ["rawUpstreamFixture", RAW_UPSTREAM_FIXTURE],
      ...readmeCards.map((c): [string, string] => [c.img, readRealCardSvg(c.img)]),
    ];

    const pyRun = spawnSync(
      "python3",
      [
        "-c",
        [
          "import importlib.util, json, re, sys, xml.etree.ElementTree as ET",
          "spec = importlib.util.spec_from_file_location('f', sys.argv[1])",
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "ET.register_namespace('', mod.SVG_NS)",
          "corpus = json.loads(sys.stdin.read())",
          "outputs = {}",
          "for name, raw in corpus:",
          "    root = ET.fromstring(raw)",
          "    ok = mod._sanitize_subtree(root, is_root=True, rewrite_colors=False, allow_style_fallback=False)",
          "    assert ok",
          "    root.set('class', 'rc-card')",
          "    root.set('aria-hidden', 'true')",
          "    root.set('focusable', 'false')",
          "    outputs[name] = ET.tostring(root, encoding='unicode')",
          "print(json.dumps({",
          "  'elements': sorted(mod.ALLOWED_CHILD_ELEMENTS),",
          "  'attrs': sorted(mod.ALLOWED_SVG_ATTRS),",
          "  'cssProps': sorted(mod.ALLOWED_CSS_PROPS),",
          "  'safeChildClassRe': [mod.SAFE_CHILD_CLASS_RE.pattern, bool(mod.SAFE_CHILD_CLASS_RE.flags & re.IGNORECASE)],",
          "  'safeSelectorCharRe': [mod.SAFE_SELECTOR_CHAR_RE.pattern, bool(mod.SAFE_SELECTOR_CHAR_RE.flags & re.IGNORECASE)],",
          "  'unsafeValueRe': [mod.FORBIDDEN_CSS_VALUE_RE.pattern, bool(mod.FORBIDDEN_CSS_VALUE_RE.flags & re.IGNORECASE)],",
          "  'safePaintRe': [mod.SAFE_PAINT_VALUE_RE.pattern, bool(mod.SAFE_PAINT_VALUE_RE.flags & re.IGNORECASE)],",
          "  'outputs': outputs,",
          "}))",
        ].join("\n"),
        PYTHON_CARD_SCRIPT,
      ],
      { cwd: REPO_ROOT, encoding: "utf8", input: JSON.stringify(corpus) },
    );
    expect(pyRun.status, pyRun.stderr).toBe(0);
    const pyData = JSON.parse(pyRun.stdout) as {
      elements: string[];
      attrs: string[];
      cssProps: string[];
      safeChildClassRe: [string, boolean];
      safeSelectorCharRe: [string, boolean];
      unsafeValueRe: [string, boolean];
      safePaintRe: [string, boolean];
      outputs: Record<string, string>;
    };

    expect([...ALLOWED_CHILD_SVG_ELEMENTS].sort()).toEqual(pyData.elements);
    expect([...ALLOWED_SVG_ATTRS].sort()).toEqual(pyData.attrs);
    expect([...ALLOWED_CSS_PROPS].sort()).toEqual(pyData.cssProps);
    expect([SAFE_CHILD_CLASS_RE.source, SAFE_CHILD_CLASS_RE.ignoreCase]).toEqual(
      pyData.safeChildClassRe,
    );
    expect([SAFE_SELECTOR_CHAR_RE.source, SAFE_SELECTOR_CHAR_RE.ignoreCase]).toEqual(
      pyData.safeSelectorCharRe,
    );
    expect([UNSAFE_CSS_OR_ATTR_VALUE_RE.source, UNSAFE_CSS_OR_ATTR_VALUE_RE.ignoreCase]).toEqual(
      pyData.unsafeValueRe,
    );
    expect([SAFE_PAINT_VALUE_RE.source, SAFE_PAINT_VALUE_RE.ignoreCase]).toEqual(
      pyData.safePaintRe,
    );

    const snapshotDom = (el: Element): unknown => ({
      tag: el.localName,
      attrs: Array.from(el.attributes)
        .filter((a) => a.name !== "xmlns")
        .map((a) => [a.name, a.value])
        .sort(([a], [b]) => a.localeCompare(b)),
      text: el.children.length === 0 ? (el.textContent ?? "").trim() : "",
      children: Array.from(el.children).map(snapshotDom),
    });

    for (const [name, raw] of corpus) {
      const tsRoot = parseAndSanitizeCardSvg(raw)!;
      expect(tsRoot, name).not.toBeNull();
      const pyDoc = new DOMParser().parseFromString(pyData.outputs[name], "image/svg+xml");
      expect(snapshotDom(tsRoot), `parity mismatch on ${name}`).toEqual(
        snapshotDom(pyDoc.documentElement),
      );
    }
  });
});
