import { cn } from "cn";
import type { ComponentProps, ReactNode } from "react";

import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { SortIcon } from "~/ui/icons/sort.gen";

import { TableHead } from "./table";

export interface SortState<Key extends string> {
  key: Key;
  direction: "asc" | "desc";
}

interface SortColumn<Key extends string> {
  column: Key;
  label: ReactNode;
  sort: SortState<Key> | null;
  onSort: (column: Key) => void;
  /** `end` right-aligns the column and leads with the glyph, so labels meet the values' edge. */
  align?: "start" | "end";
  /** Extra name or tooltip for a button whose label is too terse alone. */
  buttonProps?: Pick<ComponentProps<"button">, "aria-label" | "title">;
}

/** A column's sort direction, or `null` when another column is sorted. */
export const sortDirectionOf = <Key extends string>(
  sort: SortState<Key> | null,
  column: Key,
) => (sort?.key === column ? sort.direction : null);

export function SortGlyph({ direction }: { direction: "asc" | "desc" | null }) {
  const Glyph = !direction
    ? SortIcon
    : direction === "asc"
      ? SortAscendingIcon
      : SortDescendingIcon;
  return (
    <Glyph
      aria-hidden
      className={cn(
        "size-3 shrink-0",
        direction ? "text-foreground" : "text-muted-foreground",
      )}
    />
  );
}

/** The `header` and cell props of a sortable column, for tables that own their `<th>`. */
export function sortableColumn<Key extends string>({
  column,
  label,
  sort,
  onSort,
  align = "start",
  buttonProps,
}: SortColumn<Key>) {
  const direction = sortDirectionOf(sort, column);
  return {
    header: (
      <button
        type="button"
        {...buttonProps}
        onClick={() => onSort(column)}
        className={cn(
          "relative inline-flex items-center gap-1 rounded-chip outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:top-1/2 [@media(pointer:coarse)]:after:left-1/2 [@media(pointer:coarse)]:after:h-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:w-[max(100%,2.75rem)] [@media(pointer:coarse)]:after:-translate-x-1/2 [@media(pointer:coarse)]:after:-translate-y-1/2",
          direction && "text-foreground",
          align === "end" && "flex-row-reverse",
        )}
      >
        {label}
        <SortGlyph direction={direction} />
      </button>
    ),
    headProps: {
      "aria-sort": !direction
        ? ("none" as const)
        : direction === "asc"
          ? ("ascending" as const)
          : ("descending" as const),
    },
  };
}

/** A header cell whose button cycles its column's sort; `aria-sort` sits on the cell. */
export function SortableHead<Key extends string>({
  column,
  label,
  sort,
  onSort,
  align,
  buttonProps,
  className,
  ...props
}: SortColumn<Key> & Omit<ComponentProps<"th">, "children" | "align">) {
  const { header, headProps } = sortableColumn({
    column,
    label,
    sort,
    onSort,
    align,
    buttonProps,
  });
  return (
    <TableHead
      {...props}
      {...headProps}
      className={cn(align === "end" && "text-right", className)}
    >
      {header}
    </TableHead>
  );
}
