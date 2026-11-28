import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { readmeCards, type ReadmeCard } from "../data/site";
import { attachTilt } from "../fx/tilt";
import { parseAndSanitizeCardSvg } from "./readmeCardSvg";
import "./ReadmeCards.css";

type LoadState = "loading" | "loaded" | "error";

/** 旧站 setupReadmeCardLoading 的等价实现：类名沿用 is-loading/is-loaded/is-error，
    内联 SVG opacity 由 CSS 按状态类驱动；loader 节点始终挂载，靠 CSS 淡出。 */
function Card({ card }: { card: ReadmeCard }) {
  const [state, setState] = useState<LoadState>("loading");
  const ref = useRef<HTMLAnchorElement>(null);
  const svgHostRef = useRef<HTMLSpanElement>(null);

  // tilt 是纯视觉增强:href/顺序/external 语义零改动
  useEffect(() => (ref.current ? attachTilt(ref.current) : undefined), []);

  useEffect(() => {
    const controller = new AbortController();
    setState("loading");
    svgHostRef.current?.replaceChildren();

    void (async () => {
      try {
        const res = await fetch(card.img, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!res.ok) {
          svgHostRef.current?.replaceChildren();
          setState("error");
          return;
        }
        const raw = await res.text();
        if (controller.signal.aborted) return;
        const sanitized = parseAndSanitizeCardSvg(raw);
        if (!sanitized) {
          svgHostRef.current?.replaceChildren();
          setState("error");
          return;
        }
        const imported = document.importNode(sanitized, true);
        svgHostRef.current?.replaceChildren(imported);
        setState("loaded");
      } catch {
        if (controller.signal.aborted) return;
        svgHostRef.current?.replaceChildren();
        setState("error");
      }
    })();

    return () => {
      controller.abort();
    };
  }, [card.img]);

  const content = (
    <>
      <span className="readme-card-loader" aria-hidden="true">
        {state === "loading" ? "加载中" : state === "error" ? "加载失败" : null}
      </span>
      <span ref={svgHostRef} className="readme-card-graphic" aria-hidden="true" />
    </>
  );

  const className = `readme-card is-${state}`;

  return card.external ? (
    <a
      ref={ref}
      className={className}
      href={card.href}
      aria-label={card.alt}
      target="_blank"
      rel="noopener noreferrer"
    >
      {content}
    </a>
  ) : (
    <Link ref={ref} className={className} to={card.href} aria-label={card.alt}>
      {content}
    </Link>
  );
}

export function ReadmeCards() {
  return (
    <div className="readme-cards">
      {readmeCards.map((card) => (
        <Card key={card.href} card={card} />
      ))}
    </div>
  );
}
