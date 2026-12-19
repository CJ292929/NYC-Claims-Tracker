import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrpcContext } from './_core/context';
import type { AuthenticatedUser } from './_core/sdk';

const h = vi.hoisted(() => ({
  upsert: vi.fn(), insert: vi.fn(), update: vi.fn(), rpc: vi.fn(), from: vi.fn(), sign: vi.fn(), storageFrom: vi.fn(),
  filterEq: vi.fn(), filterGte: vi.fn(), filterLt: vi.fn(),
  getPatientById: vi.fn(), getInsurerCatalogEntryById: vi.fn(), listClinicUsers: vi.fn(),
}));
vi.mock('./supabase', () => ({ supabase: { from: h.from, rpc: h.rpc, storage: { from: h.storageFrom } } }));
vi.mock('./db', () => ({
  getPatientById: h.getPatientById, getInsurerCatalogEntryById: h.getInsurerCatalogEntryById, listClinicUsers: h.listClinicUsers,
}));
import { patientWorkflowsRouter } from './patientWorkflows';

const PATIENT = '11111111-1111-4111-8111-111111111111';
const INSURANCE = '22222222-2222-4222-8222-222222222222';
const STAFF = '33333333-3333-4333-8333-333333333333';
const ROW = '44444444-4444-4444-8444-444444444444';
const user = {
  id: 'owner-bridge', name: 'Synthetic Staff', role: 'user', clinicUser: {
    clinicUserId: STAFF, username: 'synthetic', name: 'Synthetic Staff', role: 'staff', mustChangePassword: false,
  },
} as AuthenticatedUser;
function caller(asUser: AuthenticatedUser | null = user) {
  return patientWorkflowsRouter.createCaller({ user: asUser, req: {} as TrpcContext['req'], res: {} as TrpcContext['res'] });
}
beforeEach(() => {
  vi.clearAllMocks();
  h.getPatientById.mockResolvedValue({ id: PATIENT, insurance: 'Synthetic Health' });
  h.getInsurerCatalogEntryById.mockResolvedValue({ id: INSURANCE, name: 'Synthetic Health', aliases: [], isActive: true });
  h.listClinicUsers.mockResolvedValue([{ id: STAFF, status: 'active' }]);
  h.rpc.mockResolvedValue({ error: null });
  h.sign.mockResolvedValue({ data: { signedUrl: 'https://synthetic.invalid/private' }, error: null });
  h.storageFrom.mockReturnValue({ createSignedUrl: h.sign });
  h.update.mockReturnValue({ eq: async () => ({ error: null }) });
  h.from.mockImplementation((table: string) => {
    if (table === 'medical_necessity_letters') {
      const q = {
        order: vi.fn(), eq: h.filterEq, gte: h.filterGte, lt: h.filterLt,
        maybeSingle: async () => ({ data: { status: 'Draft', attachment_path: 'synthetic/private.pdf' }, error: null }),
        then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
      };
      q.order.mockReturnValue(q); h.filterEq.mockReturnValue(q); h.filterGte.mockReturnValue(q); h.filterLt.mockReturnValue(q);
      return { select: () => q, update: h.update };
    }
    if (table === 'authorization_period_notes') return { upsert: h.upsert.mockResolvedValue({ error: null }) };
    if (table === 'visit_records') {
      const q = { eq: () => q, or: () => q, limit: async () => ({ data: [{ id: ROW }], error: null }) };
      return { select: () => q };
    }
    if (table === 'prior_authorization_tracking') return { insert: h.insert.mockReturnValue({ select: () => ({ single: async () => ({ data: { id: ROW }, error: null }) }) }) };
    throw new Error(`Unexpected table ${table}`);
  });
});

