import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { sql, type SQL } from "drizzle-orm";

import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  financialAccount,
  financialTransaction,
  sourceOccurrence,
  financialTransactionAllocation,
  expense,
  expenseAttribution,
  purchase,
  purchasePaymentEvidence,
  entityAttachment,
  entityExternalId,
  entityLink,
  shipment,
  vendor,
} from "~/server/db/schema";
import {
  descriptionAlias,
  externalAlias,
} from "~/server/domains/financial-transaction/policy/statement-account";
import { defineReadIndex } from "~/server/kernel/api";

export const accountAliases = defineReadIndex(financialAccount, {
  name: "financialAccount.statementAlias",
  standing: true,
  values: (account) =>
    account.deletedAt
      ? []
      : account.sourceAliases.map((alias) =>
          alias.externalAccountId
            ? externalAlias(alias.source, alias.externalAccountId)
            : descriptionAlias(alias.source, alias.alias),
        ),
  project: () => null,
  where: () => notDeleted(financialAccount),
});

export const accountCoreColumns = [
  "name",
  "identity",
  "cardNumbers",
  "fundingPeriods",
  "primaryCardholderId",
  "primaryCardholderMode",
  "authorizedUsers",
  "providerVendorId",
  "ledgerPartyId",
  "deletedAt",
] as const;

export const accountCore = defineReadIndex(financialAccount, {
  name: "financialAccount.statementCore",
  values: (row) => (row.deletedAt ? [] : [row.id, row.shortcode]),
  project: (row) =>
    JSON.stringify(accountCoreColumns.map((field) => row[field])),
  where: (
    values,
  ) => sql`(${financialAccount.id}::text = ANY(${textArrayParam(values)})
    OR ${financialAccount.shortcode} = ANY(${textArrayParam(values)})) AND ${notDeleted(financialAccount)}`,
});

/** One lookup value per transaction: its absolute amount and effective day. */
export const amountDayValue = (amount: bigint, date: string) =>
  `${amount < 0n ? -amount : amount}:${date}`;

/**
 * Matches `FinancialTransaction_amount_day_idx`. Day numbers keep the indexed
 * expression immutable; a date's text output depends on the session DateStyle.
 */
const amountDay = sql`(abs(${financialTransaction.amount})::text || ':' || (coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate}) - DATE '1970-01-01')::text)`;

