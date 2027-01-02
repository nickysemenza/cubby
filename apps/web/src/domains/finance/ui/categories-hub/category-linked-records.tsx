import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  FILTER_LIST_SEPARATOR,
  FILTER_NONE,
} from "@cubby/schemas/filter-sentinel-fields";
import type {
  ProductCategoryShortcode,
  SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import type { ExpenseFilters } from "@cubby/schemas/project";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ComponentProps, type ReactNode, useMemo, useState } from "react";

import {
  ExpenseItemDetailReview,
  ProductCategoryClassification,
} from "~/domains/finance/ui/spending-classification-review";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityDetailFor } from "~/entity/entity-detail";
import { EntityRecordFields } from "~/entity/entity-detail/entity-record-fields";
import { entityListFor } from "~/entity/entity-list";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Stack } from "~/ui/surfaces/stack";

import type { CategoryWorkspaceData } from "./use-category-workspace-data";

export type LinkedRecordsTab =
  | "products"
  | "expenses"
  | "purchases"
  | "transactions"
  | "vendors"
  | "edit";

interface CategorySliceTarget {
  productCategoryId?: ProductCategoryShortcode | null;
  exactProductCategoryIds?: readonly ProductCategoryShortcode[];
  spendingCategoryId?: SpendingCategoryShortcode | null;
  uncategorizedSpending?: boolean;
  includeSubSpendingCategories?: boolean;
}

const SLICE_PAGE_SIZE = 12;

type LinkedTab = {
  value: LinkedRecordsTab;
  label: string;
  count?: number;
  body: ReactNode;
};

interface SuggestedSpendingCategory {
  id: SpendingCategoryShortcode;
  name?: string | null;
  emoji?: string | null;
}

function isReclassifiableExpense(row: ListRowOf<"expense">) {
  return (
    fieldValueOf(row.fields.lineKind) === "principal" &&
    row.fields.spendingCategoryId.current.controls.kind === "editable"
  );
}

function canResetExpense(row: ListRowOf<"expense">) {
  const { controls, assignment } = row.fields.spendingCategoryId.current;
  return (
    controls.kind === "editable" &&
    assignment?.kind === "value" &&
    controls.reset.kind === "available"
  );
}

type SliceQuery<T> = Pick<
  UseQueryResult<T>,
  "data" | "error" | "isError" | "isPending" | "refetch"
>;

function QuerySlice<T>({
  query,
  loadingLabel,
  children,
}: {
  query: SliceQuery<T>;
  loadingLabel: string;
  children: (data: NonNullable<T>) => ReactNode;
}) {
  return (
    <>
      {query.isError && <QueryError query={query} />}
      {query.isPending && <Description>{loadingLabel}</Description>}
      {query.data && children(query.data)}
    </>
  );
}

/** One tab's records: the latest page of a linked list, read-only. */
function LinkedTable<T extends { id: string }>({
  query,
  noun,
  emptyMessage,
  columns,
}: {
  query: SliceQuery<{ items: T[] }>;
  noun: string;
  emptyMessage: string;
  columns: ComponentProps<typeof StaticTable<T>>["columns"];
}) {
  return (
    <QuerySlice query={query} loadingLabel={`Loading linked ${noun}…`}>
      {({ items }) => (
        <StaticTable
          rows={items}
          rowKey={(row) => row.id}
          emptyMessage={emptyMessage}
          columns={columns}
        />
      )}
    </QuerySlice>
  );
}

function ExpenseReclassify({
  rows,
  totalCount,
  open,
  onOpenChange,
  suggestedCategory,
}: {
  rows: readonly ListRowOf<"expense">[];
  totalCount: number | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  suggestedCategory?: SuggestedSpendingCategory | null;
}) {
  if (rows.length === 0) return null;
  const eligibleRows = rows.filter(isReclassifiableExpense);
  const skippedCount = rows.length - eligibleRows.length;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Description className="text-xs">
          {totalCount != null && totalCount > rows.length
            ? `Showing the latest ${rows.length} of ${totalCount} matching expenses. Open Ledger to review all ${totalCount}.`
            : `${rows.length} matching ${rows.length === 1 ? "expense" : "expenses"}`}
        </Description>
        {(eligibleRows.length > 0 || open) && (
          <Button
            type="button"
            size="xs"
            variant={open ? "secondary" : "outline"}
            onClick={() => onOpenChange(!open)}
          >
            {open
              ? "Hide reclassify"
              : `Reclassify ${eligibleRows.length} shown`}
          </Button>
        )}
      </div>
      {open && (
        <div className="rounded-md border border-border bg-muted/20 p-3">
          {eligibleRows.length > 0 ? (
            <Stack gap="xs">
              {skippedCount > 0 && (
                <Description className="text-xs">
                  {`Skipping ${skippedCount} non-principal or read-only ${skippedCount === 1 ? "line" : "lines"}.`}
                </Description>
              )}
              <ExpenseItemDetailReview
                canReset={eligibleRows.some(canResetExpense)}
                expenseIds={eligibleRows.map((row) => row.id)}
                suggestedCategory={suggestedCategory}
              />
            </Stack>
          ) : (
            <Description className="text-xs">
              None of the shown lines are principal expenses that can be
              reclassified here.
            </Description>
          )}
        </div>
      )}
    </>
  );
}

