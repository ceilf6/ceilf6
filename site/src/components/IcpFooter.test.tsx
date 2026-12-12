import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ICP } from "../data/site";
import { IcpFooter } from "./IcpFooter";

describe("IcpFooter & 访问统计说明", () => {
  it("renders ICP link and expandable privacy notice covering counted fields, non-collected items, opt-out, and 180-day retention", () => {
    const { container } = render(<IcpFooter />);

    const icpLink = screen.getByRole("link", { name: ICP.text });
    expect(icpLink).toHaveAttribute("href", ICP.href);

    const details = container.querySelector("details.icp-privacy");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");

    const summary = screen.getByText("访问统计说明");
    fireEvent.click(summary);
    expect(details).toHaveAttribute("open");

    const notice = screen.getByText(/原始访问明细保留最近 180 个自然日/);
    expect(notice).toBeInTheDocument();
    expect(notice.textContent).toContain("去重访客数（UV）");
    expect(notice.textContent).toContain("不持久化原始 IP");
    expect(notice.textContent).toContain("GPC / DNT");
    expect(notice.textContent).toContain("?wjh_optout=1");
  });
});
