import type { DerivedStoredInput } from "./definition/primitives";
import {
  MERGED_PURCHASES,
  REIMPORT,
  SOURCE_CLAIM_PURCHASE_PATH,
} from "./email-relationship-inputs";

const purchaseExpenses = { table: "Expense", from: "purchaseId", to: "id" };
const mergedPurchaseExpenses = [...MERGED_PURCHASES, purchaseExpenses];
const transactionPurchases = {
  table: "FinancialTransactionAllocation",
  from: "transactionId",
  to: "purchaseId",
};
const sourceClaimExpenses = [
  ...SOURCE_CLAIM_PURCHASE_PATH,
  ...mergedPurchaseExpenses,
];
const FINANCIAL_ACCOUNT_BENEFICIARY_COLUMNS = [
  "ledgerPartyId",
  "fundingPeriods",
  "authorizedUsers",
  "cardNumbers",
  "providerVendorId",
  "primaryCardholderId",
  "primaryCardholderMode",
  "identity",
  "deletedAt",
];

/** Shared effective-project inputs reused by `expense.shares` and `expense.contributions`. */
export const EXPENSE_PRODUCT_INPUT: DerivedStoredInput = {
  table: "Product",
  match: { id: "productId" },
  columns: ["categoryId", "deletedAt"],
};

const EXPENSE_PRODUCT_CATEGORY_PATH = [
  {
    table: "ProductCategory",
    from: "parentId",
    to: "id",
    recursive: { maxDepth: 4 },
  },
  { table: "Product", from: "categoryId", to: "id" },
  { table: "Expense", from: "productId", to: "id" },
];

export const expenseProductCategoryInput = (
  columns: string[],
): DerivedStoredInput => ({
  table: "ProductCategory",
  match: { id: "id" },
  columns,
  path: EXPENSE_PRODUCT_CATEGORY_PATH,
});

export const expenseProjectInput = (columns: string[]): DerivedStoredInput => ({
  table: "Project",
  match: { id: "id" },
  targetWhere: { deletedAt: null },
  columns,
  onInsert: "all",
});

