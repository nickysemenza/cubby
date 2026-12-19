import type {
  PlotMethodComparisonRow,
  PlotRankCorrelation,
  PlotRankingsOutput,
} from "@cubby/schemas/plot";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo, useState } from "react";

import {
  formatStars,
  formatTheta,
  nextSort,
  type SortState,
} from "~/domains/ranking/ui/ranking-format";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCount, formatDecimal } from "~/lib/number-format";
import { ChartCard, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { EChart, type EChartClickEvent } from "~/ui/data-ink/echarts";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { SortAscendingIcon } from "~/ui/icons/sort-ascending.gen";
import { SortDescendingIcon } from "~/ui/icons/sort-descending.gen";
import { SortIcon } from "~/ui/icons/sort.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { CalculationDisclosure } from "../calculation-disclosure";

type MethodSortKey =
  | "fittedRank"
  | "directRating"
  | "consensusRank"
  | "directShift"
  | "consensusShift";

function hashJitter(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) / 4294967295) * 2 - 1;
}

function formatShift(shift: number | null): string {
  if (shift === null) return "—";
  if (shift === 0) return "0";
  return `${shift > 0 ? "+" : "−"}${Math.abs(shift)}`;
}

function formatCorrelation(corr: PlotRankCorrelation): {
  value: string;
  context: string;
} {
  if (corr.spearmanRho === null) {
    return {
      value: "—",
      context: `n=${formatCount(corr.pairCount)} · ${corr.suppressedReason ?? "Unavailable"}`,
    };
  }
  return {
    value: `ρ = ${formatDecimal(corr.spearmanRho, 2)}`,
    context: `${formatCount(corr.pairCount)} overlapping items`,
  };
}

function sortRows(
  rows: readonly PlotMethodComparisonRow[],
  sort: SortState<MethodSortKey>,
): PlotMethodComparisonRow[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  const cmpNull = (a: number | null, b: number | null): number => {
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return (a - b) * dir;
  };
  return [...rows].toSorted((a, b) => {
    switch (sort.key) {
      case "fittedRank":
        return (a.fittedRank - b.fittedRank) * dir;
      case "directRating":
        return (
          cmpNull(a.directRating, b.directRating) || a.fittedRank - b.fittedRank
        );
      case "consensusRank":
        return (
          cmpNull(a.consensusRank, b.consensusRank) ||
          a.fittedRank - b.fittedRank
        );
      case "directShift":
        return (
          cmpNull(
            a.directToFittedRankShift !== null
              ? Math.abs(a.directToFittedRankShift)
              : null,
            b.directToFittedRankShift !== null
              ? Math.abs(b.directToFittedRankShift)
              : null,
          ) || a.fittedRank - b.fittedRank
        );
      case "consensusShift":
        return (
          cmpNull(
            a.fittedToConsensusRankShift !== null
              ? Math.abs(a.fittedToConsensusRankShift)
              : null,
            b.fittedToConsensusRankShift !== null
              ? Math.abs(b.fittedToConsensusRankShift)
              : null,
          ) || a.fittedRank - b.fittedRank
        );
      default:
        return 0;
    }
  });
}

function comparisonTakeaway(data: PlotRankingsOutput): string {
  const { methodComparison } = data;
  const { coverage, correlations, scaleKind } = methodComparison;
  if (scaleKind === "show_stars") {
    if (correlations.directVsFitted.spearmanRho !== null) {
      return `Direct ratings and pairwise fitted preference align at Spearman ρ = ${formatDecimal(correlations.directVsFitted.spearmanRho, 2)} across ${formatCount(correlations.directVsFitted.pairCount)} shows; ${formatCount(coverage.inConsensusPool)} appear in household consensus.`;
    }
    return `${formatCount(coverage.withDirectRating)} shows have direct ratings, ${formatCount(coverage.withPersonalComparisons)} have pairwise judgements, and ${formatCount(coverage.inConsensusPool)} are in household consensus.`;
  }
  if (correlations.fittedVsConsensus.spearmanRho !== null) {
    return `${data.member.name}'s pairwise recipe ranking aligns with household consensus at Spearman ρ = ${formatDecimal(correlations.fittedVsConsensus.spearmanRho, 2)} across ${formatCount(correlations.fittedVsConsensus.pairCount)} shared recipes (recipes have no direct star ratings).`;
  }
  return `${formatCount(coverage.withPersonalComparisons)} recipes have personal comparisons and ${formatCount(coverage.inConsensusPool)} appear in household consensus (recipes use ordinal pairwise ranking only).`;
}

