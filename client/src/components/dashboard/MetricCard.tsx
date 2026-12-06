import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';

const TONE_CLASS: Record<'navy' | 'gold' | 'destructive', string> = {
  navy: 'text-brand-blue',
  gold: 'text-brand-gold-dark',
  destructive: 'text-destructive',
};

export function MetricCard({
  icon,
  label,
  value,
  sub,
  tone = 'navy',
  href,
}: {
  icon?: ReactNode;
  label: string;
  value: ReactNode;
  sub?: string;
  tone?: 'navy' | 'gold' | 'destructive';
  /** When set, the whole card is a real link to its destination list
   *  (navigation only — clicking never changes any record). */
  href?: string;
}) {
  const card = (
    <Card className={cn('border-brand-cream-dark shadow-sm hover:shadow-md transition-shadow h-full py-0 gap-0', href && 'group-hover:border-brand-blue/40 group-hover:shadow-md')}>
      {/* P4-P49: compact (~76px) — icon + label, number, one short sub-line. */}
      <CardContent className="px-3.5 py-2.5" data-testid="metric-card-body">
        {/* P4-P49B: label wraps to 2 lines (3 below 640px) instead of truncating; row cards stay equal height (grid stretch + h-full). */}
        <div className="flex items-start gap-1.5 text-xs font-medium text-muted-foreground min-w-0">
          <span className="shrink-0 mt-px">{icon}</span>
          <span className="line-clamp-2 max-sm:line-clamp-3 leading-tight break-words" title={label} data-testid="metric-card-label">{label}</span>
        </div>
        <div className={cn('text-2xl font-bold leading-tight mt-0.5', TONE_CLASS[tone])}>{value}</div>
        {sub && <p className="text-[11px] leading-tight text-muted-foreground truncate" title={sub}>{sub}</p>}
      </CardContent>
    </Card>
  );
  if (!href) return card;
  return (
    <Link
      href={href}
      aria-label={`${label}: ${typeof value === 'number' || typeof value === 'string' ? value : ''}${sub ? ` — ${sub}` : ''}. Open list`}
      className="group block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-blue focus-visible:ring-offset-2"
    >
      {card}
    </Link>
  );
}
