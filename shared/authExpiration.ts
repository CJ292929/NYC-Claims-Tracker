/** patients.auth_valid_until stores only the current authorization's calendar date. */
export function expirationForPeriod(current: number | null, period: number | null, latestPeriod: number | null): number | null {
  return period !== null && period === latestPeriod ? current : null;
}
