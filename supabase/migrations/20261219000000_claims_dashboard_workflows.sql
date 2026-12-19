-- Deploy before the application release. All tables are server-only (service role).
CREATE TABLE public.authorization_period_notes (
  patient_id uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  auth_period integer NOT NULL CHECK (auth_period > 0),
  other_remarks text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (patient_id, auth_period)
);

CREATE TABLE public.medical_necessity_letters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.patients(id),
  insurance_id uuid NOT NULL REFERENCES public.insurer_catalog(id),
  date_of_service date NOT NULL,
  deadline date NOT NULL,
  attachment_path text,
  attachment_name text,
  va_assigned uuid NOT NULL REFERENCES public.clinic_users(id),
  status text NOT NULL DEFAULT 'Not Started' CHECK (status IN ('Not Started', 'Draft', 'Sent')),
  status_updated_at timestamptz NOT NULL DEFAULT now(),
  logged_in_fax_tracker boolean NOT NULL DEFAULT false,
  created_by text NOT NULL,
  last_updated_by text NOT NULL,
  remarks text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON public.medical_necessity_letters (insurance_id, created_at DESC);

CREATE TABLE public.patient_tracking (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  va_id uuid NOT NULL REFERENCES public.clinic_users(id),
  insurance_id uuid NOT NULL REFERENCES public.insurer_catalog(id),
  patient_id uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  priority integer NOT NULL CHECK (priority > 0),
  last_checked_at timestamptz,
  remarks text NOT NULL DEFAULT '',
  UNIQUE (va_id, insurance_id, patient_id)
);
CREATE INDEX ON public.patient_tracking (va_id, insurance_id, priority);

CREATE TABLE public.prior_authorization_tracking (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES public.patients(id),
  insurance_id uuid NOT NULL REFERENCES public.insurer_catalog(id),
  initial_evaluation_date date NOT NULL,
  timeline text NOT NULL CHECK (timeline IN ('Before First Session', 'Within 24 Hours After First Session', 'Other')),
  other_explanation text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'Not Started' CHECK (status IN ('Not Started', 'Requested', 'Approved')),
  va_assigned uuid NOT NULL REFERENCES public.clinic_users(id),
  created_by text NOT NULL,
  last_updated_by text NOT NULL,
  remarks text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (timeline <> 'Other' OR length(trim(other_explanation)) > 0)
);

ALTER TABLE public.authorization_period_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.medical_necessity_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patient_tracking ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prior_authorization_tracking ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.authorization_period_notes, public.medical_necessity_letters, public.patient_tracking, public.prior_authorization_tracking FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.authorization_period_notes, public.medical_necessity_letters, public.patient_tracking, public.prior_authorization_tracking TO service_role;

DO $$ BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit)
    VALUES ('medical-necessity-private', 'medical-necessity-private', false, 10485760)
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

CREATE FUNCTION public.reorder_patient_tracking(p_va_id uuid, p_insurance_id uuid, p_ids uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_count integer;
BEGIN
  -- One SQL transaction validates the exact list and updates every position.
  SELECT count(*) INTO v_count FROM public.patient_tracking
  WHERE va_id = p_va_id AND insurance_id = p_insurance_id;
  IF v_count <> cardinality(p_ids)
    OR (SELECT count(DISTINCT id) FROM unnest(p_ids) id) <> v_count
    OR EXISTS (SELECT id FROM unnest(p_ids) id EXCEPT
               SELECT id FROM public.patient_tracking WHERE va_id = p_va_id AND insurance_id = p_insurance_id)
  THEN RAISE EXCEPTION 'Tracking list changed; reload and retry'; END IF;
  UPDATE public.patient_tracking t SET priority = x.ordinality
  FROM unnest(p_ids) WITH ORDINALITY AS x(id, ordinality)
  WHERE t.id = x.id AND t.va_id = p_va_id AND t.insurance_id = p_insurance_id;
END $$;
REVOKE ALL ON FUNCTION public.reorder_patient_tracking(uuid, uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reorder_patient_tracking(uuid, uuid, uuid[]) TO service_role;

CREATE FUNCTION public.patient_tracking_latest_visits(p_patient_ids uuid[])
RETURNS TABLE(patient_id uuid, latest_visit_date date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT vr.patient_id, max(vr.date_of_service)
  FROM public.visit_records vr
  WHERE vr.patient_id = ANY(p_patient_ids) AND vr.date_of_service IS NOT NULL
  GROUP BY vr.patient_id
$$;
REVOKE ALL ON FUNCTION public.patient_tracking_latest_visits(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.patient_tracking_latest_visits(uuid[]) TO service_role;

CREATE FUNCTION public.delete_empty_authorization_period_note()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.visit_records WHERE patient_id = OLD.patient_id AND COALESCE(auth_period, 1) = COALESCE(OLD.auth_period, 1)) THEN
    DELETE FROM public.authorization_period_notes WHERE patient_id = OLD.patient_id AND auth_period = COALESCE(OLD.auth_period, 1);
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER authorization_period_note_cleanup AFTER DELETE ON public.visit_records
FOR EACH ROW EXECUTE FUNCTION public.delete_empty_authorization_period_note();
