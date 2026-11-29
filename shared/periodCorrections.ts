/**
 * shared/periodCorrections.ts
 *
 * Pure rules for two historical corrections, shared by server and client:
 *
 * 1. Voiding a mistaken latest authorization period (and optionally restoring
 *    the expired period right before it). Mirrors
 *    void_auth_period_with_audit / void_period_and_restore_with_audit, which
 *    re-check everything at write time. This copy only decides what the
 *    Restore Period dialog offers and explains.
 *
 * 2. Syncing CMS-1500 / claim service dates to the authorization tracker:
 *    for each distinct (period, date) a claim line carries, decide whether
 *    the session already exists (linked), can be recorded into that period
 *    (record — through the same audited add_missing_session_with_audit as a
 *    manual backfill), or must be left for staff with a reason (not_synced).
 *    A date is recorded only when it clearly belongs to the claim's period;
 *    nothing is ever assigned to another period, newest or otherwise.
 */

// ─── Historical capacity ────────────────────────────────────────────────────

/** Sessions still recordable as past visits: authorized minus dated sessions,
 *  whatever the period's row layout (one row per session, or one row per
 *  recorded visit). Expiry does not reduce it. */
export function historicalCapacity(authorized: number, completed: number): number {
  return Math.max(0, authorized - completed);
}

// ─── Void / restore eligibility ─────────────────────────────────────────────

export interface CorrectionVisitRow {
  authPeriod: number;
  sessionNumber: number | null;
  sessionsAuthorized: number | null;
  /** YYYY-MM-DD or null */
  dateOfService: string | null;
  periodExpiredAt: string | null;
  dateAshSubmitted?: string | null;
  authStatus?: string | null;
  newAuth?: string | null;
  totalInsuranceReimbursement?: unknown;
  totalPatientDue?: unknown;
  totalPatientPaid?: unknown;
  assignmentOfBenefits?: unknown;
  submissionStatus?: unknown;
  remarks?: string | null;
}

export type VoidBlockerCode =
  | "not_latest" | "only_period" | "expired" | "has_visits" | "has_claims" | "rows_hold_data" | "has_dependents";

export interface VoidBlocker { code: VoidBlockerCode; message: string }

function rowHoldsData(r: CorrectionVisitRow): boolean {
  const newAuth = (r.newAuth ?? "").trim().toUpperCase();
  return r.dateAshSubmitted != null
    || (r.authStatus ?? "none") !== "none"
    || (newAuth !== "" && newAuth !== "NO")
    || r.totalInsuranceReimbursement != null
    || r.totalPatientDue != null
    || r.totalPatientPaid != null
    || r.assignmentOfBenefits != null
    || r.submissionStatus != null
    || (r.remarks ?? "").trim() !== "";
}

/** Why `period` can't be voided (empty = it can). Same order as the RPC. */
export function voidBlockers(input: {
  rows: CorrectionVisitRow[];
  period: number;
  claimCount: number;
  openDependents: boolean;
}): VoidBlocker[] {
  const { rows, period, claimCount, openDependents } = input;
  const periods = Array.from(new Set(rows.map(r => r.authPeriod))).sort((a, b) => a - b);
  const latest = periods[periods.length - 1];
  const own = rows.filter(r => r.authPeriod === period);
  const out: VoidBlocker[] = [];
  if (own.length === 0) return [{ code: "not_latest", message: `Period ${period} was not found.` }];
  if (period !== latest) out.push({ code: "not_latest", message: `Only the latest period can be voided. Period ${latest} is newer.` });
  if (!periods.some(p => p < period)) out.push({ code: "only_period", message: `Period ${period} is the patient's only authorization period.` });
  if (own.some(r => r.periodExpiredAt != null)) out.push({ code: "expired", message: `Period ${period} is marked Expired.` });
  const dated = own.filter(r => r.dateOfService != null).length;
  if (dated > 0) out.push({ code: "has_visits", message: `Period ${period} already has ${dated} recorded visit${dated === 1 ? "" : "s"}.` });
  if (claimCount > 0) out.push({ code: "has_claims", message: `${claimCount} claim line${claimCount === 1 ? " is" : "s are"} filed under Period ${period}.` });
  const busy = own.filter(r => r.dateOfService == null && rowHoldsData(r)).map(r => r.sessionNumber ?? "?");
  if (busy.length > 0) out.push({ code: "rows_hold_data", message: `Session${busy.length === 1 ? "" : "s"} ${busy.join(", ")} of Period ${period} hold recorded data (request date, status, notes or amounts).` });
  if (openDependents) out.push({ code: "has_dependents", message: `Period ${period} has an open authorization hold or a pending EOB line.` });
  return out;
}

