/**
 * server/periodCorrections.ts
 *
 * Server side of three historical corrections (rules: shared/periodCorrections.ts):
 *
 *   - Restore Period options for an expired period, and voiding the latest
 *     period when it was created by mistake and never used, alone or together
 *     with restoring the period before it (one atomic RPC).
 *   - Syncing claim (CMS-1500) service dates to the authorization tracker:
 *     link existing sessions, record clearly-eligible missing dates through
 *     the same audited add_missing_session_with_audit as manual backfill, and
 *     report every date that was not synced with its reason.
 *
 * Every write re-checks eligibility inside Postgres under the patient lock;
 * the reads here only decide what to offer and what to attempt.
 */
import { addMissingSession } from "./db";
import type { ActorContext } from "./actorIdentity";
import {
  deriveRestoreOptions,
  newYorkDate,
  planSessionSync,
  type CorrectionVisitRow,
  type RestoreOptions,
  type SessionSyncItem,
  type SessionSyncResult,
} from "../shared/periodCorrections";

// Loaded lazily, like the routers' direct reads, so importing this module
// never initialises the client (tests mock it per file).
async function sb() {
  return (await import("./supabase")).supabase;
}

function toRow(r: any): CorrectionVisitRow {
  return {
    authPeriod: r.auth_period ?? 1,
    sessionNumber: r.session_number ?? null,
    sessionsAuthorized: r.sessions_authorized ?? null,
    dateOfService: r.date_of_service ? String(r.date_of_service).slice(0, 10) : null,
    periodExpiredAt: r.period_expired_at ?? null,
    dateAshSubmitted: r.date_ash_submitted ?? null,
    authStatus: r.auth_status ?? null,
    newAuth: r.new_auth ?? null,
    totalInsuranceReimbursement: r.total_insurance_reimbursement ?? null,
    totalPatientDue: r.total_patient_due ?? null,
    totalPatientPaid: r.total_patient_paid ?? null,
    assignmentOfBenefits: r.assignment_of_benefits ?? null,
    submissionStatus: r.submission_status ?? null,
    remarks: r.remarks ?? null,
  };
}

async function loadRows(patientId: string): Promise<CorrectionVisitRow[]> {
  const { data, error } = await (await sb())
    .from("visit_records")
    .select("auth_period, session_number, sessions_authorized, date_of_service, period_expired_at, date_ash_submitted, auth_status, new_auth, total_insurance_reimbursement, total_patient_due, total_patient_paid, assignment_of_benefits, submission_status, remarks")
    .eq("patient_id", patientId);
  if (error) throw error;
  return (data ?? []).map(toRow);
}

async function countClaims(patientId: string, authPeriod: number): Promise<number> {
  const { count, error } = await (await sb())
    .from("claims_records")
    .select("id", { count: "exact", head: true })
    .eq("patient_id", patientId)
    .eq("auth_period", authPeriod);
  if (error) throw error;
  return count ?? 0;
}

async function hasOpenDependents(patientId: string, authPeriod: number): Promise<boolean> {
  const holds = await (await sb())
    .from("authorization_request_holds")
    .select("id", { count: "exact", head: true })
    .eq("patient_id", patientId)
    .eq("auth_period", authPeriod)
    .is("released_at", null);
  if (holds.error) throw holds.error;
  if ((holds.count ?? 0) > 0) return true;
  const eob = await (await sb())
    .from("pending_eob_lines")
    .select("target")
    .eq("patient_id", patientId)
    .eq("status", "pending");
  if (eob.error) throw eob.error;
  return (eob.data ?? []).some((r: any) => Number(r.target?.auth_period) === authPeriod);
}

export async function getRestoreOptions(patientId: string, authPeriod: number): Promise<RestoreOptions | null> {
  const rows = await loadRows(patientId);
  if (!rows.some(r => r.authPeriod === authPeriod)) return null;
  const latest = Math.max(...rows.map(r => r.authPeriod));
  const later = latest > authPeriod;
  const [latestClaimCount, latestOpenDependents] = later
    ? await Promise.all([countClaims(patientId, latest), hasOpenDependents(patientId, latest)])
    : [0, false];
  return deriveRestoreOptions({ rows, authPeriod, latestClaimCount, latestOpenDependents });
}

/** What the void did to the patient's Auth Date / Auth Valid Until / insurance,
 * which the voided period's approval had overwritten (see migration 20261129000000). */
export type PatientFieldsOutcome = "restored" | "partially_restored" | "no_snapshot";

export async function voidAuthPeriod(patientId: string, authPeriod: number, reason: string, actor: ActorContext) {
  const { data, error } = await (await sb()).rpc("void_auth_period_with_audit", {
    p_patient_id: patientId,
    p_auth_period: authPeriod,
    p_reason: reason,
    p_actor_id: actor.actorId,
    p_actor_type: actor.actorType,
    p_actor_display: actor.actorDisplay,
  });
  if (error) throw error;
  const out = data as { voided_period: number; removed_rows: number; latest_period: number; patient_fields?: PatientFieldsOutcome };
  return { voidedPeriod: out.voided_period, removedRows: out.removed_rows, latestPeriod: out.latest_period, patientFields: out.patient_fields ?? "no_snapshot" };
}

