import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import type { ReactNode } from "react";

import { EntityIcon } from "~/entity/entities";
import type { FoldedGroupMeta } from "~/entity/hooks/use-server-tree-children";
import { rowLineClasses } from "~/ui/data-ink/table/density";
import type { CubbyRow as Row } from "~/ui/data-ink/table/table-features";
import { Image } from "~/ui/domain/image";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Button } from "~/ui/primitives/button";
import { TableCell, TableRow } from "~/ui/primitives/table";

/**
 * A folded Product group row in the web Products table: read-only, never
 * bulk-selectable, no sums or averages. Clicking or pressing Enter/Space/Right
 * expands in place to load and show its matching members as ordinary rows.
 */
export function FoldedGroupRow<TItem extends RowData>({
  row,
  group,
  height,
  cellClassName,
  unpaintedColumns,
}: {
  row: Row<TItem>;
  group: FoldedGroupMeta;
  height: string;
  cellClassName: string;
  unpaintedColumns: ReadonlySet<string>;
}) {
  const expanded = row.getIsExpanded();
  const lines = rowLineClasses("single");
  const countLabel = `${group.count} ${group.kind}`;
  const toggleLabel = `${expanded ? "Collapse" : "Expand"} ${group.name}, ${countLabel}`;
  const toggle = () => row.getToggleExpandedHandler()();

  type Cell = ReturnType<typeof row.getVisibleCells>[number];

  const renderCell = (cell: Cell): ReactNode => {
    const columnId = cell.column.id;
    if (columnId === "image" || columnId === "images") {
      return group.imageUrl ? (
        <Image
          src={group.imageUrl}
          alt={group.name}
          size={28}
          displayWidth={28}
          fit="contain"
          preview
          previewMeta={{ title: group.name, subtitle: countLabel }}
          className="rounded-chip border border-border/60 bg-well"
        />
      ) : (
        <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-chip border border-border/60 bg-well text-muted-foreground">
          <EntityIcon entity="product" className="size-3.5" aria-hidden />
        </span>
      );
    }
    if (cell.column.columnDef.meta?.entityColumnRole === "identity") {
      return (
        <div
          className="flex min-w-0 items-center gap-1.5"
          style={{ paddingLeft: `${row.depth * 1.25}rem` }}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-expanded={expanded}
            aria-label={toggleLabel}
            onClick={(event) => {
              event.stopPropagation();
              toggle();
            }}
            className="shrink-0"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 transition-transform duration-(--brand-motion-fast) ease-cozy motion-reduce:transition-none",
                expanded && "rotate-90",
              )}
            />
          </Button>
          <span className="min-w-0 truncate text-sm font-medium text-foreground">
            {group.name}
          </span>
          <span className="shrink-0 rounded-chip border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-2xs font-medium text-muted-foreground tabular-nums">
            {countLabel}
          </span>
        </div>
      );
    }
    const secondary =
      columnId === "brandName" || columnId === "brandId"
        ? group.brandName
        : columnId === "categoryId"
          ? group.categoryLabel
          : null;
    return secondary ? (
      <span className="block truncate text-xs text-muted-foreground">
        {secondary}
      </span>
    ) : null;
  };

  const visibleCells = [
    ...row.getStartVisibleCells(),
    ...row.getCenterVisibleCells(),
  ]
    .filter((cell) => !unpaintedColumns.has(cell.column.id))
    .map((cell) => ({ cell, node: renderCell(cell) }));
  const endCells = row
    .getEndVisibleCells()
    .map((cell) => ({ cell, node: renderCell(cell) }));

  const identityIdx = visibleCells.findIndex(
    ({ cell }) => cell.column.columnDef.meta?.entityColumnRole === "identity",
  );
  // Span leader title + count pill across immediately following empty cells.
  let spanEndExclusive = identityIdx >= 0 ? identityIdx + 1 : -1;
  if (identityIdx >= 0) {
    while (
      spanEndExclusive < visibleCells.length &&
      visibleCells[spanEndExclusive]!.node === null
    ) {
      spanEndExclusive += 1;
    }
  }
  const spansThroughSpacer =
    identityIdx >= 0 && spanEndExclusive === visibleCells.length;
  const spansThroughEnd =
    spansThroughSpacer && endCells.every(({ node }) => node === null);
  const identityColSpan =
    identityIdx >= 0
      ? spanEndExclusive -
        identityIdx +
        (spansThroughSpacer ? 1 : 0) +
        (spansThroughEnd ? endCells.length : 0)
      : 1;

  const paint = (
    { cell, node }: { cell: Cell; node: ReactNode },
    colSpan?: number,
  ) => (
    <TableCell
      key={cell.id}
      colSpan={colSpan && colSpan > 1 ? colSpan : undefined}
      data-column-id={cell.column.id}
      data-entity-column-role={cell.column.columnDef.meta?.entityColumnRole}
      className={cn(
        cellClassName,
        colSpan && colSpan > 1
          ? undefined
          : cell.column.columnDef.meta?.className,
      )}
    >
      <div className={lines.cellContentClass}>
        <div className="min-w-0">{node}</div>
      </div>
    </TableCell>
  );

  return (
    <TableRow
      data-folded-group-row=""
      aria-label={`${group.name}, ${countLabel}`}
      className={cn(
        "cursor-pointer border-b border-hairline-soft bg-muted/15 hover:bg-muted/35",
        lines.rowClass,
      )}
      style={{ height }}
      onClick={toggle}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" && !expanded) {
          event.preventDefault();
          row.toggleExpanded(true);
        } else if (event.key === "ArrowLeft" && expanded) {
          event.preventDefault();
          row.toggleExpanded(false);
        }
      }}
    >
      {visibleCells.map((entry, index) =>
        identityIdx >= 0 && index > identityIdx && index < spanEndExclusive
          ? null
          : paint(entry, index === identityIdx ? identityColSpan : undefined),
      )}
      {spansThroughSpacer ? null : (
        <TableCell data-spacer aria-hidden className={cellClassName} />
      )}
      {spansThroughEnd ? null : endCells.map((entry) => paint(entry))}
    </TableRow>
  );
}