function ProductCategoryEditTab({
  id,
  suggestedCategory,
}: {
  id: ProductCategoryShortcode;
  suggestedCategory?: SuggestedSpendingCategory | null;
}) {
  const query = useQuery(entityDetailFor("productCategory").queryOptions(id));
  return (
    <QuerySlice
      query={query}
      loadingLabel="Loading Item category mapping editor…"
    >
      {(record) => (
        <>
          <EntityRecordFields
            entity="productCategory"
            record={record}
            fields={["groupOnly"]}
          />
          <ProductCategoryClassification
            record={record}
            suggestedCategory={suggestedCategory}
          />
        </>
      )}
    </QuerySlice>
  );
}

function SpendingCategoryEditTab({ id }: { id: SpendingCategoryShortcode }) {
  const query = useQuery(entityDetailFor("spendingCategory").queryOptions(id));
  return (
    <QuerySlice
      query={query}
      loadingLabel="Loading Spending category policies…"
    >
      {(record) => (
        <EntityRecordFields
          entity="spendingCategory"
          record={record}
          fields={[
            "name",
            "parentId",
            "itemizationExpectation",
            "productExpectation",
            "stockTracked",
            "groupOnly",
          ]}
        />
      )}
    </QuerySlice>
  );
}

function resolveTargetProductCategoryIds(
  target: CategorySliceTarget,
  workspace: CategoryWorkspaceData,
): ProductCategoryShortcode[] | null {
  if (target.exactProductCategoryIds)
    return [...target.exactProductCategoryIds];
  if (target.productCategoryId) return [target.productCategoryId];
  if (target.spendingCategoryId) {
    return (
      workspace.mappedCatRootsBySpending.get(target.spendingCategoryId) ?? []
    );
  }
  return null;
}

function buildCategoryExpenseFilters(target: CategorySliceTarget) {
  const includeSubSpendingCategories =
    target.includeSubSpendingCategories ?? true;
  const filters: Pick<
    ExpenseFilters,
    | "productCategoryId"
    | "includeSubProductCategories"
    | "spendingCategoryId"
    | "includeSubSpendingCategories"
    | "spendingCategoryPresenceFilter"
  > = {};
  if (target.exactProductCategoryIds?.length) {
    filters.productCategoryId = [...target.exactProductCategoryIds];
    filters.includeSubProductCategories = false;
  } else if (target.productCategoryId) {
    filters.productCategoryId = [target.productCategoryId];
    filters.includeSubProductCategories = true;
  }
  if (target.spendingCategoryId) {
    filters.spendingCategoryId = [target.spendingCategoryId];
    filters.includeSubSpendingCategories = includeSubSpendingCategories;
  } else if (target.uncategorizedSpending) {
    filters.spendingCategoryPresenceFilter = "none";
  }
  return filters;
}

function buildCategoryLedgerSearch(target: CategorySliceTarget) {
  const includeSubSpendingCategories =
    target.includeSubSpendingCategories ?? true;
  const productFilter = target.exactProductCategoryIds?.length
    ? {
        productCategory: target.exactProductCategoryIds.join(
          FILTER_LIST_SEPARATOR,
        ),
        includeSubProductCategories: "false",
      }
    : target.productCategoryId
      ? {
          productCategory: target.productCategoryId,
          includeSubProductCategories: "true",
        }
      : {};
  const spendingFilter = target.spendingCategoryId
    ? {
        spendingCategory: target.spendingCategoryId,
        includeSubSpendingCategories: includeSubSpendingCategories
          ? "true"
          : "false",
      }
    : target.uncategorizedSpending
      ? { spendingCategory: FILTER_NONE }
      : {};
  return { ...productFilter, ...spendingFilter, view: "table" as const };
}

