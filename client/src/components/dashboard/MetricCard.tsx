import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { CollectingBadge, DeltaBadge } from './DeltaBadge';
import { collectingTooltip, formatSigned, type TrendDelta } from '@/lib/dashboardMetricsView';

/** Icon tint only (P4-P54 minimal style: the number itself is plain foreground). */
const TONE_CLASS: Record<'navy' | 'gold' | 'destructive', string> = {
  navy: 'text-brand-text',
  gold: 'text-gold-text',
  destructive: 'text-destructive',
};

/** P4-P54: week-over-week change from dashboard.metrics, or "collecting" until a 7-day-old snapshot exists. */
export type MetricTrend =
  | { kind: 'delta'; delta: TrendDelta }
  | { kind: 'collecting'; historyStartsOn: string | null };

function trendSpeech(trend: MetricTrend | undefined): string {
  if (!trend) return '';
  if (trend.kind === 'collecting') return `, ${collectingTooltip(trend.historyStartsOn)}`;
  const { delta_abs, delta_pct, direction } = trend.delta;
  if (direction === null || delta_abs === null) return '';
  if (direction === 'flat') return ', no change vs last week';
  const pct = delta_pct !== null ? ` ${Math.abs(delta_pct)}%` : '';
  return `, ${direction}${pct} (${formatSigned(delta_abs)}) vs last week`;
}

export function MetricCard({
  icon,
  label,
  value,
  sub,
  tone = 'navy',
  href,
  trend,
  loading = false,
}: {
  icon?: ReactNode;
  label: string;
  value: ReactNode;
  sub?: string;
  tone?: 'navy' | 'gold' | 'destructive';
  /** When set, the whole card is a real link to its destination list
   *  (navigation only — clicking never changes any record). */
  href?: string;
  trend?: MetricTrend;
  loading?: boolean;
}) {
  const hasDelta = trend?.kind === 'delta' && trend.delta.delta_abs !== null;
  // Bottom line: "+9 vs last week" when a real delta exists, else the card's description.
  const line = hasDelta ? `${formatSigned(trend.delta.delta_abs!)} vs last week` : sub;
  const card = (
    <Card
      className={cn(
        'h-full gap-0 rounded-2xl border border-border bg-card py-0 shadow-none transition-colors',
        href && 'group-hover:border-brand-text/40',
      )}
    >
      {/* P4-P49: compact — label + badge, number, one short sub-line. */}
      <CardContent className="px-3.5 py-2.5" data-testid="metric-card-body">
        <div className="flex items-start justify-between gap-1.5 min-w-0">
          {/* P4-P49B: label wraps to 2 lines (3 below 640px) instead of truncating; row cards stay equal height (grid stretch + h-full). */}
          <div className="flex items-start gap-1.5 text-xs font-medium text-muted-foreground min-w-0">
            {icon && <span className={cn('shrink-0 mt-px', TONE_CLASS[tone])}>{icon}</span>}
            <span className="line-clamp-2 max-sm:line-clamp-3 leading-tight break-words" title={label} data-testid="metric-card-label">{label}</span>
          </div>
          {!loading && trend?.kind === 'delta' && <DeltaBadge delta={trend.delta} />}
          {!loading && trend?.kind === 'collecting' && <CollectingBadge historyStartsOn={trend.historyStartsOn} />}
        </div>
        {loading ? (
          <Skeleton data-testid="metric-card-skeleton" className="mt-1.5 h-6 w-14 bg-surface-2" />
        ) : (
          <div className="text-2xl font-semibold leading-tight mt-0.5 text-foreground tabular-nums" data-testid="metric-card-value">{value}</div>
        )}
        {line && <p className="text-[11px] leading-tight text-muted-foreground truncate" title={line} data-testid="metric-card-line">{line}</p>}
      </CardContent>
    </Card>
  );
  if (!href) return card;
  const spoken = typeof value === 'number' || typeof value === 'string' ? value : '';
  return (
    <Link
      href={href}
      aria-label={`${label}: ${spoken}${sub ? ` — ${sub}` : ''}${trendSpeech(trend)}. Open list`}
      className="group block h-full rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {card}
    </Link>
  );
}
