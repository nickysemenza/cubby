import type { FinancialTransactionFilters } from "@cubby/schemas/financial-transaction";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityListFor } from "~/entity/entity-list";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { ListWorkbench } from "~/entity/table/list-workbench";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";
import { formatCurrency } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { AddIcon } from "~/ui/icons/add.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const EMBEDDED_TABLE_STATE = {
  initialSort: "effectiveDate",
  initialSortDesc: true,
  urlSync: false,
  readUrlState: false,
  syncPaginationToUrl: false,
} as const;

export interface LinkedTransactionsOperations {
  list: ListQueryOptionsFn<
    FinancialTransactionFilters,
    FinancialTransactionOut
  >;
}

const productionOperations: LinkedTransactionsOperations = {
  list: entityListFor("financialTransaction").listQueryPlan,
};

/**
 * The amount the purchase's section read gives a linked transaction: the slice this purchase
 * received, worded by the server ("$42.50 of $91.00" when the charge settled several orders).
 */
export type LinkedAmounts = ReadonlyMap<string, string>;

// Scoped to one purchase, the slice is the honest figure — the full charge
// settled several orders, and showing it here would overstate what this one
// received. The whole amount stays visible beside it so the split is legible.
// Where the server's section read supplies the slice (`amounts`), it is used as
// given; the allocation lookup below is only the fallback for a table without one.
function linkedTransactionAmount(
  transaction: FinancialTransactionOut,
  purchaseId: string | undefined,
  amounts?: LinkedAmounts,
) {
  const given = amounts?.get(transaction.id);
  if (given) return given;
  const slice = purchaseId
    ? transaction.allocations.find(
        (allocation) => allocation.purchaseId === purchaseId,
      )
    : undefined;
  if (!slice || transaction.allocations.length <= 1)
    return formatCurrency(transaction.amount);
  return (
    <>
      {formatCurrency(slice.amount)}
      <span className="ml-2 text-muted-foreground">
        of {formatCurrency(transaction.amount)}
      </span>
    </>
  );
}

/**
 * Server-backed linked-evidence ledger for account and Purchase detail plates.
 * Inherits columns from `financialTransaction.presentation.list.embeddedColumns`,
 * dropping the back-reference column already supplied by the enclosing record.
 */
export function LinkedTransactions({
  accountId,
  purchaseId,
  operations = productionOperations,
  onAddTransaction,
  onEditTransaction,
  amounts,
  showToolbar = false,
}: {
  accountId?: string;
  purchaseId?: string;
  /** The server-read amount for each transaction on this purchase. */
  amounts?: LinkedAmounts;
  operations?: LinkedTransactionsOperations;
  onAddTransaction?: () => void;
  onEditTransaction?: (transaction: FinancialTransactionOut) => void;
  /** Overview sections omit the toolbar; workbench dialogs may enable it. */
  showToolbar?: boolean;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("financialTransaction");
  const onSaveField = useEntityFieldSave("financialTransaction");
  const listQueryOptions = useCallback(
    (params: Parameters<LinkedTransactionsOperations["list"]>[0]) =>
      operations.list(params),
    [operations],
  );
  const helper = useMemo(
    () => createCubbyColumnHelper<FinancialTransactionOut>(),
    [],
  );
  const scope = useMemo<Partial<FinancialTransactionFilters>>(() => {
    const filters: Partial<FinancialTransactionFilters> = {};
    if (accountId) {
      filters.accountId = parseShortcodeFor("financialAccount", accountId);
    }
    if (purchaseId) {
      filters.purchaseId = parseShortcodeFor("purchase", purchaseId);
    }
    return filters;
  }, [accountId, purchaseId]);
  const embeddedColumns = useMemo(() => {
    const declared =
      entityMetadata(queryClient, "financialTransaction").summary.list
        .embeddedColumns ?? [];
    return declared.filter(
      (column) =>
        !(accountId && column === "accountId") &&
        !(purchaseId && column === "purchaseId"),
    );
  }, [accountId, purchaseId, queryClient]);
  const initialColumnVisibility = useMemo(() => {
    const { fields, relatedViews } = entityMetadata(
      queryClient,
      "financialTransaction",
    );
    const added = [
      "machineryStage",
      ...relatedViews.map((view) => `related:${view.key}`),
      ...fields.fields
        .filter(
          (field) =>
            field.display.list &&
            field.display.standard &&
            field.display.standard !== "name",
        )
        .map((field) => field.display.columnId ?? field.key),
    ];
    return Object.fromEntries(
      added
        .filter((id) => !embeddedColumns.includes(id))
        .map((id) => [id, false]),
    );
  }, [embeddedColumns, queryClient]);
  const hiddenFilterColumns = useMemo(
    () => [
      ...(accountId ? ["accountId"] : []),
      ...(purchaseId ? ["purchaseId"] : []),
    ],
    [accountId, purchaseId],
  );
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<FinancialTransactionOut>((add) => {
        createEntityDisplayColumns(
          queryClient,
          "financialTransaction",
          helper,
          createCubbyColumnCollection<FinancialTransactionOut>((override) =>
            override(
              helper.accessor("amount", {
                cell: (info) =>
                  linkedTransactionAmount(
                    info.row.original,
                    purchaseId,
                    amounts,
                  ),
              }),
            ),
          ),
          {
            only: embeddedColumns,
            skipSpecialized: true,
            onSaveField,
          },
        ).visit(add);
        if (onEditTransaction) {
          add(
            helper.display({
              id: "editTransaction",
              header: "",
              enableSorting: false,
              meta: {
                className: "w-12",
              },
              cell: ({ row }) => (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Edit ${row.original.displayName}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onEditTransaction(row.original);
                  }}
                >
                  <EditIcon />
                </Button>
              ),
            }),
          );
        }
      }),
    [
      amounts,
      embeddedColumns,
      helper,
      onEditTransaction,
      onSaveField,
      purchaseId,
      queryClient,
    ],
  );
  const list = useEntityList<
    FinancialTransactionOut,
    FinancialTransactionFilters
  >({
    entity: "financialTransaction",
    queryOptions: listQueryOptions,
    scopeFilters: scope,
    columns,
    hiddenFilterColumns,
    nameClassName: "w-40",
    tableStateOptions: EMBEDDED_TABLE_STATE,
    includeCatalogActions: false,
    selectable: false,
    initialColumnVisibility,
  });

  return (
    <Stack gap="xs">
      {onAddTransaction ? (
        <Row justify="end">
          <Button type="button" size="sm" onClick={onAddTransaction}>
            <AddIcon />
            Add transaction
          </Button>
        </Row>
      ) : null}
      <ListWorkbench
        model={list.workbench}
        ariaLabel="Linked transactions"
        mode="embedded"
        toolbarMode={showToolbar ? "internal" : "none"}
        showColumnMenu={showToolbar}
        emptyState={
          <EmptyState
            size="page"
            description="Settlement evidence can remain unmatched until there is one truthful Purchase to link."
          >
            No linked transactions
          </EmptyState>
        }
      />
    </Stack>
  );
}

type FinancialTransactionOut = ListRowOf<"financialTransaction">;
