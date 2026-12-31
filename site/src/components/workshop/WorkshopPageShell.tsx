import type { ReactNode } from "react";
import { Link } from "react-router";
import { PageTransition } from "../PageTransition";
import "./WorkshopPageShell.css";

export interface WorkshopPageShellProps {
  testId: string;
  eyebrow: string;
  headline: string;
  subtitle?: string;
  breadcrumbEnd?: ReactNode;
  children: ReactNode;
}

/** 数字工坊二级子页面统一壳层：复用外层容器宽度、返回导航胶囊与渐变标题页眉。 */
export function WorkshopPageShell({
  testId,
  eyebrow,
  headline,
  subtitle,
  breadcrumbEnd,
  children,
}: WorkshopPageShellProps) {
  return (
    <PageTransition testId={testId}>
      <main className="workshop-subpage">
        <div className="workshop-subpage-container">
          <div className="workshop-subpage-breadcrumb">
            <Link to="/workshop" className="workshop-subpage-back-link">
              ← 返回数字工坊
            </Link>
            {breadcrumbEnd}
          </div>

          <header className="workshop-subpage-hero">
            <span className="workshop-subpage-eyebrow">{eyebrow}</span>
            <h1 className="workshop-subpage-headline">{headline}</h1>
            {subtitle && (
              <p className="workshop-subpage-subtitle">{subtitle}</p>
            )}
          </header>

          {children}
        </div>
      </main>
    </PageTransition>
  );
}