/** Raw inputs of the shared beneficiary seed policy, including purchaser evidence. */
export const EXPENSE_BENEFICIARY_INPUTS: DerivedStoredInput[] = [
  {
    table: "Expense",
    match: { id: "id" },
    columns: [
      "costMinor",
      "date",
      "future",
      "purchaseId",
      "projectId",
      "productId",
      "lineKind",
      "deletedAt",
      "name",
    ],
  },
  { table: "ExpenseAttribution", match: { expenseId: "id" } },
  {
    table: "Purchase",
    match: { id: "id" },
    path: mergedPurchaseExpenses,
  },
  {
    table: "FinancialTransactionAllocation",
    match: { purchaseId: "purchaseId" },
  },
  {
    table: "FinancialTransaction",
    match: { id: "id" },
    path: [transactionPurchases, purchaseExpenses],
  },
  {
    table: "FinancialAccount",
    match: { id: "id" },
    columns: FINANCIAL_ACCOUNT_BENEFICIARY_COLUMNS,
    path: [
      { table: "FinancialTransaction", from: "accountId", to: "id" },
      transactionPurchases,
      purchaseExpenses,
    ],
  },
  {
    table: "VendorAccount",
    match: { id: "id" },
    path: [
      { table: "Purchase", from: "vendorAccountId", to: "id" },
      purchaseExpenses,
    ],
  },
  {
    table: "ImportSourceOrder",
    match: { purchaseId: "id" },
    path: mergedPurchaseExpenses,
    columns: ["sourceClaimId", "purchaseId"],
  },
  {
    table: "ImportSourceClaim",
    match: { id: "id" },
    targetWhere: { deletedAt: null },
    path: sourceClaimExpenses,
    columns: ["canonicalClaimId", "ledgerPartyId", "kind", "externalKey"],
  },
  {
    table: "ImportSourceClaim",
    match: { canonicalClaimId: "id" },
    targetWhere: { deletedAt: null },
    path: sourceClaimExpenses,
    columns: ["canonicalClaimId", "ledgerPartyId", "kind", "externalKey"],
  },
  {
    table: "SourceOrderObservation",
    match: { purchaseId: "id" },
    path: mergedPurchaseExpenses,
    columns: ["purchaseId", "emailId", "ledgerPartyId"],
  },
  {
    table: "SourceOrderObservation",
    match: { id: "id" },
    path: [
      {
        table: "Decision",
        from: "value",
        fromJsonKey: "observationId",
        to: "value",
        jsonKey: "purchaseId",
        where: REIMPORT,
      },
      ...mergedPurchaseExpenses,
    ],
    columns: ["purchaseId", "emailId", "ledgerPartyId"],
  },
  {
    table: "Decision",
    match: { value: "id" },
    json: { key: "purchaseId" },
    where: { channel: "assignment" },
    path: mergedPurchaseExpenses,
  },
  // Household LedgerParty changes (creation, activeFrom, kind, shortcode, name,
  // or deletion) can introduce or alter the household fallback across Expenses
  // without an existing relationship edge. Ordinary relationship edits use the
  // targeted paths above. Mail ingest writes the mail tables continuously and
  // every write would sweep all Expenses, so direct mail-table changes reach
  // beneficiaries through the daily rebuild instead of write capture.
  {
    table: "LedgerParty",
    match: { id: "id" },
    targetWhere: { deletedAt: null },
    columns: ["kind", "name", "shortcode", "activeFrom", "deletedAt"],
    onInsert: "all",
  },
  {
    table: "OrderMail",
    match: { id: "id" },
    capture: false,
    targetWhere: { deletedAt: null },
    columns: ["ledgerPartyId"],
  },
  {
    table: "OrderMailAttachment",
    match: { id: "id" },
    capture: false,
    targetWhere: { deletedAt: null },
    columns: ["orderMailId", "providerAttachmentId"],
  },
  {
    table: "OrderMailEvent",
    match: { id: "id" },
    capture: false,
    targetWhere: { deletedAt: null },
    columns: ["orderMailId", "supersededAt"],
  },
  {
    table: "Email",
    match: { id: "id" },
    capture: false,
    columns: [
      "ledgerPartyId",
      "provider",
      "mailboxId",
      "messageId",
      "orderMailId",
      "deletedAt",
    ],
    targetWhere: { deletedAt: null },
  },
];

const CONTRIBUTION_EXPENSE_CANCELLATION_COLUMNS = [
  "costMinor",
  "date",
  "future",
  "purchaseId",
  "projectId",
  "productId",
  "productQuantity",
  "lineKind",
  "economicRole",
  "bookingTransactionCode",
  "offsetsExpenseId",
  "deletedAt",
];

/**
 * Contribution rows also depend on Purchase-wide cancellation integrity,
 * sibling explicit funder rows so `not_charged` stays coherent across every
 * Expense on a Purchase, and effective project resolution (`Product`,
 * `ProductCategory.feature`/hierarchy, and `Project.deletedAt`).
 */
export const EXPENSE_CONTRIBUTION_INPUTS: DerivedStoredInput[] = [
  {
    table: "Expense",
    match: { id: "id" },
    columns: [...CONTRIBUTION_EXPENSE_CANCELLATION_COLUMNS, "name"],
  },
  {
    table: "Expense",
    match: { purchaseId: "purchaseId" },
    columns: CONTRIBUTION_EXPENSE_CANCELLATION_COLUMNS,
  },
  {
    table: "ExpenseAttribution",
    match: { expenseId: "id" },
    path: [
      { table: "Expense", from: "id", to: "purchaseId" },
      purchaseExpenses,
    ],
  },
  EXPENSE_PRODUCT_INPUT,
  expenseProductCategoryInput(["parentId", "feature", "deletedAt"]),
  expenseProjectInput(["deletedAt"]),
  ...EXPENSE_BENEFICIARY_INPUTS.slice(1),
];
