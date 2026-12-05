/**
 * shared/moveVisitClaims.ts
 *
 * P4-P41: which claim lines move with a visit in "Move to another period".
 *
 * claims.getByPatientAndPeriod returns raw claims_records rows (snake_case:
 * date_of_service, cpt_codes, charge_amount, ...). The Dashboard claims table
 * reads that shape, so the server function is left as is and every consumer
 * filters on date_of_service. The move RPC re-checks the set (P0070), so a
 * wrong filter here only ever refuses the move; it never damages data.
 */

/** Calendar date (YYYY-MM-DD) of a service-date value from either a Date or
 *  the ISO/date string PostgREST returns. */
export function serviceDate(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/** Claim lines in the server response that share the visit's service date. */
export function linkedClaimsForDate<T extends { date_of_service?: unknown }>(
  claims: readonly T[] | null | undefined,
  date: string,
): T[] {
  if (!date) return [];
  return (claims ?? []).filter(c => c.date_of_service != null && c.date_of_service !== "" && serviceDate(c.date_of_service) === date);
}
