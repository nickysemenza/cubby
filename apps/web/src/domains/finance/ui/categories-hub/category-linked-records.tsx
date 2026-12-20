import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type {
  ProductCategoryShortcode,
  SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";

import {
  ExpenseItemDetailReview,
  ProductCategoryClassification,
} from "~/domains/finance/ui/spending-classification-review";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityDetailFor } from "~/entity/entity-detail";
import { EntityRecordFields } from "~/entity/entity-detail/entity-record-fields";
import { entityListFor } from "~/entity/entity-list";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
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

export interface CategorySliceTarget {
  productCategoryId?: ProductCategoryShortcode | null;
  spendingCategoryId?: SpendingCategoryShortcode | null;
  uncategorizedSpending?: boolean;
}

const SLICE_PAGE_SIZE = 12;

function QuerySliceState<T>({
  isPending,
  isError,
  error,
  onRetry,
  loadingLabel,
  items,
  render,
}: {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  loadingLabel: string;
  items: readonly T[] | undefined;
  render: (rows: readonly T[]) => React.ReactNode;
}) {
  return (
    <>
      {isError && <ErrorDisplay error={error} onRetry={onRetry} />}
      {isPending && <Description>{loadingLabel}</Description>}
      {items && render(items)}
    </>
  );
}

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

