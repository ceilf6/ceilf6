import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import Workshop from "./Workshop";

const workshopCss = readFileSync(
  resolve(process.cwd(), "src/pages/Workshop.css"),
  "utf8",
);

describe("Workshop 数字工坊页", () => {
  it("渲染标题、设置 document.title，并展示指向 /workshop/tokensig 的 tokenSig 主推卡片", () => {
    render(
      <MemoryRouter initialEntries={["/workshop"]}>
        <Workshop />
      </MemoryRouter>,
    );

    expect(document.title).toBe("王景宏 · 数字工坊");
    expect(screen.getByRole("heading", { level: 1, name: "数字工坊" })).toBeInTheDocument();

    const card = screen.getByTestId("workshop-card-tokensig");
    expect(card).toHaveAttribute("href", "/workshop/tokensig");
    expect(card).toHaveTextContent("tokenSig · 飞书 AI Token 实时签名");

    const wrappedCard = screen.getByTestId("workshop-card-git-wrapped");
    expect(wrappedCard).toHaveAttribute("href", "/workshop/git-wrapped");
    expect(wrappedCard).toHaveTextContent("GitHub 年度总结");
    expect(wrappedCard.textContent).not.toContain("朋友圈");
  });

  it("Workshop.css 全部颜色复用 tokens.css 变量，不含裸十六进制或裸 rgb/hsl 色值", () => {
    expect(workshopCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(workshopCss).not.toMatch(/\brgba?\(\s*\d+/i);
    expect(workshopCss).not.toMatch(/\bhsla?\(\s*\d+/i);
    expect(workshopCss).toContain("calc(var(--site-header-h) + 32px)");
  });
});
