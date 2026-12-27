import type { ProductVersion } from "@cubby/schemas/product-group";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import {
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useMemo,
} from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListSlotComponent } from "~/entity/entity-list/list-slot-types";
import { getEntityFilters } from "~/entity/filter-manifest";
import { useEntityPreview } from "~/entity/hooks/use-entity-preview";
import { useEntityMetadata } from "~/entity/metadata";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount, formatCurrency, formatUnits } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { NoneValue } from "~/ui/primitives/none-value";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { CatalogPhoto } from "./catalog-photo";
import { OtherFiltersNotice } from "./other-filters-notice";
import {
  analyzeVersionsSearch,
  type VersionEntry,
  versionsFilterOptions,
  versionsSections,
  versionsShow,
} from "./product-versions-model";

const SHOW_OPTIONS = [
  { value: "all", label: "All" },
  { value: "onHand", label: "On hand" },
  { value: "missing", label: "Missing details" },
] as const;

const COLUMN_COUNT = 5;

function versionCountText(shown: number, total: number) {
  return shown === total
    ? `${formatCount(total)} versions`
    : `${formatCount(shown)} of ${formatCount(total)} versions`;
}

function GroupBand({
  entry,
}: {
  readonly entry: Extract<VersionEntry, { kind: "group" }>;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="text-sm font-semibold text-foreground-strong">
        {entry.group.title}
      </span>
      <span className="font-mono text-2xs text-muted-foreground tabular-nums">
        {versionCountText(entry.shown, entry.group.versions.length)}
        {entry.onHandUnits
          ? ` · ${formatUnits(entry.onHandUnits)} on hand`
          : null}
      </span>
    </div>
  );
}

