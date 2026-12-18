// @vitest-environment jsdom
/**
 * Patient detail "Current Authorization" strip: shows the saved
 * Authorization Date and Authorization Valid Until exactly as stored
 * (UTC-midnight calendar dates, no timezone shift), "Not set" when empty,
 * and the new value after a save re-renders it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { CurrentAuthorizationDates } from './CurrentAuthorizationDates';

afterEach(cleanup);

// How the app stores the dates: auth_valid_until = Date.parse('YYYY-MM-DDT00:00:00Z'),
// authDate = new Date('YYYY-MM-DDT00:00:00Z') (server/db.ts).
const ms = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getTime();
const day = (ymd: string) => new Date(`${ymd}T00:00:00Z`);

describe('CurrentAuthorizationDates', () => {
  it('shows both saved dates as the exact calendar dates', () => {
    render(<CurrentAuthorizationDates authDate={day('2026-01-01')} authValidUntil={ms('2026-12-31')} />);
    expect(screen.getByTestId('current-auth-date').textContent).toBe('Jan 1, 2026');
    expect(screen.getByTestId('current-auth-valid-until').textContent).toBe('Dec 31, 2026');
    expect(screen.getByText('Authorization Valid Until')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Current authorization' })).toBeTruthy();
  });

  it('shows "Not set" when no date is recorded', () => {
    render(<CurrentAuthorizationDates authDate={null} authValidUntil={null} />);
    expect(screen.getByTestId('current-auth-date').textContent).toBe('Not set');
    expect(screen.getByTestId('current-auth-valid-until').textContent).toBe('Not set');
  });

  it('accepts the serialized forms a reload returns (ISO string, number)', () => {
    render(<CurrentAuthorizationDates authDate="2026-03-01T00:00:00.000Z" authValidUntil={ms('2026-02-28')} />);
    expect(screen.getByTestId('current-auth-date').textContent).toBe('Mar 1, 2026');
    expect(screen.getByTestId('current-auth-valid-until').textContent).toBe('Feb 28, 2026');
  });

  it('updates after an edit and after a clear', () => {
    const { rerender } = render(<CurrentAuthorizationDates authDate={null} authValidUntil={ms('2026-06-30')} />);
    expect(screen.getByTestId('current-auth-valid-until').textContent).toBe('Jun 30, 2026');
    rerender(<CurrentAuthorizationDates authDate={null} authValidUntil={ms('2026-07-15')} />);
    expect(screen.getByTestId('current-auth-valid-until').textContent).toBe('Jul 15, 2026');
    rerender(<CurrentAuthorizationDates authDate={null} authValidUntil={null} />);
    expect(screen.getByTestId('current-auth-valid-until').textContent).toBe('Not set');
  });
});