export const transactionCandidates = defineReadIndex(financialTransaction, {
  name: "transaction.amountDay",
  values: (row) =>
    (row.transactionDate ?? row.postedDate)
      ? [amountDayValue(row.amount, (row.transactionDate ?? row.postedDate)!)]
      : [],
  where: (values) =>
    sql`${amountDay} = ANY(${textArrayParam(
      values.map((value) => {
        const split = value.indexOf(":");
        return `${value.slice(0, split)}:${Date.parse(`${value.slice(split + 1)}T00:00:00Z`) / 86_400_000}`;
      }),
    )})`,
});
/** One lookup value per transaction: its signed amount on any day. */
export const transactionAmounts = defineReadIndex(financialTransaction, {
  name: "transaction.amount",
  values: (row) => [String(row.amount)],
  where: (values) =>
    sql`${financialTransaction.amount} = ANY(${textArrayParam(values)}::bigint[])`,
});
/** The legs a LedgerTransfer links. */
export const transferLegs = defineReadIndex(financialTransaction, {
  name: "transaction.transfer",
  values: (row) => (row.ledgerTransferId ? [row.ledgerTransferId] : []),
  where: (values) =>
    sql`${financialTransaction.ledgerTransferId} = ANY(${columnArrayParam(values)})`,
});
/** Matches `Expense_bookingTransactionCode_idx`; deleted lines included. */
export const bookingExpenses = defineReadIndex(expense, {
  name: "expense.bookingTransaction",
  values: (row) =>
    row.bookingTransactionCode ? [row.bookingTransactionCode] : [],
  where: (values) =>
    sql`${expense.bookingTransactionCode} = ANY(${textArrayParam(values)})`,
});
export const acceptedOccurrences = defineReadIndex(sourceOccurrence, {
  name: "occurrence.transaction",
  values: (row) =>
    row.acceptedTransactionId ? [row.acceptedTransactionId] : [],
  where: (values) =>
    sql`${sourceOccurrence.acceptedTransactionId} = ANY(${columnArrayParam(values)})`,
});
export const transactionAllocations = defineReadIndex(
  financialTransactionAllocation,
  {
    name: "allocation.transaction",
    values: (row) => [row.transactionId],
    where: (values) =>
      sql`${financialTransactionAllocation.transactionId} = ANY(${columnArrayParam(values)})`,
  },
);
export const bookingAttachments = defineReadIndex(entityAttachment, {
  name: "entityAttachment.bookingOwner",
  values: (row) => [row.entityId],
  where: (values) =>
    sql`${entityAttachment.entityId} = ANY(${columnArrayParam(values)})`,
});
export const bookingExternalIds = defineReadIndex(entityExternalId, {
  name: "entityExternalId.bookingOwner",
  values: (row) => [row.entityId],
  where: (values) =>
    sql`${entityExternalId.entityId} = ANY(${columnArrayParam(values)})`,
});
export const bookingLinks = defineReadIndex(entityLink, {
  name: "entityLink.bookingEndpoint",
  values: (row) => [row.fromEntityId, row.toEntityId],
  where: (values) =>
    sql`${entityLink.fromEntityId} = ANY(${columnArrayParam(values)}) OR ${entityLink.toEntityId} = ANY(${columnArrayParam(values)})`,
});
/** The Shipments a Purchase's order association names. */
export const purchaseShipments = defineReadIndex(shipment, {
  name: "shipment.purchase",
  values: (row) => (row.purchaseId ? [row.purchaseId] : []),
  where: (values) =>
    sql`${shipment.purchaseId} = ANY(${columnArrayParam(values)})`,
});
export const purchaseAllocations = defineReadIndex(
  financialTransactionAllocation,
  {
    name: "allocation.purchase",
    values: (row) => [row.purchaseId],
    where: (values) =>
      sql`${financialTransactionAllocation.purchaseId} = ANY(${columnArrayParam(values)})`,
  },
);
export const purchaseExpenses = defineReadIndex(expense, {
  name: "expense.purchase",
  values: (row) => (row.purchaseId ? [row.purchaseId] : []),
  where: (values) =>
    sql`${expense.purchaseId} = ANY(${columnArrayParam(values)})`,
});
export const unlinkedProductExpenses = defineReadIndex(expense, {
  name: "expense.unlinkedProduct",
  values: (row) =>
    !row.deletedAt && !row.purchaseId && row.productId ? [row.productId] : [],
  where: (values) =>
    sql`${expense.productId} = ANY(${columnArrayParam(values)}) AND ${expense.purchaseId} IS NULL AND ${expense.deletedAt} IS NULL`,
});
export const expenseAttributions = defineReadIndex(expenseAttribution, {
  name: "attribution.expense",
  values: (row) => [row.expenseId],
  where: (values) =>
    sql`${expenseAttribution.expenseId} = ANY(${columnArrayParam(values)})`,
});
export const vendorPurchases = defineReadIndex(purchase, {
  name: "purchase.vendorDate",
  values: (row) =>
    row.vendorId && row.date ? [`${row.vendorId}:${row.date}`] : [],
  where: (values) =>
    sql`EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(values.map((value) => ({ vendor: value.slice(0, 36), date: value.slice(37) })))}::jsonb) candidate(vendor uuid,date text) WHERE ${purchase.vendorId}=candidate.vendor AND ${purchase.date}::text=candidate.date)`,
});
export const amountPayments = defineReadIndex(purchasePaymentEvidence, {
  name: "payment.amount",
  values: (row) => [String(row.amountMinor)],
  where: (values) =>
    sql`${purchasePaymentEvidence.amountMinor} = ANY(${textArrayParam(values)}::bigint[])`,
});
export const purchasePayments = defineReadIndex(purchasePaymentEvidence, {
  name: "payment.purchase",
  values: (row) => (row.purchaseId ? [row.purchaseId] : []),
  where: (values) =>
    sql`${purchasePaymentEvidence.purchaseId} = ANY(${columnArrayParam(values)})`,
});
export const orderPayments = defineReadIndex(purchasePaymentEvidence, {
  name: "payment.orderObservation",
  values: (row) => (row.orderObservationId ? [row.orderObservationId] : []),
  where: (values) =>
    sql`${purchasePaymentEvidence.orderObservationId} = ANY(${columnArrayParam(values)})`,
});
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
/** A key's ASCII letters and digits, A-Z lower-cased; every other character is dropped. */
const coarse = (key: string) =>
  key
    .replace(/[A-Z]/gu, (letter) => LOWER[UPPER.indexOf(letter)]!)
    .replace(/[^a-z0-9]/gu, "");
/**
 * A superset of merchant names or aliases whose exact JavaScript key matches.
 * The kernel keeps only rows whose index `values` contain that key. A
 * name whose key equals a requested key is either all ASCII, where trimming,
 * collapsing and lower-casing touch only characters the reduction lower-cases
 * the same way or drops, so both reductions agree; or it holds a non-ASCII
 * character (its UTF-8 byte length exceeds its length), which every lookup
 * selects.
 */
export const merchantNameCandidatesSql = (
  merchant: SQL,
  values: readonly string[],
) =>
  sql`(octet_length(${merchant}) <> char_length(${merchant})
      OR regexp_replace(translate(${merchant}, ${UPPER}, ${LOWER}), '[^abcdefghijklmnopqrstuvwxyz0123456789]', '', 'g') = ANY(${textArrayParam([...new Set(values.map(coarse))])}))`;
const vendorNamesLike = (values: readonly string[]) =>
  sql`EXISTS (SELECT 1 FROM unnest(array_prepend(${vendor.name}, ${vendor.aliases})) alias
    WHERE ${merchantNameCandidatesSql(sql`alias`, values)})`;
/** Merchant-independent Vendor metadata consulted by name candidates and explicit references. */
export const vendorIdentityRows = defineReadIndex(vendor, {
  name: "vendor.identityRow",
  values: (row) => (row.deletedAt ? [] : [row.id]),
  project: (row) =>
    JSON.stringify([row.name, row.itemizationExpectation, row.orderEvidence]),
  where: (values) =>
    sql`${vendor.id} = ANY(${columnArrayParam(values)}) AND ${vendor.deletedAt} IS NULL`,
});

/** Vendor names and aliases by statement merchant key; an empty key is never read. */
export const vendorMerchants = defineReadIndex(vendor, {
  name: "vendor.merchant",
  standing: true,
  values: (row) =>
    row.deletedAt
      ? []
      : [
          ...new Set([row.name, ...row.aliases].map(statementMerchantKey)),
        ].filter(Boolean),
  project: (row, key) =>
    row.aliases.some((alias) => statementMerchantKey(alias) === key)
      ? "alias"
      : null,
  where: vendorNamesLike,
});
