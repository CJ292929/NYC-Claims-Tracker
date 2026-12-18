import { CalendarCheck } from 'lucide-react';
import { formatCalendarDate } from '@/lib/date';

/** "Not set" for a missing or unparseable date; otherwise the exact calendar
 *  date. Both values are UTC-midnight anchored (auth_date "YYYY-MM-DD",
 *  auth_valid_until epoch ms), so formatCalendarDate shows them without a
 *  local-timezone shift. */
function displayDate(value: Date | string | number | null | undefined): string {
  const text = formatCalendarDate(value);
  return text === '—' ? 'Not set' : text;
}

/** The patient's current authorization dates (patients.auth_date and
 *  patients.auth_valid_until). The app stores one Valid Until per patient, not
 *  per period, so it is shown once and labelled as the current authorization
 *  rather than repeated on older period cards. Display only: expiry alerts and
 *  the per-period "Mark Expired" control are unaffected. */
export function CurrentAuthorizationDates({
  authDate,
  authValidUntil,
}: {
  authDate: Date | string | null | undefined;
  authValidUntil: number | string | Date | null | undefined;
}) {
  return (
    <section
      aria-label="Current authorization"
      className="mb-6 rounded-xl border border-brand-cream-dark bg-white px-4 py-3 shadow-sm"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-8">
        <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          <CalendarCheck className="h-4 w-4 text-brand-gold" aria-hidden />
          Current Authorization
        </p>
        <dl className="grid grid-cols-2 gap-4 sm:flex sm:gap-8">
          <div>
            <dt className="text-xs text-muted-foreground">Authorization Date</dt>
            <dd className="font-semibold text-brand-blue" data-testid="current-auth-date">{displayDate(authDate)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Authorization Valid Until</dt>
            <dd className="font-semibold text-brand-blue" data-testid="current-auth-valid-until">{displayDate(authValidUntil)}</dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
