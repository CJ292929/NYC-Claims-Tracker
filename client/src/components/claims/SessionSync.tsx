/**
 * client/src/components/claims/SessionSync.tsx
 *
 * How claim service dates synced to the authorization tracker
 * (shared/periodCorrections.ts):
 *   linked     — the session already existed in the claim's period
 *   recorded   — the missing visit was recorded in the claim's period
 *   not_synced — left for staff, with the reason (ambiguous period, another
 *                period already has the date, full, after expiry, …)
 *
 * SessionSyncList renders results; SyncSessionsButton retries the sync for
 * one period's saved claims without re-uploading anything.
 */
import { useRef, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { createSingleFlightGuard } from '@/lib/concurrencyGuards';
import { trpc } from '@/lib/trpc';
import { summarizeSessionSync, type SessionSyncResult } from '@shared/periodCorrections';

const LABEL: Record<SessionSyncResult['status'], string> = { linked: 'Linked', recorded: 'Recorded', not_synced: 'Not synced' };
const TONE: Record<SessionSyncResult['status'], string> = {
  linked: 'bg-slate-100 text-slate-700',
  recorded: 'bg-emerald-50 text-emerald-800',
  not_synced: 'bg-amber-50 text-amber-800',
};

export function SessionSyncList({ results, className = '' }: { results: SessionSyncResult[]; className?: string }) {
  if (results.length === 0) return null;
  const s = summarizeSessionSync(results);
  const notSynced = results.filter(r => r.status === 'not_synced');
  return (
    <div className={`rounded-lg border border-slate-200 bg-white p-3 text-sm ${className}`} data-testid="session-sync-list">
      <p className="font-medium text-slate-700">
        Authorization tracker: {s.recorded} recorded · {s.linked} already linked · {s.notSynced} not synced
      </p>
      {notSynced.length > 0 && (
        <p className="mt-1 text-xs text-amber-800">
          Dates that didn&apos;t sync were not assigned to any period. Record them with Add Missing Session on the right period, then sync again.
        </p>
      )}
      <ul className="mt-2 space-y-1">
        {results.map(r => (
          <li key={`${r.authPeriod}|${r.dateOfService}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${TONE[r.status]}`}>{LABEL[r.status]}</span>
            <span className="font-medium tabular-nums">{r.dateOfService}</span>
            <span className="text-xs text-slate-500">Period {r.authPeriod}</span>
            <span className="basis-full text-xs text-slate-600 sm:basis-auto">{r.message}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Invalidates what a session sync can change. */
export function useRefreshAfterSessionSync() {
  const utils = trpc.useUtils();
  return (patientId: string) => {
    void utils.visits.listByPatient.invalidate({ patientId });
    void utils.visits.authAlerts.invalidate();
    void utils.visits.completedPatientIds.invalidate();
    void utils.visits.historyForPatient.invalidate({ patientId });
    void utils.visits.restoreOptions.invalidate({ patientId });
  };
}

/** Toast summary after a claim save; details stay in the dialog/list. */
export function toastSessionSync(results: SessionSyncResult[] | undefined) {
  if (!results || results.length === 0) return;
  const s = summarizeSessionSync(results);
  const notSynced = results.filter(r => r.status === 'not_synced');
  if (notSynced.length > 0) {
    toast.warning(`${notSynced.length} service date${notSynced.length === 1 ? '' : 's'} not synced to the tracker`, {
      description: notSynced.map(r => `${r.dateOfService}: ${r.message}`).join('\n'),
      duration: 15000,
    });
  } else if (s.recorded > 0) {
    toast.success(`${s.recorded} missing session${s.recorded === 1 ? '' : 's'} recorded in the authorization tracker`);
  }
}

export function SyncSessionsButton({ patientId, authPeriod }: { patientId: string; authPeriod: number }) {
  const refresh = useRefreshAfterSessionSync();
  const guard = useRef(createSingleFlightGuard());
  const [results, setResults] = useState<SessionSyncResult[] | null>(null);
  const sync = trpc.claims.syncSessions.useMutation({
    onSettled: () => guard.current.exit(),
    onSuccess: (out) => {
      setResults(out.results);
      refresh(patientId);
    },
    onError: (err) => toast.error(err.message || 'Could not sync sessions. Nothing was changed.'),
  });
  const run = () => {
    if (!guard.current.tryEnter()) return;
    sync.mutate({ patientId, authPeriod });
  };
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-9 gap-2 whitespace-nowrap"
        onClick={run}
        disabled={sync.isPending}
        title={`Link Period ${authPeriod}'s claim service dates to its sessions, recording clearly-eligible missing ones. Nothing is uploaded again.`}
      >
        {sync.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
        Sync Sessions
      </Button>
      <Dialog open={results !== null} onOpenChange={(next) => { if (!next) setResults(null); }}>
        <DialogContent className="bg-white sm:max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-brand-blue">Sessions synced: Period {authPeriod}</DialogTitle>
            <DialogDescription>
              Each service date on this period&apos;s saved claim lines, matched to the authorization tracker.
            </DialogDescription>
          </DialogHeader>
          {results && results.length === 0
            ? <p className="text-sm text-slate-600">No claim lines with a date of service in Period {authPeriod}.</p>
            : <SessionSyncList results={results ?? []} />}
        </DialogContent>
      </Dialog>
    </>
  );
}
