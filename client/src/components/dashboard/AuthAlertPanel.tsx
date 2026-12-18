import { useState } from 'react';
import { LIVE_DASHBOARD_QUERY } from '@/lib/liveRefresh';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  AlertCircle,
  Clock,
  BellRing,
  ShieldAlert,
  ShieldCheck,
  AlertTriangle,
  XCircle,
  CalendarX,
} from 'lucide-react';
import { trpc } from '@/lib/trpc';
import { formatCalendarDate } from '@/lib/date';
import { URGENCY_SORT_ORDER } from '@/lib/authorizationRecordFilters';
import { ApproveAuthorizationDialog, AuthorizationActionButtons, useMarkAuthorizationRequested, type ApproveTarget } from './AuthorizationActions';
import { HoldAuthorizationRequestDialog, HoldRequestButton, type HoldTarget } from './AuthorizationHold';
import { AuthAlertInsuranceFilter } from './AuthAlertInsuranceFilter';
import {
  actionableAuthorizationAlerts,
  authAlertInsuranceOptions,
  canonicalInsurerSelection,
  matchesInsurerSelection,
} from '@/lib/authAlertInsuranceFilter';

const URGENCY_CONFIG = {
  denied: {
    label: 'Authorization Denied',
    sublabel: 'Authorization requires attention',
    icon: <AlertCircle className="w-4 h-4" />,
    cardClass: 'border-l-4 border-destructive bg-delta-down-soft/50',
    badgeClass: 'bg-delta-down-soft text-delta-down',
    iconClass: 'text-delta-down',
  },
  // P4-P31: manually marked Expired — not Denied, not Sessions Exhausted.
  expired: {
    label: 'Authorization Expired',
    sublabel: 'Request a new authorization',
    icon: <CalendarX className="w-4 h-4" />,
    cardClass: 'border-l-4 border-muted-foreground bg-surface-2',
    badgeClass: 'bg-muted text-foreground',
    iconClass: 'text-muted-foreground',
  },
  exhausted: {
    label: 'Sessions Exhausted',
    sublabel: 'Request authorization ASAP',
    icon: <XCircle className="w-4 h-4" />,
    cardClass: 'border-l-4 border-destructive bg-delta-down-soft/50',
    badgeClass: 'bg-delta-down-soft text-delta-down',
    iconClass: 'text-delta-down',
  },
  critical: {
    label: 'Critical — 1-2 Sessions Left',
    sublabel: 'Request new authorization immediately',
    icon: <ShieldAlert className="w-4 h-4" />,
    cardClass: 'border-l-4 border-warning bg-warning-soft/50',
    badgeClass: 'bg-warning-soft text-warning',
    iconClass: 'text-warning',
  },
  warning: {
    label: 'Warning — 3 Sessions Left',
    sublabel: 'Request new authorization soon',
    icon: <AlertTriangle className="w-4 h-4" />,
    cardClass: 'border-l-4 border-warning bg-warning-soft/50',
    badgeClass: 'bg-warning-soft text-warning',
    iconClass: 'text-warning',
  },
  pending: {
    label: 'Authorization Pending',
    sublabel: 'Follow up with insurance',
    icon: <Clock className="w-4 h-4" />,
    cardClass: 'border-l-4 border-brand-text/50 bg-surface-2',
    badgeClass: 'bg-surface-2 text-brand-text',
    iconClass: 'text-brand-text',
  },
  ok: {
    label: 'On Track',
    sublabel: '',
    icon: <ShieldCheck className="w-4 h-4" />,
    cardClass: 'border-l-4 border-delta-up bg-delta-up-soft/50',
    badgeClass: 'bg-delta-up-soft text-delta-up',
    iconClass: 'text-delta-up',
  },
};

