import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { cn } from '@/lib/utils';

/**
 * P4-P54: single-choice segmented control over the shadcn ToggleGroup
 * (Radix roving focus: Tab into the group, arrow keys move, Space/Enter select).
 * A click on the selected item never clears the choice.
 */
export function SegmentedToggle<T extends string>({
  label,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  value: T;
  /** `short`: shown below 640px; the accessible name stays `label`. */
  options: ReadonlyArray<{ value: T; label: string; short?: string }>;
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <ToggleGroup
      type="single"
      size="sm"
      aria-label={label}
      value={value}
      onValueChange={(v) => { if (v) onChange(v as T); }}
      className={cn('rounded-lg bg-surface-2 p-0.5 gap-0.5', className)}
    >
      {options.map(o => (
        <ToggleGroupItem
          key={o.value}
          value={o.value}
          aria-label={o.short ? o.label : undefined}
          className={cn(
            'h-7 rounded-md px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground first:rounded-md last:rounded-md',
            'hover:bg-transparent hover:text-foreground',
            'data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-sm',
            'focus-visible:ring-2 focus-visible:ring-ring',
          )}
        >
          {o.short ? (
            <>
              <span aria-hidden="true" className="sm:hidden">{o.short}</span>
              <span aria-hidden="true" className="max-sm:hidden">{o.label}</span>
            </>
          ) : o.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
