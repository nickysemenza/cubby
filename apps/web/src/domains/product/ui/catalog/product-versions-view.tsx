import type { ProductVersion } from "@cubby/schemas/product-group";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useMemo,
  useState,
} from "react";

import {
  ComparisonFact,
  ComparisonGroupBand,
  ComparisonStock,
  LastPaidCell,
  UnitPriceCell,
} from "~/domains/product/ui/product-comparison-cells";
import {
  comparisonFactLabels,
  comparisonFacts,
  comparisonPricePositions,
} from "~/domains/product/ui/product-comparison-model";
import { ProductPurchasedCell } from "~/domains/product/ui/product-purchased";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";
import { getEntityFilters } from "~/entity/filter-manifest";
import { useEntityPreview } from "~/entity/hooks/use-entity-preview";
import { useProductCategories } from "~/entity/hooks/use-product-categories";
import { useEntityMetadata } from "~/entity/metadata";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { formatCount, formatUnits } from "~/lib/number-format";
import { toggleInSet } from "~/lib/toggle-in-set";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { TreeOutline } from "~/ui/data-ink/tree-outline";
import { Picker } from "~/ui/forms/picker";
import { SearchField } from "~/ui/forms/search-field";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { NoneValue } from "~/ui/primitives/none-value";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Panel } from "~/ui/surfaces/panel";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { CatalogPhoto } from "./catalog-photo";
import { OtherFiltersNotice } from "./other-filters-notice";
import {
  ALL_VERSION_CATEGORIES,
  searchVersionCategories,
  versionCategoryNavigation,
} from "./product-versions-categories";
import {
  analyzeVersionsSearch,
  type VersionEntry,
  type VersionsSort,
  versionsBrandOptions,
  versionsSections,
  versionsShow,
} from "./product-versions-model";

const SHOW_OPTIONS = [
  { value: "all", label: "All" },
  { value: "onHand", label: "On hand" },
  { value: "missing", label: "Missing details" },
] as const;

const SORT_OPTIONS = [
  { value: "default", label: "Version order" },
  { value: "lastPaid", label: "Last paid ↑" },
  { value: "unitPrice", label: "Unit price ↑" },
] as const;

type VersionRow = Extract<VersionEntry, { kind: "version" }>;

function versionCountText(shown: number, total: number) {
  const totalLabel = countLabel(total, "version", { formatted: true });
  return shown === total
    ? totalLabel
    : `${formatCount(shown)} of ${totalLabel}`;
}

