-- P4-P53 — Dashboard metrics foundation (additive, re-runnable).
--
--   1. dashboard_daily_snapshots: one row per America/New_York calendar day.
--   2. dashboard_kpi_counts(): THE definition of the five dashboard KPIs. The
--      dashboard.metrics endpoint and the daily snapshot both call it.
--   3. dashboard_take_snapshot(): idempotent upsert of the NY day's row.
--   4. dashboard_new_patients_series(): new patients per day, by each
--      patient's FIRST DATED SESSION (MIN(visit_records.date_of_service)).
--   5. set_patient_active_with_audit(): discharge / reactivate + one audit
--      row (PATIENT_DISCHARGED / PATIENT_REACTIVATED) in one transaction.
--   6. pg_cron job "dashboard-daily-snapshot" (when pg_cron is available).
--
-- audit_logs.action has no CHECK constraint and entity_type 'patient' is
-- already allowed, so no audit constraint is widened here.
--
-- KPI parity with the current dashboard (client/src/lib/dashboardOverview.ts):
--   active_patients    = patients.list rows with isActive !== false
--   completed_patients = active ∩ getCompletedPatients (areAllAuthorizedSessionsUsed,
--                        visits read in id order, expiry ignored)
--   auth_attention     = deriveAuthorizationOverviewMetrics(authAlerts).needsAttention
--   on_hold            = deriveAuthorizationOverviewMetrics(authAlerts).onHold
--   claims_follow_up   = claims.getFollowUpClaims({}).length (classifyClaimFollowUp)
-- getAuthAlertSummaries reads visits ordered by (auth_period, session_number,
-- id); its "first row with sessions_authorized" and "last row's auth_status"
-- picks follow that order, so the SQL below uses the same order.

