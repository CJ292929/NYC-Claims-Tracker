// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, within } from '@testing-library/react';

const data = vi.hoisted(() => ({ alerts: [] as any[] }));
vi.mock('@/lib/trpc', () => ({
  trpc: { visits: { authAlerts: { useQuery: () => ({ data: data.alerts, isLoading: false, error: null }) } } },
}));

import { AuthorizationRecordsWorkspace } from './AuthorizationRecordsWorkspace';

const record = (patientId: string, authValidUntil: number | null) => ({
  patientId, patientName: patientId, insurance: 'Synthetic Insurance',
  sessionsAuthorized: 10, sessionsRemaining: 8, authStatus: 'approved',
  dateAshSubmitted: null, urgency: 'ok', authValidUntil,
  authPeriod: 2, latestAuthPeriod: 2, periodExpired: false,
  unusedExpiredSessions: 0, isActive: true, hold: null,
});

afterEach(cleanup);

describe('authorization records expiration column', () => {
  it('shows the saved full calendar date and Not set in both desktop and mobile views after a fresh query', () => {
    // The query result has the same serialized epoch-ms shape returned after save and reload.
    data.alerts = [record('Saved Date', Date.UTC(2027, 0, 15)), record('No Date', null)];
    const { container, unmount } = render(<AuthorizationRecordsWorkspace onViewVisits={() => {}} />);
    const mobile = container.querySelector('div[class*="lg:hidden"]') as HTMLElement;
    const desktop = container.querySelector('div[class*="hidden lg:block"]') as HTMLElement;
    expect(within(mobile).getAllByText('Authorization Expiration Date')).toHaveLength(2);
    expect(within(mobile).getByText('January 15, 2027')).toBeTruthy();
    expect(within(mobile).getByText('Not set')).toBeTruthy();
    expect(within(desktop).getAllByRole('columnheader', { name: 'Authorization Expiration Date' })).toHaveLength(1);
    expect(within(desktop).getByText('January 15, 2027')).toBeTruthy();
    expect(within(desktop).getByText('Not set')).toBeTruthy();

    unmount();
    data.alerts = [record('Saved Date', Date.UTC(2027, 1, 2))];
    const reloaded = render(<AuthorizationRecordsWorkspace onViewVisits={() => {}} />);
    expect(reloaded.getAllByText('February 2, 2027')).toHaveLength(2);
  });
});
