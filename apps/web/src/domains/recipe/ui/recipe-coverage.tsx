import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import {
  CohortBars,
  CohortSpark,
  fillMonths,
} from "~/domains/plot/ui/month-cohorts";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { householdLocalDate } from "~/lib/household-date";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { KeyNumbers, type KeyNumber } from "~/ui/domain/key-numbers";
import { CaloriesIcon } from "~/ui/icons/calories.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { RecipeIcon } from "~/ui/icons/recipe.gen";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

/** One month-added group of the current collection (`recipe.insights`). */
interface RecipeMonth {
  month: string;
  recipes: number;
  withCalories: number;
  withServingCost: number;
  medianServingCost: number | null;
}

export function recipeTotals(months: readonly RecipeMonth[]) {
  let recipes = 0;
  let withCalories = 0;
  let withServingCost = 0;
  for (const month of months) {
    recipes += month.recipes;
    withCalories += month.withCalories;
    withServingCost += month.withServingCost;
  }
  return { recipes, withCalories, withServingCost };
}

const share = (part: number, whole: number) =>
  whole > 0 ? part / whole : null;

/**
 * The current collection grouped by the month each recipe was added: how
 * many there are, how many carry calories and a per-serving cost, and the
 * median cost per serving. Edits change these groups, so they are not a
 * history of the collection.
 */
export function RecipeCoverage() {
  const query = useQuery(recipe.insights.queryOptions({}));
  const through = householdLocalDate().slice(0, 7);
  const filled = useMemo(
    () => fillMonths(query.data?.months ?? [], through),
    [query.data, through],
  );
  const totals = useMemo(
    () => recipeTotals(query.data?.months ?? []),
    [query.data],
  );
  const series = useMemo(
    () => ({
      recipes: filled.rows.map((row) => row?.recipes ?? 0),
      calories: filled.rows.map((row) =>
        row ? share(row.withCalories, row.recipes) : null,
      ),
      cost: filled.rows.map((row) =>
        row ? share(row.withServingCost, row.recipes) : null,
      ),
      median: filled.rows.map((row) => row?.medianServingCost ?? null),
    }),
    [filled],
  );
  if (query.isError)
    return (
      <ErrorDisplay
        error={query.error}
        title="recipe coverage"
        onRetry={() => void query.refetch()}
      />
    );
  const { months } = filled;
  const spark = (
    values: readonly (number | null)[],
    label: string,
    format: (value: number) => string,
  ) => (
    <CohortSpark
      months={months}
      values={values}
      through={through}
      label={label + " by month added, last 12 months"}
      format={format}
    />
  );
  const percent = (value: number) => formatPercent(value);
  const money = (value: number) => formatCurrency(value);
  const caloriesShare = share(totals.withCalories, totals.recipes);
  const costShare = share(totals.withServingCost, totals.recipes);
  const median = query.data?.medianServingCost ?? null;
  const items: KeyNumber[] = query.data
    ? [
        {
          id: "recipes",
          label: "Recipes",
          icon: RecipeIcon,
          value: formatCount(totals.recipes),
          context: "In the collection",
          spark: spark(series.recipes, "Recipes", (v) => formatCount(v)),
        },
        {
          id: "calories",
          label: "With calories",
          icon: CaloriesIcon,
          value: caloriesShare === null ? "—" : formatPercent(caloriesShare),
          context: `${formatCount(totals.withCalories)} of ${formatCount(totals.recipes)}`,
          spark: spark(series.calories, "Share with calories", percent),
        },
        {
          id: "cost",
          label: "With serving cost",
          icon: MoneyIcon,
          value: costShare === null ? "—" : formatPercent(costShare),
          context: `${formatCount(totals.withServingCost)} of ${formatCount(totals.recipes)}`,
          spark: spark(series.cost, "Share with a serving cost", percent),
        },
        {
          id: "median-cost",
          label: "Median cost per serving",
          icon: MoneyIcon,
          money: true,
          value: median === null ? "—" : formatCurrency(median),
          context:
            totals.withServingCost > 0
              ? `Across ${formatCount(totals.withServingCost)} costed ${totals.withServingCost === 1 ? "recipe" : "recipes"}`
              : "No costed recipes yet",
          spark: spark(series.median, "Median cost per serving", money),
        },
      ]
    : [];
  return (
    <SeriesCursorProvider periods={months}>
      <Stack gap="md">
        <KeyNumbers
          layout="strip"
          label="Recipe coverage"
          items={items}
          loadingCount={query.isPending ? 4 : undefined}
        />
        {months.length > 0 && (
          <Section
            headingAs="h2"
            className="rounded-sheet border border-border bg-sheet px-3 py-3"
            title="Recipes by month added"
            caption="The current collection grouped by when each recipe was added, with how many carry calories and a serving cost."
          >
            <CohortBars
              months={months}
              values={series.recipes}
              through={through}
              label="Recipes by month added"
              format={(v) => formatCount(v)}
              total={`${formatCount(totals.recipes)} recipes`}
              detail={(i) => {
                const row = filled.rows[i];
                if (!row) return "none added";
                return (
                  `${formatCount(row.withCalories)} with calories · ` +
                  `${formatCount(row.withServingCost)} costed` +
                  (row.medianServingCost === null
                    ? ""
                    : ` · median ${formatCurrency(row.medianServingCost)}`)
                );
              }}
            />
          </Section>
        )}
      </Stack>
    </SeriesCursorProvider>
  );
}
