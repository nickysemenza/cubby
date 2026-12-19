import type {
  PlotFoodFavoriteItem,
  PlotRankingsOutput,
} from "@cubby/schemas/plot";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { Link } from "@tanstack/react-router";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo, useState } from "react";

import {
  formatRecord,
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
import { formatCalendarDay } from "~/lib/date-format";
import {
  formatCount,
  formatCurrency,
  formatDecimal,
} from "~/lib/number-format";
import {
  ChartCard,
  ChartRows,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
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

type FoodHistoryFilter = "all" | "dated" | "unknown_history" | "never_tried";

/** Report 8: Food favorites — recipe preference vs meal frequency, cost per serving, and time since last eaten. */
export function FoodFavoritesView({
  data,
  highlightedRowKeys,
}: {
  data: PlotRankingsOutput;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const tokens = useChartTokens();
  const [sort, setSort] = useState<SortState<FoodSortKey>>({
    key: "rank",
    direction: "asc",
  });
  const [historyFilter, setHistoryFilter] = useState<FoodHistoryFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { foodFavorites } = data;
  const { coverage, items } = foodFavorites;

  const sortedItems = useMemo(() => sortFoodItems(items, sort), [items, sort]);
  const filteredItems = useMemo(
    () =>
      historyFilter === "all"
        ? sortedItems
        : sortedItems.filter(
            (item) => item.mealHistoryStatus === historyFilter,
          ),
    [historyFilter, sortedItems],
  );
  const selectedItem = useMemo(
    () =>
      selectedId
        ? (items.find((item) => item.target.id === selectedId) ?? null)
        : null,
    [items, selectedId],
  );
  const onSort = (key: FoodSortKey) =>
    setSort((current) => nextSort(current, key));

  const sortHeader = (column: FoodSortKey, label: string, end = false) => {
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

  const handleChartClick = useCallback((event: EChartClickEvent) => {
    const payload = event.data as { item?: PlotFoodFavoriteItem } | undefined;
    const clicked = payload?.item;
    if (!clicked) return;
    setSelectedId((current) =>
      current === clicked.target.id ? null : clicked.target.id,
    );
  }, []);

  const option: EChartsCoreOption = useMemo(() => {
    const base = orchardBaseOption(tokens);
    const axis = orchardAxisStyle(tokens);
    const primaryColor = tokens.resolveColor("var(--chart-1)");
    const mutedColor = tokens.resolveColor("var(--chart-neutral)");
    const highlightBorder = tokens.resolveColor("var(--foreground)");

    const points = items.map((item) => {
      const isSelected = selectedId === item.target.id;
      const isDimmed = selectedId !== null && !isSelected;
      return {
        value: [item.totalMealCount, item.theta],
        item,
        symbolSize:
          item.costPerServingCents !== null
            ? Math.max(8, Math.min(22, 8 + item.costPerServingCents / 150))
            : 9,
        itemStyle: {
          color: item.comparisons > 0 ? primaryColor : mutedColor,
          opacity: isDimmed ? 0.25 : item.comparisons > 0 ? 0.85 : 0.5,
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
  }, [items, selectedId, tokens]);

  const chartRows: ChartRowsDatum[] = useMemo(
    () =>
      sortedItems.map((item) => ({
        key: item.target.id,
        label: `#${item.rank} ${item.target.label}`,
        value: item.totalMealCount,
        formatValue: (v) => `${formatCount(v ?? 0)} meals`,
        detail: `θ ${item.theta >= 0 ? "+" : "−"}${formatDecimal(Math.abs(item.theta), 2)} · ${formatCostCents(item.costPerServingCents)}/serving`,
        onSelect: () =>
          setSelectedId((current) =>
            current === item.target.id ? null : item.target.id,
          ),
      })),
    [sortedItems],
  );

  const comparedCount = useMemo(
    () => items.filter((item) => item.comparisons > 0).length,
    [items],
  );
  const flatComparisons =
    items.length > 0 && comparedCount / items.length < 0.1;

  const mealBarRows: ChartRowsDatum[] = useMemo(
    () =>
      [...items]
        .toSorted(
          (a, b) => b.totalMealCount - a.totalMealCount || a.rank - b.rank,
        )
        .slice(0, 15)
        .map((item) => ({
          key: item.target.id,
          label: item.target.label,
          value: item.totalMealCount,
          formatValue: (v) => countLabel(v ?? 0, "meal"),
          detail:
            item.costPerServingCents !== null
              ? `${formatCostCents(item.costPerServingCents)}/serving`
              : undefined,
          color: "var(--chart-1)",
          onSelect: () =>
            setSelectedId((current) =>
              current === item.target.id ? null : item.target.id,
            ),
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
              context: `${formatCount(coverage.rankedRecipes)} compared · ${foodFavorites.recipePool === "tried" ? "tried pool" : "all recipes"}`,
            },
            {
              id: "meals",
              label: "With actual meals",
              value: formatCount(coverage.withActualMeals),
              context:
                coverage.unknownMealDateCount > 0 ||
                coverage.neverTriedCount > 0
                  ? `${formatCount(coverage.unknownMealDateCount)} unknown history · ${formatCount(coverage.neverTriedCount)} never tried`
                  : coverage.skippedPortionsExcluded > 0 ||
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
        title={
          flatComparisons
            ? "Most-cooked recipes (add pairwise votes to compare preference)"
            : "Do you cook your highest-ranked recipes most often?"
        }
        meta={
          flatComparisons
            ? "Almost no recipes have pairwise comparisons yet, so preference strength sits flat at zero. Showing ranked meal frequency instead."
            : "Preference strength (θ, ordinal) versus actual eater-scoped meals. Marker size encodes cost per serving when known."
        }
        controls={
          <Row align="center" gap="xs">
            {flatComparisons ? (
              <Button
                size="xs"
                variant="outline"
                nativeButton={false}
                render={<Link to="/rankings">Compare recipes →</Link>}
              />
            ) : null}
            {selectedItem ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setSelectedId(null)}
              >
                Clear selection
              </Button>
            ) : null}
          </Row>
        }
        rows={chartRows}
        rowsLabel="Recipe preference versus meal count"
        total={null}
        hideRowsToggle={flatComparisons}
        footer={
          <p className="text-2xs text-muted-foreground">
            Recipe rankings are ordinal (logit θ) and never share the concert
            star scale. Meal counts use actual eater-scoped intake, excluding{" "}
            {formatCount(coverage.skippedPortionsExcluded)} skipped and{" "}
            {formatCount(coverage.futurePortionsExcluded)} future planned
            portions.
          </p>
        }
      >
        {flatComparisons ? (
          <ChartRows
            rows={mealBarRows}
            label="Top recipes by meal count"
            formatValue={(v) => countLabel(v, "meal")}
          />
        ) : (
          <div className="h-[300px] w-full">
            <EChart
              option={option}
              interactive
              onClick={handleChartClick}
              ariaLabel={`Scatter plot of recipe preference strength versus actual meal frequency across ${items.length} recipes`}
              ariaDescription="Each point represents a recipe plotted by actual meals eaten on the horizontal axis and ordinal preference strength on the vertical axis. Switch to Rows for the full accessible table."
            />
          </div>
        )}
      </ChartCard>

      {selectedItem ? (
        <output className="block rounded-well border border-border bg-well/50 px-3 py-2 text-xs">
          <Row justify="between" align="center" className="flex-wrap gap-2">
            <span className="inline-flex flex-wrap items-center gap-1.5 font-medium text-foreground">
              <span className="font-mono text-2xs text-muted-foreground">
                #{selectedItem.rank}
              </span>
              {selectedItem.target.entityRef ? (
                <EntityRefLink
                  entity="recipe"
                  id={selectedItem.target.entityRef}
                  name={selectedItem.target.label}
                />
              ) : (
                <span>{selectedItem.target.label}</span>
              )}
              {historyBadge(selectedItem.mealHistoryStatus)}
            </span>
            <Row align="center" gap="xs" className="flex-wrap">
              <span className="font-mono text-muted-foreground tabular-nums">
                {formatTheta(selectedItem.theta, selectedItem.se)} ·{" "}
                {formatRecord(selectedItem)} ·{" "}
                {formatCount(selectedItem.totalMealCount)} meals (
                {formatCount(selectedItem.mealCountInWindow)} in window) ·{" "}
                {formatCostCents(selectedItem.costPerServingCents)}/serving
                {selectedItem.costStatus === "partial" ? " (est)" : ""}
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
          <Row justify="between" align="center" className="flex-wrap gap-2">
            <h3 className="text-sm font-medium text-foreground">
              Recipe breakdown
            </h3>
            <Picker
              mode="segmented"
              compact
              label="Filter by meal history"
              value={historyFilter}
              onValueChange={(value) => {
                if (value) setHistoryFilter(value as FoodHistoryFilter);
              }}
              options={[
                { value: "all", label: `All (${formatCount(items.length)})` },
                {
                  value: "dated",
                  label: `Dated (${formatCount(coverage.withActualMeals)})`,
                },
                {
                  value: "unknown_history",
                  label: `Unknown (${formatCount(coverage.unknownMealDateCount)})`,
                },
                {
                  value: "never_tried",
                  label: `Never tried (${formatCount(coverage.neverTriedCount)})`,
                },
              ]}
            />
          </Row>
          <StaticTable
            rows={filteredItems}
            rowKey={(item) => item.target.id}
            rowClassName={(item) =>
              selectedId === item.target.id ||
              highlightedRowKeys?.has(item.target.id)
                ? "bg-well/60"
                : undefined
            }
            columns={
              [
                {
                  id: "rank",
                  ...sortHeader("rank", "Rank"),
                  cellClassName: "font-mono font-medium tabular-nums",
                  cell: (item) => {
                    const isSelected = selectedId === item.target.id;
                    return (
                      <button
                        type="button"
                        aria-label={`Inspect #${item.rank} ${item.target.label}`}
                        aria-pressed={isSelected}
                        onClick={() =>
                          setSelectedId(isSelected ? null : item.target.id)
                        }
                        className="rounded-chip px-1 py-0.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        #{item.rank}
                      </button>
                    );
                  },
                },
                {
                  id: "recipe",
                  header: "Recipe",
                  cell: (item) => (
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
                  ),
                },
                {
                  id: "theta",
                  ...sortHeader("theta", "Strength (θ)", true),
                  numeric: true,
                  cellClassName: "text-xs text-muted-foreground",
                  cell: (item) => formatTheta(item.theta, item.se),
                },
                {
                  id: "comparisons",
                  ...sortHeader("comparisons", "W–L–D", true),
                  numeric: true,
                  cellClassName: "text-xs",
                  cell: (item) => formatRecord(item),
                },
                {
                  id: "meals",
                  ...sortHeader("meals", "Meals", true),
                  numeric: true,
                  cell: (item) => (
                    <>
                      {formatCount(item.totalMealCount)}
                      {item.mealCountInWindow > 0 ? (
                        <span className="ml-1 text-2xs text-muted-foreground">
                          ({formatCount(item.mealCountInWindow)} in window)
                        </span>
                      ) : null}
                    </>
                  ),
                },
                {
                  id: "cost",
                  ...sortHeader("cost", "Cost / serving", true),
                  numeric: true,
                  cell: (item) => (
                    <>
                      {formatCostCents(item.costPerServingCents)}
                      {item.costStatus === "partial" ? (
                        <span className="ml-1 text-2xs text-muted-foreground">
                          (est)
                        </span>
                      ) : null}
                    </>
                  ),
                },
                {
                  id: "daysSince",
                  ...sortHeader("daysSince", "Last eaten", true),
                  numeric: true,
                  cellClassName: "text-xs text-muted-foreground",
                  cell: (item) =>
                    item.lastEatenDate !== null ? (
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
                    ),
                },
              ] satisfies StaticTableColumn<PlotFoodFavoriteItem>[]
            }
          />
        </Stack>
      </Panel>

      <CalculationDisclosure
        entries={[
          {
            term: "Preference scale",
            detail:
              "Ordinal Bradley-Terry logit strength (θ ± SE) from recipe pairwise comparisons. Never mapped onto the concert show star scale.",
          },
          {
            term: "Meal scope & date basis",
            detail: `Actual eater-scoped meals for ${data.member.name}. In-window counts cover ${formatCalendarDay(data.dateFrom, "dateShort")} – ${formatCalendarDay(data.dateTo, "dateShort")}; recency is measured as of ${formatCalendarDay(data.asOf, "dateShort")}.`,
          },
          {
            term: "Cost per serving",
            detail: `${formatCount(coverage.withCostPerServing)} of ${formatCount(coverage.totalRecipes)} recipes have serving cost; partial ingredient pricing is labeled (est).`,
          },
          {
            term: "Recipe pool",
            detail:
              foodFavorites.recipePool === "tried"
                ? "Tried recipes only (recipes with at least one comparison or logged meal)."
                : "All recipes in the household catalog.",
          },
        ]}
        exclusions={[
          `${formatCount(coverage.skippedPortionsExcluded)} skipped portions and ${formatCount(coverage.futurePortionsExcluded)} future planned portions are excluded from actual meal counts.`,
          `${formatCount(coverage.skips)} skipped and ${formatCount(coverage.voids)} voided pairwise comparisons are excluded from preference fits.`,
        ]}
      />
    </Stack>
  );
}
