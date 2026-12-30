import type {
  PlotFoodFavoriteItem,
  PlotRankingsOutput,
} from "@cubby/schemas/plot";
import { useId, useMemo, useState } from "react";

import {
  classifyForgottenFavorite,
  forgottenFavoriteCriteria,
} from "~/domains/plot/forgotten-favorites-model";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { NumberInput } from "~/ui/forms/number-input";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Label } from "~/ui/primitives/label";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { CalculationDisclosure } from "../calculation-disclosure";

function classifyForgotten(
  items: readonly PlotFoodFavoriteItem[],
  criteria: Criteria,
) {
  const forgotten: PlotFoodFavoriteItem[] = [];
  const unknownHistory: PlotFoodFavoriteItem[] = [];
  const neverTried: PlotFoodFavoriteItem[] = [];
  let belowMinComparisons = 0;
  let recent = 0;
  let outsideRankCutoff = 0;

  for (const item of items) {
    switch (classifyForgottenFavorite(item, criteria)) {
      case "forgotten":
        forgotten.push(item);
        break;
      case "unknown_history":
        unknownHistory.push(item);
        break;
      case "never_tried":
        neverTried.push(item);
        break;
      case "recent":
        recent += 1;
        break;
      case "below_min_comparisons":
        belowMinComparisons += 1;
        break;
      case "outside_rank_cutoff":
        outsideRankCutoff += 1;
        break;
    }
  }

  forgotten.sort(
    (a, b) =>
      (b.daysSinceLastEaten ?? -1) - (a.daysSinceLastEaten ?? -1) ||
      a.rank - b.rank,
  );
  unknownHistory.sort((a, b) => a.rank - b.rank);
  neverTried.sort((a, b) => a.rank - b.rank);
  return {
    forgotten,
    belowMinComparisons,
    unknownHistory,
    neverTried,
    recent,
    outsideRankCutoff,
  };
}

export function formatCostCents(cents: number | null): string {
  return cents === null ? "—" : formatCurrency(cents / 100);
}

