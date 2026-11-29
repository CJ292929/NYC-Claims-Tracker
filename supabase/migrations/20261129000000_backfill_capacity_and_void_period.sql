-- ============================================================================
-- Historical backfill capacity, and voiding a mistaken latest period
--
-- 1. add_missing_session_with_audit (replaces 20261128000000, same signature)
--
--    Root cause of "100 authorized · 23 recorded · 0 unused ... every slot
--    already has a Date of Service": a period is not always laid out one row
--    per authorized session. Add Patient stores a single count row, and Log
--    Session then INSERTS a row per visit when no undated row exists. Such a
--    period can hold 100 authorized and only 23 rows, all dated. The old
--    function looked only for an undated row and refused (P0062) when there
--    was none, so the period looked "full" while 77 sessions were unused.
--    Mark Expired never removed rows (it only sets period_expired_at).
--
--    Capacity is now the period's authorized count minus its dated sessions:
--      * an undated row exists -> it is filled (lowest session_number first),
--        exactly as before: ids, numbers and claim references are unchanged.
--      * no undated row but dated < authorized -> one row is appended to THAT
--        period with the next session_number (the same row shape Log Session
--        creates). No existing row is renumbered or moved.
--      * dated >= authorized -> refused (P0062): the period is truly full.
--    Everything else is unchanged: explicit period, future date (P0060),
--    duplicate date across all periods (P0061, DETAIL "<period>:<session>"),
--    the guard trigger's after-expiry refusal (P0036, and an appended row
--    inherits the period's Expired mark), patient-then-rows lock order, one
--    SESSION_BACKFILLED audit row in the same transaction.
--
-- 2. void_auth_period_with_audit(patient, period, reason, actor...)
--    Removes the LATEST period when it was created by mistake and never used.
--    Refused unless, at write time under the patient lock:
--      * it is the patient's latest period (P0070) and an earlier one exists
--        (P0071),
--      * it is not marked Expired (P0075),
--      * none of its sessions has a date of service (P0072),
--      * no claim line is filed under it (P0073),
--      * none of its rows holds other recorded data: authorization request
--        date, a status other than 'none', a New Auth note, money, AOB,
--        submission status, remarks (P0074),
--      * no open authorization-request hold or pending EOB line targets it
--        (P0076).
--    Its rows are deleted and one AUTHORIZATION_PERIOD_VOIDED audit row keeps
--    a full snapshot of them. Earlier audit rows are untouched (audit_logs has
--    no foreign key to visit_records). With the rows gone, the normal Approve
--    Authorization flow creates the replacement as the next period number.
--
-- 3. void_period_and_restore_with_audit(patient, void, restore, reason, ...)
--    One transaction: void the latest unused period (all checks above), then
--    restore the expired period directly before it through the existing
--    set_auth_period_expired_with_audit (its own P0037 / reason checks run
--    again after the void). If either step raises, nothing is saved. The
--    restore target must be expired (P0077) and must be the period right
--    before the voided one (P0078), so two current periods can never result
--    and no visit or claim is moved between periods.
--
-- Error codes: P0020 patient · P0034 period not found · P0036 after expiry ·
-- P0060 future · P0061 duplicate · P0062 period full · P0070–P0078 above ·
-- 22023 invalid input / reason required.
--
-- SECURITY DEFINER, service_role only. Additive: no table, column or
-- constraint changes; CREATE OR REPLACE, safe to re-run.
-- Deploy order: apply this migration, then deploy the app.
-- Rollback (after the app is rolled back): re-run 20261128000000 for the old
-- add_missing_session_with_audit, then
--   DROP FUNCTION IF EXISTS public.void_period_and_restore_with_audit(uuid, integer, integer, text, uuid, text, text);
--   DROP FUNCTION IF EXISTS public.void_auth_period_with_audit(uuid, integer, text, uuid, text, text);
-- ============================================================================

BEGIN;

