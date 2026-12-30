import type {
  PlotHeadToHeadCell,
  PlotHeadToHeadMatrixItem,
} from "@cubby/schemas/plot";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import type { FlattenedMatrixRow } from "~/ui/data-ink/matrix/matrix-tree";
import {
  RelationalMatrix,
  type RelationalMatrixColumn,
} from "~/ui/data-ink/matrix/relational-matrix";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

function readCell(
  cells: ReadonlyMap<string, PlotHeadToHeadCell>,
  rowId: string,
  colId: string,
): PlotHeadToHeadCell {
  return (
    cells.get(`${rowId}::${colId}`) ?? {
      rowId,
      colId,
      state: rowId === colId ? "self" : "unplayed",
      wins: 0,
      losses: 0,
      draws: 0,
      skips: 0,
      voids: 0,
      latestOutcome: null,
      latestAt: null,
    }
  );
}

export interface HeadToHeadMatrixTargetMeta {
  id: string;
  subtitle?: string | null;
  date?: string | null;
}

function cellVisual(cell: PlotHeadToHeadCell): {
  label: string;
  className: string;
  description: string;
} {
  switch (cell.state) {
    case "self":
      return {
        label: "—",
        className: "bg-well/50 text-muted-foreground/50",
        description: "Same item",
      };
    case "unplayed":
      return {
        label: "·",
        className: "text-muted-foreground/60 hover:bg-well/60",
        description:
          cell.skips > 0 || cell.voids > 0
            ? `Unplayed (${cell.skips} skipped, ${cell.voids} voided)`
            : "Unplayed pair",
      };
    case "win":
      return {
        label: `${cell.wins}–${cell.losses}`,
        className:
          "bg-positive-surface text-positive font-medium hover:bg-positive/20",
        description: `Win (${cell.wins}–${cell.losses}–${cell.draws})`,
      };
    case "loss":
      return {
        label: `${cell.wins}–${cell.losses}`,
        className:
          "bg-destructive-surface text-destructive font-medium hover:bg-destructive/20",
        description: `Loss (${cell.wins}–${cell.losses}–${cell.draws})`,
      };
    case "draw":
      return {
        label: `=${cell.draws > 1 ? cell.draws : ""}`,
        className:
          "bg-warning-surface text-warning-ink font-medium hover:bg-warning/20",
        description: `Draw (${cell.wins}–${cell.losses}–${cell.draws})`,
      };
  }
}

