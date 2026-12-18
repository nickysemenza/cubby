import type { EChartsCoreOption } from "echarts/core";
import { useMemo, useState } from "react";

import {
  formatStars,
  formatTheta,
  nextSort,
  type SortState,
} from "~/domains/ranking/ui/ranking-format";
import { SortableHead } from "~/domains/ranking/ui/ranking-table-parts";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  escapeTooltipHtml,
  orchardAxisStyle,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCount } from "~/lib/number-format";
import { ChartCard, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { KeyNumbers } from "~/ui/domain/key-numbers";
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
  PlotMethodComparisonRow,
  PlotRankCorrelation,
  PlotRankingsOutput,
} from "../../../../../../../packages/schemas/src/plot-rankings";

type MethodSortKey =
  | "fittedRank"
  | "directRating"
  | "consensusRank"
  | "directShift"
  | "consensusShift";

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
    value: `ρ = ${corr.spearmanRho.toFixed(2)}`,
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
      return `Direct ratings and pairwise fitted preference align at Spearman ρ = ${correlations.directVsFitted.spearmanRho.toFixed(2)} across ${formatCount(correlations.directVsFitted.pairCount)} shows; ${formatCount(coverage.inConsensusPool)} appear in household consensus.`;
    }
    return `${formatCount(coverage.withDirectRating)} shows have direct ratings, ${formatCount(coverage.withPersonalComparisons)} have pairwise judgements, and ${formatCount(coverage.inConsensusPool)} are in household consensus.`;
  }
  if (correlations.fittedVsConsensus.spearmanRho !== null) {
    return `${data.member.name}'s pairwise recipe ranking aligns with household consensus at Spearman ρ = ${correlations.fittedVsConsensus.spearmanRho.toFixed(2)} across ${formatCount(correlations.fittedVsConsensus.pairCount)} shared recipes (recipes have no direct star ratings).`;
  }
  return `${formatCount(coverage.withPersonalComparisons)} recipes have personal comparisons and ${formatCount(coverage.inConsensusPool)} appear in household consensus (recipes use ordinal pairwise ranking only).`;
}

/**
 * Fitted vs direct ratings & household consensus comparison.
 * Separates direct gut ratings, personal fitted preference, and equal-weight
 * household consensus, displaying overlap and evidence counts.
 */
