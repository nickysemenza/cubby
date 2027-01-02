import type { ColorTreeOut } from "@cubby/schemas/color";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExpenseFilters } from "@cubby/schemas/project";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { uniqBy } from "es-toolkit";
import type { ReactNode } from "react";

import { EntityPill } from "~/entity/components/entity-pill";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityListFor, type EntityListParams } from "~/entity/entity-list";
import { cursorQueryOptions } from "~/integrations/tanstack-query/cursor-query-options";
import { color } from "~/integrations/tanstack-query/generated/domains/color.gen";
import { formatInstant, formatPlainDate } from "~/lib/date-format";
import { formatCount, formatCurrency } from "~/lib/number-format";
import type { RollupNode } from "~/ui/data-ink/rollup-tree";
import type { RecordSlice } from "~/ui/data-ink/sunburst-chart";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";

const PREVIEW_SIZE = 5;
const LIST_PAGE = 50;

type RecordEntity = "product" | "inventory" | "expense";

interface SliceRecord {
  entity: RecordEntity;
  id: string;
  name: string;
  fact?: string;
}

/** A page of each list the chart reads, and how its rows read beside a slice. */
const productParams = (
  { node, ownOnly }: RecordSlice,
  pageSize: number,
): EntityListParams<"product"> => ({
  filters: {
    categoryFilter: [parseShortcodeFor("productCategory", node.id)],
    includeSubProductCategories: !ownOnly,
  },
  sort: [{ orderBy: "purchaseDate", direction: "desc" }],
  pagination: { pageIndex: 0, pageSize },
});

const inventoryParams = (
  { node, ownOnly }: RecordSlice,
  pageSize: number,
): EntityListParams<"inventory"> => ({
  filters: {
    locationIdFilter: [parseShortcodeFor("location", node.id)],
    includeSubLocations: !ownOnly,
  },
  sort: [{ orderBy: "createdAt", direction: "desc" }],
  pagination: { pageIndex: 0, pageSize },
});

const expenseParams =
  (period: Pick<ExpenseFilters, "dateFrom" | "dateTo">) =>
  (
    { node, ownOnly }: RecordSlice,
    pageSize: number,
  ): EntityListParams<"expense"> => ({
    filters: {
      ...period,
      ...(node.linked
        ? {
            spendingCategoryId: [
              parseShortcodeFor("spendingCategory", node.id),
            ],
            includeSubSpendingCategories: !ownOnly,
          }
        : { spendingCategoryPresenceFilter: "none" as const }),
    },
    sort: [{ orderBy: "cost", direction: "desc" }],
    pagination: { pageIndex: 0, pageSize },
  });

const boughtOn = (date: string | null | undefined) =>
  date ? formatPlainDate(date) : undefined;

const productRecord = (row: ListRowOf<"product">): SliceRecord => ({
  entity: "product",
  id: row.id,
  name: row.name,
  fact: boughtOn(fieldValueOf(row.fields.purchaseDate)),
});

const inventoryRecord = (row: ListRowOf<"inventory">): SliceRecord => ({
  entity: "inventory",
  id: row.id,
  name: row.product.name,
  fact: formatInstant(row.createdAt, "dateShort"),
});

const expenseRecord = (row: ListRowOf<"expense">): SliceRecord => ({
  entity: "expense",
  id: row.id,
  name: row.name,
  fact: row.cost === null ? "No price" : formatCurrency(row.cost),
});

const Fact = ({ children }: { children: ReactNode }) => (
  <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
    {children}
  </span>
);

/** The first few records of a slice, for a card nobody can click. */
function PreviewRecords({
  records,
  total,
}: {
  records: readonly SliceRecord[];
  total: number;
}) {
  const shown = records.slice(0, PREVIEW_SIZE);
  return (
    <>
      <ul className="grid gap-1 text-xs">
        {shown.map(({ entity, id, name, fact }) => (
          <li key={id} className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate">
              <EntityPill entity={entity} id={id} name={name} preview={false} />
            </span>
            {fact ? <Fact>{fact}</Fact> : null}
          </li>
        ))}
      </ul>
      {total > shown.length ? (
        <span className="text-xs text-muted-foreground">
          and {formatCount(total - shown.length)} more
        </span>
      ) : null}
    </>
  );
}

/** What a list holds and how it is sorted, in words. */
interface ListSummary {
  one: string;
  many: string;
  order: string;
}

const PRODUCT_SUMMARY: ListSummary = {
  one: "product",
  many: "products",
  order: "most recently bought first",
};

interface ListQuery {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
}

