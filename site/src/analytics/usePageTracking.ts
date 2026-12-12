import { useEffect } from "react";
import { useLocation } from "react-router";
import { trackPageView } from "./track";

/**
 * Report page views on SPA pathname transitions.
 * Schedules `trackPageView(pathname)` via `setTimeout(..., 0)` without clearing the timer
 * on cleanup so React `<StrictMode>` double-invocation deduplicates via `lastSentPath`
 * (reporting the initial landing page exactly once) and rapid A -> B -> C navigations
 * report all three pages in order.
 */
export function usePageTracking(): void {
  const { pathname } = useLocation();

  useEffect(() => {
    setTimeout(() => {
      void trackPageView(pathname);
    }, 0);
  }, [pathname]);
}
