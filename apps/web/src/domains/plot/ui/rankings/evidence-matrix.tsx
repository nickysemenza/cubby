import { cn } from "cn";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/ui/primitives/table";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type {
  PlotHeadToHeadCell,
  PlotHeadToHeadMatrixItem,
} from "../../../../../../../packages/schemas/src/plot-rankings";

function cellVisual(cell: PlotHeadToHeadCell): {
  label: string;
  className: string;
  description: string;
} {
  switch (cell.state) {
    case "self":
      return {
        label: "—",
        className: "bg-well/60 text-muted-foreground/50",
        description: "Same item",
      };
    case "unplayed":
      return {
        label: "·",
        className: "bg-card text-muted-foreground/60 hover:bg-well/60",
        description:
          cell.skips > 0 || cell.voids > 0
            ? `Unplayed (${cell.skips} skipped, ${cell.voids} voided)`
            : "Unplayed pair",
      };
    case "win":
      return {
        label: `${cell.wins}–${cell.losses}`,
        className:
          "bg-positive/12 text-positive font-medium hover:bg-positive/20",
        description: `Win (${cell.wins}–${cell.losses}–${cell.draws})`,
      };
    case "loss":
      return {
        label: `${cell.wins}–${cell.losses}`,
        className:
          "bg-destructive/12 text-destructive font-medium hover:bg-destructive/20",
        description: `Loss (${cell.wins}–${cell.losses}–${cell.draws})`,
      };
    case "draw":
      return {
        label: `=${cell.draws > 1 ? cell.draws : ""}`,
        className:
          "bg-chart-2/15 text-foreground font-medium hover:bg-chart-2/25",
        description: `Draw (${cell.wins}–${cell.losses}–${cell.draws})`,
      };
  }
}

/**
 * Head-to-head evidence matrix for direct pairwise comparisons.
 * Distinguishes unplayed pairs from draws and excludes skips and voids from
 * decisive outcomes while still surfacing their counts on inspection.
 */
