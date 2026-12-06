/**
 * server/dashboardMetrics.pg.integration.test.ts
 *
 * Real-Postgres tests for supabase/migrations/20261207000000_p4_p53_dashboard_metrics.sql,
 * synthetic data only. Databases: references/local-setup-schema.sql plus every
 * migration, then the P4-P53 migration applied a second time (re-runnable).
 *
 * Proves: dashboard_kpi_counts() equals the current dashboard computation
 * (the same shared/client helpers over the same rows); snapshot upsert is
 * idempotent per NY day; NY day boundary and the DST-safe cron tick; first-
 * dated-session new patients series; discharge/reactivate write exactly one
 * audit row atomically; service_role-only EXECUTE.
 *
 * Same harness as authRequestHold.pg.integration.test.ts: disposable
 * `postgres:16` Docker container; self-skips when Docker isn't available,
 * unless REQUIRE_PG_INTEGRATION=1 (CI's postgres-integration job).
 *
 *   npx vitest run server/dashboardMetrics.pg.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { readdirSync } from "node:fs";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveAuthPeriodMetrics, getPeriodMetrics, areAllAuthorizedSessionsUsed } from "@shared/authPeriodMetrics";
import { deriveAuthorizationUrgency } from "@shared/authUrgency";
import { deriveDashboardKpis } from "@/lib/dashboardOverview";
import type { AuthorizationOverviewRecord } from "@/lib/authorizationOverview";
import { classifyClaimFollowUp } from "./db";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CONTAINER_NAME = `dash-metrics-pg-${randomUUID().slice(0, 8)}`;
const MIGRATIONS_DIR = path.join(REPO_ROOT, "supabase", "migrations");
const P53_MIGRATION = "20261207000000_p4_p53_dashboard_metrics.sql";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const HAS_DOCKER = dockerAvailable();
if (process.env.REQUIRE_PG_INTEGRATION === "1" && !HAS_DOCKER) {
  throw new Error("REQUIRE_PG_INTEGRATION=1 but docker is not available");
}

function sh(cmd: string, args: string[]) {
  return execFileSync(cmd, args, { encoding: "utf8" });
}
function psqlFile(db: string, filePath: string) {
  const remote = "/tmp/apply.sql";
  sh("docker", ["cp", filePath, `${CONTAINER_NAME}:${remote}`]);
  sh("docker", ["exec", "-e", "PGPASSWORD=postgres", CONTAINER_NAME, "psql", "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-f", remote]);
}
function psqlInline(db: string, sql: string) {
  sh("docker", ["exec", "-e", "PGPASSWORD=postgres", CONTAINER_NAME, "psql", "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-c", sql]);
}

let port = 0;
async function waitForReady() {
  for (let i = 0; i < 30; i++) {
    try {
      sh("docker", ["exec", CONTAINER_NAME, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error("Postgres container did not become ready in time");
}

async function q<T = Record<string, unknown>>(db: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ host: "127.0.0.1", port, user: "postgres", password: "postgres", database: db });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows as T[];
  } finally {
    await client.end();
  }
}

const SUPABASE_ROLES = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
  END $$;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
`;

const ACTOR = ["00000000-0000-4000-8000-0000000000d4", "clinic_user", "Synthetic Staff"] as const;
const NOW = new Date("2026-12-06T17:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY_MS).toISOString().slice(0, 10);

type KpiRow = { active_patients: number; completed_patients: number; auth_attention: number; on_hold: number; claims_follow_up: number };

async function kpiCounts(db: string, at: Date = NOW): Promise<KpiRow> {
  const [row] = await q<KpiRow>(db, "SELECT * FROM public.dashboard_kpi_counts($1)", [at.toISOString()]);
  return row;
}

async function addPatient(db: string, opts: { name?: string; active?: boolean; authValidUntil?: number | null } = {}) {
  const [{ id }] = await q<{ id: string }>(db,
    "INSERT INTO public.patients (name, is_active, auth_valid_until) VALUES ($1, $2, $3) RETURNING id",
    [opts.name ?? `Synthetic ${randomUUID().slice(0, 6)}`, opts.active ?? true, opts.authValidUntil ?? null]);
  return id;
}
async function addVisit(db: string, patientId: string, v: {
  period?: number; session?: number | null; authorized?: number | null; dos?: string | null; status?: string; id?: string;
}) {
  await q(db,
    `INSERT INTO public.visit_records (id, patient_id, auth_period, session_number, sessions_authorized, date_of_service, auth_status)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7)`,
    [v.id ?? null, patientId, v.period ?? 1, v.session ?? null, v.authorized ?? null, v.dos ?? null, v.status ?? "approved"]);
}
/** A period of `authorized` sessions, the first `used` dated. */
async function addPeriod(db: string, patientId: string, period: number, authorized: number, used: number, status = "approved") {
  for (let s = 1; s <= authorized; s++) {
    await addVisit(db, patientId, {
      period, session: s, authorized: s === 1 ? authorized : null,
      dos: s <= used ? daysAgo(60 - s - period * 10) : null, status,
    });
  }
}
async function addHold(db: string, patientId: string, period: number | null) {
  await q(db,
    `INSERT INTO public.authorization_request_holds (patient_id, auth_period, reason, held_by, held_by_type, held_by_display)
     VALUES ($1, $2, 'Waiting on referral', $3, $4, $5)`, [patientId, period, ...ACTOR]);
}
async function addClaim(db: string, patientId: string, status: string, submitted: string | null, reimbursement: number | null, resolved = false) {
  await q(db,
    `INSERT INTO public.claims_records (patient_id, auth_period, claim_status, claim_submitted_date, insurance_reimbursement, is_resolved)
     VALUES ($1, 1, $2, $3, $4, $5)`, [patientId, status, submitted, reimbursement, resolved]);
}

