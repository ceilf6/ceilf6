import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import Creation from "./Creation";

const creationCss = readFileSync(
  resolve(process.cwd(), "src/pages/Creation.css"),
  "utf8",
);

describe("Creation 研究创作总览页", () => {
  it("渲染标题、设置 document.title，并展示指向 /creation/online 的实时同步入口卡片", () => {
    render(
      <MemoryRouter initialEntries={["/creation"]}>
        <Creation />
      </MemoryRouter>,
    );

    expect(document.title).toBe("王景宏 · 研究创作");
    expect(screen.getByRole("heading", { level: 1, name: "研究创作" })).toBeInTheDocument();

    const card = screen.getByTestId("creation-card-online");
    expect(card).toHaveAttribute("href", "/creation/online");
    expect(card).toHaveTextContent("实时同步");
  });

  it("Creation.css 100% 复用 tokens.css 变量且保持二级页标准顶部留白", () => {
    expect(creationCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(creationCss).not.toMatch(/\brgba?\(\s*\d+/i);
    expect(creationCss).not.toMatch(/\bhsla?\(\s*\d+/i);
    expect(creationCss).toContain("calc(var(--site-header-h) + 32px)");
  });
});
