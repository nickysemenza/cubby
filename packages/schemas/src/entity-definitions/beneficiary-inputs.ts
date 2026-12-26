import type { DerivedStoredInput } from "./definition/primitives";
import {
  MERGED_PURCHASES,
  SOURCE_CLAIM_PURCHASE_PATH,
} from "./email-relationship-inputs";

const purchaseExpenses = { table: "Expense", from: "purchaseId", to: "id" };
const transactionPurchases = {
  table: "FinancialTransactionAllocation",
  from: "transactionId",
  to: "purchaseId",
};
const sourceClaimExpenses = [...SOURCE_CLAIM_PURCHASE_PATH, purchaseExpenses];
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
  { table: "Purchase", match: { id: "purchaseId" } },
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
    match: { purchaseId: "purchaseId" },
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
    path: [...MERGED_PURCHASES, purchaseExpenses],
    columns: ["purchaseId", "emailId", "ledgerPartyId"],
  },
  {
    table: "Decision",
    match: { value: "purchaseId" },
    json: { key: "purchaseId" },
    where: { channel: "assignment" },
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
 * Contribution rows also depend on Purchase-wide cancellation integrity and
 * sibling explicit funder rows so `not_charged` stays coherent across every
 * Expense on a Purchase.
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
  ...EXPENSE_BENEFICIARY_INPUTS.slice(1),
];
