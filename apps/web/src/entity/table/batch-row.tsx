import type { Entity } from "@cubby/schemas/entity";
import { LIST_BATCH_COMMAND_LIMIT } from "@cubby/schemas/pagination";
import { useQueryClient } from "@tanstack/react-query";
import type { RowData } from "@tanstack/react-table";
import { cn } from "cn";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";

import { verbDef } from "~/entity/actions/action-verbs";
import { fieldOptions } from "~/entity/display/list-renderers/generic-state";
import { entities } from "~/entity/entities";
import type { ServerTreeBatch } from "~/entity/hooks/use-server-tree-children";
import { entityMetadata } from "~/entity/metadata";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
import { columnKindOf } from "~/ui/data-ink/table/column-kind-widths";
import { rowLineClasses } from "~/ui/data-ink/table/density";
import type { CubbyRow as Row } from "~/ui/data-ink/table/table-features";
import { StateBadge } from "~/ui/domain/state-badge";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { StackIcon } from "~/ui/icons/stack.gen";
import { Button } from "~/ui/primitives/button";
import { DropdownMenuItem } from "~/ui/primitives/dropdown-menu";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ProgressMeter } from "~/ui/primitives/progress-meter";
import { TableCell, TableRow } from "~/ui/primitives/table";
import { LazyMoreMenu } from "~/ui/surfaces/more-menu-trigger";

import type { BatchCommand } from "./batch-command";

export function visibleMainSyntheticCells<TItem extends RowData>(
  row: Row<TItem>,
  unpaintedColumns: ReadonlySet<string>,
) {
  return [...row.getStartVisibleCells(), ...row.getCenterVisibleCells()].filter(
    (cell) => !unpaintedColumns.has(cell.column.id),
  );
}

export function SyntheticExpandButton({
  expanded,
  label,
  onToggle,
  iconClassName = "size-3",
  className,
}: {
  expanded: boolean;
  label: string;
  onToggle: () => void;
  iconClassName?: string;
  className?: string;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-expanded={expanded}
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      className={className}
    >
      <ChevronRightIcon
        aria-hidden
        className={cn(
          "transition-transform duration-(--brand-motion-fast) ease-cozy motion-reduce:transition-none",
          iconClassName,
          expanded && "rotate-90",
        )}
      />
    </Button>
  );
}

export function SyntheticRowCell<TItem extends RowData>({
  cell,
  cellClassName,
  cellContentClass,
  colSpan,
  children,
}: {
  cell: ReturnType<Row<TItem>["getVisibleCells"]>[number];
  cellClassName: string;
  cellContentClass: string;
  colSpan?: number;
  children: ReactNode;
}) {
  return (
    <TableCell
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
      <div className={cellContentClass}>
        <div className="min-w-0">{children}</div>
      </div>
    </TableCell>
  );
}

export function SyntheticRowSpacer({
  cellClassName,
}: {
  cellClassName: string;
}) {
  return <TableCell data-spacer aria-hidden className={cellClassName} />;
}

/**
 * A batch of automatic siblings folded into one row: "16 Email imports" with
 * its state rollup, member progress, the most urgent member state and the
 * newest activity, drawn under the table's own columns. Expanding it pages the
 * members through the `batch` scope; its commands go to each unfinished
 * member through the ordinary action path.
 */