function formatDisambiguator(
  meta: HeadToHeadMatrixTargetMeta | undefined,
): string | null {
  if (!meta) return null;
  const parts: string[] = [];
  if (meta.subtitle?.trim()) parts.push(meta.subtitle.trim());
  if (meta.date) parts.push(formatCalendarDay(meta.date, "dateShort"));
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Head-to-head evidence matrix for direct pairwise comparisons.
 * Distinguishes unplayed pairs from draws and excludes skips and voids from
 * decisive outcomes while still surfacing their counts on inspection.
 */
export function HeadToHeadEvidenceMatrix({
  items,
  cells,
  targets,
  highlightedId,
  onHighlight,
}: {
  items: readonly PlotHeadToHeadMatrixItem[];
  cells: readonly PlotHeadToHeadCell[];
  /** Optional target metadata (event/venue subtitle and date) for duplicate labels. */
  targets?: readonly HeadToHeadMatrixTargetMeta[];
  highlightedId: string | null;
  onHighlight: (id: string | null) => void;
}) {
  const [selection, setSelection] = useState<{
    rowId: string;
    colId: string;
  } | null>(null);

  const cellByKey = useMemo(
    () => new Map(cells.map((cell) => [`${cell.rowId}::${cell.colId}`, cell])),
    [cells],
  );
  const itemById = useMemo(
    () => new Map(items.map((item) => [item.id, item])),
    [items],
  );
  const disambiguatorById = useMemo(() => {
    const labelCounts = new Map<string, number>();
    for (const item of items) {
      const normalized = item.label.trim().toLowerCase();
      labelCounts.set(normalized, (labelCounts.get(normalized) ?? 0) + 1);
    }
    const targetById = new Map((targets ?? []).map((t) => [t.id, t]));
    const out = new Map<string, string>();
    for (const item of items) {
      const normalized = item.label.trim().toLowerCase();
      if ((labelCounts.get(normalized) ?? 0) < 2) continue;
      const meta = formatDisambiguator(targetById.get(item.id));
      if (meta) out.set(item.id, meta);
    }
    return out;
  }, [items, targets]);

  const selectedCell = selection
    ? readCell(cellByKey, selection.rowId, selection.colId)
    : null;
  const selectedRowItem = selectedCell
    ? (itemById.get(selectedCell.rowId) ?? null)
    : null;
  const selectedColItem = selectedCell
    ? (itemById.get(selectedCell.colId) ?? null)
    : null;

  const pairStats = useMemo(() => {
    const totalPairs = (items.length * (items.length - 1)) / 2;
    let playedPairs = 0;
    let drawPairs = 0;
    let pairsWithSkipsOrVoids = 0;
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i]!;
        const b = items[j]!;
        const ab = cellByKey.get(`${a.id}::${b.id}`);
        const ba = cellByKey.get(`${b.id}::${a.id}`);
        const isPlayed =
          (ab && ab.state !== "unplayed" && ab.state !== "self") ||
          (ba && ba.state !== "unplayed" && ba.state !== "self");
        if (isPlayed) {
          playedPairs += 1;
          if (ab?.state === "draw" || ba?.state === "draw") {
            drawPairs += 1;
          }
        }
        if (
          (ab && (ab.skips > 0 || ab.voids > 0)) ||
          (ba && (ba.skips > 0 || ba.voids > 0))
        ) {
          pairsWithSkipsOrVoids += 1;
        }
      }
    }
    return {
      totalPairs,
      playedPairs,
      unplayedPairs: Math.max(0, totalPairs - playedPairs),
      drawPairs,
      pairsWithSkipsOrVoids,
    };
  }, [cellByKey, items]);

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

  const matrixRows: FlattenedMatrixRow<PlotHeadToHeadMatrixItem>[] = items.map(
    (item) => ({
      id: item.id,
      depth: 0,
      hasChildren: false,
      childCount: 0,
      expanded: false,
      matched: true,
      data: item,
    }),
  );

  const matrixColumns: RelationalMatrixColumn<PlotHeadToHeadMatrixItem>[] =
    items.map((col) => {
      const disambig = disambiguatorById.get(col.id);
      const label = disambig ? `${col.label} (${disambig})` : col.label;
      return {
        key: col.id,
        title: `#${col.rank} ${label}`,
        exportLabel: `#${col.rank} ${label}`,
        headerClassName: cn(
          "min-w-[44px] px-1 text-center font-mono text-2xs",
          highlightedId === col.id && "text-foreground underline",
        ),
        data: col,
      };
    });

  return (
    <Panel
      tone="default"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          if (selection !== null) {
            setSelection(null);
          } else if (highlightedId !== null) {
            onHighlight(null);
          }
        }
      }}
    >
      <Stack gap="sm">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <div>
            <h3 className="text-sm font-medium text-foreground">
              Head-to-head evidence matrix
            </h3>
            <p className="text-xs text-muted-foreground">
              Row versus column cumulative record (W–L).{" "}
              <span className="font-mono tabular-nums">
                {formatCount(pairStats.playedPairs)}/
                {formatCount(pairStats.totalPairs)}
              </span>{" "}
              pairs played ({formatCount(pairStats.unplayedPairs)} unplayed
              {pairStats.drawPairs > 0
                ? `, ${formatCount(pairStats.drawPairs)} draws`
                : ""}
              {pairStats.pairsWithSkipsOrVoids > 0
                ? `, ${formatCount(pairStats.pairsWithSkipsOrVoids)} with skips/voids`
                : ""}
              ). Skips and voids never count as wins, losses, or draws.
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

        <RelationalMatrix
          caption="Head-to-head pairwise evidence matrix"
          cornerLabel="Item (row vs col)"
          rows={matrixRows}
          columns={matrixColumns}
          rowIndent={false}
          columnHeaderLayout="horizontal"
          hideToolbar
          bareCells
          surface="card"
          className="rounded-none border-0 border-t border-hairline"
          rowClassName={(row) =>
            highlightedId === row.id ? "bg-well/45" : undefined
          }
          getRowExportLabel={(row) => {
            const disambig = disambiguatorById.get(row.id);
            return `#${row.data.rank} ${row.data.label}${disambig ? ` (${disambig})` : ""}`;
          }}
          renderColumnHeader={(col) => (
            <button
              type="button"
              aria-label={`Highlight #${col.data.rank} ${col.exportLabel ?? col.data.label}`}
              aria-pressed={highlightedId === col.data.id}
              onClick={() =>
                onHighlight(highlightedId === col.data.id ? null : col.data.id)
              }
              className="mx-auto block rounded-chip px-1 py-0.5 text-center font-mono text-2xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              #{col.data.rank}
            </button>
          )}
          renderRowHeader={(row) => {
            const isRowHighlighted = highlightedId === row.id;
            const disambig = disambiguatorById.get(row.id);
            return (
              <span className="flex min-w-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-label={`Highlight #${row.data.rank} ${row.data.label}${disambig ? ` (${disambig})` : ""}`}
                  aria-pressed={isRowHighlighted}
                  onClick={() => onHighlight(isRowHighlighted ? null : row.id)}
                  className="shrink-0 rounded-chip font-mono text-2xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  title={`Highlight ${row.data.label}`}
                >
                  #{row.data.rank}
                </button>
                <span className="min-w-0 truncate">
                  {row.data.entityRef ? (
                    <EntityRefLink
                      entity={row.data.entityKind}
                      id={row.data.entityRef}
                      name={row.data.label}
                    />
                  ) : (
                    <span className="text-foreground">{row.data.label}</span>
                  )}
                </span>
                {disambig && (
                  <span
                    className="shrink-0 truncate text-2xs text-muted-foreground"
                    title={disambig}
                  >
                    {disambig}
                  </span>
                )}
              </span>
            );
          }}
          getCell={(row, col) => {
            const cell = readCell(cellByKey, row.id, col.data.id);
            const visual = cellVisual(cell);
            const isSelected =
              selection?.rowId === cell.rowId && selection.colId === cell.colId;
            const rowDisambig = disambiguatorById.get(row.id);
            const colDisambig = disambiguatorById.get(col.data.id);
            const rowName = rowDisambig
              ? `${row.data.label} (${rowDisambig})`
              : row.data.label;
            const colName = colDisambig
              ? `${col.data.label} (${colDisambig})`
              : col.data.label;

            return {
              exportText: visual.label,
              className: cn("p-0 text-center"),
              content: (
                <button
                  type="button"
                  disabled={cell.state === "self"}
                  onClick={() =>
                    setSelection(
                      isSelected
                        ? null
                        : { rowId: cell.rowId, colId: cell.colId },
                    )
                  }
                  aria-label={`${rowName} versus ${colName}: ${visual.description}`}
                  aria-pressed={isSelected}
                  className={cn(
                    "flex h-7 w-full min-w-[40px] items-center justify-center font-mono text-2xs tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
                    visual.className,
                    isSelected && "ring-2 ring-foreground ring-inset",
                    cell.state === "self" && "cursor-default",
                  )}
                >
                  {visual.label}
                </button>
              ),
            };
          }}
        />

        {selectedCell && selectedRowItem && selectedColItem ? (
          <output className="block rounded-well border border-border bg-well/50 px-3 py-2 text-xs">
            <Row justify="between" align="center" className="flex-wrap gap-2">
              <span className="inline-flex flex-wrap items-center gap-1 font-medium text-foreground">
                <span className="font-mono text-2xs text-muted-foreground">
                  #{selectedRowItem.rank}
                </span>
                {selectedRowItem.entityRef ? (
                  <EntityRefLink
                    entity={selectedRowItem.entityKind}
                    id={selectedRowItem.entityRef}
                    name={selectedRowItem.label}
                  />
                ) : (
                  <span>{selectedRowItem.label}</span>
                )}
                {disambiguatorById.get(selectedRowItem.id) && (
                  <span className="text-2xs font-normal text-muted-foreground">
                    ({disambiguatorById.get(selectedRowItem.id)})
                  </span>
                )}
                <span className="text-muted-foreground">vs</span>
                <span className="font-mono text-2xs text-muted-foreground">
                  #{selectedColItem.rank}
                </span>
                {selectedColItem.entityRef ? (
                  <EntityRefLink
                    entity={selectedColItem.entityKind}
                    id={selectedColItem.entityRef}
                    name={selectedColItem.label}
                  />
                ) : (
                  <span>{selectedColItem.label}</span>
                )}
                {disambiguatorById.get(selectedColItem.id) && (
                  <span className="text-2xs font-normal text-muted-foreground">
                    ({disambiguatorById.get(selectedColItem.id)})
                  </span>
                )}
              </span>
              <Row align="center" gap="xs" className="flex-wrap">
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
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setSelection(null)}
                >
                  Close
                </Button>
              </Row>
            </Row>
          </output>
        ) : null}
      </Stack>
    </Panel>
  );
}