function VersionsTable({
  title,
  entries,
  showMissing,
  selectedId,
  isGroupOpen,
  onToggleGroup,
  onOpen,
}: {
  readonly title: string;
  readonly entries: readonly VersionEntry[];
  readonly showMissing: boolean;
  readonly selectedId: string | null;
  readonly isGroupOpen: (id: string) => boolean;
  readonly onToggleGroup: (id: string) => void;
  readonly onOpen: (version: ProductVersion) => void;
}) {
  const { factsById, labels, positions, hasUnitPrice } = useMemo(() => {
    const factsById = new Map<string, ReturnType<typeof comparisonFacts>>();
    const positions = new Map<
      string,
      ReturnType<typeof comparisonPricePositions>
    >();
    let hasUnitPrice = false;
    for (const entry of entries) {
      if (entry.kind === "group") {
        positions.set(
          entry.group.id,
          comparisonPricePositions(entry.group.versions),
        );
      } else {
        const { id, facts, specs, unitPrice } = entry.version;
        factsById.set(id, comparisonFacts(facts, specs));
        hasUnitPrice ||= unitPrice != null;
      }
    }
    return {
      factsById,
      labels: comparisonFactLabels(factsById.values()),
      positions,
      hasUnitPrice,
    };
  }, [entries]);

  const openCell = (entry: VersionRow): ComponentProps<"td"> => ({
    onClick: (event) => {
      if (event.target instanceof Element && event.target.closest("a, button"))
        return;
      onOpen(entry.version);
    },
  });

  const versionColumn = (
    column: Omit<StaticTableColumn<VersionEntry>, "cell" | "cellProps"> & {
      cell: (entry: VersionRow) => ReactNode;
    },
  ): StaticTableColumn<VersionEntry> => ({
    ...column,
    cellProps: (entry) => (entry.kind === "group" ? null : openCell(entry)),
    cell: (entry) => (entry.kind === "group" ? null : column.cell(entry)),
  });

  const columns: StaticTableColumn<VersionEntry>[] = [
    {
      id: "version",
      header: "Version",
      headClassName: "max-sm:sticky max-sm:left-0 max-sm:z-20 max-sm:bg-card",
      cellProps: (entry) => {
        if (entry.kind === "group")
          return {
            colSpan: columns.length,
            className: "h-auto bg-well px-2 py-0 whitespace-normal",
          };
        return {
          ...openCell(entry),
          className: cn(
            "max-w-56 min-w-36 py-1 whitespace-normal max-sm:sticky max-sm:left-0 max-sm:z-10 max-sm:border-r max-sm:border-hairline-soft max-sm:bg-card max-sm:group-hover/row:bg-row-hover",
            selectedId === entry.version.id &&
              "max-sm:bg-[var(--row-selected)] max-sm:group-hover/row:bg-[var(--row-selected)]",
          ),
        };
      },
      cell: (entry) => {
        if (entry.kind === "group") {
          const { group, shown, onHandUnits } = entry;
          const open = isGroupOpen(group.id);
          const detail = `${versionCountText(shown, group.versions.length)}${onHandUnits ? ` · ${formatUnits(onHandUnits)} on hand` : ""}`;
          return (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => onToggleGroup(group.id)}
              className="sticky left-2 inline-flex min-h-11 items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring sm:min-h-8"
            >
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-3 shrink-0 text-muted-foreground transition-transform duration-(--brand-motion-fast) ease-cozy motion-reduce:transition-none",
                  open && "rotate-90",
                )}
              />
              <ComparisonGroupBand title={group.title} detail={detail} />
            </button>
          );
        }
        const { id, name, label, missing, imageUrl } = entry.version;
        const hasFacts = (factsById.get(id)?.size ?? 0) > 0;
        return (
          <div className="flex min-w-0 items-center gap-2">
            <CatalogPhoto src={imageUrl} alt={name} size="small" />
            <span className="min-w-0 flex-1" title={name}>
              <EntityRefLink
                entity="product"
                id={id}
                name={hasFacts || missing.length ? name : (label ?? name)}
                bare
                className="text-sm whitespace-normal [&>span]:line-clamp-2 [&>span]:whitespace-normal"
              />
              {showMissing && missing.length > 0 ? (
                <span className="block text-xs text-muted-foreground">
                  No {missing.join(" or ").toLowerCase()}
                </span>
              ) : null}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={`Inspect ${name}`}
              onClick={() => onOpen(entry.version)}
              className="shrink-0 opacity-0 transition-opacity duration-(--brand-motion-fast) ease-cozy group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
            >
              <ChevronRightIcon aria-hidden className="size-3.5" />
            </Button>
          </div>
        );
      },
    },
    ...labels.map((label) =>
      versionColumn({
        id: `fact:${label}`,
        header: label,
        numeric: label === "Per pack",
        cell: ({ version }) => {
          const value = factsById.get(version.id)?.get(label);
          return value ? (
            <ComparisonFact label={label} value={value} color={version.color} />
          ) : (
            <NoneValue />
          );
        },
      }),
    ),
    versionColumn({
      id: "onHand",
      header: "On hand",
      numeric: true,
      cell: ({ version }) => <ComparisonStock product={version} />,
    }),
    versionColumn({
      id: "purchased",
      header: "Purchased",
      align: "right",
      cell: ({ version }) => (
        <ProductPurchasedCell purchased={version.purchased} />
      ),
    }),
    versionColumn({
      id: "lastPaid",
      header: "Last paid",
      align: "right",
      headClassName: "min-w-24",
      cell: ({ version, group }) => (
        <LastPaidCell
          price={version.lastPaid?.price ?? null}
          date={version.lastPaid?.date}
          position={positions.get(group.id)?.lastPaid.get(version.id)}
        />
      ),
    }),
    ...(hasUnitPrice
      ? [
          versionColumn({
            id: "unitPrice",
            header: "Unit price",
            align: "right",
            cell: ({ version, group }) => (
              <UnitPriceCell
                label={version.unitPrice?.label}
                position={positions.get(group.id)?.unitPrice.get(version.id)}
              />
            ),
          }),
        ]
      : []),
  ];

  return (
    <Panel tone="default" flush className="max-w-full min-w-0">
      <StaticTable
        aria-label={title}
        rows={entries.filter(
          (entry) => entry.kind === "group" || isGroupOpen(entry.group.id),
        )}
        columns={columns}
        rowKey={(entry) =>
          entry.kind === "group"
            ? `group:${entry.group.id}`
            : `version:${entry.version.id}`
        }
        rowClassName={(entry) =>
          entry.kind === "group"
            ? "bg-well hover:bg-well"
            : cn(
                "cursor-pointer bg-card hover:bg-row-hover",
                selectedId === entry.version.id &&
                  "bg-[var(--row-selected)] hover:bg-[var(--row-selected)]",
              )
        }
      />
    </Panel>
  );
}

