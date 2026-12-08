import { cn } from "cn";

/**
 * Which way a negative value reads. `expense` (spend series) treats a negative
 * as a credit — good news, green. `cashflow` (net/income series) treats it as
 * money leaving — crimson.
 */
export type ValuePolarity = "expense" | "cashflow";

/** Fill class for a signed value under a polarity. */
export function negativeFillClass(polarity: ValuePolarity): string {
  return polarity === "cashflow" ? "bg-destructive" : "bg-positive";
}

/**
 * A row of bare bars: a trend at a glance beside its figure. Negative values
 * hang below the zero line; the last bar is the current period; a true zero is
 * a neutral tick on the zero line. Decorative: the owner states the figure in
 * text and hides this from assistive tech.
 */
export function SparkBars({
  values,
  className,
  polarity = "expense",
}: {
  values: readonly number[];
  className?: string;
  /** How a negative period reads; defaults to a spend series (negative = credit). */
  polarity?: ValuePolarity;
}) {
  const finite = values.filter((value) => Number.isFinite(value));
  const peak = Math.max(0, ...finite);
  const trough = Math.max(0, ...finite.map((value) => -value));
  const range = peak + trough || 1;
  // Zero line as a distance from the top. An all-zero run sits on the floor.
  const zero = peak + trough === 0 ? 100 : (peak / range) * 100;
  // Bars have no identity beyond their period's place in the run.
  const bars = values.map((value, at) => ({
    value: Number.isFinite(value) ? value : 0,
    key: `period-${at}`,
    current: at === values.length - 1,
  }));
  return (
    <span
      data-slot="spark-bars"
      className={cn("relative flex h-5 w-12 gap-px overflow-hidden", className)}
    >
      {bars.length === 0 ? (
        <span
          data-slot="spark-bars-baseline"
          className="absolute inset-x-0 bottom-0 h-px bg-hairline-strong"
        />
      ) : null}
      {bars.map(({ value, key, current }) => (
        <span key={key} className="relative h-full min-w-0 flex-1">
          {value === 0 ? (
            <span
              data-zero=""
              className="absolute inset-x-0 h-px bg-hairline-strong"
              style={{ top: `calc(${zero}% - ${zero > 0 ? 1 : 0}px)` }}
            />
          ) : (
            <span
              className={cn(
                "absolute inset-x-0 rounded-[1px]",
                value < 0
                  ? negativeFillClass(polarity)
                  : current
                    ? "bg-chart-1"
                    : "bg-chart-1/45",
              )}
              style={{
                bottom: value > 0 ? `${100 - zero}%` : undefined,
                top: value < 0 ? `${zero}%` : undefined,
                // A tiny period stays visible as a sliver; never spills the frame.
                height: `${Math.min(100, Math.max(6, (Math.abs(value) / range) * 100))}%`,
              }}
            />
          )}
        </span>
      ))}
    </span>
  );
}