function useCategoryLinkedQueries(
  target: CategorySliceTarget,
  productCategoryIds: ProductCategoryShortcode[] | null,
) {
  const {
    productCategoryId,
    exactProductCategoryIds,
    spendingCategoryId,
    uncategorizedSpending,
    includeSubSpendingCategories = true,
  } = target;
  const hasSpendingScope = Boolean(spendingCategoryId || uncategorizedSpending);

  const productsQuery = useQuery({
    ...entityListFor("product").queryOptions({
      filters:
        productCategoryIds && productCategoryIds.length > 0
          ? {
              categoryFilter: productCategoryIds,
              includeSubProductCategories: Boolean(productCategoryId),
            }
          : {},
      pagination: { pageIndex: 0, pageSize: SLICE_PAGE_SIZE },
      sort: [{ orderBy: "updatedAt", direction: "desc" }],
    }),
    enabled: productCategoryIds !== null && productCategoryIds.length > 0,
  });

  const expenseFilters = useMemo(
    () => buildCategoryExpenseFilters(target),
    [target],
  );

  const expensesQuery = useQuery({
    ...entityListFor("expense").queryOptions({
      filters: expenseFilters,
      pagination: { pageIndex: 0, pageSize: SLICE_PAGE_SIZE },
      sort: [{ orderBy: "date", direction: "desc" }],
    }),
    enabled: Boolean(
      exactProductCategoryIds?.length || productCategoryId || hasSpendingScope,
    ),
  });

  const spendingEntityFilters = spendingCategoryId
    ? {
        spendingCategoryId: [spendingCategoryId],
        includeSubSpendingCategories,
      }
    : uncategorizedSpending
      ? { spendingCategoryIdPresenceFilter: "none" as const }
      : {};

  const purchasesQuery = useQuery({
    ...entityListFor("purchase").queryOptions({
      filters: spendingEntityFilters,
      pagination: { pageIndex: 0, pageSize: SLICE_PAGE_SIZE },
      sort: [{ orderBy: "date", direction: "desc" }],
    }),
    enabled: hasSpendingScope,
  });

  const transactionsQuery = useQuery({
    ...entityListFor("financialTransaction").queryOptions({
      filters: spendingEntityFilters,
      pagination: { pageIndex: 0, pageSize: SLICE_PAGE_SIZE },
      sort: [{ orderBy: "transactionDate", direction: "desc" }],
    }),
    enabled: hasSpendingScope,
  });

  const vendorsQuery = useQuery({
    ...entityListFor("vendor").queryOptions({
      filters: spendingCategoryId
        ? {
            defaultSpendingCategoryId: [spendingCategoryId],
            includeSubSpendingCategories: true,
          }
        : {},
      pagination: { pageIndex: 0, pageSize: SLICE_PAGE_SIZE },
      sort: [{ orderBy: "name", direction: "asc" }],
    }),
    enabled: Boolean(spendingCategoryId),
  });

  return {
    hasSpendingScope,
    productsQuery,
    expensesQuery,
    purchasesQuery,
    transactionsQuery,
    vendorsQuery,
  };
}

type CategoryLinkedQueries = ReturnType<typeof useCategoryLinkedQueries>;

function buildExpensesLinkedTab(
  expensesQuery: CategoryLinkedQueries["expensesQuery"],
  workspace: CategoryWorkspaceData,
  reclassifyOpen: boolean,
  setReclassifyOpen: (open: boolean) => void,
  suggestedExpenseCategory?: SuggestedSpendingCategory | null,
): LinkedTab {
  return {
    value: "expenses",
    label: "Expenses",
    count: expensesQuery.data?.meta.totalCount,
    body: (
      <QuerySlice query={expensesQuery} loadingLabel="Loading linked expenses…">
        {({ items, meta }) => (
          <Stack gap="sm">
            <ExpenseReclassify
              rows={items}
              totalCount={meta.totalCount}
              open={reclassifyOpen}
              onOpenChange={setReclassifyOpen}
              suggestedCategory={suggestedExpenseCategory}
            />
            <StaticTable
              rows={items}
              rowKey={(row) => row.id}
              emptyMessage="No expenses match this category slice."
              columns={(col) => [
                col.date("Date", (row) => row.date),
                col.text("Expense", (row) => (
                  <EntityRefLink entity="expense" id={row.id} name={row.name} />
                )),
                col.text("Spending category", (row) => {
                  const id = fieldValueOf(row.fields.spendingCategoryId);
                  return id ? (
                    <EntityRefLink
                      entity="spendingCategory"
                      id={id}
                      name={workspace.spendingById.get(id)?.name}
                    />
                  ) : (
                    <Badge variant="destructive" size="xs">
                      Unclassified
                    </Badge>
                  );
                }),
                col.money("Amount", (row) => row.cost),
              ]}
            />
          </Stack>
        )}
      </QuerySlice>
    ),
  };
}

