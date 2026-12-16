import { cn } from "cn";
import type { CSSProperties, ReactNode } from "react";

/**
 * The shared chart tooltip surface: a Sunroom sheet (white/charcoal card,
 * hairline ring, popover elevation) at the 13px sheet radius. It owns the
 * surface so padding, size and elevation cannot drift across the chart call
 * sites; text stays in foreground ink (never raw series color) and figures
 * inside use regular-weight tabular mono.
 */
export function ChartTooltip({
  children,
  className,
  style,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div
      className={cn(
        "rounded-sheet bg-card px-3 py-2 text-xs text-foreground shadow-(--shadow-overlay) ring-1 ring-border [&_strong]:font-mono [&_strong]:font-normal [&_strong]:text-foreground-strong [&_strong]:tabular-nums",
        className,
      )}
      style={style}
    >
      {children}
    </div>
  );
}
