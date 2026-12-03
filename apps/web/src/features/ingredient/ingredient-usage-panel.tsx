import type { CookbookShortcode } from "@cubby/schemas/identifiers";
import type { IngredientUsageRow } from "@cubby/schemas/ingredient-usage";
import { hashKey, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { StaticTable } from "~/ui/data-table/static-table";
import { QuerySection } from "~/ui/feedback/query-section";
import { Stack } from "~/ui/layout/stack";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Description } from "~/ui/text/description";
import {
  Visualization,
  visualizationState,
} from "~/ui/visualizations/visualization";

import { IngredientUsageChart } from "./ingredient-usage-chart";

/**
 * Per-cookbook (or all-cookbooks) ingredient usage: a histogram of the most-used
 * ingredients plus a full table of how many recipes use each.
 *
 * With `limit` set (the homepage panel), the table is dropped entirely — its top
 * rows would duplicate the histogram's ranking — and the chart is capped to
 * `limit` bars with a "view all" footer link instead.
 */
export function IngredientUsagePanel({
  cookbookId,
  limit,
}: {
  cookbookId?: CookbookShortcode;
  /** Compact mode: cap the chart to `limit` bars, skip the table. */
  limit?: number;
}) {
  const options = recipe.getIngredientUsage.queryOptions({ cookbookId });
  return (
    <QuerySection
      key={hashKey(options.queryKey)}
      title="ingredient usage"
      fallback={<UsagePlaceholder compact={limit != null} />}
    >
      <UsageRead options={options} limit={limit} />
    </QuerySection>
  );
}

function UsageRead({
  options,
  limit,
}: {
  options: ReturnType<typeof recipe.getIngredientUsage.queryOptions>;
  limit?: number;
}) {
  const { data, error, refetch } = useSuspenseQuery(options);

  return (
    <Visualization
      state={visualizationState({
        data,
        isLoading: false,
        error,
        empty: !data.rows.length,
        onRetry: () => void refetch(),
      })}
      message="No ingredient usage to show"
      subMessage="Add recipes with ingredients to see usage counts"
      height={400}
    >
      <UsageContent rows={data.rows} limit={limit} />
    </Visualization>
  );
}

/** The chart's box, then the top-ingredient links or the table's rows. */
function UsagePlaceholder({ compact }: { compact: boolean }) {
  return (
    <Stack gap={compact ? "sm" : "lg"} aria-busy="true">
      <Skeleton className="h-[300px] w-full" />
      {compact ? (
        <div className="flex gap-1 border border-[var(--border)] p-1">
          {["w-24", "w-20", "w-28"].map((width) => (
            <Skeleton key={width} className={`h-5 ${width}`} />
          ))}
        </div>
      ) : (
        <div className="border border-[var(--border)] px-3">
          {Array.from({ length: 4 }, (_, row) => (
            <div
              key={row}
              className="grid grid-cols-[minmax(0,1fr)_4rem_5rem] items-center gap-4 border-b border-border py-2.5 last:border-b-0"
            >
              <Skeleton className={row % 2 ? "h-3 w-2/5" : "h-3 w-3/5"} />
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-full" />
            </div>
          ))}
        </div>
      )}
    </Stack>
  );
}

function UsageContent({
  rows,
  limit,
}: {
  rows: IngredientUsageRow[];
  limit?: number;
}) {
  if (limit != null) {
    const topIngredients = [...rows]
      .sort((a, b) => b.recipeCount - a.recipeCount)
      .slice(0, Math.min(limit, 3));

    return (
      <Stack gap="sm">
        <IngredientUsageChart rows={rows} maxBars={limit} />
        <nav
          aria-label="Top recipe ingredients"
          className="flex flex-wrap gap-1 border border-[var(--border)] p-1"
        >
          {topIngredients.map((row) => (
            <Link
              key={row.ingredientId}
              to="/ingredients/$shortcode"
              params={{ shortcode: row.ingredientId }}
              className="inline-flex min-h-11 items-center px-2 text-xs text-primary hover:underline sm:min-h-0"
            >
              {row.name} ({row.recipeCount})
            </Link>
          ))}
        </nav>
        {rows.length > limit && (
          <Link
            to="/ingredients"
            className="inline-flex min-h-11 items-center text-xs text-primary hover:underline sm:min-h-0"
          >
            View all {rows.length} ingredients →
          </Link>
        )}
      </Stack>
    );
  }

  return (
    <Stack gap="lg">
      <IngredientUsageChart rows={rows} />
      {rows.length > 25 && (
        <Description size="xs">
          Chart shows the top 25 of {rows.length} ingredients; full list below.
        </Description>
      )}

      <UsageTable rows={rows} />
    </Stack>
  );
}

function UsageTable({ rows }: { rows: IngredientUsageRow[] }) {
  return (
    <StaticTable
      rows={rows}
      rowKey={(row) => row.ingredientId}
      containerClassName="border border-[var(--border)]"
      className="min-w-[26rem] table-auto"
      columns={[
        {
          id: "ingredient",
          header: "Ingredient",
          cellClassName: "whitespace-normal",
          cell: (row) => (
            <Link
              to="/ingredients/$shortcode"
              params={{ shortcode: row.ingredientId }}
              className="hover:underline"
            >
              {row.name}
            </Link>
          ),
        },
        {
          id: "recipes",
          header: "Recipes",
          headClassName: "text-right",
          cellClassName: "text-right tabular-nums",
          cell: (row) => row.recipeCount,
        },
        {
          id: "share",
          header: "% of recipes",
          headClassName: "text-right",
          cellClassName: "text-right text-muted-foreground tabular-nums",
          cell: (row) => `${row.sharePercent}%`,
        },
      ]}
    />
  );
}