function buildProductsLinkedTab(
  productCategoryIds: ProductCategoryShortcode[],
  productsQuery: CategoryLinkedQueries["productsQuery"],
  workspace: CategoryWorkspaceData,
): LinkedTab {
  return {
    value: "products",
    label: "Products",
    count:
      productCategoryIds.length === 0 ? 0 : productsQuery.data?.meta.totalCount,
    body:
      productCategoryIds.length === 0 ? (
        <Description>
          No Item categories map into this Spending category yet.
        </Description>
      ) : (
        <LinkedTable
          query={productsQuery}
          noun="products"
          emptyMessage="No products in this branch."
          columns={(col) => [
            col.text("Product", (row) => (
              <EntityRefLink entity="product" id={row.id} name={row.name} />
            )),
            col.text("Item category", (row) => {
              const id = fieldValueOf(row.fields.categoryId);
              return id ? (
                <EntityRefLink
                  entity="productCategory"
                  id={id}
                  name={workspace.productById.get(id)?.name}
                />
              ) : (
                "—"
              );
            }),
            col.money("Price", (row) => {
              const cost = fieldValueOf(row.fields.cost);
              return cost && "amount" in cost ? cost.amount : null;
            }),
          ]}
        />
      ),
  };
}

function buildSpendingScopeLinkedTabs(
  purchasesQuery: CategoryLinkedQueries["purchasesQuery"],
  transactionsQuery: CategoryLinkedQueries["transactionsQuery"],
): LinkedTab[] {
  return [
    {
      value: "purchases",
      label: "Purchases",
      count: purchasesQuery.data?.meta.totalCount,
      body: (
        <LinkedTable
          query={purchasesQuery}
          noun="purchases"
          emptyMessage="No purchases directly classified under this Spending category."
          columns={(col) => [
            col.date("Date", (row) => row.date),
            col.text("Purchase", (row) => (
              <EntityRefLink
                entity="purchase"
                id={row.id}
                name={row.displayLabel ?? row.orderId ?? undefined}
              />
            )),
            col.money("Stated total", (row) => row.statedTotal),
          ]}
        />
      ),
    },
    {
      value: "transactions",
      label: "Transactions",
      count: transactionsQuery.data?.meta.totalCount,
      body: (
        <LinkedTable
          query={transactionsQuery}
          noun="transactions"
          emptyMessage="No financial transactions directly classified under this Spending category."
          columns={(col) => [
            col.date("Date", (row) => row.postedDate ?? row.transactionDate),
            col.text("Transaction", (row) => (
              <EntityRefLink
                entity="financialTransaction"
                id={row.id}
                name={
                  fieldValueOf(row.fields.merchant) ??
                  row.rawDescription ??
                  undefined
                }
              />
            )),
            col.money("Amount", (row) => row.amount),
          ]}
        />
      ),
    },
  ];
}

function buildVendorsLinkedTab(
  vendorsQuery: CategoryLinkedQueries["vendorsQuery"],
): LinkedTab {
  return {
    value: "vendors",
    label: "Vendors",
    count: vendorsQuery.data?.meta.totalCount,
    body: (
      <LinkedTable
        query={vendorsQuery}
        noun="vendors"
        emptyMessage="No vendors default to this Spending category."
        columns={(col) => [
          col.text("Vendor", (row) => (
            <EntityRefLink entity="vendor" id={row.id} name={row.name} />
          )),
          col.text("Merchant context", (row) => (
            <Badge variant="secondary" size="xs">
              {fieldValueOf(row.fields.spendingProfile) ?? "unspecified"}
            </Badge>
          )),
        ]}
      />
    ),
  };
}

