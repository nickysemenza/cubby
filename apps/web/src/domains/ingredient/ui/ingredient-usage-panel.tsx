import type { CookbookShortcode } from "@cubby/schemas/identifiers";
import type { IngredientUsageRow } from "@cubby/schemas/ingredient-usage";
import {
  hashKey,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import {
  type CustomSectionPlace,
  useReportSectionLoad,
} from "~/entity/entity-detail/detail-slots";
import { HeldRows } from "~/entity/entity-detail/page/held-rows";
import { overviewRows } from "~/entity/entity-detail/plan/plan-detail-page";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { createImageColumn } from "~/entity/table/column-helpers";
import {
  ListWorkbench,
  useBoundedListWorkbench,
} from "~/entity/table/list-workbench";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { formatCount, formatPercent } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { QuerySection } from "~/ui/primitives/query-section";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Stack } from "~/ui/surfaces/stack";

import { IngredientUsageChart } from "./ingredient-usage-chart";

type UsageTableRow = IngredientUsageRow & { id: string };

const helper = createCubbyColumnHelper<UsageTableRow>();

/** The most-used ingredients as a chart, with the way to the full list. */
export function IngredientUsagePanel({
  cookbookId,
  limit,
}: {
  cookbookId?: CookbookShortcode;
  /** Bars in the chart. */
  limit: number;
}) {
  const options = recipe.getIngredientUsage.queryOptions({ cookbookId });
  return (
    <QuerySection
      key={hashKey(options.queryKey)}
      title="ingredient usage"
      fallback={<UsagePlaceholder />}
    >
      <UsageRead options={options} limit={limit} />
    </QuerySection>
  );
}

/**
 * Every ingredient one cookbook's recipes use. The overview lists the first
 * few; the full view adds the chart.
 */
export function IngredientUsageList({
  cookbookId,
  place,
}: {
  cookbookId: CookbookShortcode;
  place: CustomSectionPlace;
}) {
  const { data, isPending, error, refetch } = useQuery(
    recipe.getIngredientUsage.queryOptions({ cookbookId }),
  );
  const count = data?.rows.length;
  useReportSectionLoad(place, {
    state: isPending
      ? "pending"
      : count === undefined
        ? "error"
        : count === 0
          ? "empty"
          : "ready",
    count,
    error: error ?? undefined,
    retry: () => void refetch(),
  });
  if (isPending) return <LoadingLine label="Loading ingredients…" />;
  // The section says what failed and offers the retry.
  if (data === undefined) return null;
  if (place.rows !== null) {
    const drawn = overviewRows(place.rows, data.rows.length);
    if (drawn === null) return <UsageTable rows={data.rows} />;
    return (
      <UsageTable
        rows={data.rows.slice(0, drawn)}
        heldRows={{
          note: <HeldRows drawn={drawn} total={data.rows.length} />,
          total: data.rows.length,
        }}
      />
    );
  }
  return (
    <Stack gap="lg">
      <IngredientUsageChart rows={data.rows} />
      <UsageTable rows={data.rows} />
    </Stack>
  );
}

function UsageRead({
  options,
  limit,
}: {
  options: ReturnType<typeof recipe.getIngredientUsage.queryOptions>;
  limit: number;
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

/** The chart's box, then the top-ingredient links. */
function UsagePlaceholder() {
  return (
    <output aria-busy="true" className="block">
      <Stack gap="sm">
        <span className="sr-only">Loading ingredient usage…</span>
        <Skeleton className="h-[300px] w-full" />
        <div className="flex gap-1 border border-border p-1">
          {["w-24", "w-20", "w-28"].map((width) => (
            <Skeleton key={width} className={`h-5 ${width}`} />
          ))}
        </div>
      </Stack>
    </output>
  );
}

function UsageContent({
  rows,
  limit,
}: {
  rows: IngredientUsageRow[];
  limit: number;
}) {
  const topIngredients = [...rows]
    .sort((a, b) => b.recipeCount - a.recipeCount)
    .slice(0, Math.min(limit, 3));

  return (
    <Stack gap="sm">
      <IngredientUsageChart rows={rows} maxBars={limit} />
      <nav
        aria-label="Top recipe ingredients"
        className="flex flex-wrap gap-1 border border-border p-1"
      >
        {topIngredients.map((row) => (
          <EntityRefLink
            key={row.ingredientId}
            entity="ingredient"
            id={row.ingredientId}
            name={row.name}
            qualifier={`(${formatCount(row.recipeCount)})`}
          />
        ))}
      </nav>
      {rows.length > limit && (
        <Link
          to="/ingredients"
          className="inline-flex items-center gap-1 text-xs text-link hover:underline pointer-coarse:min-h-11"
        >
          View all {formatCount(rows.length)} ingredients{" "}
          <span aria-hidden>→</span>
        </Link>
      )}
    </Stack>
  );
}

function UsageTable({
  rows,
  heldRows,
}: {
  rows: IngredientUsageRow[];
  heldRows?: { note: ReactNode; total: number | undefined };
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("ingredient");

  const embeddedColumns = useMemo(
    () =>
      entityMetadata(queryClient, "ingredient").summary.list.embeddedColumns ??
      [],
    [queryClient],
  );

  const tableRows = useMemo<UsageTableRow[]>(
    () => rows.map((row) => ({ ...row, id: row.ingredientId })),
    [rows],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<UsageTableRow>((add) => {
        add(
          createImageColumn(helper, {
            imageRef: (row) => ({
              entityKind: "ingredient",
              entityId: row.ingredientId,
            }),
          }),
        );
        add(
          helper.accessor("name", {
            id: "name",
            header: "Ingredient",
            cell: ({ row }) => (
              <EntityRefLink
                entity="ingredient"
                id={row.original.ingredientId}
                name={row.original.name}
              />
            ),
          }),
        );
        createEntityDisplayColumns<UsageTableRow>(
          queryClient,
          "ingredient",
          helper,
          undefined,
          {
            only: embeddedColumns,
            skipSpecialized: true,
          },
        ).visit(add);
        add(
          helper.accessor("recipeCount", {
            id: "recipeCount",
            header: "Recipes",
            meta: { numeric: true },
            cell: ({ getValue }) => (
              <span className="font-mono tabular-nums">
                {formatCount(getValue())}
              </span>
            ),
          }),
        );
        add(
          helper.accessor("sharePercent", {
            id: "sharePercent",
            header: "% of recipes",
            meta: { numeric: true },
            cell: ({ getValue }) => (
              <span className="font-mono text-muted-foreground tabular-nums">
                {formatPercent(getValue() / 100, { maximumFractionDigits: 1 })}
              </span>
            ),
          }),
        );
      }),
    [embeddedColumns, queryClient],
  );

  const workbench = useBoundedListWorkbench({
    entity: "ingredient",
    data: tableRows,
    columns,
    getRowId: (row) => row.id,
  });

  return (
    <ListWorkbench
      model={workbench}
      mode="embedded"
      toolbarMode="none"
      showColumnMenu={false}
      ariaLabel="Ingredients used"
      heldRows={heldRows}
    />
  );
}
