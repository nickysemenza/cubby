import { cn } from "cn";

/**
 * A row of bare bars: a trend at a glance beside its figure. Negative values
 * hang below the zero line; the last bar is the current period. Decorative:
 * the owner states the figure in text and hides this from assistive tech.
 */
export function SparkBars({
  values,
  className,
}: {
  values: readonly number[];
  className?: string;
}) {
  const peak = Math.max(0, ...values);
  const trough = Math.max(0, ...values.map((value) => -value));
  const range = Math.max(1, peak + trough);
  const zero = (peak / range) * 100;
  // Bars have no identity beyond their period's place in the run.
  const bars = values.map((value, at) => ({
    value,
    key: `period-${at}`,
    current: at === values.length - 1,
  }));
  return (
    <span
      data-slot="spark-bars"
      className={cn("relative flex h-5 w-12 gap-px", className)}
    >
      {bars.map(({ value, key, current }) => (
        <span key={key} className="relative h-full min-w-0 flex-1">
          <span
            className={cn(
              "absolute inset-x-0 rounded-[1px]",
              value < 0
                ? "bg-chart-negative"
                : current
                  ? "bg-chart-1"
                  : "bg-chart-1/45",
            )}
            style={{
              bottom: value >= 0 ? `${100 - zero}%` : undefined,
              top: value < 0 ? `${zero}%` : undefined,
              // A tiny period stays visible as a pixel.
              height: `${Math.max(8, (Math.abs(value) / range) * 100)}%`,
            }}
          />
        </span>
      ))}
    </span>
  );
}
