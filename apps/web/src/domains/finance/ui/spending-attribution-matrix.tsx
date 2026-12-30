import type { PlotQueryOutput, PlotSeriesOut } from "@cubby/schemas/plot";
import { cn } from "cn";
import { useMemo, useState, type ReactNode } from "react";

import { SuggestedCategoriesNote } from "~/domains/expense/ui/suggested-spend";
import { formatPlotValue } from "~/domains/plot/ui/plot-format";
import {
  PlotSeriesRoleBadge,
  seriesDisplayLabel,
} from "~/domains/plot/ui/plot-legend";
import {
  resolvePartyColorVar,
  resolvePlotSeriesStyle,
  useChartTokens,
} from "~/lib/chart-theme";
import {
  formatCurrency,
  formatDecimal,
  formatPercent,
} from "~/lib/number-format";
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import type { FlattenedMatrixRow } from "~/ui/data-ink/matrix/matrix-tree";
import {
  type CrossTabFooterRow,
  RelationalMatrix,
  type RelationalMatrixColumn,
  type RelationalMatrixLeadingColumn,
  type RelationalMatrixTrailingColumn,
} from "~/ui/data-ink/matrix/relational-matrix";
import { Picker } from "~/ui/forms/picker";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { NoneValue } from "~/ui/primitives/none-value";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";

import type { SpendingPartySummary } from "./spending-attribution-bar";

export type MatrixViewMode = "matrix" | "heat" | "mosaic" | "clustered";
type MatrixCellUnit = "dollars" | "row_pct" | "party_pct";

interface MatrixRow {
  key: string;
  label: string;
  series: PlotSeriesOut;
  totalCents: number;
  cells: Map<string, PlotSeriesOut>;
}

interface MatrixColumn {
  key: string;
  label: string;
  colorVar: string;
  totalCents: number;
  isUnresolved: boolean;
}

function formatTableMoney(cents: number): string {
  return formatCurrency(cents / 100, 2, { fixedCents: true });
}

/** Unitless fixed-cents money for interior matrix cells (boundary declares `$`). */
function formatUnitlessTableMoney(cents: number): string {
  return formatTableMoney(cents).replace("$", "");
}

function formatShareFixed(ratio: number): string {
  return `${formatDecimal(ratio * 100, 1)}%`;
}

function heatCellStyle(
  ratio: number,
  colorVar: string,
): { backgroundColor: string } | undefined {
  if (!Number.isFinite(ratio) || ratio <= 0) return undefined;
  const pct = Math.round(7 + Math.min(1, Math.pow(ratio, 0.72)) * 22);
  return {
    backgroundColor: `color-mix(in oklch, ${colorVar} ${pct}%, transparent)`,
  };
}

/**
 * Unified 2D Row × Attribution Matrix & Visual component.
 * Renders one server-computed `dimensions: [rowDim, partyDim]` query as:
 * - Matrix table (with inline proportional split bars & `$ | % Row | % Party`)
 * - Heat-shaded matrix table
 * - 2D Proportional Mosaic (Marimekko: width = row spend, stack = party split)
 * - Clustered multi-party comparison bars
 *
 * Every cell and visual segment carries its exact leaf `PlotSeriesOut` so clicks
 * open `PlotEvidenceInspector` on that exact `(row, party)` intersection.
 */
