import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PageTransition, usePageSettled } from "./PageTransition";

function SettledProbe() {
  return <span data-testid="settled">{String(usePageSettled())}</span>;
}

describe("PageTransition 就绪上下文", () => {
  it("入场位移进行中为 false，入场完成后变为 true", async () => {
    render(
      <PageTransition testId="page-x">
        <SettledProbe />
      </PageTransition>,
    );
    expect(screen.getByTestId("settled")).toHaveTextContent("false");
    // 走真实计时器：framer-motion 的帧循环在模块加载时捕获了真实 requestAnimationFrame
    await waitFor(() => expect(screen.getByTestId("settled")).toHaveTextContent("true"), {
      timeout: 2000,
    });
  });

  it("不在 PageTransition 内时读到默认值 true", () => {
    render(<SettledProbe />);
    expect(screen.getByTestId("settled")).toHaveTextContent("true");
  });
});