export async function voidPeriodAndRestore(patientId: string, voidPeriod: number, restorePeriod: number, reason: string, actor: ActorContext) {
  const { data, error } = await (await sb()).rpc("void_period_and_restore_with_audit", {
    p_patient_id: patientId,
    p_void_period: voidPeriod,
    p_restore_period: restorePeriod,
    p_reason: reason,
    p_actor_id: actor.actorId,
    p_actor_type: actor.actorType,
    p_actor_display: actor.actorDisplay,
  });
  if (error) throw error;
  const out = data as { voided_period: number; removed_rows: number; restored_period: number; restored_rows: number; patient_fields?: PatientFieldsOutcome };
  return { voidedPeriod: out.voided_period, removedRows: out.removed_rows, restoredPeriod: out.restored_period, restoredRows: out.restored_rows, patientFields: out.patient_fields ?? "no_snapshot" };
}

/** Why an add_missing_session_with_audit refusal means the date was not synced. */
function rpcRefusal(err: unknown, item: SessionSyncItem): SessionSyncResult {
  const e = err as { code?: string; details?: string | null };
  const base = { authPeriod: item.authPeriod, dateOfService: item.dateOfService, status: "not_synced" as const };
  switch (e?.code) {
    case "P0061": {
      const [p, s] = (e.details ?? "").split(":");
      if (Number(p) === item.authPeriod) return { authPeriod: item.authPeriod, dateOfService: item.dateOfService, status: "linked", sessionNumber: s ? Number(s) : null, message: `Linked to Period ${p}, Session ${s || "?"}.` };
      return { ...base, reason: "recorded_in_other_period", message: `${item.dateOfService} is already recorded as Period ${p}, Session ${s || "?"}, but this claim line is filed under Period ${item.authPeriod}.` };
    }
    case "P0062": return { ...base, reason: "period_full", message: `All authorized sessions of Period ${item.authPeriod} already have a date of service.` };
    case "P0036": return { ...base, reason: "after_expiry", message: `${item.dateOfService} is after Period ${item.authPeriod} expired.` };
    case "P0060": return { ...base, reason: "future", message: `${item.dateOfService} is in the future.` };
    case "P0034": return { ...base, reason: "period_not_found", message: `Authorization Period ${item.authPeriod} has no sessions for this patient.` };
    default:
      console.error("[SessionSync] record failed:", err);
      return { ...base, reason: "error", message: `Could not record ${item.dateOfService}. Nothing was changed for it; retry the sync.` };
  }
}

/**
 * Links each claim service date to its session, recording clearly-eligible
 * missing ones in the claim's own period. Idempotent: a retry finds the
 * sessions it recorded and reports them as linked.
 */
export async function syncClaimSessions(patientId: string, items: SessionSyncItem[], actor: ActorContext): Promise<SessionSyncResult[]> {
  const valid = items.filter(i => /^\d{4}-\d{2}-\d{2}$/.test(i.dateOfService) && Number.isInteger(i.authPeriod) && i.authPeriod >= 1);
  if (valid.length === 0) return [];
  const rows = await loadRows(patientId);
  const plan = planSessionSync(rows, valid, newYorkDate(Date.now()));
  const results: SessionSyncResult[] = [];
  for (const { item, decision } of plan) {
    if (decision.kind === "linked") {
      results.push({ authPeriod: item.authPeriod, dateOfService: item.dateOfService, status: "linked", sessionNumber: decision.sessionNumber, message: `Linked to Period ${item.authPeriod}, Session ${decision.sessionNumber ?? "?"}.` });
    } else if (decision.kind === "not_synced") {
      results.push({ authPeriod: item.authPeriod, dateOfService: item.dateOfService, status: "not_synced", reason: decision.reason, message: decision.message });
    } else {
      try {
        const out = await addMissingSession(patientId, item.authPeriod, item.dateOfService, actor);
        results.push({ authPeriod: item.authPeriod, dateOfService: item.dateOfService, status: "recorded", sessionNumber: out.sessionNumber, message: `Recorded as Period ${item.authPeriod}, Session ${out.sessionNumber ?? "?"}.` });
      } catch (err) {
        results.push(rpcRefusal(err, item));
      }
    }
  }
  return results;
}

/** Retry for already-saved claims: the patient's claim lines in one period
 *  (optionally only the given claim ids), never across patients or periods. */
export async function syncSavedClaimSessions(patientId: string, authPeriod: number, claimIds: string[] | null, actor: ActorContext): Promise<SessionSyncResult[]> {
  let query = (await sb())
    .from("claims_records")
    .select("id, auth_period, date_of_service")
    .eq("patient_id", patientId)
    .eq("auth_period", authPeriod)
    .not("date_of_service", "is", null);
  if (claimIds && claimIds.length > 0) query = query.in("id", claimIds);
  const { data, error } = await query;
  if (error) throw error;
  const items = (data ?? []).map((r: any) => ({ authPeriod: r.auth_period, dateOfService: String(r.date_of_service).slice(0, 10), explicit: false }));
  return syncClaimSessions(patientId, items, actor);
}
