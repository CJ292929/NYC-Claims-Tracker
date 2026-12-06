// @vitest-environment jsdom
/**
 * P4-P56: estimated chart history (dashed, labelled, never a delta), New as the
 * default metric, automatic release pickup and cache headers.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloneElement, type ReactElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const h = vi.hoisted(() => ({ data: undefined as any, options: [] as any[] }));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ dashboard: { metrics: { invalidate: () => Promise.resolve() } } }),
    dashboard: {
      metrics: {
        useQuery: (_input: unknown, opts: unknown) => {
          h.options.push(opts);
          return { data: h.data, isLoading: !h.data, isError: false, isFetching: false, refetch: vi.fn() };
        },
      },
    },
  },
}));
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
import { ChartTooltipCard } from "./MetricChartCard";
import { UpdateBannerView } from "../UpdateBanner";
import { addDaysIso, buildChartModel, chartSummary, type DashboardMetricsData } from "@/lib/dashboardMetricsView";
import { LIVE_DASHBOARD_QUERY } from "@/lib/liveRefresh";
import { RELOAD_GUARD_KEY, decideVersionAction, isUserBusy, runVersionCheck } from "@/lib/versionCheck";

const TODAY = "2026-12-20";
const FIRST_SNAPSHOT = "2026-12-06";
const kpi = (value: number, good_when: "up" | "down") =>
  ({ value, value_7d_ago: null, delta_abs: null, delta_pct: null, direction: null, good_when });
const days = (from: string, to: string, f: (i: number) => number) => {
  const out: Array<{ date: string; value: number }> = [];
  for (let d = from, i = 0; d <= to; d = addDaysIso(d, 1), i++) out.push({ date: d, value: f(i) });
  return out;
};

function metrics(over: { estimates?: boolean; range?: "30d" | "90d" | "12m" } = {}): DashboardMetricsData {
  const range = over.range ?? "30d";
  const from = addDaysIso(TODAY, range === "30d" ? -29 : range === "90d" ? -89 : -364);
  const estimates = over.estimates ?? true;
  return {
    today: TODAY,
    range,
    kpis: {
      active_patients: kpi(441, "up"), completed_patients: kpi(38, "up"), auth_attention: kpi(17, "down"),
      on_hold: kpi(6, "down"), claims_follow_up: kpi(3, "down"),
    },
    series: {
      active: days(FIRST_SNAPSHOT, addDaysIso(TODAY, -1), i => 430 + i),
      completed: days(FIRST_SNAPSHOT, addDaysIso(TODAY, -1), () => 38),
      active_estimated: estimates ? days(from, addDaysIso(FIRST_SNAPSHOT, -1), i => 400 + i) : [],
      completed_estimated: estimates ? days(from, addDaysIso(FIRST_SNAPSHOT, -1), () => 30) : [],
      new: days(addDaysIso(TODAY, -364), TODAY, i => i % 3),
      history_starts_on: FIRST_SNAPSHOT,
    },
    new_patients_week: { last_7_days: 12, previous_7_days: 10, delta_abs: 2, delta_pct: 20, direction: "up", good_when: "up" },
  } as DashboardMetricsData;
}

function renderOverview() {
  return render(<QueryClientProvider client={new QueryClient()}><DashboardOverview canAccessClaims /></QueryClientProvider>);
}
const pick = (name: string) => fireEvent.click(screen.getByRole("radio", { name }));

afterEach(() => { cleanup(); h.data = undefined; h.options = []; document.body.innerHTML = ""; sessionStorage.clear(); });

describe("P4-P56 chart history", () => {
  it("default metric is New Patients (first visit)", () => {
    h.data = metrics();
    renderOverview();
    expect(screen.getByRole("radio", { name: "New Patients (first visit)" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByTestId("chart-legend")).toBeNull(); // New is all real: no estimate legend
  });

  it("Active: estimated days are dashed, snapshots solid, joined at the first snapshot", () => {
    h.data = metrics();
    const model = buildChartModel(h.data, "active");
    const est = model.rows.filter(r => r.isEstimated);
    expect(est[0].date).toBe("2026-11-21");
    expect(est.at(-1)!.date).toBe("2026-12-05");
    expect(est.every(r => r.value === null && r.estimated !== null)).toBe(true);
    const real = model.rows.filter(r => r.date >= FIRST_SNAPSHOT);
    expect(real.every(r => !r.isEstimated && r.value !== null)).toBe(true);
    // Bridge: the first snapshot also ends the dashed line so the two meet.
    expect(real[0]).toMatchObject({ date: FIRST_SNAPSHOT, value: 430, estimated: 430 });
    expect(real.slice(1).every(r => r.estimated === null)).toBe(true);
    expect(model.estimatedSpan).toEqual({ from: "2026-11-21", to: "2026-12-05" });
    expect(model.noHistory).toBeNull(); // shading removed where estimates exist
    expect(model.latest).toEqual({ date: TODAY, value: 441, estimated: false });

    renderOverview();
    pick("Active Patients");
    const legend = screen.getByTestId("chart-legend");
    expect(legend.textContent).toContain("Estimated from records");
    expect(legend.textContent).toContain("Daily snapshot");
    expect(screen.queryByTestId("chart-no-history")).toBeNull();
    expect(document.querySelector(".recharts-reference-area")).toBeNull();
    const dashed = Array.from(document.querySelectorAll(".recharts-area-curve")).filter(p => p.getAttribute("stroke-dasharray") === "5 4");
    const solid = Array.from(document.querySelectorAll(".recharts-area-curve")).filter(p => !p.getAttribute("stroke-dasharray"));
    expect(dashed).toHaveLength(1);
    expect(solid).toHaveLength(1);
    expect(screen.getByTestId("chart-summary").textContent).toContain("Nov 21, 2026 to Dec 5, 2026 is estimated from records");
  });

  it("Completed 90d uses its own estimate; estimates never change the KPI delta (Collecting… stays)", () => {
    h.data = metrics({ range: "90d" });
    const model = buildChartModel(h.data, "completed");
    expect(model.rows.find(r => r.date === "2026-10-01")).toMatchObject({ isEstimated: true, estimated: 30 });
    renderOverview();
    pick("Completed Patients");
    expect(screen.getByTestId("chart-legend")).toBeTruthy();
    expect(screen.queryByTestId("chart-change")).toBeNull();
    expect(screen.getAllByText(/Collecting/).length).toBeGreaterThan(0);
  });

  it("an estimate on or after the first snapshot is ignored by the chart", () => {
    const data = metrics();
    data.series.active_estimated = [...data.series.active_estimated, { date: FIRST_SNAPSHOT, value: 999 }, { date: TODAY, value: 999 }];
    const model = buildChartModel(data, "active");
    expect(model.rows.find(r => r.date === FIRST_SNAPSHOT)).toMatchObject({ value: 430, isEstimated: false });
    expect(model.rows.find(r => r.date === TODAY)).toMatchObject({ value: 441, isEstimated: false });
  });

  it("no estimates: the 'No history' shading stays where neither exists", () => {
    h.data = metrics({ estimates: false });
    const model = buildChartModel(h.data, "active");
    expect(model.noHistory).toEqual({ from: "2026-11-21", to: "2026-12-05" });
    expect(model.estimatedSpan).toBeNull();
    expect(chartSummary(model, "active", "30d")).toContain("No history before Dec 6, 2026");
  });

  it("estimates covering only part of the range: shading only before the first estimate", () => {
    const data = metrics({ range: "90d" });
    data.series.active_estimated = days("2026-11-01", "2026-12-05", () => 400);
    const model = buildChartModel(data, "active");
    expect(model.noHistory).toEqual({ from: addDaysIso(TODAY, -89), to: "2026-10-31" });
    expect(model.estimatedSpan).toEqual({ from: "2026-11-01", to: "2026-12-05" });
  });

  it("tooltip says Estimated on estimated points only", () => {
    render(<ChartTooltipCard active metric="active" payload={[{ payload: { date: "2026-11-30", value: null, estimated: 412, isEstimated: true } }]} />);
    expect(screen.getByTestId("chart-tooltip").textContent).toBe("Mon, Nov 30Estimated active patients 412Estimated from records");
    cleanup();
    render(<ChartTooltipCard active metric="active" payload={[{ payload: { date: "2026-12-08", value: 441, estimated: null, isEstimated: false } }]} />);
    expect(screen.getByTestId("chart-tooltip").textContent).toBe("Tue, Dec 8Active patients 441");
    expect(screen.queryByTestId("chart-tooltip-estimated")).toBeNull();
  });

  it("dashboard.metrics refetches on focus and every 5 minutes", () => {
    h.data = metrics();
    renderOverview();
    expect(h.options.at(-1)).toMatchObject({ refetchOnWindowFocus: true, refetchInterval: 300_000 });
    expect(LIVE_DASHBOARD_QUERY.refetchInterval).toBe(5 * 60 * 1000);
  });
});

describe("P4-P56 automatic update pickup", () => {
  it("decision: same build → none; new build idle → reload; busy → banner; already reloaded for it → banner", () => {
    expect(decideVersionAction({ current: "a", served: "a", busy: false, alreadyReloadedFor: null })).toBe("none");
    expect(decideVersionAction({ current: "a", served: null, busy: false, alreadyReloadedFor: null })).toBe("none");
    expect(decideVersionAction({ current: "a", served: "b", busy: false, alreadyReloadedFor: null })).toBe("reload");
    expect(decideVersionAction({ current: "a", served: "b", busy: true, alreadyReloadedFor: null })).toBe("banner");
    expect(decideVersionAction({ current: "a", served: "b", busy: false, alreadyReloadedFor: "b" })).toBe("banner");
  });

  it("idle: reloads once; a second check on the same stale page does not reload again (no loop)", async () => {
    const reload = vi.fn();
    const deps = { current: "old", fetchServed: async () => "new", isBusy: () => false, storage: sessionStorage, reload };
    expect(await runVersionCheck(deps)).toBe("reload");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(RELOAD_GUARD_KEY)).toBe("new");
    expect(await runVersionCheck(deps)).toBe("banner");
    expect(reload).toHaveBeenCalledTimes(1);
    // After the reload the page runs the new build: nothing to do.
    expect(await runVersionCheck({ ...deps, current: "new" })).toBe("none");
  });

  it("a dialog open → banner, no reload", async () => {
    document.body.innerHTML = `<div role="dialog"><input /></div>`;
    expect(isUserBusy(document)).toBe(true);
    const reload = vi.fn();
    expect(await runVersionCheck({ current: "old", fetchServed: async () => "new", storage: sessionStorage, reload })).toBe("banner");
    expect(reload).not.toHaveBeenCalled();
  });

  it("busy detection: focused field or a form marked unsaved; idle page is not busy", () => {
    expect(isUserBusy(document)).toBe(false);
    document.body.innerHTML = `<input id="f" />`;
    (document.getElementById("f") as HTMLInputElement).focus();
    expect(isUserBusy(document)).toBe(true);
    document.body.innerHTML = `<form data-unsaved="true"></form>`;
    expect(isUserBusy(document)).toBe(true);
  });

  it("storage unavailable → banner instead of a reload that could repeat", async () => {
    const reload = vi.fn();
    const broken = { getItem: () => null, setItem: () => { throw new Error("blocked"); } } as unknown as Storage;
    expect(await runVersionCheck({ current: "old", fetchServed: async () => "new", isBusy: () => false, storage: broken, reload })).toBe("banner");
    expect(reload).not.toHaveBeenCalled();
  });

  it("banner text and Reload button", () => {
    const onReload = vi.fn();
    render(<UpdateBannerView onReload={onReload} />);
    expect(screen.getByTestId("update-banner").textContent).toContain("A new version is available");
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(onReload).toHaveBeenCalled();
  });
});

describe("P4-P56 cache headers and build id", () => {
  const root = resolve(__dirname, "../../../..");
  const vercel = JSON.parse(readFileSync(resolve(root, "vercel.json"), "utf8"));
  const headerFor = (path: string) =>
    vercel.routes
      .filter((r: any) => r.headers && new RegExp(r.src).test(path))
      .map((r: any) => r.headers["Cache-Control"]);

  it("index.html and app routes: no-cache, must-revalidate", () => {
    expect(headerFor("/")).toEqual(["no-cache, must-revalidate"]);
    expect(headerFor("/index.html")).toEqual(["no-cache, must-revalidate"]);
    expect(headerFor("/patients/records")).toEqual(["no-cache, must-revalidate"]);
  });

  it("hashed /assets: long-cache immutable; /version.json: no-cache; /api untouched", () => {
    expect(headerFor("/assets/index-abc123.js")).toEqual(["public, max-age=31536000, immutable"]);
    expect(headerFor("/version.json")).toEqual(["no-cache, no-store, must-revalidate"]);
    expect(headerFor("/api/trpc/dashboard.metrics")).toEqual([]);
  });

  it("header routes run before the filesystem / SPA routes and continue", () => {
    const fsIndex = vercel.routes.findIndex((r: any) => r.handle === "filesystem");
    vercel.routes.forEach((r: any, i: number) => {
      if (r.headers) {
        expect(i).toBeLessThan(fsIndex);
        expect(r.continue).toBe(true);
      }
    });
  });

  it("vite emits /version.json and compiles the same build id", () => {
    const cfg = readFileSync(resolve(root, "vite.config.ts"), "utf8");
    expect(cfg).toContain('fileName: "version.json"');
    expect(cfg).toContain("__BUILD_ID__: JSON.stringify(BUILD_ID)");
  });
});