/** One slice's records in place of the branch list. */
function SliceList({
  title,
  records,
  total,
  query,
  summary,
  page,
  onClose,
}: {
  title: string;
  records: readonly SliceRecord[] | undefined;
  total: number | undefined;
  query: ListQuery;
  summary: ListSummary;
  /** A link to the slice's own page. */
  page: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="outline" size="xs" onClick={onClose}>
          ← All slices
        </Button>
        {page}
      </div>
      <div className="min-w-0">
        <h2 className="font-medium wrap-anywhere text-foreground-strong">
          {title}
        </h2>
        {total === undefined ? null : (
          <p className="text-xs text-muted-foreground">
            {formatCount(total)} {total === 1 ? summary.one : summary.many},{" "}
            {summary.order}
          </p>
        )}
      </div>
      {query.isError ? <QueryError query={query} /> : null}
      {query.isPending ? <Description>Loading…</Description> : null}
      {records?.length === 0 ? <Description>Nothing here.</Description> : null}
      {records?.length ? (
        <ul
          aria-label={title}
          className="divide-y divide-hairline-soft border-y border-border"
        >
          {records.map(({ entity, id, name, fact }) => (
            <li
              key={id}
              className="flex min-h-11 min-w-0 items-center gap-2 py-1 sm:min-h-7"
            >
              <span className="min-w-0 flex-1">
                <EntityRefLink entity={entity} id={id} name={name} />
              </span>
              {fact ? <Fact>{fact}</Fact> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {query.hasNextPage ? (
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="self-start"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? "Loading…" : "Show more"}
        </Button>
      ) : null}
    </div>
  );
}

interface EntitySliceProps<E extends RecordEntity> {
  entity: E;
  slice: RecordSlice;
  params: (slice: RecordSlice, pageSize: number) => EntityListParams<E>;
  toRecord: (row: ListRowOf<E>) => SliceRecord;
}

function EntityPreview<E extends RecordEntity>({
  entity,
  slice,
  params,
  toRecord,
}: EntitySliceProps<E>) {
  const query = useQuery(
    entityListFor(entity).queryOptions(params(slice, PREVIEW_SIZE)),
  );
  if (query.isError)
    return (
      <Description>
        Couldn't load preview. Click the slice to retry in the list.
      </Description>
    );
  if (!query.data) return <Description>Loading…</Description>;
  const rows: readonly ListRowOf<E>[] = query.data.items;
  return (
    <PreviewRecords
      records={rows.map(toRecord)}
      total={query.data.meta.totalCount ?? rows.length}
    />
  );
}

type PanelProps = Pick<
  Parameters<typeof SliceList>[0],
  "title" | "summary" | "page" | "onClose"
>;

function EntityList<E extends RecordEntity>({
  entity,
  slice,
  params,
  toRecord,
  ...panel
}: EntitySliceProps<E> & PanelProps) {
  const query = useInfiniteQuery(
    entityListFor(entity).infiniteQueryOptions(params(slice, LIST_PAGE)),
  );
  const rows = query.data?.pages.flatMap(
    (page): readonly ListRowOf<E>[] => page.items,
  );
  return (
    <SliceList
      {...panel}
      query={query}
      records={rows?.map(toRecord)}
      total={query.data?.pages[0]?.meta.totalCount ?? undefined}
    />
  );
}

function ColorList({ colorKey, ...panel }: PanelProps & { colorKey: string }) {
  const query = useInfiniteQuery(
    cursorQueryOptions(color.colorProducts, { key: colorKey }),
  );
  return (
    <SliceList
      {...panel}
      query={query}
      records={query.data?.pages.flatMap(({ products }) =>
        products.map(({ id, name, purchasedOn }): SliceRecord => ({
          entity: "product",
          id,
          name,
          fact: boughtOn(purchasedOn),
        })),
      )}
      total={query.data?.pages[0]?.totalCount}
    />
  );
}

/** What a tree needs to list and preview the records behind its slices. */
export interface SliceSource {
  list: (slice: RecordSlice, panel: PanelProps) => ReactNode;
  preview: (slice: RecordSlice) => ReactNode;
  summary: ListSummary;
}

const entitySource = <E extends RecordEntity>(
  summary: ListSummary,
  source: Omit<EntitySliceProps<E>, "slice">,
): SliceSource => ({
  summary,
  list: (slice, panel) => <EntityList {...source} {...panel} slice={slice} />,
  preview: (slice) => <EntityPreview {...source} slice={slice} />,
});

export const PRODUCT_SLICES = entitySource<"product">(PRODUCT_SUMMARY, {
  entity: "product",
  params: productParams,
  toRecord: productRecord,
});

export const INVENTORY_SLICES = entitySource<"inventory">(
  { one: "item", many: "items", order: "most recently added first" },
  { entity: "inventory", params: inventoryParams, toRecord: inventoryRecord },
);

export const expenseSlices = (
  period: Pick<ExpenseFilters, "dateFrom" | "dateTo">,
) =>
  entitySource<"expense">(
    {
      one: "expense",
      many: "expenses",
      // The chart leaves out what guests' shares cost; a row is the whole price.
      order: "largest first. Full prices, including any guest’s share.",
    },
    {
      entity: "expense",
      params: expenseParams(period),
      toRecord: expenseRecord,
    },
  );

const colorKeys = (node: RollupNode): string[] =>
  node.children?.length ? node.children.flatMap(colorKeys) : [node.id];

/** A color's samples arrive with the tree, so its preview needs no request. */
export function colorSlices(tree: ColorTreeOut | undefined): SliceSource {
  const byKey = new Map(tree?.colors.map((entry) => [entry.key, entry]));
  return {
    summary: PRODUCT_SUMMARY,
    list: ({ node }, panel) => <ColorList {...panel} colorKey={node.id} />,
    preview: ({ node }) => (
      <PreviewRecords
        records={uniqBy(
          colorKeys(node).flatMap((key) => byKey.get(key)?.products ?? []),
          ({ id }) => id,
        ).map(({ id, name }) => ({ entity: "product", id, name }))}
        total={node.total}
      />
    ),
  };
}