const NO_CATEGORY_BRANCHES: ReadonlySet<string> = new Set();

/** Products › Versions: open group comparisons alongside the category outline. */
export const ProductVersionsListSlot: ListSlotComponent = ({
  search,
  navigate,
}) => {
  const queryClient = useQueryClient();
  useEntityMetadata("product");
  const versionsQuery = useQuery(productOperations.versions.queryOptions());
  const groups = versionsQuery.data?.groups;
  const { categories } = useProductCategories();
  const [categoryQuery, setCategoryQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>();
  const [sort, setSort] = useState<VersionsSort>("default");
  const [groupDisclosure, setGroupDisclosure] = useState({
    openByDefault: true,
    exceptions: new Set<string>(),
  });

  const show = versionsShow(search);
  const {
    brandId,
    categoryId,
    includeCategoryDescendants,
    hasOtherFilters,
    clearOtherFiltersPatch,
  } = useMemo(
    () =>
      analyzeVersionsSearch(search, getEntityFilters(queryClient, "product")),
    [queryClient, search],
  );
  const brands = useMemo(() => versionsBrandOptions(groups ?? []), [groups]);
  const filteredSections = useMemo(
    () => versionsSections(groups ?? [], { show, brandId, sort }),
    [brandId, groups, show, sort],
  );
  const categoryNavigation = useMemo(
    () =>
      versionCategoryNavigation(
        categories,
        filteredSections,
        categoryId,
        includeCategoryDescendants,
      ),
    [categories, categoryId, filteredSections, includeCategoryDescendants],
  );
  const { branches, ancestors } = categoryNavigation;
  const sections = useMemo(
    () =>
      categoryId === null
        ? filteredSections
        : filteredSections.filter(({ id }) =>
            includeCategoryDescendants
              ? ancestors(id).has(categoryId)
              : id === categoryId,
          ),
    [ancestors, categoryId, filteredSections, includeCategoryDescendants],
  );
  const searchTerm = categoryQuery.trim().toLocaleLowerCase();
  const categoryMatches = useMemo(
    () =>
      searchTerm
        ? searchVersionCategories(categoryNavigation.nodes, searchTerm)
        : null,
    [categoryNavigation.nodes, searchTerm],
  );
  const expandedIds = expanded ?? branches;
  const categorySelection = categoryId ?? ALL_VERSION_CATEGORIES;
  const selectCategory = (id: string) =>
    navigate({
      category: id === ALL_VERSION_CATEGORIES ? undefined : id,
      ...(id !== categoryId && { includeSubProductCategories: undefined }),
    });

  const isGroupOpen = useCallback(
    (id: string) =>
      groupDisclosure.openByDefault !== groupDisclosure.exceptions.has(id),
    [groupDisclosure],
  );
  const toggleGroup = useCallback(
    (id: string) =>
      setGroupDisclosure((current) => ({
        ...current,
        exceptions: toggleInSet(current.exceptions, id),
      })),
    [],
  );
  const hasOpenGroups = sections.some(({ entries }) =>
    entries.some(
      (entry) => entry.kind === "group" && isGroupOpen(entry.group.id),
    ),
  );
  const hasExpandedBranches = [...branches].some((id) => expandedIds.has(id));

  const preview = useEntityPreview("product", {
    responsiveInspector: true,
    mobileBehavior: "sheet",
  });
  const handleOpen = useCallback(
    ({ id, name }: ProductVersion) =>
      preview.onRowClick({ id, original: { id, name } }),
    [preview],
  );

  if (versionsQuery.isPending)
    return <ListLoadingSkeleton label="Loading versions…" />;
  if (versionsQuery.isError)
    return <QueryError query={versionsQuery} title="versions" />;
  if (versionsQuery.data.groups.length === 0)
    return (
      <EmptyState size="inline">
        No products are grouped as versions yet.
      </EmptyState>
    );

  return (
    <FloatingInspectorLayout
      panel={preview.floatingInspector}
      title={preview.preview?.name ?? "Product"}
      onClose={preview.closePreview}
    >
      <div
        data-slot="product-versions-view"
        className="flex w-full max-w-7xl min-w-0 gap-4 max-md:pt-2"
      >
        <aside className="sticky top-[calc(var(--app-chrome-top,0px)+0.5rem)] hidden max-h-[calc(100dvh-var(--app-chrome-top,0px)-var(--app-chrome-bottom,0px)-1rem)] w-56 shrink-0 flex-col self-start border-r border-hairline-soft pr-2 lg:flex">
          <div className="flex items-center justify-between gap-1 px-2">
            <h2 className="text-xs font-semibold text-foreground">
              Categories
            </h2>
            {!categoryMatches && branches.size > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="px-1.5 text-2xs"
                aria-label={
                  hasExpandedBranches
                    ? "Collapse all categories"
                    : "Expand all categories"
                }
                onClick={() =>
                  setExpanded(
                    hasExpandedBranches ? NO_CATEGORY_BRANCHES : undefined,
                  )
                }
              >
                {hasExpandedBranches ? "Collapse all" : "Expand all"}
              </Button>
            ) : null}
          </div>
          <SearchField
            label="Search categories"
            value={categoryQuery}
            onChange={setCategoryQuery}
            className="my-1 min-w-0 shrink-0"
          />
          <div className="min-h-0 overflow-y-auto overscroll-contain [&_[data-tree-action]>span]:overflow-visible [&_[data-tree-action]>span]:py-1 [&_[data-tree-action]>span]:wrap-anywhere [&_[data-tree-action]>span]:whitespace-normal">
            <TreeOutline
              nodes={categoryMatches?.nodes ?? categoryNavigation.nodes}
              query={categoryQuery}
              label="Version categories"
              expandedIds={categoryMatches?.expandedIds ?? expandedIds}
              locked={categoryMatches !== null}
              onToggle={(id) =>
                setExpanded((current) => toggleInSet(current ?? branches, id))
              }
              selectedId={categorySelection}
              onSelect={selectCategory}
              renderTrailing={({ data }) => (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {formatCount(data.count)}
                </span>
              )}
            />
            {categoryMatches?.nodes.length === 0 ? (
              <p className="px-2 pb-2 text-xs text-muted-foreground">
                No matching categories.
              </p>
            ) : null}
          </div>
        </aside>
        <Stack gap="lg" className="min-w-0 flex-1">
          {hasOtherFilters ? (
            <OtherFiltersNotice
              onClear={() => navigate(clearOtherFiltersPatch)}
            >
              Versions can be narrowed to one brand and one category, not by
              search or other filters.
            </OtherFiltersNotice>
          ) : null}
          <div className="grid grid-cols-2 items-center gap-2 sm:flex sm:flex-wrap">
            <Picker
              mode="segmented"
              className="col-span-2"
              label="Show versions"
              value={show}
              onValueChange={(next) => {
                if (next)
                  navigate({ versions: next === "all" ? undefined : next });
              }}
              options={SHOW_OPTIONS}
            />
            <Picker
              label="Category"
              compact
              className="w-full min-w-0 sm:w-44 lg:hidden"
              value={categorySelection}
              onValueChange={(next) =>
                selectCategory(next ?? ALL_VERSION_CATEGORIES)
              }
              options={categoryNavigation.options}
            />
            <Picker
              label="Brand"
              placeholder="Brand"
              compact
              clearable
              className="w-full min-w-0 sm:w-36"
              value={brandId}
              onValueChange={(next) => navigate({ brandId: next ?? undefined })}
              options={brands}
            />
            <Picker
              label="Sort versions"
              compact
              className="w-full min-w-0 sm:w-36"
              value={sort}
              onValueChange={(next) =>
                setSort(
                  next === "lastPaid" || next === "unitPrice"
                    ? next
                    : "default",
                )
              }
              options={SORT_OPTIONS}
            />
            {sections.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="max-sm:min-h-11"
                onClick={() =>
                  setGroupDisclosure({
                    openByDefault: !hasOpenGroups,
                    exceptions: new Set(),
                  })
                }
              >
                {hasOpenGroups ? "Collapse groups" : "Expand groups"}
              </Button>
            ) : null}
          </div>
          {sections.length === 0 ? (
            <EmptyState
              size="inline"
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    navigate({
                      versions: undefined,
                      brandId: undefined,
                      category: undefined,
                      includeSubProductCategories: undefined,
                    })
                  }
                >
                  Clear filters
                </Button>
              }
            >
              No versions match these filters.
            </EmptyState>
          ) : (
            sections.map(({ id, title, groupCount, entries }) => (
              <Section
                key={id}
                title={title}
                headingAs="h2"
                count={countLabel(groupCount, "group", { formatted: true })}
              >
                <VersionsTable
                  title={title}
                  entries={entries}
                  showMissing={show === "missing"}
                  isGroupOpen={isGroupOpen}
                  onToggleGroup={toggleGroup}
                  selectedId={
                    preview.isInspectorOpen
                      ? (preview.preview?.id ?? null)
                      : null
                  }
                  onOpen={handleOpen}
                />
              </Section>
            ))
          )}
        </Stack>
      </div>
    </FloatingInspectorLayout>
  );
};