export function HeadToHeadEvidenceMatrix({
  items,
  cells,
  highlightedId,
  onHighlight,
}: {
  items: readonly PlotHeadToHeadMatrixItem[];
  cells: readonly PlotHeadToHeadCell[];
  highlightedId: string | null;
  onHighlight: (id: string | null) => void;
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const cellByKey = useMemo(
    () => new Map(cells.map((cell) => [`${cell.rowId}::${cell.colId}`, cell])),
    [cells],
  );
  const itemById = useMemo(
    () => new Map(items.map((item) => [item.id, item])),
    [items],
  );

  const selectedCell = selectedKey
    ? (cellByKey.get(selectedKey) ?? null)
    : null;
  const selectedRowItem = selectedCell
    ? (itemById.get(selectedCell.rowId) ?? null)
    : null;
  const selectedColItem = selectedCell
    ? (itemById.get(selectedCell.colId) ?? null)
    : null;

  if (items.length < 2) {
    return (
      <EmptyState
        size="inline"
        description="At least two ranked items are needed to inspect pairwise verdicts."
      >
        Not enough items for a head-to-head matrix
      </EmptyState>
    );
  }

  return (
    <Panel padding="md">
      <Stack gap="sm">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              Head-to-head evidence matrix
            </h3>
            <p className="text-xs text-muted-foreground">
              Row versus column verdict (latest active judgement). Unplayed
              pairs stay blank; skips and voids never count as wins, losses, or
              draws.
            </p>
          </div>
          <Row gap="xs" align="center" className="flex-wrap text-2xs">
            <Badge variant="positive" size="sm">
              Win
            </Badge>
            <Badge variant="destructive" size="sm">
              Loss
            </Badge>
            <Badge variant="warning" size="sm">
              Draw (=)
            </Badge>
            <Badge variant="outline" size="sm">
              Unplayed (·)
            </Badge>
          </Row>
        </Row>

        <div className="overflow-x-auto">
          <Table
            className="w-full border-collapse text-xs"
            aria-label="Head-to-head pairwise evidence matrix"
          >
            <TableHeader>
              <TableRow>
                <TableHead
                  scope="col"
                  className="sticky left-0 z-10 min-w-[160px] bg-card px-2 py-1.5 text-left font-medium text-muted-foreground"
                >
                  Item (row vs col)
                </TableHead>
                {items.map((col) => (
                  <TableHead
                    key={col.id}
                    scope="col"
                    className={cn(
                      "min-w-[44px] px-1.5 py-1.5 text-center font-mono text-2xs font-medium text-muted-foreground",
                      highlightedId === col.id && "text-foreground underline",
                    )}
                    title={`#${col.rank} ${col.label}`}
                  >
                    #{col.rank}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((row) => {
                const isRowHighlighted = highlightedId === row.id;
                return (
                  <TableRow
                    key={row.id}
                    className={cn(
                      "border-t border-hairline-soft",
                      isRowHighlighted && "bg-well/40",
                    )}
                  >
                    <TableHead
                      scope="row"
                      className="sticky left-0 z-10 max-w-[220px] truncate bg-card px-2 py-1.5 text-left font-normal"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          onHighlight(isRowHighlighted ? null : row.id)
                        }
                        className="mr-1.5 font-mono text-2xs text-muted-foreground hover:text-foreground"
                        title={`Highlight ${row.label}`}
                      >
                        #{row.rank}
                      </button>
                      {row.entityRef ? (
                        <EntityRefLink
                          entity={row.entityKind}
                          id={row.entityRef}
                          name={row.label}
                        />
                      ) : (
                        <span className="text-foreground">{row.label}</span>
                      )}
                    </TableHead>
                    {items.map((col) => {
                      const key = `${row.id}::${col.id}`;
                      const cell = cellByKey.get(key) ?? {
                        rowId: row.id,
                        colId: col.id,
                        state: row.id === col.id ? "self" : "unplayed",
                        wins: 0,
                        losses: 0,
                        draws: 0,
                        skips: 0,
                        voids: 0,
                        latestOutcome: null,
                        latestAt: null,
                      };
                      const visual = cellVisual(cell);
                      const isSelected = selectedKey === key;

                      return (
                        <TableCell
                          key={col.id}
                          className="border-l border-hairline-soft p-0.5 text-center"
                        >
                          <button
                            type="button"
                            disabled={cell.state === "self"}
                            onClick={() =>
                              setSelectedKey(isSelected ? null : key)
                            }
                            aria-label={`${row.label} versus ${col.label}: ${visual.description}`}
                            aria-pressed={isSelected}
                            className={cn(
                              "flex h-8 w-full min-w-[40px] items-center justify-center rounded-sm font-mono text-2xs tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                              visual.className,
                              isSelected && "ring-2 ring-foreground",
                              cell.state === "self" && "cursor-default",
                            )}
                          >
                            {visual.label}
                          </button>
                        </TableCell>
                      );
                    })}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>

        {selectedCell && selectedRowItem && selectedColItem ? (
          <output className="block rounded-well border border-border bg-well/50 px-3 py-2 text-xs">
            <Row justify="between" align="center" className="flex-wrap gap-2">
              <span className="font-medium text-foreground">
                #{selectedRowItem.rank} {selectedRowItem.label} vs #
                {selectedColItem.rank} {selectedColItem.label}
              </span>
              <span className="font-mono text-muted-foreground tabular-nums">
                {selectedCell.state === "unplayed"
                  ? "Unplayed"
                  : `${formatCount(selectedCell.wins)}W – ${formatCount(selectedCell.losses)}L – ${formatCount(selectedCell.draws)}D`}
                {selectedCell.skips > 0
                  ? ` · ${formatCount(selectedCell.skips)} skipped`
                  : ""}
                {selectedCell.voids > 0
                  ? ` · ${formatCount(selectedCell.voids)} voided`
                  : ""}
                {selectedCell.latestAt
                  ? ` · latest ${formatCalendarDay(selectedCell.latestAt.slice(0, 10), "dateShort")}`
                  : ""}
              </span>
            </Row>
          </output>
        ) : null}
      </Stack>
    </Panel>
  );
}
