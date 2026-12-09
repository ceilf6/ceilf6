import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  TOAST_DEFAULT_DURATION_MS,
  ToastProvider,
  useToast,
  type ToastInput,
} from "./ToastProvider";

const toastCss = readFileSync(
  resolve(process.cwd(), "src/components/ToastProvider.css"),
  "utf8",
);

function ToastHarness({
  onReady,
}: {
  onReady?: (api: ReturnType<typeof useToast>) => void;
}) {
  const api = useToast();
  onReady?.(api);
  return (
    <div>
      <button
        type="button"
        onClick={() => api.showToast({ tone: "ok", text: "签名配置已保存并实时生效。" })}
      >
        show-ok
      </button>
      <button
        type="button"
        onClick={() => api.showToast({ tone: "error", text: "网络开小差了" })}
      >
        show-error
      </button>
      <button
        type="button"
        onClick={() => api.showToast({ tone: "info", text: "普通提示信息" })}
      >
        show-info
      </button>
      <button type="button" onClick={() => api.clearToasts()}>
        clear-all
      </button>
    </div>
  );
}

describe("ToastProvider 全站顶部悬浮通知", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("挂载即常驻双 live region 容器，渲染 ok/error/info 三态且条目不重复挂 aria-live", () => {
    render(
      <ToastProvider>
        <ToastHarness />
      </ToastProvider>,
    );

    const viewport = screen.getByTestId("site-toast-viewport");
    const politeRegion = viewport.querySelector('[role="status"][aria-live="polite"]');
    const assertiveRegion = viewport.querySelector('[role="alert"][aria-live="assertive"]');
    expect(politeRegion).not.toBeNull();
    expect(assertiveRegion).not.toBeNull();
    expect(screen.queryAllByTestId("site-toast")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "show-ok" }));
    fireEvent.click(screen.getByRole("button", { name: "show-info" }));
    fireEvent.click(screen.getByRole("button", { name: "show-error" }));

    const items = screen.getAllByTestId("site-toast");
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(item.hasAttribute("aria-live")).toBe(false);
    }
    expect(politeRegion?.textContent).toContain("签名配置已保存并实时生效。");
    expect(politeRegion?.textContent).toContain("普通提示信息");
    expect(politeRegion?.querySelector(".site-toast--info")).not.toBeNull();
    expect(assertiveRegion?.textContent).toContain("网络开小差了");
  });

  it("默认 4500ms 自动移除，支持悬停暂停/恢复、聚焦暂停/恢复与手动关闭", () => {
    vi.useFakeTimers();
    render(
      <ToastProvider>
        <ToastHarness />
      </ToastProvider>,
    );

    // 1) 自动移除
    fireEvent.click(screen.getByRole("button", { name: "show-ok" }));
    expect(screen.getByTestId("site-toast")).toHaveTextContent(
      "签名配置已保存并实时生效。",
    );
    act(() => {
      vi.advanceTimersByTime(TOAST_DEFAULT_DURATION_MS - 100);
    });
    expect(screen.getByTestId("site-toast")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.queryByTestId("site-toast")).toBeNull();

    // 2) 悬停暂停与移出按剩余时长恢复
    fireEvent.click(screen.getByRole("button", { name: "show-ok" }));
    const hoveredToast = screen.getByTestId("site-toast");
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    fireEvent.mouseEnter(hoveredToast);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("site-toast")).toBeInTheDocument();

    fireEvent.mouseLeave(hoveredToast);
    act(() => {
      vi.advanceTimersByTime(2400);
    });
    expect(screen.getByTestId("site-toast")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.queryByTestId("site-toast")).toBeNull();

    // 3) 键盘聚焦暂停、失焦恢复，以及手动点击关闭立即移除
    fireEvent.click(screen.getByRole("button", { name: "show-error" }));
    const focusedToast = screen.getByTestId("site-toast");
    const closeBtn = screen.getByRole("button", { name: "关闭提示" });
    fireEvent.focus(closeBtn);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(focusedToast).toBeInTheDocument();

    fireEvent.blur(closeBtn, { relatedTarget: document.body });
    fireEvent.click(closeBtn);
    expect(screen.queryByTestId("site-toast")).toBeNull();
  });

  it("混合 tone 下按统一队列去重刷新移至队尾、暂停态刷新保持暂停，超出 3 条淘汰队首", () => {
    vi.useFakeTimers();
    let api!: ReturnType<typeof useToast>;
    render(
      <ToastProvider>
        <ToastHarness onReady={(ctx) => (api = ctx)} />
      </ToastProvider>,
    );

    const push = (input: ToastInput) => {
      act(() => {
        api.showToast(input);
      });
    };

    push({ tone: "ok", text: "第一条成功" });
    push({ tone: "error", text: "第二条错误" });
    push({ tone: "info", text: "第三条普通" });
    expect(screen.getAllByTestId("site-toast")).toHaveLength(3);

    // 暂停第一条后以同 tone 同 text 刷新：移至统一队列队尾并保持暂停态
    const firstToast = screen.getByText("第一条成功").closest('[data-testid="site-toast"]')!;
    fireEvent.mouseEnter(firstToast);
    push({ tone: "ok", text: "第一条成功" });
    expect(screen.getAllByTestId("site-toast")).toHaveLength(3);

    // 再新增第 4 条时，队首（已被移到前面的「第二条错误」）被淘汰，「第一条成功」保留
    push({ tone: "ok", text: "第四条成功" });
    expect(screen.queryByText("第二条错误")).toBeNull();
    expect(screen.getByText("第一条成功")).toBeInTheDocument();
    expect(screen.getByText("第三条普通")).toBeInTheDocument();
    expect(screen.getByText("第四条成功")).toBeInTheDocument();

    // 推进超过默认时长后，悬停暂停中的「第一条成功」依然存活，其余两条已收起
    act(() => {
      vi.advanceTimersByTime(TOAST_DEFAULT_DURATION_MS + 500);
    });
    expect(screen.getByText("第一条成功")).toBeInTheDocument();
    expect(screen.queryByText("第三条普通")).toBeNull();
    expect(screen.queryByText("第四条成功")).toBeNull();
  });

  it("sessionKey 在任意方向变化（A→B、A→null、null→A）时立即清空所有 Toast", () => {
    const { rerender } = render(
      <ToastProvider sessionKey={7}>
        <ToastHarness />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "show-ok" }));
    expect(screen.getByTestId("site-toast")).toBeInTheDocument();

    // A -> B
    rerender(
      <ToastProvider sessionKey={8}>
        <ToastHarness />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("site-toast")).toBeNull();

    // B -> null
    fireEvent.click(screen.getByRole("button", { name: "show-error" }));
    expect(screen.getByTestId("site-toast")).toBeInTheDocument();
    rerender(
      <ToastProvider sessionKey={null}>
        <ToastHarness />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("site-toast")).toBeNull();

    // null -> A
    fireEvent.click(screen.getByRole("button", { name: "show-info" }));
    expect(screen.getByTestId("site-toast")).toBeInTheDocument();
    rerender(
      <ToastProvider sessionKey={9}>
        <ToastHarness />
      </ToastProvider>,
    );
    expect(screen.queryByTestId("site-toast")).toBeNull();
  });

  it("支持 hideSiteHeader 紧凑定位、无 Provider 安全降级与 CSS 令牌/指针交互守卫", () => {
    // 1) 无 Provider 安全降级
    const { unmount } = render(<ToastHarness />);
    expect(() =>
      fireEvent.click(screen.getByRole("button", { name: "show-ok" })),
    ).not.toThrow();
    unmount();

    // 2) hideSiteHeader 应用无顶栏样式类
    render(
      <ToastProvider hideSiteHeader>
        <ToastHarness />
      </ToastProvider>,
    );
    expect(screen.getByTestId("site-toast-viewport")).toHaveClass(
      "site-toasts--no-header",
    );

    // 3) CSS 守卫：零裸色值、显式 pointer-events: auto、关键帧无 pointer-events: none
    expect(toastCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(toastCss).not.toMatch(/\brgba?\(\s*\d+/i);
    expect(toastCss).not.toMatch(/\bhsla?\(\s*\d+/i);
    expect(toastCss).toMatch(/\.site-toast\s*\{[^}]*pointer-events:\s*auto/s);
    expect(toastCss).not.toMatch(/@keyframes[\s\S]*pointer-events:\s*none/i);
  });

  it("ToastProvider 卸载时自动取消全部活动定时器，卸载后推进时钟无残留回调", () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <ToastProvider>
        <ToastHarness />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "show-ok" }));
    fireEvent.click(screen.getByRole("button", { name: "show-error" }));
    expect(screen.getAllByTestId("site-toast")).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(2);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => {
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
    }).not.toThrow();
  });
});
