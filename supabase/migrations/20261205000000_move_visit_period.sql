-- Additive, service-role-only correction. Apply before the app; no data backfill.
BEGIN;
CREATE OR REPLACE FUNCTION public.move_visit_period_with_audit(
  p_patient_id uuid, p_visit_id uuid, p_source_period integer, p_destination_period integer,
  p_date_of_service date, p_claim_ids uuid[], p_actor_id uuid, p_actor_type text, p_actor_display text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  v_source public.visit_records;
  v_slot public.visit_records;
  v_authorized integer;
  v_completed integer;
  v_claims uuid[];
  v_guard_id uuid;
BEGIN
  IF p_source_period IS NULL OR p_destination_period IS NULL OR p_destination_period < 1
     OR p_source_period = p_destination_period OR p_claim_ids IS NULL THEN
    RAISE EXCEPTION 'Choose a different existing period.' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('claims-import-patient:' || p_patient_id::text));
  PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR NO KEY UPDATE;
  PERFORM 1 FROM public.visit_records WHERE patient_id = p_patient_id FOR UPDATE;
  PERFORM 1 FROM public.claims_records WHERE patient_id = p_patient_id FOR UPDATE;
  SELECT * INTO v_source FROM public.visit_records
    WHERE id = p_visit_id AND patient_id = p_patient_id AND auth_period = p_source_period;
  IF NOT FOUND OR v_source.date_of_service IS NULL OR v_source.date_of_service IS DISTINCT FROM p_date_of_service THEN
    RAISE EXCEPTION 'Visit changed or no longer exists. Reload before moving.' USING ERRCODE = 'P0070';
  END IF;
  SELECT array_agg(id ORDER BY id) INTO v_claims FROM public.claims_records
    WHERE patient_id = p_patient_id AND auth_period = p_source_period AND date_of_service = v_source.date_of_service;
  IF COALESCE(v_claims, ARRAY[]::uuid[]) IS DISTINCT FROM
     ARRAY(SELECT unnest(p_claim_ids) ORDER BY 1) THEN
    RAISE EXCEPTION 'Linked claims changed. Review the move again.' USING ERRCODE = 'P0070';
  END IF;
  IF EXISTS (SELECT 1 FROM public.visit_records WHERE patient_id = p_patient_id
      AND id <> p_visit_id AND date_of_service = v_source.date_of_service)
     OR EXISTS (SELECT 1 FROM public.claims_records WHERE patient_id = p_patient_id
      AND auth_period = p_destination_period AND date_of_service = v_source.date_of_service) THEN
    RAISE EXCEPTION 'This service date already exists in another period. Resolve the conflict first.' USING ERRCODE = 'P0070';
  END IF;
  SELECT max(sessions_authorized), count(date_of_service) INTO v_authorized, v_completed
    FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_destination_period;
  IF v_authorized IS NULL OR v_completed >= v_authorized THEN
    RAISE EXCEPTION 'Destination period is missing or has no remaining capacity.' USING ERRCODE = 'P0070';
  END IF;
  IF v_source.date_of_service > (now() AT TIME ZONE 'America/New_York')::date
     OR EXISTS (SELECT 1 FROM public.visit_records WHERE patient_id = p_patient_id AND id <> p_visit_id AND (
       (auth_period < p_destination_period AND date_of_service >= v_source.date_of_service)
       OR (auth_period > p_destination_period AND date_of_service <= v_source.date_of_service)
       OR (auth_period = p_destination_period AND period_expired_at IS NOT NULL
           AND v_source.date_of_service > public.auth_period_expiry_cutoff(period_expired_at)))) THEN
    RAISE EXCEPTION 'Service date is outside the destination period dates or expiry.' USING ERRCODE = 'P0070';
  END IF;
  -- Swap period slots, retaining the dated visit's id, workflow and all money.
  -- An unused row must hold no recorded workflow/financial data.
  SELECT * INTO v_slot FROM public.visit_records WHERE patient_id = p_patient_id
    AND auth_period = p_destination_period AND date_of_service IS NULL
    AND date_ash_submitted IS NULL AND new_auth IS NULL
    AND auth_status IN ('none', 'approved')
    AND total_insurance_reimbursement IS NULL AND total_patient_due IS NULL AND total_patient_paid IS NULL
    AND assignment_of_benefits IS NULL AND submission_status IS NULL AND COALESCE(remarks, '') = ''
    ORDER BY session_number NULLS LAST, id LIMIT 1;
  IF NOT FOUND AND (SELECT count(*) FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_destination_period) < v_authorized THEN
    INSERT INTO public.visit_records(patient_id, auth_period, sessions_authorized, session_number)
      SELECT p_patient_id, p_destination_period, v_authorized, COALESCE(max(session_number), 0) + 1
      FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_destination_period
      RETURNING * INTO v_slot;
  END IF;
  IF v_slot.id IS NULL THEN
    RAISE EXCEPTION 'Destination has no empty session slot. Review its recorded session data.' USING ERRCODE = 'P0070';
  END IF;
  -- Keep a source-period witness while swapping, even when it had one row.
  -- Move the dated row first so it inherits destination expiry before the
  -- destination's last empty slot leaves. The witness never commits.
  INSERT INTO public.visit_records(patient_id, auth_period, sessions_authorized)
    VALUES (p_patient_id, p_source_period, v_source.sessions_authorized) RETURNING id INTO v_guard_id;
  UPDATE public.visit_records SET auth_period = p_destination_period,
    session_number = v_slot.session_number, sessions_authorized = v_authorized,
    sessions_remaining = GREATEST(0, v_authorized - v_completed - 1),
    period_expired_at = NULL, updated_by = p_actor_id, updated_by_type = p_actor_type
    WHERE id = p_visit_id;
  UPDATE public.visit_records SET auth_period = p_source_period,
    session_number = v_source.session_number, sessions_authorized = v_source.sessions_authorized,
    sessions_remaining = GREATEST(0, COALESCE(v_source.sessions_authorized, 0) -
      (SELECT count(date_of_service) FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_source_period)),
    period_expired_at = NULL, updated_by = p_actor_id, updated_by_type = p_actor_type
    WHERE id = v_slot.id;
  DELETE FROM public.visit_records WHERE id = v_guard_id;
  UPDATE public.claims_records SET auth_period = p_destination_period,
    visit_number = v_slot.session_number, updated_by = p_actor_id, updated_by_type = p_actor_type
    WHERE id = ANY(COALESCE(v_claims, ARRAY[]::uuid[]));
  INSERT INTO public.audit_logs(entity_type, entity_id, patient_id, actor_id, actor_type, actor_display, action, before_data, after_data)
    VALUES ('visit_record', p_visit_id, p_patient_id, p_actor_id, p_actor_type, p_actor_display,
      'VISIT_PERIOD_MOVED', to_jsonb(v_source), jsonb_build_object('auth_period', p_destination_period,
      'date_of_service', v_source.date_of_service, 'session_number', v_slot.session_number, 'claim_ids', COALESCE(v_claims, ARRAY[]::uuid[])));
  RETURN jsonb_build_object('visitId', p_visit_id, 'authPeriod', p_destination_period);
END;
$$;
REVOKE ALL ON FUNCTION public.move_visit_period_with_audit(uuid, uuid, integer, integer, date, uuid[], uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.move_visit_period_with_audit(uuid, uuid, integer, integer, date, uuid[], uuid, text, text) TO service_role;
COMMIT;
