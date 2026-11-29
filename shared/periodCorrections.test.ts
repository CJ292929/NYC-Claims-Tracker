import { describe, expect, it } from "vitest";
import {
  deriveRestoreOptions,
  historicalCapacity,
  planSessionSync,
  voidBlockers,
  type CorrectionVisitRow,
} from "./periodCorrections";

const TODAY = "2026-11-29";
const row = (authPeriod: number, sessionNumber: number, dateOfService: string | null, extra: Partial<CorrectionVisitRow> = {}): CorrectionVisitRow => ({
  authPeriod, sessionNumber, sessionsAuthorized: null, dateOfService, periodExpiredAt: null, authStatus: "none", ...extra,
});

/** Period 1: 100 authorized, stored one row per recorded visit (23 rows, all
 *  dated Jan 1..23), Expired Mar 1. Period 2: 12 empty rows (approval batch). */
function screenshotCase(): CorrectionVisitRow[] {
  const p1 = Array.from({ length: 23 }, (_, i) => row(1, i + 1, `2026-01-${String(i + 1).padStart(2, "0")}`,
    { sessionsAuthorized: i === 0 ? 100 : null, periodExpiredAt: "2026-03-01T17:00:00Z", authStatus: "approved" }));
  const p2 = Array.from({ length: 12 }, (_, i) => row(2, i + 1, null, { sessionsAuthorized: 12 }));
  return [...p1, ...p2];
}

describe("historicalCapacity", () => {
  it("is authorized minus recorded, regardless of row layout or expiry", () => {
    expect(historicalCapacity(100, 23)).toBe(77);
    expect(historicalCapacity(6, 6)).toBe(0);
    expect(historicalCapacity(6, 9)).toBe(0);
  });
});

describe("restore options / void eligibility", () => {
  it("screenshot case: Period 2 unused → offers void-and-restore; 77 still recordable", () => {
    const o = deriveRestoreOptions({ rows: screenshotCase(), authPeriod: 1, latestClaimCount: 0, latestOpenDependents: false });
    expect(o).toMatchObject({ expired: true, laterPeriods: [2], canRestoreDirectly: false, historicalCapacity: 77,
      voidLatest: { period: 2, eligible: true, blockers: [], canRestoreAfterVoid: true } });
  });

  it("no newer period → direct restore", () => {
    const rows = screenshotCase().filter(r => r.authPeriod === 1);
    expect(deriveRestoreOptions({ rows, authPeriod: 1, latestClaimCount: 0, latestOpenDependents: false }))
      .toMatchObject({ canRestoreDirectly: true, voidLatest: null });
  });

  it("Period 2 in use (visit, claim, recorded data, hold) → kept, with reasons", () => {
    const rows = screenshotCase();
    rows.find(r => r.authPeriod === 2 && r.sessionNumber === 1)!.dateOfService = "2026-03-05";
    rows.find(r => r.authPeriod === 2 && r.sessionNumber === 3)!.remarks = "called payer";
    const b = voidBlockers({ rows, period: 2, claimCount: 2, openDependents: true }).map(x => x.code);
    expect(b).toEqual(["has_visits", "has_claims", "rows_hold_data", "has_dependents"]);
    const o = deriveRestoreOptions({ rows, authPeriod: 1, latestClaimCount: 2, latestOpenDependents: true });
    expect(o.voidLatest).toMatchObject({ eligible: false, canRestoreAfterVoid: false });
    expect(o.historicalCapacity).toBe(77);
  });

  it("only the latest period can be voided, never the only period or an expired one", () => {
    const rows = screenshotCase();
    expect(voidBlockers({ rows, period: 1, claimCount: 0, openDependents: false }).map(b => b.code)).toEqual(["not_latest", "only_period", "expired", "has_visits"]);
    const only = rows.filter(r => r.authPeriod === 2);
    expect(voidBlockers({ rows: only, period: 2, claimCount: 0, openDependents: false }).map(b => b.code)).toEqual(["only_period"]);
  });

  it("Period 3 exists: Period 3 can be voided alone, but Period 1 can't be restored after it", () => {
    const rows = [...screenshotCase(), row(3, 1, null, { sessionsAuthorized: 4 })];
    const o = deriveRestoreOptions({ rows, authPeriod: 1, latestClaimCount: 0, latestOpenDependents: false });
    expect(o.voidLatest).toMatchObject({ period: 3, eligible: true, canRestoreAfterVoid: false });
  });
});

