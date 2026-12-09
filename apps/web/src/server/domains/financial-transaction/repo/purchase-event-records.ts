import {
  expense,
  expenseAttribution,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";

const purchaseColumns: readonly string[] = [
  "vendorId",
  "vendorAccountId",
  "purchaserOverrideId",
  "defaultProjectId",
  "defaultTrade",
  "spendingCategoryId",
  "spendingCategoryOrigin",
  "lifecycleDisposition",
  "itemizationExpectation",
  "orderId",
  "displayLabel",
  "date",
  "statedTotal",
  "sourceCurrency",
  "sourceStatedTotalMinor",
  "fxStatus",
  "fxRate",
  "fxRateDate",
  "notes",
];

const expenseColumns: readonly string[] = [
  "name",
  "cost",
  "sourceCurrency",
  "sourceCostMinor",
  "date",
  "lineKind",
  "lineBasis",
  "costType",
  "trade",
  "url",
  "notes",
  "future",
  "projectId",
  "productId",
  "productQuantity",
  "purchaseId",
  "spendingCategoryId",
  "economicRole",
  "bookingTransactionCode",
];

const allocationColumns: readonly string[] = [
  "transactionId",
  "purchaseId",
  "amountMinor",
  "confirmsMerchant",
];

const attributionColumns: readonly string[] = [
  "expenseId",
  "role",
  "ledgerPartyId",
  "weight",
];

export const purchaseRecords = {
  name: "Purchase",
  entity: "purchase" as const,
  table: purchase,
  columns: purchaseColumns,
};

export const expenseRecords = {
  name: "Expense",
  entity: "expense" as const,
  table: expense,
  columns: expenseColumns,
};

export const allocationRecords = {
  name: "FinancialTransactionAllocation",
  entity: undefined,
  table: financialTransactionAllocation,
  columns: allocationColumns,
};

export const attributionRecords = {
  name: "ExpenseAttribution",
  entity: undefined,
  table: expenseAttribution,
  columns: attributionColumns,
};

export const purchaseEventTables = {
  purchase: { table: purchase, target: purchaseRecords },
  expense: { table: expense, target: expenseRecords },
  FinancialTransactionAllocation: {
    table: financialTransactionAllocation,
    target: allocationRecords,
  },
  ExpenseAttribution: { table: expenseAttribution, target: attributionRecords },
} as const;
export type PurchaseEventTable = keyof typeof purchaseEventTables;

/** Exact minor units enter retained JSON as decimal strings. */
export function restorePurchaseValues(values: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      ["cost", "statedTotal", "amountMinor"].includes(key) &&
      typeof value === "string"
        ? BigInt(value)
        : value,
    ]),
  );
}
