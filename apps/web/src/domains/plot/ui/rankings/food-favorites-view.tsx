import type { EChartsCoreOption } from "echarts/core";
import { useMemo, useState } from "react";

import {
  formatRecord,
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
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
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
  PlotFoodFavoriteItem,
  PlotRankingsOutput,
} from "../../../../../../../packages/schemas/src/plot-rankings";

type FoodSortKey =
  | "rank"
  | "theta"
  | "meals"
  | "cost"
  | "daysSince"
  | "comparisons";

function formatCostCents(cents: number | null): string {
  return cents === null ? "—" : formatCurrency(cents / 100);
}

function historyBadge(status: PlotFoodFavoriteItem["mealHistoryStatus"]) {
  switch (status) {
    case "dated":
      return null;
    case "unknown_history":
      return (
        <Badge variant="warning" size="sm">
          Unknown history
        </Badge>
      );
    case "never_tried":
      return (
        <Badge variant="outline" size="sm">
          Never tried
        </Badge>
      );
  }
}

function sortFoodItems(
  items: readonly PlotFoodFavoriteItem[],
  sort: SortState<FoodSortKey>,
): PlotFoodFavoriteItem[] {
  const dir = sort.direction === "asc" ? 1 : -1;
  const compareNullable = (a: number | null, b: number | null): number => {
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return (a - b) * dir;
  };
  return [...items].toSorted((a, b) => {
    switch (sort.key) {
      case "rank":
        return (a.rank - b.rank) * dir;
      case "theta":
        return (a.theta - b.theta) * dir;
      case "meals":
        return (a.totalMealCount - b.totalMealCount) * dir || a.rank - b.rank;
      case "cost":
        return (
          compareNullable(a.costPerServingCents, b.costPerServingCents) ||
          a.rank - b.rank
        );
      case "daysSince":
        return (
          compareNullable(a.daysSinceLastEaten, b.daysSinceLastEaten) ||
          a.rank - b.rank
        );
      case "comparisons":
        return (a.comparisons - b.comparisons) * dir || a.rank - b.rank;
      default:
        return 0;
    }
  });
}

function foodTakeaway(data: PlotRankingsOutput): string {
  const { foodFavorites } = data;
  const top = foodFavorites.items[0];
  if (!top) {
    return `No tried recipes recorded yet for ${data.member.name}.`;
  }
  const costNote =
    top.costPerServingCents !== null
      ? ` at ${formatCostCents(top.costPerServingCents)}/serving`
      : "";
  const eatenNote =
    top.totalMealCount > 0
      ? `, eaten ${formatCount(top.totalMealCount)} ${top.totalMealCount === 1 ? "time" : "times"}`
      : "";
  return `${top.target.label} ranks #1 among ${formatCount(foodFavorites.coverage.totalRecipes)} recipes${eatenNote}${costNote}.`;
}

