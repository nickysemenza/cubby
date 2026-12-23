import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";

import { EntityIcon } from "~/entity/entities";
import type { FoldedGroupMeta } from "~/entity/hooks/use-folded-group-members";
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

  const content = (columnId: string) => {
    const meta = row
      .getVisibleCells()
      .find((cell) => cell.column.id === columnId)?.column.columnDef.meta;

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

    if (meta?.entityColumnRole === "identity") {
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

    if (
      (columnId === "brandName" || columnId === "brandId") &&
      group.brandName
    ) {
      return (
        <span className="block truncate text-xs text-muted-foreground">
          {group.brandName}
        </span>
      );
    }

    if (columnId === "categoryId" && group.categoryLabel) {
      return (
        <span className="block truncate text-xs text-muted-foreground">
          {group.categoryLabel}
        </span>
      );
    }

    return null;
  };

  const visibleCells = [
    ...row.getStartVisibleCells(),
    ...row.getCenterVisibleCells(),
  ].filter((cell) => !unpaintedColumns.has(cell.column.id));
  const endCells = row.getEndVisibleCells();

  const hasContent = (columnId: string) => {
    const meta = row
      .getVisibleCells()
      .find((cell) => cell.column.id === columnId)?.column.columnDef.meta;
    if (columnId === "image" || columnId === "images") return true;
    if (meta?.entityColumnRole === "identity") return true;
    if (
      (columnId === "brandName" || columnId === "brandId") &&
      group.brandName
    ) {
      return true;
    }
    if (columnId === "categoryId" && group.categoryLabel) return true;
    return false;
  };

  const identityIdx = visibleCells.findIndex(
    (cell) => cell.column.columnDef.meta?.entityColumnRole === "identity",
  );
  // Span the leader title + count pill across immediately following empty cells
  // (plus the trailing spacer and empty end cells when nothing sits after it)
  // so long names stay legible at both 1280px and 390px without summing data.
  let spanEndExclusive = identityIdx >= 0 ? identityIdx + 1 : -1;
  if (identityIdx >= 0) {
    while (
      spanEndExclusive < visibleCells.length &&
      !hasContent(visibleCells[spanEndExclusive]!.column.id)
    ) {
      spanEndExclusive += 1;
    }
  }
  const spansThroughSpacer =
    identityIdx >= 0 && spanEndExclusive === visibleCells.length;
  const spansThroughEnd =
    spansThroughSpacer && endCells.every((cell) => !hasContent(cell.column.id));
  const identityColSpan =
    identityIdx >= 0
      ? spanEndExclusive -
        identityIdx +
        (spansThroughSpacer ? 1 : 0) +
        (spansThroughEnd ? endCells.length : 0)
      : 1;

  const paint = (
    cell: ReturnType<typeof row.getVisibleCells>[number],
    colSpan?: number,
  ) => (
    <TableCell
      key={cell.id}
      colSpan={colSpan && colSpan > 1 ? colSpan : undefined}
      data-column-id={cell.column.id}
      className={cn(
        cellClassName,
        colSpan && colSpan > 1
          ? undefined
          : cell.column.columnDef.meta?.className,
      )}
    >
      <div className={lines.cellContentClass}>
        <div className="min-w-0">{content(cell.column.id)}</div>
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
      {visibleCells.map((cell, index) => {
        if (identityIdx >= 0 && index > identityIdx && index < spanEndExclusive)
          return null;
        return paint(cell, index === identityIdx ? identityColSpan : undefined);
      })}
      {spansThroughSpacer ? null : (
        <TableCell data-spacer aria-hidden className={cellClassName} />
      )}
      {spansThroughEnd ? null : endCells.map((cell) => paint(cell))}
    </TableRow>
  );
}
