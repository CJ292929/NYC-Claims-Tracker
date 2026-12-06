import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { collectingTooltip, deltaBadgeText, deltaGlyph, deltaTone, type TrendDelta } from '@/lib/dashboardMetricsView';

/** P4-P54: green = good, red = more work, muted = flat — always with a glyph, never colour alone. */
const TONE_CLASS = {
  good: 'bg-delta-up-soft text-delta-up',
  bad: 'bg-delta-down-soft text-delta-down',
  flat: 'bg-surface-2 text-muted-foreground',
} as const;

export function DeltaBadge({ delta, className }: { delta: TrendDelta; className?: string }) {
  if (delta.direction === null || delta.delta_abs === null) return null;
  const tone = deltaTone(delta.direction, delta.good_when);
  return (
    <span
      data-testid="delta-badge"
      data-tone={tone}
      className={cn('inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums', TONE_CLASS[tone], className)}
    >
      <span aria-hidden="true">{deltaGlyph(delta.direction)}</span>
      {deltaBadgeText(delta)}
    </span>
  );
}

/** Shown instead of a badge until a 7-day-old snapshot exists. */
export function CollectingBadge({ historyStartsOn, className }: { historyStartsOn: string | null; className?: string }) {
  const tip = collectingTooltip(historyStartsOn);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-testid="delta-collecting"
          title={tip}
          className={cn('shrink-0 text-[11px] font-medium leading-none text-muted-foreground', className)}
        >
          Collecting…
        </span>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}
