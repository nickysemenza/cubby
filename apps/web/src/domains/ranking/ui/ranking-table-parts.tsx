import type { RankingTargetSummaryOut } from "@cubby/schemas/ranking";
import { cn } from "cn";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCount } from "~/lib/number-format";

import { targetImage } from "./ranking-format";

/** One ranked target cell: its live entity link (or label) plus subtitle. */
export function TargetCell({ target }: { target: RankingTargetSummaryOut }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 py-1">
      <span className="min-w-0 truncate">
        {target.entityRef ? (
          <EntityRefLink
            entity={target.entityKind}
            id={target.entityRef}
            name={target.label}
            displayImage={targetImage(target)}
          />
        ) : (
          <span className="font-medium text-foreground">{target.label}</span>
        )}
      </span>
      {target.subtitle ? (
        <span className="truncate text-2xs text-muted-foreground">
          {target.subtitle}
        </span>
      ) : null}
    </div>
  );
}

/** Rank change in the latest session: climbs read positive, drops destructive. */
export function MovementPill({ movement }: { movement: number | null }) {
  if (movement === null)
    return (
      <span className="text-muted-foreground">
        <span aria-hidden>—</span>
        <span className="sr-only">No earlier session</span>
      </span>
    );
  if (movement === 0)
    return (
      <span className="text-2xs text-muted-foreground">
        <span aria-hidden>—</span>
        <span className="sr-only">No change</span>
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