function ExpensesSliceTab({
  items,
  totalCount,
  isPending,
  isError,
  error,
  onRetry,
  workspace,
  reclassifyOpen,
  onReclassifyOpenChange,
  suggestedExpenseCategory,
}: {
  items: readonly ListRowOf<"expense">[] | undefined;
  totalCount: number | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  workspace: CategoryWorkspaceData;
  reclassifyOpen: boolean;
  onReclassifyOpenChange: (open: boolean) => void;
  suggestedExpenseCategory?: SuggestedSpendingCategory | null;
}) {
  return (
    <QuerySliceState
      isPending={isPending}
      isError={isError}
      error={error}
      onRetry={onRetry}
      loadingLabel="Loading linked expenses…"
      items={items}
      render={(rows) => {
        const eligibleRows = rows.filter(isReclassifiableExpense);
        const skippedCount = rows.length - eligibleRows.length;
        const canReset = eligibleRows.some(canResetExpense);
        return (
          <Stack gap="sm">
            {rows.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Description className="text-xs">
                  {totalCount != null && totalCount > rows.length
                    ? `Showing the latest ${rows.length} of ${totalCount} matching expenses. Open Ledger to review all ${totalCount}.`
                    : `${rows.length} matching ${rows.length === 1 ? "expense" : "expenses"}`}
                </Description>
                {(eligibleRows.length > 0 || reclassifyOpen) && (
                  <Button
                    type="button"
                    size="xs"
                    variant={reclassifyOpen ? "secondary" : "outline"}
                    onClick={() => onReclassifyOpenChange(!reclassifyOpen)}
                  >
                    {reclassifyOpen
                      ? "Hide reclassify"
                      : `Reclassify ${eligibleRows.length} shown`}
                  </Button>
                )}
              </div>
            )}
            {reclassifyOpen && rows.length > 0 && (
              <div className="rounded-md border border-border bg-muted/20 p-3">
                {eligibleRows.length > 0 ? (
                  <Stack gap="xs">
                    {skippedCount > 0 && (
                      <Description className="text-xs">
                        {`Skipping ${skippedCount} non-principal or read-only ${skippedCount === 1 ? "line" : "lines"}.`}
                      </Description>
                    )}
                    <ExpenseItemDetailReview
                      canReset={canReset}
                      expenseIds={eligibleRows.map((row) => row.id)}
                      suggestedCategory={suggestedExpenseCategory}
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
            <StaticTable
              rows={rows}
              rowKey={(row) => row.id}
              emptyMessage="No expenses match this category slice."
              columns={[
                {
                  id: "date",
                  header: "Date",
                  cell: (row) =>
                    row.date ? <DateDisplay start={row.date} /> : "—",
                },
                {
                  id: "expense",
                  header: "Expense",
                  cell: (row) => (
                    <EntityRefLink
                      entity="expense"
                      id={row.id}
                      name={row.name}
                    />
                  ),
                },
                {
                  id: "spendingCategory",
                  header: "Spending category",
                  cell: (row) => {
                    const spcId = fieldValueOf(row.fields.spendingCategoryId);
                    if (!spcId) {
                      return (
                        <Badge variant="destructive" size="xs">
                          Unclassified
                        </Badge>
                      );
                    }
                    const spc = workspace.spendingById.get(spcId);
                    return (
                      <EntityRefLink
                        entity="spendingCategory"
                        id={spcId}
                        name={spc?.name}
                      />
                    );
                  },
                },
                {
                  id: "cost",
                  header: "Amount",
                  headClassName: "text-right",
                  cellClassName: "text-right font-mono tabular-nums",
                  cell: (row) =>
                    row.cost != null ? <CurrencyValue value={row.cost} /> : "—",
                },
              ]}
            />
          </Stack>
        );
      }}
    />
  );
}

function ProductsSliceTab({
  hasMappedCategories,
  items,
  isPending,
  isError,
  error,
  onRetry,
  workspace,
}: {
  hasMappedCategories: boolean;
  items: readonly ListRowOf<"product">[] | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  workspace: CategoryWorkspaceData;
}) {
  if (!hasMappedCategories) {
    return (
      <Description>
        No Item categories map into this Spending category yet.
      </Description>
    );
  }
  return (
    <QuerySliceState
      isPending={isPending}
      isError={isError}
      error={error}
      onRetry={onRetry}
      loadingLabel="Loading linked products…"
      items={items}
      render={(rows) => (
        <StaticTable
          rows={rows}
          rowKey={(row) => row.id}
          emptyMessage="No products in this branch."
          columns={[
            {
              id: "product",
              header: "Product",
              cell: (row) => (
                <EntityRefLink entity="product" id={row.id} name={row.name} />
              ),
            },
            {
              id: "category",
              header: "Item category",
              cell: (row) => {
                const catId = fieldValueOf(row.fields.categoryId);
                if (!catId) return "—";
                const cat = workspace.productById.get(catId);
                return (
                  <EntityRefLink
                    entity="productCategory"
                    id={catId}
                    name={cat?.name}
                  />
                );
              },
            },
            {
              id: "price",
              header: "Price",
              headClassName: "text-right",
              cellClassName: "text-right font-mono tabular-nums",
              cell: (row) => {
                const cost = fieldValueOf(row.fields.cost);
                return cost?.amount != null ? (
                  <CurrencyValue value={cost.amount} />
                ) : (
                  "—"
                );
              },
            },
          ]}
        />
      )}
    />
  );
}

function PurchasesSliceTab({
  items,
  isPending,
  isError,
  error,
  onRetry,
}: {
  items: readonly ListRowOf<"purchase">[] | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <QuerySliceState
      isPending={isPending}
      isError={isError}
      error={error}
      onRetry={onRetry}
      loadingLabel="Loading linked purchases…"
      items={items}
      render={(rows) => (
        <StaticTable
          rows={rows}
          rowKey={(row) => row.id}
          emptyMessage="No purchases directly classified under this Spending category."
          columns={[
            {
              id: "date",
              header: "Date",
              cell: (row) =>
                row.date ? <DateDisplay start={row.date} /> : "—",
            },
            {
              id: "purchase",
              header: "Purchase",
              cell: (row) => (
                <EntityRefLink
                  entity="purchase"
                  id={row.id}
                  name={row.displayLabel ?? row.orderId ?? undefined}
                />
              ),
            },
            {
              id: "total",
              header: "Stated total",
              headClassName: "text-right",
              cellClassName: "text-right font-mono tabular-nums",
              cell: (row) =>
                row.statedTotal != null ? (
                  <CurrencyValue value={row.statedTotal} />
                ) : (
                  "—"
                ),
            },
          ]}
        />
      )}
    />
  );
}

function TransactionsSliceTab({
  items,
  isPending,
  isError,
  error,
  onRetry,
}: {
  items: readonly ListRowOf<"financialTransaction">[] | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <QuerySliceState
      isPending={isPending}
      isError={isError}
      error={error}
      onRetry={onRetry}
      loadingLabel="Loading linked transactions…"
      items={items}
      render={(rows) => (
        <StaticTable
          rows={rows}
          rowKey={(row) => row.id}
          emptyMessage="No financial transactions directly classified under this Spending category."
          columns={[
            {
              id: "date",
              header: "Date",
              cell: (row) => {
                const day = row.postedDate ?? row.transactionDate;
                return day ? <DateDisplay start={day} /> : "—";
              },
            },
            {
              id: "tx",
              header: "Transaction",
              cell: (row) => (
                <EntityRefLink
                  entity="financialTransaction"
                  id={row.id}
                  name={
                    fieldValueOf(row.fields.merchant) ??
                    row.rawDescription ??
                    undefined
                  }
                />
              ),
            },
            {
              id: "amount",
              header: "Amount",
              headClassName: "text-right",
              cellClassName: "text-right font-mono tabular-nums",
              cell: (row) =>
                row.amount != null ? <CurrencyValue value={row.amount} /> : "—",
            },
          ]}
        />
      )}
    />
  );
}

function VendorsSliceTab({
  items,
  isPending,
  isError,
  error,
  onRetry,
}: {
  items: readonly ListRowOf<"vendor">[] | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  return (
    <QuerySliceState
      isPending={isPending}
      isError={isError}
      error={error}
      onRetry={onRetry}
      loadingLabel="Loading linked vendors…"
      items={items}
      render={(rows) => (
        <StaticTable
          rows={rows}
          rowKey={(row) => row.id}
          emptyMessage="No vendors default to this Spending category."
          columns={[
            {
              id: "vendor",
              header: "Vendor",
              cell: (row) => (
                <EntityRefLink entity="vendor" id={row.id} name={row.name} />
              ),
            },
            {
              id: "profile",
              header: "Merchant context",
              cell: (row) => {
                const profile = fieldValueOf(row.fields.spendingProfile);
                return (
                  <Badge variant="secondary" size="xs">
                    {profile ?? "unspecified"}
                  </Badge>
                );
              },
            },
          ]}
        />
      )}
    />
  );
}

function CategoryEditSliceTab({
  productCategoryId,
  spendingCategoryId,
  suggestedMappingCategory,
}: {
  productCategoryId?: ProductCategoryShortcode | null;
  spendingCategoryId?: SpendingCategoryShortcode | null;
  suggestedMappingCategory?: SuggestedSpendingCategory | null;
}) {
  const productDetailQuery = useQuery({
    ...entityDetailFor("productCategory").queryOptions(
      productCategoryId as ProductCategoryShortcode,
    ),
    enabled: Boolean(productCategoryId),
  });

  const spendingDetailQuery = useQuery({
    ...entityDetailFor("spendingCategory").queryOptions(
      spendingCategoryId as SpendingCategoryShortcode,
    ),
    enabled: Boolean(!productCategoryId && spendingCategoryId),
  });

  if (productCategoryId) {
    return (
      <Stack gap="sm">
        {productDetailQuery.isPending && (
          <Description>Loading Item category mapping editor…</Description>
        )}
        {productDetailQuery.isError && (
          <ErrorDisplay
            error={productDetailQuery.error}
            onRetry={() => void productDetailQuery.refetch()}
          />
        )}
        {productDetailQuery.data && (
          <>
            <EntityRecordFields
              entity="productCategory"
              record={productDetailQuery.data}
              fields={["groupOnly"]}
            />
            <ProductCategoryClassification
              record={productDetailQuery.data}
              suggestedCategory={suggestedMappingCategory}
            />
          </>
        )}
      </Stack>
    );
  }

  if (spendingCategoryId) {
    return (
      <Stack gap="sm">
        {spendingDetailQuery.isPending && (
          <Description>Loading Spending category policies…</Description>
        )}
        {spendingDetailQuery.isError && (
          <ErrorDisplay
            error={spendingDetailQuery.error}
            onRetry={() => void spendingDetailQuery.refetch()}
          />
        )}
        {spendingDetailQuery.data && (
          <EntityRecordFields
            entity="spendingCategory"
            record={spendingDetailQuery.data}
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
      </Stack>
    );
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
  const { productCategoryId, spendingCategoryId, uncategorizedSpending } =
    target;
  const hasSpendingScope = Boolean(spendingCategoryId || uncategorizedSpending);

  const productCategoryIds = useMemo((): ProductCategoryShortcode[] | null => {
    if (productCategoryId) return [productCategoryId];
    if (spendingCategoryId) {
      return workspace.mappedCatRootsBySpending.get(spendingCategoryId) ?? [];
    }
    return null;
  }, [
    productCategoryId,
    spendingCategoryId,
    workspace.mappedCatRootsBySpending,
  ]);

  const productsQuery = useQuery({
    ...entityListFor("product").queryOptions({
      filters:
        productCategoryIds && productCategoryIds.length > 0
          ? {
              categoryFilter: productCategoryIds,
              includeSubProductCategories: true,
            }
          : {},
      pagination: { pageIndex: 0, pageSize: SLICE_PAGE_SIZE },
      sort: [{ orderBy: "updatedAt", direction: "desc" }],
    }),
    enabled: productCategoryIds !== null && productCategoryIds.length > 0,
  });

  const expenseFilters = useMemo(() => {
    const filters: Record<string, unknown> = {};
    if (productCategoryId) {
      filters.productCategoryId = [productCategoryId];
      filters.includeSubProductCategories = true;
    }
    if (spendingCategoryId) {
      filters.spendingCategoryId = [spendingCategoryId];
      filters.includeSubSpendingCategories = true;
    } else if (uncategorizedSpending) {
      filters.spendingCategoryPresenceFilter = "none";
    }
    return filters;
  }, [productCategoryId, spendingCategoryId, uncategorizedSpending]);

  const expensesQuery = useQuery({
    ...entityListFor("expense").queryOptions({
      filters: expenseFilters as never,
      pagination: { pageIndex: 0, pageSize: SLICE_PAGE_SIZE },
      sort: [{ orderBy: "date", direction: "desc" }],
    }),
    enabled: Boolean(productCategoryId || hasSpendingScope),
  });

  const spendingEntityFilters = spendingCategoryId
    ? {
        spendingCategoryId: [spendingCategoryId],
        includeSubSpendingCategories: true,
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

  const productTotal =
    productCategoryIds?.length === 0 ? 0 : productsQuery.data?.meta.totalCount;
  const canEdit = Boolean(productCategoryId || spendingCategoryId);

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => setTab(value as LinkedRecordsTab)}
      className="min-w-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger
            value="expenses"
            count={expensesQuery.data?.meta.totalCount}
          >
            Expenses
          </TabsTrigger>
          <TabsTrigger value="products" count={productTotal}>
            Products
          </TabsTrigger>
          {hasSpendingScope && (
            <TabsTrigger
              value="purchases"
              count={purchasesQuery.data?.meta.totalCount}
            >
              Purchases
            </TabsTrigger>
          )}
          {hasSpendingScope && (
            <TabsTrigger
              value="transactions"
              count={transactionsQuery.data?.meta.totalCount}
            >
              Transactions
            </TabsTrigger>
          )}
          {spendingCategoryId && (
            <TabsTrigger
              value="vendors"
              count={vendorsQuery.data?.meta.totalCount}
            >
              Vendors
            </TabsTrigger>
          )}
          {canEdit && (
            <TabsTrigger value="edit">
              {productCategoryId ? "Mapping & parent" : "Policies"}
            </TabsTrigger>
          )}
        </TabsList>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          {productCategoryId && (
            <Link
              to="/products"
              search={{
                category: productCategoryId,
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
            search={{
              ...(productCategoryId
                ? {
                    productCategory: productCategoryId,
                    includeSubProductCategories: "true",
                  }
                : {}),
              ...(spendingCategoryId
                ? {
                    spendingCategory: spendingCategoryId,
                    includeSubSpendingCategories: "true",
                  }
                : uncategorizedSpending
                  ? { spendingCategory: FILTER_NONE }
                  : {}),
              view: "table",
            }}
            className="inline-flex items-center gap-1 text-link hover:underline"
          >
            Open Ledger
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
          </Link>
        </div>
      </div>

      <TabsContent value="expenses" className="mt-2">
        <ExpensesSliceTab
          items={expensesQuery.data?.items}
          totalCount={expensesQuery.data?.meta.totalCount}
          isPending={expensesQuery.isPending}
          isError={expensesQuery.isError}
          error={expensesQuery.error}
          onRetry={() => void expensesQuery.refetch()}
          workspace={workspace}
          reclassifyOpen={reclassifyOpen}
          onReclassifyOpenChange={setReclassifyOpen}
          suggestedExpenseCategory={suggestedExpenseCategory}
        />
      </TabsContent>

      <TabsContent value="products" className="mt-2">
        <ProductsSliceTab
          hasMappedCategories={productCategoryIds?.length !== 0}
          items={productsQuery.data?.items}
          isPending={productsQuery.isPending}
          isError={productsQuery.isError}
          error={productsQuery.error}
          onRetry={() => void productsQuery.refetch()}
          workspace={workspace}
        />
      </TabsContent>

      {hasSpendingScope && (
        <TabsContent value="purchases" className="mt-2">
          <PurchasesSliceTab
            items={purchasesQuery.data?.items}
            isPending={purchasesQuery.isPending}
            isError={purchasesQuery.isError}
            error={purchasesQuery.error}
            onRetry={() => void purchasesQuery.refetch()}
          />
        </TabsContent>
      )}

      {hasSpendingScope && (
        <TabsContent value="transactions" className="mt-2">
          <TransactionsSliceTab
            items={transactionsQuery.data?.items}
            isPending={transactionsQuery.isPending}
            isError={transactionsQuery.isError}
            error={transactionsQuery.error}
            onRetry={() => void transactionsQuery.refetch()}
          />
        </TabsContent>
      )}

      {spendingCategoryId && (
        <TabsContent value="vendors" className="mt-2">
          <VendorsSliceTab
            items={vendorsQuery.data?.items}
            isPending={vendorsQuery.isPending}
            isError={vendorsQuery.isError}
            error={vendorsQuery.error}
            onRetry={() => void vendorsQuery.refetch()}
          />
        </TabsContent>
      )}

      {canEdit && (
        <TabsContent value="edit" className="mt-2">
          <CategoryEditSliceTab
            productCategoryId={productCategoryId}
            spendingCategoryId={spendingCategoryId}
            suggestedMappingCategory={suggestedMappingCategory}
          />
        </TabsContent>
      )}
    </Tabs>
  );
}
