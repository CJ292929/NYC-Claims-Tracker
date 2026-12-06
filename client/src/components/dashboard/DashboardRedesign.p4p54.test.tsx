// @vitest-environment jsdom
/**
 * P4-P54 (presentation + read-only data): KPI week-over-week deltas and the
 * patient trend chart, both from dashboard.metrics only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloneElement, type ReactElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const h = vi.hoisted(() => ({ data: undefined as any, inputs: [] as any[], isError: false, refetch: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ dashboard: { metrics: { invalidate: () => Promise.resolve() } } }),
    dashboard: {
      metrics: {
        useQuery: (input: unknown) => {
          h.inputs.push(input);
          return { data: h.data, isLoading: !h.data && !h.isError, isError: h.isError, isFetching: false, refetch: h.refetch };
        },
      },
    },
  },
}));
// jsdom has no layout: give the chart a fixed size so recharts renders its SVG.
vi.mock("recharts", async (orig) => {
  const mod: any = await orig();
  return {
    ...mod,
    ResponsiveContainer: ({ children }: { children: ReactElement }) => (
      <div style={{ width: 800, height: 300 }}>{cloneElement(children, { width: 800, height: 300 } as any)}</div>
    ),
  };
});

import { DashboardOverview } from "./DashboardOverview";
import { MetricCard } from "./MetricCard";
import { ChartTooltipCard } from "./MetricChartCard";
import { addDaysIso, buildChartModel, chartSummary, type DashboardMetricsData } from "@/lib/dashboardMetricsView";

const TODAY = "2026-12-20";

type Kpi = { value: number; value_7d_ago: number | null; delta_abs: number | null; delta_pct: number | null; direction: "up" | "down" | "flat" | null; good_when: "up" | "down" };
const kpi = (value: number, base: number | null, good_when: "up" | "down"): Kpi => {
  if (base === null) return { value, value_7d_ago: null, delta_abs: null, delta_pct: null, direction: null, good_when };
  const d = value - base;
  return { value, value_7d_ago: base, delta_abs: d, delta_pct: base === 0 ? null : Math.round((d / base) * 1000) / 10, direction: d > 0 ? "up" : d < 0 ? "down" : "flat", good_when };
};
const days = (from: string, to: string, f: (i: number) => number) => {
  const out: Array<{ date: string; value: number }> = [];
  for (let d = from, i = 0; d <= to; d = addDaysIso(d, 1), i++) out.push({ date: d, value: f(i) });
  return out;
};

function metrics(over: { claims?: boolean; historyStartsOn?: string | null; range?: "30d" | "90d" | "12m"; activeKpi?: Kpi; snapshotsTo?: string } = {}): DashboardMetricsData {
  const historyStartsOn = over.historyStartsOn === undefined ? "2026-12-06" : over.historyStartsOn;
  const range = over.range ?? "30d";
  const snapFrom = historyStartsOn ?? TODAY;
  const snapTo = over.snapshotsTo ?? addDaysIso(TODAY, -1); // nightly snapshot: up to yesterday
  const kpis: any = {
    active_patients: over.activeKpi ?? kpi(214, 205, "up"),
    completed_patients: kpi(38, 38, "up"),
    auth_attention: kpi(17, 15, "down"),
    on_hold: kpi(6, null, "down"),
    ...(over.claims === false ? {} : { claims_follow_up: kpi(3, 0, "down") }),
  };
  return {
    today: TODAY,
    range,
    kpis,
    series: {
      active: historyStartsOn ? days(snapFrom, snapTo, i => 200 + i) : [],
      completed: historyStartsOn ? days(snapFrom, snapTo, () => 38) : [],
      new: days(addDaysIso(TODAY, -89), TODAY, i => i % 3),
      history_starts_on: historyStartsOn,
    },
    new_patients_week: { last_7_days: 12, previous_7_days: 10, delta_abs: 2, delta_pct: 20, direction: "up", good_when: "up" },
  } as DashboardMetricsData;
}

function renderOverview(canAccessClaims: boolean) {
  const qc = new QueryClient();
  return render(<QueryClientProvider client={qc}><DashboardOverview canAccessClaims={canAccessClaims} /></QueryClientProvider>);
}
/** P4-P56: the chart opens on New Patients; these P4-P54 checks are about Active. */
const showActive = () => fireEvent.click(screen.getByRole("radio", { name: "Active Patients" }));
const cards = () => within(screen.getByTestId("dashboard-kpi-grid")).getAllByRole("link");
const card = (label: string) => cards().find(c => c.getAttribute("aria-label")!.startsWith(`${label}:`))!;

