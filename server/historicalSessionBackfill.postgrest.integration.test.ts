/**
 * server/historicalSessionBackfill.postgrest.integration.test.ts
 *
 * Historical authorization-period corrections, end to end through the REAL app:
 *
 *   appRouter.createCaller → server/routers.ts → server/db.ts →
 *   @supabase/supabase-js → local PostgREST → Postgres 16 with every migration.
 *
 * Scenario staff reported: Period 1 is Expired (or used up) and Period 2 is
 * current. A visit that really happened in Period 1 was never recorded, so it
 * has no session row and no CMS-1500 line. Restore Period is (correctly)
 * refused while a newer period exists, and Correct Count is refused on an
 * Expired period, so there was no way to record it in Period 1.
 *
 * Synthetic data only. Same harness as authRequestHoldFlow.postgrest.integration.test.ts;
 * self-skips without Docker / the PostgREST image.
 *
 *   npx vitest run server/historicalSessionBackfill.postgrest.integration.test.ts
 */
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { Client } from "pg";
import { SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthenticatedUser } from "./_core/sdk";
import type { TrpcContext } from "./_core/context";
import { determineActivePeriod, getPeriodMetrics } from "../shared/authPeriodMetrics";
import { resolveAuthPeriod } from "../shared/claimImport";
import { laterVisitsInPeriod, linkedClaimsForDate, serviceDate } from "../shared/moveVisitClaims";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "supabase", "migrations");
const POSTGREST_IMAGE = "public.ecr.aws/supabase/postgrest:v14.5";
const RUN = randomUUID().slice(0, 8);
const NET = `backfill-net-${RUN}`;
const PG = `backfill-pg-${RUN}`;
const REST = `backfill-rest-${RUN}`;
const JWT_SECRET = randomBytes(32).toString("hex");
const DB = "fresh";

function sh(cmd: string, args: string[]) {
  return execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
}
function dockerReady(): boolean {
  try {
    sh("docker", ["info"]);
    sh("docker", ["image", "inspect", "--format", "{{.Id}}", POSTGREST_IMAGE]);
    return true;
  } catch {
    return false;
  }
}
const HAS_DOCKER = dockerReady();

