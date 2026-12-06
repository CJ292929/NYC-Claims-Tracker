/**
 * P4-P56 — data freshness for the dashboard: refetch when the window regains
 * focus and every 5 minutes while the tab is visible. Definitions unchanged.
 */
export const LIVE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

export const LIVE_DASHBOARD_QUERY = {
  refetchOnWindowFocus: true,
  refetchInterval: LIVE_REFRESH_INTERVAL_MS,
  refetchIntervalInBackground: false,
} as const;
