import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { skipToken, useQuery } from "@tanstack/react-query";
import { chunk } from "es-toolkit";
import { createContext, type ReactNode, useContext, useMemo } from "react";

import { entityListFor } from "~/entity/entity-list-query";
import { comparedRefs } from "~/entity/machinery/needs-you-parts";
import { useHydrated } from "~/lib/hooks/use-hydrated";

import {
  type CompareEntity,
  type CompareRecordByEntity,
  type FinancialTransactionCompareRecord,
  type LinkedExpenseRecord,
  type PurchaseLinkedEvidence,
  sameCompareEntity,
} from "./duplicate-compare-rows";

const LINKED_PAGE_SIZE = 100;
const ENTITY_BATCH_LIMIT = 100;

/** Exact list fields each entity comparator reads, avoiding unrelated projections. */
const COMPARE_FIELDS: Readonly<Record<CompareEntity, readonly string[]>> = {
  purchase: [
    "date",
    "defaultProjectId",
    "displayLabel",
    "emails",
    "expenseCount",
    "expenseTotal",
    "financialReconciliation",
    "financialReconciliationLabel",
    "notes",
    "orderId",
    "purchaserId",
    "purchaserOverrideId",
    "shipments",
    "spendingCategorySummary",
    "statedTotal",
    "vendorId",
    "vendorName",
  ],
  financialTransaction: [
    "accountId",
    "accountName",
    "allocations",
    "amount",
    "merchant",
    "notes",
    "postedDate",
    "proofTier",
    "purchaseId",
    "rawDescription",
    "sourceRefsLabel",
    "spendingCategoryName",
    "status",
    "transactionDate",
  ],
  product: [
    "brandName",
    "category",
    "categoryId",
    "color",
    "fit",
    "kind",
    "model",
    "name",
    "notes",
    "price",
    "primaryGtin",
    "size",
    "sizeSystem",
  ],
  vendor: [
    "aliases",
    "kind",
    "name",
    "notes",
    "purchaseCount",
    "role",
    "spend",
    "statementLabels",
    "website",
  ],
};

const LINKED_EXPENSE_FIELDS = ["cost", "name", "purchaseId"] as const;
const LINKED_TX_FIELDS = [
  "accountId",
  "accountName",
  "allocations",
  "amount",
  "merchant",
  "postedDate",
  "purchaseId",
  "rawDescription",
  "transactionDate",
] as const;

type EntityRecordMaps = {
  [E in CompareEntity]: ReadonlyMap<string, CompareRecordByEntity[E]>;
};

type BatchContextValue = {
  maps: EntityRecordMaps;
  pendingByEntity: Readonly<Record<CompareEntity, boolean>>;
  errorByEntity: Readonly<Record<CompareEntity, boolean>>;
};

const DuplicateCompareBatchContext = createContext<BatchContextValue | null>(
  null,
);

function useBatchedEntityMap<E extends CompareEntity>(
  entity: E,
  ids: readonly string[],
) {
  const hydrated = useHydrated();
  const uniqueIds = useMemo(() => [...new Set(ids)].sort(), [ids]);
  const enabled = hydrated && uniqueIds.length > 0;
  const plans = useMemo(
    () =>
      enabled
        ? chunk(uniqueIds, ENTITY_BATCH_LIMIT).map((batchIds) =>
            entityListFor(entity).selectedListQueryPlan({
              filters: { ids: batchIds },
              pagination: { pageIndex: 0, pageSize: batchIds.length },
              includeCount: false,
              includeSummaries: false,
              includeActions: false,
              fields: [...COMPARE_FIELDS[entity]],
            }),
          )
        : [],
    [enabled, entity, uniqueIds],
  );
  const query = useQuery({
    queryKey:
      plans.length === 1
        ? plans[0]!.queryKey
        : (["duplicate-compare-batch", entity, uniqueIds] as const),
    queryFn:
      plans.length > 0
        ? async ({ signal }) => {
            const pages = await Promise.all(
              plans.map((plan) => plan.execute(signal)),
            );
            const items: CompareRecordByEntity[E][] = [];
            for (const page of pages) {
              for (const item of page.items) {
                items.push(item as unknown as CompareRecordByEntity[E]);
              }
            }
            return { items };
          }
        : skipToken,
    meta: plans[0]?.meta,
    enabled,
  });
  const map = useMemo(() => {
    const out = new Map<string, CompareRecordByEntity[E]>();
    for (const item of query.data?.items ?? []) {
      out.set(item.id, item);
    }
    return out;
  }, [query.data]);

  return {
    map,
    isPending: enabled && query.isPending,
    isError: enabled && query.isError,
  };
}

