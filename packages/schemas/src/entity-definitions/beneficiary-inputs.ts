import type { DerivedStoredInput } from "./definition/primitives";

const purchaseExpenses = { table: "Expense", from: "purchaseId", to: "id" };
const transactionPurchases = {
  table: "FinancialTransactionAllocation",
  from: "transactionId",
  to: "purchaseId",
};

/** Raw inputs of the shared beneficiary seed policy, including purchaser evidence. */
export const EXPENSE_BENEFICIARY_INPUTS: DerivedStoredInput[] = [
  {
    table: "Expense",
    match: { id: "id" },
    columns: [
      "costMinor",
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
    table: "Decision",
    match: { value: "purchaseId" },
    json: { key: "purchaseId" },
    where: { channel: "assignment" },
  },
  // Household creation and accepted-mail identity changes can introduce a new
  // fallback without an existing cached relationship. Expand conservatively
  // outside member saves; ordinary relationship edits use the paths above.
  // Mail ingest writes the mail tables continuously and every write would
  // sweep all Expenses, so those reach beneficiaries through the daily
  // rebuild instead of write capture.
  {
    table: "LedgerParty",
    match: { id: "id" },
    targetWhere: { deletedAt: null },
    columns: ["kind", "name", "shortcode", "deletedAt"],
  },
  {
    table: "ImportSourceClaim",
    match: { id: "id" },
    targetWhere: { deletedAt: null },
    columns: ["canonicalClaimId", "ledgerPartyId", "kind", "externalKey"],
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