afterEach(() => { cleanup(); h.data = undefined; h.inputs = []; h.isError = false; h.refetch.mockReset(); });

describe("P4-P54 KPI delta badge", () => {
  it("up on a good-when-up KPI is green with ↑ and %", () => {
    render(<MetricCard label="Active Patients" value={214} href="/x" trend={{ kind: "delta", delta: kpi(214, 205, "up") }} />);
    const b = screen.getByTestId("delta-badge");
    expect(b.getAttribute("data-tone")).toBe("good");
    expect(b.className).toContain("text-delta-up");
    expect(b.textContent).toBe("↑4.4%");
    expect(screen.getByTestId("metric-card-line").textContent).toBe("+9 vs last week");
    expect(screen.getByRole("link").getAttribute("aria-label")).toContain("up 4.4% (+9) vs last week");
  });

  it("up on a more-work KPI is red; down on it is green; flat is muted →", () => {
    render(<MetricCard label="Authorization Attention" value={17} trend={{ kind: "delta", delta: kpi(17, 15, "down") }} />);
    expect(screen.getByTestId("delta-badge").getAttribute("data-tone")).toBe("bad");
    expect(screen.getByTestId("delta-badge").className).toContain("text-delta-down");
    cleanup();
    render(<MetricCard label="On hold" value={4} trend={{ kind: "delta", delta: kpi(4, 6, "down") }} />);
    expect(screen.getByTestId("delta-badge").getAttribute("data-tone")).toBe("good");
    expect(screen.getByTestId("delta-badge").textContent).toBe("↓33.3%");
    expect(screen.getByTestId("metric-card-line").textContent).toBe("−2 vs last week");
    cleanup();
    render(<MetricCard label="Completed" value={38} trend={{ kind: "delta", delta: kpi(38, 38, "up") }} />);
    expect(screen.getByTestId("delta-badge").getAttribute("data-tone")).toBe("flat");
    expect(screen.getByTestId("delta-badge").textContent).toBe("→0%");
  });

  it("null delta → muted Collecting… with the start-date tooltip, no badge", () => {
    render(<MetricCard label="Pending" value={6} sub="On hold" trend={{ kind: "collecting", historyStartsOn: "2026-12-06" }} />);
    expect(screen.queryByTestId("delta-badge")).toBeNull();
    const c = screen.getByTestId("delta-collecting");
    expect(c.textContent).toBe("Collecting…");
    expect(c.getAttribute("title")).toBe("Week-over-week change starts on Dec 13, 2026");
    expect(c.className).toContain("text-muted-foreground");
    expect(screen.getByTestId("metric-card-line").textContent).toBe("On hold");
  });

  it("base 0 (delta_pct null) → '+N' only, no percent", () => {
    render(<MetricCard label="Claims Follow-Up" value={3} trend={{ kind: "delta", delta: kpi(3, 0, "down") }} />);
    expect(screen.getByTestId("delta-badge").textContent).toBe("↑+3");
    expect(screen.getByTestId("delta-badge").textContent).not.toContain("%");
  });
});

