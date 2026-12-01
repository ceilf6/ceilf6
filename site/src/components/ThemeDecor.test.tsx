import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AnimatePresence } from "framer-motion";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findColorLiteralsInValue } from "../../scripts/css-rules.mjs";
import { __resetFxQuality } from "../fx/quality";
import { resetThemeStateForTests, setTheme } from "../theme/theme";
import { PageTransition } from "./PageTransition";
import { ACCENT_MIN_GUTTER_PX, computeGutter, ThemeDecor, type DecorPlacement } from "./ThemeDecor";

const mockQuality = vi.hoisted(() => ({ value: "full" as "full" | "lite" }));
vi.mock("../fx/quality", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fx/quality")>();
  return { ...actual, useFxQuality: () => mockQuality.value };
});

const CSS = readFileSync(resolve(__dirname, "ThemeDecor.css"), "utf8");
const TSX = readFileSync(resolve(__dirname, "ThemeDecor.tsx"), "utf8");

function setClientWidth(width: number) {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: width });
}

const root = (container: HTMLElement) => container.querySelector<HTMLElement>(".theme-decor")!;
const accents = (container: HTMLElement) => container.querySelectorAll('[data-decor-kind="accent"]');

/** 取出 CSS 中某个选择器规则块的声明文本（只用于文本断言，jsdom 不计算样式） */
function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(CSS);
  if (!m) throw new Error(`ThemeDecor.css 中没有规则 ${selector}`);
  return m[1];
}

beforeEach(() => {
  resetThemeStateForTests();
  __resetFxQuality();
  mockQuality.value = "full";
  setClientWidth(1440);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetThemeStateForTests();
  __resetFxQuality();
});

describe("ThemeDecor 根节点与场景", () => {
  it("根节点 aria-hidden，data-scene 跟随当前主题", () => {
    setTheme("forest");
    const { container } = render(<ThemeDecor placement="global" />);
    expect(root(container)).toHaveAttribute("aria-hidden", "true");
    expect(root(container)).toHaveAttribute("data-scene", "forest");
    act(() => {
      setTheme("shore");
    });
    expect(root(container)).toHaveAttribute("data-scene", "shore");
  });

  it("森林场景包含专属图元，S2 阶段星夜与海滩为空场景", () => {
    setTheme("forest");
    const { container, rerender } = render(<ThemeDecor placement="global" />);
    const parts = [...container.querySelectorAll("[data-decor-part]")].map((el) => el.getAttribute("data-decor-part"));
    expect(parts).toEqual(expect.arrayContaining(["forest-band", "forest-fern", "forest-pines", "forest-vine"]));
    for (const theme of ["midnight", "shore"] as const) {
      act(() => {
        setTheme(theme);
      });
      rerender(<ThemeDecor placement="global" />);
      expect(container.querySelectorAll("[data-decor-part]")).toHaveLength(0);
    }
  });

  it("每个场景的 SVG 节点不超过 60 个", () => {
    setClientWidth(1920);
    setTheme("forest");
    const { container } = render(<ThemeDecor placement="global" />);
    const scene = container.querySelector(".theme-decor-scene")!;
    expect(scene.querySelectorAll("svg, svg *").length).toBeLessThanOrEqual(60);
  });
});

