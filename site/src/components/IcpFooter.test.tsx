import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ICP } from "../data/site";
import { IcpFooter } from "./IcpFooter";

function srgbToLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: number[]): number {
  return (
    0.2126 * srgbToLinear(r) +
    0.7152 * srgbToLinear(g) +
    0.0722 * srgbToLinear(b)
  );
}

function contrastRatio(a: number[], b: number[]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function alphaOver(bottom: number[], top: number[], alpha: number): number[] {
  return bottom.map((c, idx) => top[idx] * alpha + c * (1 - alpha));
}

function parseRgbTriple(vars: Map<string, string>, name: string): number[] {
  const raw = vars.get(`--${name}-rgb`);
  if (!raw) throw new Error(`Missing --${name}-rgb`);
  return raw.split(",").map((part) => Number(part.trim()));
}

function parseRgbaToken(
  vars: Map<string, string>,
  tokenName: string,
): { rgb: number[]; alpha: number } {
  const raw = vars.get(tokenName) ?? "";
  const match =
    /^rgba\(\s*var\(--([a-z0-9-]+)-rgb\)\s*,\s*([0-9.]+)\s*\)$/.exec(raw);
  if (!match) {
    throw new Error(`Unexpected rgba token format for ${tokenName}: ${raw}`);
  }
  return {
    rgb: parseRgbTriple(vars, match[1]),
    alpha: Number(match[2]),
  };
}

function resolveColorVar(vars: Map<string, string>, tokenName: string): number[] {
  const raw = vars.get(tokenName) ?? "";
  const match = /^var\(--([a-z0-9-]+)\)$/.exec(raw);
  if (!match) {
    throw new Error(`Unexpected color alias for ${tokenName}: ${raw}`);
  }
  return parseRgbTriple(vars, match[1]);
}

function loadThemeTokenMaps(): Record<string, Map<string, string>> {
  const tokensPath = resolve(__dirname, "../styles/tokens.css");
  const clean = readFileSync(tokensPath, "utf-8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const parseBlock = (re: RegExp): Map<string, string> => {
    const m = re.exec(clean);
    const out = new Map<string, string>();
    if (!m) return out;
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < clean.length && depth > 0) {
      if (clean[i] === "{") depth += 1;
      else if (clean[i] === "}") depth -= 1;
      i += 1;
    }
    for (const decl of clean.slice(start, i - 1).split(/;(?![^(]*\))/)) {
      const colon = decl.indexOf(":");
      if (colon < 0) continue;
      const prop = decl.slice(0, colon).trim();
      if (!prop.startsWith("--")) continue;
      out.set(prop, decl.slice(colon + 1).trim().replace(/\s+/g, " "));
    }
    return out;
  };
  const root = parseBlock(/(^|\n):root\s*\{/);
  return {
    midnight: new Map(root),
    forest: new Map([
      ...root,
      ...parseBlock(/:root\[data-theme="forest"\]\s*\{/),
    ]),
    shore: new Map([
      ...root,
      ...parseBlock(/:root\[data-theme="shore"\]\s*\{/),
    ]),
  };
}

describe("IcpFooter & 访问统计说明", () => {
  it("renders ICP link, visible disclosure chevron, direct SPA opt-out/opt-in links, scoped IP disclosure, and backup retention notice", () => {
    const { container } = render(<IcpFooter />);

    const icpLink = screen.getByRole("link", { name: ICP.text });
    expect(icpLink).toHaveAttribute("href", ICP.href);

    const details = container.querySelector("details.icp-privacy");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    expect(
      container.querySelector(".icp-privacy-chevron")?.textContent,
    ).toBe("▾");

    const summary = screen.getByText("访问统计说明");
    fireEvent.click(summary);
    expect(details).toHaveAttribute("open");

    const optoutLink = screen.getByRole("link", {
      name: /关闭本浏览器统计/,
    });
    expect(optoutLink).toHaveAttribute("href", "/?wjh_optout=1");

    const optinLink = screen.getByRole("link", {
      name: /恢复统计/,
    });
    expect(optinLink).toHaveAttribute("href", "/?wjh_optout=0");

    const notice = container.querySelector(".icp-privacy-panel");
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("去重访客数（UV）");
    expect(notice?.textContent).toContain("统计采集接口关闭访问日志");
    expect(notice?.textContent).toContain("在线统计库中的原始访问明细保留最近 180 个自然日");
    expect(notice?.textContent).toContain("后端发布与数据库恢复前生成的源站本地全库灾备快照默认合计滚动保留最近 10 份");
    expect(notice?.textContent).toContain("localStorage");
    expect(notice?.textContent).toContain("GPC / DNT");
  });

  it("enforces resting interactive affordance and WCAG AA >= 4.5 contrast across midnight, forest, and shore", () => {
    const footerCss = readFileSync(
      resolve(__dirname, "./IcpFooter.css"),
      "utf-8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");

    const summaryRule = /\.icp-privacy-summary\s*\{([^}]*)\}/.exec(footerCss);
    expect(summaryRule).not.toBeNull();
    const summaryBody = summaryRule?.[1] ?? "";
    expect(summaryBody).toContain("var(--action-btn-fg)");
    expect(summaryBody).toContain("var(--action-btn-bg)");
    expect(summaryBody).toContain("var(--action-btn-border)");
    expect(summaryBody).toContain("cursor: pointer");
    expect(summaryBody).not.toContain("--footer-fg");
    expect(summaryBody).not.toContain("--text-muted");
    expect(summaryBody).not.toMatch(/\bopacity\s*:/);

    const themes = loadThemeTokenMaps();
    for (const [themeName, vars] of Object.entries(themes)) {
      const btnBg = parseRgbaToken(vars, "--action-btn-bg");
      const btnFg = resolveColorVar(vars, "--action-btn-fg");
      const panelBg = parseRgbaToken(vars, "--panel-bg");
      const textMain = parseRgbTriple(vars, "text-main");

      for (const baseName of ["bg-void", "bg-deep", "bg-midnight"]) {
        const baseRgb = parseRgbTriple(vars, baseName);
        const compositedBtnBg = alphaOver(baseRgb, btnBg.rgb, btnBg.alpha);
        const summaryContrast = contrastRatio(compositedBtnBg, btnFg);
        expect(
          summaryContrast,
          `${themeName} .icp-privacy-summary contrast on ${baseName}`,
        ).toBeGreaterThanOrEqual(4.5);

        const compositedPanelBg = alphaOver(
          baseRgb,
          panelBg.rgb,
          panelBg.alpha,
        );
        const bodyContrast = contrastRatio(compositedPanelBg, textMain);
        const linkContrast = contrastRatio(compositedPanelBg, btnFg);
        expect(
          bodyContrast,
          `${themeName} .icp-privacy-panel text contrast on ${baseName}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          linkContrast,
          `${themeName} .icp-privacy-action link contrast on ${baseName}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
