import { cn } from "cn";

/**
 * The ocean running dot: a steady ocean fill while `active`, a muted dot when
 * idle. It never animates — a list of running work should not shimmer — so
 * color plus the caller's text carries the state. Decorative: the caller
 * names the state in text.
 */
export function RunningPulse({
  active = true,
  className,
}: {
  active?: boolean;
  /** Retained for compatibility; the dot no longer pings. */
  animate?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-slot="running-pulse"
      data-active={active ? "" : undefined}
      className={cn(
        "inline-flex size-2 shrink-0 rounded-full",
        active ? "bg-running" : "bg-muted-foreground/40",
        className,
      )}
    />
  );
}
