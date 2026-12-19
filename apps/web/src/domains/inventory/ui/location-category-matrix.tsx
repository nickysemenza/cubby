import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type {
  LocationShortcode,
  ProductCategoryShortcode,
} from "@cubby/schemas/identifiers";
import type { LocationTreeNode } from "@cubby/schemas/location";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";

import { LocationVisual } from "~/domains/location/ui/location-visual";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityListFor } from "~/entity/entity-list";
import { useAllEntityRecords } from "~/entity/hooks/use-all-entity-records";
import { useLocationTree } from "~/entity/hooks/use-location-tree";
import { LocationIcon } from "~/entity/presentation/location-icons";
import { inventory } from "~/integrations/tanstack-query/generated/domains/inventory.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { heatBucket } from "~/ui/data-ink/heat-scale";
import { formatCompactMatrixCurrency } from "~/ui/data-ink/matrix/matrix-export";
import { MatrixSlicePanel } from "~/ui/data-ink/matrix/matrix-slice-panel";
import {
  collectBranchIds,
  flattenMatrixTree,
  type MatrixTreeNode,
} from "~/ui/data-ink/matrix/matrix-tree";
import {
  type CrossTabFooterRow,
  RelationalMatrix,
  type RelationalMatrixColumn,
  type RelationalMatrixSelection,
} from "~/ui/data-ink/matrix/relational-matrix";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { TreeExpandAllButton } from "~/ui/data-ink/table/tree-node-cell";
import { Picker } from "~/ui/forms/picker";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  rollupLocationCategoryMatrix,
  UNCATEGORIZED_ITEM_KEY,
} from "./location-category-matrix-rollup";

type MetricMode = "entries" | "valuation";

interface FlatLocationNode {
  node: LocationTreeNode;
  parentId: LocationShortcode | null;
}

function flattenLocationTree(
  roots: readonly LocationTreeNode[],
): FlatLocationNode[] {
  const out: FlatLocationNode[] = [];
  const visit = (
    items: readonly LocationTreeNode[],
    parentId: LocationShortcode | null,
  ) => {
    for (const item of items) {
      out.push({ node: item, parentId });
      if (item.children?.length) {
        visit(item.children, item.id);
      }
    }
  };
  visit(roots, null);
  return out;
}

function LocationRowMark({ location }: { location: LocationTreeNode }) {
  const hasPhoto =
    (fieldValueOf(location.fields.displayImages)?.length ?? 0) > 0;
  if (hasPhoto) {
    return (
      <LocationVisual
        location={location}
        variant="compact"
        size={16}
        showChildCount={false}
        className="rounded-chip"
      />
    );
  }
  return (
    <LocationIcon
      type={fieldValueOf(location.fields.type)}
      product={fieldValueOf(location.fields.product)}
      size={14}
      colored
      className="shrink-0"
    />
  );
}

interface CategoryColumnData {
  id: string;
  name: string;
  emoji: string | null;
  isUncategorized: boolean;
}

const METRIC_OPTIONS = [
  { value: "entries", label: "Entries" },
  { value: "valuation", label: "Valuation" },
] as const;

const SLICE_PAGE_SIZE = 20;