describe('patient workflow boundaries', () => {
  it('saves each authorization period remarks under its own patient and period key, including clearing', async () => {
    await caller().savePeriodRemarks({ patientId: PATIENT, period: 1, remarks: 'First' });
    await caller().savePeriodRemarks({ patientId: PATIENT, period: 2, remarks: 'Second' });
    await caller().savePeriodRemarks({ patientId: PATIENT, period: 2, remarks: '' });
    expect(h.upsert.mock.calls.map(([row]) => [row.patient_id, row.auth_period, row.other_remarks])).toEqual([
      [PATIENT, 1, 'First'], [PATIENT, 2, 'Second'], [PATIENT, 2, ''],
    ]);
  });

  it('rejects Other without an explanation and derives prior authorization attribution from the session', async () => {
    const base = { patientId: PATIENT, insuranceId: INSURANCE, initialEvaluationDate: '2027-01-15',
      timeline: 'Other' as const, otherExplanation: '', status: 'Requested' as const, vaAssigned: STAFF, remarks: '' };
    await expect(caller().savePriorAuthorization(base)).rejects.toThrow();
    await caller().savePriorAuthorization({ ...base, otherExplanation: 'Payer requested pre-visit review' });
    expect(h.insert).toHaveBeenCalledWith(expect.objectContaining({
      patient_id: PATIENT, insurance_id: INSURANCE, status: 'Requested', va_assigned: STAFF,
      other_explanation: 'Payer requested pre-visit review', created_by: 'Synthetic Staff', last_updated_by: 'Synthetic Staff',
    }));
    expect(h.from).not.toHaveBeenCalledWith('patients');
  });

  it('reorders only the signed-in VA and selected insurance, and blocks signed-out callers', async () => {
    await caller().reorderTracking({ insuranceId: INSURANCE, ids: [ROW] });
    expect(h.rpc).toHaveBeenCalledWith('reorder_patient_tracking', { p_va_id: STAFF, p_insurance_id: INSURANCE, p_ids: [ROW] });
    await expect(caller(null).reorderTracking({ insuranceId: INSURANCE, ids: [ROW] })).rejects.toThrow();
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });

  it('rejects adding a patient to the wrong insurer before writing a tracking row', async () => {
    h.getPatientById.mockResolvedValue({ id: PATIENT, insurance: 'Another Insurer' });
    await expect(caller().addTracking({ insuranceId: INSURANCE, patientId: PATIENT })).rejects.toThrow('Patient is not assigned');
    expect(h.from).not.toHaveBeenCalledWith('patient_tracking');
  });

  it('filters letters by insurance and creation date independently and together', async () => {
    await caller().letters({ insuranceId: INSURANCE });
    expect(h.filterEq).toHaveBeenCalledWith('insurance_id', INSURANCE);
    expect(h.filterGte).not.toHaveBeenCalled();
    vi.clearAllMocks();
    await caller().letters({ createdDate: '2027-01-15' });
    expect(h.filterEq).not.toHaveBeenCalled();
    expect(h.filterGte).toHaveBeenCalledWith('created_at', '2027-01-15T00:00:00Z');
    vi.clearAllMocks();
    await caller().letters({ insuranceId: INSURANCE, createdDate: '2027-01-15' });
    expect(h.filterEq).toHaveBeenCalledWith('insurance_id', INSURANCE);
    expect(h.filterGte).toHaveBeenCalled();
    expect(h.filterLt).toHaveBeenCalled();
  });

  it('dates a status change on the server and gates private attachment links', async () => {
    await caller().saveLetter({ id: ROW, patientId: PATIENT, insuranceId: INSURANCE,
      dateOfService: '2027-01-15', deadline: '2027-01-30', vaAssigned: STAFF,
      status: 'Sent', loggedInFaxTracker: true, remarks: '' });
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'Sent', status_updated_at: expect.any(String), last_updated_by: 'Synthetic Staff',
    }));
    await expect(caller(null).letterAttachment({ id: ROW })).rejects.toThrow();
    expect(h.sign).not.toHaveBeenCalled();
    expect(await caller().letterAttachment({ id: ROW })).toEqual({ url: 'https://synthetic.invalid/private' });
    expect(h.sign).toHaveBeenCalledWith('synthetic/private.pdf', 60);
  });
});