/**
 * The dashboard's current computation, ported over the same rows:
 * getAuthAlertSummaries + getCompletedPatients + getFollowUpClaims (server/db.ts,
 * server/routers.ts) feeding deriveDashboardKpis (client/src/lib/dashboardOverview.ts),
 * with the same read orders and row mapping (toPatient / toVisitRecord).
 */
async function currentDashboardKpis(db: string, now: Date) {
  const patients = await q<{ id: string; name: string; is_active: boolean; auth_valid_until: string | null }>(db,
    "SELECT id, name, is_active, auth_valid_until FROM public.patients ORDER BY name, id");
  const mapVisit = (r: any) => ({
    patientId: r.patient_id as string,
    authPeriod: (r.auth_period ?? 1) as number,
    sessionsAuthorized: (r.sessions_authorized ?? null) as number | null,
    dateOfService: r.date_of_service ? new Date(`${r.date_of_service}T00:00:00Z`) : null,
    authStatus: (r.auth_status ?? "none") as string,
    periodExpiredAt: r.period_expired_at ? new Date(r.period_expired_at) : null,
  });
  const visitCols = "patient_id, auth_period, sessions_authorized, date_of_service::text AS date_of_service, auth_status, period_expired_at";
  const alertVisits = (await q(db, `SELECT ${visitCols} FROM public.visit_records ORDER BY auth_period, session_number, id`)).map(mapVisit);
  const idVisits = (await q(db, `SELECT ${visitCols} FROM public.visit_records ORDER BY id`)).map(mapVisit);
  const holdRows = await q<{ patient_id: string; auth_period: number | null; id: string }>(db,
    "SELECT id, patient_id, auth_period FROM public.authorization_request_holds WHERE released_at IS NULL ORDER BY id");
  const holds = new Map<string, { holdId: string; authPeriod: number | null; reason: string; heldAt: string; heldByDisplay: string }>();
  for (const h of holdRows) holds.set(h.patient_id, { holdId: h.id, authPeriod: h.auth_period, reason: "r", heldAt: "", heldByDisplay: "" });

  const authAlerts: AuthorizationOverviewRecord[] = patients.map(p => {
    const isActive = p.is_active !== false;
    const authValidUntil = p.auth_valid_until == null ? null : Number(p.auth_valid_until);
    const pVisits = alertVisits.filter(v => v.patientId === p.id);
    const hold = holds.get(p.id) ?? null;
    if (pVisits.length === 0) {
      return { patientId: p.id, patientName: p.name, insurance: null, authPeriod: null, sessionsAuthorized: null,
        sessionsRemaining: null, authStatus: "none", authValidUntil, urgency: "ok", isActive, hold };
    }
    const { periods, activePeriod } = deriveAuthPeriodMetrics(pVisits);
    const targetPeriod = activePeriod ?? periods[periods.length - 1];
    const targetVisits = pVisits.filter(v => v.authPeriod === targetPeriod);
    const sessionsRemaining = activePeriod !== null ? getPeriodMetrics(pVisits, targetPeriod).remaining : 0;
    const authStatus = targetVisits[targetVisits.length - 1]?.authStatus ?? "none";
    const targetMetrics = getPeriodMetrics(pVisits, targetPeriod);
    const { urgency, authExpiryWarning } = deriveAuthorizationUrgency({
      remaining: sessionsRemaining, authStatus, authValidUntil, now, periodExpired: targetMetrics.expired,
    });
    return { patientId: p.id, patientName: p.name, insurance: null, authPeriod: targetPeriod,
      sessionsAuthorized: targetVisits.find(v => v.sessionsAuthorized != null)?.sessionsAuthorized ?? null,
      sessionsRemaining, authStatus, authValidUntil, urgency, authExpiryWarning,
      periodExpired: targetMetrics.expired, isActive, hold };
  });

  const completedIds = new Set(
    [...patients].map(p => p.id).filter(id => areAllAuthorizedSessionsUsed(idVisits.filter(v => v.patientId === id))),
  );
  const activePatients = patients.filter(p => p.is_active !== false);

  const claims = await q<{ claim_status: string; insurance_reimbursement: string | null; claim_submitted_date: string | null }>(db,
    `SELECT c.claim_status, c.insurance_reimbursement, c.claim_submitted_date::text AS claim_submitted_date
     FROM public.claims_records c JOIN public.patients p ON p.id = c.patient_id
     WHERE c.claim_status IN ('denied','rejected','pended','resubmitted','pending','submitted','approved') AND c.is_resolved <> true
     ORDER BY c.id`);
  const followUp = claims.filter(c => classifyClaimFollowUp({
    claimStatus: c.claim_status,
    insuranceReimbursement: c.insurance_reimbursement == null ? null : Number(c.insurance_reimbursement),
    claimSubmittedDate: c.claim_submitted_date,
  }, now) !== null);

  const k = deriveDashboardKpis({
    activePatientCount: activePatients.length,
    authAlerts,
    followUpClaimCount: followUp.length,
    completedPatientCount: activePatients.filter(p => completedIds.has(p.id)).length,
  });
  return {
    active_patients: k.activePatients,
    completed_patients: k.completedPatients,
    auth_attention: k.authorizationAttention,
    on_hold: k.pendingAuthorizationRequest,
    claims_follow_up: k.claimsFollowUp,
  };
}

