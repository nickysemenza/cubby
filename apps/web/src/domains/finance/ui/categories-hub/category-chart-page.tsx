import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useMemo } from "react";

import { familyChoice } from "~/domains/color/ui/color-tree-model";
import { SuggestedSpendNote } from "~/domains/expense/ui/suggested-spend";
import { AnalyticsRangeControls } from "~/domains/plot/ui/analytics-chrome";
import { useAnalyticsWindow } from "~/domains/plot/ui/use-analytics-window";
import { useCategoryHierarchy } from "~/domains/product-category/ui/use-category-hierarchy";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useLocationHierarchy } from "~/entity/hooks/use-location-hierarchy";
import { useSpendingCategories } from "~/entity/hooks/use-spending-categories";
import { Page } from "~/entity/page/page";
import { color } from "~/integrations/tanstack-query/generated/domains/color.gen";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { addSuggested } from "~/lib/suggested-spend";
import { rollupTrail, type RollupNode } from "~/ui/data-ink/rollup-tree";
import { SunburstChart } from "~/ui/data-ink/sunburst-chart";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { Picker } from "~/ui/forms/picker";

import type {
  CategoryChartSearch,
  CategoryChartTree,
} from "./category-chart-search";
import { buildColorTree, buildSpendingTree } from "./category-chart-trees";

const route = getRouteApi("/_authenticated/categories/chart");

const TREE_OPTIONS: readonly { value: CategoryChartTree; label: string }[] = [
  { value: "items", label: "Item categories" },
  { value: "spending", label: "Spending" },
  { value: "colors", label: "Colors" },
  { value: "locations", label: "Locations" },
];

const WIDTH_OPTIONS = [
  { value: "amount", label: "By amount" },
  { value: "equal", label: "Equal" },
] as const;

const counted = (one: string, many: string) => (value: number) =>
  `${formatCount(value)} ${value === 1 ? one : many}`;
const formatProducts = counted("product", "products");
const formatItems = counted("item", "items");
const formatMoney = (value: number) => formatCurrency(value, 0);

type Change = (next: Partial<CategoryChartSearch>) => void;

interface TreeProps {
  search: CategoryChartSearch;
  onChange: Change;
}

interface FanResult {
  data: RollupNode | null;
  isLoading: boolean;
  error: Error | null;
  refetch: () => void;
}

function TreeSunburst({
  search,
  onChange,
  result,
  formatValue,
  entity,
  ownLabel,
  onOpen,
  emptyMessage,
}: TreeProps & {
  result: FanResult;
  formatValue: (value: number) => string;
  entity?: "productCategory" | "spendingCategory" | "location";
  ownLabel?: string;
  onOpen?: (node: RollupNode, root: RollupNode) => void;
  emptyMessage: string;
}) {
  const navigate = useNavigate();
  const { data, isLoading, error, refetch } = result;
  return (
    <Visualization
      state={visualizationState({
        data: data ?? (isLoading || error ? undefined : null),
        isLoading,
        error,
        empty: !data?.children?.some(({ total }) => total !== 0),
        onRetry: refetch,
      })}
      message={emptyMessage}
      height={480}
    >
      {data ? (
        <SunburstChart
          root={data}
          focusId={search.focus}
          onFocus={(focus) => onChange({ focus })}
          onOpen={(node) =>
            onOpen
              ? onOpen(node, data)
              : void navigate({
                  to: "/$shortcode",
                  params: { shortcode: node.id },
                })
          }
          formatValue={formatValue}
          ownLabel={ownLabel}
          equal={search.width === "equal"}
          focusLink={
            entity
              ? ({ id, name }) => (
                  <EntityRefLink entity={entity} id={id} name={name} />
                )
              : undefined
          }
        />
      ) : null}
    </Visualization>
  );
}

function ItemsTree(props: TreeProps) {
  return (
    <TreeSunburst
      {...props}
      result={useCategoryHierarchy()}
      formatValue={formatProducts}
      entity="productCategory"
      ownLabel="In this category"
      emptyMessage="No products to display"
    />
  );
}

function LocationsTree(props: TreeProps) {
  const { data, isLoading, error, refetch } = useLocationHierarchy();
  return (
    <TreeSunburst
      {...props}
      result={{ data, isLoading, error, refetch: () => void refetch() }}
      formatValue={formatItems}
      entity="location"
      ownLabel="Held here"
      emptyMessage="No items to display"
    />
  );
}

