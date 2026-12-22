import { cn } from "cn";

import { formatCount } from "~/lib/number-format";

/** Rank change in the latest session: climbs read positive, drops destructive. */
export function MovementPill({ movement }: { movement: number | null }) {
  if (movement === null)
    return (
      <span className="text-muted-foreground" aria-label="No earlier session">
        —
      </span>
    );
  if (movement === 0)
    return (
      <span className="text-2xs text-muted-foreground" aria-label="No change">
        —
      </span>
    );
  const up = movement > 0;
  return (
    <span
      aria-label={`${up ? "Up" : "Down"} ${formatCount(Math.abs(movement))}`}
      className={cn(
        "inline-flex h-4.5 min-w-6 items-center justify-center rounded-full px-1.5 text-2xs font-medium tabular-nums",
        up
          ? "bg-positive-surface text-positive"
          : "bg-destructive-surface text-destructive",
      )}
    >
      {up ? "+" : "−"}
      {formatCount(Math.abs(movement))}
    </span>
  );
}
