import {
  multiSelectFilterFnBy,
  type FilterValue,
} from "@cubby/schemas/entity-definitions/list-filters";
import { fieldDecisionOf, fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ExpenseFilters } from "@cubby/schemas/project";
import {
  keepPreviousData,
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { expenseOrderIdColumn } from "~/domains/project/ui/shared";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { manifestFilterConfig } from "~/entity/filter-manifest";
import { useUpdateMutation } from "~/entity/hooks/use-update-mutation";
import { defineListOverride } from "~/entity/list-columns/types";
import { useEntityMetadata } from "~/entity/metadata";
import {
  type VendorName,
  WithVendorSearch,
} from "~/entity/picker/with-vendor-search";
import { EditableEntityCell } from "~/entity/table/editable-entity-cell";
import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import { formatCurrency } from "~/lib/number-format";
import { purchaseLabel } from "~/lib/purchase-label";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyFilterFn as FilterFn,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { NoneValue } from "~/ui/primitives/none-value";
import { Skeleton } from "~/ui/primitives/skeleton";

import {
  expenseSummaryMetrics,
  unpricedExpensesText,
} from "./expense-summary-metrics";

const columnHelper = createCubbyColumnHelper<ExpenseOut>();

/** Match id-valued Vendor options against `row.vendorId`, not the displayed name. */
const matchesVendorId = multiSelectFilterFnBy<string | null, FilterValue>(
  (v) => v,
);
const vendorIdFilterFn: FilterFn<ExpenseOut> = (row, columnId, filterValue) =>
  matchesVendorId(
    { getValue: () => row.original.vendorId },
    columnId,
    filterValue,
  );

function expensePurchaseColumn(
  queryClient: QueryClient,
  save: (vendor: string | null, expense: ExpenseOut) => Promise<void>,
) {
  return columnHelper.accessor((row) => fieldValueOf(row.fields.vendor), {
    id: "purchaseId",
    header: "Purchase",
    filterFn: vendorIdFilterFn,
    meta: attachCubbyColumnMeta({
      className: "w-56",
      filterConfig: manifestFilterConfig(queryClient, "expense", "purchaseId"),
    }),
    cell: (info) => {
      const expenseRow = info.row.original;
      const vendor = info.getValue();
      return (
        <EditableEntityCell<VendorName>
          value={vendor ? { id: vendor, name: vendor } : null}
          label="vendor"
          clearable
          // Keep editing outside the link trigger.
          trigger="pencil"
          onSave={(newVendor) => save(newVendor, expenseRow)}
          SearchProvider={WithVendorSearch}
          renderValue={(v) => {
            const purchaseId = fieldValueOf(expenseRow.fields.purchaseId);
            if (purchaseId) {
              const label = purchaseLabel({
                orderId: fieldValueOf(expenseRow.fields.orderId),
                displayLabel: expenseRow.purchaseDisplayLabel,
                vendorName: v?.name ?? fieldValueOf(expenseRow.fields.vendor),
                date: expenseRow.purchaseDate,
              });
              return (
                <EntityRefLink entity="purchase" id={purchaseId} name={label} />
              );
            }
            return v ? (
              <span className="truncate">{v.name}</span>
            ) : (
              <NoneValue />
            );
          }}
        />
      );
    },
  });
}

const EXPENSE_FACET_IDS = [
  "costType",
  "lineKind",
  "lineBasis",
  "trade",
  "future",
  "project",
  "productPresence",
  "vendor",
  "orderIdPresence",
] as const;

const FACET_COLUMN_IDS = {
  project: "projectId",
  productPresence: "productId",
  vendor: "purchaseId",
  orderIdPresence: "orderId",
} as const;

const rowClassName = (row: { original: ExpenseOut }) =>
  fieldDecisionOf(row.original.fields.projectId)?.provenance?.kind ===
  "allocated"
    ? "bg-well text-muted-foreground"
    : undefined;

/**
 * Facet counts are calculated over the complete server population, never the
 * appended infinite pages; each count omits only its own predicate so the
 * alternatives remain meaningful.
 */
function useExpenseFacetHints(filters: ExpenseFilters) {
  const facetCountsQuery = useQuery({
    ...expense.facetCounts.queryOptions({
      filters,
      facetIds: [...EXPENSE_FACET_IDS],
    }),
    placeholderData: keepPreviousData,
  });
  return useMemo(() => {
    // Counts are advisory, so stale values after a refetch error are hidden
    // rather than presented as the current population.
    if (facetCountsQuery.isError) return {};
    const hints: Record<string, Record<string, string>> = {};
    for (const facet of facetCountsQuery.data?.facets ?? []) {
      const columnId =
        Object.entries(FACET_COLUMN_IDS).find(([id]) => id === facet.id)?.[1] ??
        facet.id;
      hints[columnId] = Object.fromEntries(
        facet.options.map((option) => [option.value, String(option.count)]),
      );
    }
    return hints;
  }, [facetCountsQuery.data, facetCountsQuery.isError]);
}

/**
 * `filters` is the ledger query's own filter object — including the URL-only
 * scopes that never enter the table's column filters — so the footer line
 * reports on exactly the rows above it. Shows a skeleton while a new scope
 * loads; a failed read says so.
 */
export function ExpenseLedgerSummary({
  filters,
  wrap = false,
}: {
  filters: ExpenseFilters;
  wrap?: boolean;
}) {
  const summaryQuery = useQuery({
    ...expense.spendSummary.queryOptions(filters),
    placeholderData: keepPreviousData,
  });
  const summary = summaryQuery.isPlaceholderData
    ? undefined
    : summaryQuery.data;
  const metrics = expenseSummaryMetrics(
    summary,
    filters.projectId || filters.projectPresenceFilter
      ? "allocation"
      : "ledger",
  );
  if (summaryQuery.isError) {
    return (
      <InlineLoadFailure
        title="spend summary"
        error={summaryQuery.error}
        onRetry={() => void summaryQuery.refetch()}
      />
    );
  }
  const money = (value: number | undefined) =>
    value !== undefined ? (
      formatCurrency(value, 2, { fixedCents: true })
    ) : summaryQuery.isPending || summaryQuery.isPlaceholderData ? (
      <Skeleton className="inline-block h-3.5 w-14 align-middle" />
    ) : (
      "—"
    );
  const unpricedText = unpricedExpensesText(summary);
  return (
    <>
      <div
        className={
          wrap
            ? "[&_dl]:text-xs"
            : "whitespace-nowrap [&_dl]:flex-nowrap [&_dl]:text-xs"
        }
      >
        <KeyNumbers
          layout="inline"
          label="Spend summary"
          items={metrics.map(({ id, label, amount, missing, tone }) => ({
            id,
            label,
            value: missing ?? money(amount),
            tone,
          }))}
        />
      </div>
      {unpricedText && (
        <p className="my-0 text-xs text-muted-foreground">{unpricedText}</p>
      )}
    </>
  );
}

const expenseListActions = { deletable: true as const };

export const expenseListOverride = defineListOverride<
  ExpenseOut,
  ExpenseFilters
>({
  use() {
    const queryClient = useQueryClient();
    useEntityMetadata("expense");
    const updateExpenseMutation = useUpdateMutation({
      mutationFn: entityMutationOptionsFactory("expense", "update"),
      entity: "expense",
    });
    const overrides = useMemo(
      () =>
        createCubbyColumnCollection<ExpenseOut>((add) => {
          // Keeps the `vendor` id and editor/filter wiring, but presents the
          // linked Purchase as the primary accounting relationship.
          add(
            expensePurchaseColumn(queryClient, async (vendor, row) => {
              await updateExpenseMutation.mutateAsync({
                id: row.id,
                data: { vendor },
              });
            }),
          );
          add(
            expenseOrderIdColumn(
              queryClient,
              columnHelper,
              async (orderId, row) => {
                await updateExpenseMutation.mutateAsync({
                  id: row.id,
                  data: { orderId },
                });
              },
            ),
          );
        }),
      // oxlint-disable-next-line react/exhaustive-deps -- updateExpenseMutation changes every render but is functionally stable
      [queryClient],
    );

    return {
      overrides,
      list: expenseListActions,
      above: ({ currentFilters }) =>
        [currentFilters.dataGap]
          .flat()
          .includes("expense_spending_category") ? (
          <p className="px-2 py-1.5 text-sm md:px-4">
            <Link
              to="/categories/suggested"
              className="text-link underline-offset-4 hover:underline"
            >
              Review suggested categories by seller
            </Link>
          </p>
        ) : null,
      footerTotals: ({ currentFilters }) => (
        <ExpenseLedgerSummary filters={currentFilters} />
      ),
      useWorkbench: ({ currentFilters }) => ({
        filterOptionHints: useExpenseFacetHints(currentFilters),
        getRowClassName: rowClassName,
      }),
    };
  },
});

type ExpenseOut = ListRowOf<"expense">;