describe("P4-P54 KPI row from dashboard.metrics", () => {
  it("Admin: same 5 cards, order and links; values from the endpoint", () => {
    h.data = metrics();
    renderOverview(true);
    expect(cards().map(c => c.getAttribute("href"))).toEqual([
      "/patients/records?scope=all", "/authorizations/attention", "/authorizations/on-hold", "/claims/follow-up", "/patients/records?scope=all&view=completed",
    ]);
    expect(within(card("Active Patients")).getByTestId("metric-card-value").textContent).toBe("214");
    expect(within(card("Pending Authorization Request")).getByTestId("delta-collecting")).toBeTruthy();
    expect(within(card("Claims Follow-Up")).getByTestId("delta-badge").textContent).toBe("↑+3");
  });

  it("Staff: no Claims Follow-Up card and the request carries the range only", () => {
    h.data = metrics({ claims: false });
    renderOverview(false);
    expect(cards()).toHaveLength(4);
    expect(screen.queryByText("Claims Follow-Up")).toBeNull();
    expect(h.inputs.every(i => JSON.stringify(i) === JSON.stringify({ range: "30d" }))).toBe(true);
    expect(screen.getByTestId("dashboard-kpi-grid").className).toContain("xl:grid-cols-4");
  });

  it("loading shows skeletons; error shows — and a retry, never a number", () => {
    renderOverview(true);
    expect(screen.getAllByTestId("metric-card-skeleton")).toHaveLength(5);
    cleanup();
    h.isError = true;
    renderOverview(true);
    expect(screen.getAllByTestId("metric-card-value").map(v => v.textContent)).toEqual(["—", "—", "—", "—", "—"]);
    fireEvent.click(within(screen.getByTestId("dashboard-metrics-error")).getByRole("button", { name: /Retry/ }));
    expect(h.refetch).toHaveBeenCalled();
  });
});

