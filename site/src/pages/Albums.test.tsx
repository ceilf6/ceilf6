import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { albums } from "../data/albums";
import Albums from "./Albums";

describe("Albums 光影图册独立页", () => {
  it("复用瀑布流渲染光影图册标题、全部图片并设置浏览器标题", () => {
    render(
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
    expect(document.title).toBe("王景宏 · 光影图册");
  });
});
