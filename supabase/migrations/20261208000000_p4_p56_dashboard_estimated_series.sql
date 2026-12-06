-- P4-P56 — Estimated chart history from records (additive, read-only, re-runnable).
--
-- dashboard_estimated_series(p_from, p_to): one row per day in [p_from, p_to]
-- that is BEFORE the first real snapshot (dashboard_daily_snapshots). Days on
-- or after the first snapshot are never returned: from there the chart uses
-- real snapshots. Estimates never feed KPI deltas (server/dashboardMetrics.ts).
--
-- ACTIVE at day D (estimated):
--   a patient counts from their start day = the earlier of
--     • the New York date of patients.created_at, and
--     • their first dated session (min visit_records.date_of_service)
--   (records imported in bulk carry a recent created_at but older sessions;
--   a dated session proves the patient was in care that day),
--   and stops counting on the New York date of discharge_date.
--   Patients that are currently active are never treated as discharged, so the
--   estimate converges on today's KPI. A discharged patient with no
--   discharge_date cannot be placed in time and is left out of the estimate.
--   Known gap: reactivation clears discharge_date, so a reactivated patient
--   counts as active through the time they were discharged.
--
-- COMPLETED at day D (estimated): active at D (as above), at least one
--   authorization period existed by D, and every period that existed by D had
--   all of its authorized sessions dated on or before D. Same "authorized"
--   pick as dashboard_kpi_counts (first non-null sessions_authorized in id
--   order, 0 when none). A period's existence day is not stored; it is taken
--   as the earlier of its first dated session and the New York date of its
--   earliest row's created_at. A period entered before its first session and
--   later re-imported can therefore look newer than it was, which can
--   overstate Completed on those days.
CREATE OR REPLACE FUNCTION public.dashboard_estimated_series(p_from date, p_to date)
RETURNS TABLE (day date, active_patients integer, completed_patients integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_first date;
  v_to date;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 400 THEN
    RAISE EXCEPTION 'invalid_range' USING ERRCODE = '22023';
  END IF;

  SELECT min(s.snapshot_date) INTO v_first FROM public.dashboard_daily_snapshots s;
  v_to := CASE WHEN v_first IS NULL THEN p_to ELSE LEAST(p_to, v_first - 1) END;
  IF v_to < p_from THEN
    RETURN;
  END IF;

  RETURN QUERY
    WITH
    days AS (
      SELECT g.d::date AS d
      FROM generate_series(p_from::timestamp, v_to::timestamp, interval '1 day') AS g(d)
    ),
    firsts AS (
      SELECT vr.patient_id, min(vr.date_of_service) AS first_dos
      FROM public.visit_records vr
      WHERE vr.date_of_service IS NOT NULL
      GROUP BY vr.patient_id
    ),
    pts AS (
      SELECT
        pt.id,
        -- LEAST ignores NULL: no dated session → created_at day.
        LEAST((pt.created_at AT TIME ZONE 'America/New_York')::date, f.first_dos) AS start_day,
        CASE WHEN pt.is_active IS DISTINCT FROM false THEN NULL
             ELSE (to_timestamp(pt.discharge_date / 1000.0) AT TIME ZONE 'America/New_York')::date
        END AS end_day
      FROM public.patients pt
      LEFT JOIN firsts f ON f.patient_id = pt.id
      WHERE pt.is_active IS DISTINCT FROM false OR pt.discharge_date IS NOT NULL
    ),
    periods AS (
      SELECT
        vr.patient_id,
        LEAST(min(vr.date_of_service), min((vr.created_at AT TIME ZONE 'America/New_York')::date)) AS exists_from,
        COALESCE((array_agg(vr.sessions_authorized ORDER BY vr.id ASC)
                  FILTER (WHERE vr.sessions_authorized IS NOT NULL))[1], 0) AS authorized,
        array_agg(vr.date_of_service ORDER BY vr.date_of_service)
          FILTER (WHERE vr.date_of_service IS NOT NULL) AS dated
      FROM public.visit_records vr
      GROUP BY vr.patient_id, COALESCE(vr.auth_period, 1)
    ),
    -- The day a period's last authorized session was dated (NULL: never yet).
    period_done AS (
      SELECT
        p.patient_id,
        p.exists_from,
        CASE WHEN p.authorized <= 0 THEN '-infinity'::date ELSE p.dated[p.authorized] END AS done_on
      FROM periods p
    ),
    completed_days AS (
      SELECT dd.d, pd.patient_id
      FROM days dd
      JOIN period_done pd ON pd.exists_from <= dd.d
      GROUP BY dd.d, pd.patient_id
      HAVING bool_and(pd.done_on IS NOT NULL AND pd.done_on <= dd.d)
    )
    SELECT
      dd.d,
      count(pt.id)::integer,
      count(cd.patient_id)::integer
    FROM days dd
    LEFT JOIN pts pt
      ON pt.start_day <= dd.d AND (pt.end_day IS NULL OR pt.end_day > dd.d)
    LEFT JOIN completed_days cd
      ON cd.d = dd.d AND cd.patient_id = pt.id
    GROUP BY dd.d
    ORDER BY dd.d;
END;
$$;

REVOKE ALL ON FUNCTION public.dashboard_estimated_series(date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_estimated_series(date, date) TO service_role;
