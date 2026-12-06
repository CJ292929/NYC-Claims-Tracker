/**
 * P4-P53 — dashboard.metrics response building (no database).
 * Real-Postgres coverage of the SQL functions: dashboardMetrics.pg.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";
import type { AuthenticatedUser, ClinicStaffInfo } from "./_core/sdk";

const { state, rpc, from } = vi.hoisted(() => {
  const state = {
    counts: { active_patients: 40, completed_patients: 5, auth_attention: 6, on_hold: 2, claims_follow_up: 9 },
    snapshots: [] as Array<Record<string, unknown>>,
    selectedColumns: [] as string[],
    estimated: [] as Array<{ day: string; active_patients: number; completed_patients: number }>,
  };
  const rpc = vi.fn(async (name: string, args?: { p_from: string; p_to: string }) => {
    if (name === "dashboard_kpi_counts") return { data: [state.counts], error: null };
    if (name === "dashboard_new_patients_series") {
      const out: Array<{ day: string; new_patients: number }> = [];
      for (let d = new Date(`${args!.p_from}T00:00:00Z`); d.toISOString().slice(0, 10) <= args!.p_to; d.setUTCDate(d.getUTCDate() + 1)) {
        out.push({ day: d.toISOString().slice(0, 10), new_patients: 1 });
      }
      return { data: out, error: null };
    }
    if (name === "dashboard_estimated_series") return { data: state.estimated, error: null };
    if (name === "set_patient_active_with_audit") return { data: { changed: true }, error: null };
    throw new Error(`unexpected rpc ${name}`);
  });
  const from = vi.fn((table: string) => {
    if (table !== "dashboard_daily_snapshots") throw new Error(`unexpected table ${table}`);
    let cols = "";
    const q: any = {
      select(c: string) { cols = c; state.selectedColumns.push(c); return q; },
      gte() { return q; }, lte() { return q; }, order() { return q; },
      limit() { return Promise.resolve({ data: state.snapshots.slice(0, 1).map(s => ({ snapshot_date: s.snapshot_date })), error: null }); },
      then(resolve: (v: unknown) => unknown) {
        const keys = cols.split(",").map(k => k.trim());
        return Promise.resolve({ data: state.snapshots.map(s => Object.fromEntries(keys.map(k => [k, s[k]]))), error: null }).then(resolve);
      },
    };
    return q;
  });
  return { state, rpc, from };
});
vi.mock("./supabase", () => ({ supabase: { rpc, from } }));

import { appRouter } from "./routers";
import { addDays, buildDashboardMetrics, computeDelta, nyDate, rangeStart } from "./dashboardMetrics";

function callerFor(user: AuthenticatedUser) {
  const ctx: TrpcContext = {
    user,
    req: { protocol: "https", headers: {} } as unknown as TrpcContext["req"],
    res: {} as unknown as TrpcContext["res"],
  };
  return appRouter.createCaller(ctx);
}
function clinicUser(role: ClinicStaffInfo["role"]): AuthenticatedUser {
  return {
    id: "u-1", openId: `clinic_${role}`, name: "User", email: null, loginMethod: "password", role: "user",
    createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date(),
    clinicUser: {
      clinicUserId: "33333333-3333-4333-8333-333333333333", username: `${role}.user`, name: `Clinic ${role}`,
      email: null, department: null, role, mustChangePassword: false,
    },
  } as AuthenticatedUser;
}
const STAFF = clinicUser("staff");
const ADMIN = clinicUser("admin");

beforeEach(() => {
  state.snapshots = [];
  state.selectedColumns = [];
  rpc.mockClear();
});

describe("computeDelta", () => {
  it("no comparison value → every delta field null", () => {
    expect(computeDelta(10, null)).toEqual({ delta_abs: null, delta_pct: null, direction: null });
  });
  it("with a comparison → exact change and percent", () => {
    expect(computeDelta(12, 10)).toEqual({ delta_abs: 2, delta_pct: 20, direction: "up" });
    expect(computeDelta(9, 12)).toEqual({ delta_abs: -3, delta_pct: -25, direction: "down" });
    expect(computeDelta(7, 7)).toEqual({ delta_abs: 0, delta_pct: 0, direction: "flat" });
    expect(computeDelta(2, 3)).toMatchObject({ delta_pct: -33.3 });
  });
  it("base 0 → percent null, change still real", () => {
    expect(computeDelta(4, 0)).toEqual({ delta_abs: 4, delta_pct: null, direction: "up" });
  });
});

describe("dates", () => {
  it("NY calendar day boundary", () => {
    expect(nyDate(new Date("2026-12-07T04:59:00Z"))).toBe("2026-12-06"); // 23:59 EST
    expect(nyDate(new Date("2026-12-07T05:01:00Z"))).toBe("2026-12-07"); // 00:01 EST
    expect(nyDate(new Date("2026-07-07T03:59:00Z"))).toBe("2026-07-06"); // 23:59 EDT
  });
  it("range starts", () => {
    expect(rangeStart("2026-12-06", "30d")).toBe("2026-11-07");
    expect(rangeStart("2026-12-06", "90d")).toBe("2026-09-08");
    expect(rangeStart("2026-12-06", "12m")).toBe("2025-12-07");
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
  });
});

describe("buildDashboardMetrics", () => {
  const today = "2026-12-06";
  const counts = { active_patients: 40, completed_patients: 5, auth_attention: 6, on_hold: 0, claims_follow_up: 9 };
  const snap = (date: string, v: number) => ({
    snapshot_date: date, active_patients: v, completed_patients: v, auth_attention: v, on_hold: v, claims_follow_up: v,
  });

  it("deltas are null until the D−7 snapshot exists", () => {
    const m = buildDashboardMetrics({
      today, range: "30d", counts, snapshots: [snap("2026-12-05", 1)], historyStartsOn: "2026-12-05",
      newSeries: [], claimsAllowed: true,
    });
    for (const k of Object.values(m.kpis)) expect(k).toMatchObject({ value_7d_ago: null, delta_abs: null, delta_pct: null, direction: null });
    expect(m.series.active).toEqual([{ date: "2026-12-05", value: 1 }]);
    expect(m.series.history_starts_on).toBe("2026-12-05");
  });

  it("uses exactly the D−7 snapshot; base 0 → pct null; good_when per KPI", () => {
    const m = buildDashboardMetrics({
      today, range: "30d", counts, snapshots: [snap("2026-11-28", 99), { ...snap("2026-11-29", 20), on_hold: 0 }],
      historyStartsOn: "2026-11-28", newSeries: [], claimsAllowed: true,
    });
    expect(m.kpis.active_patients).toEqual({ value: 40, value_7d_ago: 20, delta_abs: 20, delta_pct: 100, direction: "up", good_when: "up" });
    expect(m.kpis.on_hold).toEqual({ value: 0, value_7d_ago: 0, delta_abs: 0, delta_pct: null, direction: "flat", good_when: "down" });
    expect(m.kpis.auth_attention?.good_when).toBe("down");
    expect(m.kpis.claims_follow_up?.good_when).toBe("down");
    expect(m.kpis.completed_patients?.good_when).toBe("up");
  });

  it("new patients: last 7 days vs previous 7 days", () => {
    const newSeries = Array.from({ length: 30 }, (_, i) => ({ day: addDays(today, -i), new_patients: i < 7 ? 2 : i < 14 ? 1 : 5 }));
    const m = buildDashboardMetrics({ today, range: "30d", counts, snapshots: [], historyStartsOn: null, newSeries, claimsAllowed: true });
    expect(m.new_patients_week).toEqual({
      last_7_days: 14, previous_7_days: 7, delta_abs: 7, delta_pct: 100, direction: "up", good_when: "up",
    });
    expect(m.series.new).toHaveLength(30);
    expect(m.series.active).toEqual([]);
    expect(m.series.history_starts_on).toBeNull();
  });

  it("P4-P56: estimated points are chart-only, in range, and stop before the first snapshot", () => {
    const est = (day: string, v: number) => ({ day, active_patients: v, completed_patients: v - 1 });
    const m = buildDashboardMetrics({
      today, range: "30d", counts, snapshots: [snap("2026-12-05", 1)], historyStartsOn: "2026-12-05",
      newSeries: [],
      // A row on/after the first snapshot and one outside the range must be dropped.
      estimatedSeries: [est("2026-12-04", 30), est("2026-12-03", 29), est("2026-12-05", 99), est("2026-10-01", 5)],
      claimsAllowed: true,
    });
    expect(m.series.active_estimated).toEqual([{ date: "2026-12-03", value: 29 }, { date: "2026-12-04", value: 30 }]);
    expect(m.series.completed_estimated).toEqual([{ date: "2026-12-03", value: 28 }, { date: "2026-12-04", value: 29 }]);
    // Estimates never feed deltas: still "Collecting…" (no D−7 snapshot).
    for (const k of Object.values(m.kpis)) expect(k).toMatchObject({ value_7d_ago: null, delta_abs: null, direction: null });
    expect(m.series.active).toEqual([{ date: "2026-12-05", value: 1 }]);
  });

  it("P4-P56: an estimate on the D−7 day does not create a delta", () => {
    const m = buildDashboardMetrics({
      today, range: "30d", counts, snapshots: [], historyStartsOn: null, newSeries: [],
      estimatedSeries: [{ day: addDays(today, -7), active_patients: 10, completed_patients: 2 }],
      claimsAllowed: true,
    });
    expect(m.series.active_estimated).toEqual([{ date: addDays(today, -7), value: 10 }]);
    expect(m.kpis.active_patients).toMatchObject({ value_7d_ago: null, delta_abs: null, delta_pct: null, direction: null });
  });
});

describe("dashboard.metrics router", () => {
  it("Staff: claims_follow_up key absent and never read from snapshots", async () => {
    const today = nyDate(new Date());
    state.snapshots = [{ snapshot_date: addDays(today, -7), active_patients: 1, completed_patients: 1, auth_attention: 1, on_hold: 1, claims_follow_up: 1 }];
    const res = await callerFor(STAFF).dashboard.metrics({ range: "30d" });
    expect(Object.keys(res.kpis).sort()).toEqual(["active_patients", "auth_attention", "completed_patients", "on_hold"]);
    expect("claims_follow_up" in res.kpis).toBe(false);
    expect(JSON.stringify(res)).not.toContain("claims_follow_up");
    expect(state.selectedColumns.some(c => c.includes("claims_follow_up"))).toBe(false);
  });

  it("Admin: claims_follow_up present with its delta", async () => {
    const today = nyDate(new Date());
    state.snapshots = [{ snapshot_date: addDays(today, -7), active_patients: 1, completed_patients: 1, auth_attention: 1, on_hold: 1, claims_follow_up: 3 }];
    const res = await callerFor(ADMIN).dashboard.metrics({ range: "90d" });
    expect(res.kpis.claims_follow_up).toMatchObject({ value: 9, value_7d_ago: 3, delta_abs: 6, delta_pct: 200, direction: "up", good_when: "down" });
    expect(res.series.new).toHaveLength(90);
  });

  it("rejects an unknown range", async () => {
    await expect(callerFor(ADMIN).dashboard.metrics({ range: "7d" as "30d" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("patients.setActive", () => {
  it("goes through the audited RPC with the caller as actor", async () => {
    await callerFor(STAFF).patients.setActive({ id: "11111111-1111-4111-8111-111111111111", isActive: false, dischargeDate: 1700000000000, dischargeReason: "Goals met" });
    expect(rpc).toHaveBeenCalledWith("set_patient_active_with_audit", {
      p_patient_id: "11111111-1111-4111-8111-111111111111",
      p_is_active: false,
      p_discharge_date: 1700000000000,
      p_discharge_reason: "Goals met",
      p_actor_id: "33333333-3333-4333-8333-333333333333",
      p_actor_type: "clinic_user",
      p_actor_display: "Clinic staff",
    });
  });

  it("reactivation clears discharge fields", async () => {
    await callerFor(STAFF).patients.setActive({ id: "11111111-1111-4111-8111-111111111111", isActive: true, dischargeDate: 5, dischargeReason: "x" });
    expect(rpc).toHaveBeenCalledWith("set_patient_active_with_audit", expect.objectContaining({
      p_is_active: true, p_discharge_date: null, p_discharge_reason: null,
    }));
  });
});
