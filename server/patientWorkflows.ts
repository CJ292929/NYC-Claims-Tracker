import { randomUUID } from 'crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { router, normalProtectedProcedure } from './_core/trpc';
import { getActorContext } from './actorIdentity';
import { getInsurerCatalogEntryById, getPatientById, listClinicUsers } from './db';
import { insurerMatchValues, normalizeInsurerName } from '@shared/insuranceCatalog';

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = z.string().trim().max(5000);
const letterStatus = z.enum(['Not Started', 'Draft', 'Sent']);
const priorStatus = z.enum(['Not Started', 'Requested', 'Approved']);
const timeline = z.enum(['Before First Session', 'Within 24 Hours After First Session', 'Other']);

function fail(error: { message: string } | null, label: string) {
  if (error) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: `${label}: ${error.message}` });
}
async function validatePatient(patientId: string) {
  if (!await getPatientById(patientId)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Select an existing patient' });
}
async function validateInsurance(insuranceId: string) {
  const insurer = await getInsurerCatalogEntryById(insuranceId);
  if (!insurer?.isActive) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Select an active insurance company' });
  return insurer;
}
async function validateStaff(id: string | null) {
  if (!id) return;
  const users = await listClinicUsers();
  if (!users.some(u => u.id === id && u.status === 'active'))
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Select an active staff account' });
}

const letterInput = z.object({
  id: uuid.optional(), patientId: uuid, insuranceId: uuid,
  dateOfService: day, deadline: day, vaAssigned: uuid,
  status: letterStatus, loggedInFaxTracker: z.boolean(), remarks: text,
});
const priorInput = z.object({
  id: uuid.optional(), patientId: uuid, insuranceId: uuid,
  initialEvaluationDate: day, timeline, otherExplanation: text,
  status: priorStatus, vaAssigned: uuid, remarks: text,
}).refine(v => v.timeline !== 'Other' || !!v.otherExplanation, {
  path: ['otherExplanation'], message: 'Explain the Other timeline',
});

export const patientWorkflowsRouter = router({
  staffChoices: normalProtectedProcedure.query(async () =>
    (await listClinicUsers()).filter(u => u.status === 'active').map(u => ({ id: u.id, name: u.name || u.username }))),

  periodRemarks: normalProtectedProcedure.input(z.object({ patientId: uuid })).query(async ({ input }) => {
    const { supabase } = await import('./supabase');
    const { data, error } = await supabase.from('authorization_period_notes').select('auth_period,other_remarks').eq('patient_id', input.patientId);
    fail(error, 'Load period remarks');
    return (data ?? []) as { auth_period: number; other_remarks: string }[];
  }),
  savePeriodRemarks: normalProtectedProcedure.input(z.object({ patientId: uuid, period: z.number().int().positive(), remarks: text }))
    .mutation(async ({ input }) => {
      const { supabase } = await import('./supabase');
      let periodQuery = supabase.from('visit_records').select('id').eq('patient_id', input.patientId);
      periodQuery = input.period === 1 ? periodQuery.or('auth_period.eq.1,auth_period.is.null') : periodQuery.eq('auth_period', input.period);
      const { data: period, error: lookupError } = await periodQuery.limit(1);
      fail(lookupError, 'Find authorization period');
      if (!period?.length) throw new TRPCError({ code: 'NOT_FOUND', message: 'Authorization period not found' });
      const { error } = await supabase.from('authorization_period_notes').upsert({ patient_id: input.patientId, auth_period: input.period, other_remarks: input.remarks, updated_at: new Date().toISOString() });
      fail(error, 'Save period remarks');
      return { success: true };
    }),

  letters: normalProtectedProcedure.input(z.object({ insuranceId: uuid.optional(), createdDate: day.optional() }))
    .query(async ({ input }) => {
      const { supabase } = await import('./supabase');
      let q = supabase.from('medical_necessity_letters').select('*, patients(name), insurer_catalog(name), clinic_users(name,username)').order('created_at', { ascending: false });
      if (input.insuranceId) q = q.eq('insurance_id', input.insuranceId);
      if (input.createdDate) {
        const nextDay = new Date(Date.parse(`${input.createdDate}T00:00:00Z`) + 86_400_000).toISOString();
        q = q.gte('created_at', `${input.createdDate}T00:00:00Z`).lt('created_at', nextDay);
      }
      const { data, error } = await q;
      fail(error, 'Load letters');
      return data ?? [];
    }),
  saveLetter: normalProtectedProcedure.input(letterInput).mutation(async ({ input, ctx }) => {
    const { supabase } = await import('./supabase');
    await Promise.all([validatePatient(input.patientId), validateInsurance(input.insuranceId), validateStaff(input.vaAssigned)]);
    const actor = getActorContext(ctx.user).actorDisplay;
    const now = new Date().toISOString();
    const payload = { patient_id: input.patientId, insurance_id: input.insuranceId, date_of_service: input.dateOfService,
      deadline: input.deadline, va_assigned: input.vaAssigned, status: input.status,
      logged_in_fax_tracker: input.loggedInFaxTracker, remarks: input.remarks, last_updated_by: actor, updated_at: now };
    if (input.id) {
      const { data: existing, error: readError } = await supabase.from('medical_necessity_letters').select('status').eq('id', input.id).maybeSingle();
      fail(readError, 'Find letter');
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND', message: 'Letter not found' });
      const { error } = await supabase.from('medical_necessity_letters').update({ ...payload,
        ...(existing.status !== input.status ? { status_updated_at: now } : {}) }).eq('id', input.id);
      fail(error, 'Update letter');
      return { id: input.id };
    }
    const { data, error } = await supabase.from('medical_necessity_letters').insert({ ...payload, created_by: actor, status_updated_at: now }).select('id').single();
    fail(error, 'Create letter');
    return { id: data!.id as string };
  }),
  uploadLetterAttachment: normalProtectedProcedure.input(z.object({ id: uuid, name: z.string().min(1).max(255), contentType: z.enum(['application/pdf', 'image/png', 'image/jpeg']), base64: z.string().max(14_000_000) }))
    .mutation(async ({ input }) => {
      const { supabase } = await import('./supabase');
      const { data: record, error: readError } = await supabase.from('medical_necessity_letters').select('id,attachment_path').eq('id', input.id).maybeSingle();
      fail(readError, 'Find letter');
      if (!record) throw new TRPCError({ code: 'NOT_FOUND', message: 'Letter not found' });
      const bytes = Buffer.from(input.base64, 'base64');
      if (bytes.length > 10_485_760) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Attachment must be 10 MB or less' });
      const path = `${input.id}/${randomUUID()}`;
      const { error: uploadError } = await supabase.storage.from('medical-necessity-private').upload(path, bytes, { contentType: input.contentType, upsert: false });
      fail(uploadError, 'Upload attachment');
      const { error } = await supabase.from('medical_necessity_letters').update({ attachment_path: path, attachment_name: input.name }).eq('id', input.id);
      if (error) { await supabase.storage.from('medical-necessity-private').remove([path]); fail(error, 'Save attachment'); }
      if (record.attachment_path) await supabase.storage.from('medical-necessity-private').remove([record.attachment_path]);
      return { success: true };
    }),
  letterAttachment: normalProtectedProcedure.input(z.object({ id: uuid })).query(async ({ input }) => {
    const { supabase } = await import('./supabase');
    const { data: record, error } = await supabase.from('medical_necessity_letters').select('attachment_path').eq('id', input.id).maybeSingle();
    fail(error, 'Find letter');
    if (!record?.attachment_path) throw new TRPCError({ code: 'NOT_FOUND', message: 'Attachment not found' });
    const { data, error: signError } = await supabase.storage.from('medical-necessity-private').createSignedUrl(record.attachment_path, 60);
    fail(signError, 'Open attachment');
    return { url: data!.signedUrl };
  }),

  tracking: normalProtectedProcedure.input(z.object({ insuranceId: uuid })).query(async ({ input, ctx }) => {
    const { supabase } = await import('./supabase');
    const va = ctx.user.clinicUser?.clinicUserId;
    if (!va) throw new TRPCError({ code: 'FORBIDDEN', message: 'A staff account is required for a personal tracking list' });
    const { data, error } = await supabase.from('patient_tracking').select('*,patients(name)').eq('va_id', va).eq('insurance_id', input.insuranceId).order('priority').order('id');
    fail(error, 'Load tracking list');
    const rows = data ?? [];
    const ids = rows.map(r => r.patient_id);
    if (!ids.length) return [];
    const { data: visits, error: visitError } = await supabase.rpc('patient_tracking_latest_visits', { p_patient_ids: ids });
    fail(visitError, 'Load latest visits');
    const latest = new Map<string, string>();
    for (const v of visits ?? []) latest.set(v.patient_id, v.latest_visit_date);
    return rows.map(r => ({ ...r, latest_visit_date: latest.get(r.patient_id) ?? null }));
  }),
  addTracking: normalProtectedProcedure.input(z.object({ insuranceId: uuid, patientId: uuid })).mutation(async ({ input, ctx }) => {
    const { supabase } = await import('./supabase');
    const va = ctx.user.clinicUser?.clinicUserId;
    if (!va) throw new TRPCError({ code: 'FORBIDDEN', message: 'A staff account is required' });
    const [patient, insurer] = await Promise.all([getPatientById(input.patientId), validateInsurance(input.insuranceId)]);
    if (!patient) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Select an existing patient' });
    if (!insurerMatchValues(insurer).some(name => normalizeInsurerName(name) === normalizeInsurerName(patient.insurance)))
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Patient is not assigned to the selected insurance company' });
    const { data: rows, error: readError } = await supabase.from('patient_tracking').select('priority').eq('va_id', va).eq('insurance_id', input.insuranceId).order('priority', { ascending: false }).limit(1);
    fail(readError, 'Load tracking list');
    const { error } = await supabase.from('patient_tracking').insert({ va_id: va, insurance_id: input.insuranceId, patient_id: input.patientId, priority: (rows?.[0]?.priority ?? 0) + 1 });
    if (error?.code === '23505') throw new TRPCError({ code: 'CONFLICT', message: 'Patient is already in this list' });
    fail(error, 'Add patient');
    return { success: true };
  }),
  updateTracking: normalProtectedProcedure.input(z.object({ id: uuid, remarks: text.optional(), markChecked: z.boolean().optional() })).mutation(async ({ input, ctx }) => {
    const { supabase } = await import('./supabase');
    const va = ctx.user.clinicUser?.clinicUserId;
    if (!va) throw new TRPCError({ code: 'FORBIDDEN', message: 'A staff account is required' });
    const { data, error } = await supabase.from('patient_tracking').update({ ...(input.remarks !== undefined ? { remarks: input.remarks } : {}), ...(input.markChecked ? { last_checked_at: new Date().toISOString() } : {}) }).eq('id', input.id).eq('va_id', va).select('id');
    fail(error, 'Update tracking row');
    if (!data?.length) throw new TRPCError({ code: 'NOT_FOUND', message: 'Tracking row not found' });
    return { success: true };
  }),
  reorderTracking: normalProtectedProcedure.input(z.object({ insuranceId: uuid, ids: z.array(uuid) })).mutation(async ({ input, ctx }) => {
    const { supabase } = await import('./supabase');
    const va = ctx.user.clinicUser?.clinicUserId;
    if (!va) throw new TRPCError({ code: 'FORBIDDEN', message: 'A staff account is required' });
    const { error } = await supabase.rpc('reorder_patient_tracking', { p_va_id: va, p_insurance_id: input.insuranceId, p_ids: input.ids });
    if (error) throw new TRPCError({ code: 'CONFLICT', message: 'Tracking list changed. Reload and retry.' });
    return { success: true };
  }),

  priorAuthorizations: normalProtectedProcedure.query(async () => {
    const { supabase } = await import('./supabase');
    const { data, error } = await supabase.from('prior_authorization_tracking').select('*,patients(name),insurer_catalog(name),clinic_users(name,username)').order('created_at', { ascending: false });
    fail(error, 'Load prior authorizations');
    return data ?? [];
  }),
  savePriorAuthorization: normalProtectedProcedure.input(priorInput).mutation(async ({ input, ctx }) => {
    const { supabase } = await import('./supabase');
    await Promise.all([validatePatient(input.patientId), validateInsurance(input.insuranceId), validateStaff(input.vaAssigned)]);
    const actor = getActorContext(ctx.user).actorDisplay;
    const payload = { patient_id: input.patientId, insurance_id: input.insuranceId,
      initial_evaluation_date: input.initialEvaluationDate, timeline: input.timeline,
      other_explanation: input.timeline === 'Other' ? input.otherExplanation : '', status: input.status,
      va_assigned: input.vaAssigned, remarks: input.remarks, last_updated_by: actor, updated_at: new Date().toISOString() };
    if (input.id) {
      const { data, error } = await supabase.from('prior_authorization_tracking').update(payload).eq('id', input.id).select('id');
      fail(error, 'Update prior authorization');
      if (!data?.length) throw new TRPCError({ code: 'NOT_FOUND', message: 'Prior authorization not found' });
      return { id: input.id };
    }
    const { data, error } = await supabase.from('prior_authorization_tracking').insert({ ...payload, created_by: actor }).select('id').single();
    fail(error, 'Create prior authorization');
    return { id: data!.id as string };
  }),
});
