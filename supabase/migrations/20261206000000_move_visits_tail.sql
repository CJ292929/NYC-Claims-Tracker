-- P4-P45: move a visit together with every later visit in its period, and
-- name the blocking visit(s) when a move is refused.
--
-- Additive, service-role-only. Apply before the app; no data backfill.
-- move_visit_period_with_audit (20261205000000) is NOT changed. The new
-- function validates the whole batch up front with precise errors, then
-- applies that unchanged function to each visit, latest first, in this one
-- transaction under the same patient lock. Any failure moves nothing.
--
-- Stable error codes (route maps them to CONFLICT with this message):
--   P0080 ordering   P0081 capacity   P0082 destination expiry
--   P0083 duplicate  P0084 future     P0085 batch changed since preview
--   P0070 / P0036 / P0038 still come from the per-visit function/guard.
BEGIN;

-- One audit entry per moved visit, linked by a shared batch id. The id is
-- written when the row is inserted (audit_logs stays insert-only). Only
-- this migration's function sets the transaction-local setting.
CREATE OR REPLACE FUNCTION public.visit_period_move_batch_stamp()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  v_batch text := current_setting('app.p4p45_move_batch', true);
BEGIN
  IF COALESCE(v_batch, '') <> '' THEN
    NEW.after_data := COALESCE(NEW.after_data, '{}'::jsonb) || jsonb_build_object('batch_id', v_batch);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.visit_period_move_batch_stamp() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS visit_period_move_batch_stamp ON public.audit_logs;
CREATE TRIGGER visit_period_move_batch_stamp BEFORE INSERT ON public.audit_logs
  FOR EACH ROW WHEN (NEW.action = 'VISIT_PERIOD_MOVED')
  EXECUTE FUNCTION public.visit_period_move_batch_stamp();