-- ─── 1. snapshot table ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.dashboard_daily_snapshots (
  snapshot_date      date PRIMARY KEY,
  active_patients    integer NOT NULL,
  completed_patients integer NOT NULL,
  auth_attention     integer NOT NULL,
  on_hold            integer NOT NULL,
  claims_follow_up   integer NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.dashboard_daily_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.dashboard_daily_snapshots FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.dashboard_daily_snapshots TO service_role;

-- First-dated-session lookups (new patients series).
CREATE INDEX IF NOT EXISTS idx_visit_records_patient_dos
  ON public.visit_records (patient_id, date_of_service)
  WHERE date_of_service IS NOT NULL;

-- ─── 2. KPI counts ─────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.dashboard_kpi_counts(p_now timestamptz DEFAULT now())
RETURNS TABLE (
  active_patients    integer,
  completed_patients integer,
  auth_attention     integer,
  on_hold            integer,
  claims_follow_up   integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH
  now_ms AS (
    SELECT extract(epoch FROM p_now) * 1000 AS ms, extract(epoch FROM p_now) AS secs
  ),
  -- Per patient + period (auth_period NULL counts as period 1, as toVisitRecord does).
  periods AS (
    SELECT
      vr.patient_id,
      COALESCE(vr.auth_period, 1) AS period,
      -- getAuthAlertSummaries: first non-null sessions_authorized in (auth_period, session_number, id) order.
      COALESCE((array_agg(vr.sessions_authorized ORDER BY vr.auth_period ASC NULLS LAST, vr.session_number ASC NULLS LAST, vr.id ASC)
                FILTER (WHERE vr.sessions_authorized IS NOT NULL))[1], 0) AS authorized_alert,
      -- getCompletedPatients: same pick, but visits are read in id order.
      COALESCE((array_agg(vr.sessions_authorized ORDER BY vr.id ASC)
                FILTER (WHERE vr.sessions_authorized IS NOT NULL))[1], 0) AS authorized_completed,
      count(*) FILTER (WHERE vr.date_of_service IS NOT NULL) AS used,
      bool_or(vr.period_expired_at IS NOT NULL) AS expired,
      -- Last row of the period in (auth_period, session_number, id) order.
      (array_agg(COALESCE(vr.auth_status, 'none') ORDER BY vr.auth_period DESC NULLS FIRST, vr.session_number DESC NULLS FIRST, vr.id DESC))[1] AS last_status
    FROM public.visit_records vr
    GROUP BY vr.patient_id, COALESCE(vr.auth_period, 1)
  ),
  period_metrics AS (
    SELECT
      p.*,
      CASE WHEN p.expired THEN 0 ELSE GREATEST(0, p.authorized_alert - p.used) END AS remaining_alert,
      GREATEST(0, p.authorized_completed - p.used) AS remaining_completed
    FROM periods p
  ),
  per_patient AS (
    SELECT
      pm.patient_id,
      min(pm.period) FILTER (WHERE pm.remaining_alert > 0) AS active_period,
      max(pm.period) AS latest_period,
      bool_and(pm.remaining_completed = 0) AS all_sessions_used
    FROM period_metrics pm
    GROUP BY pm.patient_id
  ),
  -- getActiveAuthorizationHolds: rows in id order, Map.set → the last (greatest id) wins.
  holds AS (
    SELECT DISTINCT ON (h.patient_id) h.patient_id, h.auth_period
    FROM public.authorization_request_holds h
    WHERE h.released_at IS NULL
    ORDER BY h.patient_id, h.id DESC
  ),
  alerts AS (
    SELECT
      pt.id AS patient_id,
      (pt.is_active IS DISTINCT FROM false) AS is_active,
      pp.patient_id IS NOT NULL AS has_visits,
      COALESCE(pp.all_sessions_used, false) AS completed,
      COALESCE(pp.active_period, pp.latest_period) AS target_period,
      CASE WHEN pp.active_period IS NOT NULL THEN tm.remaining_alert ELSE 0 END AS remaining,
      tm.expired AS period_expired,
      tm.last_status AS auth_status,
      pt.auth_valid_until,
      h.patient_id IS NOT NULL AS has_hold,
      h.auth_period AS hold_period
    FROM public.patients pt
    LEFT JOIN per_patient pp ON pp.patient_id = pt.id
    LEFT JOIN period_metrics tm
      ON tm.patient_id = pt.id AND tm.period = COALESCE(pp.active_period, pp.latest_period)
    LEFT JOIN holds h ON h.patient_id = pt.id
  ),
  -- deriveAuthorizationUrgency, step by step.
  u1 AS (
    SELECT a.*,
      CASE WHEN a.remaining = 0 THEN 'exhausted'
           WHEN a.remaining <= 2 THEN 'critical'
           WHEN a.remaining <= 3 THEN 'warning'
           ELSE 'ok' END AS base_urgency
    FROM alerts a
  ),
  u2 AS (
    SELECT u1.*,
      CASE
        WHEN NOT u1.has_visits THEN 'ok'   -- "no visit history yet" branch: always ok
        WHEN u1.auth_status = 'denied' THEN 'denied'
        WHEN u1.period_expired THEN CASE WHEN u1.auth_status = 'pending' THEN 'pending' ELSE 'expired' END
        WHEN u1.auth_status = 'pending' AND u1.base_urgency = 'ok' THEN 'pending'
        ELSE u1.base_urgency
      END AS pre_expiry_urgency
    FROM u1
  ),
  classified AS (
    SELECT u2.*,
      CASE
        WHEN NOT u2.is_active THEN 'inactive'
        WHEN u2.has_hold AND u2.hold_period IS NOT DISTINCT FROM u2.target_period THEN 'on_hold'
        WHEN u2.pre_expiry_urgency <> 'ok' THEN 'attention'
        -- authExpiryWarning turns an "ok" row into "warning" (with visits only).
        WHEN u2.has_visits AND u2.auth_valid_until IS NOT NULL AND (
               (u2.auth_valid_until > n.ms AND u2.auth_valid_until - n.ms <= 7 * 24 * 60 * 60 * 1000)
               OR u2.auth_valid_until < n.ms
             ) THEN 'attention'
        ELSE 'ok'
      END AS category
    FROM u2 CROSS JOIN now_ms n
  ),
  follow_up AS (
    SELECT count(*)::integer AS n
    FROM public.claims_records c
    JOIN public.patients p ON p.id = c.patient_id
    CROSS JOIN now_ms n
    WHERE c.claim_status IN ('denied', 'rejected', 'pended', 'resubmitted', 'pending', 'submitted', 'approved')
      AND c.is_resolved <> true
      AND (
        c.claim_status IN ('rejected', 'denied', 'pended')
        OR (c.claim_status = 'approved' AND COALESCE(c.insurance_reimbursement, 0) = 0)
        OR (
          c.claim_submitted_date IS NOT NULL
          AND (n.secs - extract(epoch FROM (c.claim_submitted_date::timestamp AT TIME ZONE 'UTC'))) / 86400.0 > 30
          AND (
            c.claim_status IN ('pending', 'resubmitted')
            OR (c.claim_status = 'submitted' AND COALESCE(c.insurance_reimbursement, 0) = 0)
          )
        )
      )
  )
  SELECT
    (count(*) FILTER (WHERE is_active))::integer,
    (count(*) FILTER (WHERE is_active AND completed))::integer,
    (count(*) FILTER (WHERE category = 'attention'))::integer,
    (count(*) FILTER (WHERE category = 'on_hold'))::integer,
    (SELECT n FROM follow_up)
  FROM classified;
$$;

REVOKE ALL ON FUNCTION public.dashboard_kpi_counts(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_kpi_counts(timestamptz) TO service_role;

-- ─── 3. snapshot writer ────────────────────────────────────────────────────
-- Re-running on the same NY day overwrites that day's row only.
CREATE OR REPLACE FUNCTION public.dashboard_take_snapshot(p_at timestamptz DEFAULT now())
RETURNS public.dashboard_daily_snapshots
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_day date := (p_at AT TIME ZONE 'America/New_York')::date;
  v_row public.dashboard_daily_snapshots;
BEGIN
  INSERT INTO public.dashboard_daily_snapshots AS s (
    snapshot_date, active_patients, completed_patients, auth_attention, on_hold, claims_follow_up
  )
  SELECT v_day, k.active_patients, k.completed_patients, k.auth_attention, k.on_hold, k.claims_follow_up
  FROM public.dashboard_kpi_counts(p_at) k
  ON CONFLICT (snapshot_date) DO UPDATE SET
    active_patients    = EXCLUDED.active_patients,
    completed_patients = EXCLUDED.completed_patients,
    auth_attention     = EXCLUDED.auth_attention,
    on_hold            = EXCLUDED.on_hold,
    claims_follow_up   = EXCLUDED.claims_follow_up
  RETURNING s.* INTO v_row;
  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.dashboard_take_snapshot(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_take_snapshot(timestamptz) TO service_role;

-- Cron entry point. pg_cron runs in UTC; the job fires at 03:55 and 04:55 UTC
-- and only the run that lands at 23:xx New York time writes. EDT (UTC-4):
-- 03:55 UTC = 23:55 NY (writes), 04:55 UTC = 00:55 NY (skipped). EST (UTC-5):
-- 03:55 UTC = 22:55 NY (skipped), 04:55 UTC = 23:55 NY (writes). Exactly one
-- write per NY day at 23:55 local, including both DST change days.
CREATE OR REPLACE FUNCTION public.dashboard_snapshot_cron_tick(p_at timestamptz DEFAULT now())
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF extract(hour FROM (p_at AT TIME ZONE 'America/New_York')) <> 23 THEN
    RETURN false;
  END IF;
  PERFORM public.dashboard_take_snapshot(p_at);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.dashboard_snapshot_cron_tick(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_snapshot_cron_tick(timestamptz) TO service_role;

-- ─── 4. new patients series ────────────────────────────────────────────────
-- One row per day in [p_from, p_to] (zero-filled). date_of_service is a
-- calendar date, so no time-zone conversion applies.
CREATE OR REPLACE FUNCTION public.dashboard_new_patients_series(p_from date, p_to date)
RETURNS TABLE (day date, new_patients integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 400 THEN
    RAISE EXCEPTION 'invalid_range' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    WITH firsts AS (
      SELECT vr.patient_id, min(vr.date_of_service) AS first_day
      FROM public.visit_records vr
      WHERE vr.date_of_service IS NOT NULL
      GROUP BY vr.patient_id
    )
    SELECT g.d::date, count(f.patient_id)::integer
    FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') AS g(d)
    LEFT JOIN firsts f ON f.first_day = g.d::date
    GROUP BY g.d
    ORDER BY g.d;
END;
$$;

REVOKE ALL ON FUNCTION public.dashboard_new_patients_series(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_new_patients_series(date, date) TO service_role;

-- ─── 5. discharge / reactivate with audit ──────────────────────────────────
-- Same writes as server/db.ts setPatientActive did: discharging stamps
-- discharge_date/reason, reactivating clears both. One audit row when
-- anything changed, in the same transaction. Unknown patient: no-op, as the
-- old plain UPDATE was.
CREATE OR REPLACE FUNCTION public.set_patient_active_with_audit(
  p_patient_id uuid,
  p_is_active boolean,
  p_discharge_date bigint,
  p_discharge_reason text,
  p_actor_id uuid,
  p_actor_type text,
  p_actor_display text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_old public.patients%ROWTYPE;
  v_date bigint;
  v_reason text;
BEGIN
  IF p_is_active IS NULL THEN
    RAISE EXCEPTION 'is_active_required' USING ERRCODE = '22023';
  END IF;
  IF p_actor_id IS NULL OR p_actor_type IS NULL OR NULLIF(btrim(COALESCE(p_actor_display, '')), '') IS NULL THEN
    RAISE EXCEPTION 'actor_required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_old FROM public.patients WHERE id = p_patient_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('changed', false);
  END IF;

  IF p_is_active THEN
    v_date := NULL;
    v_reason := NULL;
  ELSE
    v_date := p_discharge_date;
    v_reason := p_discharge_reason;
  END IF;

  UPDATE public.patients
  SET is_active = p_is_active, discharge_date = v_date, discharge_reason = v_reason
  WHERE id = p_patient_id;

  IF v_old.is_active IS NOT DISTINCT FROM p_is_active
     AND v_old.discharge_date IS NOT DISTINCT FROM v_date
     AND v_old.discharge_reason IS NOT DISTINCT FROM v_reason THEN
    RETURN jsonb_build_object('changed', false);
  END IF;

  INSERT INTO public.audit_logs (
    entity_type, entity_id, patient_id, actor_id, actor_type, actor_display, action,
    old_value, new_value, before_data, after_data
  ) VALUES (
    'patient', p_patient_id, p_patient_id, p_actor_id, p_actor_type, p_actor_display,
    CASE WHEN p_is_active THEN 'PATIENT_REACTIVATED' ELSE 'PATIENT_DISCHARGED' END,
    CASE WHEN v_old.is_active IS DISTINCT FROM false THEN 'active' ELSE 'discharged' END,
    CASE WHEN p_is_active THEN 'active' ELSE 'discharged' END,
    jsonb_build_object('is_active', v_old.is_active, 'discharge_date', v_old.discharge_date, 'discharge_reason', v_old.discharge_reason),
    jsonb_build_object('is_active', p_is_active, 'discharge_date', v_date, 'discharge_reason', v_reason)
  );

  RETURN jsonb_build_object('changed', true);
END;
$$;

REVOKE ALL ON FUNCTION public.set_patient_active_with_audit(uuid, boolean, bigint, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_patient_active_with_audit(uuid, boolean, bigint, text, uuid, text, text) TO service_role;

-- ─── 6. schedule ───────────────────────────────────────────────────────────
-- Hosted Supabase ships pg_cron; plain Postgres (CI) does not, so the job is
-- created only where the extension is available. Where it is available but
-- cannot be created, the migration fails (no silent "no history").
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN
    CREATE EXTENSION IF NOT EXISTS pg_cron;
    -- cron.schedule with an existing job name updates that job (re-runnable).
    PERFORM cron.schedule(
      'dashboard-daily-snapshot',
      '55 3,4 * * *',
      'SELECT public.dashboard_snapshot_cron_tick()'
    );
  ELSE
    RAISE NOTICE 'pg_cron not available: dashboard-daily-snapshot not scheduled';
  END IF;
END
$do$;

-- History starts now.
SELECT public.dashboard_take_snapshot();
