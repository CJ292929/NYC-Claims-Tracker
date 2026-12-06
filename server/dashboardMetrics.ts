/**
 * P4-P53 — dashboard.metrics. Read-only.
 *
 * Today's KPI values come from the SQL function dashboard_kpi_counts() — the
 * same function the nightly snapshot (dashboard_take_snapshot) calls, so a
 * card and its stored history can never use two definitions.
 *
 * Deltas: KPI cards compare today with the snapshot of exactly 7 NY days ago.
 * New Patients compares the last 7 days with the previous 7 days. No
 * estimates: no comparison row → every delta field is null.
 *
 * P4-P56: series.active_estimated / completed_estimated come from
 * dashboard_estimated_series() and only cover days BEFORE the first real
 * snapshot. They are chart-only: deltas never read them.
 *
 * Without Claims access, claims_follow_up is absent from the response (the
 * key is not sent at all) and never read from the snapshot table.
 */
export const DASHBOARD_RANGES = ["30d", "90d", "12m"] as const;
export type DashboardRange = (typeof DASHBOARD_RANGES)[number];

export const KPI_KEYS = ["active_patients", "completed_patients", "auth_attention", "on_hold", "claims_follow_up"] as const;
export type KpiKey = (typeof KPI_KEYS)[number];
export type KpiCounts = Record<KpiKey, number>;

/** Which direction is good news (owner decision 3). */
export const KPI_GOOD_WHEN: Record<KpiKey, "up" | "down"> = {
  active_patients: "up",
  completed_patients: "up",
  auth_attention: "down",
  on_hold: "down",
  claims_follow_up: "down",
};
export const NEW_PATIENTS_GOOD_WHEN = "up" as const;

export type Direction = "up" | "down" | "flat";

export interface DeltaFields {
  delta_abs: number | null;
  delta_pct: number | null;
  direction: Direction | null;
}

export interface KpiMetric extends DeltaFields {
  value: number;
  value_7d_ago: number | null;
  good_when: "up" | "down";
}

export interface SeriesPoint { date: string; value: number }

export interface DashboardMetrics {
  today: string;
  range: DashboardRange;
  kpis: Partial<Record<KpiKey, KpiMetric>>;
  series: {
    active: SeriesPoint[];
    completed: SeriesPoint[];
    /** Estimated from records, days before the first snapshot only. Never used for deltas. */
    active_estimated: SeriesPoint[];
    completed_estimated: SeriesPoint[];
    new: SeriesPoint[];
    history_starts_on: string | null;
  };
  new_patients_week: DeltaFields & {
    last_7_days: number;
    previous_7_days: number;
    good_when: "up";
  };
}

export interface EstimatedRow { day: string; active_patients: number; completed_patients: number }

export interface SnapshotRow {
  snapshot_date: string;
  active_patients: number;
  completed_patients: number;
  auth_attention: number;
  on_hold: number;
  claims_follow_up?: number;
}

const NY_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

/** America/New_York calendar date, YYYY-MM-DD. */
export function nyDate(now: Date): string {
  return NY_DATE.format(now);
}

/** Calendar arithmetic on a YYYY-MM-DD date. */
export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function rangeStart(today: string, range: DashboardRange): string {
  return addDays(today, range === "30d" ? -29 : range === "90d" ? -89 : -364);
}

/** No comparison value → all null. Base 0 → delta_pct null (no percent of nothing). */
export function computeDelta(value: number, base: number | null): DeltaFields {
  if (base === null) return { delta_abs: null, delta_pct: null, direction: null };
  const deltaAbs = value - base;
  return {
    delta_abs: deltaAbs,
    delta_pct: base === 0 ? null : Math.round((deltaAbs / base) * 1000) / 10,
    direction: deltaAbs > 0 ? "up" : deltaAbs < 0 ? "down" : "flat",
  };
}

