import { useEffect, useState, type ReactNode } from 'react';
import { keepPreviousData, useQueryClient } from '@tanstack/react-query';
import { LIVE_DASHBOARD_QUERY } from '@/lib/liveRefresh';
import { AlertCircle, AlertTriangle, CheckCircle2, PauseCircle, RefreshCw, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { trpc } from '@/lib/trpc';
import type { ChartMetric, DashboardMetricsData, DashboardRangeKey } from '@/lib/dashboardMetricsView';
import { MetricCard, type MetricTrend } from './MetricCard';
import { MetricChartCard } from './MetricChartCard';

type KpiKey = keyof DashboardMetricsData['kpis'];

interface KpiDef {
  key: KpiKey;
  icon: ReactNode;
  label: string;
  sub: string;
  tone: 'navy' | 'gold' | 'destructive';
  href: string;
  claimsOnly?: boolean;
}

/** Same 5 cards, order, links and Staff rule as P4-P49 (Claims Follow-Up is Admin/Owner only). */
export const KPI_DEFS: KpiDef[] = [
  { key: 'active_patients', icon: <Users className="w-4 h-4" />, label: 'Active Patients', sub: 'Currently active, all insurances', tone: 'navy', href: '/patients/records?scope=all' },
  { key: 'auth_attention', icon: <AlertTriangle className="w-4 h-4" />, label: 'Authorization Attention', sub: 'Needs action, all insurances', tone: 'destructive', href: '/authorizations/attention' },
  { key: 'on_hold', icon: <PauseCircle className="w-4 h-4" />, label: 'Pending Authorization Request', sub: 'On hold — request deferred', tone: 'gold', href: '/authorizations/on-hold' },
  { key: 'claims_follow_up', icon: <AlertCircle className="w-4 h-4" />, label: 'Claims Follow-Up', sub: 'Unresolved, all insurances', tone: 'gold', href: '/claims/follow-up', claimsOnly: true },
  { key: 'completed_patients', icon: <CheckCircle2 className="w-4 h-4" />, label: 'Completed Patients', sub: 'Sessions exhausted', tone: 'gold', href: '/patients/records?scope=all&view=completed' },
];

/** Queries whose data used to drive the KPI cards. When one of them refetches
 *  after an edit (its data changed), dashboard.metrics refetches too, so the
 *  cards stay as live as before without touching any mutation handler. */
const KPI_SOURCE_PATHS = ['visits.authAlerts', 'patients.list', 'visits.completedPatientIds', 'claims.getFollowUpClaims'];

function useRefreshMetricsOnSourceChange() {
  const queryClient = useQueryClient();
  const utils = trpc.useUtils();
  useEffect(() => {
    return queryClient.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      const key = event.query.queryKey[0];
      const path = Array.isArray(key) ? key.join('.') : '';
      // dataUpdateCount > 1: a refetch, not the first load (avoids a double fetch on page load).
      if (KPI_SOURCE_PATHS.includes(path) && event.query.state.dataUpdateCount > 1) {
        void utils.dashboard.metrics.invalidate(undefined, undefined, { cancelRefetch: false });
      }
    });
  }, [queryClient, utils]);
}

/** P4-P54: KPI row + patient trend chart, both from dashboard.metrics only. */
export function DashboardOverview({ canAccessClaims }: { canAccessClaims: boolean }) {
  const [range, setRange] = useState<DashboardRangeKey>('30d');
  const [metric, setMetric] = useState<ChartMetric>('new'); // P4-P56: New has full real history
  // Input is the range only: the server decides whether claims_follow_up is returned.
  const query = trpc.dashboard.metrics.useQuery({ range }, { placeholderData: keepPreviousData, ...LIVE_DASHBOARD_QUERY });
  useRefreshMetricsOnSourceChange();
  const { data, isLoading, isError, isFetching, refetch } = query;
  const failed = isError && !data;

  const defs = KPI_DEFS.filter(d => !d.claimsOnly || canAccessClaims);
  const historyStartsOn = data?.series.history_starts_on ?? null;

  return (
    <>
      {failed && (
        <div role="alert" data-testid="dashboard-metrics-error" className="flex items-center gap-2 text-xs text-muted-foreground">
          <AlertCircle className="w-3.5 h-3.5 text-destructive" />
          Couldn't load dashboard numbers.
          <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => void refetch()}>
            <RefreshCw className="w-3 h-3" />Retry
          </Button>
        </div>
      )}
      {/* P4-P49B: 2 columns on mobile; an odd last (5th) card spans both below 640px. */}
      <div data-testid="dashboard-kpi-grid" className={`grid grid-cols-2 max-sm:[&>*:last-child:nth-child(odd)]:col-span-2 lg:grid-cols-3 ${canAccessClaims ? 'xl:grid-cols-5' : 'xl:grid-cols-4'} gap-3`}>
        {defs.map(def => {
          const kpi = data?.kpis[def.key];
          const trend: MetricTrend | undefined = !kpi
            ? undefined
            : kpi.delta_abs === null
              ? { kind: 'collecting', historyStartsOn }
              : { kind: 'delta', delta: kpi };
          return (
            <MetricCard
              key={def.key}
              icon={def.icon}
              label={def.label}
              value={kpi ? kpi.value : '—'}
              sub={def.sub}
              tone={def.tone}
              href={def.href}
              trend={trend}
              loading={isLoading}
            />
          );
        })}
      </div>
      <MetricChartCard
        data={data}
        metric={metric}
        range={range}
        onMetricChange={setMetric}
        onRangeChange={setRange}
        isLoading={isLoading}
        isFetching={isFetching}
        isError={failed}
        onRetry={() => void refetch()}
      />
    </>
  );
}