function ColorsTree(props: TreeProps) {
  const navigate = useNavigate();
  const query = useQuery(color.colorTree.queryOptions({}));
  const data = useMemo(
    () => (query.data ? buildColorTree(query.data) : null),
    [query.data],
  );
  return (
    <div className="grid gap-4">
      <TreeSunburst
        {...props}
        result={{
          data,
          isLoading: query.isPending,
          error: query.error,
          refetch: () => void query.refetch(),
        }}
        formatValue={formatProducts}
        // A color has no page of its own, so it opens its family's tree.
        onOpen={(node, root) => {
          const family = familyChoice.safeParse(
            rollupTrail(root, node.id)[1]?.id.replace("family:", ""),
          );
          void navigate({
            to: "/categories/colors",
            search: { family: family.data },
          });
        }}
        emptyMessage="No colors to display"
      />
      <p className="text-xs text-muted-foreground">
        Counts products with a named color, once each under the color&rsquo;s
        main family. A product with only its own shade is not in the chart.
      </p>
    </div>
  );
}

function SpendingTree({ search, onChange }: TreeProps) {
  const analyticsWindow = useAnalyticsWindow({
    value: { from: search.from, to: search.to },
    onChange: ({ from, to }) => onChange({ from, to }),
    defaultRange: "1y",
  });
  const { isAllTime, dateFrom, dateTo } = analyticsWindow;
  const categories = useSpendingCategories();
  const query = useQuery({
    ...expense.analyze.queryOptions({
      // All time has no bounds, like the Sheet: undated and planned lines count.
      filters: isAllTime && !search.to ? {} : { dateFrom, dateTo },
      rowDimension: "spendingCategory",
      spendingCategoryRollup: "none",
    }),
    placeholderData: (previous) => previous,
  });
  const ready = query.data?.status === "ready" ? query.data : null;
  const data = useMemo(
    () =>
      ready && categories.isComplete
        ? buildSpendingTree(
            categories.categories.map(({ id, name, parentId }) => ({
              id,
              name,
              parentId: parentId ?? null,
            })),
            ready,
          )
        : null,
    [categories.categories, categories.isComplete, ready],
  );
  const unpriced = ready?.totals.scope.current.unpricedCount ?? 0;
  const suggested = ready?.cells.reduce<number | undefined>(
    (sum, { current }) => addSuggested(sum, current.suggestedNet),
    undefined,
  );
  return (
    <div className="grid gap-4">
      <AnalyticsRangeControls
        analyticsWindow={analyticsWindow}
        label="Spending period"
        showDates
      />
      <TreeSunburst
        search={search}
        onChange={onChange}
        result={{
          data,
          isLoading: query.isPending || categories.isLoading,
          error: query.error ?? categories.error,
          refetch: () => {
            void query.refetch();
            categories.onRetry();
          },
        }}
        formatValue={formatMoney}
        entity="spendingCategory"
        emptyMessage={
          query.data?.status === "too_large"
            ? "Too many categories for one chart. Pick a shorter period."
            : "No spending in this period"
        }
      />
      <SuggestedSpendNote amount={suggested} />
      {unpriced > 0 ? (
        <p className="text-xs text-muted-foreground">
          {formatCount(unpriced)}{" "}
          {unpriced === 1 ? "expense has" : "expenses have"} no price yet, so
          the chart leaves {unpriced === 1 ? "it" : "them"} out.
        </p>
      ) : null}
    </div>
  );
}

const TREES: Record<CategoryChartTree, (props: TreeProps) => ReactNode> = {
  items: ItemsTree,
  spending: SpendingTree,
  colors: ColorsTree,
  locations: LocationsTree,
};

export function CategoryChartPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const tree = search.tree ?? "items";
  const Tree = TREES[tree];
  const change: Change = (next) =>
    void navigate({
      search: (previous) => ({ ...previous, ...next }),
      resetScroll: false,
    });
  return (
    <Page variant="list" title="Category chart" layout="full">
      <div className="mx-auto grid w-full max-w-7xl gap-4 px-4 py-4 md:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <Picker
            mode="segmented"
            label="Tree"
            options={TREE_OPTIONS}
            value={tree}
            onValueChange={(value) => {
              const option = TREE_OPTIONS.find((item) => item.value === value);
              // Another tree has other nodes, so the zoom starts over.
              if (option) change({ tree: option.value, focus: undefined });
            }}
          />
          <Picker
            mode="segmented"
            label="Slice width"
            options={WIDTH_OPTIONS}
            value={search.width ?? "amount"}
            onValueChange={(value) =>
              change({ width: value === "equal" ? "equal" : undefined })
            }
          />
        </div>
        <Tree key={tree} search={search} onChange={change} />
      </div>
    </Page>
  );
}