describe("切换淡入与降档", () => {
  it("首次挂载不淡入；切换主题后加 is-entering，动画结束后移除", () => {
    setTheme("forest");
    const { container } = render(<ThemeDecor placement="global" />);
    expect(root(container)).not.toHaveClass("is-entering");
    act(() => {
      setTheme("shore");
    });
    expect(root(container)).toHaveClass("is-entering");
    // jsdom 没有 AnimationEvent，React 在此环境下监听带前缀的 webkitAnimationEnd（真实浏览器为 animationend）
    fireEvent(root(container), new Event("webkitAnimationEnd", { bubbles: true }));
    expect(root(container)).not.toHaveClass("is-entering");
  });

  it("lite 质量下根节点含 theme-decor--static，且切换主题不加 is-entering", () => {
    mockQuality.value = "lite";
    setTheme("forest");
    const { container } = render(<ThemeDecor placement="global" />);
    expect(root(container)).toHaveClass("theme-decor--static");
    act(() => {
      setTheme("shore");
    });
    expect(root(container)).not.toHaveClass("is-entering");
  });

  it("CSS：禁动画规则同时覆盖根节点与子孙；淡入只声明 from；基础 opacity 为 1；主题强度只在内层", () => {
    expect(CSS).toMatch(/\.theme-decor--static,\s*\.theme-decor--static \*\s*\{\s*animation:\s*none !important;/);
    const keyframes = /@keyframes decorIn\s*\{([\s\S]*?)\n\}/.exec(CSS)![1];
    expect(keyframes).toMatch(/from\s*\{\s*opacity:\s*0;/);
    expect(keyframes).not.toMatch(/\bto\b|100%/);
    expect(ruleBody(".theme-decor")).toMatch(/opacity:\s*1;/);
    expect(ruleBody(".theme-decor-scene")).toMatch(/opacity:\s*var\(--decor-opacity\)/);
    expect(ruleBody(".theme-decor")).not.toMatch(/--decor-opacity/);
    expect(keyframes).not.toMatch(/--decor-opacity/);
  });

  it("CSS：根节点 pointer-events: none，fixed 锁定视口", () => {
    const body = ruleBody(".theme-decor");
    expect(body).toMatch(/pointer-events:\s*none/);
    expect(body).toMatch(/position:\s*fixed/);
    expect(body).toMatch(/inset:\s*0/);
  });
});

describe("页面过渡守卫", () => {
  function Page({ id }: { id: string }) {
    return (
      <AnimatePresence mode="wait">
        <PageTransition key={id} testId={`page-${id}`}>
          <ThemeDecor placement="hero" />
        </PageTransition>
      </AnimatePresence>
    );
  }

  it("入场完成前含 is-unsettled；退场开始后旧页装饰含 is-leaving", async () => {
    setTheme("forest");
    const view = render(<Page id="a" />);
    const first = () => screen.getByTestId("page-a").querySelector(".theme-decor")!;
    expect(first()).toHaveClass("is-unsettled");
    await waitFor(() => expect(first()).not.toHaveClass("is-unsettled"), { timeout: 2000 });
    view.rerender(<Page id="b" />);
    expect(first()).toHaveClass("is-leaving");
  });
});

describe("外侧留白与亮点", () => {
  it("computeGutter：1328 正好 48px，1327 不足", () => {
    expect(computeGutter(1328)).toBe(ACCENT_MIN_GUTTER_PX);
    expect(computeGutter(1327)).toBeLessThan(ACCENT_MIN_GUTTER_PX);
  });

  it("clientWidth 1327 时不渲染 accent；1328 时渲染且根节点 --decor-gutter 为 48px", () => {
    setTheme("forest");
    setClientWidth(1327);
    const narrow = render(<ThemeDecor placement="global" />);
    expect(accents(narrow.container)).toHaveLength(0);
    narrow.unmount();
    setClientWidth(1328);
    const wide = render(<ThemeDecor placement="global" />);
    expect(accents(wide.container).length).toBeGreaterThan(0);
    expect(root(wide.container).style.getPropertyValue("--decor-gutter")).toBe("48px");
  });

  it("根元素宽度变化（如开屏结束恢复滚动条）时重新判定", () => {
    let observer: (() => void) | undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observer = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    setTheme("forest");
    setClientWidth(1334);
    const { container } = render(<ThemeDecor placement="global" />);
    expect(accents(container).length).toBeGreaterThan(0);
    setClientWidth(1324);
    act(() => observer!());
    expect(accents(container)).toHaveLength(0);
  });

  it.each<[DecorPlacement, string, boolean]>([
    ["global", "theme-decor--global", true],
    ["hero", "theme-decor--hero", true],
    ["curtain", "theme-decor--curtain", false],
  ])("placement=%s：类名 %s，留白足够时是否渲染 accent = %s", (placement, cls, hasAccents) => {
    setTheme("forest");
    setClientWidth(1328);
    const { container } = render(<ThemeDecor placement={placement} />);
    expect(root(container)).toHaveClass(cls);
    expect(accents(container).length > 0).toBe(hasAccents);
  });

  it("CSS：global 与 curtain 的 z-index 为 -1，hero 为 1", () => {
    expect(CSS).toMatch(/\.theme-decor--global,\s*\.theme-decor--curtain\s*\{\s*z-index:\s*-1;/);
    expect(ruleBody(".theme-decor--hero")).toMatch(/z-index:\s*1;/);
  });
});

describe("帧率探针", () => {
  function stubRaf() {
    const calls = { n: 0 };
    vi.stubGlobal("requestAnimationFrame", () => ++calls.n);
    return calls;
  }

  it("只有 global 层启动探针：单独挂载全局层推进 3s 启动一次", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const raf = stubRaf();
    render(<ThemeDecor placement="global" />);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(raf.n).toBe(1);
  });

  it("hero 与 curtain 层不启动探针", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const raf = stubRaf();
    render(
      <>
        <ThemeDecor placement="hero" />
        <ThemeDecor placement="curtain" />
      </>,
    );
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(raf.n).toBe(0);
  });
});

describe("TSX 颜色纪律", () => {
  /** 剥离 SVG 内部引用后，取出源码中的全部字符串字面量与模板字符串（去掉引号与 ${} 插值） */
  function stringLiterals(source: string): string[] {
    const cleaned = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1")
      .replace(/url\(#[^)]*\)/g, "")
      .replace(/\bhref="#[^"]*"/g, "")
      .replace(/\bid="[^"]*"/g, "");
    const out: string[] = [];
    const re = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
    for (const m of cleaned.matchAll(re)) {
      const raw = m[1] ?? m[2] ?? m[3] ?? "";
      out.push(raw.replace(/\$\{[^}]*\}/g, " "));
    }
    return out;
  }

  function colorLiteralsIn(source: string): string[] {
    return stringLiterals(source).flatMap((s) => findColorLiteralsInValue(s));
  }

  it("ThemeDecor.tsx 中没有任何颜色字面量", () => {
    expect(colorLiteralsIn(TSX)).toEqual([]);
  });

  it("反例：静态属性、style 对象和花括号中的颜色字面量都能被扫到", () => {
    expect(colorLiteralsIn('<path fill="#FFF" />').length).toBeGreaterThan(0);
    expect(colorLiteralsIn('<stop style={{ stopColor: "#FFF" }} />').length).toBeGreaterThan(0);
    expect(colorLiteralsIn('<path fill={"crimson"} />').length).toBeGreaterThan(0);
  });
});
