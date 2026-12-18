import { useId, useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { NumberInput } from "~/ui/forms/number-input";
import { Badge } from "~/ui/primitives/badge";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Label } from "~/ui/primitives/label";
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
  PlotForgottenBucket,
  PlotRankingsOutput,
} from "../../../../../../../packages/schemas/src/plot-rankings";

interface ClassifiedFavorite {
  item: PlotFoodFavoriteItem;
  bucket: PlotForgottenBucket;
}

function classifyForgotten(
  items: readonly PlotFoodFavoriteItem[],
  maxRank: number,
  minDaysSinceEaten: number,
  minComparisons: number,
): {
  forgotten: ClassifiedFavorite[];
  unknownHistory: ClassifiedFavorite[];
  neverTried: ClassifiedFavorite[];
  recent: ClassifiedFavorite[];
} {
  const forgotten: ClassifiedFavorite[] = [];
  const unknownHistory: ClassifiedFavorite[] = [];
  const neverTried: ClassifiedFavorite[] = [];
  const recent: ClassifiedFavorite[] = [];

  for (const item of items) {
    if (item.rank > maxRank) continue;
    if (item.mealHistoryStatus === "never_tried") {
      neverTried.push({ item, bucket: "never_tried" });
    } else if (item.mealHistoryStatus === "unknown_history") {
      unknownHistory.push({ item, bucket: "unknown_history" });
    } else if (
      item.daysSinceLastEaten !== null &&
      item.daysSinceLastEaten >= minDaysSinceEaten &&
      item.comparisons >= minComparisons
    ) {
      forgotten.push({ item, bucket: "forgotten" });
    } else {
      recent.push({ item, bucket: "recent" });
    }
  }

  forgotten.sort(
    (a, b) =>
      (b.item.daysSinceLastEaten ?? -1) - (a.item.daysSinceLastEaten ?? -1) ||
      a.item.rank - b.item.rank,
  );
  unknownHistory.sort((a, b) => a.item.rank - b.item.rank);
  neverTried.sort((a, b) => a.item.rank - b.item.rank);
  recent.sort((a, b) => a.item.rank - b.item.rank);

  return { forgotten, unknownHistory, neverTried, recent };
}

function formatCostCents(cents: number | null): string {
  return cents === null ? "—" : formatCurrency(cents / 100);
}

/** Cross-domain analysis: Forgotten favorites — highly ranked recipes sorted by days since last eaten. */
export function ForgottenFavoritesView({ data }: { data: PlotRankingsOutput }) {
  const initial = data.forgottenFavorites.criteria;
  const [maxRank, setMaxRank] = useState<number>(initial.maxRank);
  const [minDays, setMinDays] = useState<number>(initial.minDaysSinceEaten);
  const maxRankId = useId();
  const minDaysId = useId();

  const { forgotten, unknownHistory, neverTried, recent } = useMemo(
    () =>
      classifyForgotten(
        data.foodFavorites.items,
        maxRank,
        minDays,
        initial.minComparisons,
      ),
    [data.foodFavorites.items, initial.minComparisons, maxRank, minDays],
  );

  const longest = forgotten[0]?.item;
  const takeaway = longest
    ? `${formatCount(forgotten.length)} top-${formatCount(maxRank)} ${forgotten.length === 1 ? "recipe has" : "recipes have"} gone at least ${formatCount(minDays)} days without being eaten — longest is ${longest.target.label} (${formatCount(longest.daysSinceLastEaten ?? 0)} days).`
    : `No top-${formatCount(maxRank)} dated recipes have gone ${formatCount(minDays)}+ days without being eaten.`;

  const maxDaysBar = Math.max(
    minDays,
    ...forgotten.map((entry) => entry.item.daysSinceLastEaten ?? 0),
    1,
  );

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
                    setMaxRank(Math.min(200, Math.round(next)));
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
                    setMinDays(Math.min(3650, Math.round(next)));
                  }
                }}
                className="w-24"
                inputClassName="font-mono text-xs tabular-nums"
              />
            </Row>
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
              context: `rank ≤ #${formatCount(maxRank)} · ≥ ${formatCount(minDays)}d`,
            },
            {
              id: "recent",
              label: "Recently eaten",
              value: formatCount(recent.length),
              context: `< ${formatCount(minDays)}d ago`,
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

      <Panel padding="md">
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
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Rank</TableHead>
                    <TableHead>Recipe</TableHead>
                    <TableHead className="min-w-[160px]">
                      Days since eaten
                    </TableHead>
                    <TableHead className="text-right">Last eaten</TableHead>
                    <TableHead className="text-right">Total meals</TableHead>
                    <TableHead className="text-right">Cost / serving</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {forgotten.map(({ item }) => {
                    const days = item.daysSinceLastEaten ?? 0;
                    const pct = Math.min(
                      100,
                      Math.round((days / maxDaysBar) * 100),
                    );
                    return (
                      <TableRow key={item.target.id}>
                        <TableCell className="font-mono font-medium tabular-nums">
                          #{item.rank}
                        </TableCell>
                        <TableCell>
                          {item.target.entityRef ? (
                            <EntityRefLink
                              entity="recipe"
                              id={item.target.entityRef}
                              name={item.target.label}
                            />
                          ) : (
                            <span>{item.target.label}</span>
                          )}
                        </TableCell>
                        <TableCell>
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
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                          {item.lastEatenDate
                            ? formatCalendarDay(item.lastEatenDate, "dateShort")
                            : "—"}
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums">
                          {formatCount(item.totalMealCount)}
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums">
                          {formatCostCents(item.costPerServingCents)}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </Stack>
      </Panel>

      {unknownHistory.length > 0 || neverTried.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Panel padding="md">
            <Stack gap="xs">
              <Row justify="between" align="center">
                <h3 className="text-sm font-medium text-foreground">
                  Unknown meal history
                </h3>
                <Badge variant="warning" size="sm">
                  {formatCount(unknownHistory.length)}
                </Badge>
              </Row>
              <p className="text-xs text-muted-foreground">
                Ranked in comparisons, but no dated actual meal is recorded for{" "}
                {data.member.name}. Kept separate from overdue favorites.
              </p>
              {unknownHistory.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">
                  None in the top {formatCount(maxRank)}.
                </p>
              ) : (
                <ul className="divide-y divide-hairline-soft text-xs">
                  {unknownHistory.map(({ item }) => (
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
                        {formatCount(item.comparisons)} comparisons
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Stack>
          </Panel>

          <Panel padding="md">
            <Stack gap="xs">
              <Row justify="between" align="center">
                <h3 className="text-sm font-medium text-foreground">
                  Never tried
                </h3>
                <Badge variant="outline" size="sm">
                  {formatCount(neverTried.length)}
                </Badge>
              </Row>
              <p className="text-xs text-muted-foreground">
                No actual meals or comparisons recorded yet. Distinct from
                recipes with unknown meal dates.
              </p>
              {neverTried.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">
                  None in the top {formatCount(maxRank)}.
                </p>
              ) : (
                <ul className="divide-y divide-hairline-soft text-xs">
                  {neverTried.map(({ item }) => (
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
                        {formatCostCents(item.costPerServingCents)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Stack>
          </Panel>
        </div>
      ) : null}
    </Stack>
  );
}