function buildEditLinkedTab(
  target: CategorySliceTarget,
  suggestedMappingCategory?: SuggestedSpendingCategory | null,
): LinkedTab | null {
  // Each tab mounts only the category it has, so neither reads a missing code.
  if (target.productCategoryId) {
    return {
      value: "edit",
      label: "Mapping & parent",
      body: (
        <Stack gap="sm">
          <ProductCategoryEditTab
            id={target.productCategoryId}
            suggestedCategory={suggestedMappingCategory}
          />
        </Stack>
      ),
    };
  }
  if (target.spendingCategoryId) {
    return {
      value: "edit",
      label: "Policies",
      body: (
        <Stack gap="sm">
          <SpendingCategoryEditTab id={target.spendingCategoryId} />
        </Stack>
      ),
    };
  }
  return null;
}

export function CategoryLinkedRecords({
  target,
  workspace,
  initialTab = "expenses",
  activeTab,
  onTabChange,
  reclassifyOpen: controlledReclassifyOpen,
  onReclassifyOpenChange,
  suggestedMappingCategory,
  suggestedExpenseCategory,
}: {
  target: CategorySliceTarget;
  workspace: CategoryWorkspaceData;
  initialTab?: LinkedRecordsTab;
  activeTab?: LinkedRecordsTab;
  onTabChange?: (tab: LinkedRecordsTab) => void;
  reclassifyOpen?: boolean;
  onReclassifyOpenChange?: (open: boolean) => void;
  suggestedMappingCategory?: SuggestedSpendingCategory | null;
  suggestedExpenseCategory?: SuggestedSpendingCategory | null;
}) {
  const [uncontrolledTab, setUncontrolledTab] =
    useState<LinkedRecordsTab>(initialTab);
  const [uncontrolledReclassify, setUncontrolledReclassify] = useState(false);
  const tab = activeTab ?? uncontrolledTab;
  const setTab = (next: LinkedRecordsTab) => {
    setUncontrolledTab(next);
    onTabChange?.(next);
  };
  const reclassifyOpen = controlledReclassifyOpen ?? uncontrolledReclassify;
  const setReclassifyOpen = (next: boolean) => {
    setUncontrolledReclassify(next);
    onReclassifyOpenChange?.(next);
  };

  const productCategoryIds = useMemo(
    () => resolveTargetProductCategoryIds(target, workspace),
    [target, workspace],
  );
  const queries = useCategoryLinkedQueries(target, productCategoryIds);

  const tabs: LinkedTab[] = [
    buildExpensesLinkedTab(
      queries.expensesQuery,
      workspace,
      reclassifyOpen,
      setReclassifyOpen,
      suggestedExpenseCategory,
    ),
  ];
  if (productCategoryIds !== null) {
    tabs.push(
      buildProductsLinkedTab(
        productCategoryIds,
        queries.productsQuery,
        workspace,
      ),
    );
  }
  if (queries.hasSpendingScope) {
    tabs.push(
      ...buildSpendingScopeLinkedTabs(
        queries.purchasesQuery,
        queries.transactionsQuery,
      ),
    );
  }
  if (target.spendingCategoryId) {
    tabs.push(buildVendorsLinkedTab(queries.vendorsQuery));
  }
  const editTab = buildEditLinkedTab(target, suggestedMappingCategory);
  if (editTab) tabs.push(editTab);

  return (
    <Tabs
      value={tabs.some(({ value }) => value === tab) ? tab : "expenses"}
      onValueChange={(value) => setTab(value as LinkedRecordsTab)}
      className="min-w-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabsList>
          {tabs.map(({ value, label, count }) => (
            <TabsTrigger key={value} value={value} count={count}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          {target.productCategoryId && (
            <Link
              to="/products"
              search={{
                category: target.productCategoryId,
                includeSubProductCategories: "true",
              }}
              className="inline-flex items-center gap-1 text-link hover:underline"
            >
              Open Products
              <ExternalLinkIcon aria-hidden="true" className="size-3" />
            </Link>
          )}
          <Link
            to="/finance/expenses"
            search={buildCategoryLedgerSearch(target)}
            className="inline-flex items-center gap-1 text-link hover:underline"
          >
            Open Ledger
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
          </Link>
        </div>
      </div>

      {tabs.map(({ value, body }) => (
        <TabsContent key={value} value={value} className="mt-2">
          {body}
        </TabsContent>
      ))}
    </Tabs>
  );
}