-- ─── 1: Add Missing Session with historical capacity ───────────────────────
CREATE OR REPLACE FUNCTION public.add_missing_session_with_audit(
  p_patient_id uuid,
  p_auth_period integer,
  p_date_of_service date,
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
  v_authorized integer;
  v_completed integer;
  v_period_rows integer;
  v_dup_period integer;
  v_dup_session integer;
  v_slot public.visit_records;
  v_template public.visit_records;
  v_created boolean := false;
  v_slot_id uuid;
  v_session_number integer;
  v_before_remaining integer;
  v_remaining integer;
BEGIN
  IF p_auth_period IS NULL OR p_auth_period < 1 OR p_date_of_service IS NULL THEN
    RAISE EXCEPTION 'invalid_missing_session_input' USING ERRCODE = '22023';
  END IF;

  IF p_date_of_service > (now() AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'missing_session_in_future: %', p_date_of_service USING ERRCODE = 'P0060';
  END IF;

  PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'patient_not_found: %', p_patient_id USING ERRCODE = 'P0020';
  END IF;

  PERFORM 1 FROM public.visit_records WHERE patient_id = p_patient_id FOR UPDATE;

  SELECT count(*)::integer, max(sessions_authorized), count(date_of_service)::integer
    INTO v_period_rows, v_authorized, v_completed
  FROM public.visit_records
  WHERE patient_id = p_patient_id AND auth_period = p_auth_period;

  IF v_period_rows = 0 THEN
    RAISE EXCEPTION 'auth_period_not_found: %', p_auth_period USING ERRCODE = 'P0034';
  END IF;
  v_authorized := COALESCE(v_authorized, 0);

  SELECT auth_period, session_number INTO v_dup_period, v_dup_session
  FROM public.visit_records
  WHERE patient_id = p_patient_id AND date_of_service = p_date_of_service
  ORDER BY auth_period, session_number NULLS LAST
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'missing_session_duplicate_date: % is already recorded', p_date_of_service
      USING ERRCODE = 'P0061', DETAIL = v_dup_period || ':' || COALESCE(v_dup_session::text, '');
  END IF;

  -- Historical capacity: authorized minus dated sessions, whatever the layout.
  IF v_completed >= v_authorized THEN
    RAISE EXCEPTION 'missing_session_no_unused_session: period % has no unused session', p_auth_period
      USING ERRCODE = 'P0062', DETAIL = v_authorized::text;
  END IF;

  -- Same stored value Log Session writes: sessions left after this one.
  v_remaining := GREATEST(0, v_authorized - (v_completed + 1));

  SELECT * INTO v_slot
  FROM public.visit_records
  WHERE patient_id = p_patient_id AND auth_period = p_auth_period AND date_of_service IS NULL
  ORDER BY session_number NULLS LAST, id
  LIMIT 1;

  IF FOUND THEN
    v_slot_id := v_slot.id;
    v_session_number := v_slot.session_number;
    v_before_remaining := v_slot.sessions_remaining;
    -- The guard trigger runs here: same period, expiry mark untouched, and a
    -- date after an Expired period's cutoff is refused (P0036).
    UPDATE public.visit_records
    SET date_of_service = p_date_of_service,
        sessions_remaining = v_remaining,
        updated_by = p_actor_id,
        updated_by_type = p_actor_type
    WHERE id = v_slot.id;
  ELSE
    -- A period stored one row per recorded visit: append one row to THIS
    -- period. Insurance and status come from the period's count row.
    SELECT * INTO v_template
    FROM public.visit_records
    WHERE patient_id = p_patient_id AND auth_period = p_auth_period
    ORDER BY (sessions_authorized IS NULL), session_number NULLS LAST, id
    LIMIT 1;

    SELECT COALESCE(max(session_number), 0) + 1 INTO v_session_number
    FROM public.visit_records
    WHERE patient_id = p_patient_id AND auth_period = p_auth_period;

    v_created := true;
    -- The guard trigger copies the period's Expired mark onto the new row and
    -- refuses a date after its cutoff (P0036).
    INSERT INTO public.visit_records (
      patient_id, sessions_authorized, sessions_remaining, session_number,
      auth_period, date_of_service, auth_status, insurance_company,
      created_by, created_by_type, updated_by, updated_by_type
    ) VALUES (
      p_patient_id, v_authorized, v_remaining, v_session_number,
      p_auth_period, p_date_of_service, COALESCE(v_template.auth_status, 'none'), v_template.insurance_company,
      p_actor_id, p_actor_type, p_actor_id, p_actor_type
    )
    RETURNING id INTO v_slot_id;
  END IF;

  INSERT INTO public.audit_logs (
    entity_type, entity_id, patient_id, actor_id, actor_type, actor_display,
    action, before_data, after_data
  ) VALUES (
    'visit_record', v_slot_id, p_patient_id, p_actor_id, p_actor_type, p_actor_display,
    'SESSION_BACKFILLED',
    CASE WHEN v_created THEN NULL
         ELSE jsonb_build_object('date_of_service', NULL::date, 'sessions_remaining', v_before_remaining) END,
    jsonb_build_object(
      'date_of_service', p_date_of_service,
      'sessions_remaining', v_remaining,
      'auth_period', p_auth_period,
      'session_number', v_session_number,
      'session_row_created', v_created,
      'period_expired', EXISTS (
        SELECT 1 FROM public.visit_records
        WHERE patient_id = p_patient_id AND auth_period = p_auth_period AND period_expired_at IS NOT NULL)
    )
  );

  RETURN jsonb_build_object(
    'visit_id', v_slot_id,
    'auth_period', p_auth_period,
    'session_number', v_session_number,
    'sessions_authorized', v_authorized,
    'completed', v_completed + 1,
    'created', v_created
  );
END;
$$;

REVOKE ALL ON FUNCTION public.add_missing_session_with_audit(uuid, integer, date, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_missing_session_with_audit(uuid, integer, date, uuid, text, text) TO service_role;

-- ─── 2: void the latest, unused period ─────────────────────────────────────
CREATE OR REPLACE FUNCTION public.void_auth_period_with_audit(
  p_patient_id uuid,
  p_auth_period integer,
  p_reason text,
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
  v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_max integer;
  v_prev integer;
  v_rows jsonb;
  v_ids uuid[];
  v_n integer;
  v_blocked text;
  v_snap_before jsonb;
  v_snap_after jsonb;
  v_patient_now jsonb;
  v_patient_new jsonb;
  v_patient_kept text[];
  v_patient_fields text;
BEGIN
  IF p_auth_period IS NULL OR p_auth_period < 1 THEN
    RAISE EXCEPTION 'invalid_void_input' USING ERRCODE = '22023';
  END IF;
  IF v_reason IS NULL OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'void_reason_required' USING ERRCODE = '22023';
  END IF;

  -- Same lock order as approve / mark / restore: patient, then its visit rows.
  PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'patient_not_found: %', p_patient_id USING ERRCODE = 'P0020';
  END IF;
  PERFORM 1 FROM public.visit_records WHERE patient_id = p_patient_id FOR UPDATE;

  IF NOT EXISTS (SELECT 1 FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_auth_period) THEN
    RAISE EXCEPTION 'auth_period_not_found: %', p_auth_period USING ERRCODE = 'P0034';
  END IF;

  SELECT max(auth_period) INTO v_max FROM public.visit_records WHERE patient_id = p_patient_id;
  IF p_auth_period <> v_max THEN
    RAISE EXCEPTION 'void_not_latest_period: period % is not the latest (%)', p_auth_period, v_max
      USING ERRCODE = 'P0070', DETAIL = v_max::text;
  END IF;

  SELECT max(auth_period) INTO v_prev FROM public.visit_records
  WHERE patient_id = p_patient_id AND auth_period < p_auth_period;
  IF v_prev IS NULL THEN
    RAISE EXCEPTION 'void_only_period: period % is the only authorization period', p_auth_period
      USING ERRCODE = 'P0071';
  END IF;

  IF EXISTS (SELECT 1 FROM public.visit_records
             WHERE patient_id = p_patient_id AND auth_period = p_auth_period AND period_expired_at IS NOT NULL) THEN
    RAISE EXCEPTION 'void_expired_period: period % is marked Expired', p_auth_period USING ERRCODE = 'P0075';
  END IF;

  SELECT count(*)::integer INTO v_n FROM public.visit_records
  WHERE patient_id = p_patient_id AND auth_period = p_auth_period AND date_of_service IS NOT NULL;
  IF v_n > 0 THEN
    RAISE EXCEPTION 'void_period_has_visits: period % has % recorded visit(s)', p_auth_period, v_n
      USING ERRCODE = 'P0072', DETAIL = v_n::text;
  END IF;

  SELECT count(*)::integer INTO v_n FROM public.claims_records
  WHERE patient_id = p_patient_id AND auth_period = p_auth_period;
  IF v_n > 0 THEN
    RAISE EXCEPTION 'void_period_has_claims: period % has % claim line(s)', p_auth_period, v_n
      USING ERRCODE = 'P0073', DETAIL = v_n::text;
  END IF;

  SELECT string_agg(COALESCE(session_number::text, '(unnumbered)'), ', ' ORDER BY session_number NULLS LAST)
    INTO v_blocked
  FROM public.visit_records
  WHERE patient_id = p_patient_id AND auth_period = p_auth_period
    AND (
      date_ash_submitted IS NOT NULL
      OR COALESCE(auth_status, 'none') <> 'none'
      OR (new_auth IS NOT NULL AND upper(btrim(new_auth)) NOT IN ('', 'NO'))
      OR total_insurance_reimbursement IS NOT NULL
      OR total_patient_due IS NOT NULL
      OR total_patient_paid IS NOT NULL
      OR assignment_of_benefits IS NOT NULL
      OR submission_status IS NOT NULL
      OR NULLIF(btrim(COALESCE(remarks, '')), '') IS NOT NULL
    );
  IF v_blocked IS NOT NULL THEN
    RAISE EXCEPTION 'void_period_rows_hold_data: period % session(s) % hold recorded data', p_auth_period, v_blocked
      USING ERRCODE = 'P0074', DETAIL = v_blocked;
  END IF;

  IF EXISTS (SELECT 1 FROM public.authorization_request_holds
             WHERE patient_id = p_patient_id AND auth_period = p_auth_period AND released_at IS NULL)
     OR EXISTS (SELECT 1 FROM public.pending_eob_lines
                WHERE patient_id = p_patient_id AND status = 'pending'
                  AND (target ->> 'auth_period') ~ '^[0-9]+$'
                  AND (target ->> 'auth_period')::integer = p_auth_period) THEN
    RAISE EXCEPTION 'void_period_has_dependents: period % has an open hold or pending EOB line', p_auth_period
      USING ERRCODE = 'P0076';
  END IF;

  SELECT jsonb_agg(to_jsonb(vr) ORDER BY vr.session_number NULLS LAST, vr.id), array_agg(vr.id ORDER BY vr.session_number NULLS LAST, vr.id)
    INTO v_rows, v_ids
  FROM public.visit_records vr
  WHERE vr.patient_id = p_patient_id AND vr.auth_period = p_auth_period;

  DELETE FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_auth_period;

  -- The approval that created this period also overwrote the patient's
  -- current-authorization fields (auth date, valid-until, insurance). Put each
  -- one back to its pre-approval value, but only while it still holds exactly
  -- what that approval wrote: a later manual edit is kept, never reverted.
  -- Approvals recorded before this migration have no snapshot; those fields
  -- are left unchanged and reported as no_snapshot so staff can review them.
  SELECT before_data -> 'patient', after_data -> 'patient'
    INTO v_snap_before, v_snap_after
  FROM public.audit_logs
  WHERE patient_id = p_patient_id AND action = 'AUTHORIZATION_APPROVED'
    AND after_data ->> 'new_auth_period' = p_auth_period::text
  ORDER BY created_at DESC, id DESC
  LIMIT 1;

  SELECT jsonb_build_object('auth_date', auth_date, 'auth_valid_until', auth_valid_until, 'insurance', insurance)
    INTO v_patient_now FROM public.patients WHERE id = p_patient_id;

  IF v_snap_before IS NULL OR v_snap_after IS NULL THEN
    v_patient_fields := 'no_snapshot';
    v_patient_new := v_patient_now;
  ELSE
    UPDATE public.patients SET
      auth_date = CASE WHEN v_patient_now -> 'auth_date' IS NOT DISTINCT FROM v_snap_after -> 'auth_date'
                       THEN (v_snap_before ->> 'auth_date')::date ELSE auth_date END,
      auth_valid_until = CASE WHEN v_patient_now -> 'auth_valid_until' IS NOT DISTINCT FROM v_snap_after -> 'auth_valid_until'
                       THEN (v_snap_before ->> 'auth_valid_until')::bigint ELSE auth_valid_until END,
      insurance = CASE WHEN v_patient_now -> 'insurance' IS NOT DISTINCT FROM v_snap_after -> 'insurance'
                       THEN v_snap_before ->> 'insurance' ELSE insurance END,
      updated_by = p_actor_id,
      updated_by_type = p_actor_type
    WHERE id = p_patient_id;

    SELECT jsonb_build_object('auth_date', auth_date, 'auth_valid_until', auth_valid_until, 'insurance', insurance)
      INTO v_patient_new FROM public.patients WHERE id = p_patient_id;
    SELECT array_agg(k ORDER BY k) INTO v_patient_kept
    FROM unnest(ARRAY['auth_date', 'auth_valid_until', 'insurance']) AS k
    WHERE v_patient_now -> k IS DISTINCT FROM v_snap_after -> k;
    v_patient_fields := CASE WHEN v_patient_kept IS NULL THEN 'restored' ELSE 'partially_restored' END;
  END IF;

  INSERT INTO public.audit_logs (
    entity_type, entity_id, patient_id, actor_id, actor_type, actor_display,
    action, before_data, after_data
  ) VALUES (
    'visit_record', p_patient_id, p_patient_id, p_actor_id, p_actor_type, p_actor_display,
    'AUTHORIZATION_PERIOD_VOIDED',
    jsonb_build_object('auth_period', p_auth_period, 'rows', v_rows, 'patient', v_patient_now),
    jsonb_build_object('auth_period', p_auth_period, 'voided', true, 'removed_visit_ids', to_jsonb(v_ids),
                       'session_rows', array_length(v_ids, 1), 'latest_period_now', v_prev, 'reason', v_reason,
                       'patient_fields', v_patient_fields, 'patient_fields_kept', to_jsonb(v_patient_kept),
                       'patient_before', v_patient_now, 'patient_after', v_patient_new)
  );

  RETURN jsonb_build_object('voided_period', p_auth_period, 'removed_rows', array_length(v_ids, 1), 'latest_period', v_prev,
                            'patient_fields', v_patient_fields);
END;
$$;

REVOKE ALL ON FUNCTION public.void_auth_period_with_audit(uuid, integer, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.void_auth_period_with_audit(uuid, integer, text, uuid, text, text) TO service_role;

-- ─── 3: void the latest unused period AND restore the one before it ────────
CREATE OR REPLACE FUNCTION public.void_period_and_restore_with_audit(
  p_patient_id uuid,
  p_void_period integer,
  p_restore_period integer,
  p_reason text,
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
  v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_prev integer;
  v_void jsonb;
  v_restored integer;
BEGIN
  IF p_void_period IS NULL OR p_restore_period IS NULL OR v_reason IS NULL OR length(v_reason) > 500 THEN
    RAISE EXCEPTION 'void_reason_required' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'patient_not_found: %', p_patient_id USING ERRCODE = 'P0020';
  END IF;
  PERFORM 1 FROM public.visit_records WHERE patient_id = p_patient_id FOR UPDATE;

  IF NOT EXISTS (SELECT 1 FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_restore_period) THEN
    RAISE EXCEPTION 'auth_period_not_found: %', p_restore_period USING ERRCODE = 'P0034';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.visit_records
                 WHERE patient_id = p_patient_id AND auth_period = p_restore_period AND period_expired_at IS NOT NULL) THEN
    RAISE EXCEPTION 'restore_target_not_expired: period % is not marked Expired', p_restore_period USING ERRCODE = 'P0077';
  END IF;

  SELECT max(auth_period) INTO v_prev FROM public.visit_records
  WHERE patient_id = p_patient_id AND auth_period < p_void_period;
  IF v_prev IS DISTINCT FROM p_restore_period THEN
    RAISE EXCEPTION 'restore_target_not_previous: period % is not the period right before %', p_restore_period, p_void_period
      USING ERRCODE = 'P0078', DETAIL = COALESCE(v_prev::text, '');
  END IF;

  -- Both steps run in this one transaction: any refusal below undoes both.
  v_void := public.void_auth_period_with_audit(p_patient_id, p_void_period, v_reason, p_actor_id, p_actor_type, p_actor_display);
  v_restored := public.set_auth_period_expired_with_audit(p_patient_id, p_restore_period, false, v_reason, p_actor_id, p_actor_type, p_actor_display);

  RETURN jsonb_build_object(
    'voided_period', p_void_period,
    'removed_rows', v_void -> 'removed_rows',
    'restored_period', p_restore_period,
    'restored_rows', v_restored,
    'patient_fields', v_void -> 'patient_fields'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.void_period_and_restore_with_audit(uuid, integer, integer, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.void_period_and_restore_with_audit(uuid, integer, integer, text, uuid, text, text) TO service_role;

-- ─── 4: approval snapshots the patient's current-authorization fields ─────
-- Unchanged from 20261115000000 except that AUTHORIZATION_APPROVED now records
-- the patient's auth_date / auth_valid_until / insurance before and after,
-- so voiding the period it created (section 2) can undo exactly those writes.
CREATE OR REPLACE FUNCTION public.approve_authorization_with_audit(
  p_patient_id uuid,
  p_target_period integer,
  p_sessions_authorized integer,
  p_auth_date date,
  p_new_insurance text,
  p_auth_valid_until_provided boolean,
  p_auth_valid_until bigint,
  p_actor_id uuid,
  p_actor_type text,
  p_actor_display text
)
RETURNS SETOF uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_patient_exists boolean;
  v_target_exists boolean;
  v_max_period integer;
  v_next_period integer;
  v_batch_insurance text;
  v_new_ids uuid[];
  v_patient_before jsonb;
  v_patient_after jsonb;
BEGIN
  IF p_sessions_authorized IS NULL OR p_sessions_authorized < 1 THEN
    RAISE EXCEPTION 'invalid_sessions_authorized: %', p_sessions_authorized USING ERRCODE = 'P0033';
  END IF;

  -- Lock the patient row and every visit row for this patient up front so a
  -- concurrent approval (or edit) for the SAME patient serializes instead of
  -- interleaving with this one.
  SELECT EXISTS (SELECT 1 FROM public.patients WHERE id = p_patient_id FOR UPDATE) INTO v_patient_exists;
  IF NOT v_patient_exists THEN
    RAISE EXCEPTION 'patient_not_found: %', p_patient_id USING ERRCODE = 'P0020';
  END IF;

  PERFORM 1 FROM public.visit_records WHERE patient_id = p_patient_id FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM public.visit_records WHERE patient_id = p_patient_id AND auth_period = p_target_period
  ) INTO v_target_exists;
  IF NOT v_target_exists THEN
    RAISE EXCEPTION 'auth_period_not_found: %', p_target_period USING ERRCODE = 'P0034';
  END IF;

  SELECT jsonb_build_object('auth_date', auth_date, 'auth_valid_until', auth_valid_until, 'insurance', insurance)
    INTO v_patient_before FROM public.patients WHERE id = p_patient_id;

  UPDATE public.visit_records
  SET auth_status = 'approved', updated_by = p_actor_id, updated_by_type = p_actor_type
  WHERE patient_id = p_patient_id AND auth_period = p_target_period;

  IF p_auth_date IS NOT NULL
     OR (p_new_insurance IS NOT NULL AND length(btrim(p_new_insurance)) > 0)
     OR p_auth_valid_until_provided
  THEN
    UPDATE public.patients SET
      auth_date = COALESCE(p_auth_date, auth_date),
      insurance = CASE
        WHEN p_new_insurance IS NOT NULL AND length(btrim(p_new_insurance)) > 0 THEN btrim(p_new_insurance)
        ELSE insurance
      END,
      auth_valid_until = CASE WHEN p_auth_valid_until_provided THEN p_auth_valid_until ELSE auth_valid_until END,
      updated_by = p_actor_id,
      updated_by_type = p_actor_type
    WHERE id = p_patient_id;
  END IF;

  SELECT jsonb_build_object('auth_date', auth_date, 'auth_valid_until', auth_valid_until, 'insurance', insurance)
    INTO v_patient_after FROM public.patients WHERE id = p_patient_id;

  SELECT max(auth_period) INTO v_max_period FROM public.visit_records WHERE patient_id = p_patient_id;
  v_next_period := COALESCE(v_max_period, p_target_period) + 1;

  v_batch_insurance := NULLIF(btrim(COALESCE(p_new_insurance, '')), '');
  IF v_batch_insurance IS NULL THEN
    SELECT insurance INTO v_batch_insurance FROM public.patients WHERE id = p_patient_id;
  END IF;

  WITH inserted AS (
    INSERT INTO public.visit_records (
      patient_id, sessions_authorized, sessions_remaining, session_number,
      auth_period, date_of_service, new_auth, date_ash_submitted, auth_status,
      insurance_company, created_by, created_by_type, updated_by, updated_by_type
    )
    SELECT
      p_patient_id, p_sessions_authorized, p_sessions_authorized - (gs - 1), gs,
      v_next_period, NULL, NULL, NULL, 'none',
      v_batch_insurance, p_actor_id, p_actor_type, p_actor_id, p_actor_type
    FROM generate_series(1, p_sessions_authorized) AS gs
    RETURNING id
  )
  SELECT array_agg(id) INTO v_new_ids FROM inserted;

  INSERT INTO public.audit_logs (
    entity_type, entity_id, patient_id, actor_id, actor_type, actor_display,
    action, before_data, after_data
  ) VALUES (
    'visit_record', p_patient_id, p_patient_id, p_actor_id, p_actor_type, p_actor_display,
    'AUTHORIZATION_APPROVED',
    jsonb_build_object('auth_period', p_target_period, 'patient', v_patient_before),
    jsonb_build_object('new_auth_period', v_next_period, 'sessions_authorized', p_sessions_authorized, 'new_visit_ids', to_jsonb(v_new_ids), 'patient', v_patient_after)
  );

  RETURN QUERY SELECT unnest(v_new_ids);
END;
$$;

REVOKE ALL ON FUNCTION public.approve_authorization_with_audit(uuid, integer, integer, date, text, boolean, bigint, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_authorization_with_audit(uuid, integer, integer, date, text, boolean, bigint, uuid, text, text) TO service_role;

COMMIT;
