import { cn } from "cn";

/**
 * The one horizontal meter: a track and a fill scaled to `value / max`, for
 * ranked rows, shares and progress. Any positive value keeps a sliver so it
 * never reads as zero. Decorative: the number beside it carries the meaning.
 */
export function MeterBar({
  value,
  max,
  size = "sm",
  className,
  fillClassName,
  color,
}: {
  value: number;
  max: number;
  /** `sm` is 6px for table rows; `xs` is 4px under a label or card. */
  size?: "sm" | "xs";
  /** The track: width, visibility, a tone that means "the rest failed". */
  className?: string;
  /** The fill's tone; defaults to the first chart color. */
  fillClassName?: string;
  /** A CSS color for fills keyed to a chart series (`var(--chart-3)`). */
  color?: string;
}) {
  const share =
    max > 0 && Number.isFinite(max) && Number.isFinite(value)
      ? Math.min(100, Math.max(value > 0 ? 1 : 0, (100 * value) / max))
      : 0;
  return (
    <span
      aria-hidden
      data-slot="meter-bar"
      className={cn(
        "flex w-full min-w-16 overflow-hidden rounded-[1.5px] bg-progress-track",
        size === "sm" ? "h-1.5" : "h-1",
        className,
      )}
    >
      <span
        className={cn(
          "h-full w-full origin-left bg-chart-1 motion-safe:transition-transform motion-safe:duration-150 rtl:origin-right",
          fillClassName,
        )}
        style={{ transform: `scaleX(${share / 100})`, backgroundColor: color }}
      />
    </span>
  );
}