/** Covers every KPI branch, including order-sensitive picks. */
async function seedParityDataset(db: string) {
  const far = NOW.getTime() + 90 * DAY_MS;
  const ok = await addPatient(db, { name: "A Ok", authValidUntil: far });                 // ok
  await addPeriod(db, ok, 1, 12, 3);
  const exhausted = await addPatient(db, { name: "B Exhausted" });                        // attention + completed
  await addPeriod(db, exhausted, 1, 8, 8);
  const discharged = await addPatient(db, { name: "C Discharged", active: false });       // inactive, completed but not active
  await addPeriod(db, discharged, 1, 2, 2);
  await addHold(db, discharged, 1);                                                       // discharged hold: not on hold
  const expired = await addPatient(db, { name: "D Expired" });                            // expired → attention
  await addPeriod(db, expired, 1, 10, 3);
  await q(db, "SELECT public.set_auth_period_expired_with_audit($1, 1, true, 'Synthetic expiry', $2, $3, $4)", [expired, ...ACTOR]);
  const held = await addPatient(db, { name: "E Held" });                                  // on hold + completed
  await addPeriod(db, held, 1, 4, 4);
  await addHold(db, held, 1);
  const pending = await addPatient(db, { name: "F Pending" });                            // pending period 2 → attention
  await addPeriod(db, pending, 1, 2, 2);
  await addPeriod(db, pending, 2, 6, 0, "pending");
  const critical = await addPatient(db, { name: "G Critical" });                          // critical
  await addPeriod(db, critical, 1, 5, 3);
  const expiring = await addPatient(db, { name: "H Expiring", authValidUntil: NOW.getTime() + 3 * DAY_MS }); // warning
  await addPeriod(db, expiring, 1, 10, 1);
  const lapsed = await addPatient(db, { name: "H2 Lapsed", authValidUntil: NOW.getTime() - DAY_MS });        // already expired date → warning
  await addPeriod(db, lapsed, 1, 10, 1);
  const noVisitsHeld = await addPatient(db, { name: "I No visits held" });                // on hold (null period)
  await addHold(db, noVisitsHeld, null);
  await addPatient(db, { name: "J No visits", authValidUntil: NOW.getTime() - DAY_MS });  // ok (no-visit branch ignores expiry)
  const superseded = await addPatient(db, { name: "K Superseded hold" });                 // hold on old period → ok
  await addPeriod(db, superseded, 1, 3, 3);
  await addPeriod(db, superseded, 2, 10, 0);
  await addHold(db, superseded, 1);
  const denied = await addPatient(db, { name: "L Denied" });                              // denied → attention
  await addPeriod(db, denied, 1, 10, 1, "denied");
  // Order trap: by (period, session, id) the first authorized row says 4 (exhausted);
  // by id it says 10 (not completed).
  const trap = await addPatient(db, { name: "M Order trap" });
  await addVisit(db, trap, { id: "00000000-0000-4000-8000-00000000000a", session: 2, authorized: 10, dos: daysAgo(20) });
  await addVisit(db, trap, { id: "00000000-0000-4000-8000-00000000000b", session: 1, authorized: 4, dos: daysAgo(21) });
  await addVisit(db, trap, { id: "00000000-0000-4000-8000-00000000000c", session: 3, dos: daysAgo(19) });
  await addVisit(db, trap, { id: "00000000-0000-4000-8000-00000000000d", session: 4, dos: daysAgo(18) });

  // Claims follow-up: every rule, both sides.
  await addClaim(db, ok, "rejected", null, null);              // yes
  await addClaim(db, ok, "denied", daysAgo(2), 0);              // yes
  await addClaim(db, ok, "pended", daysAgo(2), null);           // yes
  await addClaim(db, ok, "approved", daysAgo(5), null);         // yes (unpaid)
  await addClaim(db, ok, "approved", daysAgo(5), 0);            // yes (zero)
  await addClaim(db, ok, "approved", daysAgo(5), 120.5);        // no (paid)
  await addClaim(db, ok, "pending", daysAgo(40), 50);           // yes (stale)
  await addClaim(db, ok, "pending", daysAgo(10), null);         // no (fresh)
  await addClaim(db, ok, "pending", daysAgo(30), null);         // yes (submitted 00:00Z, NOW 17:00Z → 30.7 days > 30)
  await addClaim(db, ok, "submitted", daysAgo(45), null);       // yes (stale unpaid)
  await addClaim(db, ok, "submitted", daysAgo(45), 80);         // no (paid)
  await addClaim(db, ok, "submitted", null, null);              // no (no date)
  await addClaim(db, ok, "resubmitted", daysAgo(31), 10);       // yes
  await addClaim(db, ok, "resubmitted", daysAgo(29), null);     // no
  await addClaim(db, ok, "rejected", null, null, true);         // no (resolved)
  await addClaim(db, discharged, "denied", null, null);         // yes (discharged patients' claims still count)
}

