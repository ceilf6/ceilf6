import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { albums } from "../data/albums";
import { formatGalleryDate } from "../data/awards";
import Albums from "./Albums";

describe("Albums 光影图册独立页", () => {
  it("复用瀑布流渲染光影图册标题、全部图片、下方独立日期图注条并设置浏览器标题", () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/albums"]}>
        <Albums />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("page-albums")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "光影图册" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("img")).toHaveLength(albums.length);
    expect(screen.getByAltText(albums[0].alt)).toBeInTheDocument();

    // 画廊卡片下方独立图注条仅极简展示点分日期，不叠文字标题
    const formatted = formatGalleryDate(albums[0].date);
    const metaEl = container.querySelector(".card.has-meta .card-meta");
    expect(metaEl).not.toBeNull();
    expect(metaEl?.textContent).toBe(formatted);
    const timeEl = metaEl?.querySelector("time.card-date");
    expect(timeEl).toHaveAttribute("datetime", albums[0].date);
    expect(document.title).toBe("王景宏 · 光影图册");
  });
});