export function usePurchaseLinkedEvidence(
  purchaseIds: readonly string[],
  enabled: boolean,
): PurchaseLinkedEvidence & { isPending: boolean } {
  const hydrated = useHydrated();
  const uniqueIds = useMemo(
    () => [...new Set(purchaseIds)].sort(),
    [purchaseIds],
  );
  const active = hydrated && enabled && uniqueIds.length > 0;

  const expensePlans = useMemo(
    () =>
      active
        ? chunk(uniqueIds, ENTITY_BATCH_LIMIT).map((batchIds) =>
            entityListFor("expense").selectedListQueryPlan({
              filters: { purchaseId: batchIds },
              pagination: { pageIndex: 0, pageSize: LINKED_PAGE_SIZE },
              includeCount: true,
              includeSummaries: false,
              includeActions: false,
              fields: [...LINKED_EXPENSE_FIELDS],
            }),
          )
        : [],
    [active, uniqueIds],
  );
  const expensesQuery = useQuery({
    queryKey:
      expensePlans.length === 1
        ? expensePlans[0]!.queryKey
        : (["duplicate-compare-expenses-batch", uniqueIds] as const),
    queryFn:
      expensePlans.length > 0
        ? async ({ signal }) => {
            const pages = await Promise.all(
              expensePlans.map((plan) => plan.execute(signal)),
            );
            const truncated = pages.some((page) =>
              page.meta.totalCount != null
                ? page.meta.totalCount > page.items.length
                : page.items.length >= LINKED_PAGE_SIZE,
            );
            const seen = new Set<string>();
            const items: LinkedExpenseRecord[] = [];
            for (const page of pages) {
              for (const item of page.items) {
                if (seen.has(item.id)) continue;
                seen.add(item.id);
                items.push(item as unknown as LinkedExpenseRecord);
              }
            }
            return { items, truncated };
          }
        : skipToken,
    meta: expensePlans[0]?.meta,
    enabled: active,
  });

  const txPlans = useMemo(
    () =>
      active
        ? chunk(uniqueIds, ENTITY_BATCH_LIMIT).map((batchIds) =>
            entityListFor("financialTransaction").selectedListQueryPlan({
              filters: { purchaseId: batchIds },
              pagination: { pageIndex: 0, pageSize: LINKED_PAGE_SIZE },
              includeCount: true,
              includeSummaries: false,
              includeActions: false,
              fields: [...LINKED_TX_FIELDS],
            }),
          )
        : [],
    [active, uniqueIds],
  );
  const transactionsQuery = useQuery({
    queryKey:
      txPlans.length === 1
        ? txPlans[0]!.queryKey
        : (["duplicate-compare-txs-batch", uniqueIds] as const),
    queryFn:
      txPlans.length > 0
        ? async ({ signal }) => {
            const pages = await Promise.all(
              txPlans.map((plan) => plan.execute(signal)),
            );
            const truncated = pages.some((page) =>
              page.meta.totalCount != null
                ? page.meta.totalCount > page.items.length
                : page.items.length >= LINKED_PAGE_SIZE,
            );
            const seen = new Set<string>();
            const items: FinancialTransactionCompareRecord[] = [];
            for (const page of pages) {
              for (const item of page.items) {
                if (seen.has(item.id)) continue;
                seen.add(item.id);
                items.push(
                  item as unknown as FinancialTransactionCompareRecord,
                );
              }
            }
            return { items, truncated };
          }
        : skipToken,
    meta: txPlans[0]?.meta,
    enabled: active,
  });

  return useMemo(() => {
    const expensesByPurchaseId = new Map<string, LinkedExpenseRecord[]>();
    for (const row of expensesQuery.data?.items ?? []) {
      const pid = fieldValueOf(row.fields.purchaseId);
      if (!pid) continue;
      const list = expensesByPurchaseId.get(pid) ?? [];
      list.push(row);
      expensesByPurchaseId.set(pid, list);
    }

    const transactionsByPurchaseId = new Map<
      string,
      FinancialTransactionCompareRecord[]
    >();
    const requested = new Set(uniqueIds);
    for (const tx of transactionsQuery.data?.items ?? []) {
      const matchedPurchaseIds = new Set<string>();
      for (const allocation of tx.allocations ?? []) {
        if (requested.has(allocation.purchaseId)) {
          matchedPurchaseIds.add(allocation.purchaseId);
        }
      }
      if (
        matchedPurchaseIds.size === 0 &&
        tx.purchaseId &&
        requested.has(tx.purchaseId)
      ) {
        matchedPurchaseIds.add(tx.purchaseId);
      }
      for (const pid of matchedPurchaseIds) {
        const list = transactionsByPurchaseId.get(pid) ?? [];
        list.push(tx);
        transactionsByPurchaseId.set(pid, list);
      }
    }

    return {
      expensesByPurchaseId,
      transactionsByPurchaseId,
      expensesTruncated:
        expensesQuery.isError || Boolean(expensesQuery.data?.truncated),
      transactionsTruncated:
        transactionsQuery.isError || Boolean(transactionsQuery.data?.truncated),
      loaded:
        active && !expensesQuery.isPending && !transactionsQuery.isPending,
      isPending:
        active && (expensesQuery.isPending || transactionsQuery.isPending),
    };
  }, [
    active,
    expensesQuery.data,
    expensesQuery.isError,
    expensesQuery.isPending,
    transactionsQuery.data,
    transactionsQuery.isError,
    transactionsQuery.isPending,
    uniqueIds,
  ]);
}