function HistoryListPanel({
  title,
  badgeVariant,
  explanation,
  items,
  maxRank,
  formatMeta,
}: {
  title: string;
  badgeVariant: "warning" | "outline";
  explanation: string;
  items: readonly PlotFoodFavoriteItem[];
  maxRank: number;
  formatMeta: (item: PlotFoodFavoriteItem) => string;
}) {
  return (
    <Panel tone="default">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          <Badge variant={badgeVariant} size="sm">
            {formatCount(items.length)}
          </Badge>
        </Row>
        <p className="text-xs text-muted-foreground">{explanation}</p>
        {items.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">
            None in the top {formatCount(maxRank)}.
          </p>
        ) : (
          <ul className="divide-y divide-hairline-soft text-xs">
            {items.map((item) => (
              <li
                key={item.target.id}
                className="flex items-center justify-between gap-2 py-1.5"
              >
                <span className="min-w-0 truncate">
                  <span className="mr-1.5 font-mono text-muted-foreground">
                    #{item.rank}
                  </span>
                  {item.target.entityRef ? (
                    <EntityRefLink
                      entity="recipe"
                      id={item.target.entityRef}
                      name={item.target.label}
                    />
                  ) : (
                    item.target.label
                  )}
                </span>
                <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                  {formatMeta(item)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Stack>
    </Panel>
  );
}

type Criteria = PlotRankingsOutput["forgottenFavorites"]["criteria"];
export interface CriteriaControls {
  criteria?: Partial<Criteria>;
  onChangeCriteria?: (criteria: Criteria) => void;
}
export function ForgottenFavoritesView({
  highlightedRowKeys,
  data,
  criteria,
  onChangeCriteria,
}: {
  data: PlotRankingsOutput;
  highlightedRowKeys?: ReadonlySet<string>;
} & CriteriaControls) {
  const initial = data.forgottenFavorites.criteria;
  const [local, setLocal] = useState(initial);
  const current = onChangeCriteria
    ? forgottenFavoriteCriteria(initial, criteria)
    : local;
  const update = onChangeCriteria ?? setLocal;
  const { maxRank, minDaysSinceEaten: minDays, minComparisons } = current;
  const maxRankId = useId();
  const minDaysId = useId();
  const minComparisonsId = useId();

  const {
    forgotten,
    belowMinComparisons,
    unknownHistory,
    neverTried,
    recent,
    outsideRankCutoff,
  } = useMemo(
    () =>
      classifyForgotten(data.foodFavorites.items, {
        maxRank,
        minDaysSinceEaten: minDays,
        minComparisons,
      }),
    [data.foodFavorites.items, maxRank, minComparisons, minDays],
  );

  const isModified =
    maxRank !== initial.maxRank ||
    minDays !== initial.minDaysSinceEaten ||
    minComparisons !== initial.minComparisons;

  const longest = forgotten[0];
  const takeaway = longest
    ? `${formatCount(forgotten.length)} top-${formatCount(maxRank)} ${forgotten.length === 1 ? "recipe has" : "recipes have"} gone at least ${formatCount(minDays)} days without being eaten — longest is ${longest.target.label} (${formatCount(longest.daysSinceLastEaten ?? 0)} days).`
    : `No top-${formatCount(maxRank)} dated recipes have gone ${formatCount(minDays)}+ days without being eaten.`;

  const maxDaysBar = Math.max(minDays, longest?.daysSinceLastEaten ?? 0, 1);

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <p className="text-sm font-medium text-foreground">{takeaway}</p>
          <Row align="center" gap="sm" className="flex-wrap">
            <Row align="center" gap="xs">
              <Label
                htmlFor={maxRankId}
                className="text-xs text-muted-foreground"
              >
                Top rank ≤
              </Label>
              <NumberInput
                id={maxRankId}
                size="sm"
                min={1}
                max={200}
                step={1}
                value={maxRank}
                onValueChange={(next) => {
                  if (next !== null && Number.isFinite(next) && next >= 1) {
                    update({
                      ...current,
                      maxRank: Math.min(200, Math.round(next)),
                    });
                  }
                }}
                className="w-20"
                inputClassName="font-mono text-xs tabular-nums"
              />
            </Row>
            <Row align="center" gap="xs">
              <Label
                htmlFor={minDaysId}
                className="text-xs text-muted-foreground"
              >
                Days since eaten ≥
              </Label>
              <NumberInput
                id={minDaysId}
                size="sm"
                min={1}
                max={3650}
                step={5}
                value={minDays}
                onValueChange={(next) => {
                  if (next !== null && Number.isFinite(next) && next >= 1) {
                    update({
                      ...current,
                      minDaysSinceEaten: Math.min(3650, Math.round(next)),
                    });
                  }
                }}
                className="w-24"
                inputClassName="font-mono text-xs tabular-nums"
              />
            </Row>
            <Row align="center" gap="xs">
              <Label
                htmlFor={minComparisonsId}
                className="text-xs text-muted-foreground"
              >
                Min comparisons ≥
              </Label>
              <NumberInput
                id={minComparisonsId}
                size="sm"
                min={0}
                max={50}
                step={1}
                value={minComparisons}
                onValueChange={(next) => {
                  if (next !== null && Number.isFinite(next) && next >= 0) {
                    update({
                      ...current,
                      minComparisons: Math.min(50, Math.round(next)),
                    });
                  }
                }}
                className="w-20"
                inputClassName="font-mono text-xs tabular-nums"
              />
            </Row>
            {isModified ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  update(initial);
                }}
              >
                Reset
              </Button>
            ) : null}
          </Row>
        </Row>

        <KeyNumbers
          layout="strip"
          label="Forgotten favorites breakdown"
          items={[
            {
              id: "forgotten",
              label: "Forgotten favorites",
              value: formatCount(forgotten.length),
              context: `rank ≤ #${formatCount(maxRank)} · ≥ ${formatCount(minDays)}d · ≥ ${formatCount(minComparisons)} votes`,
            },
            {
              id: "recent",
              label: "Recently eaten",
              value: formatCount(recent),
              context:
                belowMinComparisons > 0
                  ? `< ${formatCount(minDays)}d ago · ${formatCount(belowMinComparisons)} overdue < ${formatCount(minComparisons)} votes`
                  : `< ${formatCount(minDays)}d ago`,
            },
            {
              id: "unknown",
              label: "Unknown history",
              value: formatCount(unknownHistory.length),
              context: "Ranked, no dated meal",
            },
            {
              id: "never",
              label: "Never tried",
              value: formatCount(neverTried.length),
              context: "No actual meals logged",
            },
          ]}
        />
      </Stack>

      <Panel tone="default">
        <Stack gap="sm">
          <h3 className="text-sm font-medium text-foreground">
            Overdue favorites
          </h3>
          {forgotten.length === 0 ? (
            <EmptyState
              size="inline"
              description="Try widening the top-rank cutoff or lowering the minimum days since last eaten."
            >
              No forgotten favorites match these thresholds
            </EmptyState>
          ) : (
            <StaticTable
              rows={forgotten}
              rowKey={(item) => item.target.id}
              rowClassName={(item) =>
                highlightedRowKeys?.has(item.target.id) ? "bg-well" : undefined
              }
              columns={
                [
                  {
                    id: "rank",
                    header: "Rank",
                    cellClassName: "font-mono font-medium tabular-nums",
                    cell: (item) => `#${item.rank}`,
                  },
                  {
                    id: "recipe",
                    header: "Recipe",
                    cell: (item) =>
                      item.target.entityRef ? (
                        <EntityRefLink
                          entity="recipe"
                          id={item.target.entityRef}
                          name={item.target.label}
                        />
                      ) : (
                        <span>{item.target.label}</span>
                      ),
                  },
                  {
                    id: "days",
                    header: "Days since eaten",
                    headClassName: "min-w-[160px]",
                    cell: (item) => {
                      const days = item.daysSinceLastEaten ?? 0;
                      const pct = Math.round((days / maxDaysBar) * 100);
                      return (
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="block h-2 flex-1 overflow-hidden rounded-full bg-well"
                          >
                            <span
                              className="block h-full rounded-full bg-chart-2"
                              style={{ width: `${Math.max(4, pct)}%` }}
                            />
                          </span>
                          <span className="w-14 text-right font-mono text-xs font-medium tabular-nums">
                            {formatCount(days)}d
                          </span>
                        </div>
                      );
                    },
                  },
                  {
                    id: "lastEaten",
                    header: "Last eaten",
                    numeric: true,
                    cellClassName: "text-xs text-muted-foreground",
                    cell: (item) =>
                      item.lastEatenDate
                        ? formatCalendarDay(item.lastEatenDate, "dateShort")
                        : "—",
                  },
                  {
                    id: "meals",
                    header: "Total meals",
                    numeric: true,
                    cell: (item) => formatCount(item.totalMealCount),
                  },
                  {
                    id: "cost",
                    header: "Cost / serving",
                    numeric: true,
                    cell: (item) => formatCostCents(item.costPerServingCents),
                  },
                ] satisfies StaticTableColumn<PlotFoodFavoriteItem>[]
              }
            />
          )}
        </Stack>
      </Panel>

      {unknownHistory.length > 0 || neverTried.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2">
          <HistoryListPanel
            title="Unknown meal history"
            badgeVariant="warning"
            explanation={`Ranked in comparisons, but no dated actual meal is recorded for ${data.member.name}. Kept separate from overdue favorites.`}
            items={unknownHistory}
            maxRank={maxRank}
            formatMeta={(item) =>
              `${formatCount(item.comparisons)} comparisons`
            }
          />

          <HistoryListPanel
            title="Never tried"
            badgeVariant="outline"
            explanation="No actual meals or comparisons recorded yet. Distinct from recipes with unknown meal dates."
            items={neverTried}
            maxRank={maxRank}
            formatMeta={(item) => formatCostCents(item.costPerServingCents)}
          />
        </div>
      ) : null}

      <CalculationDisclosure
        entries={[
          {
            term: "Criteria",
            detail: `Rank ≤ #${formatCount(maxRank)}, days since last actual meal ≥ ${formatCount(minDays)}, and at least ${formatCount(minComparisons)} active comparisons.`,
          },
          {
            term: "Date basis",
            detail: `Elapsed calendar days are measured as of ${formatCalendarDay(data.asOf, "dateShort")} using actual eater-scoped meals for ${data.member.name}.`,
          },
          {
            term: "Separation of missing history",
            detail:
              "Recipes ranked in comparisons with no dated meal stay in Unknown meal history; recipes with neither meals nor comparisons stay in Never tried.",
          },
          {
            term: "Pool coverage",
            detail: `${formatCount(data.foodFavorites.items.length - outsideRankCutoff)} of ${formatCount(data.foodFavorites.items.length)} recipes fall within top #${formatCount(maxRank)} (${formatCount(outsideRankCutoff)} ranked lower).`,
          },
        ]}
        exclusions={[
          `${formatCount(data.foodFavorites.coverage.skippedPortionsExcluded)} skipped portions and ${formatCount(data.foodFavorites.coverage.futurePortionsExcluded)} future planned portions are excluded from recency.`,
          ...(belowMinComparisons > 0
            ? [
                `${formatCount(belowMinComparisons)} dated overdue ${belowMinComparisons === 1 ? "recipe has" : "recipes have"} fewer than ${formatCount(minComparisons)} active comparisons and are excluded from overdue favorites.`,
              ]
            : []),
        ]}
      />
    </Stack>
  );
}