export function buildDashboardMetrics(input: {
  today: string;
  range: DashboardRange;
  counts: KpiCounts;
  /** Every snapshot from min(rangeStart, today − 7) to today, any order. */
  snapshots: SnapshotRow[];
  historyStartsOn: string | null;
  /** Daily new-patient counts covering [min(rangeStart, today − 13), today]. */
  newSeries: Array<{ day: string; new_patients: number }>;
  /** dashboard_estimated_series rows for [rangeStart, today]; optional. */
  estimatedSeries?: EstimatedRow[];
  claimsAllowed: boolean;
}): DashboardMetrics {
  const { today, range, counts, claimsAllowed } = input;
  const from = rangeStart(today, range);
  const weekAgoDate = addDays(today, -7);
  const weekAgo = input.snapshots.find(s => s.snapshot_date === weekAgoDate) ?? null;

  const kpis: Partial<Record<KpiKey, KpiMetric>> = {};
  for (const key of KPI_KEYS) {
    if (key === "claims_follow_up" && !claimsAllowed) continue;
    const base = weekAgo ? (weekAgo[key] ?? null) : null;
    kpis[key] = {
      value: counts[key],
      value_7d_ago: base,
      ...computeDelta(counts[key], base),
      good_when: KPI_GOOD_WHEN[key],
    };
  }

  const inRange = input.snapshots
    .filter(s => s.snapshot_date >= from && s.snapshot_date <= today)
    .sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));

  const newByDay = new Map(input.newSeries.map(r => [r.day, r.new_patients]));
  const sumDays = (start: string, end: string) => {
    let total = 0;
    for (let d = start; d <= end; d = addDays(d, 1)) total += newByDay.get(d) ?? 0;
    return total;
  };
  const last7 = sumDays(addDays(today, -6), today);
  const prev7 = sumDays(addDays(today, -13), addDays(today, -7));

  return {
    today,
    range,
    kpis,
    series: {
      active: inRange.map(s => ({ date: s.snapshot_date, value: s.active_patients })),
      completed: inRange.map(s => ({ date: s.snapshot_date, value: s.completed_patients })),
      ...estimatedSeries(input.estimatedSeries ?? [], from, today, input.historyStartsOn),
      new: input.newSeries
        .filter(r => r.day >= from && r.day <= today)
        .sort((a, b) => a.day.localeCompare(b.day))
        .map(r => ({ date: r.day, value: r.new_patients })),
      history_starts_on: input.historyStartsOn,
    },
    new_patients_week: {
      last_7_days: last7,
      previous_7_days: prev7,
      ...computeDelta(last7, prev7),
      good_when: NEW_PATIENTS_GOOD_WHEN,
    },
  };
}

/**
 * Estimated points inside the range and strictly before the first snapshot
 * (the SQL already stops there; this guards the contract on the server too).
 */
export function estimatedSeries(rows: EstimatedRow[], from: string, today: string, historyStartsOn: string | null) {
  const kept = rows
    .filter(r => r.day >= from && r.day <= today && (historyStartsOn === null || r.day < historyStartsOn))
    .sort((a, b) => a.day.localeCompare(b.day));
  return {
    active_estimated: kept.map(r => ({ date: r.day, value: r.active_patients })),
    completed_estimated: kept.map(r => ({ date: r.day, value: r.completed_patients })),
  };
}

function fail(label: string, error: unknown): never {
  console.error(`[Supabase] ${label}:`, error);
  throw new Error(`${label} failed`);
}

export async function getDashboardMetrics(
  range: DashboardRange,
  claimsAllowed: boolean,
  now: Date = new Date(),
): Promise<DashboardMetrics> {
  // Lazy, like routers.ts: keeps ./supabase out of the router's import graph.
  const { supabase } = await import("./supabase");
  const today = nyDate(now);
  const from = rangeStart(today, range);
  const seriesFrom = [from, addDays(today, -13)].sort()[0];
  const snapshotsFrom = [from, addDays(today, -7)].sort()[0];
  const snapshotColumns = claimsAllowed
    ? "snapshot_date, active_patients, completed_patients, auth_attention, on_hold, claims_follow_up"
    : "snapshot_date, active_patients, completed_patients, auth_attention, on_hold";

  const [countsRes, snapshotsRes, firstRes, newRes, estRes] = await Promise.all([
    supabase.rpc("dashboard_kpi_counts"),
    supabase.from("dashboard_daily_snapshots").select(snapshotColumns)
      .gte("snapshot_date", snapshotsFrom).lte("snapshot_date", today)
      .order("snapshot_date", { ascending: true }),
    supabase.from("dashboard_daily_snapshots").select("snapshot_date")
      .order("snapshot_date", { ascending: true }).limit(1),
    supabase.rpc("dashboard_new_patients_series", { p_from: seriesFrom, p_to: today }),
    supabase.rpc("dashboard_estimated_series", { p_from: from, p_to: today }),
  ]);
  if (countsRes.error) fail("dashboard_kpi_counts", countsRes.error);
  if (snapshotsRes.error) fail("dashboard_daily_snapshots", snapshotsRes.error);
  if (firstRes.error) fail("dashboard_daily_snapshots first", firstRes.error);
  if (newRes.error) fail("dashboard_new_patients_series", newRes.error);
  if (estRes.error) fail("dashboard_estimated_series", estRes.error);

  const row = (Array.isArray(countsRes.data) ? countsRes.data[0] : countsRes.data) as KpiCounts | undefined;
  if (!row) fail("dashboard_kpi_counts", "no row");

  return buildDashboardMetrics({
    today,
    range,
    counts: row,
    snapshots: (snapshotsRes.data ?? []) as unknown as SnapshotRow[],
    historyStartsOn: ((firstRes.data ?? []) as Array<{ snapshot_date: string }>)[0]?.snapshot_date ?? null,
    newSeries: (newRes.data ?? []) as Array<{ day: string; new_patients: number }>,
    estimatedSeries: (estRes.data ?? []) as EstimatedRow[],
    claimsAllowed,
  });
}
