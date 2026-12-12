import { useEffect } from "react";
import { useLocation } from "react-router";
import { schedulePageViewTracking } from "./track";

/**
 * Report page views on SPA pathname transitions.
 * Captures privacy consent at effect fire time and schedules `trackPageView` via `setTimeout(..., 0)`
 * without clearing the timer on cleanup so React `<StrictMode>` double-invocation deduplicates
 * via `lastSentPath` (reporting initial landing once), rapid A -> B -> C navigations report all
 * three pages, and visits initiated while opted out are never retroactively reported.
 */
export function usePageTracking(): void {
  const { pathname } = useLocation();

  useEffect(() => {
    schedulePageViewTracking(pathname);
  }, [pathname]);
}