describe.skipIf(!HAS_DOCKER)("P4-P53 dashboard metrics (real Postgres)", () => {
  beforeAll(async () => {
    sh("docker", ["run", "-d", "--name", CONTAINER_NAME, "-e", "POSTGRES_PASSWORD=postgres", "-p", "127.0.0.1::5432", "postgres:16"]);
    const match = sh("docker", ["port", CONTAINER_NAME, "5432"]).trim().match(/:(\d+)$/);
    if (!match) throw new Error("Could not parse published port");
    port = Number(match[1]);
    await waitForReady();

    const migrations = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const db of ["parity_db", "work_db"]) {
      psqlInline("postgres", `CREATE DATABASE ${db}`);
      psqlInline(db, SUPABASE_ROLES);
      psqlFile(db, path.join(REPO_ROOT, "references", "local-setup-schema.sql"));
      for (const f of migrations) psqlFile(db, path.join(MIGRATIONS_DIR, f));
      psqlFile(db, path.join(MIGRATIONS_DIR, P53_MIGRATION)); // re-runnable
    }
  }, 240_000);

  afterAll(() => {
    try { sh("docker", ["rm", "-f", CONTAINER_NAME]); } catch { /* already gone */ }
  });

  it("migration: one snapshot taken at apply time; no pg_cron on plain Postgres (job skipped)", async () => {
    const rows = await q<{ n: number }>("parity_db", "SELECT count(*)::int AS n FROM public.dashboard_daily_snapshots");
    expect(rows[0].n).toBe(1);
    const cron = await q("parity_db", "SELECT 1 FROM pg_extension WHERE extname = 'pg_cron'");
    expect(cron).toHaveLength(0);
  });

  it("PARITY: dashboard_kpi_counts() equals the current dashboard computation", async () => {
    await seedParityDataset("parity_db");
    const sql = await kpiCounts("parity_db");
    const current = await currentDashboardKpis("parity_db", NOW);
    expect(sql).toEqual(current);
    // Pin the synthetic expectation too, so both sides can't drift together.
    expect(sql).toEqual({ active_patients: 13, completed_patients: 2, auth_attention: 8, on_hold: 2, claims_follow_up: 10 });
  });

  it("PARITY holds at other instants (expiry window and staleness move with now)", async () => {
    for (const at of [new Date(NOW.getTime() + 5 * DAY_MS), new Date(NOW.getTime() - 20 * DAY_MS)]) {
      expect(await kpiCounts("parity_db", at)).toEqual(await currentDashboardKpis("parity_db", at));
    }
  });

  it("snapshot is idempotent per NY day: two runs → one row with the newer values", async () => {
    const db = "work_db";
    await q(db, "DELETE FROM public.dashboard_daily_snapshots");
    await q(db, "SELECT public.dashboard_take_snapshot($1)", ["2026-12-06T15:00:00Z"]);
    await addPatient(db);
    await q(db, "SELECT public.dashboard_take_snapshot($1)", ["2026-12-06T20:00:00Z"]);
    const rows = await q<{ snapshot_date: string; active_patients: number }>(db,
      "SELECT snapshot_date::text AS snapshot_date, active_patients FROM public.dashboard_daily_snapshots");
    expect(rows).toHaveLength(1);
    expect(rows[0].snapshot_date).toBe("2026-12-06");
    expect(rows[0].active_patients).toBe((await kpiCounts(db)).active_patients);
  });

  it("NY day boundary: 23:59 and 00:01 New York are two different dates", async () => {
    const db = "work_db";
    await q(db, "DELETE FROM public.dashboard_daily_snapshots");
    await q(db, "SELECT public.dashboard_take_snapshot($1)", ["2026-12-07T04:59:00Z"]); // 23:59 EST Dec 6
    await q(db, "SELECT public.dashboard_take_snapshot($1)", ["2026-12-07T05:01:00Z"]); // 00:01 EST Dec 7
    await q(db, "SELECT public.dashboard_take_snapshot($1)", ["2026-07-07T03:59:00Z"]); // 23:59 EDT Jul 6
    const rows = await q<{ d: string }>(db, "SELECT snapshot_date::text AS d FROM public.dashboard_daily_snapshots ORDER BY 1");
    expect(rows.map(r => r.d)).toEqual(["2026-07-06", "2026-12-06", "2026-12-07"]);
  });

  it("cron tick (03:55 and 04:55 UTC) writes exactly once per NY day, both DST seasons and change days", async () => {
    const db = "work_db";
    const tick = async (at: string) => (await q<{ r: boolean }>(db, "SELECT public.dashboard_snapshot_cron_tick($1) AS r", [at]))[0].r;
    // Summer (EDT): 03:55Z = 23:55 NY, 04:55Z = 00:55 NY.
    expect(await tick("2026-07-08T03:55:00Z")).toBe(true);
    expect(await tick("2026-07-08T04:55:00Z")).toBe(false);
    // Winter (EST): 03:55Z = 22:55 NY, 04:55Z = 23:55 NY.
    expect(await tick("2026-12-08T03:55:00Z")).toBe(false);
    expect(await tick("2026-12-08T04:55:00Z")).toBe(true);
    // Spring forward (Sun 2026-03-08) and fall back (Sun 2026-11-01): that day's 23:55 still fires once.
    expect([await tick("2026-03-08T04:55:00Z"), await tick("2026-03-09T03:55:00Z"), await tick("2026-03-09T04:55:00Z")]).toEqual([true, true, false]);
    expect([await tick("2026-11-01T03:55:00Z"), await tick("2026-11-02T03:55:00Z"), await tick("2026-11-02T04:55:00Z")]).toEqual([true, false, true]);
  });

  it("new patients series: first dated session counts once; later sessions and undated/bulk patients don't", async () => {
    const db = "work_db";
    const a = await addPatient(db);
    await addVisit(db, a, { session: 1, authorized: 5, dos: "2026-10-03" });
    await addVisit(db, a, { session: 2, dos: "2026-10-05" });
    await addVisit(db, a, { session: 3, dos: null });
    const b = await addPatient(db);
    await addVisit(db, b, { session: 2, authorized: 5, dos: "2026-10-05" });
    await addVisit(db, b, { session: 1, dos: "2026-10-04" }); // earlier date wins, whatever the session number
    const bulk = await addPatient(db);                        // bulk-created: undated rows only
    await addVisit(db, bulk, { session: 1, authorized: 5, dos: null });
    await addPatient(db);                                     // no visits at all

    const rows = await q<{ day: string; new_patients: number }>(db,
      "SELECT day::text AS day, new_patients FROM public.dashboard_new_patients_series('2026-10-02', '2026-10-06')");
    expect(rows).toEqual([
      { day: "2026-10-02", new_patients: 0 },
      { day: "2026-10-03", new_patients: 1 },
      { day: "2026-10-04", new_patients: 1 },
      { day: "2026-10-05", new_patients: 0 },
      { day: "2026-10-06", new_patients: 0 },
    ]);
    await expect(q(db, "SELECT * FROM public.dashboard_new_patients_series('2026-10-06', '2026-10-02')")).rejects.toMatchObject({ code: "22023" });
    await expect(q(db, "SELECT * FROM public.dashboard_new_patients_series('2024-01-01', '2026-01-01')")).rejects.toMatchObject({ code: "22023" });
  });

  describe("discharge / reactivate audit", () => {
    const setActive = (db: string, id: string, active: boolean, date: number | null, reason: string | null) =>
      q(db, "SELECT public.set_patient_active_with_audit($1, $2, $3, $4, $5, $6, $7) AS r", [id, active, date, reason, ...ACTOR]);
    const audits = (db: string, id: string) => q<{ action: string; actor_id: string; before_data: any; after_data: any; old_value: string; new_value: string }>(db,
      "SELECT action, actor_id::text, before_data, after_data, old_value, new_value FROM public.audit_logs WHERE entity_type = 'patient' AND entity_id = $1 ORDER BY created_at", [id]);
    const patient = async (db: string, id: string) => (await q<{ is_active: boolean; discharge_date: string | null; discharge_reason: string | null }>(db,
      "SELECT is_active, discharge_date, discharge_reason FROM public.patients WHERE id = $1", [id]))[0];

    it("discharge then reactivate: exactly one audit row each, same behaviour as before", async () => {
      const db = "work_db";
      const id = await addPatient(db);
      await setActive(db, id, false, 1_764_000_000_000, "Goals met");
      expect(await patient(db, id)).toEqual({ is_active: false, discharge_date: "1764000000000", discharge_reason: "Goals met" });
      await setActive(db, id, false, 1_764_000_000_000, "Goals met"); // no change → no row
      await setActive(db, id, true, null, null);
      expect(await patient(db, id)).toEqual({ is_active: true, discharge_date: null, discharge_reason: null });

      const rows = await audits(db, id);
      expect(rows.map(r => r.action)).toEqual(["PATIENT_DISCHARGED", "PATIENT_REACTIVATED"]);
      expect(rows[0]).toMatchObject({
        actor_id: ACTOR[0], old_value: "active", new_value: "discharged",
        before_data: { is_active: true, discharge_date: null },
        after_data: { is_active: false, discharge_date: 1764000000000, discharge_reason: "Goals met" },
      });
      expect(rows[1]).toMatchObject({
        old_value: "discharged", new_value: "active",
        before_data: { is_active: false, discharge_date: 1764000000000 },
        after_data: { is_active: true, discharge_date: null },
      });
    });

    it("atomic: a failing audit insert leaves the patient unchanged and writes nothing", async () => {
      const db = "work_db";
      const id = await addPatient(db);
      psqlInline(db, `
        CREATE OR REPLACE FUNCTION public.p53_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'forced audit failure'; END $$;
        CREATE TRIGGER p53_fail_audit BEFORE INSERT ON public.audit_logs
          FOR EACH ROW WHEN (NEW.action IN ('PATIENT_DISCHARGED', 'PATIENT_REACTIVATED')) EXECUTE FUNCTION public.p53_fail_audit();`);
      try {
        await expect(setActive(db, id, false, 1_764_000_000_000, "x")).rejects.toThrow(/forced audit failure/);
        expect(await patient(db, id)).toEqual({ is_active: true, discharge_date: null, discharge_reason: null });
        expect(await audits(db, id)).toHaveLength(0);
      } finally {
        psqlInline(db, "DROP TRIGGER p53_fail_audit ON public.audit_logs; DROP FUNCTION public.p53_fail_audit();");
      }
    });

    it("unknown patient: no-op, no audit row (as the old plain UPDATE)", async () => {
      const [{ r }] = await setActive("work_db", randomUUID(), false, 1, null) as Array<{ r: { changed: boolean } }>;
      expect(r).toEqual({ changed: false });
    });
  });

  it("EXECUTE grants: anon/authenticated cannot call the new functions; table is service_role-only", async () => {
    const fns = [
      "public.dashboard_kpi_counts(timestamptz)",
      "public.dashboard_take_snapshot(timestamptz)",
      "public.dashboard_snapshot_cron_tick(timestamptz)",
      "public.dashboard_new_patients_series(date, date)",
      "public.set_patient_active_with_audit(uuid, boolean, bigint, text, uuid, text, text)",
    ];
    for (const fn of fns) {
      const [row] = await q<{ anon: boolean; auth: boolean; svc: boolean }>("work_db",
        `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
                has_function_privilege('authenticated', $1, 'EXECUTE') AS auth,
                has_function_privilege('service_role', $1, 'EXECUTE') AS svc`, [fn]);
      expect(row, fn).toEqual({ anon: false, auth: false, svc: true });
    }
    const [t] = await q<{ anon: boolean; auth: boolean; rls: boolean }>("work_db",
      `SELECT has_table_privilege('anon', 'public.dashboard_daily_snapshots', 'SELECT') AS anon,
              has_table_privilege('authenticated', 'public.dashboard_daily_snapshots', 'SELECT') AS auth,
              (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.dashboard_daily_snapshots'::regclass) AS rls`);
    expect(t).toEqual({ anon: false, auth: false, rls: true });
    // And a real call as anon is refused.
    await expect(q("work_db", "SET ROLE anon; SELECT * FROM public.dashboard_kpi_counts();")).rejects.toMatchObject({ code: "42501" });
  });
});
