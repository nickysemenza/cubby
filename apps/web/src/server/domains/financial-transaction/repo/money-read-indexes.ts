import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { getTableName, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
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
  sourceTransactionRecord,
  vendor,
} from "~/server/db/schema";
import { defineReadIndex, type IndexChange } from "~/server/kernel/api";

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
const descriptorPair = z.tuple([z.string(), z.string()]);
/** One lookup value per source and exact account descriptor. */
export const descriptorValue = (source: string, descriptor: string) =>
  JSON.stringify([source, descriptor]);

/** The live transaction a live occurrence headed by observation `id` accepted. */
const acceptedBy = (id: SQL) => sql`
  SELECT t.id, t."accountId" FROM "SourceOccurrence" o
  JOIN "FinancialTransaction" t ON t.id = o."acceptedTransactionId" AND ${notDeleted("t")}
  WHERE o."currentObservationId" = ${id} AND ${notDeleted("o")}
    AND o."withdrawnAt" IS NULL AND o."supersededByOccurrenceId" IS NULL`;

/**
 * One accepted transaction per account among the live occurrences headed by
 * an observation of this exact source, descriptor and provider account id;
 * at most one row per account, so a long-lived descriptor reads only its
 * distinct accounts.
 */
export const descriptorAcceptedTransactions = (
  source: string,
  descriptor: string,
  /** Observations under the same provider account id; a missing id teaches nothing. */
  providerAccountId: string,
) => sql`${financialTransaction.id} IN (
  SELECT DISTINCT ON (accepted."accountId") accepted.id
  FROM "SourceTransactionRecord" r CROSS JOIN LATERAL (${acceptedBy(sql`r.id`)}) accepted
  WHERE r.source = ${source} AND r."accountDescriptor" = ${descriptor} AND ${notDeleted("r")}
    AND r."providerAccountId" = ${providerAccountId})`;

const changed = (change: IndexChange, columns: readonly string[]) =>
  !change.before ||
  !change.after ||
  columns.some(
    (column) =>
      String(change.before![column] ?? null) !==
      String(change.after![column] ?? null),
  );

/**
 * Observations heading an accepted occurrence, by source and descriptor: a
 * held statement row learns its account from them. Membership follows the
 * observation, its occurrence's acceptance and head, and the accepted
 * transaction's account.
 */
export const acceptedDescriptorObservations = defineReadIndex(
  sourceTransactionRecord,
  {
    name: "observation.acceptedDescriptor",
    values: (row) => [descriptorValue(row.source, row.accountDescriptor)],
    where: (values) =>
      sql`EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(
        values.map((value) => {
          const [source, descriptor] = descriptorPair.parse(JSON.parse(value));
          return { source, descriptor };
        }),
      )}::jsonb) AS wanted(source text, descriptor text)
        WHERE wanted.source = ${sourceTransactionRecord.source} AND wanted.descriptor = ${sourceTransactionRecord.accountDescriptor})
        AND ${notDeleted(sourceTransactionRecord)}
        AND EXISTS (${acceptedBy(sql`${sourceTransactionRecord.id}`)})`,
    related: {
      tables: [sourceTransactionRecord, sourceOccurrence, financialTransaction],
      async load(db, changes) {
        const observations = new Set<string>();
        const before = new Map<string, string>();
        const transactions: string[] = [];
        // A new observation, or a new occurrence that accepted nothing, heads
        // no accepted occurrence yet: the acceptance or head change that
        // would make it one arrives as its own occurrence change.
        for (const change of changes) {
          if (change.table === getTableName(sourceTransactionRecord)) {
            if (
              !change.before ||
              !changed(change, [
                "source",
                "accountDescriptor",
                "deletedAt",
                "occurrenceId",
              ])
            )
              continue;
            observations.add(change.id);
            const prior = change.before;
            if (
              typeof prior?.source === "string" &&
              typeof prior.accountDescriptor === "string"
            )
              before.set(
                change.id,
                descriptorValue(prior.source, prior.accountDescriptor),
              );
          } else if (change.table === getTableName(sourceOccurrence)) {
            if (
              (!change.before && !change.after?.acceptedTransactionId) ||
              !changed(change, [
                "acceptedTransactionId",
                "currentObservationId",
                "deletedAt",
                "withdrawnAt",
                "supersededByOccurrenceId",
              ])
            )
              continue;
            for (const image of [change.before, change.after])
              if (typeof image?.currentObservationId === "string")
                observations.add(image.currentObservationId);
          } else if (
            change.table === getTableName(financialTransaction) &&
            change.before &&
            changed(change, ["accountId", "deletedAt"])
          )
            transactions.push(change.id);
        }
        const q = repositoryQueries(db);
        if (transactions.length) {
          const heads = await q.execute<{ id: string }>(sql`
            SELECT "currentObservationId" AS id FROM "SourceOccurrence"
            WHERE "acceptedTransactionId" = ANY(${columnArrayParam(transactions)}::uuid[])
              AND "currentObservationId" IS NOT NULL`);
          for (const row of heads.rows) observations.add(row.id);
        }
        if (!observations.size) return [];
        const rows = await q.execute<{
          id: string;
          source: string;
          accountDescriptor: string;
          matches: boolean;
        }>(sql`
          SELECT r.id, r.source, r."accountDescriptor",
            (${notDeleted("r")} AND EXISTS (${acceptedBy(sql`r.id`)})) AS matches
          FROM "SourceTransactionRecord" r
          WHERE r.id = ANY(${columnArrayParam([...observations])}::uuid[])`);
        const found = new Set(rows.rows.map((row) => row.id));
        return [
          ...rows.rows.map((row) => ({
            id: row.id,
            values: [
              ...new Set([
                descriptorValue(row.source, row.accountDescriptor),
                ...(before.has(row.id) ? [before.get(row.id)!] : []),
              ]),
            ],
            matches: row.matches,
          })),
          ...[...before]
            .filter(([id]) => !found.has(id))
            .map(([id, value]) => ({ id, values: [value], matches: false })),
        ];
      },
    },
  },
);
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
export const vendorNames = defineReadIndex(vendor, {
  name: "vendor.name",
  values: (row) =>
    [row.name, ...row.aliases].map((name) => name.trim().toLowerCase()),
  where: vendorNamesLike,
});
/** Vendor names and aliases by statement merchant key; an empty key is never read. */
export const vendorMerchants = defineReadIndex(vendor, {
  name: "vendor.merchant",
  values: (row) =>
    [...new Set([row.name, ...row.aliases].map(statementMerchantKey))].filter(
      Boolean,
    ),
  where: vendorNamesLike,
});
