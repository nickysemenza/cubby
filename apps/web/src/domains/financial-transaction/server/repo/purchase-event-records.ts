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
  "defaultOutingId",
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
  "pointsAccountId",
  "pointsUsed",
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
  "outingId",
  "productQuantity",
  "productQuantityUnit",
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

const purchaseRecords = {
  name: "Purchase",
  entity: "purchase" as const,
  table: purchase,
  columns: purchaseColumns,
};

const expenseRecords = {
  name: "Expense",
  entity: "expense" as const,
  table: expense,
  columns: expenseColumns,
};

const allocationRecords = {
  name: "FinancialTransactionAllocation",
  entity: undefined,
  table: financialTransactionAllocation,
  columns: allocationColumns,
};

const attributionRecords = {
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