function LocationCategorySliceTable({
  locationId,
  categoryRootId,
  categorySubtreeIds,
  isUncategorized,
}: {
  locationId: LocationShortcode | null;
  categoryRootId: ProductCategoryShortcode | null;
  categorySubtreeIds: readonly ProductCategoryShortcode[] | null;
  isUncategorized: boolean;
}) {
  const filters = useMemo(() => {
    const next: Record<string, unknown> = { placement: ["stock"] };
    if (locationId) {
      next.locationIdFilter = [locationId];
    }
    if (categorySubtreeIds && categorySubtreeIds.length > 0) {
      next.categoryFilter = [...categorySubtreeIds];
    }
    return next;
  }, [locationId, categorySubtreeIds]);

  const query = useQuery({
    ...entityListFor("inventory").queryOptions({
      filters: filters as never,
      pagination: {
        pageIndex: 0,
        pageSize: isUncategorized ? 100 : SLICE_PAGE_SIZE,
      },
      sort: [{ orderBy: "updatedAt", direction: "desc" }],
    }),
  });

  const rows = useMemo(() => {
    const items = query.data?.items;
    if (!items) return undefined;
    if (isUncategorized) {
      return items
        .filter((row) => !row.product.category)
        .slice(0, SLICE_PAGE_SIZE);
    }
    return items;
  }, [query.data?.items, isUncategorized]);

  const totalCount = isUncategorized
    ? rows?.length
    : query.data?.meta.totalCount;

  const inventorySearch = useMemo(() => {
    const search: Record<string, string> = {};
    if (locationId) search.locationId = locationId;
    if (categoryRootId) search.category = categoryRootId;
    return search;
  }, [locationId, categoryRootId]);

  return (
    <Stack gap="sm">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <Description className="text-xs">
          {totalCount != null && rows
            ? totalCount > rows.length
              ? `Showing ${rows.length} of ${formatCount(totalCount)} stock entries.`
              : `${formatCount(totalCount)} stock ${totalCount === 1 ? "entry" : "entries"}`
            : "Loading stock entries…"}
        </Description>
        <Link
          to="/inventory"
          search={inventorySearch}
          className="inline-flex items-center gap-1 text-link hover:underline"
        >
          Open Inventory
          <ExternalLinkIcon aria-hidden="true" className="size-3" />
        </Link>
      </div>

      {query.isError && (
        <ErrorDisplay
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      )}
      {query.isPending && <Description>Loading stock entries…</Description>}
      {rows && (
        <StaticTable
          rows={rows}
          rowKey={(row) => row.id}
          emptyMessage="No stock entries match this location and category slice."
          columns={[
            {
              id: "product",
              header: "Product",
              cell: (row) => (
                <EntityRefLink
                  entity="product"
                  id={row.product.id}
                  name={row.product.name}
                />
              ),
            },
            {
              id: "location",
              header: "Location",
              cell: (row) => (
                <EntityRefLink
                  entity="location"
                  id={row.location.id}
                  name={row.location.name}
                />
              ),
            },
            {
              id: "category",
              header: "Item category",
              cell: (row) =>
                row.product.category ? (
                  <EntityRefLink
                    entity="productCategory"
                    id={row.product.category.id}
                    name={row.product.category.name}
                  />
                ) : (
                  <Badge variant="warning" size="xs">
                    Uncategorized
                  </Badge>
                ),
            },
            {
              id: "amount",
              header: "Qty",
              headClassName: "text-right",
              cellClassName: "text-right font-mono tabular-nums",
              cell: (row) => {
                const amount = fieldValueOf(row.fields.amount);
                return amount ? `${amount.value} ${amount.unit}` : "—";
              },
            },
            {
              id: "valuation",
              header: "Value",
              headClassName: "text-right",
              cellClassName: "text-right font-mono tabular-nums",
              cell: (row) => {
                const val = fieldValueOf(row.fields.valuation);
                return val != null ? <CurrencyValue value={val} /> : "—";
              },
            },
          ]}
        />
      )}
    </Stack>
  );
}

/**
 * Interactive `Locations × Item categories` pivot matrix for `/inventory/insights`:
 * collapsible location hierarchy rows crossed with top-level item category
 * columns, backed by a bottom-docked stock table slice.
 */
