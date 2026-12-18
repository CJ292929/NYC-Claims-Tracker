import { describe, expect, it } from 'vitest';
import { expirationForPeriod } from './authExpiration';

describe('current authorization expiration', () => {
  const saved = Date.UTC(2027, 0, 15);
  it('shows the saved date on the latest period and never assigns it to an older period', () => {
    expect(expirationForPeriod(saved, 2, 2)).toBe(saved);
    expect(expirationForPeriod(saved, 1, 2)).toBeNull();
    expect(expirationForPeriod(saved, null, null)).toBeNull();
    expect(expirationForPeriod(null, 2, 2)).toBeNull();
  });
});
