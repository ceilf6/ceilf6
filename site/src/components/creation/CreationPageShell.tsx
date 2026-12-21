import type { ReactNode } from "react";
import { Link } from "react-router";
import { PageTransition } from "../PageTransition";
import "./CreationPageShell.css";

export interface CreationPageShellProps {
  readonly testId: string;
  readonly backTo: string;
  readonly backLabel: string;
  readonly navActions?: ReactNode;
  readonly afterMain?: ReactNode;
  readonly children: ReactNode;
}

/**
 * 研究创作栏目二级页面共享壳层：统一提供 PageTransition、顶部返回胶囊栏与主容器宽度/留白。
 */
export function CreationPageShell({
  testId,
  backTo,
  backLabel,
  navActions,
  afterMain,
  children,
}: CreationPageShellProps) {
  const hasNavActions =
    navActions !== undefined && navActions !== null && navActions !== false;

  return (
    <PageTransition testId={testId}>
      <main className="creation-session-page">
        <div className="creation-session-inner">
          <div className="creation-session-navrow">
            <Link to={backTo} className="creation-session-back">
              {backLabel}
            </Link>
            {hasNavActions && (
              <div className="creation-session-nav-actions">{navActions}</div>
            )}
          </div>
          {children}
        </div>
      </main>
      {afterMain}
    </PageTransition>
  );
}