export function LocationCategoryMatrix() {
  const [metricMode, setMetricMode] = useState<MetricMode>("entries");
  const [search, setSearch] = useState("");
  const [onlyWithStock, setOnlyWithStock] = useState(true);
  const [expandedOverrides, setExpandedOverrides] = useState<
    Map<string, boolean>
  >(() => new Map());
  const [selection, setSelection] = useState<RelationalMatrixSelection | null>(
    null,
  );

  const flatInput = useMemo(
    () => ({
      filters: {},
      nesting: { scope: "flat" as const },
      pagination: { pageIndex: 0, pageSize: 500 },
    }),
    [],
  );

  const locationsTreeQuery = useLocationTree();
  const categoriesQuery = useAllEntityRecords("productCategory", flatInput);
  const matrixQuery = useQuery(
    inventory.locationCategoryMatrix.queryOptions({}),
  );

  const flatLocations = useMemo(
    () => flattenLocationTree(locationsTreeQuery.data ?? []),
    [locationsTreeQuery.data],
  );

  const locationById = useMemo(
    () => new Map(flatLocations.map((entry) => [entry.node.id, entry.node])),
    [flatLocations],
  );
  const categoryById = useMemo(
    () => new Map(categoriesQuery.records.map((row) => [row.id, row])),
    [categoriesQuery.records],
  );

  const rollup = useMemo(
    () =>
      rollupLocationCategoryMatrix({
        locations: flatLocations.map((entry) => ({
          id: entry.node.id,
          parentId: entry.parentId,
        })),
        categories: categoriesQuery.records.map((row) => ({
          id: row.id,
          parentId: row.parentId ?? null,
        })),
        cells: matrixQuery.data ?? [],
      }),
    [flatLocations, categoriesQuery.records, matrixQuery.data],
  );

  const treeNodes = useMemo(
    (): MatrixTreeNode<LocationTreeNode>[] =>
      flatLocations.map((entry) => ({
        id: entry.node.id,
        parentId: entry.parentId,
        data: entry.node,
      })),
    [flatLocations],
  );

  const branchIds = useMemo(() => collectBranchIds(treeNodes), [treeNodes]);
  const defaultExpandedIds = useMemo(
    () =>
      new Set(
        treeNodes
          .filter((node) => node.parentId == null)
          .map((node) => node.id),
      ),
    [treeNodes],
  );
  const expandedIds = useMemo(() => {
    const next = new Set<string>();
    for (const id of branchIds) {
      if (expandedOverrides.get(id) ?? defaultExpandedIds.has(id)) {
        next.add(id);
      }
    }
    return next;
  }, [branchIds, expandedOverrides, defaultExpandedIds]);
  const allExpanded =
    branchIds.length > 0 && branchIds.every((id) => expandedIds.has(id));

  const queryTerm = search.trim().toLowerCase();
  const rows = useMemo(
    () =>
      flattenMatrixTree(treeNodes, {
        expandedIds,
        expandMatchingAncestors: queryTerm.length > 0,
        predicate:
          queryTerm.length > 0 || onlyWithStock
            ? (node) => {
                if (
                  queryTerm &&
                  !node.data.name.toLowerCase().includes(queryTerm) &&
                  !node.data.id.toLowerCase().includes(queryTerm)
                ) {
                  return false;
                }
                if (onlyWithStock) {
                  return (rollup.locationTotals.get(node.id)?.entries ?? 0) > 0;
                }
                return true;
              }
            : undefined,
        compare: (a, b) => {
          const aMetric = rollup.locationTotals.get(a.id);
          const bMetric = rollup.locationTotals.get(b.id);
          const aVal =
            metricMode === "valuation"
              ? (aMetric?.valuationCents ?? 0)
              : (aMetric?.entries ?? 0);
          const bVal =
            metricMode === "valuation"
              ? (bMetric?.valuationCents ?? 0)
              : (bMetric?.entries ?? 0);
          return bVal !== aVal
            ? bVal - aVal
            : a.data.name.localeCompare(b.data.name);
        },
      }),
    [
      treeNodes,
      expandedIds,
      queryTerm,
      onlyWithStock,
      metricMode,
      rollup.locationTotals,
    ],
  );

  const columns = useMemo((): RelationalMatrixColumn<CategoryColumnData>[] => {
    const orderedKeys = [...rollup.columnTotals.entries()]
      .filter(([, metric]) => metric.entries > 0)
      .toSorted(([aKey, aMetric], [bKey, bMetric]) => {
        if (aKey === UNCATEGORIZED_ITEM_KEY) return 1;
        if (bKey === UNCATEGORIZED_ITEM_KEY) return -1;
        const aVal =
          metricMode === "valuation" ? aMetric.valuationCents : aMetric.entries;
        const bVal =
          metricMode === "valuation" ? bMetric.valuationCents : bMetric.entries;
        return bVal - aVal;
      })
      .map(([key]) => key);

    return orderedKeys.map((key) => {
      if (key === UNCATEGORIZED_ITEM_KEY) {
        return {
          key,
          title: "Products without an Item category",
          exportLabel: "Uncategorized",
          data: {
            id: key,
            name: "Uncategorized",
            emoji: null,
            isUncategorized: true,
          },
        };
      }
      const cat = categoryById.get(key as ProductCategoryShortcode);
      const name = cat?.name ?? key;
      return {
        key,
        title: name,
        exportLabel: name,
        data: {
          id: key,
          name,
          emoji: cat ? (fieldValueOf(cat.fields.emoji) ?? null) : null,
          isUncategorized: false,
        },
      };
    });
  }, [rollup.columnTotals, metricMode, categoryById]);

  const footer = useMemo((): CrossTabFooterRow[] => {
    return [
      {
        key: "totals",
        label:
          metricMode === "valuation" ? "Total valuation ($)" : "Total entries",
        pinnedCell: (pinnedKey) =>
          pinnedKey === "total"
            ? metricMode === "valuation"
              ? formatCurrency(rollup.grandTotal.valuationCents / 100, 0)
              : formatCount(rollup.grandTotal.entries)
            : null,
        cell: (columnKey) => {
          const metric = rollup.columnTotals.get(columnKey);
          if (!metric || metric.entries === 0) return null;
          return metricMode === "valuation"
            ? formatCompactMatrixCurrency(metric.valuationCents / 100)
            : formatCount(metric.entries);
        },
      },
    ];
  }, [metricMode, rollup.columnTotals, rollup.grandTotal]);

  const selectedLocation = selection?.rowId
    ? (locationById.get(selection.rowId as LocationShortcode) ?? null)
    : null;
  const isUncategorizedSelection =
    selection?.columnKey === UNCATEGORIZED_ITEM_KEY;
  const selectedCategory =
    selection?.columnKey && !isUncategorizedSelection
      ? (categoryById.get(selection.columnKey as ProductCategoryShortcode) ??
        null)
      : null;
  const selectedCategorySubtree = selectedCategory
    ? ((rollup.categorySubtreeByRoot.get(selectedCategory.id) ?? [
        selectedCategory.id,
      ]) as ProductCategoryShortcode[])
    : null;

  const isLoading =
    (locationsTreeQuery.isLoading && flatLocations.length === 0) ||
    (categoriesQuery.isLoading && categoriesQuery.records.length === 0) ||
    (matrixQuery.isLoading && !matrixQuery.data);
  const error =
    locationsTreeQuery.error ?? categoriesQuery.error ?? matrixQuery.error;

  return (
    <Section
      headingAs="h2"
      className="rounded-sheet border border-border bg-sheet px-3 py-3"
      title="Locations × Item categories"
      caption="Stock rolled up across nested locations and top-level item categories. Click any cell, location, or category to inspect entries below."
    >
      <Stack gap="md">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Picker
              mode="segmented"
              label="Location matrix metric"
              options={METRIC_OPTIONS}
              value={metricMode}
              onValueChange={(value) => {
                if (value === "entries" || value === "valuation") {
                  setMetricMode(value);
                }
              }}
            />
            <Input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Filter locations…"
              className="h-8 w-52 min-w-36"
              aria-label="Filter locations"
            />
            <Button
              type="button"
              size="xs"
              variant={onlyWithStock ? "default" : "outline"}
              onClick={() => setOnlyWithStock((current) => !current)}
            >
              Only with stock
            </Button>
          </div>

          <TreeExpandAllButton
            allExpanded={allExpanded}
            hasExpandable={branchIds.length > 0}
            onToggleAll={() =>
              setExpandedOverrides(
                new Map(branchIds.map((id) => [id, !allExpanded])),
              )
            }
          />
        </div>

        {error && (
          <ErrorDisplay
            error={error}
            onRetry={() => {
              void locationsTreeQuery.refetch();
              void categoriesQuery.refetch();
              void matrixQuery.refetch();
            }}
          />
        )}

        {isLoading ? (
          <Description>Loading location × category matrix…</Description>
        ) : (
          <Stack gap="xs">
            <RelationalMatrix
              surface="card"
              caption="Locations hierarchy crossed with top-level Item categories"
              cornerLabel="Location"
              rows={rows}
              columns={columns}
              valueModeLabel={metricMode === "valuation" ? "$" : "#"}
              hasActiveFilter={queryTerm.length > 0}
              getRowExportLabel={(row) => row.data.name}
              leadingColumns={[
                {
                  key: "total",
                  header: metricMode === "valuation" ? "Total ($)" : "Total",
                  align: "right",
                  exportValue: (row) => {
                    const metric = rollup.locationTotals.get(row.id);
                    if (!metric || metric.entries === 0) return "";
                    return metricMode === "valuation"
                      ? formatCurrency(metric.valuationCents / 100, 0)
                      : formatCount(metric.entries);
                  },
                  cell: (row) => {
                    const metric = rollup.locationTotals.get(row.id);
                    if (!metric || metric.entries === 0) {
                      return (
                        <span className="text-muted-foreground opacity-55">
                          —
                        </span>
                      );
                    }
                    return metricMode === "valuation"
                      ? formatCurrency(metric.valuationCents / 100, 0)
                      : formatCount(metric.entries);
                  },
                },
              ]}
              renderRowHeader={(row) => (
                <span className="flex min-w-0 items-center gap-1.5">
                  <LocationRowMark location={row.data} />
                  <span className="truncate">{row.data.name}</span>
                </span>
              )}
              onToggleRowExpand={(id) =>
                setExpandedOverrides((current) => {
                  const next = new Map(current);
                  const currentlyExpanded =
                    current.get(id) ?? defaultExpandedIds.has(id);
                  next.set(id, !currentlyExpanded);
                  return next;
                })
              }
              renderColumnHeader={(col) => (
                <span className="inline-flex min-w-0 items-center gap-1">
                  {col.data.emoji && (
                    <span aria-hidden="true">{col.data.emoji}</span>
                  )}
                  <span className="truncate">{col.data.name}</span>
                </span>
              )}
              getCell={(row, col) => {
                const metric = rollup.splitsByLocation
                  .get(row.id)
                  ?.get(col.key);
                if (!metric || metric.entries === 0) return null;
                const isUnvaluedOnly =
                  metricMode === "valuation" && metric.valuationCents <= 0;
                const label =
                  metricMode === "valuation"
                    ? isUnvaluedOnly
                      ? "—"
                      : formatCompactMatrixCurrency(metric.valuationCents / 100)
                    : formatCount(metric.entries);
                const exportText =
                  metricMode === "valuation"
                    ? isUnvaluedOnly
                      ? `${formatCount(metric.entries)} unvalued`
                      : formatCurrency(metric.valuationCents / 100, 0)
                    : formatCount(metric.entries);
                const numericValue =
                  metricMode === "valuation"
                    ? metric.valuationCents / 100
                    : metric.entries;
                const bucket =
                  col.data.isUncategorized || isUnvaluedOnly
                    ? undefined
                    : metricMode === "valuation"
                      ? heatBucket(
                          metric.valuationCents,
                          rollup.maxValuationCents,
                        )
                      : heatBucket(metric.entries, rollup.maxEntries);
                return {
                  content: label,
                  exportText,
                  numericValue,
                  tone: col.data.isUncategorized
                    ? "warning"
                    : isUnvaluedOnly
                      ? "muted"
                      : undefined,
                  heatBucket: bucket,
                  title: `${row.data.name} × ${col.data.name}: ${formatCount(metric.entries)} entries · ${formatCurrency(metric.valuationCents / 100, 2, { fixedCents: true })}${metric.unvalued > 0 ? ` (${formatCount(metric.unvalued)} unvalued)` : ""}`,
                  ariaLabel: `${row.data.name} in ${col.data.name}: ${exportText}`,
                };
              }}
              selection={selection}
              onClearSelection={() => setSelection(null)}
              onSelect={(next) =>
                setSelection((current) =>
                  current &&
                  current.rowId === next.rowId &&
                  current.columnKey === next.columnKey
                    ? null
                    : next,
                )
              }
              footer={footer}
              emptyMessage="No locations match the current filter."
            />
            {metricMode === "valuation" && rollup.grandTotal.unvalued > 0 && (
              <p className="text-xs text-muted-foreground">
                · none · — unvalued (excludes{" "}
                <span className="font-mono tabular-nums">
                  {formatCount(rollup.grandTotal.unvalued)}
                </span>{" "}
                unvalued)
              </p>
            )}
          </Stack>
        )}

        {selection && (selection.rowId || selection.columnKey) && (
          <MatrixSlicePanel
            title={
              <span className="flex flex-wrap items-center gap-1.5">
                {selectedLocation ? (
                  <EntityRefLink
                    entity="location"
                    id={selectedLocation.id}
                    name={selectedLocation.name}
                  />
                ) : (
                  <Badge variant="secondary" size="sm">
                    All locations
                  </Badge>
                )}
                <span aria-hidden="true" className="text-muted-foreground">
                  ×
                </span>
                {selectedCategory ? (
                  <EntityRefLink
                    entity="productCategory"
                    id={selectedCategory.id}
                    name={selectedCategory.name}
                  />
                ) : isUncategorizedSelection ? (
                  <Badge variant="warning" size="sm">
                    Uncategorized
                  </Badge>
                ) : (
                  <Badge variant="secondary" size="sm">
                    All item categories
                  </Badge>
                )}
              </span>
            }
            onClose={() => setSelection(null)}
          >
            <LocationCategorySliceTable
              key={`${selection.rowId ?? "*"}:${selection.columnKey ?? "*"}`}
              locationId={selectedLocation?.id ?? null}
              categoryRootId={selectedCategory?.id ?? null}
              categorySubtreeIds={selectedCategorySubtree}
              isUncategorized={isUncategorizedSelection}
            />
          </MatrixSlicePanel>
        )}
      </Stack>
    </Section>
  );
}