export interface RestoreOptions {
  authPeriod: number;
  expired: boolean;
  /** Periods newer than this one. */
  laterPeriods: number[];
  /** Restore Period works as is (expired, nothing newer). */
  canRestoreDirectly: boolean;
  /** Present when exactly the latest period stands in the way. */
  voidLatest: { period: number; eligible: boolean; blockers: VoidBlocker[]; canRestoreAfterVoid: boolean } | null;
  /** Sessions this period can still take as past visits (Add Missing Session). */
  historicalCapacity: number;
}

export function deriveRestoreOptions(input: {
  rows: CorrectionVisitRow[];
  authPeriod: number;
  latestClaimCount: number;
  latestOpenDependents: boolean;
}): RestoreOptions {
  const { rows, authPeriod } = input;
  const own = rows.filter(r => r.authPeriod === authPeriod);
  const expired = own.some(r => r.periodExpiredAt != null);
  const laterPeriods = Array.from(new Set(rows.filter(r => r.authPeriod > authPeriod).map(r => r.authPeriod))).sort((a, b) => a - b);
  const authorized = own.find(r => r.sessionsAuthorized != null)?.sessionsAuthorized ?? 0;
  const completed = own.filter(r => r.dateOfService != null).length;
  let voidLatest: RestoreOptions["voidLatest"] = null;
  if (laterPeriods.length > 0) {
    const latest = laterPeriods[laterPeriods.length - 1];
    const blockers = voidBlockers({ rows, period: latest, claimCount: input.latestClaimCount, openDependents: input.latestOpenDependents });
    voidLatest = {
      period: latest,
      eligible: blockers.length === 0,
      blockers,
      // Restoring after the void is only possible when this is the period right before it.
      canRestoreAfterVoid: expired && laterPeriods.length === 1 && blockers.length === 0,
    };
  }
  return {
    authPeriod,
    expired,
    laterPeriods,
    canRestoreDirectly: expired && laterPeriods.length === 0,
    voidLatest,
    historicalCapacity: historicalCapacity(authorized, completed),
  };
}

// ─── CMS-1500 → authorization tracker session sync ──────────────────────────

export interface SessionSyncItem {
  authPeriod: number;
  /** YYYY-MM-DD */
  dateOfService: string;
  /** The claim's period was chosen from the visit dates or explicitly by staff
   *  in the import review (not just taken from where the upload started). */
  explicit: boolean;
}

export type SessionSyncReason =
  | "recorded_in_other_period" | "period_not_found" | "future" | "after_expiry"
  | "outside_period_dates" | "period_full" | "ambiguous" | "error";

export type SessionSyncStatus = "linked" | "recorded" | "not_synced";

export interface SessionSyncResult {
  authPeriod: number;
  dateOfService: string;
  status: SessionSyncStatus;
  sessionNumber?: number | null;
  reason?: SessionSyncReason;
  message: string;
}

export type SessionSyncDecision =
  | { kind: "linked"; sessionNumber: number | null }
  | { kind: "record" }
  | { kind: "not_synced"; reason: SessionSyncReason; message: string };

/** NY calendar date of an expiry mark: the last date the period accepts. */
export function newYorkDate(value: Date | string | number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(value));
}

interface PeriodFacts { authorized: number; dated: string[]; cutoff: string | null }

function factsByPeriod(rows: CorrectionVisitRow[]): Map<number, PeriodFacts> {
  const map = new Map<number, PeriodFacts>();
  for (const r of rows) {
    const f = map.get(r.authPeriod) ?? { authorized: 0, dated: [], cutoff: null };
    if (r.sessionsAuthorized != null && f.authorized === 0) f.authorized = r.sessionsAuthorized;
    if (r.dateOfService) f.dated.push(r.dateOfService);
    if (r.periodExpiredAt && !f.cutoff) f.cutoff = newYorkDate(r.periodExpiredAt);
    map.set(r.authPeriod, f);
  }
  return map;
}