-- p_moves: [{ "visitId": uuid, "dateOfService": "YYYY-MM-DD", "claimIds": [uuid] }]
-- for EVERY visit that moves (the selected one included). With
-- p_include_later = false it must hold only the selected visit.
CREATE OR REPLACE FUNCTION public.move_visits_period_with_audit(
  p_patient_id uuid, p_visit_id uuid, p_source_period integer, p_destination_period integer,
  p_date_of_service date, p_include_later boolean, p_moves jsonb,
  p_actor_id uuid, p_actor_type text, p_actor_display text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_selected public.visit_records;
  v_forward boolean := p_destination_period > p_source_period;
  v_today date := (now() AT TIME ZONE 'America/New_York')::date;
  v_batch uuid;
  v_ids uuid[];
  v_n integer;
  v_min date;
  v_max date;
  v_list text;
  v_msg text;
  v_authorized integer;
  v_completed integer;
  v_expired_at timestamptz;
  v_cutoff date;
  v_moved jsonb := '[]'::jsonb;
  r record;
BEGIN
  IF p_source_period IS NULL OR p_destination_period IS NULL OR p_destination_period < 1
     OR p_source_period = p_destination_period OR p_include_later IS NULL
     OR p_moves IS NULL OR jsonb_typeof(p_moves) <> 'array' OR jsonb_array_length(p_moves) = 0 THEN
    RAISE EXCEPTION 'Choose a different existing period.' USING ERRCODE = '22023';
  END IF;
  -- Same lock order as move_visit_period_with_audit and the patient lock
  -- protocol (20261115000000). The per-visit calls re-take these locks,
  -- which this transaction already holds.
  PERFORM pg_advisory_xact_lock(hashtext('claims-import-patient:' || p_patient_id::text));
  PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.visit_records WHERE patient_id = p_patient_id FOR UPDATE;
  PERFORM 1 FROM public.claims_records WHERE patient_id = p_patient_id FOR UPDATE;

  SELECT * INTO v_selected FROM public.visit_records
    WHERE id = p_visit_id AND patient_id = p_patient_id AND auth_period = p_source_period;
  IF NOT FOUND OR v_selected.date_of_service IS NULL OR v_selected.date_of_service IS DISTINCT FROM p_date_of_service THEN
    RAISE EXCEPTION 'Visit changed or no longer exists. Reload before moving.' USING ERRCODE = 'P0070';
  END IF;

  -- The batch: the selected visit, plus (tail move) every later-dated visit
  -- in the source period. It must be exactly what the user confirmed.
  SELECT array_agg(id ORDER BY id), count(*), min(date_of_service), max(date_of_service)
    INTO v_ids, v_n, v_min, v_max
    FROM public.visit_records
    WHERE patient_id = p_patient_id AND auth_period = p_source_period AND date_of_service IS NOT NULL
      AND (id = p_visit_id OR (p_include_later AND date_of_service > v_selected.date_of_service));
  IF jsonb_array_length(p_moves) <> v_n
     OR (SELECT count(DISTINCT e->>'visitId') FROM jsonb_array_elements(p_moves) e) <> v_n
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_moves) e
       LEFT JOIN public.visit_records v ON v.id::text = e->>'visitId' AND v.id = ANY(v_ids)
       WHERE v.id IS NULL OR to_char(v.date_of_service, 'YYYY-MM-DD') IS DISTINCT FROM e->>'dateOfService'
          OR jsonb_typeof(e->'claimIds') IS DISTINCT FROM 'array') THEN
    RAISE EXCEPTION 'The visits in Period % changed. Close and review the move again.', p_source_period
      USING ERRCODE = 'P0085';
  END IF;

  -- Future dates.
  IF v_max > v_today THEN
    SELECT string_agg(to_char(date_of_service, 'YYYY-MM-DD'), ', ' ORDER BY date_of_service) INTO v_list
      FROM public.visit_records WHERE id = ANY(v_ids) AND date_of_service > v_today;
    RAISE EXCEPTION 'Future visits cannot change period (%).', v_list USING ERRCODE = 'P0084';
  END IF;

  -- Duplicate date: another visit of this patient, or a destination claim.
  SELECT string_agg(format('%s in Period %s', to_char(d, 'YYYY-MM-DD'), per), ', ' ORDER BY d, per) INTO v_list
    FROM (
      SELECT o.date_of_service AS d, o.auth_period AS per
        FROM public.visit_records b JOIN public.visit_records o
          ON o.patient_id = p_patient_id AND o.date_of_service = b.date_of_service AND o.id <> ALL(v_ids)
        WHERE b.id = ANY(v_ids)
      UNION
      SELECT c.date_of_service, c.auth_period FROM public.claims_records c
        WHERE c.patient_id = p_patient_id AND c.auth_period = p_destination_period
          AND c.date_of_service IN (SELECT date_of_service FROM public.visit_records WHERE id = ANY(v_ids))
    ) x;
  IF v_list IS NOT NULL THEN
    RAISE EXCEPTION 'This service date already exists: %. Resolve the conflict first.', v_list USING ERRCODE = 'P0083';
  END IF;

  -- Chronological order against OTHER visits: the union, over the batch, of
  -- the per-visit rule in 20261205000000 (:46-48).
  FOR r IN
    SELECT auth_period, string_agg(to_char(date_of_service, 'YYYY-MM-DD'), ', ' ORDER BY date_of_service) AS dates
      FROM public.visit_records
      WHERE patient_id = p_patient_id AND date_of_service IS NOT NULL AND id <> ALL(v_ids)
        AND ((auth_period < p_destination_period AND date_of_service >= v_min)
          OR (auth_period > p_destination_period AND date_of_service <= v_max))
      GROUP BY auth_period
      ORDER BY (auth_period = p_source_period) DESC, auth_period
  LOOP
    v_msg := concat_ws(' ', v_msg, CASE
      WHEN r.auth_period = p_source_period AND v_forward THEN
        format('Period %s still has later visits (%s). Move those first, or use ''Move this and all later visits''.', r.auth_period, r.dates)
      WHEN r.auth_period = p_source_period THEN
        format('Period %s still has earlier visits (%s). Move those first.', r.auth_period, r.dates)
      WHEN r.auth_period < p_destination_period THEN
        format('Period %s has visits on or after %s (%s). Visits must stay in date order across periods.',
          r.auth_period, to_char(v_min, 'YYYY-MM-DD'), r.dates)
      ELSE
        format('Period %s has visits on or before %s (%s). Visits must stay in date order across periods.',
          r.auth_period, to_char(v_max, 'YYYY-MM-DD'), r.dates)
    END);
  END LOOP;
  IF v_msg IS NOT NULL THEN
    RAISE EXCEPTION '%', v_msg USING ERRCODE = 'P0080';
  END IF;

  -- Destination expiry.
  SELECT max(period_expired_at) INTO v_expired_at FROM public.visit_records
    WHERE patient_id = p_patient_id AND auth_period = p_destination_period;
  IF v_expired_at IS NOT NULL THEN
    v_cutoff := public.auth_period_expiry_cutoff(v_expired_at);
    IF v_max > v_cutoff THEN
      SELECT string_agg(to_char(date_of_service, 'YYYY-MM-DD'), ', ' ORDER BY date_of_service) INTO v_list
        FROM public.visit_records WHERE id = ANY(v_ids) AND date_of_service > v_cutoff;
      RAISE EXCEPTION 'Period % expired on %. % falls after that expiry.', p_destination_period,
        to_char(v_cutoff, 'YYYY-MM-DD'), v_list USING ERRCODE = 'P0082';
    END IF;
  END IF;

  -- Destination capacity for ALL moved visits.
  SELECT max(sessions_authorized), count(date_of_service) INTO v_authorized, v_completed
    FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_destination_period;
  IF v_authorized IS NULL THEN
    RAISE EXCEPTION 'Period % is missing or has no remaining capacity.', p_destination_period USING ERRCODE = 'P0081';
  END IF;
  IF v_completed + v_n > v_authorized THEN
    RAISE EXCEPTION 'Period % has no remaining capacity for this move: % visit(s) to move, % of % sessions remaining.',
      p_destination_period, v_n, GREATEST(0, v_authorized - v_completed), v_authorized USING ERRCODE = 'P0081';
  END IF;

  -- Apply the unchanged single-visit move to each visit. Forward: latest
  -- first, so the source's remaining batch visits are always earlier.
  -- Backward: earliest first, for the same reason.
  IF p_include_later THEN
    v_batch := gen_random_uuid();
    PERFORM set_config('app.p4p45_move_batch', v_batch::text, true);
  END IF;
  FOR r IN
    SELECT v.id, v.date_of_service,
      ARRAY(SELECT jsonb_array_elements_text(e->'claimIds')::uuid) AS claim_ids
      FROM public.visit_records v
      JOIN jsonb_array_elements(p_moves) e ON e->>'visitId' = v.id::text
      WHERE v.id = ANY(v_ids)
      ORDER BY CASE WHEN v_forward THEN v.date_of_service END DESC,
               CASE WHEN NOT v_forward THEN v.date_of_service END ASC
  LOOP
    PERFORM public.move_visit_period_with_audit(p_patient_id, r.id, p_source_period, p_destination_period,
      r.date_of_service, r.claim_ids, p_actor_id, p_actor_type, p_actor_display);
    v_moved := v_moved || jsonb_build_object('visitId', r.id, 'dateOfService', to_char(r.date_of_service, 'YYYY-MM-DD'),
      'claimCount', cardinality(r.claim_ids));
  END LOOP;
  PERFORM set_config('app.p4p45_move_batch', '', true);

  RETURN jsonb_build_object('visitId', p_visit_id, 'authPeriod', p_destination_period,
    'batchId', v_batch, 'moved', v_moved);
END;
$$;
REVOKE ALL ON FUNCTION public.move_visits_period_with_audit(uuid, uuid, integer, integer, date, boolean, jsonb, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.move_visits_period_with_audit(uuid, uuid, integer, integer, date, boolean, jsonb, uuid, text, text) TO service_role;
COMMIT;
