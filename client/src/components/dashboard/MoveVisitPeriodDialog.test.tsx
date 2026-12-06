// @vitest-environment jsdom
/**
 * P4-P41: Move to another period must find the visit's claim lines in the
 * response claims.getByPatientAndPeriod really returns — raw claims_records
 * rows in snake_case (date_of_service, cpt_codes, ...) — and send every id.
 * Before the fix the dialog filtered on c.dateOfService, showed
 * "Linked claims (0)", sent claimIds [] and the RPC refused with P0070.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({
  claims: [] as any[],
  mutate: vi.fn(),
  error: null as null | { message: string },
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ invalidate: vi.fn() }),
    claims: { getByPatientAndPeriod: { useQuery: () => ({ data: h.claims, isFetching: false, isError: false }) } },
    visits: { moveToPeriod: { useMutation: () => ({ mutate: h.mutate, isPending: false, error: h.error, reset: vi.fn() }) } },
  },
}));

import { MoveVisitPeriodDialog } from './MoveVisitPeriodDialog';

const PATIENT = '00000000-0000-4000-8000-0000000000a1';
const VISIT = '00000000-0000-4000-8000-0000000000b1';

/** A claims_records row exactly as PostgREST returns it from select("*"). */
function claimRow(id: string, dateOfService: string, cpt: string, charge: string, reimb: string | null, paid: string | null) {
  return {
    id, patient_id: PATIENT, auth_period: 1, place_of_service: '12', date_of_service: dateOfService,
    visit_number: 1, cpt_codes: cpt, modifier: null, units_billed: 1, diagnosis_codes: 'M54.50',
    charge_amount: charge, insurance_billed: charge, claim_submitted_date: null, claim_status: 'submitted',
    insurance_reimbursement: reimb, payment_received: paid, payment_date: null,
    patient_amount_due: paid ? '20.00' : null, patient_amount_paid: null,
    created_at: '2026-04-05T15:00:00.000Z', updated_at: '2026-04-05T15:00:00.000Z',
  };
}

const visits = [
  { id: VISIT, authPeriod: 1, dateOfService: '2026-04-05' },
  { id: '00000000-0000-4000-8000-0000000000b2', authPeriod: 1, dateOfService: '2026-01-05' },
  { id: '00000000-0000-4000-8000-0000000000b3', authPeriod: 3, dateOfService: null },
];

function openAndChoose() {
  render(<MoveVisitPeriodDialog patientId={PATIENT} period={1} visits={visits} />);
  fireEvent.click(screen.getByRole('button', { name: 'Move to another period' }));
  fireEvent.change(screen.getByLabelText('Date of Service to move'), { target: { value: VISIT } });
  fireEvent.change(screen.getByLabelText('Destination period'), { target: { value: '3' } });
}

afterEach(() => { cleanup(); h.mutate.mockReset(); h.error = null; });