function VersionsTable({
  title,
  entries,
  showMissing,
  selectedId,
  onOpen,
}: {
  readonly title: string;
  readonly entries: readonly VersionEntry[];
  readonly showMissing: boolean;
  readonly selectedId: string | null;
  readonly onOpen: (version: ProductVersion) => void;
}) {
  const cellProps =
    (className?: string) =>
    (entry: VersionEntry): ComponentProps<"td"> | null =>
      entry.kind === "group"
        ? null
        : {
            className,
            onClick: (event: MouseEvent<HTMLTableCellElement>) => {
              if (
                event.target instanceof Element &&
                event.target.closest("a, button")
              )
                return;
              onOpen(entry.version);
            },
          };

  const versionColumn = (
    column: Omit<StaticTableColumn<VersionEntry>, "cell" | "cellProps"> & {
      cellClass?: string;
      cell: (version: ProductVersion) => ReactNode;
    },
  ): StaticTableColumn<VersionEntry> => {
    const { cellClass, cell, ...rest } = column;
    return {
      ...rest,
      cellProps: cellProps(cellClass),
      cell: (entry) => (entry.kind === "group" ? null : cell(entry.version)),
    };
  };

  const versionCellProps = cellProps(
    "min-w-32 whitespace-normal focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
  );

  const columns: StaticTableColumn<VersionEntry>[] = [
    {
      id: "photo",
      header: <span className="sr-only">Photo</span>,
      headClassName: "w-1 pr-2",
      cellProps: (entry) =>
        entry.kind === "group"
          ? {
              colSpan: COLUMN_COUNT,
              className: "h-auto bg-well px-2 py-1.5 whitespace-normal",
            }
          : cellProps("w-1 py-1 pr-2")(entry),
      cell: (entry) =>
        entry.kind === "group" ? (
          <GroupBand entry={entry} />
        ) : (
          <CatalogPhoto
            src={entry.version.imageUrl}
            alt={entry.version.name}
            size="small"
          />
        ),
    },
    {
      id: "version",
      header: "Version",
      cellProps: (entry) => {
        const props = versionCellProps(entry);
        if (entry.kind === "group" || !props) return null;
        return {
          ...props,
          tabIndex: 0,
          onKeyDown: (event: KeyboardEvent<HTMLTableCellElement>) => {
            if (event.target !== event.currentTarget) return;
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            onOpen(entry.version);
          },
        };
      },
      cell: (entry) => {
        if (entry.kind === "group") return null;
        const { id, name, label, missing } = entry.version;
        return (
          <span className="block min-w-0" title={name}>
            <EntityRefLink
              entity="product"
              id={id}
              name={label ?? name}
              bare
              className="text-sm whitespace-normal [&>span]:line-clamp-2 [&>span]:whitespace-normal"
            />
            {showMissing && missing.length > 0 ? (
              <span className="block text-xs text-muted-foreground">
                No {missing.join(" or ").toLowerCase()}
              </span>
            ) : null}
          </span>
        );
      },
    },
    versionColumn({
      id: "onHand",
      header: "On hand",
      numeric: true,
      headClassName: "w-24 whitespace-nowrap",
      cell: ({ onHandUnits }) =>
        onHandUnits !== null ? (
          <span className="text-sm">{formatUnits(onHandUnits)}</span>
        ) : (
          <NoneValue />
        ),
    }),
    versionColumn({
      id: "lastPaid",
      header: "Last paid",
      align: "right",
      headClassName: "whitespace-nowrap sm:w-44",
      cell: ({ lastPaid }) =>
        lastPaid ? (
          <span className="whitespace-nowrap">
            <span className="mr-2 text-xs text-muted-foreground max-sm:hidden">
              {formatCalendarDay(lastPaid.date, "dateShort")}
            </span>
            <span className="font-mono text-sm tabular-nums">
              {formatCurrency(lastPaid.price, 2, { fixedCents: true })}
            </span>
          </span>
        ) : (
          <NoneValue />
        ),
    }),
    versionColumn({
      id: "unitPrice",
      header: "Unit price",
      numeric: true,
      headClassName: "w-28 whitespace-nowrap max-sm:hidden",
      cellClass: "max-sm:hidden",
      cell: ({ unitPrice }) =>
        unitPrice ? (
          <span className="text-sm text-muted-foreground">
            {unitPrice.label}
          </span>
        ) : (
          <NoneValue />
        ),
    }),
  ];

  return (
    <Panel tone="default" flush className="max-w-full min-w-0">
      <StaticTable
        aria-label={title}
        rows={entries}
        columns={columns}
        rowKey={(entry) =>
          entry.kind === "group"
            ? `group:${entry.group.id}`
            : `version:${entry.version.id}`
        }
        containerClassName="max-w-full overflow-x-auto"
        rowClassName={(entry) =>
          entry.kind === "group"
            ? "border-b border-b-hairline-soft bg-well hover:bg-well"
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

/** Products › Versions: every group open under its category, with stock and price. */
export const ProductVersionsListSlot: ListSlotComponent = ({
  search,
  navigate,
}) => {
  const queryClient = useQueryClient();
  useEntityMetadata("product");
  const versionsQuery = useQuery(productOperations.versions.queryOptions());
  const groups = versionsQuery.data?.groups;

  const show = versionsShow(search);
  const { brandId, categoryId, hasOtherFilters, clearOtherFiltersPatch } =
    useMemo(
      () =>
        analyzeVersionsSearch(search, getEntityFilters(queryClient, "product")),
      [queryClient, search],
    );
  const options = useMemo(() => versionsFilterOptions(groups ?? []), [groups]);
  const sections = useMemo(
    () => versionsSections(groups ?? [], { show, brandId, categoryId }),
    [brandId, categoryId, groups, show],
  );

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
      <Stack
        gap="lg"
        data-slot="product-versions-view"
        className="w-full max-w-4xl min-w-0 max-md:pt-2"
      >
        {hasOtherFilters ? (
          <OtherFiltersNotice onClear={() => navigate(clearOtherFiltersPatch)}>
            Versions can be narrowed to one brand and one category, not by
            search or other filters.
          </OtherFiltersNotice>
        ) : null}
        <Row align="center" justify="between" wrap gap="sm">
          <Picker
            mode="segmented"
            label="Show versions"
            value={show}
            onValueChange={(next) => {
              if (next)
                navigate({ versions: next === "all" ? undefined : next });
            }}
            options={SHOW_OPTIONS}
          />
          <Row gap="sm" className="min-w-0 max-sm:w-full">
            <Picker
              label="Brand"
              placeholder="Brand"
              compact
              clearable
              className="w-40 max-sm:min-w-0 max-sm:flex-1"
              value={brandId}
              onValueChange={(next) => navigate({ brandId: next ?? undefined })}
              options={options.brands}
            />
            <Picker
              label="Category"
              placeholder="Category"
              compact
              clearable
              className="w-44 max-sm:min-w-0 max-sm:flex-1"
              value={categoryId}
              onValueChange={(next) =>
                navigate({ category: next ?? undefined })
              }
              options={options.categories}
            />
          </Row>
        </Row>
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
              count={`${formatCount(groupCount)} ${groupCount === 1 ? "item" : "items"}`}
              className="max-w-full min-w-0"
            >
              <VersionsTable
                title={title}
                entries={entries}
                showMissing={show === "missing"}
                selectedId={
                  preview.isInspectorOpen ? (preview.preview?.id ?? null) : null
                }
                onOpen={handleOpen}
              />
            </Section>
          ))
        )}
      </Stack>
    </FloatingInspectorLayout>
  );
};