export function BatchRow<TItem extends RowData>({
  entity,
  row,
  batch,
  height,
  cellClassName,
  unpaintedColumns,
  commands = [],
}: {
  entity: Entity;
  row: Row<TItem>;
  batch: ServerTreeBatch;
  height: string;
  cellClassName: string;
  unpaintedColumns: ReadonlySet<string>;
  commands?: readonly BatchCommand[];
}) {
  const queryClient = useQueryClient();
  const [running, setRunning] = useState<string | null>(null);
  const { title, states, leadState, failedCount } = batch.summary ?? {
    title: "",
    states: "",
    leadState: null,
    failedCount: 0,
  };
  const stateField = entityMetadata(queryClient, entity).summary.state?.field;
  const lead =
    leadState !== null && stateField
      ? (fieldOptions(queryClient, entity, stateField).find(
          (option) => option.value === leadState,
        ) ?? { value: leadState, label: leadState })
      : null;
  const finished = batch.phases.finished ?? 0;
  const active = batch.phases.active ?? 0;
  const oversized = active > LIST_BATCH_COMMAND_LIMIT;
  const expanded = row.getIsExpanded();
  const lines = rowLineClasses("single");
  const activityColumn = row
    .getVisibleCells()
    .find(
      (cell) =>
        !unpaintedColumns.has(cell.column.id) &&
        columnKindOf(cell.column.columnDef.meta) === "activity",
    )?.column.id;
  const offered = commands.filter((command) => !command.hidden);
  const run = async (command: BatchCommand) => {
    setRunning(command.id);
    try {
      const { done, total } = await command.run(
        batch,
        new AbortController().signal,
      );
      const { label } = verbDef(command.verb);
      const noun = entities[entity].pluralLabel.toLowerCase();
      if (done === 0)
        toast(`${label}: none of the ${total} active ${noun} accept it`);
      else toast.success(`${label}: ${done} of ${total} ${noun}`);
    } catch (error) {
      showErrorToast(error);
    } finally {
      setRunning(null);
    }
  };

  const content = (cell: ReturnType<typeof row.getVisibleCells>[number]) => {
    const columnId = cell.column.id;
    const meta = cell.column.columnDef.meta;
    if (meta?.entityColumnRole === "identity")
      return (
        <span
          className="flex min-w-0 items-center gap-1"
          style={{ paddingLeft: `${row.depth * 1.25}rem` }}
        >
          <SyntheticExpandButton
            expanded={expanded}
            label={`${expanded ? "Collapse" : "Expand"} ${title}`}
            onToggle={row.getToggleExpandedHandler()}
          />
          <StackIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 truncate">
            <span className="font-medium">{title}</span>
            {states ? (
              <span className="text-muted-foreground"> · {states}</span>
            ) : null}
            {oversized && offered.length > 0 ? (
              <span className="text-muted-foreground">
                {" · "}Open the member list to act on {active} active records
              </span>
            ) : null}
          </span>
        </span>
      );
    if (meta?.widthKind === "progress")
      return (
        <ProgressMeter
          variant="row"
          value={{
            done: finished,
            failed: failedCount,
            active,
            stalled: 0,
            queued: 0,
            total: batch.count,
            unit: entities[entity].pluralLabel.toLowerCase(),
          }}
        />
      );
    if (meta?.widthKind === "state" && lead)
      return (
        <StateBadge
          option={lead}
          phase={lead.phase ?? "finished"}
          reason={Object.keys(batch.states).length > 1 ? states : null}
        />
      );
    if (columnId === activityColumn && batch.latestActivity)
      return (
        <DenseCellContext value={{ linksTo: null }}>
          <DateDisplay timestamp={batch.latestActivity} />
        </DenseCellContext>
      );
    // One menu like a record row's: an icon per command overflowed the
    // actions column under the activity cell.
    if (meta?.entityColumnRole === "action" && offered.length > 0 && !oversized)
      return (
        <span className="flex justify-end">
          <LazyMoreMenu
            aria-label={`Actions for every active member of ${title}`}
            size="icon-sm"
            disabled={running !== null}
            stopPropagation
            items={() =>
              offered.map((command) => {
                const { label, icon: Icon } = verbDef(command.verb);
                return (
                  <DropdownMenuItem
                    key={command.id}
                    onClick={() => void run(command)}
                  >
                    <Icon aria-hidden />
                    {label} all
                  </DropdownMenuItem>
                );
              })
            }
          />
        </span>
      );
    return null;
  };

  const paint = (cell: ReturnType<typeof row.getVisibleCells>[number]) => (
    <SyntheticRowCell
      key={cell.id}
      cell={cell}
      cellClassName={cellClassName}
      cellContentClass={lines.cellContentClass}
    >
      {content(cell)}
    </SyntheticRowCell>
  );

  return (
    <TableRow
      data-batch-row=""
      aria-label={title}
      className={cn("border-b border-hairline-soft", lines.rowClass)}
      style={{ height }}
    >
      {visibleMainSyntheticCells(row, unpaintedColumns).map(paint)}
      {/* The same trailing spacer as a record row, so pinned end columns
          (the actions menu) line up with the rows around the batch. */}
      <SyntheticRowSpacer cellClassName={cellClassName} />
      {row
        .getEndVisibleCells()
        .filter((cell) => !unpaintedColumns.has(cell.column.id))
        .map(paint)}
    </TableRow>
  );
}