export function SpendingAttributionMatrix({
  title,
  subtitle,
  rowLabel,
  data,
  isLoading,
  parties,
  selectedParties = [],
  effectiveHouseholdSplit,
  authoritativePartyTotals,
  headerExtra,
  canDrillRow,
  onDrillRow,
  onInspectSeries,
  onSoloParty,
  selectedSeriesKey,
}: {
  title: string;
  subtitle: string;
  rowLabel: string;
  data: PlotQueryOutput | undefined;
  isLoading: boolean;
  parties: readonly SpendingPartySummary[];
  selectedParties?: readonly string[];
  effectiveHouseholdSplit: boolean;
  /** Authoritative per-party window totals (including any collapsed `Other` rows). */
  authoritativePartyTotals?: ReadonlyMap<string, number>;
  headerExtra?: ReactNode;
  canDrillRow?: (series: PlotSeriesOut) => boolean;
  onDrillRow?: (series: PlotSeriesOut) => void;
  onInspectSeries: (series: PlotSeriesOut, queryData: PlotQueryOutput) => void;
  onSoloParty?: (partyKey: string) => void;
  selectedSeriesKey?: string | null;
}) {
  const tokens = useChartTokens();
  const [viewMode, setViewMode] = useState<MatrixViewMode>("matrix");
  const [cellUnit, setCellUnit] = useState<MatrixCellUnit>("dollars");

  const model = useMemo(() => {
    if (!data) return null;

    const partyMeta = new Map(parties.map((p) => [p.key, p]));
    const partyOrder = new Map(parties.map((p, i) => [p.key, i]));

    const rowMap = new Map<string, MatrixRow>();
    const colTotals = new Map<
      string,
      {
        label: string;
        cents: number;
        hasNonZeroCell: boolean;
        unresolved: boolean;
      }
    >();

    // Depth-1 prefix rollups define the ordered rows; depth-2 leaves populate the cells.
    for (const s of data.series) {
      if (!s.path || s.path.length === 0) continue;
      if (s.path.length === 1) {
        const seg0 = s.path[0]!;
        if (!rowMap.has(seg0.key)) {
          rowMap.set(seg0.key, {
            key: seg0.key,
            label: seriesDisplayLabel(s),
            series: s,
            totalCents: s.total ?? 0,
            cells: new Map(),
          });
        }
      }
    }

    for (const s of data.series) {
      if (!s.path || s.path.length !== 2) continue;
      const [seg0, seg1] = s.path;
      if (!seg0 || !seg1) continue;
      let row = rowMap.get(seg0.key);
      if (!row) {
        row = {
          key: seg0.key,
          label: seg0.label,
          series: s,
          totalCents: 0,
          cells: new Map(),
        };
        rowMap.set(seg0.key, row);
      }
      row.cells.set(seg1.key, s);
      const val = s.total ?? 0;
      const prev = colTotals.get(seg1.key);
      colTotals.set(seg1.key, {
        label: partyMeta.get(seg1.key)?.label ?? seg1.label,
        cents: (prev?.cents ?? 0) + val,
        hasNonZeroCell: (prev?.hasNonZeroCell ?? false) || val !== 0,
        unresolved: prev?.unresolved ?? s.role === "unresolved",
      });
    }

    // Seed or promote any party whose non-zero spend lives inside collapsed `Other`
    // rows so its authoritative column total still reconciles with the grand total.
    // Skip when a party-level `__other__` column already folded low-rank parties,
    // which would otherwise double-count folded parties alongside `__other__`.
    const hasFoldedPartyColumn = colTotals.has("__other__");
    if (authoritativePartyTotals && !hasFoldedPartyColumn) {
      const selectedSet =
        selectedParties.length > 0 ? new Set(selectedParties) : null;
      for (const [partyKey, totalCents] of authoritativePartyTotals) {
        if (selectedSet && !selectedSet.has(partyKey)) continue;
        if (totalCents === 0) continue;
        const existing = colTotals.get(partyKey);
        if (existing) {
          if (!existing.hasNonZeroCell) {
            colTotals.set(partyKey, {
              ...existing,
              hasNonZeroCell: true,
            });
          }
          continue;
        }
        const meta = partyMeta.get(partyKey);
        colTotals.set(partyKey, {
          label: meta?.label ?? partyKey,
          cents: totalCents,
          hasNonZeroCell: true,
          unresolved: meta?.isUnresolved ?? partyKey.startsWith("__"),
        });
      }
    }

    const memberCount = parties.filter((p) => p.kind === "member").length;
    const columns: MatrixColumn[] = [...colTotals.entries()]
      .filter(([key, info]) => {
        const meta = partyMeta.get(key);
        if (
          effectiveHouseholdSplit &&
          memberCount > 0 &&
          meta?.kind === "household" &&
          !info.hasNonZeroCell
        ) {
          return false;
        }
        return (
          info.hasNonZeroCell ||
          info.cents !== 0 ||
          Boolean(meta && (meta.kind === "household" || meta.kind === "member"))
        );
      })
      .sort(([aKey], [bKey]) => {
        const oa = partyOrder.get(aKey) ?? 999;
        const ob = partyOrder.get(bKey) ?? 999;
        if (oa !== ob) return oa - ob;
        return aKey.localeCompare(bKey);
      })
      .map(([key, info], idx) => {
        const meta = partyMeta.get(key);
        return {
          key,
          label: meta?.label ?? info.label,
          colorVar:
            meta?.colorVar ??
            resolvePartyColorVar(
              info.unresolved ? "unattributed" : "member",
              idx,
            ),
          totalCents:
            (!hasFoldedPartyColumn
              ? authoritativePartyTotals?.get(key)
              : undefined) ?? info.cents,
          isUnresolved: meta?.isUnresolved ?? info.unresolved,
        };
      });

    const rows = [...rowMap.values()].filter(
      (r) =>
        r.totalCents !== 0 ||
        [...r.cells.values()].some((c) => (c.total ?? 0) !== 0),
    );

    const grandTotalCents = rows.reduce((sum, r) => sum + r.totalCents, 0);
    const positiveRowDenominator = rows.reduce(
      (sum, r) => sum + Math.max(0, r.totalCents),
      0,
    );
    const maxPositiveCell = Math.max(
      1,
      ...rows.flatMap((r) =>
        columns.map((c) => Math.max(0, r.cells.get(c.key)?.total ?? 0)),
      ),
    );

    return {
      rows,
      columns,
      grandTotalCents,
      positiveRowDenominator,
      maxPositiveCell,
    };
  }, [
    authoritativePartyTotals,
    data,
    effectiveHouseholdSplit,
    parties,
    selectedParties,
  ]);

  if (isLoading && !model) {
    return <Skeleton className="h-[340px] w-full rounded-sheet" />;
  }
  if (!data || !model || model.rows.length === 0) return null;

  const positiveRows = model.rows.filter((r) => r.totalCents > 0).slice(0, 8);
  const positiveMosaicTotal = positiveRows.reduce(
    (sum, r) => sum + r.totalCents,
    0,
  );
  const effectiveSubtitle =
    viewMode === "mosaic"
      ? `Width = ${rowLabel.toLowerCase()} share · height = attribution split · click any block to inspect expenses`
      : viewMode === "clustered"
        ? "Shared scale across parties · click any bar to inspect matching expenses"
        : subtitle;

  const matrixRows: FlattenedMatrixRow<MatrixRow>[] = model.rows.map((row) => ({
    id: row.key,
    depth: 0,
    hasChildren: false,
    childCount: 0,
    expanded: false,
    matched: true,
    data: row,
  }));

  const matrixColumns: RelationalMatrixColumn<MatrixColumn>[] =
    model.columns.map((col) => ({
      key: col.key,
      title: col.label,
      exportLabel: col.label,
      data: col,
    }));

  const rowPositivePartyTotalFor = (row: MatrixRow) =>
    model.columns.reduce(
      (sum, col) => sum + Math.max(0, row.cells.get(col.key)?.total ?? 0),
      0,
    );

  const positiveColumnTotalSum = model.columns.reduce(
    (sum, col) => sum + Math.max(0, col.totalCents),
    0,
  );

  const renderSplitBar = (
    values: readonly { key: string; colorVar: string; cents: number }[],
    positiveTotal: number,
  ) =>
    positiveTotal > 0 ? (
      <div
        aria-hidden="true"
        className="flex h-2 w-20 gap-px overflow-hidden rounded-full bg-well"
      >
        {values.map((entry) => {
          const val = Math.max(0, entry.cents);
          if (val <= 0) return null;
          const pct = (val / positiveTotal) * 100;
          return (
            <span
              key={entry.key}
              className="block h-full"
              style={{
                width: `${Math.max(2, pct)}%`,
                backgroundColor: entry.colorVar,
              }}
            />
          );
        })}
      </div>
    ) : (
      <NoneValue className="text-xs" />
    );

  const leadingColumns: RelationalMatrixLeadingColumn<MatrixRow>[] = [
    {
      key: "total",
      header: cellUnit === "dollars" ? "Total ($)" : "Total",
      align: "right",
      width: "6.5rem",
      exportValue: (row) => formatTableMoney(row.data.totalCents),
      cellClassName: "p-0",
      cell: (row) => (
        <button
          type="button"
          onClick={() => onInspectSeries(row.data.series, data)}
          title={`Inspect ${row.data.label} (${formatTableMoney(row.data.totalCents)})`}
          className={cn(
            "block w-full rounded-xs px-2 py-1.5 text-right font-mono text-xs font-medium tabular-nums hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            row.data.totalCents < 0
              ? "text-positive"
              : "text-foreground-strong",
            selectedSeriesKey === row.data.series.id &&
              "bg-fill-2 ring-2 ring-foreground-strong ring-inset",
          )}
        >
          {cellUnit === "dollars"
            ? formatUnitlessTableMoney(row.data.totalCents)
            : formatTableMoney(row.data.totalCents)}
        </button>
      ),
    },
  ];

  const trailingColumns: RelationalMatrixTrailingColumn<MatrixRow>[] = [
    {
      key: "split",
      header: "Split",
      align: "left",
      width: "6.5rem",
      cell: (row) =>
        renderSplitBar(
          model.columns.map((col) => ({
            key: col.key,
            colorVar: col.colorVar,
            cents: row.data.cells.get(col.key)?.total ?? 0,
          })),
          rowPositivePartyTotalFor(row.data),
        ),
    },
    {
      key: "share",
      header: "Share",
      align: "right",
      width: "4.5rem",
      exportValue: (row) =>
        model.positiveRowDenominator > 0 && row.data.totalCents > 0
          ? formatShareFixed(row.data.totalCents / model.positiveRowDenominator)
          : "",
      cellClassName: "text-muted-foreground font-mono text-xs tabular-nums",
      cell: (row) =>
        model.positiveRowDenominator > 0 && row.data.totalCents > 0
          ? formatShareFixed(row.data.totalCents / model.positiveRowDenominator)
          : "—",
    },
  ];

  const matrixFooter: CrossTabFooterRow[] = [
    {
      key: "total",
      label: cellUnit === "dollars" ? "Total ($)" : "Total",
      cellClassName: "font-semibold text-foreground-strong",
      pinnedCell: (pinnedKey) => {
        if (pinnedKey === "total") {
          return cellUnit === "dollars"
            ? formatUnitlessTableMoney(model.grandTotalCents)
            : formatTableMoney(model.grandTotalCents);
        }
        if (pinnedKey === "split") {
          return renderSplitBar(
            model.columns.map((col) => ({
              key: col.key,
              colorVar: col.colorVar,
              cents: col.totalCents,
            })),
            positiveColumnTotalSum,
          );
        }
        if (pinnedKey === "share") {
          return (
            <span className="font-normal text-muted-foreground">
              {model.positiveRowDenominator > 0 ? formatShareFixed(1) : "—"}
            </span>
          );
        }
        return null;
      },
      cell: (colKey) => {
        const col = model.columns.find((c) => c.key === colKey);
        if (!col) return "—";
        if (cellUnit === "party_pct") {
          return col.totalCents > 0 ? formatShareFixed(1) : "—";
        }
        if (cellUnit === "row_pct") {
          return model.grandTotalCents > 0 && col.totalCents > 0
            ? formatShareFixed(col.totalCents / model.grandTotalCents)
            : "—";
        }
        return formatUnitlessTableMoney(col.totalCents);
      },
    },
  ];

  return (
    <Panel tone="default" flush className="overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-hairline px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold tracking-[-0.015em] text-foreground-strong">
            {title}
          </h3>
          <p className="text-xs text-muted-foreground">{effectiveSubtitle}</p>
          <SuggestedCategoriesNote
            categories={model.rows.map(({ label, series }) => ({
              label,
              amount:
                series.meta?.suggestedCents === undefined
                  ? null
                  : series.meta.suggestedCents / 100,
            }))}
          />
        </div>

        <Row gap="xs" align="center" className="flex-wrap">
          {headerExtra}
          {viewMode === "matrix" || viewMode === "heat" ? (
            <Picker
              mode="segmented"
              compact
              label="Cell values"
              value={cellUnit}
              onValueChange={(val) => {
                if (
                  val === "dollars" ||
                  val === "row_pct" ||
                  val === "party_pct"
                ) {
                  setCellUnit(val);
                }
              }}
              options={[
                { value: "dollars", label: "$" },
                { value: "row_pct", label: "% Row" },
                { value: "party_pct", label: "% Who" },
              ]}
            />
          ) : null}
          <Picker
            mode="segmented"
            compact
            label="Matrix display mode"
            value={viewMode}
            onValueChange={(val) => {
              if (
                val === "matrix" ||
                val === "heat" ||
                val === "mosaic" ||
                val === "clustered"
              ) {
                setViewMode(val);
              }
            }}
            options={[
              { value: "matrix", label: "Matrix" },
              { value: "heat", label: "Heat" },
              { value: "mosaic", label: "2D Mosaic" },
              { value: "clustered", label: "Clustered" },
            ]}
          />
        </Row>
      </div>

      {viewMode === "mosaic" ? (
        <div className="p-4">
          {positiveRows.length === 0 || positiveMosaicTotal <= 0 ? (
            <p className="text-xs text-muted-foreground">
              No positive net spend to plot in 2D Mosaic for this selection.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
                <Row gap="sm" align="center" className="flex-wrap">
                  {model.columns.map((col) => (
                    <span
                      key={col.key}
                      className="inline-flex items-center gap-1.5 text-foreground"
                    >
                      <span
                        aria-hidden="true"
                        className="size-2 rounded-full"
                        style={{ backgroundColor: col.colorVar }}
                      />
                      <span>{col.label}</span>
                    </span>
                  ))}
                </Row>
              </div>

              <div className="overflow-x-auto pb-1">
                <div className="flex h-[240px] min-w-[520px] items-stretch gap-1">
                  {positiveRows.map((row) => {
                    const widthPct =
                      (row.totalCents / positiveMosaicTotal) * 100;
                    const rowPosTotal = model.columns.reduce(
                      (sum, col) =>
                        sum + Math.max(0, row.cells.get(col.key)?.total ?? 0),
                      0,
                    );
                    const drillable = canDrillRow?.(row.series) ?? false;
                    return (
                      <div
                        key={row.key}
                        className="flex min-w-[44px] flex-col gap-1.5"
                        style={{ flex: `${Math.max(5, widthPct)} 1 0%` }}
                      >
                        <div className="flex flex-1 flex-col gap-0.5 overflow-hidden rounded-well bg-well">
                          {model.columns.map((col) => {
                            const cell = row.cells.get(col.key);
                            const val = cell?.total ?? 0;
                            if (!cell || val <= 0 || rowPosTotal <= 0) {
                              return null;
                            }
                            const heightPct = (val / rowPosTotal) * 100;
                            const showInline = widthPct >= 9 && heightPct >= 16;
                            return (
                              <button
                                key={col.key}
                                type="button"
                                onClick={() => onInspectSeries(cell, data)}
                                title={`${row.label} × ${col.label}: ${formatPlotValue(val, "currency_cents")} (${formatPercent(val / rowPosTotal, { maximumFractionDigits: 1 })})`}
                                className="relative flex items-center justify-center overflow-hidden px-1 font-mono text-2xs font-medium text-primary-foreground tabular-nums transition-opacity hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                style={{
                                  height: `${Math.max(2, heightPct)}%`,
                                  backgroundColor: col.colorVar,
                                }}
                              >
                                {showInline
                                  ? formatPlotValue(val, "currency_cents", true)
                                  : null}
                              </button>
                            );
                          })}
                        </div>
                        <div className="truncate text-center">
                          {drillable && onDrillRow ? (
                            <button
                              type="button"
                              onClick={() => onDrillRow(row.series)}
                              className="max-w-full truncate text-xs font-medium text-foreground-strong hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                              title={`Drill into ${row.label} subcategories`}
                            >
                              {row.label}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onInspectSeries(row.series, data)}
                              className="max-w-full truncate text-xs font-medium text-foreground-strong hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                              title={row.label}
                            >
                              {row.label}
                            </button>
                          )}
                          <div className="font-mono text-2xs text-muted-foreground tabular-nums">
                            {formatPlotValue(
                              row.totalCents,
                              "currency_cents",
                              true,
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      ) : viewMode === "clustered" ? (
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
            <Row gap="sm" align="center" className="flex-wrap">
              {model.columns.map((col) => (
                <span
                  key={col.key}
                  className="inline-flex items-center gap-1.5 text-foreground"
                >
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-full"
                    style={{ backgroundColor: col.colorVar }}
                  />
                  <span>{col.label}</span>
                </span>
              ))}
            </Row>
          </div>

          <div className="space-y-3">
            {model.rows.slice(0, 10).map((row) => {
              const drillable = canDrillRow?.(row.series) ?? false;
              return (
                <div
                  key={row.key}
                  className="grid grid-cols-[minmax(120px,180px)_minmax(0,1fr)_84px] items-center gap-3"
                >
                  <div className="truncate text-xs font-medium text-foreground-strong">
                    {drillable && onDrillRow ? (
                      <button
                        type="button"
                        onClick={() => onDrillRow(row.series)}
                        className="inline-flex max-w-full items-center gap-1 truncate hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        <span className="truncate">{row.label}</span>
                        <ChevronRightIcon
                          className="size-3 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      </button>
                    ) : (
                      <span className="truncate">{row.label}</span>
                    )}
                  </div>

                  <div className="space-y-1">
                    {model.columns.map((col) => {
                      const cell = row.cells.get(col.key);
                      const val = cell?.total ?? 0;
                      const pct =
                        val > 0 ? (val / model.maxPositiveCell) * 100 : 0;
                      return (
                        <button
                          key={col.key}
                          type="button"
                          disabled={!cell}
                          onClick={() => cell && onInspectSeries(cell, data)}
                          className="flex w-full items-center gap-2 rounded-xs text-left hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default disabled:hover:bg-transparent"
                          title={`${row.label} × ${col.label}: ${formatPlotValue(val, "currency_cents")}`}
                        >
                          <span
                            className="block h-2 rounded-full transition-opacity"
                            style={{
                              width: `${val > 0 ? Math.max(1.5, pct) : 0}%`,
                              backgroundColor: col.colorVar,
                            }}
                          />
                          {val !== 0 ? (
                            <span
                              className={cn(
                                "shrink-0 font-mono text-2xs tabular-nums",
                                val < 0
                                  ? "text-positive"
                                  : "text-muted-foreground",
                              )}
                            >
                              {formatPlotValue(val, "currency_cents", true)}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>

                  <div className="text-right font-mono text-xs font-medium text-foreground-strong tabular-nums">
                    {formatPlotValue(row.totalCents, "currency_cents", true)}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div>
          {viewMode === "heat" && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-well/40 px-4 py-1.5 text-2xs text-muted-foreground">
              <span>
                Heat shading:{" "}
                {cellUnit === "row_pct"
                  ? "share within each row"
                  : cellUnit === "party_pct"
                    ? "share within each party column"
                    : "relative spend magnitude"}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span>Low</span>
                <span aria-hidden="true" className="inline-flex gap-0.5">
                  {[0.12, 0.35, 0.65, 1].map((ratio) => (
                    <span
                      key={ratio}
                      className="block h-2.5 w-4 rounded-xs border border-hairline-soft"
                      style={heatCellStyle(ratio, "var(--series-1)")}
                    />
                  ))}
                </span>
                <span>High</span>
              </span>
            </div>
          )}
          <RelationalMatrix
            caption={title}
            cornerLabel={rowLabel}
            rows={matrixRows}
            columns={matrixColumns}
            leadingColumns={leadingColumns}
            trailingColumns={trailingColumns}
            rowIndent={false}
            columnHeaderLayout="horizontal"
            hideToolbar
            bareCells
            surface="card"
            className="rounded-none border-0"
            getRowExportLabel={(row) => row.data.label}
            renderRowHeader={(row) => {
              const rowIndex = matrixRows.findIndex((r) => r.id === row.id);
              const isGapRow =
                row.data.series.role === "unresolved" ||
                row.data.key === "uncategorized" ||
                row.data.key === "unclassified" ||
                row.data.key.startsWith("__un");
              const swatchSeries: PlotSeriesOut = isGapRow
                ? { ...row.data.series, role: "unresolved" }
                : row.data.series.role === "rollup"
                  ? {
                      ...row.data.series,
                      role: "named",
                      rank: Math.max(0, rowIndex),
                    }
                  : row.data.series;
              const style = resolvePlotSeriesStyle(swatchSeries, tokens);
              const drillable = canDrillRow?.(row.data.series) ?? false;
              const showRoleBadge =
                row.data.series.role === "unresolved" ||
                (row.data.series.role === "other" &&
                  !row.data.label.toLowerCase().startsWith("other"));
              return (
                <Row gap="xs" align="center" className="min-w-0">
                  <ChartSwatch
                    color={style.color}
                    pattern={style.pattern ?? undefined}
                  />
                  {drillable && onDrillRow ? (
                    <button
                      type="button"
                      onClick={() => onDrillRow(row.data.series)}
                      title={`Drill into ${row.data.label} subcategories`}
                      className="inline-flex min-w-0 items-center gap-1 font-medium text-foreground-strong hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      <span className="truncate">{row.data.label}</span>
                      <ChevronRightIcon
                        className="size-3 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onInspectSeries(row.data.series, data)}
                      className="min-w-0 truncate text-left font-medium text-foreground-strong hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {row.data.label}
                    </button>
                  )}
                  {showRoleBadge ? (
                    <PlotSeriesRoleBadge series={row.data.series} />
                  ) : null}
                </Row>
              );
            }}
            interactiveColumnHeaders={Boolean(onSoloParty)}
            renderColumnHeader={(col) =>
              onSoloParty ? (
                <button
                  type="button"
                  onClick={() => onSoloParty(col.data.key)}
                  title={`Solo ${col.data.label}`}
                  className="inline-flex items-center justify-end gap-1.5 hover:text-foreground-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: col.data.colorVar }}
                  />
                  <span>{col.data.label}</span>
                </button>
              ) : (
                <span className="inline-flex items-center justify-end gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: col.data.colorVar }}
                  />
                  <span>{col.data.label}</span>
                </span>
              )
            }
            getCollapsedRowContent={(row) =>
              row.data.series.role === "other" && row.data.cells.size === 0 ? (
                <button
                  type="button"
                  onClick={() => onInspectSeries(row.data.series, data)}
                  className="rounded-xs text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  Collapsed remainder · inspect rows
                </button>
              ) : null
            }
            getCell={(row, col) => {
              const cell = row.data.cells.get(col.data.key);
              const val = cell?.total ?? 0;
              const rowPositivePartyTotal = rowPositivePartyTotalFor(row.data);
              const heatRatio =
                cellUnit === "row_pct"
                  ? rowPositivePartyTotal > 0 && val > 0
                    ? val / rowPositivePartyTotal
                    : 0
                  : cellUnit === "party_pct"
                    ? col.data.totalCents > 0 && val > 0
                      ? (val / col.data.totalCents) * 2.5
                      : 0
                    : val > 0
                      ? val / model.maxPositiveCell
                      : 0;

              let text = formatUnitlessTableMoney(val);
              if (cellUnit === "row_pct") {
                text =
                  rowPositivePartyTotal > 0 && val > 0
                    ? formatShareFixed(val / rowPositivePartyTotal)
                    : "—";
              } else if (cellUnit === "party_pct") {
                text =
                  col.data.totalCents > 0 && val > 0
                    ? formatShareFixed(val / col.data.totalCents)
                    : "—";
              }

              const isSelectedCell =
                cell != null && selectedSeriesKey === cell.id;

              return {
                numericValue: val / 100,
                exportText:
                  cellUnit === "dollars" ? formatTableMoney(val) : text,
                style:
                  viewMode === "heat"
                    ? heatCellStyle(heatRatio, col.data.colorVar)
                    : undefined,
                className: cn(
                  "text-right font-mono text-xs tabular-nums transition-colors",
                  val === 0 && "text-muted-foreground/50",
                  val < 0 && "text-positive",
                  isSelectedCell &&
                    "bg-fill-2 ring-2 ring-foreground-strong ring-inset",
                ),
                content: cell ? (
                  <button
                    type="button"
                    onClick={() => onInspectSeries(cell, data)}
                    title={`${row.data.label} × ${col.data.label}: ${formatTableMoney(val)} · click to inspect expenses`}
                    className="block w-full rounded-xs px-2 py-1.5 text-right hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {text}
                  </button>
                ) : (
                  <span className="block px-2 py-1.5 text-right">{text}</span>
                ),
              };
            }}
            footer={matrixFooter}
          />
        </div>
      )}
    </Panel>
  );
}
