/**
 * server/dashboardEstimatedSeries.pg.integration.test.ts
 *
 * Real-Postgres tests for supabase/migrations/20261208000000_p4_p56_dashboard_estimated_series.sql,
 * synthetic data only: references/local-setup-schema.sql plus every migration,
 * then the P4-P56 migration applied a second time (re-runnable).
 *
 * Proves: estimated Active / Completed match a hand-computed fixture
 * (created / first-session / discharged on various days, New York day
 * boundary, a later period appearing); no estimated point on or after the
 * first snapshot; with no snapshot the estimate on today equals
 * dashboard_kpi_counts(); service_role-only EXECUTE.
 *
 * Same harness as dashboardMetrics.pg.integration.test.ts: disposable
 * `postgres:16` Docker container; self-skips without Docker unless
 * REQUIRE_PG_INTEGRATION=1 (CI's postgres-integration job).
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { readdirSync } from "node:fs";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CONTAINER_NAME = `dash-est-pg-${randomUUID().slice(0, 8)}`;
const MIGRATIONS_DIR = path.join(REPO_ROOT, "supabase", "migrations");
const P56_MIGRATION = "20261208000000_p4_p56_dashboard_estimated_series.sql";
const DB = "est_db";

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

async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new Client({ host: "127.0.0.1", port, user: "postgres", password: "postgres", database: DB });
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

/** New York noon on a calendar day, as an ISO instant (EST in November: UTC−5). */
const nyNoon = (day: string) => `${day}T17:00:00Z`;
const ms = (iso: string) => new Date(iso).getTime();

async function addPatient(opts: { created: string; active?: boolean; dischargedAt?: string | null }) {
  const [{ id }] = await q<{ id: string }>(
    "INSERT INTO public.patients (name, is_active, created_at, discharge_date) VALUES ($1, $2, $3, $4) RETURNING id",
    [`Synthetic ${randomUUID().slice(0, 6)}`, opts.active ?? true, opts.created, opts.dischargedAt ? ms(opts.dischargedAt) : null]);
  return id;
}
async function addVisit(patientId: string, v: { period: number; session: number; authorized?: number | null; dos?: string | null; created: string }) {
  await q(
    `INSERT INTO public.visit_records (patient_id, auth_period, session_number, sessions_authorized, date_of_service, auth_status, created_at)
     VALUES ($1, $2, $3, $4, $5, 'approved', $6)`,
    [patientId, v.period, v.session, v.authorized ?? null, v.dos ?? null, v.created]);
}

type Row = { day: string; active_patients: number; completed_patients: number };
async function series(from: string, to: string): Promise<Row[]> {
  return q<Row>("SELECT day::text AS day, active_patients, completed_patients FROM public.dashboard_estimated_series($1, $2) ORDER BY day", [from, to]);
}

const dayList = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
};

/*
 * Hand-computed fixture (all dates New York calendar days, November 2026):
 *   A  created 11-05 noon, active, no visits                     → active from 11-05
 *   B  created 11-15 noon, first dated session 11-03 (5 auth)    → active from 11-03 (bulk-entered later)
 *   C  created 11-02 noon, discharged 11-10 15:00 NY             → active 11-02 … 11-09
 *   D  discharged, no discharge_date                             → never counted
 *   E  created 2026-11-06 03:30Z = 11-05 22:30 NY                → active from 11-05 (NY day, not UTC)
 *   F  created 11-25 noon                                        → after the window
 *   G  created 11-01 noon, active
 *        period 1: 2 authorized, rows created 11-01, dated 11-04 and 11-06 → done 11-06
 *        period 2: 1 authorized, row created 11-08, dated 11-12           → exists 11-08, done 11-12
 *      → completed 11-06, 11-07; not 11-08 … 11-11 (period 2 open); completed 11-12 on
 *   First real snapshot: 11-20 → estimates stop at 11-19.
 */
function expectedActive(day: string): number {
  let n = 0;
  if (day >= "2026-11-01") n++;                      // G
  if (day >= "2026-11-02" && day < "2026-11-10") n++; // C
  if (day >= "2026-11-03") n++;                      // B
  if (day >= "2026-11-05") n += 2;                   // A, E
  return n;
}
function expectedCompleted(day: string): number {
  return (day >= "2026-11-06" && day <= "2026-11-07") || day >= "2026-11-12" ? 1 : 0;
}

