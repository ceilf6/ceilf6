import { render, screen, waitFor } from "@testing-library/react";
import { AnimatePresence } from "framer-motion";
import { describe, expect, it } from "vitest";
import { PageTransition, usePageSettled } from "./PageTransition";

function SettledProbe({ id = "" }: { id?: string }) {
  return <span data-testid={`settled${id}`}>{String(usePageSettled())}</span>;
}

function Pages({ page }: { page: string }) {
  return (
    <AnimatePresence mode="wait">
      <PageTransition key={page} testId={`page-${page}`}>
        <SettledProbe id={`-${page}`} />
      </PageTransition>
    </AnimatePresence>
  );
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

  it("退场开始后旧页立即回到 false，直到旧页卸载、新页完成入场", async () => {
    const view = render(<Pages page="a" />);
    await waitFor(() => expect(screen.getByTestId("settled-a")).toHaveTextContent("true"), {
      timeout: 2000,
    });
    view.rerender(<Pages page="b" />);
    // 旧页仍在 DOM 中执行退场位移，此时必须为 false
    expect(screen.getByTestId("page-a")).toBeInTheDocument();
    expect(screen.getByTestId("settled-a")).toHaveTextContent("false");
    await waitFor(() => expect(screen.queryByTestId("page-a")).toBeNull(), { timeout: 2000 });
    await waitFor(() => expect(screen.getByTestId("settled-b")).toHaveTextContent("true"), {
      timeout: 2000,
    });
  });

  it("退场中途返回原页（与 App 相同的 mode=\"wait\" 按路径 key）时，重新完成入场前保持 false", async () => {
    const view = render(<Pages page="a" />);
    await waitFor(() => expect(screen.getByTestId("settled-a")).toHaveTextContent("true"), {
      timeout: 2000,
    });
    view.rerender(<Pages page="b" />);
    expect(screen.getByTestId("settled-a")).toHaveTextContent("false");
    // 旧页尚未退场完毕就切回同一路径：同一实例重新进入
    view.rerender(<Pages page="a" />);
    expect(screen.getByTestId("page-a")).toBeInTheDocument();
    expect(screen.getByTestId("settled-a")).toHaveTextContent("false");
    await waitFor(() => expect(screen.getByTestId("settled-a")).toHaveTextContent("true"), {
      timeout: 2000,
    });
    expect(screen.queryByTestId("page-b")).toBeNull();
  });
});
