import { useId, useMemo } from 'react';
import { Area, AreaChart, CartesianGrid, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { CollectingBadge, DeltaBadge } from './DeltaBadge';
import { SegmentedToggle } from './SegmentedToggle';
import {
  METRIC_OPTIONS, RANGE_OPTIONS, addDaysIso, buildChartModel, chartSummary, formatAxisDate, formatLongDate,
  formatSigned, tooltipText, type ChartMetric, type DashboardMetricsData, type DashboardRangeKey, type TrendDelta,
} from '@/lib/dashboardMetricsView';

/** Recharts tooltip body: "Tue, Dec 9 · Active patients 441". Exported for tests. */
export function ChartTooltipCard({ active, payload, metric }: {
  active?: boolean;
  payload?: Array<{ payload?: { date: string; value: number | null } }>;
  metric: ChartMetric;
}) {
  const row = payload?.[0]?.payload;
  if (!active || !row || row.value === null) return null;
  const [day, rest] = tooltipText(row.date, metric, row.value).split(' · ');
  return (
    <div data-testid="chart-tooltip" className="rounded-xl border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
      <div className="text-muted-foreground">{day}</div>
      <div className="font-semibold">{rest}</div>
    </div>
  );
}

function changeFor(data: DashboardMetricsData, metric: ChartMetric): { delta: TrendDelta | null; caption: string } {
  if (metric === 'new') {
    const w = data.new_patients_week;
    return { delta: w, caption: 'vs previous 7 days' };
  }
  const k = metric === 'active' ? data.kpis.active_patients : data.kpis.completed_patients;
  return { delta: k && k.delta_abs !== null ? k : null, caption: 'vs 7 days ago' };
}

export function MetricChartCard({
  data,
  metric,
  range,
  onMetricChange,
  onRangeChange,
  isLoading,
  isFetching = false,
  isError,
  onRetry,
}: {
  data: DashboardMetricsData | undefined;
  metric: ChartMetric;
  range: DashboardRangeKey;
  onMetricChange: (m: ChartMetric) => void;
  onRangeChange: (r: DashboardRangeKey) => void;
  isLoading: boolean;
  isFetching?: boolean;
  isError: boolean;
  onRetry: () => void;
}) {
  const summaryId = useId();
  const gradientId = `chart-fill-${useId().replace(/:/g, '')}`;
  const model = useMemo(() => (data ? buildChartModel(data, metric) : null), [data, metric]);
  const metricLabel = METRIC_OPTIONS.find(m => m.value === metric)!.series;

  let headline: { value: string; caption: string } | null = null;
  if (data && model) {
    headline = metric === 'new'
      ? { value: data.new_patients_week.last_7_days.toLocaleString('en-US'), caption: 'new patients, last 7 days' }
      : { value: (model.latest?.value ?? 0).toLocaleString('en-US'), caption: `${metricLabel.toLowerCase()} today` };
  }
  const change = data ? changeFor(data, metric) : null;
  const shownRange = data?.range ?? range;

  return (
    <Card data-testid="metric-chart-card" className="gap-0 rounded-2xl border border-border bg-card p-4 shadow-none sm:p-5">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">Patients over time</h2>
          {isLoading ? (
            <Skeleton className="mt-2 h-8 w-24 bg-surface-2" />
          ) : headline ? (
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span data-testid="chart-headline-value" className="text-3xl font-semibold tabular-nums text-foreground">{headline.value}</span>
              <span className="text-xs text-muted-foreground">{headline.caption}</span>
              {change && (change.delta ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="chart-change">
                  <DeltaBadge delta={change.delta} />
                  {formatSigned(change.delta.delta_abs!)} {change.caption}
                </span>
              ) : (
                <CollectingBadge historyStartsOn={data!.series.history_starts_on} />
              ))}
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedToggle label="Chart metric" value={metric} options={METRIC_OPTIONS} onChange={onMetricChange} />
          <SegmentedToggle label="Chart range" value={range} options={RANGE_OPTIONS} onChange={onRangeChange} />
        </div>
      </div>

      <div className={cn('mt-4 transition-opacity', isFetching && !isLoading && 'opacity-60')} aria-busy={isFetching || undefined}>
        {isError && !data ? (
          <div className="flex h-[220px] flex-col items-center justify-center gap-2 rounded-xl bg-surface-2 text-sm text-muted-foreground sm:h-[280px]">
            Couldn't load the trend.
            <Button size="sm" variant="outline" onClick={onRetry}><RefreshCw className="w-3.5 h-3.5" />Retry</Button>
          </div>
        ) : isLoading || !model ? (
          <Skeleton data-testid="chart-skeleton" className="h-[220px] w-full rounded-xl bg-surface-2 sm:h-[280px]" />
        ) : model.points.length < 2 ? (
          <div data-testid="chart-single-point" className="flex h-[220px] flex-col items-center justify-center gap-1 rounded-xl bg-surface-2 text-center sm:h-[280px]">
            <span className="text-2xl font-semibold tabular-nums text-foreground">{(model.latest?.value ?? 0).toLocaleString('en-US')}</span>
            <span className="text-xs text-muted-foreground">Trend appears as daily history builds up</span>
          </div>
        ) : (
          <>
            <div data-testid="chart-plot" role="img" aria-describedby={summaryId} aria-label={`${metricLabel} chart`} className="h-[220px] w-full sm:h-[280px] xl:h-[320px]">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={model.rows} margin={{ top: 8, right: 8, bottom: 0, left: -12 }}>
                  <defs>
                    <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--chart-fill)" stopOpacity={1} />
                      <stop offset="100%" stopColor="var(--chart-fill)" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} stroke="var(--chart-grid)" strokeDasharray="3 3" />
                  {model.noHistory && (
                    <ReferenceArea
                      x1={model.noHistory.from}
                      x2={addDaysIso(model.noHistory.to, 1)}
                      fill="var(--surface-2)"
                      fillOpacity={1}
                      ifOverflow="hidden"
                      label={{ value: 'No history', position: 'insideTop', fill: 'var(--muted-foreground)', fontSize: 11 }}
                    />
                  )}
                  <XAxis
                    dataKey="date"
                    tickFormatter={(d: string) => formatAxisDate(d, shownRange)}
                    tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }}
                    tickLine={false}
                    axisLine={false}
                    minTickGap={24}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={{ fill: 'var(--muted-foreground)', fontSize: 11 }}
                    tickLine={false}
                    axisLine={false}
                    width={44}
                  />
                  <Tooltip cursor={{ stroke: 'var(--chart-cursor)', strokeWidth: 1 }} content={<ChartTooltipCard metric={metric} />} />
                  <Area
                    type="monotone"
                    dataKey="value"
                    stroke="var(--chart-line)"
                    strokeWidth={2}
                    fill={`url(#${gradientId})`}
                    connectNulls={false}
                    isAnimationActive={false}
                    activeDot={{ r: 4, fill: 'var(--chart-line)', stroke: 'var(--card)', strokeWidth: 2 }}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
            {model.noHistory && (
              <p data-testid="chart-no-history" className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-sm bg-surface-2 ring-1 ring-border" />
                No history before {formatLongDate(addDaysIso(model.noHistory.to, 1))}
              </p>
            )}
          </>
        )}
        {model && (
          <p id={summaryId} data-testid="chart-summary" className="sr-only">{chartSummary(model, metric, shownRange)}</p>
        )}
      </div>
    </Card>
  );
}