describe("planSessionSync (CMS-1500 → tracker)", () => {
  const kinds = (rows: CorrectionVisitRow[], items: Parameters<typeof planSessionSync>[1]) =>
    planSessionSync(rows, items, TODAY).map(p => [p.item.dateOfService, p.decision.kind, (p.decision as any).reason ?? null]);

  it("links an existing session and does not create a duplicate", () => {
    expect(kinds(screenshotCase(), [{ authPeriod: 1, dateOfService: "2026-01-05", explicit: false }])).toEqual([["2026-01-05", "linked", null]]);
  });

  it("repeated claim lines for one date collapse into one decision", () => {
    const out = planSessionSync(screenshotCase(), [
      { authPeriod: 1, dateOfService: "2026-01-24", explicit: true },
      { authPeriod: 1, dateOfService: "2026-01-24", explicit: false },
      { authPeriod: 1, dateOfService: "2026-01-25", explicit: true },
    ], TODAY);
    expect(out.map(p => [p.item.dateOfService, p.decision.kind])).toEqual([["2026-01-24", "record"], ["2026-01-25", "record"]]);
  });

  it("a missing date inside the period's recorded range records (ambiguity-free)", () => {
    const rows = screenshotCase().filter(r => r.dateOfService !== "2026-01-10");
    expect(kinds(rows, [{ authPeriod: 1, dateOfService: "2026-01-10", explicit: false }])).toEqual([["2026-01-10", "record", null]]);
  });

  it("a date that could belong to Period 1 or Period 2 is not synced unless the period was chosen from dates or by staff", () => {
    const items = [{ authPeriod: 1, dateOfService: "2026-02-10", explicit: false }];
    expect(kinds(screenshotCase(), items)).toEqual([["2026-02-10", "not_synced", "ambiguous"]]);
    expect(kinds(screenshotCase(), [{ ...items[0], explicit: true }])).toEqual([["2026-02-10", "record", null]]);
    // and never silently goes to the newest period: a Period 2 claim on the same date is equally ambiguous
    expect(kinds(screenshotCase(), [{ authPeriod: 2, dateOfService: "2026-02-10", explicit: false }])).toEqual([["2026-02-10", "not_synced", "ambiguous"]]);
  });

  it("refuses future, after-expiry, other-period, out-of-order, unknown-period and full-period dates", () => {
    const rows = screenshotCase();
    rows.push(row(2, 13, "2026-03-10", { sessionsAuthorized: 12 }));
    expect(kinds(rows, [
      { authPeriod: 1, dateOfService: "2099-01-01", explicit: true },
      { authPeriod: 1, dateOfService: "2026-03-02", explicit: true },
      { authPeriod: 2, dateOfService: "2026-01-05", explicit: true },
      { authPeriod: 1, dateOfService: "2026-02-28", explicit: true },
      { authPeriod: 2, dateOfService: "2025-12-31", explicit: true },
      { authPeriod: 9, dateOfService: "2026-01-30", explicit: true },
    ]).sort()).toEqual([
      ["2025-12-31", "not_synced", "outside_period_dates"],
      ["2026-01-05", "not_synced", "recorded_in_other_period"],
      ["2026-01-30", "not_synced", "period_not_found"],
      ["2026-02-28", "record", null],
      ["2026-03-02", "not_synced", "after_expiry"],
      ["2099-01-01", "not_synced", "future"],
    ]);
    const full = Array.from({ length: 6 }, (_, i) => row(1, i + 1, `2026-01-0${i + 1}`, { sessionsAuthorized: 6 }));
    expect(kinds(full, [{ authPeriod: 1, dateOfService: "2026-01-03", explicit: true }, { authPeriod: 1, dateOfService: "2026-01-08", explicit: true }]))
      .toEqual([["2026-01-03", "linked", null], ["2026-01-08", "not_synced", "period_full"]]);
  });

  it("planned recordings count against capacity", () => {
    const rows = [row(1, 1, "2026-01-01", { sessionsAuthorized: 2 })];
    expect(kinds(rows, [{ authPeriod: 1, dateOfService: "2026-01-02", explicit: true }, { authPeriod: 1, dateOfService: "2026-01-03", explicit: true }]))
      .toEqual([["2026-01-02", "record", null], ["2026-01-03", "not_synced", "period_full"]]);
  });
});
