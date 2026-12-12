import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnimatePresence } from "framer-motion";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findColorLiteralsInValue } from "../../scripts/css-rules.mjs";
import { __resetFxQuality } from "../fx/quality";
import { resetThemeStateForTests, setTheme } from "../theme/theme";
import { PageTransition } from "./PageTransition";
import {
  ACCENT_MIN_GUTTER_PX,
  MIDNIGHT_MOON_MIN_GUTTER_PX,
  MIDNIGHT_RIVER_MIN_GUTTER_PX,
  SHORE_CORE_MIN_GUTTER_PX,
  buildMidnightRiverGeometry,
  computeGutter,
  computeMidnightRiverWidth,
  midnightStarTopCss,
  ThemeDecor,
  type DecorPlacement,
} from "./ThemeDecor";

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

function setInnerHeight(height: number) {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

const root = (container: HTMLElement) => container.querySelector<HTMLElement>(".theme-decor")!;
const accents = (container: HTMLElement) => container.querySelectorAll('[data-decor-kind="accent"]');
const partNames = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-decor-part]")].map((el) => el.getAttribute("data-decor-part"));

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
  setInnerHeight(900);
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

  it("三套主题各自渲染完整专属 surface 与 accent 图元", () => {
    setClientWidth(1440);
    setInnerHeight(900);
    setTheme("forest");
    const { container, rerender } = render(<ThemeDecor placement="global" />);
    expect(partNames(container)).toEqual(
      expect.arrayContaining(["forest-band", "forest-fern", "forest-pines", "forest-vine", "forest-firefly-1"]),
    );

    act(() => {
      setTheme("shore");
    });
    rerender(<ThemeDecor placement="global" />);
    expect(partNames(container)).toEqual(
      expect.arrayContaining([
        "shore-waves",
        "shore-umbrella",
        "shore-palm",
        "shore-sun",
        "shore-sun-core",
        "shore-gulls",
        "shore-glint-1",
        "shore-glint-4",
      ]),
    );

    act(() => {
      setTheme("midnight");
    });
    rerender(<ThemeDecor placement="global" />);
    const midnightParts = partNames(container);
    expect(midnightParts).toEqual(
      expect.arrayContaining([
        "midnight-horizon",
        "midnight-moon",
        "midnight-river-left",
        "midnight-river-right",
        "midnight-star-1",
        "midnight-star-10",
      ]),
    );
    expect(midnightParts).not.toContain("midnight-moon-core");
    const horizonIdx = midnightParts.indexOf("midnight-horizon");
    expect(midnightParts.indexOf("midnight-river-left")).toBeLessThan(horizonIdx);
    expect(midnightParts.indexOf("midnight-river-right")).toBeLessThan(horizonIdx);
  });

  it("1920px 全量挂载下三套场景各自 SVG 节点数大于 0 且不超过 60 个", () => {
    setClientWidth(1920);
    setInnerHeight(1080);
    const { container, rerender } = render(<ThemeDecor placement="global" />);
    for (const theme of ["midnight", "forest", "shore"] as const) {
      act(() => {
        setTheme(theme);
      });
      rerender(<ThemeDecor placement="global" />);
      const scene = container.querySelector(".theme-decor-scene")!;
      expect(scene.querySelectorAll("[data-decor-part]").length).toBeGreaterThan(0);
      const count = scene.querySelectorAll("svg, svg *").length;
      expect(count).toBeGreaterThan(1);
      expect(count).toBeLessThanOrEqual(60);
    }
  });

  it("海滩右上太阳包含关于 (80, 80) 严格中心对称且轴向极值为 [28, 132] 的旋转组，CSS 声明 fill-box 中心旋转", () => {
    setTheme("shore");
    const { container } = render(<ThemeDecor placement="global" />);
    const spinGroup = container.querySelector('[data-decor-part="shore-sun"] g.decor-spin[data-decor-spin="true"]');
    expect(spinGroup).not.toBeNull();
    const pathD = spinGroup!.querySelector("path")?.getAttribute("d") ?? "";
    expect(pathD.length).toBeGreaterThan(0);
    // 提取路径命令中的所有点对（跳过弧命令 A rx ry xRot largeArc sweep 的前 5 个参数，取终点 x y）
    const tokens = pathD.match(/[A-Za-z]|-?\d+(?:\.\d+)?/g) ?? [];
    const xs: number[] = [];
    const ys: number[] = [];
    let i = 0;
    let cmd = "";
    while (i < tokens.length) {
      if (/^[A-Za-z]$/.test(tokens[i])) {
        cmd = tokens[i++];
        continue;
      }
      if (cmd === "M" || cmd === "L") {
        xs.push(Number(tokens[i]), );
        ys.push(Number(tokens[i + 1]));
        i += 2;
      } else if (cmd === "Q") {
        xs.push(Number(tokens[i]), Number(tokens[i + 2]));
        ys.push(Number(tokens[i + 1]), Number(tokens[i + 3]));
        i += 4;
      } else if (cmd === "A") {
        xs.push(Number(tokens[i + 5]));
        ys.push(Number(tokens[i + 6]));
        i += 7;
      } else {
        i += 1;
      }
    }
    expect(Math.min(...xs)).toBe(28);
    expect(Math.max(...xs)).toBe(132);
    expect(Math.min(...ys)).toBe(28);
    expect(Math.max(...ys)).toBe(132);

    const spinRule = ruleBody(".decor-spin");
    expect(spinRule).toMatch(/transform-box:\s*fill-box/);
    expect(spinRule).toMatch(/transform-origin:\s*50%\s+50%/);
    expect(spinRule).toMatch(/animation:\s*decorSpin\s+120s\s+linear\s+infinite/);

    const stroke3Rule = ruleBody(".decor-stroke-3");
    expect(stroke3Rule).toMatch(/stroke:\s*rgb\(var\(--decor-3-rgb\)\)/);
    expect(stroke3Rule).toMatch(/stroke-opacity:\s*var\(--decor-a3\)/);
    expect(container.querySelector('[data-decor-part="shore-umbrella"] .decor-stroke-3')).not.toBeNull();
  });

  it("星夜 hero + global 双实例同文档挂载时无重复 [id]，且各自 url(#...) 引用闭环（与渐变定义顺序无关）", () => {
    setClientWidth(1440);
    setTheme("midnight");
    const { container } = render(
      <>
        <ThemeDecor placement="hero" />
        <ThemeDecor placement="global" />
      </>,
    );
    const idEls = [...container.querySelectorAll("[id]")];
    const ids = idEls.map((el) => el.id);
    expect(ids.length).toBeGreaterThanOrEqual(8);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).not.toContain(":");
    }

    const moons = [...container.querySelectorAll('[data-decor-part="midnight-moon"]')];
    expect(moons).toHaveLength(2);
    for (const moon of moons) {
      const circles = [...moon.querySelectorAll("circle[fill]")];
      expect(circles.length).toBeGreaterThanOrEqual(2);
      for (const circle of circles) {
        const fill = circle.getAttribute("fill") ?? "";
        const m = /^url\(#([^)]+)\)$/.exec(fill);
        expect(m).not.toBeNull();
        expect(moon.querySelector(`radialGradient[id="${m![1]}"]`)).not.toBeNull();
      }
    }

    for (const suffix of ["left", "right"] as const) {
      const rivers = [...container.querySelectorAll(`[data-decor-part="midnight-river-${suffix}"]`)];
      expect(rivers).toHaveLength(2);
      for (const riverSvg of rivers) {
        const ellipses = [...riverSvg.querySelectorAll("ellipse[fill]")];
        expect(ellipses).toHaveLength(2);
        const gradIds = new Set<string>();
        for (const el of ellipses) {
          const fill = el.getAttribute("fill") ?? "";
          const m = /^url\(#([^)]+)\)$/.exec(fill);
          expect(m).not.toBeNull();
          expect(m![1].endsWith(`-river-${suffix}`)).toBe(true);
          expect(riverSvg.querySelector(`radialGradient[id="${m![1]}"]`)).not.toBeNull();
          gradIds.add(m![1]);
        }
        expect(gradIds.size).toBe(1);
      }
    }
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

  it("圆月与太阳光芯临界宽度：1328 仅挂竖带亮点；midnight-moon 在 1355/1356 翻转；shore-sun-core 在 1431/1432 翻转；右侧星点含 156px 下限", () => {
    expect(MIDNIGHT_MOON_MIN_GUTTER_PX).toBe(62);
    expect(SHORE_CORE_MIN_GUTTER_PX).toBe(100);
    expect(computeGutter(1355)).toBeLessThan(MIDNIGHT_MOON_MIN_GUTTER_PX);
    expect(computeGutter(1356)).toBe(MIDNIGHT_MOON_MIN_GUTTER_PX);
    expect(computeGutter(1431)).toBeLessThan(SHORE_CORE_MIN_GUTTER_PX);
    expect(computeGutter(1432)).toBe(SHORE_CORE_MIN_GUTTER_PX);

    setInnerHeight(900);

    // 1328：仅挂 10 颗星点与海滩浪尖高光，圆月与海滩同心 core 均不挂载
    setClientWidth(1328);
    setTheme("midnight");
    const m1328 = render(<ThemeDecor placement="global" />);
    expect(m1328.container.querySelectorAll('[data-decor-part^="midnight-star-"]')).toHaveLength(10);
    expect(m1328.container.querySelector('[data-decor-part="midnight-moon"]')).toBeNull();
    expect(m1328.container.querySelector('[data-decor-part="midnight-horizon"]')).not.toBeNull();
    expect(midnightStarTopCss("left", 18)).toBe("max(76px, 18%)");
    expect(midnightStarTopCss("right", 24)).toBe("max(156px, 24%)");
    // jsdom 的 cssstyle 会丢弃 CSS max(...)，用 renderToStaticMarkup 校验每个星点 SVG 实际输出的 style 字符串
    const staticHtml = renderToStaticMarkup(<ThemeDecor placement="global" />);
    for (let idx = 1; idx <= 5; idx++) {
      const tag = new RegExp(`<svg[^>]*data-decor-part="midnight-star-${idx}"[^>]*>`).exec(staticHtml)?.[0] ?? "";
      expect(tag).toMatch(/top:max\(76px,\s*\d+%\)/);
    }
    for (let idx = 6; idx <= 10; idx++) {
      const tag = new RegExp(`<svg[^>]*data-decor-part="midnight-star-${idx}"[^>]*>`).exec(staticHtml)?.[0] ?? "";
      expect(tag).toMatch(/top:max\(156px,\s*\d+%\)/);
    }
    m1328.unmount();

    setTheme("shore");
    const s1328 = render(<ThemeDecor placement="global" />);
    expect(accents(s1328.container)).toHaveLength(4);
    expect(s1328.container.querySelector('[data-decor-part="shore-sun-core"]')).toBeNull();
    s1328.unmount();

    // 1355 vs 1356：midnight-moon（accent）翻转挂载，curtain 始终不渲染圆月
    setTheme("midnight");
    setClientWidth(1355);
    const m1355 = render(<ThemeDecor placement="global" />);
    expect(m1355.container.querySelector('[data-decor-part="midnight-moon"]')).toBeNull();
    m1355.unmount();

    setClientWidth(1356);
    for (const placement of ["global", "hero"] as const) {
      const m1356 = render(<ThemeDecor placement={placement} />);
      const moon = m1356.container.querySelector('[data-decor-part="midnight-moon"]');
      expect(moon).not.toBeNull();
      expect(moon).toHaveAttribute("data-decor-kind", "accent");
      m1356.unmount();
    }
    const m1356Curtain = render(<ThemeDecor placement="curtain" />);
    expect(m1356Curtain.container.querySelector('[data-decor-part="midnight-moon"]')).toBeNull();
    expect(m1356Curtain.container.querySelector('[data-decor-part="midnight-horizon"]')).not.toBeNull();
    m1356Curtain.unmount();

    // 430×932（无外侧留白）：midnight 无月亮、只有地平线；shore-sun（surface）在 global/hero/curtain 均常驻挂载并按窄屏规则收窄至 72px，shore-sun-core（accent）不挂载
    setClientWidth(430);
    setInnerHeight(932);
    setTheme("midnight");
    for (const placement of ["global", "hero", "curtain"] as const) {
      const m430 = render(<ThemeDecor placement={placement} />);
      expect(m430.container.querySelector('[data-decor-part="midnight-moon"]')).toBeNull();
      expect(m430.container.querySelector('[data-decor-part="midnight-horizon"]')).not.toBeNull();
      expect(accents(m430.container)).toHaveLength(0);
      m430.unmount();
    }

    setTheme("shore");
    for (const placement of ["global", "hero", "curtain"] as const) {
      const s430 = render(<ThemeDecor placement={placement} />);
      expect(s430.container.querySelector('[data-decor-part="shore-sun"]')).not.toBeNull();
      expect(s430.container.querySelector('[data-decor-part="shore-sun-core"]')).toBeNull();
      s430.unmount();
    }
    expect(CSS).toMatch(/@media\s*\(max-width:\s*900px\)[\s\S]*?\.decor-sun-surface\s*\{[^}]*width:\s*72px;/);

    setInnerHeight(900);
    // 1430（gutter=99px）/ 1431（gutter=99.5px）vs 1432（gutter=100px）：shore-sun 始终挂载，shore-sun-core 仅在非窗帘且 gutter >= 100px 时翻转挂载
    setTheme("shore");
    expect(computeGutter(1430)).toBe(99);
    expect(computeGutter(1431)).toBe(99.5);
    for (const cw of [1430, 1431]) {
      setClientWidth(cw);
      for (const placement of ["global", "hero", "curtain"] as const) {
        const below = render(<ThemeDecor placement={placement} />);
        expect(below.container.querySelector('[data-decor-part="shore-sun"]')).not.toBeNull();
        expect(below.container.querySelector('[data-decor-part="shore-sun-core"]')).toBeNull();
        below.unmount();
      }
    }

    setClientWidth(1432);
    expect(computeGutter(1432)).toBe(100);
    for (const placement of ["global", "hero"] as const) {
      const s1432 = render(<ThemeDecor placement={placement} />);
      expect(s1432.container.querySelector('[data-decor-part="shore-sun"]')).not.toBeNull();
      expect(s1432.container.querySelector('[data-decor-part="shore-sun-core"]')).not.toBeNull();
      expect(accents(s1432.container)).toHaveLength(5);
      s1432.unmount();
    }
    const s1432Curtain = render(<ThemeDecor placement="curtain" />);
    expect(s1432Curtain.container.querySelector('[data-decor-part="shore-sun"]')).not.toBeNull();
    expect(s1432Curtain.container.querySelector('[data-decor-part="shore-sun-core"]')).toBeNull();
    expect(accents(s1432Curtain.container)).toHaveLength(0);
    s1432Curtain.unmount();
  });

  it("1440×500 矮视口下星夜圆月与星点保持挂载，海滩卸载同心 shore-sun-core 并响应 matchMedia (max-height: 540px) 动态变化", () => {
    let changeHandler: (() => void) | undefined;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-height: 540px)" ? window.innerHeight <= 540 : false,
      media: query,
      addEventListener: (_evt: string, cb: () => void) => {
        if (query === "(max-height: 540px)") changeHandler = cb;
      },
      removeEventListener: () => {},
    }));

    setClientWidth(1440);
    setInnerHeight(900);
    setTheme("midnight");
    const mView = render(<ThemeDecor placement="global" />);
    expect(mView.container.querySelector('[data-decor-part="midnight-moon"]')).not.toBeNull();

    setInnerHeight(500);
    act(() => {
      changeHandler?.();
    });
    expect(mView.container.querySelector('[data-decor-part="midnight-moon"]')).not.toBeNull();
    expect(mView.container.querySelector('[data-decor-part="midnight-horizon"]')).not.toBeNull();
    expect(mView.container.querySelectorAll('[data-decor-part^="midnight-star-"]')).toHaveLength(10);
    mView.unmount();

    setInnerHeight(900);
    setTheme("shore");
    const sView = render(<ThemeDecor placement="global" />);
    expect(sView.container.querySelector('[data-decor-part="shore-sun-core"]')).not.toBeNull();

    setInnerHeight(500);
    act(() => {
      changeHandler?.();
    });
    expect(sView.container.querySelector('[data-decor-part="shore-sun-core"]')).toBeNull();
    expect(accents(sView.container)).toHaveLength(4);
    sView.unmount();
  });

  it("留白星河临界宽度与像素几何：gutter 63/64 翻转挂载、curtain 不渲染、SVG overflow:hidden 裁切且星点与雾带留边合规", () => {
    expect(MIDNIGHT_RIVER_MIN_GUTTER_PX).toBe(64);
    expect(computeGutter(1358)).toBe(63);
    expect(computeGutter(1359)).toBe(63.5);
    expect(computeGutter(1360)).toBe(64);
    expect(computeMidnightRiverWidth(64)).toBe(52);
    expect(computeMidnightRiverWidth(70)).toBe(58);
    expect(computeMidnightRiverWidth(344)).toBe(280);

    setTheme("midnight");
    setInnerHeight(900);

    for (const cw of [1358, 1359]) {
      setClientWidth(cw);
      const below = render(<ThemeDecor placement="global" />);
      expect(below.container.querySelector('[data-decor-part="midnight-moon"]')).not.toBeNull();
      expect(below.container.querySelector('[data-decor-part="midnight-river-left"]')).toBeNull();
      expect(below.container.querySelector('[data-decor-part="midnight-river-right"]')).toBeNull();
      below.unmount();
    }

    setClientWidth(1360);
    for (const placement of ["global", "hero"] as const) {
      const mounted = render(<ThemeDecor placement={placement} />);
      const leftRiver = mounted.container.querySelector('[data-decor-part="midnight-river-left"]');
      const rightRiver = mounted.container.querySelector('[data-decor-part="midnight-river-right"]');
      expect(leftRiver).not.toBeNull();
      expect(rightRiver).not.toBeNull();
      expect(leftRiver).toHaveAttribute("data-decor-kind", "accent");
      expect(rightRiver).toHaveAttribute("data-decor-kind", "accent");
      expect(leftRiver).toHaveAttribute("viewBox", "0 0 52 480");
      expect(rightRiver).toHaveAttribute("viewBox", "0 0 52 480");
      expect(leftRiver).toHaveAttribute("preserveAspectRatio", "xMinYMax meet");
      expect(rightRiver).toHaveAttribute("preserveAspectRatio", "xMaxYMax meet");
      mounted.unmount();
    }

    const curtain1360 = render(<ThemeDecor placement="curtain" />);
    expect(curtain1360.container.querySelector('[data-decor-part="midnight-river-left"]')).toBeNull();
    expect(curtain1360.container.querySelector('[data-decor-part="midnight-river-right"]')).toBeNull();
    curtain1360.unmount();

    const riverRule = ruleBody(".decor-river");
    expect(riverRule).toMatch(/overflow:\s*hidden/);
    expect(riverRule).toMatch(/bottom:\s*calc\(var\(--decor-band-h\)\s*\*\s*0\.4\)/);
    expect(riverRule).toMatch(/height:\s*min\(52vh,\s*480px\)/);
    expect(riverRule).toMatch(/max-height:\s*calc\(100vh\s*-\s*156px\s*-\s*var\(--decor-band-h\)\s*\*\s*0\.4\)/);

    const circleRe =
      /M\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+m\s+-(\d+(?:\.\d+)?)\s+0\s+a\s+\3\s+\3\s+0\s+1\s+0\s+(\d+(?:\.\d+)?)\s+0\s+a\s+\3\s+\3\s+0\s+1\s+0\s+-\4\s+0/g;
    const parseCircles = (d: string) =>
      [...d.matchAll(circleRe)].map((m) => ({
        cx: Number(m[1]),
        cy: Number(m[2]),
        r: Number(m[3]),
      }));

    const narrow = buildMidnightRiverGeometry(52);
    const wide = buildMidnightRiverGeometry(280);
    for (const [W, geom] of [
      [52, narrow],
      [280, wide],
    ] as const) {
      for (const side of [geom.left, geom.right]) {
        const dust = parseCircles(side.dustD);
        const twA = parseCircles(side.twinkleAD);
        const twB = parseCircles(side.twinkleBD);
        expect(dust).toHaveLength(50);
        expect(twA).toHaveLength(3);
        expect(twB).toHaveLength(3);
        for (const dot of [...dust, ...twA, ...twB]) {
          expect(dot.r).toBeGreaterThanOrEqual(0.6);
          expect(dot.r).toBeLessThanOrEqual(1.6);
          expect(dot.cx).toBeGreaterThanOrEqual(dot.r + 2);
          expect(dot.cx).toBeLessThanOrEqual(W - dot.r - 2);
          expect(dot.cy).toBeGreaterThanOrEqual(dot.r + 2);
          expect(dot.cy).toBeLessThanOrEqual(480 - dot.r - 2);
        }
        for (const el of side.ellipses) {
          const deg = Number(/rotate\((-?\d+(?:\.\d+)?)/.exec(el.transform)?.[1] ?? "0");
          const rad = (deg * Math.PI) / 180;
          const hx = Math.hypot(el.rx * Math.cos(rad), el.ry * Math.sin(rad));
          const hy = Math.hypot(el.rx * Math.sin(rad), el.ry * Math.cos(rad));
          expect(el.cx - hx).toBeGreaterThanOrEqual(0);
          expect(el.cx + hx).toBeLessThanOrEqual(W);
          expect(el.cy - hy).toBeGreaterThanOrEqual(0);
          expect(el.cy + hy).toBeLessThanOrEqual(480);
        }
      }
    }
    // 同一侧星点半径固定，不随 W 变化
    const narrowRadii = [...narrow.left.dustD.matchAll(circleRe)].map((m) => Number(m[3]));
    const wideRadii = [...wide.left.dustD.matchAll(circleRe)].map((m) => Number(m[3]));
    expect(narrowRadii).toEqual(wideRadii);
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