describe("P4-P54 metric chart", () => {
  it("metric toggle switches data; range toggle refetches with the new range", () => {
    h.data = metrics();
    renderOverview(true);
    expect(screen.getByRole("group", { name: "Chart metric" })).toBeTruthy();
    // P4-P56: New Patients (first visit) is the default metric.
    expect(screen.getByRole("radio", { name: "New Patients (first visit)" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("chart-headline-value").textContent).toBe("12");
    showActive();
    expect(screen.getByTestId("chart-headline-value").textContent).toBe("214");
    fireEvent.click(screen.getByRole("radio", { name: "New Patients (first visit)" }));
    expect(screen.getByTestId("chart-headline-value").textContent).toBe("12");
    expect(screen.getByTestId("chart-change").textContent).toContain("+2 vs previous 7 days");
    expect(screen.queryByTestId("chart-no-history")).toBeNull(); // New comes from visits: no gap
    fireEvent.click(screen.getByRole("radio", { name: "Completed Patients" }));
    expect(screen.getByTestId("chart-headline-value").textContent).toBe("38");
    fireEvent.click(screen.getByRole("radio", { name: "90d" }));
    expect(h.inputs.at(-1)).toEqual({ range: "90d" });
  });

  it("toggles are keyboard-operable radios (one tab stop per group)", async () => {
    h.data = metrics();
    renderOverview(true);
    const group = screen.getByRole("group", { name: "Chart range" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map(r => r.textContent)).toEqual(["30d", "90d", "12m"]);
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    // One tab stop: the group, which hands focus to the selected item; arrows move between items.
    expect(group.tabIndex).toBe(0);
    expect(radios.every(r => r.tabIndex === -1)).toBe(true);
    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    await waitFor(() => expect(document.activeElement).toBe(radios[1]));
    fireEvent.click(radios[1]);
    expect(h.inputs.at(-1)).toEqual({ range: "90d" });
  });

  it("Active before history_starts_on: shaded, labelled, no line and no zeros there", () => {
    h.data = metrics();
    renderOverview(true);
    showActive();
    expect(screen.getByTestId("chart-no-history").textContent).toContain("No history before Dec 6, 2026");
    const model = buildChartModel(h.data, "active");
    expect(model.noHistory).toEqual({ from: "2026-11-21", to: "2026-12-05" });
    expect(model.rows.filter(r => r.date < "2026-12-06").every(r => r.value === null)).toBe(true);
    expect(model.points[0].date).toBe("2026-12-06");
    expect(document.querySelector(".recharts-reference-area")).toBeTruthy();
  });

  it("fewer than 2 points: single value and the build-up message", () => {
    h.data = metrics({ historyStartsOn: TODAY, snapshotsTo: TODAY, activeKpi: kpi(214, null, "up") });
    renderOverview(true);
    showActive();
    const box = screen.getByTestId("chart-single-point");
    expect(box.textContent).toContain("214");
    expect(box.textContent).toContain("Trend appears as daily history builds up");
    expect(screen.queryByTestId("chart-plot")).toBeNull();
  });

  it("tooltip card text", () => {
    render(<ChartTooltipCard active metric="active" payload={[{ payload: { date: "2026-12-08", value: 441 } }]} />);
    expect(screen.getByTestId("chart-tooltip").textContent).toBe("Tue, Dec 8Active patients 441");
    cleanup();
    const { container } = render(<ChartTooltipCard active metric="active" payload={[{ payload: { date: "2026-11-30", value: null } }]} />);
    expect(container.innerHTML).toBe("");
  });

  it("accessible summary with latest / lowest / highest", () => {
    h.data = metrics();
    renderOverview(true);
    showActive();
    const plot = screen.getByTestId("chart-plot");
    const summary = screen.getByTestId("chart-summary");
    expect(plot.getAttribute("aria-describedby")).toBe(summary.id);
    expect(summary.textContent).toBe(
      "Active patients, last 30 days: latest 214 on Dec 20, 2026; lowest 200 on Dec 6, 2026; highest 214 on Dec 20, 2026. No history before Dec 6, 2026.",
    );
  });

  it("latest chart point equals the KPI card (live value, not the last nightly snapshot)", () => {
    h.data = metrics({ activeKpi: kpi(441, 430, "up") });
    renderOverview(true);
    showActive();
    const model = buildChartModel(h.data, "active");
    expect(model.latest).toEqual({ date: TODAY, value: 441, estimated: false });
    expect(within(card("Active Patients")).getByTestId("metric-card-value").textContent).toBe("441");
    expect(screen.getByTestId("chart-headline-value").textContent).toBe("441");
    expect(chartSummary(model, "active", "30d")).toContain("latest 441 on Dec 20, 2026");
    const completed = buildChartModel(h.data, "completed");
    expect(completed.latest!.value).toBe(h.data.kpis.completed_patients.value);
  });
});

describe("P4-P54 tokens", () => {
  const PALETTE = /\b(?:bg|text|border|ring|from|to|via|fill|stroke|divide|outline|shadow|accent|decoration|placeholder)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})\b|#[0-9a-fA-F]{3,8}\b|\bbrand-(?:blue|cream|gold)/g;
  const src = (rel: string) => readFileSync(resolve(__dirname, rel), "utf8");

  it("no hard-coded colour classes in the touched dashboard files (count = 0)", () => {
    const files = [
      "./MetricCard.tsx", "./DeltaBadge.tsx", "./SegmentedToggle.tsx", "./MetricChartCard.tsx", "./DashboardOverview.tsx",
      "./AuthAlertPanel.tsx", "./AuthAlertInsuranceFilter.tsx", "./AuthorizationHold.tsx", "./ClaimsFollowUpPanel.tsx", "./AuthorizationActions.tsx",
      "../../lib/dashboardMetricsView.ts",
    ];
    const hits = files.flatMap(f => (src(f).match(PALETTE) ?? []).map(m => `${f}: ${m}`));
    // The main Dashboard view (Dashboard.tsx from "Main Dashboard View" to the end).
    const dash = src("../../pages/Dashboard.tsx");
    const mainView = dash.slice(dash.indexOf("// ── Main Dashboard View"));
    hits.push(...(mainView.match(PALETTE) ?? []).map(m => `Dashboard main view: ${m}`));
    expect(hits).toEqual([]);
  });

  it("layout order: KPI row + chart, Needs Attention, then requests on hold", () => {
    const dash = src("../../pages/Dashboard.tsx");
    const mainView = dash.slice(dash.indexOf("// ── Main Dashboard View"));
    const at = (s: string) => mainView.indexOf(s);
    expect(at("<DashboardOverview")).toBeGreaterThan(-1);
    expect(at("<DashboardOverview")).toBeLessThan(at('data-testid="dashboard-needs-attention"'));
    expect(at("<AuthAlertPanel")).toBeLessThan(at("<ClaimsFollowUpPanel"));
    expect(at("<ClaimsFollowUpPanel")).toBeLessThan(at('data-testid="dashboard-on-hold"'));
    expect(at('data-testid="dashboard-on-hold"')).toBeLessThan(at("<AuthorizationHoldsPanel"));
    expect(dash).not.toContain("deriveDashboardKpis");
  });
});
