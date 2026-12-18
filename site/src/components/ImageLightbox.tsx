import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./ImageLightbox.css";

/** 灯箱打开期间挂在 <html> 上的状态类（供全站固定定位的主题装饰与下层模态框识别） */
export const LIGHTBOX_OPEN_CLASS = "is-lightbox-open";

export interface ImageLightboxTarget {
  src: string;
  alt: string;
  /** 图片来源的根评论 id：该根评论进入删除终态时容器可据此自动关闭灯箱。 */
  sourceRootId?: number;
}

export interface ImageLightboxProps {
  target: ImageLightboxTarget | null;
  trigger?: HTMLElement | null;
  /** 原触发器已从 DOM 卸载时，在解除背景 inert 后回退聚焦的目标元素。 */
  fallbackFocus?: HTMLElement | (() => HTMLElement | null) | null;
  onClose: () => void;
}

export function ImageLightbox({
  target,
  trigger = null,
  fallbackFocus = null,
  onClose,
}: ImageLightboxProps): ReactNode {
  const [fullSrc, setFullSrc] = useState<string | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const activeTriggerRef = useRef<HTMLElement | null>(null);
  if (target !== null) {
    activeTriggerRef.current = trigger;
  }
  const fallbackRef = useRef(fallbackFocus);
  fallbackRef.current = fallbackFocus;

  const isOpen = target !== null;
  const isFull = target !== null && fullSrc === target.src;

  useEffect(() => {
    if (!isOpen) {
      setFullSrc(null);
      return;
    }

    const background = [...document.body.children].filter(
      (el) => !el.contains(dialogRef.current) && !el.hasAttribute("inert"),
    );
    background.forEach((el) => el.setAttribute("inert", ""));
    document.documentElement.classList.add(LIGHTBOX_OPEN_CLASS);
    closeBtnRef.current?.focus();

    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKey, true);

    return () => {
      document.removeEventListener("keydown", onKey, true);
      background.forEach((el) => el.removeAttribute("inert"));
      document.documentElement.classList.remove(LIGHTBOX_OPEN_CLASS);

      const savedTrigger = activeTriggerRef.current;
      activeTriggerRef.current = null;
      if (savedTrigger && savedTrigger.isConnected) {
        savedTrigger.focus();
        return;
      }
      const rawFallback = fallbackRef.current;
      const fallbackEl =
        typeof rawFallback === "function" ? rawFallback() : rawFallback;
      if (fallbackEl && fallbackEl.isConnected) {
        fallbackEl.focus();
      }
    };
  }, [isOpen]);

  if (!target) return null;

  return createPortal(
    <div
      className={`note-zoom${isFull ? " is-full" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={target.alt || "查看配图"}
      ref={dialogRef}
      onClick={() => onClose()}
    >
      <button
        ref={closeBtnRef}
        type="button"
        className="note-zoom-close"
        aria-label="关闭"
      >
        ×
      </button>
      <button
        type="button"
        className="note-zoom-toggle"
        aria-pressed={isFull}
        aria-label="原尺寸"
        onClick={(event) => {
          event.stopPropagation();
          setFullSrc((prev) => (prev === target.src ? null : target.src));
        }}
      >
        <img src={target.src} alt={target.alt} />
      </button>
      <p className="note-zoom-hint">轻点图片切换原尺寸 · 点空白处关闭</p>
    </div>,
    document.body,
  );
}
