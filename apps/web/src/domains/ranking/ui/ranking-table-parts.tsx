import { cn } from "cn";

import { formatCount } from "~/lib/number-format";
import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { TableHead } from "~/ui/primitives/table";

import type { SortState } from "./ranking-format";

/** A header cell whose button cycles its column's sort; `aria-sort` sits on the cell. */
export function SortableHead<Key extends string>({
  column,
  label,
  sort,
  onSort,
  align = "start",
  className,
}: {
  column: Key;
  label: string;
  sort: SortState<Key>;
  onSort: (column: Key) => void;
  align?: "start" | "end";
  className?: string;
}) {
  const active = sort.key === column;
  const Glyph = !active
    ? SortIcon
    : sort.direction === "asc"
      ? SortAscendingIcon
      : SortDescendingIcon;
  return (
    <TableHead
      aria-sort={
        active
          ? sort.direction === "asc"
            ? "ascending"
            : "descending"
          : "none"
      }
      className={cn(align === "end" && "text-right", className)}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        className={cn(
          "inline-flex items-center gap-1 rounded-chip outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          active && "text-foreground",
          align === "end" && "flex-row-reverse",
        )}
      >
        {label}
        <Glyph
          aria-hidden
          className={cn(
            "size-3 shrink-0",
            active ? "text-foreground" : "text-muted-foreground/40",
          )}
        />
      </button>
    </TableHead>
  );
}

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