export function AuthAlertPanel({
  onSelectPatient,
  insurance = '',
  onInsuranceChange,
}: {
  onSelectPatient: (id: string) => void;
  /** URL-held insurance selection ('' = All Insurances). */
  insurance?: string;
  /** Present = show the insurance selector; receives the new selection. */
  onInsuranceChange?: (insurance: string) => void;
}) {
  const { data: alerts = [], isLoading, error } = trpc.visits.authAlerts.useQuery(undefined, LIVE_DASHBOARD_QUERY);
  // Same shared catalog query the Dashboard uses (react-query dedupes it).
  const { data: insurerCatalog = [] } = trpc.insurance.list.useQuery(undefined, { enabled: !!onInsuranceChange });
  const { requestingId, markRequested } = useMarkAuthorizationRequested();
  const [approveDialogPatient, setApproveDialogPatient] = useState<ApproveTarget | null>(null);
  const [holdTarget, setHoldTarget] = useState<HoldTarget | null>(null);

  // Only actionable rows: needs attention, not on hold, not discharged (the
  // same classification the Authorization Attention count uses).
  const actionable = actionableAuthorizationAlerts(alerts);
  const selected = onInsuranceChange ? canonicalInsurerSelection(insurance, insurerCatalog) : '';
  const urgent = actionable
    .filter(a => matchesInsurerSelection(a.insurance, selected, insurerCatalog))
    .sort((a, b) => {
      return URGENCY_SORT_ORDER[a.urgency] - URGENCY_SORT_ORDER[b.urgency];
    });
  const filtered = selected !== '';

  return (
    <Card className="border-border shadow-sm rounded-xl flex flex-col py-0 gap-0 overflow-hidden">
      <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border px-4 py-3 shrink-0 [.border-b]:pb-3">
        <CardTitle className="flex items-center gap-2 text-sm font-semibold text-brand-text">
          <BellRing className="w-4 h-4 text-gold-text" />
          Authorization Alerts
        </CardTitle>
        {urgent.length > 0 && (
          <Badge
            variant="destructive"
            className="rounded-full min-w-5 h-5 px-1.5 justify-center"
            aria-label={filtered ? `${urgent.length} alerts for ${selected}` : `${urgent.length} alerts`}
          >
            {urgent.length}
          </Badge>
        )}
      </CardHeader>
      {onInsuranceChange && (
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 border-b border-border px-4 py-2 shrink-0">
          <AuthAlertInsuranceFilter
            options={authAlertInsuranceOptions(alerts, insurerCatalog, selected)}
            selected={selected}
            totalCount={actionable.length}
            onSelect={onInsuranceChange}
          />
          {/* Filtered count is labelled apart from the global (all insurances) total. */}
          <p role="status" className="text-xs text-muted-foreground">
            {filtered
              ? `Showing ${urgent.length} of ${actionable.length} alerts (filtered: ${selected})`
              : `${actionable.length} alerts, all insurances`}
          </p>
        </div>
      )}
      <CardContent className="p-0 overflow-y-auto max-h-[440px]" data-testid="auth-alert-list">
        {error ? (
          <div className="flex items-start gap-2.5 p-4 text-sm">
            <AlertCircle className="w-4 h-4 text-delta-down shrink-0 mt-0.5" />
            <p className="text-delta-down">Could not load authorization alerts. Please refresh.</p>
          </div>
        ) : isLoading ? (
          <div className="p-3 space-y-2">
            {[1, 2].map(i => <div key={i} className="h-16 rounded-lg bg-surface-2 animate-pulse" />)}
          </div>
        ) : urgent.length === 0 && filtered ? (
          <div className="flex items-start gap-2.5 p-4 text-sm">
            <ShieldCheck className="w-4 h-4 text-muted-foreground shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="text-muted-foreground">No authorization alerts for {selected}.</p>
              <button type="button" className="text-xs underline text-brand-text" onClick={() => onInsuranceChange?.('')}>
                Show all insurances ({actionable.length})
              </button>
            </div>
          </div>
        ) : urgent.length === 0 ? (
          <div className="flex items-start gap-2.5 p-4 text-sm">
            <ShieldCheck className="w-4 h-4 text-delta-up shrink-0 mt-0.5" />
            <p className="text-delta-up">All patients are on track. No authorization requests needed.</p>
          </div>
        ) : (
          <div className="divide-y divide-border">
            {urgent.map(alert => {
              const cfg = URGENCY_CONFIG[alert.urgency];
              const isRequesting = requestingId === alert.patientId;
              const alreadyPending = alert.authStatus === 'pending';
              return (
                // P4-P49: one compact row — identity on the left; remaining
                // count and the same (smaller) action buttons on the right.
                <div key={alert.patientId} className={`${cfg.cardClass} flex flex-wrap items-center gap-x-2 gap-y-1 pr-3`} data-testid="auth-alert-row">
                  <button onClick={() => onSelectPatient(alert.patientId)} className="flex-1 min-w-[9rem] text-left pl-3 py-1.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`shrink-0 ${cfg.iconClass}`}>{cfg.icon}</span>
                      <div className="min-w-0">
                        <p className="font-semibold text-sm leading-tight text-brand-text truncate">{alert.patientName}</p>
                        <div className="flex items-center gap-1.5 min-w-0 mt-0.5">
                          <span className="text-xs text-muted-foreground truncate">{alert.insurance}</span>
                          <span className={`shrink-0 px-1.5 py-px rounded text-[10px] font-semibold whitespace-nowrap ${cfg.badgeClass}`}>
                            {alert.authExpiryWarning ? 'Auth Expiring Soon' : cfg.label}
                          </span>
                        </div>
                        {alert.authExpiryWarning && alert.authValidUntil != null && (
                          <p className="text-xs mt-0.5">Authorization expiring on {formatCalendarDate(alert.authValidUntil, { month: 'long', day: 'numeric', year: 'numeric' })}.</p>
                        )}
                      </div>
                    </div>
                  </button>
                  <div className="ml-auto flex shrink-0 items-center gap-2 py-1.5">
                    {alert.periodExpired ? (
                      <span className="text-xs font-semibold leading-tight text-muted-foreground">
                        {alert.unusedExpiredSessions > 0 ? `${alert.unusedExpiredSessions} unused · expired` : 'Expired'}
                      </span>
                    ) : alert.sessionsRemaining !== null && (
                      <span className="text-xs font-semibold leading-tight text-muted-foreground">{alert.sessionsRemaining} left</span>
                    )}
                    <div className="flex items-center gap-1.5">
                      <AuthorizationActionButtons
                        className="flex gap-1.5"
                        buttonClassName="h-6 px-2 text-[11px]"
                        authPending={alreadyPending}
                        requesting={isRequesting}
                        onMarkRequested={() => markRequested(alert.patientId)}
                        onApprove={() => setApproveDialogPatient({ id: alert.patientId, name: alert.patientName, insurance: alert.insurance ?? '' })}
                      />
                      <HoldRequestButton
                        className="h-6 px-2 text-[11px]"
                        onClick={() => setHoldTarget({ patientId: alert.patientId, patientName: alert.patientName, authPeriod: alert.authPeriod })}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>

      <ApproveAuthorizationDialog target={approveDialogPatient} onClose={() => setApproveDialogPatient(null)} />
      <HoldAuthorizationRequestDialog target={holdTarget} onClose={() => setHoldTarget(null)} />
    </Card>
  );
}