let pgPort = 0;
function psqlFile(file: string) {
  sh("docker", ["cp", file, `${PG}:/tmp/apply.sql`]);
  sh("docker", ["exec", "-e", "PGPASSWORD=postgres", PG, "psql", "-U", "postgres", "-d", DB, "-v", "ON_ERROR_STOP=1", "-q", "-f", "/tmp/apply.sql"]);
}
function psql(sql: string, db = DB) {
  sh("docker", ["exec", "-e", "PGPASSWORD=postgres", PG, "psql", "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-c", sql]);
}
async function q<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new Client({ host: "127.0.0.1", port: pgPort, user: "postgres", password: "postgres", database: DB });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
}
async function waitFor(fn: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 60; i++) {
    try {
      if (await fn()) return;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error(`${label} did not become ready`);
}

const SUPABASE_DEFAULTS = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator LOGIN NOINHERIT PASSWORD 'authpw'; END IF;
  END $$;
  GRANT anon, authenticated, service_role TO authenticator;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
`;

let restPort = 0;
let proxy: http.Server;
let proxyPort = 0;
function startProxy(): Promise<void> {
  proxy = http.createServer((req, res) => {
    const upstream = http.request({
      host: "127.0.0.1", port: restPort, method: req.method,
      path: (req.url ?? "/").replace(/^\/rest\/v1/, "") || "/",
      headers: { ...req.headers, host: `127.0.0.1:${restPort}` },
    }, up => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", e => { res.writeHead(502); res.end(String(e)); });
    req.pipe(upstream);
  });
  return new Promise(resolve => proxy.listen(0, "127.0.0.1", () => {
    proxyPort = (proxy.address() as { port: number }).port;
    resolve();
  }));
}

type Router = typeof import("./routers").appRouter;
let appRouter: Router;

const STAFF = {
  id: "00000000-0000-4000-8000-0000000000c1", openId: "clinic_staff", name: "Synthetic staff", email: null, loginMethod: "password",
  role: "user", createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date(),
  clinicUser: { clinicUserId: "00000000-0000-4000-8000-0000000000c2", username: "staff.synthetic", name: "Synthetic Staff", email: null, department: null, role: "staff", mustChangePassword: false },
} as unknown as AuthenticatedUser;

const CLINIC_ADMIN = {
  ...STAFF, openId: "clinic_admin",
  clinicUser: { ...(STAFF as any).clinicUser, clinicUserId: "00000000-0000-4000-8000-0000000000c3", username: "admin.synthetic", name: "Synthetic Admin", role: "admin" },
} as unknown as AuthenticatedUser;

function caller(user: AuthenticatedUser | null = STAFF) {
  const ctx: TrpcContext = { user, req: { protocol: "https", headers: {} } as any, res: {} as any };
  return appRouter.createCaller(ctx);
}

function api(user: AuthenticatedUser | null = STAFF) {
  return caller(user).visits;
}

/**
 * Period 1: 6 authorized, sessions 1–3 dated Jan 5 / Jan 12 / Jan 26 (Jan 19
 * was the missed visit), marked Expired. Period 2: 4 authorized, 1 dated,
 * created by the real approval path.
 */
async function seedExpiredThenCurrent(name = "Synthetic Backfill") {
  const [{ id }] = await q<{ id: string }>(`INSERT INTO patients (name, insurance) VALUES ($1, 'Synthetic Ins') RETURNING id`, [name]);
  const p1 = ["2026-01-05", "2026-01-12", "2026-01-26", null, null, null];
  for (const [i, dos] of p1.entries()) {
    await q(`INSERT INTO visit_records (patient_id, sessions_authorized, sessions_remaining, session_number, auth_period, date_of_service, auth_status)
             VALUES ($1, 6, $2, $3, 1, $4, 'approved')`, [id, 6 - i, i + 1, dos]);
  }
  await api().setPeriodExpired({ patientId: id, authPeriod: 1, expired: true });
  await api().approveAuthorization({ patientId: id, sessionsAuthorized: 4 });
  const [first2] = await q<{ id: string }>(`SELECT id FROM visit_records WHERE patient_id = $1 AND auth_period = 2 ORDER BY session_number LIMIT 1`, [id]);
  await api().update({ id: first2.id, dateOfService: "2026-03-02" });
  return id;
}
const rows = async (patientId: string, period?: number) =>
  q(`SELECT id, auth_period, session_number, sessions_authorized, sessions_remaining, date_of_service::text AS dos,
            auth_status, (period_expired_at IS NOT NULL) AS expired, period_expired_at::text AS expired_at, updated_at::text
     FROM visit_records WHERE patient_id = $1 ${period ? "AND auth_period = " + Number(period) : ""}
     ORDER BY auth_period, session_number`, [patientId]);
const audits = async (patientId: string, action: string) =>
  q(`SELECT entity_id, before_data, after_data, actor_display FROM audit_logs WHERE patient_id = $1 AND action = $2`, [patientId, action]);

if (!HAS_DOCKER && process.env.REQUIRE_PG_INTEGRATION === "1") {
  throw new Error("REQUIRE_PG_INTEGRATION=1 but Docker or the PostgREST image is unavailable");
}
const describeDb = HAS_DOCKER ? describe : describe.skip;

describeDb("Historical session backfill through the real app + PostgREST + Postgres", () => {
  let workDir = "";

  beforeAll(async () => {
    sh("docker", ["network", "create", NET]);
    sh("docker", ["run", "-d", "--rm", "--name", PG, "--network", NET, "-e", "POSTGRES_PASSWORD=postgres", "-p", "127.0.0.1::5432", "postgres:16"]);
    pgPort = Number(sh("docker", ["port", PG, "5432"]).trim().split("\n")[0].split(":").pop());
    await waitFor(() => { sh("docker", ["exec", PG, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]); return true; }, "postgres");
    psql("CREATE DATABASE fresh", "postgres");
    workDir = mkdtempSync(path.join(os.tmpdir(), "backfill-"));
    const roles = path.join(workDir, "roles.sql");
    writeFileSync(roles, SUPABASE_DEFAULTS);
    psqlFile(roles);
    psqlFile(path.join(REPO_ROOT, "references", "local-setup-schema.sql"));
    for (const m of readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith(".sql")).sort()) psqlFile(path.join(MIGRATIONS_DIR, m));

    sh("docker", [
      "run", "-d", "--rm", "--name", REST, "--network", NET,
      "-e", `PGRST_DB_URI=postgres://authenticator:authpw@${PG}:5432/${DB}`,
      "-e", "PGRST_DB_SCHEMAS=public", "-e", "PGRST_DB_ANON_ROLE=anon",
      "-e", "PGRST_DB_MAX_ROWS=1000",
      "-e", `PGRST_JWT_SECRET=${JWT_SECRET}`,
      "-p", "127.0.0.1::3000", POSTGREST_IMAGE,
    ]);
    restPort = Number(sh("docker", ["port", REST, "3000"]).trim().split("\n")[0].split(":").pop());
    await waitFor(async () => (await fetch(`http://127.0.0.1:${restPort}/`)).status < 500, "postgrest");
    await startProxy();

    const jwt = await new SignJWT({ role: "service_role" }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().sign(new TextEncoder().encode(JWT_SECRET));
    process.env.SUPABASE_URL = `http://127.0.0.1:${proxyPort}`;
    process.env.SUPABASE_SERVICE_ROLE_KEY = jwt;
    ({ appRouter } = await import("./routers"));
  }, 240_000);

  afterAll(() => {
    proxy?.close();
    for (const c of [REST, PG]) {
      try { sh("docker", ["rm", "-f", c]); } catch { /* already gone */ }
    }
    try { sh("docker", ["network", "rm", NET]); } catch { /* ignore */ }
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await q("TRUNCATE authorization_request_holds, audit_logs, claims_records, visit_records, patients CASCADE");
  });

  describe("reproduction (pre-existing paths)", () => {
    it("Restore Period is refused while Period 2 exists (kept), and Correct Count is refused on the expired period", async () => {
      const p = await seedExpiredThenCurrent();
      await expect(api().setPeriodExpired({ patientId: p, authPeriod: 1, expired: false, reason: "add a missed visit" }))
        .rejects.toMatchObject({ code: "CONFLICT" });
      await expect(api().correctPeriodSessions({ patientId: p, authPeriod: 1, sessionsAuthorized: 7, expectedCurrent: 6 }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/Restore the period first/) });
      expect((await rows(p, 1)).every(r => r.expired)).toBe(true);
    });

    it("the generic visits.update has no duplicate-date protection (why the backfill gets its own audited path)", async () => {
      const p = await seedExpiredThenCurrent();
      const slot = (await rows(p, 1)).find(r => r.dos === null)!;
      await api().update({ id: slot.id, dateOfService: "2026-01-12" }); // same date as session 2
      expect((await rows(p, 1)).filter(r => r.dos === "2026-01-12")).toHaveLength(2);
    });
  });

  describe("Add Missing Session", () => {
    const metricsOf = async (p: string) => {
      const v = await api().listByPatient({ patientId: p });
      return { p1: getPeriodMetrics(v, 1), p2: getPeriodMetrics(v, 2), active: determineActivePeriod(v), visits: v };
    };

    it("inserts a missed visit between existing dates of expired Period 1; Period 2 and every other row are unchanged", async () => {
      const p = await seedExpiredThenCurrent();
      await q(`INSERT INTO claims_records (patient_id, auth_period, date_of_service, cpt_codes) VALUES ($1, 1, '2026-01-05', '97110')`, [p]);
      const p1Before = await rows(p, 1);
      const p2Before = await rows(p, 2);
      const claimsBefore = await q(`SELECT * FROM claims_records WHERE patient_id = $1`, [p]);
      const before = await metricsOf(p);
      expect(before).toMatchObject({ active: 2, p1: { completed: 3, remaining: 0, expired: true, unusedExpired: 3 } });

      const out = await api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-01-19" });
      const slot = p1Before.find(r => r.session_number === 4)!;
      expect(out).toEqual({ visitId: slot.id, authPeriod: 1, sessionNumber: 4, sessionsAuthorized: 6, completed: 4 });

      // Reload: persisted without restoring Period 1.
      const p1After = await rows(p, 1);
      expect(p1After.map(r => r.id)).toEqual(p1Before.map(r => r.id)); // stable ids, no row added/renumbered
      expect(p1After.every(r => r.expired && r.expired_at === p1Before[0].expired_at)).toBe(true);
      expect(p1After.find(r => r.id === slot.id)).toMatchObject({ dos: "2026-01-19", sessions_remaining: 2, session_number: 4 });
      expect(p1After.filter(r => r.id !== slot.id)).toEqual(p1Before.filter(r => r.id !== slot.id));
      expect(await rows(p, 2)).toEqual(p2Before);
      expect(await q(`SELECT * FROM claims_records WHERE patient_id = $1`, [p])).toEqual(claimsBefore);

      const after = await metricsOf(p);
      expect(after.p1).toEqual({ authorized: 6, completed: 4, remaining: 0, expired: true, unusedExpired: 2 });
      expect(after.p2).toEqual(before.p2);
      expect(after.active).toBe(2); // unused expired sessions never become available

      const log = await audits(p, "SESSION_BACKFILLED");
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ entity_id: slot.id, actor_display: "Synthetic Staff", after_data: { auth_period: 1, session_number: 4, date_of_service: "2026-01-19", period_expired: true } });
    });

    it("corrects an existing permitted historical field in expired Period 1 without a restore", async () => {
      const p = await seedExpiredThenCurrent();
      const s2 = (await rows(p, 1)).find(r => r.session_number === 2)!;
      const p2Before = await rows(p, 2);
      await api().update({ id: s2.id, dateOfService: "2026-01-13" });
      await api().updateSessionFields({ id: s2.id, patientId: p, remarks: "Corrected from sign-in sheet" });
      const reloaded = await api().listByPatient({ patientId: p });
      expect(reloaded.find(v => v.id === s2.id)!.remarks).toBe("Corrected from sign-in sheet");
      expect((await rows(p, 1)).find(r => r.id === s2.id)).toMatchObject({ dos: "2026-01-13", expired: true });
      expect(await rows(p, 2)).toEqual(p2Before);
    });

    it("the backfilled date makes CMS-1500 import resolve that line to Period 1 by visit date", async () => {
      const p = await seedExpiredThenCurrent();
      const toImportVisits = (v: Array<{ authPeriod: number | null; dateOfService: unknown }>) =>
        v.map(x => ({ authPeriod: x.authPeriod ?? 1, dateOfService: x.dateOfService ? new Date(x.dateOfService as string).toISOString().slice(0, 10) : null }));
      // Feb 2 is after Period 1's last recorded date: the importer can't tell which period it belongs to.
      expect(resolveAuthPeriod(toImportVisits(await api().listByPatient({ patientId: p })), "2026-02-02").status).toBe("uncertain");
      await api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-02-02" });
      expect(resolveAuthPeriod(toImportVisits(await api().listByPatient({ patientId: p })), "2026-02-02"))
        .toEqual({ status: "resolved", authPeriod: 1, basis: "visit_date" });
      expect(await q(`SELECT 1 FROM claims_records WHERE patient_id = $1`, [p])).toHaveLength(0); // no claim is created or marked
    });

    it("a date already recorded (a visit missing only its claim) is refused, naming the existing session", async () => {
      const p = await seedExpiredThenCurrent();
      const snap = await rows(p);
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-01-12" }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already recorded as Period 1, Session 2.*add the claim/) });
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-03-02" }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/Period 2, Session 1/) });
      expect(await rows(p)).toEqual(snap);
      expect(await audits(p, "SESSION_BACKFILLED")).toHaveLength(0);
    });

    it("parallel submissions of the same visit record it once", async () => {
      const p = await seedExpiredThenCurrent();
      const input = { patientId: p, authPeriod: 1, dateOfService: "2026-01-19" };
      const results = await Promise.allSettled([api().addMissingSession(input), api().addMissingSession(input), api().addMissingSession(input)]);
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect((await rows(p, 1)).filter(r => r.dos === "2026-01-19")).toHaveLength(1);
      expect(await audits(p, "SESSION_BACKFILLED")).toHaveLength(1);
    });

    it("refuses invalid, future, after-expiry and unknown-period dates, and unauthorized callers; nothing changes", async () => {
      const p = await seedExpiredThenCurrent();
      const snap = await rows(p);
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-02-30" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "01/19/2026" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2099-01-01" }))
        .rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringMatching(/future/) });
      await expect(api().addMissingSession({ patientId: p, authPeriod: 9, dateOfService: "2026-01-19" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(api(null).addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-01-19" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      const mustChange = { ...STAFF, clinicUser: { ...(STAFF as any).clinicUser, mustChangePassword: true } } as unknown as AuthenticatedUser;
      await expect(api(mustChange).addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-01-19" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await rows(p)).toEqual(snap);

      // Period 1 actually expired on Feb 15 (New York): a later date is not a Period 1 visit.
      await q(`BEGIN; SELECT set_config('app.p4p31_period_expiry_write', 'on', true);
               UPDATE visit_records SET period_expired_at = '2026-02-15T17:00:00Z' WHERE patient_id = '${p}' AND auth_period = 1; COMMIT;`);
      const expiredSnap = await rows(p);
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-02-16" }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/after Authorization Period 1 expired/) });
      expect(await rows(p)).toEqual(expiredSnap);
      expect(await audits(p, "SESSION_BACKFILLED")).toHaveLength(0);
    });

    it("the period's authorized count is the limit: no session is created beyond it", async () => {
      const p = await seedExpiredThenCurrent();
      for (const d of ["2026-01-19", "2026-02-02", "2026-02-09"]) await api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: d });
      const full = await rows(p, 1);
      expect(full).toHaveLength(6);
      expect(full.every(r => r.dos !== null)).toBe(true);
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-02-10" }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/All 6 authorized sessions of Period 1/) });
      expect(await rows(p, 1)).toEqual(full);
      expect(getPeriodMetrics(await api().listByPatient({ patientId: p }), 1)).toMatchObject({ completed: 6, remaining: 0, unusedExpired: 0 });
    });
  });

  /**
   * The reported case: Period 1 was stored one row per recorded visit (Add
   * Patient count row + Log Session's appended rows): 100 authorized, 23
   * rows, all dated, then marked Expired. Period 2 (12) came from the real
   * approval path.
   */
  async function seedSparseExpiredThenCurrent(opts: { authorized?: number; recorded?: number } = {}) {
    const authorized = opts.authorized ?? 100;
    const recorded = opts.recorded ?? 23;
    const [{ id }] = await q<{ id: string }>(`INSERT INTO patients (name, insurance) VALUES ('Synthetic Sparse', 'Synthetic Ins') RETURNING id`);
    for (let i = 0; i < recorded; i++) {
      const d = new Date(Date.UTC(2026, 0, 2 + i * 2)).toISOString().slice(0, 10);
      await q(`INSERT INTO visit_records (patient_id, sessions_authorized, sessions_remaining, session_number, auth_period, date_of_service, auth_status)
               VALUES ($1, $2, $3, $4, 1, $5, 'approved')`, [id, i === 0 ? authorized : null, authorized - i - 1, i + 1, d]);
    }
    await api().setPeriodExpired({ patientId: id, authPeriod: 1, expired: true });
    await api().approveAuthorization({ patientId: id, sessionsAuthorized: 12 });
    return id;
  }
  const lastP1Date = (recorded = 23) => new Date(Date.UTC(2026, 0, 2 + (recorded - 1) * 2)).toISOString().slice(0, 10);

  describe("historical capacity (100 authorized / 23 recorded / 0 undated rows)", () => {
    it("records a past visit into expired Period 1 as Session 24; Period 2, ids, expiry and claims are unchanged", async () => {
      const p = await seedSparseExpiredThenCurrent();
      await q(`INSERT INTO claims_records (patient_id, auth_period, date_of_service, cpt_codes) VALUES ($1, 1, '2026-01-02', '97110')`, [p]);
      const p1Before = await rows(p, 1);
      const p2Before = await rows(p, 2);
      const claimsBefore = await q(`SELECT * FROM claims_records WHERE patient_id = $1`, [p]);
      expect(p1Before).toHaveLength(23);
      expect(p1Before.every(r => r.dos !== null)).toBe(true);

      const out = await api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-01-03" });
      expect(out).toMatchObject({ authPeriod: 1, sessionNumber: 24, sessionsAuthorized: 100, completed: 24 });

      const p1After = await rows(p, 1);
      expect(p1After.filter(r => r.id !== out.visitId)).toEqual(p1Before); // nothing existing changed or renumbered
      const added = p1After.find(r => r.id === out.visitId)!;
      expect(added).toMatchObject({ auth_period: 1, session_number: 24, dos: "2026-01-03", expired: true, expired_at: p1Before[0].expired_at, auth_status: "approved", sessions_remaining: 76 });
      expect(await rows(p, 2)).toEqual(p2Before);
      expect(await q(`SELECT * FROM claims_records WHERE patient_id = $1`, [p])).toEqual(claimsBefore);

      const v = await api().listByPatient({ patientId: p });
      expect(getPeriodMetrics(v, 1)).toEqual({ authorized: 100, completed: 24, remaining: 0, expired: true, unusedExpired: 76 });
      expect(determineActivePeriod(v)).toBe(2); // expiry still blocks NEW visits
      const log = await audits(p, "SESSION_BACKFILLED");
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ entity_id: out.visitId, before_data: null, after_data: { session_row_created: true, period_expired: true, session_number: 24 } });
    });

    it("a sparse period that is truly full is refused; duplicates still point to the existing session", async () => {
      const p = await seedSparseExpiredThenCurrent({ authorized: 3, recorded: 3 });
      const snap = await rows(p);
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-01-03" }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/All 3 authorized sessions of Period 1/) });
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-01-04" }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/already recorded as Period 1, Session 2/) });
      expect(await rows(p)).toEqual(snap);
    });

    it("an appended row still obeys the expiry cutoff", async () => {
      const p = await seedSparseExpiredThenCurrent();
      await q(`BEGIN; SELECT set_config('app.p4p31_period_expiry_write', 'on', true);
               UPDATE visit_records SET period_expired_at = '2026-03-01T17:00:00Z' WHERE patient_id = '${p}' AND auth_period = 1; COMMIT;`);
      const snap = await rows(p);
      await expect(api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-03-02" }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/after Authorization Period 1 expired/) });
      expect(await rows(p)).toEqual(snap);
    });
  });

  describe("Restore Period with a newer period", () => {
    it("direct restore still works when no newer period exists", async () => {
      const [{ id: p }] = await q<{ id: string }>(`INSERT INTO patients (name) VALUES ('Synthetic Direct') RETURNING id`);
      await q(`INSERT INTO visit_records (patient_id, sessions_authorized, sessions_remaining, session_number, auth_period) VALUES ($1, 4, 4, 1, 1)`, [p]);
      await api().setPeriodExpired({ patientId: p, authPeriod: 1, expired: true });
      expect(await api().restoreOptions({ patientId: p, authPeriod: 1 })).toMatchObject({ canRestoreDirectly: true, voidLatest: null });
      await api().setPeriodExpired({ patientId: p, authPeriod: 1, expired: false, reason: "marked by mistake" });
      expect((await rows(p, 1)).every(r => !r.expired)).toBe(true);
    });

    it("void Period 2 and restore Period 1: atomic, audited, Period 1 current, and a replacement Period 2 can be approved", async () => {
      const p = await seedSparseExpiredThenCurrent();
      const p1Before = await rows(p, 1);
      const p2Ids = (await rows(p, 2)).map(r => r.id);
      expect(await api().restoreOptions({ patientId: p, authPeriod: 1 }))
        .toMatchObject({ laterPeriods: [2], canRestoreDirectly: false, historicalCapacity: 77, voidLatest: { period: 2, eligible: true, canRestoreAfterVoid: true } });

      const out = await api().voidPeriodAndRestore({ patientId: p, voidPeriod: 2, restorePeriod: 1, reason: "Period 2 created by mistake" });
      expect(out).toMatchObject({ voidedPeriod: 2, removedRows: 12, restoredPeriod: 1, restoredRows: 23 });

      expect(await rows(p, 2)).toHaveLength(0);
      const p1After = await rows(p, 1);
      expect(p1After.map(r => r.id)).toEqual(p1Before.map(r => r.id));
      expect(p1After.every(r => !r.expired)).toBe(true);
      const v = await api().listByPatient({ patientId: p });
      expect(determineActivePeriod(v)).toBe(1);
      expect(getPeriodMetrics(v, 1)).toMatchObject({ authorized: 100, completed: 23, remaining: 77, expired: false });

      const voided = await audits(p, "AUTHORIZATION_PERIOD_VOIDED");
      expect(voided).toHaveLength(1);
      expect(voided[0].after_data).toMatchObject({ auth_period: 2, removed_visit_ids: p2Ids, reason: "Period 2 created by mistake" });
      expect(voided[0].before_data.rows).toHaveLength(12);
      expect(await audits(p, "AUTHORIZATION_PERIOD_EXPIRY_RESTORED")).toHaveLength(1);
      expect(await audits(p, "AUTHORIZATION_APPROVED")).toHaveLength(1); // the original approval's history is kept

      // The normal flow creates the replacement as Period 2 again.
      await api().approveAuthorization({ patientId: p, sessionsAuthorized: 10 });
      const replacement = await rows(p, 2);
      expect(replacement).toHaveLength(10);
      expect(replacement.some(r => p2Ids.includes(r.id))).toBe(false);
    });

    it("void Period 2 only: Period 1 stays expired; a replacement period can be approved", async () => {
      const p = await seedSparseExpiredThenCurrent();
      const p1Before = await rows(p, 1);
      expect(await api().voidPeriod({ patientId: p, authPeriod: 2, reason: "duplicate approval" })).toMatchObject({ voidedPeriod: 2, removedRows: 12, latestPeriod: 1 });
      expect(await rows(p, 1)).toEqual(p1Before);
      expect(await rows(p, 2)).toHaveLength(0);
      expect(await api().restoreOptions({ patientId: p, authPeriod: 1 })).toMatchObject({ canRestoreDirectly: true });
      await api().approveAuthorization({ patientId: p, sessionsAuthorized: 8 });
      expect(await rows(p, 2)).toHaveLength(8);
    });

    describe("patient Auth Date / Auth Valid Until / insurance after a void", () => {
      const P1_VALID = Date.UTC(2026, 11, 31);
      const P2_VALID = Date.UTC(2027, 5, 30);
      const patientAuth = async (p: string) =>
        (await q<{ auth_date: string | null; auth_valid_until: string | null; insurance: string | null }>(
          `SELECT to_char(auth_date, 'YYYY-MM-DD') AS auth_date, auth_valid_until::text, insurance FROM patients WHERE id = $1`, [p]))[0];
      // 100 authorized / 23 recorded Period 1 (expired), with its own patient-level auth fields,
      // then a Period 2 approval that overwrites all three.
      async function seedWithPatientAuth() {
        const [{ id }] = await q<{ id: string }>(
          `INSERT INTO patients (name, insurance, auth_date, auth_valid_until) VALUES ('Synthetic Auth Fields', 'Synthetic Ins', '2026-01-01', $1) RETURNING id`, [P1_VALID]);
        for (let i = 0; i < 23; i++) {
          const d = new Date(Date.UTC(2026, 0, 2 + i * 2)).toISOString().slice(0, 10);
          await q(`INSERT INTO visit_records (patient_id, sessions_authorized, sessions_remaining, session_number, auth_period, date_of_service, auth_status)
                   VALUES ($1, $2, $3, $4, 1, $5, 'approved')`, [id, i === 0 ? 100 : null, 100 - i - 1, i + 1, d]);
        }
        await api().setPeriodExpired({ patientId: id, authPeriod: 1, expired: true });
        await api().approveAuthorization({ patientId: id, sessionsAuthorized: 12, authDate: "2026-03-01", newInsurance: "Synthetic Ins B", authValidUntil: P2_VALID });
        expect(await patientAuth(id)).toEqual({ auth_date: "2026-03-01", auth_valid_until: String(P2_VALID), insurance: "Synthetic Ins B" });
        return id;
      }

      it("void-and-restore puts Period 1's values back; alerts read Period 1 with its own valid-until; a replacement Period 2 can be approved", async () => {
        const p = await seedWithPatientAuth();
        const p1Before = await rows(p, 1);
        const out = await api().voidPeriodAndRestore({ patientId: p, voidPeriod: 2, restorePeriod: 1, reason: "Period 2 created by mistake" });
        expect(out).toMatchObject({ voidedPeriod: 2, restoredPeriod: 1, patientFields: "restored" });
        expect(await patientAuth(p)).toEqual({ auth_date: "2026-01-01", auth_valid_until: String(P1_VALID), insurance: "Synthetic Ins" });

        // Period 1's original approved sessions are untouched apart from the restored expiry.
        const p1After = await rows(p, 1);
        expect(p1After.map(r => [r.id, r.session_number, r.dos, r.auth_status]))
          .toEqual(p1Before.map(r => [r.id, r.session_number, r.dos, r.auth_status]));

        const alert = (await api().authAlerts()).find(a => a.patientId === p)!;
        expect(alert).toMatchObject({ authPeriod: 1, latestAuthPeriod: 1, sessionsAuthorized: 100, sessionsRemaining: 77, periodExpired: false, authValidUntil: P1_VALID, insurance: "Synthetic Ins" });

        const [voided] = await audits(p, "AUTHORIZATION_PERIOD_VOIDED");
        expect(voided.after_data).toMatchObject({ patient_fields: "restored", patient_after: { auth_date: "2026-01-01", insurance: "Synthetic Ins" } });
        expect(voided.before_data.patient).toMatchObject({ auth_date: "2026-03-01", insurance: "Synthetic Ins B" });

        await api().approveAuthorization({ patientId: p, sessionsAuthorized: 10, authDate: "2026-04-01", authValidUntil: P2_VALID });
        expect(await rows(p, 2)).toHaveLength(10);
        expect(await patientAuth(p)).toMatchObject({ auth_date: "2026-04-01", auth_valid_until: String(P2_VALID) });
      });

      it("void only restores the fields too, and Period 1 stays expired", async () => {
        const p = await seedWithPatientAuth();
        expect(await api().voidPeriod({ patientId: p, authPeriod: 2, reason: "duplicate approval" })).toMatchObject({ latestPeriod: 1, patientFields: "restored" });
        expect(await patientAuth(p)).toEqual({ auth_date: "2026-01-01", auth_valid_until: String(P1_VALID), insurance: "Synthetic Ins" });
        expect((await rows(p, 1)).every(r => r.expired)).toBe(true);
        expect((await api().authAlerts()).find(a => a.patientId === p)).toMatchObject({ authPeriod: 1, periodExpired: true, authValidUntil: P1_VALID });
      });

      it("a field edited after the approval is kept; the others are restored", async () => {
        const p = await seedWithPatientAuth();
        await q(`UPDATE patients SET insurance = 'Synthetic Ins C' WHERE id = $1`, [p]);
        const out = await api().voidPeriodAndRestore({ patientId: p, voidPeriod: 2, restorePeriod: 1, reason: "Period 2 created by mistake" });
        expect(out.patientFields).toBe("partially_restored");
        expect(await patientAuth(p)).toEqual({ auth_date: "2026-01-01", auth_valid_until: String(P1_VALID), insurance: "Synthetic Ins C" });
        expect((await audits(p, "AUTHORIZATION_PERIOD_VOIDED"))[0].after_data.patient_fields_kept).toEqual(["insurance"]);
      });

      it("an approval recorded before the snapshot existed leaves the fields unchanged and says so", async () => {
        const p = await seedWithPatientAuth();
        await q(`UPDATE audit_logs SET before_data = before_data - 'patient', after_data = after_data - 'patient' WHERE patient_id = $1 AND action = 'AUTHORIZATION_APPROVED'`, [p]);
        const out = await api().voidPeriodAndRestore({ patientId: p, voidPeriod: 2, restorePeriod: 1, reason: "Period 2 created by mistake" });
        expect(out.patientFields).toBe("no_snapshot");
        expect(await patientAuth(p)).toEqual({ auth_date: "2026-03-01", auth_valid_until: String(P2_VALID), insurance: "Synthetic Ins B" });
      });
    });

    it("refuses when Period 2 is in use (a visit, a claim, recorded data, a hold) and changes nothing", async () => {
      const p = await seedSparseExpiredThenCurrent();
      const reason = "try";
      const s1 = (await rows(p, 2))[0];

      await api().update({ id: s1.id, dateOfService: "2026-05-04" });
      let snap = await rows(p);
      expect((await api().restoreOptions({ patientId: p, authPeriod: 1 })).voidLatest).toMatchObject({ eligible: false, blockers: [{ code: "has_visits" }] });
      await expect(api().voidPeriodAndRestore({ patientId: p, voidPeriod: 2, restorePeriod: 1, reason }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/Period 2 is in use: it has 1 recorded visit.*Period 1 stays expired/) });
      await expect(api().voidPeriod({ patientId: p, authPeriod: 2, reason })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await rows(p)).toEqual(snap);
      await q(`UPDATE visit_records SET date_of_service = NULL WHERE id = $1`, [s1.id]);

      await q(`INSERT INTO claims_records (patient_id, auth_period, date_of_service, cpt_codes) VALUES ($1, 2, '2026-05-04', '97110')`, [p]);
      snap = await rows(p);
      await expect(api().voidPeriodAndRestore({ patientId: p, voidPeriod: 2, restorePeriod: 1, reason }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/claim line/) });
      expect(await rows(p)).toEqual(snap);
      await q(`DELETE FROM claims_records WHERE patient_id = $1`, [p]);

      await api().updateSessionFields({ id: s1.id, patientId: p, remarks: "called payer" });
      await expect(api().voidPeriod({ patientId: p, authPeriod: 2, reason })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/hold recorded data/) });
      await q(`UPDATE visit_records SET remarks = NULL WHERE id = $1`, [s1.id]);

      await q(`INSERT INTO authorization_request_holds (patient_id, auth_period, reason, held_by, held_by_type, held_by_display)
               VALUES ($1, 2, 'waiting', '00000000-0000-4000-8000-0000000000c2', 'clinic_user', 'Synthetic Staff')`, [p]);
      await expect(api().voidPeriod({ patientId: p, authPeriod: 2, reason })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/open authorization hold/) });

      expect(await rows(p, 2)).toHaveLength(12);
      expect((await rows(p, 1)).every(r => r.expired)).toBe(true);
      expect(await audits(p, "AUTHORIZATION_PERIOD_VOIDED")).toHaveLength(0);
      // The independent backfill path stays available while restore is blocked.
      await api().addMissingSession({ patientId: p, authPeriod: 1, dateOfService: "2026-01-03" });
    });

    it("refuses an older period, the only period, and a non-adjacent restore target", async () => {
      const p = await seedSparseExpiredThenCurrent();
      await api().approveAuthorization({ patientId: p, sessionsAuthorized: 5 }); // Period 3
      const snap = await rows(p);
      await expect(api().voidPeriod({ patientId: p, authPeriod: 2, reason: "x" })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/Only the latest period/) });
      await expect(api().voidPeriodAndRestore({ patientId: p, voidPeriod: 3, restorePeriod: 1, reason: "x" }))
        .rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/not the period right before Period 3/) });
      expect(await rows(p)).toEqual(snap);
    });

    it("if the restore fails after the void, neither change is saved", async () => {
      const p = await seedSparseExpiredThenCurrent();
      const snap = await rows(p);
      await q(`CREATE OR REPLACE FUNCTION pg_temp_fail_restore() RETURNS trigger LANGUAGE plpgsql AS $$
               BEGIN IF NEW.action = 'AUTHORIZATION_PERIOD_EXPIRY_RESTORED' THEN RAISE EXCEPTION 'synthetic restore failure'; END IF; RETURN NEW; END $$;
               CREATE TRIGGER fail_restore BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION pg_temp_fail_restore();`);
      try {
        await expect(api().voidPeriodAndRestore({ patientId: p, voidPeriod: 2, restorePeriod: 1, reason: "mistake" })).rejects.toBeTruthy();
      } finally {
        await q(`DROP TRIGGER IF EXISTS fail_restore ON audit_logs; DROP FUNCTION IF EXISTS pg_temp_fail_restore();`);
      }
      expect(await rows(p)).toEqual(snap); // Period 2 is still there and Period 1 still expired
      expect(await audits(p, "AUTHORIZATION_PERIOD_VOIDED")).toHaveLength(0);
    });
  });

  describe("Move a saved service date between periods", () => {
    async function fixture() {
      const p = await seedExpiredThenCurrent();
      await q(`INSERT INTO visit_records(patient_id, auth_period, sessions_authorized, session_number, auth_status)
        VALUES ($1, 3, 2, 1, 'approved'), ($1, 3, 2, 2, 'approved')`, [p]);
      // Synthetic misfiled date in unexpired P1, after P2's dates.
      await q(`BEGIN; SELECT set_config('app.p4p31_period_expiry_write', 'on', true);
        UPDATE visit_records SET period_expired_at = NULL WHERE patient_id = '${p}' AND auth_period = 1; COMMIT;`);
      const source = (await rows(p, 1)).find(r => r.dos === null)!;
      await api().update({ id: source.id, dateOfService: "2026-04-05" });
      await q(`UPDATE visit_records SET total_insurance_reimbursement=80, remarks='keep me' WHERE id=$1`, [source.id]);
      await q(`INSERT INTO claims_records(patient_id, auth_period, date_of_service, cpt_codes, charge_amount, insurance_reimbursement, payment_received, patient_amount_due)
        VALUES ($1,1,'2026-04-05','97110',100,80,80,20), ($1,1,'2026-04-05','97140',50,NULL,NULL,NULL),
        ($1,1,'2026-01-05','97110',25,NULL,NULL,NULL)`, [p]);
      const linked = await q(`SELECT * FROM claims_records WHERE patient_id=$1 AND date_of_service='2026-04-05' ORDER BY id`, [p]);
      // P4-P41: claim ids come from the real claims route response (snake_case
      // rows) through the same filter the Move dialog uses — not from SQL.
      const served = await caller(CLINIC_ADMIN).claims.getByPatientAndPeriod({ patientId: p, authPeriod: 1 });
      const claimIds = linkedClaimsForDate(served, "2026-04-05").map(c => c.id);
      expect([...claimIds].sort()).toEqual(linked.map(c => c.id).sort());
      return { p, source, linked, input: { patientId: p, visitId: source.id, sourcePeriod: 1, destinationPeriod: 3,
        dateOfService: "2026-04-05", claimIds } };
    }
    it("moves all lines and posted reimbursement, keeps other dates, and reloads correct counts", async () => {
      const { p, source, linked, input } = await fixture();
      const untouched = await q(`SELECT * FROM claims_records WHERE patient_id=$1 AND date_of_service='2026-01-05'`, [p]);
      const p2 = await rows(p, 2);
      const before = await rows(p);
      await api(CLINIC_ADMIN).moveToPeriod(input);
      const after = await api().listByPatient({ patientId: p });
      expect(getPeriodMetrics(after, 1).completed).toBe(getPeriodMetrics(before.map(r => ({ authPeriod:r.auth_period, dateOfService:r.dos, sessionsAuthorized:r.sessions_authorized })), 1).completed - 1);
      expect(getPeriodMetrics(after, 3)).toMatchObject({ authorized:2, completed:1, remaining:1 });
      expect(after.find(v => v.id === source.id)).toMatchObject({ authPeriod:3, remarks:'keep me' });
      // Staff visit responses redact money; verify the stored value directly.
      expect((await q(`SELECT total_insurance_reimbursement FROM visit_records WHERE id=$1`,[source.id]))[0].total_insurance_reimbursement).toBe('80.00');
      expect(await rows(p, 2)).toEqual(p2);
      const moved = await q(`SELECT * FROM claims_records WHERE patient_id=$1 AND date_of_service='2026-04-05' ORDER BY id`, [p]);
      for (let i=0;i<moved.length;i++) {
        const { auth_period, visit_number, updated_by, updated_by_type, updated_at, ...rest } = moved[i];
        const { auth_period: oldP, visit_number: oldV, updated_by: oldBy, updated_by_type: oldType, updated_at: oldAt, ...oldRest } = linked[i];
        expect(rest).toEqual(oldRest);
        expect(auth_period).toBe(3);
      }
      expect(await q(`SELECT * FROM claims_records WHERE patient_id=$1 AND date_of_service='2026-01-05'`, [p])).toEqual(untouched);
      expect(await audits(p, 'VISIT_PERIOD_MOVED')).toHaveLength(1);
      await expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({ code:'CONFLICT' });
    });
    it("blocks duplicates, capacity, invalid dates/periods, stale previews and unauthorized staff without writes", async () => {
      const { p, input } = await fixture();
      const snap = await rows(p);
      await expect(api(STAFF).moveToPeriod(input)).rejects.toMatchObject({ code:'FORBIDDEN' });
      await expect(api(CLINIC_ADMIN).moveToPeriod({ ...input, claimIds:[] })).rejects.toMatchObject({ code:'CONFLICT' });
      await expect(api(CLINIC_ADMIN).moveToPeriod({ ...input, destinationPeriod:99 })).rejects.toMatchObject({ code:'CONFLICT' });
      await expect(api(CLINIC_ADMIN).moveToPeriod({ ...input, dateOfService:'2026-04-06' })).rejects.toMatchObject({ code:'CONFLICT' });
      expect(await rows(p)).toEqual(snap);
      await q(`INSERT INTO claims_records(patient_id, auth_period, date_of_service) VALUES ($1,3,'2026-04-05')`, [p]);
      await expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({ code:'CONFLICT', message:expect.stringMatching(/already exists/) });
      expect(await rows(p)).toEqual(snap);
      await q(`DELETE FROM claims_records WHERE patient_id=$1 AND auth_period=3`, [p]);
      await q(`UPDATE visit_records SET date_of_service='2026-04-05' WHERE patient_id=$1 AND auth_period=3 AND session_number=1`,[p]);
      const duplicate = await rows(p);
      await expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({code:'CONFLICT',message:expect.stringMatching(/already exists/)});
      expect(await rows(p)).toEqual(duplicate);
      await q(`UPDATE visit_records SET date_of_service=NULL WHERE patient_id=$1 AND auth_period=3`,[p]);
      await q(`UPDATE visit_records SET sessions_authorized=0 WHERE patient_id=$1 AND auth_period=3`, [p]);
      const full = await rows(p);
      await expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({ code:'CONFLICT', message:expect.stringMatching(/capacity/) });
      expect(await rows(p)).toEqual(full);
      expect(await audits(p,'VISIT_PERIOD_MOVED')).toHaveLength(0);
    });
    it("rejects expiry and chronological ineligibility, and supports sparse destination rows", async () => {
      const {p,input}=await fixture();
      await q(`BEGIN; SELECT set_config('app.p4p31_period_expiry_write','on',true);
        UPDATE visit_records SET period_expired_at='2026-03-01T17:00:00Z' WHERE patient_id='${p}' AND auth_period=3; COMMIT;`);
      const expired=await rows(p);
      await expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({code:'CONFLICT',message:expect.stringMatching(/expiry/)});
      expect(await rows(p)).toEqual(expired);
      await q(`BEGIN; SELECT set_config('app.p4p31_period_expiry_write','on',true);
        UPDATE visit_records SET period_expired_at=NULL WHERE patient_id='${p}' AND auth_period=3; COMMIT;`);
      await q(`UPDATE visit_records SET date_of_service='2026-05-01' WHERE patient_id=$1 AND auth_period=2 AND date_of_service IS NOT NULL`,[p]);
      const chronology=await rows(p);
      await expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({code:'CONFLICT',message:'Period 2 has visits on or after 2026-04-05 (2026-05-01). Visits must stay in date order across periods.'});
      expect(await rows(p)).toEqual(chronology);
      await q(`UPDATE visit_records SET date_of_service='2026-03-02' WHERE patient_id=$1 AND auth_period=2 AND date_of_service IS NOT NULL`,[p]);
      await q(`DELETE FROM visit_records WHERE patient_id=$1 AND auth_period=3`,[p]);
      await q(`INSERT INTO visit_records(patient_id,auth_period,sessions_authorized,session_number,date_of_service)
        VALUES ($1,3,2,1,'2026-04-01')`,[p]);
      await api(CLINIC_ADMIN).moveToPeriod(input);
      expect((await rows(p,3)).map(r=>r.dos)).toEqual(['2026-04-01','2026-04-05']);
      expect(getPeriodMetrics(await api().listByPatient({patientId:p}),3)).toMatchObject({authorized:2,completed:2,remaining:0});
    });
    it("preserves both expiry marks when each period has only one session", async () => {
      const [{id:p}] = await q(`INSERT INTO patients(name) VALUES ('Synthetic one-row periods') RETURNING id`);
      const [{id:visitId}] = await q(`INSERT INTO visit_records(patient_id,auth_period,sessions_authorized,session_number,date_of_service)
        VALUES ($1,1,1,1,'2026-01-05') RETURNING id`, [p]);
      await q(`INSERT INTO visit_records(patient_id,auth_period,sessions_authorized,session_number) VALUES ($1,2,1,1)`,[p]);
      await api().setPeriodExpired({patientId:p,authPeriod:1,expired:true});
      await api().setPeriodExpired({patientId:p,authPeriod:2,expired:true});
      const before = await rows(p);
      await api(CLINIC_ADMIN).moveToPeriod({patientId:p,visitId,sourcePeriod:1,destinationPeriod:2,dateOfService:'2026-01-05',claimIds:[]});
      const after = await rows(p);
      expect(after).toHaveLength(2);
      for (const period of [1,2]) expect(after.find(r=>r.auth_period===period).expired_at).toBe(before.find(r=>r.auth_period===period).expired_at);
      const reloaded=await api().listByPatient({patientId:p});
      expect(getPeriodMetrics(reloaded,1)).toMatchObject({completed:0,unusedExpired:1,expired:true});
      expect(getPeriodMetrics(reloaded,2)).toMatchObject({completed:1,unusedExpired:0,expired:true});
    });
    it("rolls back visits and claims when the audit insert fails", async () => {
      const { p, input } = await fixture();
      const snap = await rows(p);
      const claimsBefore = await q(`SELECT * FROM claims_records WHERE patient_id=$1 ORDER BY id`,[p]);
      await q(`CREATE FUNCTION public.reject_move_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.action='VISIT_PERIOD_MOVED' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$;
        CREATE TRIGGER reject_move_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_move_audit()`);
      try { await expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toThrow(/Both periods are unchanged/); }
      finally { await q(`DROP TRIGGER reject_move_audit ON audit_logs; DROP FUNCTION reject_move_audit()`); }
      expect(await rows(p)).toEqual(snap);
      expect(await q(`SELECT * FROM claims_records WHERE patient_id=$1 ORDER BY id`,[p])).toEqual(claimsBefore);
      expect(await audits(p,'VISIT_PERIOD_MOVED')).toHaveLength(0);
    });
    it("imports directly into P2 and P3 and refuses an ambiguous context default", async () => {
      const { p, input: move } = await fixture();
      await api(CLINIC_ADMIN).moveToPeriod(move);
      const claims = caller(CLINIC_ADMIN).claims;
      for (const [period,date] of [[2,'2026-03-10'],[3,'2026-05-05']] as const) {
        const key = randomUUID();
        const input = { kind:'cms1500' as const, document:{ sha256:randomBytes(32).toString('hex'),fileName:'synthetic.pdf',pageCount:1 },
          contextPatientId:p, contextAuthPeriod:1, groups:[{ groupKey:key, patientId:p, patientName:'Synthetic Backfill', allLineKeys:[key],
          lines:[{ sourceLineKey:key, dateOfService:date, cptCodes:'97110', modifier:null, unitsBilled:1, placeOfService:'12', diagnosisCodes:'M54.50',
            claimSubmittedDate:null, insuranceBilled:null, unreadable:[], decision:{action:'create' as const, authPeriod:period, periodSource:'selected' as const} }] }] };
        const result = await claims.importCommit(input);
        expect(result.groups[0].lines[0]).toMatchObject({status:'saved',authPeriod:period});
        expect(result.groups[0].sessionSync?.[0]).toMatchObject({status:'recorded',authPeriod:period});
      }
      const key=randomUUID();
      const result = await claims.importCommit({ kind:'cms1500',document:{sha256:randomBytes(32).toString('hex'),fileName:'synthetic-ambiguous.pdf',pageCount:1},contextPatientId:p,contextAuthPeriod:1,
        groups:[{groupKey:key,patientId:p,patientName:'Synthetic Backfill',allLineKeys:[key],lines:[{sourceLineKey:key,dateOfService:'2026-06-01',cptCodes:'97110',modifier:null,unitsBilled:1,placeOfService:'12',diagnosisCodes:'M54.50',claimSubmittedDate:null,insuranceBilled:null,unreadable:[],
          decision:{action:'create',authPeriod:1,periodSource:'context'}}]}] });
      expect(result.groups[0].lines[0].status).not.toBe('saved');
      expect(await q(`SELECT id FROM claims_records WHERE patient_id=$1 AND date_of_service='2026-06-01'`,[p])).toHaveLength(0);
    });
  });

  // P4-P45: Period 3 (expired) holds 05-19, 05-26, 06-02, 06-03; staff move
  // 05-26 and every later visit into Period 4 in one confirmed action.
  describe("Move a visit with all later visits (P4-P45)", () => {
    const P3_DATES = ["2026-05-19", "2026-05-26", "2026-06-02", "2026-06-03"];
    async function tailFixture(opts: { p4Authorized?: number } = {}) {
      const [{ id: p }] = await q<{ id: string }>(`INSERT INTO patients (name, insurance) VALUES ('Synthetic Tail', 'Synthetic Ins') RETURNING id`);
      for (const [i, dos] of [...P3_DATES, null, null].entries()) {
        await q(`INSERT INTO visit_records (patient_id, sessions_authorized, sessions_remaining, session_number, auth_period, date_of_service, auth_status, total_insurance_reimbursement)
                 VALUES ($1, 6, $2, $3, 3, $4, 'approved', $5)`, [p, 6 - i, i + 1, dos, dos ? 70 + i : null]);
      }
      await api().setPeriodExpired({ patientId: p, authPeriod: 3, expired: true });
      const n4 = opts.p4Authorized ?? 4;
      for (let i = 1; i <= n4; i++) {
        await q(`INSERT INTO visit_records (patient_id, sessions_authorized, sessions_remaining, session_number, auth_period, auth_status)
                 VALUES ($1, $2, $2, $3, 4, 'approved')`, [p, n4, i]);
      }
      await q(`INSERT INTO claims_records(patient_id, auth_period, date_of_service, cpt_codes, charge_amount, insurance_reimbursement, payment_received, payment_date, patient_amount_due, patient_amount_paid)
        VALUES ($1,3,'2026-05-19','97110',25,NULL,NULL,NULL,NULL,NULL),
               ($1,3,'2026-05-26','97110',100,80,80,'2026-07-01',20,20), ($1,3,'2026-05-26','97140',50,40,40,'2026-07-01',10,NULL),
               ($1,3,'2026-06-02','97110',100,75,75,'2026-07-15',25,25), ($1,3,'2026-06-03','97530',60,NULL,NULL,NULL,NULL,NULL)`, [p]);
      return p;
    }
    /** Payload built exactly as the dialog builds it: visits from listByPatient,
     *  claim rows (snake_case) from the real claims route. */
    async function moveInput(p: string, date: string, includeLater: boolean) {
      const visits = await api().listByPatient({ patientId: p }) as any[];
      const served = await caller(CLINIC_ADMIN).claims.getByPatientAndPeriod({ patientId: p, authPeriod: 3 });
      const sel = visits.find(v => v.authPeriod === 3 && v.dateOfService && serviceDate(v.dateOfService) === date)!;
      const ids = (d: string) => linkedClaimsForDate(served, d).map(c => c.id);
      return {
        patientId: p, visitId: sel.id, sourcePeriod: 3, destinationPeriod: 4, dateOfService: date, claimIds: ids(date),
        ...(includeLater ? { includeLater: true, laterVisits: laterVisitsInPeriod(visits, 3, date).map(v => ({
          visitId: v.id, dateOfService: serviceDate(v.dateOfService), claimIds: ids(serviceDate(v.dateOfService)) })) } : {}),
      };
    }
    const claimRows = (p: string) => q(`SELECT *, date_of_service::text AS dos FROM claims_records WHERE patient_id=$1 ORDER BY date_of_service, cpt_codes`, [p]);
    const visitMoney = (p: string) => q(`SELECT date_of_service::text AS dos, total_insurance_reimbursement FROM visit_records
      WHERE patient_id=$1 AND date_of_service IS NOT NULL ORDER BY date_of_service`, [p]);
    async function unchanged(p: string, fn: () => Promise<unknown>) {
      const [v, c, m] = [await rows(p), await claimRows(p), await visitMoney(p)];
      await fn();
      expect(await rows(p)).toEqual(v);
      expect(await claimRows(p)).toEqual(c);
      expect(await visitMoney(p)).toEqual(m);
      expect(await audits(p, 'VISIT_PERIOD_MOVED')).toHaveLength(0);
    }

    it("tail move puts 05-26, 06-02 and 06-03 in Period 4 with every claim line and payment intact, one audit per visit in one batch", async () => {
      const p = await tailFixture();
      const input = await moveInput(p, "2026-05-26", true);
      expect(input.laterVisits!.map(v => v.dateOfService)).toEqual(["2026-06-02", "2026-06-03"]);
      const claimsBefore = await claimRows(p);
      const moneyBefore = await visitMoney(p);
      const p3Before = await rows(p, 3);
      const result = await api(CLINIC_ADMIN).moveToPeriod(input);
      expect(result.moved.map(m => m.dateOfService)).toEqual(["2026-06-03", "2026-06-02", "2026-05-26"]);
      expect((await rows(p, 4)).filter(r => r.dos).map(r => r.dos).sort()).toEqual(["2026-05-26", "2026-06-02", "2026-06-03"]);
      const p3After = await rows(p, 3);
      expect(p3After.filter(r => r.dos).map(r => r.dos)).toEqual(["2026-05-19"]);
      expect(p3After).toHaveLength(p3Before.length);
      expect(p3After.every(r => r.expired_at === p3Before[0].expired_at)).toBe(true);
      expect((await rows(p, 4)).every(r => !r.expired)).toBe(true);
      const after = await api().listByPatient({ patientId: p });
      expect(getPeriodMetrics(after, 3)).toMatchObject({ completed: 1 });
      expect(getPeriodMetrics(after, 4)).toMatchObject({ authorized: 4, completed: 3, remaining: 1 });
      expect(await visitMoney(p)).toEqual(moneyBefore);
      const claimsAfter = await claimRows(p);
      expect(claimsAfter).toHaveLength(claimsBefore.length);
      const PAYMENT_FIELDS = ["charge_amount", "insurance_billed", "insurance_reimbursement", "payment_received", "payment_date",
        "patient_amount_due", "patient_amount_paid", "claim_status", "claim_submitted_date", "cpt_codes", "date_of_service", "id"];
      for (let i = 0; i < claimsAfter.length; i++) {
        for (const f of PAYMENT_FIELDS) expect(claimsAfter[i][f]).toEqual(claimsBefore[i][f]);
        const { auth_period, visit_number, updated_by, updated_by_type, updated_at, ...rest } = claimsAfter[i];
        const { auth_period: a0, visit_number: v0, updated_by: b0, updated_by_type: t0, updated_at: u0, ...rest0 } = claimsBefore[i];
        expect(rest).toEqual(rest0);
        expect(auth_period).toBe(claimsAfter[i].dos === "2026-05-19" ? 3 : 4);
      }
      const log = await audits(p, 'VISIT_PERIOD_MOVED');
      expect(log).toHaveLength(3);
      expect(new Set(log.map(l => l.entity_id)).size).toBe(3);
      expect(new Set(log.map(l => l.after_data.batch_id))).toEqual(new Set([result.batchId]));
      expect(result.batchId).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("single move of 05-26 is refused while Period 3 holds later visits, naming them, and nothing changes", async () => {
      const p = await tailFixture();
      const input = await moveInput(p, "2026-05-26", false);
      await unchanged(p, () => expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({ code: 'CONFLICT',
        message: "Period 3 still has later visits (2026-06-02, 2026-06-03). Move those first, or use 'Move this and all later visits'." }));
      // A single move of the latest visit still works, and its audit has no batch id.
      await api(CLINIC_ADMIN).moveToPeriod(await moveInput(p, "2026-06-03", false));
      const [one] = await audits(p, 'VISIT_PERIOD_MOVED');
      expect(one.after_data.batch_id).toBeUndefined();
    });

    it("refuses a tail move when the destination lacks capacity for all visits", async () => {
      const p = await tailFixture({ p4Authorized: 2 });
      const input = await moveInput(p, "2026-05-26", true);
      await unchanged(p, () => expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({ code: 'CONFLICT',
        message: "Period 4 has no remaining capacity for this move: 3 visit(s) to move, 2 of 2 sessions remaining." }));
    });

    it("refuses a tail move when one date already exists in the destination", async () => {
      const p = await tailFixture();
      await q(`UPDATE visit_records SET date_of_service='2026-06-02' WHERE patient_id=$1 AND auth_period=4 AND session_number=1`, [p]);
      const input = await moveInput(p, "2026-05-26", true);
      await unchanged(p, () => expect(api(CLINIC_ADMIN).moveToPeriod(input)).rejects.toMatchObject({ code: 'CONFLICT',
        message: "This service date already exists: 2026-06-02 in Period 4. Resolve the conflict first." }));
    });

    it("refuses a stale tail (a later visit added after the preview)", async () => {
      const p = await tailFixture();
      const input = await moveInput(p, "2026-05-26", true);
      await unchanged(p, () => expect(api(CLINIC_ADMIN).moveToPeriod({ ...input, laterVisits: input.laterVisits!.slice(0, 1) }))
        .rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/visits in Period 3 changed/) }));
    });

    it("moving every dated visit out of expired Period 3 keeps its rows and mark; P0038 still refuses removing its last row", async () => {
      const p = await tailFixture();
      const p3Before = await rows(p, 3);
      await api(CLINIC_ADMIN).moveToPeriod(await moveInput(p, "2026-05-19", true));
      const p3 = await rows(p, 3);
      expect(p3.filter(r => r.dos)).toHaveLength(0);
      expect(p3).toHaveLength(p3Before.length);
      expect(p3.every(r => r.expired_at === p3Before[0].expired_at)).toBe(true);
      expect(await audits(p, 'VISIT_PERIOD_MOVED')).toHaveLength(4);
      for (const r of p3.slice(1)) await q(`DELETE FROM visit_records WHERE id=$1`, [r.id]);
      await expect(q(`DELETE FROM visit_records WHERE id=$1`, [p3[0].id])).rejects.toMatchObject({ code: 'P0038' });
      expect(await rows(p, 3)).toHaveLength(1);
    });

    it("concurrent tail move and Add Missing Session on the same patient: no partial move, no unmarked row", async () => {
      for (const dos of ["2026-06-05", "2026-05-20", "2026-06-05"]) {
        await q("TRUNCATE audit_logs, claims_records, visit_records, patients CASCADE");
        const p = await tailFixture();
        const mark = (await rows(p, 3))[0].expired_at;
        const input = await moveInput(p, "2026-05-26", true);
        const results = await Promise.allSettled([
          api(CLINIC_ADMIN).moveToPeriod(input),
          api().addMissingSession({ patientId: p, authPeriod: 3, dateOfService: dos }),
        ]);
        expect(results.some(r => r.status === 'fulfilled')).toBe(true);
        const moved = (await rows(p, 4)).filter(r => r.dos).length;
        expect([0, 3]).toContain(moved);
        expect(await audits(p, 'VISIT_PERIOD_MOVED')).toHaveLength(moved);
        expect(results[0].status === 'fulfilled').toBe(moved === 3);
        const p3 = await rows(p, 3);
        expect(p3.every(r => r.expired_at === mark)).toBe(true);
        expect((await rows(p, 4)).every(r => !r.expired)).toBe(true);
      }
    });
  });

  describe("CMS-1500 / Add Claim service dates sync to the tracker", () => {
    const claims = () => caller(CLINIC_ADMIN).claims;

    it("Add Claim: records a missing in-range date in its period, links an existing one, never duplicates on repeat or retry", async () => {
      const p = await seedSparseExpiredThenCurrent();
      const a = await claims().create({ patientId: p, authPeriod: 1, dateOfService: "2026-01-03", cptCodes: "97110" });
      expect(a.sessionSync).toEqual([expect.objectContaining({ status: "recorded", authPeriod: 1, dateOfService: "2026-01-03", sessionNumber: 24 })]);
      const b = await claims().create({ patientId: p, authPeriod: 1, dateOfService: "2026-01-03", cptCodes: "97140" }); // second line, same visit
      expect(b.sessionSync).toEqual([expect.objectContaining({ status: "linked", sessionNumber: 24 })]);
      const c = await claims().create({ patientId: p, authPeriod: 1, dateOfService: "2026-01-02", cptCodes: "97110" });
      expect(c.sessionSync).toEqual([expect.objectContaining({ status: "linked", sessionNumber: 1 })]);
      expect((await rows(p, 1)).filter(r => r.dos === "2026-01-03")).toHaveLength(1);

      const retry = await claims().syncSessions({ patientId: p, authPeriod: 1 });
      expect(retry.results.map(r => [r.dateOfService, r.status])).toEqual([["2026-01-02", "linked"], ["2026-01-03", "linked"]]);
      expect(await audits(p, "SESSION_BACKFILLED")).toHaveLength(1);
      expect(await rows(p, 2)).toHaveLength(12);
    });

    it("an ambiguous date (after Period 1's last visit, before any Period 2 visit) is reported, not assigned to any period", async () => {
      const p = await seedSparseExpiredThenCurrent();
      const snap = await rows(p);
      const d = "2026-03-20";
      expect(d > lastP1Date()).toBe(true);
      const a = await claims().create({ patientId: p, authPeriod: 2, dateOfService: d, cptCodes: "97110" });
      expect(a.sessionSync).toEqual([expect.objectContaining({ status: "not_synced", reason: "ambiguous", message: expect.stringMatching(/Period 2 or Period 1/) })]);
      const r = await claims().syncSessions({ patientId: p, authPeriod: 2 });
      expect(r.results).toEqual([expect.objectContaining({ status: "not_synced", reason: "ambiguous" })]);
      expect(await rows(p)).toEqual(snap);
      // Once staff records it explicitly, the retry links it.
      await api().addMissingSession({ patientId: p, authPeriod: 2, dateOfService: d });
      expect((await claims().syncSessions({ patientId: p, authPeriod: 2 })).results).toEqual([expect.objectContaining({ status: "linked", sessionNumber: 1 })]);
    });

    it("a date recorded in another period, a future date and an after-expiry date are reported with their reasons", async () => {
      const p = await seedSparseExpiredThenCurrent();
      const snap = await rows(p);
      const other = await claims().create({ patientId: p, authPeriod: 2, dateOfService: "2026-01-02", cptCodes: "97110" });
      expect(other.sessionSync[0]).toMatchObject({ status: "not_synced", reason: "recorded_in_other_period", message: expect.stringMatching(/Period 1, Session 1/) });
      await q(`BEGIN; SELECT set_config('app.p4p31_period_expiry_write', 'on', true);
               UPDATE visit_records SET period_expired_at = '2026-03-01T17:00:00Z' WHERE patient_id = '${p}' AND auth_period = 1; COMMIT;`);
      const late = await claims().create({ patientId: p, authPeriod: 1, dateOfService: "2026-03-05", cptCodes: "97110" });
      expect(late.sessionSync[0]).toMatchObject({ status: "not_synced", reason: "after_expiry" });
      expect((await rows(p)).map(r => r.dos)).toEqual(snap.map(r => r.dos));
    });

    it("CMS-1500 import: multiple dates and repeated lines sync once; re-saving the same file is idempotent", async () => {
      const p = await seedSparseExpiredThenCurrent();
      const groupKey = `test-sync-${RUN}`;
      const line = (i: number, dateOfService: string, cptCodes: string) => ({
        sourceLineKey: `${groupKey}:p1r${i}`, dateOfService, cptCodes, modifier: "GP", unitsBilled: 1, placeOfService: "12",
        diagnosisCodes: "M54.50", claimSubmittedDate: null, insuranceBilled: null, unreadable: [],
      });
      const lines = [line(1, "2026-01-03", "97110"), line(2, "2026-01-03", "97140"), line(3, "2026-01-05", "97110"), line(4, "2026-01-02", "97110")];
      const input = {
        kind: "cms1500" as const,
        document: { sha256: randomBytes(32).toString("hex"), fileName: "synthetic-cms1500.pdf", pageCount: 1 },
        contextPatientId: p,
        contextAuthPeriod: 1,
        groups: [{
          groupKey, patientName: "Synthetic Sparse", patientId: p, allLineKeys: lines.map(l => l.sourceLineKey),
          lines: lines.map(l => ({ ...l, decision: { action: "create" as const, authPeriod: 1, periodSource: "selected" as const } })),
        }],
      };
      const first = await claims().importCommit(input);
      expect(first.groups[0].lines.every(l => l.status === "saved")).toBe(true);
      expect(first.groups[0].sessionSync?.map(r => [r.dateOfService, r.status])).toEqual([
        ["2026-01-02", "linked"], ["2026-01-03", "recorded"], ["2026-01-05", "recorded"],
      ]);
      const again = await claims().importCommit(input);
      expect(again.groups[0].sessionSync?.map(r => r.status)).toEqual(["linked", "linked", "linked"]);
      const p1 = await rows(p, 1);
      expect(p1).toHaveLength(25);
      expect(p1.filter(r => r.dos === "2026-01-03")).toHaveLength(1);
      expect(await audits(p, "SESSION_BACKFILLED")).toHaveLength(2);
      expect(await rows(p, 2)).toHaveLength(12);
    });
  });
});