describe('MoveVisitPeriodDialog linked claims (real snake_case server rows)', () => {
  it('shows "Linked claims (3)" for a visit with 3 claim lines and sends all 3 ids', () => {
    h.claims = [
      claimRow('00000000-0000-4000-8000-0000000000c1', '2026-04-05', '97110', '100.00', '80.00', '80.00'),
      claimRow('00000000-0000-4000-8000-0000000000c2', '2026-04-05', '97140', '50.00', null, null),
      claimRow('00000000-0000-4000-8000-0000000000c3', '2026-04-05', '97530', '60.00', null, null),
      claimRow('00000000-0000-4000-8000-0000000000c4', '2026-01-05', '97110', '25.00', null, null),
    ];
    openAndChoose();
    expect(screen.getByText('Linked claims (3)')).toBeTruthy();
    expect(screen.getByText(/97110 · Claim 00000000-0000-4000-8000-0000000000c1/)).toBeTruthy();
    expect(screen.getByText(/Charge: 100.00 · Posted reimbursement: 80.00 · Payment: 80.00/)).toBeTruthy();
    expect(screen.queryByText(/Claim 00000000-0000-4000-8000-0000000000c4/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm move' }));
    expect(h.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutate.mock.calls[0][0]).toEqual({
      patientId: PATIENT, visitId: VISIT, sourcePeriod: 1, destinationPeriod: 3, dateOfService: '2026-04-05',
      claimIds: [
        '00000000-0000-4000-8000-0000000000c1',
        '00000000-0000-4000-8000-0000000000c2',
        '00000000-0000-4000-8000-0000000000c3',
      ],
    });
  });

  it('sends an empty list only when the date really has no claim lines', () => {
    h.claims = [claimRow('00000000-0000-4000-8000-0000000000c4', '2026-01-05', '97110', '25.00', null, null)];
    openAndChoose();
    expect(screen.getByText('Linked claims (0)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm move' }));
    expect(h.mutate.mock.calls[0][0].claimIds).toEqual([]);
  });
});

// P4-P45: move a visit together with every later visit in its period.
describe('MoveVisitPeriodDialog tail move (P4-P45)', () => {
  const id = (n: number) => `00000000-0000-4000-8000-0000000000${n}`;
  const p3 = [
    { id: id(11), authPeriod: 3, dateOfService: '2026-05-19' },
    { id: id(12), authPeriod: 3, dateOfService: '2026-05-26' },
    { id: id(13), authPeriod: 3, dateOfService: '2026-06-02T00:00:00.000Z' },
    { id: id(14), authPeriod: 3, dateOfService: '2026-06-03' },
    { id: id(15), authPeriod: 4, dateOfService: null },
  ];
  function open(visitId: string) {
    h.claims = [
      claimRow(id(21), '2026-05-26', '97110', '100.00', '80.00', '80.00'),
      claimRow(id(22), '2026-05-26', '97140', '50.00', null, null),
      claimRow(id(23), '2026-06-02', '97110', '100.00', '75.00', '75.00'),
      claimRow(id(24), '2026-05-19', '97110', '25.00', null, null),
    ];
    render(<MoveVisitPeriodDialog patientId={PATIENT} period={3} visits={p3} />);
    fireEvent.click(screen.getByRole('button', { name: 'Move to another period' }));
    fireEvent.change(screen.getByLabelText('Date of Service to move'), { target: { value: visitId } });
    fireEvent.change(screen.getByLabelText('Destination period'), { target: { value: '4' } });
  }

  it('offers no choice for the latest visit in the period', () => {
    open(id(14));
    expect(screen.queryByLabelText('Only this visit')).toBeNull();
    expect((screen.getByRole('button', { name: 'Confirm move' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('requires a choice when later visits exist, and lists every tail date with claim counts', () => {
    open(id(12));
    expect(screen.getByLabelText('Only this visit')).toBeTruthy();
    expect(screen.getByLabelText('This visit and all later visits (3)')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Confirm move' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('This visit and all later visits (3)'));
    const list = screen.getByTestId('tail-list').textContent;
    expect(list).toContain('2026-05-26 · 2 linked claims');
    expect(list).toContain('2026-06-02 · 1 linked claim');
    expect(list).toContain('2026-06-03 · 0 linked claims');
    expect(list).not.toContain('2026-05-19');
    expect(list).toContain('Total claim lines: 3');
  });

  it('sends the single-visit payload for "Only this visit"', () => {
    open(id(12));
    fireEvent.click(screen.getByLabelText('Only this visit'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm move' }));
    expect(h.mutate.mock.calls[0][0]).toEqual({
      patientId: PATIENT, visitId: id(12), sourcePeriod: 3, destinationPeriod: 4, dateOfService: '2026-05-26',
      claimIds: [id(21), id(22)],
    });
  });

  it('sends the tail payload once, even on a double click', () => {
    open(id(12));
    fireEvent.click(screen.getByLabelText('This visit and all later visits (3)'));
    const button = screen.getByRole('button', { name: 'Confirm move of 3 visits' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(h.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutate.mock.calls[0][0]).toEqual({
      patientId: PATIENT, visitId: id(12), sourcePeriod: 3, destinationPeriod: 4, dateOfService: '2026-05-26',
      claimIds: [id(21), id(22)], includeLater: true,
      laterVisits: [
        { visitId: id(13), dateOfService: '2026-06-02', claimIds: [id(23)] },
        { visitId: id(14), dateOfService: '2026-06-03', claimIds: [] },
      ],
    });
  });

  it('keeps the server refusal visible in the dialog', () => {
    h.error = { message: "Period 3 still has later visits (2026-06-02, 2026-06-03). Move those first, or use 'Move this and all later visits'." };
    open(id(12));
    expect(screen.getByRole('alert').textContent).toMatch(/still has later visits \(2026-06-02, 2026-06-03\)/);
  });
});