/**
 * Batches selected-field entity-list reads across a page of Needs you
 * duplicate cards (such as `ClusterRecords`) so 50 cards share one read per
 * entity kind instead of issuing 100+ individual detail reads.
 */
export function DuplicateCompareBatchProvider({
  items,
  children,
}: {
  items: readonly NeedsYouQuestionWire[];
  children: ReactNode;
}) {
  const idsByEntity = useMemo(() => {
    const groups: Record<CompareEntity, string[]> = {
      purchase: [],
      financialTransaction: [],
      product: [],
      vendor: [],
    };
    for (const item of items) {
      const entity = sameCompareEntity(item);
      if (!entity) continue;
      groups[entity].push(item.primaryRef.id);
      for (const ref of comparedRefs(item)) groups[entity].push(ref.id);
    }
    return groups;
  }, [items]);

  const purchases = useBatchedEntityMap("purchase", idsByEntity.purchase);
  const transactions = useBatchedEntityMap(
    "financialTransaction",
    idsByEntity.financialTransaction,
  );
  const products = useBatchedEntityMap("product", idsByEntity.product);
  const vendors = useBatchedEntityMap("vendor", idsByEntity.vendor);

  const value = useMemo<BatchContextValue>(
    () => ({
      maps: {
        purchase: purchases.map,
        financialTransaction: transactions.map,
        product: products.map,
        vendor: vendors.map,
      },
      pendingByEntity: {
        purchase: purchases.isPending,
        financialTransaction: transactions.isPending,
        product: products.isPending,
        vendor: vendors.isPending,
      },
      errorByEntity: {
        purchase: purchases.isError,
        financialTransaction: transactions.isError,
        product: products.isError,
        vendor: vendors.isError,
      },
    }),
    [purchases, transactions, products, vendors],
  );

  return (
    <DuplicateCompareBatchContext.Provider value={value}>
      {children}
    </DuplicateCompareBatchContext.Provider>
  );
}

/**
 * Reads the compared records for one question: uses an enclosing
 * `DuplicateCompareBatchProvider` when present, else runs one batched
 * selected-field list read for this question's shortcodes.
 */
export function useDuplicateCompareRecords<E extends CompareEntity>(
  entity: E,
  ids: readonly string[],
) {
  const batch = useContext(DuplicateCompareBatchContext);
  const localIds = useMemo(() => (batch ? [] : ids), [batch, ids]);
  const local = useBatchedEntityMap(entity, localIds);

  const map = batch ? batch.maps[entity] : local.map;
  const isPending = batch ? batch.pendingByEntity[entity] : local.isPending;
  const isError = batch ? batch.errorByEntity[entity] : local.isError;

  const records = useMemo(
    () => ids.map((id) => map.get(id) ?? null),
    [ids, map],
  );

  return { records, isPending, isError };
}
