import { cn } from "cn";

/**
 * The ocean-cyan running dot. While `active`, a halo pings out from it; under
 * reduced motion the halo holds still behind the dot, so only the color
 * carries the state and nothing moves. An inactive dot sits muted. Decorative:
 * the caller names the state in text.
 */
export function RunningPulse({
  active = true,
  animate = true,
  className,
}: {
  active?: boolean;
  /** Ping while active; a status key passes false so it holds still. */
  animate?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-slot="running-pulse"
      className={cn("relative inline-flex size-2 shrink-0", className)}
    >
      {active && animate ? (
        <span className="absolute inline-flex size-full animate-ping rounded-full bg-running opacity-60 motion-reduce:animate-none" />
      ) : null}
      <span
        className={cn(
          "relative inline-flex size-full rounded-full",
          active ? "bg-running" : "bg-muted-foreground/40",
        )}
      />
    </span>
  );
}
