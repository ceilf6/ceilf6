import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ImageLightbox, type ImageLightboxTarget } from "./ImageLightbox";

describe("ImageLightbox 共享全屏无障碍灯箱", () => {
  it("打开时挂载 .note-zoom、标记 is-lightbox-open、切换原尺寸并在关闭后恢复 inert 与触发器焦点", () => {
    function Harness() {
      const [state, setState] = useState<{
        target: ImageLightboxTarget;
        trigger: HTMLElement | null;
      } | null>(null);
      return (
        <div>
          <button
            type="button"
            onClick={(event) =>
              setState({
                target: {
                  src: "/api/comments/images/" + "a".repeat(32) + ".webp",
                  alt: "评论截图一",
                },
                trigger: event.currentTarget,
              })
            }
          >
            打开灯箱
          </button>
          <ImageLightbox
            target={state?.target ?? null}
            trigger={state?.trigger ?? null}
            onClose={() => setState(null)}
          />
        </div>
      );
    }

    const { container } = render(<Harness />);
    const openBtn = screen.getByRole("button", { name: "打开灯箱" });
    openBtn.focus();
    fireEvent.click(openBtn);

    expect(document.documentElement).toHaveClass("is-lightbox-open");
    const dialog = screen.getByRole("dialog", { name: "评论截图一" });
    expect(dialog).toHaveClass("note-zoom");
    expect(container).toHaveAttribute("inert");

    const closeBtn = screen.getByRole("button", { name: "关闭" });
    expect(closeBtn).toHaveFocus();

    const toggleBtn = screen.getByRole("button", { name: "原尺寸" });
    expect(toggleBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggleBtn);
    expect(dialog).toHaveClass("is-full");
    expect(toggleBtn).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(closeBtn);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.documentElement).not.toHaveClass("is-lightbox-open");
    expect(container).not.toHaveAttribute("inert");
    expect(openBtn).toHaveFocus();
  });

  it("触发器在灯箱打开期间已从 DOM 卸载时，在解除 inert 后自动回退聚焦 fallbackFocus", () => {
    const focusOrder: string[] = [];

    function Harness() {
      const [showTrigger, setShowTrigger] = useState(true);
      const [target, setTarget] = useState<ImageLightboxTarget | null>(null);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      const fallbackRef = useRef<HTMLButtonElement>(null);
      const wrapperRef = useRef<HTMLDivElement>(null);

      return (
        <div ref={wrapperRef} data-testid="outer-panel">
          {showTrigger ? (
            <button
              ref={(el) => {
                if (el) triggerRef.current = el;
              }}
              type="button"
              onClick={() => setTarget({ src: "/x.webp", alt: "临时图" })}
            >
              临时缩略图
            </button>
          ) : null}
          <button
            ref={fallbackRef}
            type="button"
            onFocus={() => {
              const hasInert = Boolean(
                wrapperRef.current?.closest("[inert]"),
              );
              focusOrder.push(hasInert ? "focused-while-inert" : "focused-after-inert-removed");
            }}
          >
            面板关闭按钮
          </button>
          <button type="button" onClick={() => setShowTrigger(false)}>
            卸载原触发器
          </button>
          <ImageLightbox
            target={target}
            trigger={triggerRef.current}
            fallbackFocus={() => fallbackRef.current}
            onClose={() => setTarget(null)}
          />
        </div>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "临时缩略图" }));
    expect(screen.getByRole("dialog", { name: "临时图" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "卸载原触发器" }));
    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "面板关闭按钮" })).toHaveFocus();
    expect(focusOrder).toEqual(["focused-after-inert-removed"]);
  });

  it("叠层模态隔离：外层模态已加 inert 并监听 Escape 时，按一次 Escape 仅关闭灯箱且保留外层模态及其背景 inert", () => {
    function StackedModalHarness() {
      const [modalOpen, setModalOpen] = useState(true);
      const [lightbox, setLightbox] = useState<ImageLightboxTarget | null>(null);
      const modalRef = useRef<HTMLDivElement>(null);
      const thumbRef = useRef<HTMLButtonElement>(null);

      useEffect(() => {
        if (!modalOpen) return;
        const bg = [...document.body.children].filter(
          (el) => !el.contains(modalRef.current) && !el.hasAttribute("inert"),
        );
        bg.forEach((el) => el.setAttribute("inert", ""));
        const onKey = (e: KeyboardEvent) => {
          if (e.key === "Escape") setModalOpen(false);
        };
        document.addEventListener("keydown", onKey);
        return () => {
          document.removeEventListener("keydown", onKey);
          bg.forEach((el) => el.removeAttribute("inert"));
        };
      }, [modalOpen]);

      return (
        <div data-testid="page-background">
          页面背景
          {modalOpen
            ? createPortal(
                <div
                  ref={modalRef}
                  role="dialog"
                  aria-label="外层评论详情"
                  data-testid="outer-modal"
                >
                  <button
                    ref={thumbRef}
                    type="button"
                    onClick={() =>
                      setLightbox({ src: "/reply.webp", alt: "回复配图" })
                    }
                  >
                    查看回复配图
                  </button>
                </div>,
                document.body,
              )
            : null}
          <ImageLightbox
            target={lightbox}
            trigger={thumbRef.current}
            onClose={() => setLightbox(null)}
          />
        </div>
      );
    }

    const { container } = render(<StackedModalHarness />);
    expect(container).toHaveAttribute("inert");

    const thumbBtn = screen.getByRole("button", { name: "查看回复配图" });
    fireEvent.click(thumbBtn);

    expect(screen.getByRole("dialog", { name: "回复配图" })).toBeInTheDocument();
    expect(screen.getByTestId("outer-modal")).toHaveAttribute("inert");

    // 第一次按 Escape：只关闭灯箱，外层模态保持打开且原本对页面根设置的 inert 不被误清！
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "回复配图" })).toBeNull();
    expect(screen.getByTestId("outer-modal")).toBeInTheDocument();
    expect(screen.getByTestId("outer-modal")).not.toHaveAttribute("inert");
    expect(container).toHaveAttribute("inert");
    expect(thumbBtn).toHaveFocus();

    // 第二次按 Escape：外层模态正常关闭并清理页面根 inert
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("outer-modal")).toBeNull();
    expect(container).not.toHaveAttribute("inert");
  });
});
