/**
 * P4-P54 — presentation helpers for dashboard.metrics (pure, no React).
 *
 * The KPI cards and the trend chart both read the single server source
 * (server/dashboardMetrics.ts). Nothing here estimates a value: a null delta
 * stays null ("Collecting…"), and days before the first snapshot stay empty.
 */
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";

export type DashboardMetricsData = inferRouterOutputs<AppRouter>["dashboard"]["metrics"];
export type DashboardRangeKey = DashboardMetricsData["range"];
export type ChartMetric = "active" | "new" | "completed";

export const RANGE_OPTIONS: Array<{ value: DashboardRangeKey; label: string; long: string }> = [
  { value: "30d", label: "30d", long: "last 30 days" },
  { value: "90d", label: "90d", long: "last 90 days" },
  { value: "12m", label: "12m", long: "last 12 months" },
];

export const METRIC_OPTIONS: Array<{ value: ChartMetric; label: string; short: string; series: string }> = [
  { value: "active", label: "Active Patients", short: "Active", series: "Active patients" },
  { value: "new", label: "New Patients (first visit)", short: "New", series: "New patients (first visit)" },
  { value: "completed", label: "Completed Patients", short: "Completed", series: "Completed patients" },
];

export interface TrendDelta {
  delta_abs: number | null;
  delta_pct: number | null;
  direction: "up" | "down" | "flat" | null;
  good_when: "up" | "down";
}

export type DeltaTone = "good" | "bad" | "flat";

/** Colour meaning from the endpoint's good_when; flat is always muted. */
export function deltaTone(direction: "up" | "down" | "flat", goodWhen: "up" | "down"): DeltaTone {
  if (direction === "flat") return "flat";
  return direction === goodWhen ? "good" : "bad";
}

export function deltaGlyph(direction: "up" | "down" | "flat"): string {
  return direction === "up" ? "↑" : direction === "down" ? "↓" : "→";
}

/** "+9", "−2" (true minus), "0". */
export function formatSigned(n: number): string {
  if (n > 0) return `+${n.toLocaleString("en-US")}`;
  if (n < 0) return `−${Math.abs(n).toLocaleString("en-US")}`;
  return "0";
}

/** Badge text: "4.1%" (glyph carries the sign); base 0 → "+N" only. */
export function deltaBadgeText(d: Pick<TrendDelta, "delta_abs" | "delta_pct">): string {
  if (d.delta_pct !== null) return `${Math.abs(d.delta_pct).toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
  return formatSigned(d.delta_abs ?? 0);
}

export function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const fmt = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts });
const LONG = fmt({ month: "short", day: "numeric", year: "numeric" });
const SHORT = fmt({ month: "short", day: "numeric" });
const MONTH = fmt({ month: "short" });
const WEEKDAY = fmt({ weekday: "short", month: "short", day: "numeric" });
const asDate = (iso: string) => new Date(`${iso}T00:00:00Z`);

/** "Dec 6, 2026" */
export const formatLongDate = (iso: string) => LONG.format(asDate(iso));
/** "Dec 6" */
export const formatShortDate = (iso: string) => SHORT.format(asDate(iso));
/** "Tue, Dec 9" */
export const formatWeekdayDate = (iso: string) => WEEKDAY.format(asDate(iso));
export const formatAxisDate = (iso: string, range: DashboardRangeKey) =>
  range === "12m" ? MONTH.format(asDate(iso)) : SHORT.format(asDate(iso));

/** Tooltip text for the "Collecting…" state. */
export function collectingTooltip(historyStartsOn: string | null): string {
  if (!historyStartsOn) return "Week-over-week change starts 7 days after daily history begins.";
  return `Week-over-week change starts on ${formatLongDate(addDaysIso(historyStartsOn, 7))}`;
}

export function rangeStartIso(today: string, range: DashboardRangeKey): string {
  return addDaysIso(today, range === "30d" ? -29 : range === "90d" ? -89 : -364);
}

export interface ChartRow { date: string; value: number | null }

export interface ChartModel {
  rows: ChartRow[];
  /** Points with a real value. */
  points: Array<{ date: string; value: number }>;
  /** Shaded "no history" span (inclusive), Active / Completed only. */
  noHistory: { from: string; to: string } | null;
  latest: { date: string; value: number } | null;
  min: { date: string; value: number } | null;
  max: { date: string; value: number } | null;
}

/**
 * One row per calendar day of the range. Active / Completed come from daily
 * snapshots; today's point is the live KPI value (same number the card shows).
 * Days before history_starts_on are null (no line, no zeros) and shaded.
 * New patients come from visits, so every day has a real count (missing = 0).
 */
export function buildChartModel(data: DashboardMetricsData, metric: ChartMetric): ChartModel {
  const { today, range, series, kpis } = data;
  const from = rangeStartIso(today, range);
  const byDay = new Map<string, number>();
  let noHistory: ChartModel["noHistory"] = null;

  if (metric === "new") {
    for (const p of series.new) byDay.set(p.date, p.value);
  } else {
    const src = metric === "active" ? series.active : series.completed;
    for (const p of src) byDay.set(p.date, p.value);
    const live = metric === "active" ? kpis.active_patients : kpis.completed_patients;
    if (live) byDay.set(today, live.value);
    const starts = series.history_starts_on;
    if (!starts || starts > from) {
      const to = addDaysIso(starts && starts <= today ? starts : today, -1);
      if (to >= from) noHistory = { from, to };
    }
  }

  const rows: ChartRow[] = [];
  for (let d = from; d <= today; d = addDaysIso(d, 1)) {
    const inGap = noHistory !== null && d <= noHistory.to;
    const v = byDay.get(d);
    rows.push({ date: d, value: inGap ? null : v ?? (metric === "new" ? 0 : null) });
  }
  const points = rows.filter((r): r is { date: string; value: number } => r.value !== null);
  const pick = (better: (a: number, b: number) => boolean) =>
    points.reduce<{ date: string; value: number } | null>((acc, p) => (acc === null || better(p.value, acc.value) ? p : acc), null);
  return {
    rows,
    points,
    noHistory,
    latest: points.length ? points[points.length - 1] : null,
    min: pick((a, b) => a < b),
    max: pick((a, b) => a > b),
  };
}

/** Text alternative for the chart (min / max / latest). */
export function chartSummary(model: ChartModel, metric: ChartMetric, range: DashboardRangeKey): string {
  const name = METRIC_OPTIONS.find(m => m.value === metric)!.series;
  const span = RANGE_OPTIONS.find(r => r.value === range)!.long;
  if (!model.latest || !model.min || !model.max) return `${name}, ${span}: no data yet.`;
  const n = (v: number) => v.toLocaleString("en-US");
  let text = `${name}, ${span}: latest ${n(model.latest.value)} on ${formatLongDate(model.latest.date)}; ` +
    `lowest ${n(model.min.value)} on ${formatLongDate(model.min.date)}; highest ${n(model.max.value)} on ${formatLongDate(model.max.date)}.`;
  if (model.noHistory) text += ` No history before ${formatLongDate(addDaysIso(model.noHistory.to, 1))}.`;
  return text;
}

/** "Tue, Dec 9 · Active patients 441" */
export function tooltipText(date: string, metric: ChartMetric, value: number): string {
  const name = METRIC_OPTIONS.find(m => m.value === metric)!.series;
  return `${formatWeekdayDate(date)} · ${name} ${value.toLocaleString("en-US")}`;
}