/** Report 8: Food favorites — recipe preference vs meal frequency, cost per serving, and time since last eaten. */
export function FoodFavoritesView({ data }: { data: PlotRankingsOutput }) {
  const tokens = useChartTokens();
  const [sort, setSort] = useState<SortState<FoodSortKey>>({
    key: "rank",
    direction: "asc",
  });
  const { foodFavorites } = data;
  const { coverage, items } = foodFavorites;

  const sortedItems = useMemo(() => sortFoodItems(items, sort), [items, sort]);
  const onSort = (key: FoodSortKey) =>
    setSort((current) => nextSort(current, key));

  const option: EChartsCoreOption = useMemo(() => {
    const base = orchardBaseOption(tokens);
    const axis = orchardAxisStyle(tokens);
    const primaryColor = tokens.resolveColor("var(--chart-1)");
    const mutedColor = tokens.resolveColor("var(--chart-neutral)");

    const points = items.map((item) => ({
      value: [item.totalMealCount, item.theta],
      item,
      symbolSize:
        item.costPerServingCents !== null
          ? Math.max(8, Math.min(22, 8 + item.costPerServingCents / 150))
          : 9,
      itemStyle: {
        color: item.comparisons > 0 ? primaryColor : mutedColor,
        opacity: item.comparisons > 0 ? 0.85 : 0.45,
      },
    }));

    return {
      ...base,
      grid: { top: 20, right: 24, bottom: 44, left: 54 },
      tooltip: {
        ...base.tooltip,
        trigger: "item",
        formatter: (params: unknown) => {
          const p = params as { data?: { item?: PlotFoodFavoriteItem } };
          const item = p.data?.item;
          if (!item) return "";
          const lines = [
            `<div style="font-weight:600;margin-bottom:4px">#${item.rank} ${escapeTooltipHtml(item.target.label)}</div>`,
            `<div style="font-size:12px">Strength: ${escapeTooltipHtml(formatTheta(item.theta, item.se))} (${formatCount(item.comparisons)} comparisons)</div>`,
            `<div style="font-size:12px">Actual meals: ${formatCount(item.totalMealCount)} total · ${formatCount(item.mealCountInWindow)} in window</div>`,
            `<div style="font-size:12px">Cost / serving: ${escapeTooltipHtml(formatCostCents(item.costPerServingCents))}</div>`,
            `<div style="font-size:12px">Last eaten: ${item.lastEatenDate ? `${escapeTooltipHtml(formatCalendarDay(item.lastEatenDate, "dateShort"))} (${formatCount(item.daysSinceLastEaten ?? 0)}d ago)` : item.mealHistoryStatus === "unknown_history" ? "Unknown history" : "Never tried"}</div>`,
          ];
          return lines.join("");
        },
      },
      xAxis: {
        type: "value",
        name: "Actual meals eaten",
        nameLocation: "middle",
        nameGap: 26,
        minInterval: 1,
        ...axis,
      },
      yAxis: {
        type: "value",
        name: "Preference (θ)",
        nameLocation: "middle",
        nameGap: 38,
        ...axis,
      },
      series: [
        {
          name: "Recipes",
          type: "scatter",
          data: points,
        },
      ],
    };
  }, [items, tokens]);

  const chartRows: ChartRowsDatum[] = useMemo(
    () =>
      items.slice(0, 20).map((item) => ({
        key: item.target.id,
        label: `#${item.rank} ${item.target.label}`,
        value: item.totalMealCount,
        formatValue: (v) => `${formatCount(v ?? 0)} meals`,
        detail: `θ ${item.theta >= 0 ? "+" : "−"}${Math.abs(item.theta).toFixed(2)} · ${formatCostCents(item.costPerServingCents)}/serving`,
      })),
    [items],
  );

  if (items.length === 0) {
    return (
      <EmptyState
        size="page"
        description="Log actual meals or switch the recipe pool to compare recipes against meal frequency and cost."
      >
        No recipes in this pool
      </EmptyState>
    );
  }

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <p className="text-sm font-medium text-foreground">
            {foodTakeaway(data)}
          </p>
          <Badge variant="outline" size="sm">
            Ordinal recipe scale · actual meals only
          </Badge>
        </Row>
        <KeyNumbers
          layout="strip"
          label="Food favorites coverage"
          items={[
            {
              id: "recipes",
              label: "Recipes in pool",
              value: formatCount(coverage.totalRecipes),
              context: `${formatCount(coverage.rankedRecipes)} compared`,
            },
            {
              id: "meals",
              label: "With actual meals",
              value: formatCount(coverage.withActualMeals),
              context:
                coverage.skippedPortionsExcluded > 0 ||
                coverage.futurePortionsExcluded > 0
                  ? `${formatCount(coverage.skippedPortionsExcluded)} skipped · ${formatCount(coverage.futurePortionsExcluded)} future excluded`
                  : "Skipped & future excluded",
            },
            {
              id: "cost",
              label: "With serving cost",
              value: formatCount(coverage.withCostPerServing),
              context: `of ${formatCount(coverage.totalRecipes)} recipes`,
            },
            {
              id: "comparisons",
              label: "Active comparisons",
              value: formatCount(coverage.activeComparisons),
              context:
                coverage.skips > 0 || coverage.voids > 0
                  ? `${formatCount(coverage.skips)} skipped · ${formatCount(coverage.voids)} voided`
                  : "No skips or voids",
            },
          ]}
        />
      </Stack>

      <ChartCard
        title="Do you cook your highest-ranked recipes most often?"
        meta="Preference strength (θ, ordinal) versus actual eater-scoped meals. Marker size encodes cost per serving when known."
        rows={chartRows}
        rowsLabel="Recipe preference versus meal count"
        total={null}
        footer={
          <p className="text-2xs text-muted-foreground">
            Recipe rankings are ordinal (logit θ) and never share the concert
            star scale. Meal counts use actual eater-scoped intake, excluding
            skipped and future planned portions.
          </p>
        }
      >
        <div className="h-[300px] w-full">
          <EChart
            option={option}
            ariaLabel={`Scatter plot of recipe preference strength versus actual meal frequency across ${items.length} recipes`}
          />
        </div>
      </ChartCard>

      <Panel padding="md">
        <Stack gap="sm">
          <h3 className="text-sm font-medium text-foreground">
            Recipe breakdown
          </h3>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableHead
                    column="rank"
                    label="Rank"
                    sort={sort}
                    onSort={onSort}
                  />
                  <TableHead>Recipe</TableHead>
                  <SortableHead
                    column="theta"
                    label="Strength (θ)"
                    sort={sort}
                    onSort={onSort}
                    align="end"
                  />
                  <SortableHead
                    column="comparisons"
                    label="W–L–D"
                    sort={sort}
                    onSort={onSort}
                    align="end"
                  />
                  <SortableHead
                    column="meals"
                    label="Meals"
                    sort={sort}
                    onSort={onSort}
                    align="end"
                  />
                  <SortableHead
                    column="cost"
                    label="Cost / serving"
                    sort={sort}
                    onSort={onSort}
                    align="end"
                  />
                  <SortableHead
                    column="daysSince"
                    label="Last eaten"
                    sort={sort}
                    onSort={onSort}
                    align="end"
                  />
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedItems.map((item) => (
                  <TableRow key={item.target.id}>
                    <TableCell className="font-mono font-medium tabular-nums">
                      #{item.rank}
                    </TableCell>
                    <TableCell>
                      <Row align="center" gap="xs" className="flex-wrap">
                        {item.target.entityRef ? (
                          <EntityRefLink
                            entity="recipe"
                            id={item.target.entityRef}
                            name={item.target.label}
                          />
                        ) : (
                          <span>{item.target.label}</span>
                        )}
                        {historyBadge(item.mealHistoryStatus)}
                      </Row>
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                      {formatTheta(item.theta, item.se)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">
                      {formatRecord(item)}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {formatCount(item.totalMealCount)}
                      {item.mealCountInWindow > 0 ? (
                        <span className="ml-1 text-2xs text-muted-foreground">
                          ({formatCount(item.mealCountInWindow)} in window)
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {formatCostCents(item.costPerServingCents)}
                      {item.costStatus === "partial" ? (
                        <span className="ml-1 text-2xs text-muted-foreground">
                          (est)
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                      {item.lastEatenDate !== null ? (
                        <span>
                          {formatCalendarDay(item.lastEatenDate, "dateShort")}{" "}
                          <span>
                            ({formatCount(item.daysSinceLastEaten ?? 0)}d)
                          </span>
                        </span>
                      ) : item.mealHistoryStatus === "unknown_history" ? (
                        "Unknown"
                      ) : (
                        "Never"
                      )}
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
