/**
 * P4-P54 — presentation helpers for dashboard.metrics (pure, no React).
 *
 * The KPI cards and the trend chart both read the single server source
 * (server/dashboardMetrics.ts). Nothing here estimates a value: a null delta
 * stays null ("Collecting…"). Days before the first snapshot show the server's
 * estimate from records (flagged, drawn dashed) or stay empty when none exists.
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

export interface ChartRow {
  date: string;
  /** Real value: daily snapshot (or today's live KPI), or the New Patients count. Drawn solid. */
  value: number | null;
  /** Estimated from records (days before the first snapshot). Drawn dashed. The first real
   *  day repeats the real value here so the dashed line joins the solid one. */
  estimated: number | null;
  /** True when this day's shown value is an estimate. */
  isEstimated: boolean;
}

export interface ChartPoint { date: string; value: number; estimated: boolean }

export interface ChartModel {
  rows: ChartRow[];
  /** Points with a value (real or estimated). */
  points: ChartPoint[];
  /** Shaded "no history" span (inclusive), Active / Completed only, where neither
   *  an estimate nor a snapshot exists. */
  noHistory: { from: string; to: string } | null;
  /** Estimated span (inclusive), Active / Completed only. */
  estimatedSpan: { from: string; to: string } | null;
  latest: ChartPoint | null;
  min: ChartPoint | null;
  max: ChartPoint | null;
}

export const ESTIMATED_LABEL = "Estimated from records";
export const SNAPSHOT_LABEL = "Daily snapshot";

/**
 * One row per calendar day of the range. Active / Completed come from daily
 * snapshots; today's point is the live KPI value (same number the card shows).
 * Days before history_starts_on use the server's estimate from records when it
 * has one (flagged, drawn dashed); days with neither stay null and shaded.
 * New patients come from visits, so every day has a real count (missing = 0).
 * Estimates are chart-only: no delta reads them.
 */
export function buildChartModel(data: DashboardMetricsData, metric: ChartMetric): ChartModel {
  const { today, range, series, kpis } = data;
  const from = rangeStartIso(today, range);
  const byDay = new Map<string, number>();
  const estByDay = new Map<string, number>();
  let noHistory: ChartModel["noHistory"] = null;
  let estimatedSpan: ChartModel["estimatedSpan"] = null;

  if (metric === "new") {
    for (const p of series.new) byDay.set(p.date, p.value);
  } else {
    const src = metric === "active" ? series.active : series.completed;
    for (const p of src) byDay.set(p.date, p.value);
    const live = metric === "active" ? kpis.active_patients : kpis.completed_patients;
    if (live) byDay.set(today, live.value);
    const starts = series.history_starts_on;
    const est = (metric === "active" ? series.active_estimated : series.completed_estimated) ?? [];
    for (const p of est) {
      // Never on or after the first real snapshot; never over a real value.
      if (p.date < from || p.date > today || (starts && p.date >= starts) || byDay.has(p.date)) continue;
      estByDay.set(p.date, p.value);
    }
    const estDays = Array.from(estByDay.keys()).sort();
    if (estDays.length) estimatedSpan = { from: estDays[0], to: estDays[estDays.length - 1] };
    const realFrom = starts && starts <= today ? starts : today;
    const covered = estimatedSpan && estimatedSpan.from < realFrom ? estimatedSpan.from : realFrom;
    if (covered > from) noHistory = { from, to: addDaysIso(covered, -1) };
  }

  const rows: ChartRow[] = [];
  let prevEstimated = false;
  for (let d = from; d <= today; d = addDaysIso(d, 1)) {
    const inGap = noHistory !== null && d <= noHistory.to;
    const est = estByDay.get(d);
    if (!inGap && est !== undefined) {
      rows.push({ date: d, value: null, estimated: est, isEstimated: true });
      prevEstimated = true;
      continue;
    }
    const v = inGap ? null : byDay.get(d) ?? (metric === "new" ? 0 : null);
    // Bridge: the first real point after an estimate also starts the dashed line's end.
    rows.push({ date: d, value: v, estimated: prevEstimated && v !== null ? v : null, isEstimated: false });
    prevEstimated = false;
  }
  const points: ChartPoint[] = rows.flatMap((r): ChartPoint[] =>
    r.isEstimated ? [{ date: r.date, value: r.estimated!, estimated: true }]
      : r.value !== null ? [{ date: r.date, value: r.value, estimated: false }] : []);
  const pick = (better: (a: number, b: number) => boolean) =>
    points.reduce<ChartPoint | null>((acc, p) => (acc === null || better(p.value, acc.value) ? p : acc), null);
  return {
    rows,
    points,
    noHistory,
    estimatedSpan,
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
  if (model.estimatedSpan) text += ` ${formatLongDate(model.estimatedSpan.from)} to ${formatLongDate(model.estimatedSpan.to)} is estimated from records; later days are daily snapshots.`;
  if (model.noHistory) text += ` No history before ${formatLongDate(addDaysIso(model.noHistory.to, 1))}.`;
  return text;
}

/** "Tue, Dec 9 · Active patients 441" */
export function tooltipText(date: string, metric: ChartMetric, value: number, estimated = false): string {
  const name = METRIC_OPTIONS.find(m => m.value === metric)!.series;
  return `${formatWeekdayDate(date)} · ${estimated ? "Estimated " + name.toLowerCase() : name} ${value.toLocaleString("en-US")}`;
}
