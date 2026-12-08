import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { expenseCreateInput } from "@cubby/schemas/project";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { getTableName, sql, type SQL } from "drizzle-orm";

import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { idOrShortcodeIn } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  sourceTransactionRecord,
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
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  descriptionAlias,
  externalAlias,
} from "~/server/domains/financial-transaction/policy/statement-account";
import { defineReadIndex } from "~/server/kernel/declare";

export const accountAliases = defineReadIndex(financialAccount, {
  name: "financialAccount.statementAlias",
  sharedLookup: true,
  standing: true,
  routesUntilAccepted: "financialTransaction",
  values: (account) =>
    account.deletedAt
      ? []
      : [
          ...new Set(
            account.sourceAliases.flatMap((alias) => [
              ...(alias.externalAccountId
                ? [externalAlias(alias.source, alias.externalAccountId)]
                : []),
              ...(alias.alias.trim()
                ? [descriptionAlias(alias.source, alias.alias)]
                : []),
            ]),
          ),
        ],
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
  columns: accountCoreColumns,
  values: (row) => (row.deletedAt ? [] : [row.id, row.shortcode]),
  project: (row) =>
    JSON.stringify(accountCoreColumns.map((field) => row[field])),
  where: (values) =>
    sql`${idOrShortcodeIn(financialAccount, values)} AND ${notDeleted(financialAccount)}`,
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
export const acceptedOccurrences = defineReadIndex(sourceTransactionRecord, {
  name: "occurrence.transaction",
  values: (row) =>
    row.acceptedTransactionId ? [row.acceptedTransactionId] : [],
  where: (values) =>
    sql`${sourceTransactionRecord.acceptedTransactionId} = ANY(${columnArrayParam(values)})`,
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
// A SQL prefilter for positive partially paid spending. The reconciler checks
// the complete graph with availableSpendingMinor before offering a match.
const VENDOR_ROLE_SQL = sqlEnumConstant(
  expenseCreateInput.shape.economicRole.unwrap(),
  "vendor",
);
const REIMBURSEMENT_ROLE_SQL = sqlEnumConstant(
  expenseCreateInput.shape.economicRole.unwrap(),
  "reimbursement",
);
const PRINCIPAL_LINE_KIND_SQL = sqlEnumConstant(
  expenseCreateInput.shape.lineKind.unwrap(),
  "principal",
);
const INCOME_KIND_SQL = sqlEnumConstant(financialTransactionKind, "income");

export const openRemainder = (id: SQL) => sql`(
  SELECT CASE WHEN paid > 0 THEN
    (SELECT coalesce(sum(e."costMinor"), 0) FROM "Expense" e
      WHERE e."purchaseId"=${id} AND ${notDeleted("e")} AND NOT e.future AND e."economicRole"=${VENDOR_ROLE_SQL}
        AND (e."costMinor">=0 OR e."lineKind"<>${PRINCIPAL_LINE_KIND_SQL})) - paid ELSE 0 END
  FROM (SELECT coalesce(sum(a."amountMinor"), 0) AS paid
    FROM "FinancialTransactionAllocation" a JOIN "FinancialTransaction" t ON t.id=a."transactionId"
    WHERE a."purchaseId"=${id} AND ${notDeleted("a")} AND a."amountMinor">0 AND t.kind<>${INCOME_KIND_SQL}
      AND NOT EXISTS (SELECT 1 FROM "Expense" e WHERE e."purchaseId"=${id} AND ${notDeleted("e")}
        AND e."economicRole"=${REIMBURSEMENT_ROLE_SQL} AND e."bookingTransactionCode"=t.shortcode)) settlement
)`;

export const purchasesForCharge = (
  requests: readonly {
    key: string;
    vendor: string;
    amount: string;
    day: string;
    refund: boolean;
  }[],
  window: number,
) => sql`
  WITH wanted AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset(${JSON.stringify(requests)}::jsonb)
      AS request(key text,vendor uuid,amount bigint,day date,refund boolean)
  ), remainders AS MATERIALIZED (
    SELECT p.id, p."vendorId", ${openRemainder(sql`p.id`)} AS remaining
    FROM "Purchase" p JOIN (SELECT DISTINCT vendor FROM wanted WHERE amount > 0) sellers
      ON sellers.vendor=p."vendorId" AND ${notDeleted("p")}
  )
  SELECT wanted.key, p.id FROM wanted
  JOIN "Purchase" p ON p."vendorId"=wanted.vendor AND ${notDeleted("p")}
  WHERE p.date BETWEEN wanted.day - ${window}::int AND wanted.day + (CASE WHEN wanted.refund THEN 0 ELSE ${window}::int END)
  UNION
  SELECT wanted.key, r.id FROM wanted JOIN remainders r
    ON r."vendorId"=wanted.vendor AND wanted.amount>0 AND r.remaining>=wanted.amount`;

// One amount band per read; a remainder can admit charges in its band and
// smaller bands. The prepared query still uses the exact requested amount.
const remainderColumns = new Map(
  Object.entries({
    [getTableName(purchase)]: ["vendorId", "deletedAt"],
    [getTableName(expense)]: [
      "purchaseId",
      "cost",
      "lineKind",
      "future",
      "economicRole",
      "bookingTransactionCode",
      "deletedAt",
    ],
    [getTableName(financialTransactionAllocation)]: [
      "purchaseId",
      "transactionId",
      "amountMinor",
      "deletedAt",
    ],
    [getTableName(financialTransaction)]: ["kind"],
  }),
);

export const purchaseRemainderBands = defineReadIndex(purchase, {
  name: "purchase.openRemainderBand",
  values: () => [],
  where: () => sql`false`,
  related: {
    tables: [
      purchase,
      expense,
      financialTransactionAllocation,
      financialTransaction,
    ],
    async load(db, changes) {
      const relevant = changes.filter(({ table, before, after }) =>
        remainderColumns
          .get(table)
          ?.some(
            (column) =>
              !before ||
              !after ||
              !Object.hasOwn(before, column) ||
              !Object.hasOwn(after, column) ||
              before[column] !== after[column],
          ),
      );
      const parents = relevant.flatMap(({ table, id, before, after }) =>
        table === getTableName(purchase)
          ? [id]
          : [before?.purchaseId, after?.purchaseId].filter(
              (id): id is string => typeof id === "string",
            ),
      );
      const transactions = relevant
        .filter(
          ({ table, before, after }) =>
            table === getTableName(financialTransaction) &&
            before &&
            after &&
            before.kind !== after.kind,
        )
        .map(({ id }) => id);
      if (!parents.length && !transactions.length) return [];
      const vendors = relevant.flatMap(({ table, id, before, after }) =>
        table === getTableName(purchase)
          ? [before?.vendorId, after?.vendorId].flatMap((vendor) =>
              typeof vendor === "string" ? [{ id, vendor }] : [],
            )
          : [],
      );
      const result = await repositoryQueries(db).execute<{
        id: string;
        values: string[];
        matches: boolean;
      }>(sql`
        WITH affected AS (
          SELECT unnest(${columnArrayParam(parents)}::uuid[]) AS id
          UNION SELECT a."purchaseId" FROM "FinancialTransactionAllocation" a
            WHERE a."transactionId"=ANY(${columnArrayParam(transactions)}::uuid[]) AND ${notDeleted("a")}
        ), roster AS (
          SELECT p.id, p."vendorId" AS vendor FROM "Purchase" p JOIN affected USING (id) WHERE p."vendorId" IS NOT NULL
          UNION SELECT id,vendor FROM jsonb_to_recordset(${JSON.stringify(vendors)}::jsonb) AS v(id uuid,vendor uuid)
        )
        SELECT roster.id, ARRAY(SELECT roster.vendor::text || ':' || band
          FROM generate_series(1, 19) band) AS values, false AS matches FROM roster
        UNION ALL
        SELECT p.id, ARRAY(SELECT p."vendorId"::text || ':' || band
          FROM generate_series(1, least(19, length(trunc(remainder)::text))) band WHERE remainder > 0), true
        FROM "Purchase" p JOIN affected USING (id)
        CROSS JOIN LATERAL (SELECT ${openRemainder(sql`p.id`)} AS remainder OFFSET 0) balance
        WHERE p."vendorId" IS NOT NULL AND ${notDeleted("p")}`);
      return result.rows;
    },
  },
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
  columns: ["orderObservationId"],
  values: (row) => (row.orderObservationId ? [row.orderObservationId] : []),
  where: (values) =>
    sql`${purchasePaymentEvidence.orderObservationId} = ANY(${columnArrayParam(values)})`,
});
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ\u212A";
const LOWER = "abcdefghijklmnopqrstuvwxyzk";
/** A key's ASCII letters (plus U+212A Kelvin sign, the sole non-ASCII char whose JS lower-case is ASCII) and digits; every other character is dropped. */
const coarse = (key: string) =>
  key
    .replace(/[A-Z\u212A]/gu, (letter) => LOWER[UPPER.indexOf(letter)]!)
    .replace(/[^a-z0-9]/gu, "");
/** Matches `Vendor_coarse_name_live_idx` with literal constants so Postgres plans an index scan. */
const coarseMerchantKeySql = (expr: SQL) =>
  sql`regexp_replace(translate(${expr}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ\u212A', 'abcdefghijklmnopqrstuvwxyzk'), '[^abcdefghijklmnopqrstuvwxyz0123456789]', '', 'g')`;
const hasNonAscii = (values: readonly string[]) =>
  values.some((value) => {
    for (let index = 0; index < value.length; index++) {
      if (value.charCodeAt(index) > 0x7f) return true;
    }
    return false;
  });
/**
 * A superset of merchant names or aliases whose exact JavaScript key matches.
 * The kernel keeps only rows whose index `values` contain that key. When all
 * requested keys are ASCII, every character in a matching name either lowers to
 * an ASCII letter/digit (A-Z, a-z, 0-9, or U+212A) or is dropped by both
 * reductions (ASCII punctuation and any Unicode whitespace), so coarse equality
 * alone is a sound superset. Only non-ASCII lookup keys need the non-ASCII arm.
 */
export const merchantNameCandidatesSql = (
  merchant: SQL,
  values: readonly string[],
) => {
  const coarseMatch = sql`${coarseMerchantKeySql(merchant)} = ANY(${textArrayParam([...new Set(values.map(coarse))])})`;
  if (!hasNonAscii(values)) return coarseMatch;
  return sql`(octet_length(${merchant}) <> char_length(${merchant}) OR ${coarseMatch})`;
};
const vendorNamesLike = (values: readonly string[]) => {
  const coarseValues = [...new Set(values.map(coarse))];
  const arms: SQL[] = [
    sql`SELECT ${vendor.id} FROM ${vendor}
      WHERE ${vendor.deletedAt} IS NULL
        AND ${coarseMerchantKeySql(sql`${vendor.name}`)} = ANY(${textArrayParam(coarseValues)})`,
    sql`SELECT ${vendor.id} FROM ${vendor}
      WHERE ${vendor.deletedAt} IS NULL
        AND cardinality(${vendor.aliases}) > 0
        AND EXISTS (SELECT 1 FROM unnest(${vendor.aliases}) alias
          WHERE ${merchantNameCandidatesSql(sql`alias`, values)})`,
  ];
  if (hasNonAscii(values)) {
    arms.push(
      sql`SELECT ${vendor.id} FROM ${vendor}
        WHERE ${vendor.deletedAt} IS NULL
          AND octet_length(${vendor.name}) <> char_length(${vendor.name})`,
    );
  }
  return sql`${vendor.id} = ANY(ARRAY(${sql.join(arms, sql` UNION `)}))`;
};
/** Merchant-independent Vendor metadata consulted by name candidates and explicit references. */
export const vendorIdentityRows = defineReadIndex(vendor, {
  name: "vendor.identityRow",
  sharedLookup: true,
  acceptedProjection: 1,
  values: (row) => (row.deletedAt ? [] : [row.id]),
  project: (row) =>
    JSON.stringify([row.name, row.itemizationExpectation, row.orderEvidence]),
  where: (values) =>
    sql`${vendor.id} = ANY(${columnArrayParam(values)}) AND ${vendor.deletedAt} IS NULL`,
});

/** Vendor names and aliases by statement merchant key; an empty key is never read. */
export const vendorMerchants = defineReadIndex(vendor, {
  name: "vendor.merchant",
  sharedLookup: true,
  acceptedProjection: 1,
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

export const idsFor = (keys: readonly string[], prefix: string) =>
  keys
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