/**
 * Fitted vs direct ratings & household consensus comparison.
 * Separates direct gut ratings, personal fitted preference, and equal-weight
 * household consensus, displaying overlap and evidence counts.
 */
export function MethodComparisonView({
  data,
  highlightedRowKeys,
}: {
  data: PlotRankingsOutput;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const tokens = useChartTokens();
  const [sort, setSort] = useState<SortState<MethodSortKey>>({
    key: "fittedRank",
    direction: "asc",
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [preferredPlotMode, setPreferredPlotMode] = useState<
    "direct_vs_fitted" | "fitted_vs_consensus"
  >("direct_vs_fitted");

  const { methodComparison } = data;
  const { coverage, correlations, rows, scaleKind } = methodComparison;
  const isShows = scaleKind === "show_stars";

  const sortedRows = useMemo(() => sortRows(rows, sort), [rows, sort]);
  const selectedRow = useMemo(
    () =>
      selectedId
        ? (rows.find((row) => row.target.id === selectedId) ?? null)
        : null,
    [rows, selectedId],
  );
  const onSort = (key: MethodSortKey) =>
    setSort((current) => nextSort(current, key));

  const sortHeader = (column: MethodSortKey, label: string, end = false) => {
    const active = sort.key === column;
    const Glyph = !active
      ? SortIcon
      : sort.direction === "asc"
        ? SortAscendingIcon
        : SortDescendingIcon;
    const ariaSort: "ascending" | "descending" | "none" = active
      ? sort.direction === "asc"
        ? "ascending"
        : "descending"
      : "none";
    return {
      header: (
        <button
          type="button"
          onClick={() => onSort(column)}
          className={`inline-flex items-center gap-1 rounded-chip outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring ${active ? "text-foreground" : ""} ${end ? "flex-row-reverse" : ""}`}
        >
          {label}
          <Glyph
            aria-hidden
            className={`size-3 shrink-0 ${active ? "text-foreground" : "text-muted-foreground/40"}`}
          />
        </button>
      ),
      headProps: {
        "aria-sort": ariaSort,
      },
    };
  };

  const canPlotDirect = isShows && coverage.withDirectRating > 0;
  const canPlotConsensus = coverage.inConsensusPool > 0;
  const canTogglePlotMode = canPlotDirect && canPlotConsensus;

  // For shows with direct ratings, default to Direct rating (1-10) vs Fitted stars (1-10),
  // while letting the user switch to Personal fitted theta vs Household consensus theta.
  const plotMode: "direct_vs_fitted" | "fitted_vs_consensus" = canTogglePlotMode
    ? preferredPlotMode
    : canPlotDirect
      ? "direct_vs_fitted"
      : "fitted_vs_consensus";

  const handleChartClick = useCallback((event: EChartClickEvent) => {
    const payload = event.data as { row?: PlotMethodComparisonRow } | undefined;
    const clicked = payload?.row;
    if (!clicked) return;
    setSelectedId((current) =>
      current === clicked.target.id ? null : clicked.target.id,
    );
  }, []);

  const scatterOption: EChartsCoreOption = useMemo(() => {
    const base = orchardBaseOption(tokens);
    const axis = orchardAxisStyle(tokens);
    const primary = tokens.resolveColor("var(--chart-1)");
    const secondary = tokens.resolveColor("var(--chart-2)");
    const guide = tokens.resolveColor("var(--border)");
    const highlightBorder = tokens.resolveColor("var(--foreground)");

    const thetaSpan = (() => {
      const vals = rows.flatMap((r) =>
        r.consensusTheta !== null ? [r.fittedTheta, r.consensusTheta] : [],
      );
      if (vals.length < 2) return 0;
      return Math.max(...vals) - Math.min(...vals);
    })();
    const thetaJitter = thetaSpan > 0 ? thetaSpan * 0.01 : 0;

    const points =
      plotMode === "direct_vs_fitted"
        ? rows
            .filter((r) => r.directRating !== null && r.fittedStars !== null)
            .map((r) => {
              const isSelected = selectedId === r.target.id;
              const isDimmed = selectedId !== null && !isSelected;
              const jx = Math.max(
                1,
                Math.min(
                  10,
                  r.directRating! + hashJitter(`${r.target.id}:x`) * 0.08,
                ),
              );
              const jy = Math.max(
                1,
                Math.min(
                  10,
                  r.fittedStars! + hashJitter(`${r.target.id}:y`) * 0.08,
                ),
              );
              return {
                value: [jx, jy],
                row: r,
                itemStyle: {
                  color: r.personalComparisons > 0 ? primary : secondary,
                  opacity: isDimmed
                    ? 0.25
                    : r.personalComparisons > 0
                      ? 0.9
                      : 0.45,
                  borderColor: isSelected ? highlightBorder : undefined,
                  borderWidth: isSelected ? 2 : 0,
                },
              };
            })
        : rows
            .filter((r) => r.consensusTheta !== null)
            .map((r) => {
              const isSelected = selectedId === r.target.id;
              const isDimmed = selectedId !== null && !isSelected;
              const jx =
                r.fittedTheta + hashJitter(`${r.target.id}:tx`) * thetaJitter;
              const jy =
                r.consensusTheta! +
                hashJitter(`${r.target.id}:ty`) * thetaJitter;
              return {
                value: [jx, jy],
                row: r,
                itemStyle: {
                  color: r.consensusSufficient ? primary : secondary,
                  opacity: isDimmed ? 0.25 : r.consensusSufficient ? 0.9 : 0.55,
                  borderColor: isSelected ? highlightBorder : undefined,
                  borderWidth: isSelected ? 2 : 0,
                },
              };
            });

    return {
      ...base,
      grid: { top: 20, right: 24, bottom: 44, left: 54 },
      tooltip: {
        ...base.tooltip,
        trigger: "item",
        formatter: (params: unknown) => {
          const p = params as { data?: { row?: PlotMethodComparisonRow } };
          const row = p.data?.row;
          if (!row) return "";
          const lines = [
            `<div style="font-weight:600;margin-bottom:4px">${escapeTooltipHtml(row.target.label)}</div>`,
            row.directRating !== null
              ? `<div style="font-size:12px">Direct rating: ${formatStars(row.directRating)} (rank #${row.directRank ?? "—"})</div>`
              : `<div style="font-size:12px">Direct rating: —</div>`,
            `<div style="font-size:12px">Personal fitted: #${row.fittedRank} · ${row.fittedStars !== null ? `${formatStars(row.fittedStars)}★ · ` : ""}${escapeTooltipHtml(formatTheta(row.fittedTheta, row.fittedSe))} (${countLabel(row.personalComparisons, "vote")})</div>`,
            row.consensusRank !== null
              ? `<div style="font-size:12px">Household consensus: #${row.consensusRank} · ${row.consensusSufficient ? "sufficient" : "needs more votes"} (${countLabel(row.consensusTotalComparisons, "vote")})</div>`
              : `<div style="font-size:12px">Household consensus: not in shared pool</div>`,
          ];
          return lines.join("");
        },
      },
      xAxis: {
        type: "value",
        name:
          plotMode === "direct_vs_fitted"
            ? "Direct rating (1–10)"
            : `${data.member.name} fitted strength (θ)`,
        nameLocation: "middle",
        nameGap: 26,
        ...(plotMode === "direct_vs_fitted" ? { min: 1, max: 10 } : {}),
        ...axis,
      },
      yAxis: {
        type: "value",
        name:
          plotMode === "direct_vs_fitted"
            ? "Pairwise fitted stars (1–10)"
            : "Household consensus (θ)",
        nameLocation: "middle",
        nameGap: 38,
        ...(plotMode === "direct_vs_fitted" ? { min: 1, max: 10 } : {}),
        ...axis,
      },
      series: [
        {
          name:
            plotMode === "direct_vs_fitted"
              ? "Direct vs fitted"
              : "Personal vs consensus",
          type: "scatter",
          symbolSize: 10,
          data: points,
          ...(plotMode === "direct_vs_fitted"
            ? {
                markLine: {
                  silent: true,
                  symbol: "none",
                  lineStyle: { type: "dashed", color: guide, width: 1 },
                  data: [[{ coord: [1, 1] }, { coord: [10, 10] }]],
                },
              }
            : {}),
        },
      ],
    };
  }, [data.member.name, plotMode, rows, selectedId, tokens]);

  const chartRows: ChartRowsDatum[] = useMemo(
    () =>
      sortedRows.map((row) => ({
        key: row.target.id,
        label: row.target.label,
        value:
          plotMode === "direct_vs_fitted"
            ? row.directToFittedRankShift
            : row.fittedToConsensusRankShift,
        formatValue: (v) => formatShift(v),
        detail: `Fitted #${row.fittedRank} · Direct ${row.directRank ? `#${row.directRank}` : "—"} · Consensus ${row.consensusRank ? `#${row.consensusRank}` : "—"}`,
        onSelect: () =>
          setSelectedId((current) =>
            current === row.target.id ? null : row.target.id,
          ),
      })),
    [plotMode, sortedRows],
  );

  if (rows.length === 0) {
    return (
      <EmptyState
        size="page"
        description="Add ratings or pairwise comparisons to compare direct scores, fitted preference, and household consensus."
      >
        No ranked items to compare
      </EmptyState>
    );
  }

  const directCorr = formatCorrelation(correlations.directVsFitted);
  const consensusCorr = formatCorrelation(correlations.fittedVsConsensus);
  const directConsensusCorr = formatCorrelation(correlations.directVsConsensus);

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <p className="text-sm font-medium text-foreground">
            {comparisonTakeaway(data)}
          </p>
          <Badge variant="outline" size="sm">
            {coverage.participatingMembers.length > 0
              ? countLabel(
                  coverage.participatingMembers.length,
                  "consensus member",
                )
              : "No consensus pool yet"}
          </Badge>
        </Row>
        <KeyNumbers
          layout="strip"
          label="Method overlap and correlation"
          items={[
            {
              id: "direct",
              label: "Direct ratings",
              value: formatCount(coverage.withDirectRating),
              context: isShows
                ? `of ${formatCount(coverage.totalEligible)} eligible`
                : "Not used for recipes",
            },
            {
              id: "fitted",
              label: "Personal comparisons",
              value: formatCount(coverage.withPersonalComparisons),
              context: `overlap all three: ${formatCount(coverage.overlapAllThree)}`,
            },
            {
              id: "direct-corr",
              label: "Direct vs fitted",
              value: directCorr.value,
              context: directCorr.context,
            },
            {
              id: "consensus-corr",
              label: "Fitted vs consensus",
              value: consensusCorr.value,
              context: consensusCorr.context,
            },
          ]}
        />
      </Stack>

      <ChartCard
        title={
          plotMode === "direct_vs_fitted"
            ? "Where does pairwise preference diverge from direct ratings?"
            : "Where does your ranking diverge from household consensus?"
        }
        meta={
          plotMode === "direct_vs_fitted"
            ? "Points above the dashed diagonal ranked higher in pairwise comparisons than their initial 1–10 gut rating."
            : "Equal-weight household consensus versus personal Bradley-Terry strength (θ)."
        }
        controls={
          canTogglePlotMode ? (
            <Picker
              mode="segmented"
              compact
              label="Comparison axes"
              value={plotMode}
              onValueChange={(value) => {
                if (
                  value === "direct_vs_fitted" ||
                  value === "fitted_vs_consensus"
                ) {
                  setPreferredPlotMode(value);
                }
              }}
              options={[
                { value: "direct_vs_fitted", label: "Direct vs fitted" },
                { value: "fitted_vs_consensus", label: "Fitted vs consensus" },
              ]}
            />
          ) : null
        }
        rows={chartRows}
        rowsLabel="Rank shifts between direct, fitted, and consensus rankings"
        total={null}
        footer={
          <p className="text-2xs text-muted-foreground">
            Direct ratings, personal fitted preference, and equal-weight
            household consensus are kept separate. Spearman ρ is suppressed when
            fewer than 3 items overlap or values are constant.
          </p>
        }
      >
        <div className="h-[300px] w-full">
          <EChart
            option={scatterOption}
            interactive
            onClick={handleChartClick}
            ariaLabel={
              plotMode === "direct_vs_fitted"
                ? "Scatter plot of direct ratings versus pairwise fitted stars"
                : "Scatter plot of personal fitted strength versus household consensus strength"
            }
            ariaDescription="Select any point or switch to Rows to inspect exact direct, fitted, and household consensus ranks and vote counts."
          />
        </div>
      </ChartCard>

      {selectedRow ? (
        <output className="block rounded-well border border-border bg-well/50 px-3 py-2 text-xs">
          <Row justify="between" align="center" className="flex-wrap gap-2">
            <span className="inline-flex flex-wrap items-center gap-1.5 font-medium text-foreground">
              <span className="font-mono text-2xs text-muted-foreground">
                #{selectedRow.fittedRank}
              </span>
              {selectedRow.target.entityRef ? (
                <EntityRefLink
                  entity={selectedRow.target.entityKind}
                  id={selectedRow.target.entityRef}
                  name={selectedRow.target.label}
                />
              ) : (
                <span>{selectedRow.target.label}</span>
              )}
            </span>
            <Row align="center" gap="xs" className="flex-wrap">
              <span className="font-mono text-muted-foreground tabular-nums">
                {isShows
                  ? `Direct ${selectedRow.directRating !== null ? formatStars(selectedRow.directRating) : "—"} · `
                  : ""}
                Fitted #{selectedRow.fittedRank} (
                {countLabel(selectedRow.personalComparisons, "vote")}) ·{" "}
                Consensus{" "}
                {selectedRow.consensusRank !== null
                  ? `#${selectedRow.consensusRank} (${countLabel(selectedRow.consensusMemberCount, "member")}, ${countLabel(selectedRow.consensusTotalComparisons, "vote")})`
                  : "not in pool"}
              </span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setSelectedId(null)}
              >
                Close
              </Button>
            </Row>
          </Row>
        </output>
      ) : null}

      <Panel tone="default">
        <Stack gap="sm">
          <h3 className="text-sm font-medium text-foreground">
            Direct, fitted, and consensus breakdown
          </h3>
          <StaticTable
            rows={sortedRows}
            rowKey={(row) => row.target.id}
            rowClassName={(row) =>
              selectedId === row.target.id ||
              highlightedRowKeys?.has(row.target.id)
                ? "bg-well/60"
                : undefined
            }
            columns={
              [
                {
                  id: "fittedRank",
                  ...sortHeader("fittedRank", "Fitted"),
                  cellClassName: "font-mono font-medium tabular-nums",
                  cell: (row) => {
                    const isSelected = selectedId === row.target.id;
                    return (
                      <button
                        type="button"
                        aria-label={`Inspect #${row.fittedRank} ${row.target.label}`}
                        aria-pressed={isSelected}
                        onClick={() =>
                          setSelectedId(isSelected ? null : row.target.id)
                        }
                        className="rounded-chip px-1 py-0.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        #{row.fittedRank}
                      </button>
                    );
                  },
                },
                {
                  id: "item",
                  header: "Item",
                  cell: (row) => (
                    <div className="flex min-w-0 flex-col">
                      {row.target.entityRef ? (
                        <EntityRefLink
                          entity={row.target.entityKind}
                          id={row.target.entityRef}
                          name={row.target.label}
                        />
                      ) : (
                        <span>{row.target.label}</span>
                      )}
                      {row.target.subtitle ? (
                        <span className="truncate text-2xs text-muted-foreground">
                          {row.target.subtitle}
                        </span>
                      ) : null}
                    </div>
                  ),
                },
                {
                  id: "directRating",
                  hidden: !isShows,
                  ...sortHeader("directRating", "Direct rating", true),
                  numeric: true,
                  cell: (row) =>
                    row.directRating !== null ? (
                      <span>
                        {formatStars(row.directRating)}
                        {row.directRank !== null ? (
                          <span className="ml-1 text-2xs text-muted-foreground">
                            (#{row.directRank})
                          </span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    ),
                },
                {
                  id: "personalScore",
                  header: "Personal score",
                  numeric: true,
                  cellClassName: "text-xs",
                  cell: (row) =>
                    row.fittedStars !== null ? (
                      <span>
                        {formatStars(row.fittedStars)}★{" "}
                        <span className="text-muted-foreground">
                          ({formatCount(row.personalComparisons)})
                        </span>
                      </span>
                    ) : (
                      <span>
                        {formatTheta(row.fittedTheta, row.fittedSe)}{" "}
                        <span className="text-muted-foreground">
                          ({formatCount(row.personalComparisons)})
                        </span>
                      </span>
                    ),
                },
                {
                  id: "consensusRank",
                  ...sortHeader("consensusRank", "Consensus", true),
                  numeric: true,
                  cell: (row) =>
                    row.consensusRank !== null ? (
                      <Row justify="end" align="center" gap="xs">
                        <span>#{row.consensusRank}</span>
                        <Badge
                          variant={
                            row.consensusSufficient ? "positive" : "warning"
                          }
                          size="sm"
                        >
                          {row.consensusSufficient ? "Sufficient" : "Low n"}
                        </Badge>
                      </Row>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    ),
                },
                {
                  id: "directShift",
                  hidden: !isShows,
                  ...sortHeader("directShift", "Direct → Fitted", true),
                  numeric: true,
                  cellClassName: "text-xs",
                  cell: (row) => formatShift(row.directToFittedRankShift),
                },
                {
                  id: "consensusShift",
                  ...sortHeader("consensusShift", "vs Consensus", true),
                  numeric: true,
                  cellClassName: "text-xs",
                  cell: (row) => formatShift(row.fittedToConsensusRankShift),
                },
              ] satisfies StaticTableColumn<PlotMethodComparisonRow>[]
            }
          />
        </Stack>
      </Panel>

      <CalculationDisclosure
        entries={[
          {
            term: "Three distinct signals",
            detail: isShows
              ? "Direct 1–10 gut ratings, personal pairwise Bradley-Terry fitted preference, and equal-weight household consensus are computed and displayed separately."
              : "Personal pairwise Bradley-Terry ordinal preference (θ ± SE) and equal-weight household consensus are kept separate; recipes do not use direct star ratings.",
          },
          {
            term: "Consensus pool & sufficiency",
            detail:
              coverage.participatingMembers.length > 0
                ? `${coverage.participatingMembers.map((m) => `${m.name} (${countLabel(m.activeComparisons, "vote")})`).join(" · ")} — sufficient when each participating member has at least ${formatCount(coverage.minComparisonsPerMember)} comparisons (${formatCount(coverage.sufficientConsensus)} of ${formatCount(coverage.inConsensusPool)} items).`
                : "No household consensus pool available yet for this scope.",
          },
          {
            term: "Rank correlation",
            detail: isShows
              ? `Direct vs fitted: ${directCorr.value} (${directCorr.context}) · Fitted vs consensus: ${consensusCorr.value} (${consensusCorr.context}) · Direct vs consensus: ${directConsensusCorr.value} (${directConsensusCorr.context}).`
              : `Fitted vs consensus: ${consensusCorr.value} (${consensusCorr.context}).`,
          },
          {
            term: "Overlap coverage",
            detail: `${formatCount(coverage.totalEligible)} eligible · ${formatCount(coverage.withPersonalComparisons)} with personal votes · ${formatCount(coverage.inConsensusPool)} in consensus · ${formatCount(coverage.overlapAllThree)} overlapping all signals.`,
          },
        ]}
        exclusions={[
          "Spearman ρ is suppressed whenever fewer than 3 overlapping items exist or either ranking is constant.",
          "Skips and voided judgements are excluded from personal and household consensus fits.",
        ]}
      />
    </Stack>
  );
}