type Fail = { reason: SessionSyncReason; message: string };

function eligibility(facts: Map<number, PeriodFacts>, period: number, date: string, today: string): Fail | null {
  const f = facts.get(period);
  if (!f) return { reason: "period_not_found", message: `Authorization Period ${period} has no sessions for this patient.` };
  if (date > today) return { reason: "future", message: `${date} is in the future.` };
  if (f.cutoff && date > f.cutoff) return { reason: "after_expiry", message: `${date} is after Period ${period} expired (${f.cutoff}).` };
  for (const [q, g] of Array.from(facts.entries())) {
    if (q < period && g.dated.some(d => d >= date)) return { reason: "outside_period_dates", message: `${date} is on or before a visit already recorded in earlier Period ${q}.` };
    if (q > period && g.dated.some(d => d <= date)) return { reason: "outside_period_dates", message: `${date} is on or after a visit already recorded in later Period ${q}.` };
  }
  if (f.dated.length >= f.authorized) return { reason: "period_full", message: `All ${f.authorized} authorized sessions of Period ${period} already have a date of service.` };
  return null;
}

/**
 * Plans the sync for a set of claim service dates. Repeated lines for one
 * (period, date) collapse into one decision; dates are planned in order and
 * each planned recording counts against capacity and chronology for the next.
 */
export function planSessionSync(rows: CorrectionVisitRow[], items: SessionSyncItem[], today: string): Array<{ item: SessionSyncItem; decision: SessionSyncDecision }> {
  const merged = new Map<string, SessionSyncItem>();
  for (const it of items) {
    const key = `${it.authPeriod}|${it.dateOfService}`;
    const prev = merged.get(key);
    merged.set(key, prev ? { ...prev, explicit: prev.explicit || it.explicit } : { ...it });
  }
  const working = rows.map(r => ({ ...r }));
  const out: Array<{ item: SessionSyncItem; decision: SessionSyncDecision }> = [];
  const ordered = Array.from(merged.values()).sort((a, b) => a.dateOfService.localeCompare(b.dateOfService) || a.authPeriod - b.authPeriod);
  for (const item of ordered) {
    const { authPeriod: p, dateOfService: d } = item;
    const recorded = working.filter(r => r.dateOfService === d);
    const same = recorded.find(r => r.authPeriod === p);
    if (same) { out.push({ item, decision: { kind: "linked", sessionNumber: same.sessionNumber } }); continue; }
    if (recorded.length > 0) {
      const o = recorded[0];
      out.push({ item, decision: { kind: "not_synced", reason: "recorded_in_other_period",
        message: `${d} is already recorded as Period ${o.authPeriod}, Session ${o.sessionNumber ?? "?"}, but this claim line is filed under Period ${p}.` } });
      continue;
    }
    const facts = factsByPeriod(working);
    const fail = eligibility(facts, p, d, today);
    if (fail) { out.push({ item, decision: { kind: "not_synced", ...fail } }); continue; }
    if (!item.explicit) {
      const others = Array.from(facts.keys()).filter(q => q !== p && eligibility(facts, q, d, today) === null).sort((a, b) => a - b);
      if (others.length > 0) {
        out.push({ item, decision: { kind: "not_synced", reason: "ambiguous",
          message: `${d} could belong to Period ${p} or Period ${others.join(" or ")}. Use Add Missing Session on the right period.` } });
        continue;
      }
    }
    out.push({ item, decision: { kind: "record" } });
    // The planned visit now counts for capacity and chronology of later items.
    const expiredAt = working.find(r => r.authPeriod === p && r.periodExpiredAt)?.periodExpiredAt ?? null;
    working.push({ authPeriod: p, dateOfService: d, sessionNumber: null, sessionsAuthorized: null, periodExpiredAt: expiredAt });
  }
  return out;
}

export function summarizeSessionSync(results: SessionSyncResult[]): { linked: number; recorded: number; notSynced: number } {
  return {
    linked: results.filter(r => r.status === "linked").length,
    recorded: results.filter(r => r.status === "recorded").length,
    notSynced: results.filter(r => r.status === "not_synced").length,
  };
}