export function MethodComparisonView({ data }: { data: PlotRankingsOutput }) {
  const tokens = useChartTokens();
  const [sort, setSort] = useState<SortState<MethodSortKey>>({
    key: "fittedRank",
    direction: "asc",
  });

  const { methodComparison } = data;
  const { coverage, correlations, rows, scaleKind } = methodComparison;
  const isShows = scaleKind === "show_stars";

  const sortedRows = useMemo(() => sortRows(rows, sort), [rows, sort]);
  const onSort = (key: MethodSortKey) =>
    setSort((current) => nextSort(current, key));

  // For shows with direct ratings, plot Direct rating (1-10) vs Fitted stars (1-10).
  // Otherwise plot Personal fitted theta vs Household consensus theta.
  const plotMode: "direct_vs_fitted" | "fitted_vs_consensus" =
    isShows && coverage.withDirectRating > 0
      ? "direct_vs_fitted"
      : "fitted_vs_consensus";

  const scatterOption: EChartsCoreOption = useMemo(() => {
    const base = orchardBaseOption(tokens);
    const axis = orchardAxisStyle(tokens);
    const primary = tokens.resolveColor("var(--chart-1)");
    const secondary = tokens.resolveColor("var(--chart-2)");
    const guide = tokens.resolveColor("var(--border)");

    const points =
      plotMode === "direct_vs_fitted"
        ? rows
            .filter((r) => r.directRating !== null && r.fittedStars !== null)
            .map((r) => ({
              value: [r.directRating!, r.fittedStars!],
              row: r,
              itemStyle: {
                color: r.personalComparisons > 0 ? primary : secondary,
                opacity: r.personalComparisons > 0 ? 0.9 : 0.45,
              },
            }))
        : rows
            .filter((r) => r.consensusTheta !== null)
            .map((r) => ({
              value: [r.fittedTheta, r.consensusTheta!],
              row: r,
              itemStyle: {
                color: r.consensusSufficient ? primary : secondary,
                opacity: r.consensusSufficient ? 0.9 : 0.55,
              },
            }));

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
            `<div style="font-size:12px">Personal fitted: #${row.fittedRank} · ${row.fittedStars !== null ? `${formatStars(row.fittedStars)}★ · ` : ""}${escapeTooltipHtml(formatTheta(row.fittedTheta, row.fittedSe))} (${formatCount(row.personalComparisons)} votes)</div>`,
            row.consensusRank !== null
              ? `<div style="font-size:12px">Household consensus: #${row.consensusRank} · ${row.consensusSufficient ? "sufficient" : "needs more votes"} (${formatCount(row.consensusTotalComparisons)} votes)</div>`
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
  }, [data.member.name, plotMode, rows, tokens]);

  const chartRows: ChartRowsDatum[] = useMemo(
    () =>
      rows.slice(0, 20).map((row) => ({
        key: row.target.id,
        label: row.target.label,
        value:
          plotMode === "direct_vs_fitted"
            ? row.directToFittedRankShift
            : row.fittedToConsensusRankShift,
        formatValue: (v) => formatShift(v),
        detail: `Fitted #${row.fittedRank} · Direct ${row.directRank ? `#${row.directRank}` : "—"} · Consensus ${row.consensusRank ? `#${row.consensusRank}` : "—"}`,
      })),
    [plotMode, rows],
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

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <p className="text-sm font-medium text-foreground">
            {comparisonTakeaway(data)}
          </p>
          <Badge variant="outline" size="sm">
            {coverage.participatingMembers.length > 0
              ? `${formatCount(coverage.participatingMembers.length)} consensus members`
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
            ariaLabel={
              plotMode === "direct_vs_fitted"
                ? "Scatter plot of direct ratings versus pairwise fitted stars"
                : "Scatter plot of personal fitted strength versus household consensus strength"
            }
          />
        </div>
      </ChartCard>

      <Panel padding="md">
        <Stack gap="sm">
          <h3 className="text-sm font-medium text-foreground">
            Direct, fitted, and consensus breakdown
          </h3>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableHead
                    column="fittedRank"
                    label="Fitted"
                    sort={sort}
                    onSort={onSort}
                  />
                  <TableHead>Item</TableHead>
                  {isShows ? (
                    <SortableHead
                      column="directRating"
                      label="Direct rating"
                      sort={sort}
                      onSort={onSort}
                      align="end"
                    />
                  ) : null}
                  <TableHead className="text-right">Personal score</TableHead>
                  <SortableHead
                    column="consensusRank"
                    label="Consensus"
                    sort={sort}
                    onSort={onSort}
                    align="end"
                  />
                  {isShows ? (
                    <SortableHead
                      column="directShift"
                      label="Direct → Fitted"
                      sort={sort}
                      onSort={onSort}
                      align="end"
                    />
                  ) : null}
                  <SortableHead
                    column="consensusShift"
                    label="vs Consensus"
                    sort={sort}
                    onSort={onSort}
                    align="end"
                  />
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedRows.map((row) => (
                  <TableRow key={row.target.id}>
                    <TableCell className="font-mono font-medium tabular-nums">
                      #{row.fittedRank}
                    </TableCell>
                    <TableCell>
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
                    </TableCell>
                    {isShows ? (
                      <TableCell className="text-right font-mono tabular-nums">
                        {row.directRating !== null ? (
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
                        )}
                      </TableCell>
                    ) : null}
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {row.fittedStars !== null ? (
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
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {row.consensusRank !== null ? (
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
                      )}
                    </TableCell>
                    {isShows ? (
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {formatShift(row.directToFittedRankShift)}
                      </TableCell>
                    ) : null}
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {formatShift(row.fittedToConsensusRankShift)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Stack>
      </Panel>
    </Stack>
  );
}