describe.skipIf(!HAS_DOCKER)("P4-P56 estimated dashboard series (real Postgres)", () => {
  beforeAll(async () => {
    sh("docker", ["run", "-d", "--name", CONTAINER_NAME, "-e", "POSTGRES_PASSWORD=postgres", "-p", "127.0.0.1::5432", "postgres:16"]);
    const match = sh("docker", ["port", CONTAINER_NAME, "5432"]).trim().match(/:(\d+)$/);
    if (!match) throw new Error("Could not parse published port");
    port = Number(match[1]);
    await waitForReady();

    psqlInline("postgres", `CREATE DATABASE ${DB}`);
    psqlInline(DB, SUPABASE_ROLES);
    psqlFile(DB, path.join(REPO_ROOT, "references", "local-setup-schema.sql"));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) psqlFile(DB, path.join(MIGRATIONS_DIR, f));
    psqlFile(DB, path.join(MIGRATIONS_DIR, P56_MIGRATION)); // re-runnable

    await addPatient({ created: nyNoon("2026-11-05") });                                    // A
    const b = await addPatient({ created: nyNoon("2026-11-15") });                          // B
    await addVisit(b, { period: 1, session: 1, authorized: 5, dos: "2026-11-03", created: nyNoon("2026-11-15") });
    await addPatient({ created: nyNoon("2026-11-02"), active: false, dischargedAt: "2026-11-10T20:00:00Z" }); // C
    await addPatient({ created: nyNoon("2026-11-01"), active: false, dischargedAt: null }); // D
    await addPatient({ created: "2026-11-06T03:30:00Z" });                                 // E
    await addPatient({ created: nyNoon("2026-11-25") });                                    // F
    const g = await addPatient({ created: nyNoon("2026-11-01") });                          // G
    await addVisit(g, { period: 1, session: 1, authorized: 2, dos: "2026-11-04", created: nyNoon("2026-11-01") });
    await addVisit(g, { period: 1, session: 2, dos: "2026-11-06", created: nyNoon("2026-11-01") });
    await addVisit(g, { period: 2, session: 1, authorized: 1, dos: "2026-11-12", created: nyNoon("2026-11-08") });
  }, 240_000);

  afterAll(() => {
    try { sh("docker", ["rm", "-f", CONTAINER_NAME]); } catch { /* already gone */ }
  });

  it("matches the hand-computed fixture day by day, and stops before the first snapshot", async () => {
    await q("DELETE FROM public.dashboard_daily_snapshots");
    await q(`INSERT INTO public.dashboard_daily_snapshots (snapshot_date, active_patients, completed_patients, auth_attention, on_hold, claims_follow_up)
             VALUES ('2026-11-20', 4, 1, 0, 0, 0)`);
    const rows = await series("2026-10-30", "2026-11-25");
    const expected = dayList("2026-10-30", "2026-11-19").map(day => ({
      day, active_patients: expectedActive(day), completed_patients: expectedCompleted(day),
    }));
    expect(rows).toEqual(expected);
    // Gap to the first snapshot: last estimated day 11-19 = 4 active / 1 completed, snapshot 11-20 = 4 / 1.
    expect(rows.at(-1)).toEqual({ day: "2026-11-19", active_patients: 4, completed_patients: 1 });
  });

  it("no estimated point on or after the first snapshot date", async () => {
    await q("DELETE FROM public.dashboard_daily_snapshots");
    await q(`INSERT INTO public.dashboard_daily_snapshots (snapshot_date, active_patients, completed_patients, auth_attention, on_hold, claims_follow_up)
             VALUES ('2026-11-10', 0, 0, 0, 0, 0), ('2026-11-11', 0, 0, 0, 0, 0)`);
    const rows = await series("2026-11-01", "2026-11-30");
    expect(rows.every(r => r.day < "2026-11-10")).toBe(true);
    expect(rows).toHaveLength(9);
    expect(await series("2026-11-10", "2026-11-30")).toEqual([]);
    expect(await series("2026-11-15", "2026-11-30")).toEqual([]);
  });

  it("no snapshot at all: runs to p_to, and today's estimate equals dashboard_kpi_counts()", async () => {
    await q("DELETE FROM public.dashboard_daily_snapshots");
    const [{ today }] = await q<{ today: string }>("SELECT ((now() AT TIME ZONE 'America/New_York')::date)::text AS today");
    const rows = await series("2026-11-01", today);
    expect(rows.at(-1)!.day).toBe(today);
    const [k] = await q<{ active_patients: number; completed_patients: number }>("SELECT active_patients, completed_patients FROM public.dashboard_kpi_counts()");
    expect({ active_patients: rows.at(-1)!.active_patients, completed_patients: rows.at(-1)!.completed_patients }).toEqual(k);
  });

  it("rejects an invalid range", async () => {
    await expect(q("SELECT * FROM public.dashboard_estimated_series('2026-11-10', '2026-11-01')")).rejects.toMatchObject({ code: "22023" });
    await expect(q("SELECT * FROM public.dashboard_estimated_series('2025-01-01', '2026-11-01')")).rejects.toMatchObject({ code: "22023" });
  });

  it("EXECUTE: service_role only; anon and authenticated cannot call it", async () => {
    const fn = "public.dashboard_estimated_series(date, date)";
    const [row] = await q<{ anon: boolean; auth: boolean; svc: boolean; definer: boolean; path: string[] }>(
      `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', $1, 'EXECUTE') AS auth,
              has_function_privilege('service_role', $1, 'EXECUTE') AS svc,
              p.prosecdef AS definer, p.proconfig AS path
       FROM pg_proc p WHERE p.oid = $1::regprocedure`, [fn]);
    expect(row).toMatchObject({ anon: false, auth: false, svc: true, definer: true });
    expect(row.path).toEqual(["search_path=pg_catalog, public"]);
    await expect(q("SET ROLE anon; SELECT * FROM public.dashboard_estimated_series('2026-11-01', '2026-11-02');")).rejects.toMatchObject({ code: "42501" });
    await expect(q("SET ROLE authenticated; SELECT * FROM public.dashboard_estimated_series('2026-11-01', '2026-11-02');")).rejects.toMatchObject({ code: "42501" });
  });
});
