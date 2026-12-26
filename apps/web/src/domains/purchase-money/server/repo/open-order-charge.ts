import type { ActorContext } from "@cubby/schemas/context";
import type { EmailPurchaseDecisionValue } from "@cubby/schemas/email-fields";
import {
  expenseShortcode,
  type FinancialTransactionId,
  type LedgerPartyId,
  parseEntityId,
  type PurchaseId,
  purchaseShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { paymentTender } from "@cubby/schemas/purchase-import";
import {
  compactStatementMerchantKey,
  MIN_COMPACT_MERCHANT_KEY_LENGTH,
} from "@cubby/schemas/statement-answers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import {
  arePurchasersCompatible,
  DEFAULT_MATCH_WINDOW_DAYS,
} from "~/domains/purchase-money/server/policy/order-match";
import { printsOrderNumber } from "~/domains/purchase-money/server/policy/partial-settlement";
import {
  decisionActor,
  DUPLICATE_FOLD_FIELD,
} from "~/domains/purchase-money/server/repo/itemization-undo";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { financialTransaction, purchase } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import type { DuplicateSettlementOrderInput } from "~/server/generic/problems/repo/unsettled-order-duplicates";

const nearPurchase = z.object({
  id: z.uuid().transform((id) => parseEntityId("purchase", id)),
  shortcode: purchaseShortcode,
  date: z.string(),
  owner: z
    .uuid()
    .transform((id) => parseEntityId("ledgerParty", id))
    .nullable(),
  open: z.boolean(),
  nothingDue: z.boolean(),
});

const emptyOrder = z.object({
  id: z.uuid(),
  shortcode: purchaseShortcode,
  date: z.string(),
  orderId: z.string(),
  updatedAt: z.coerce.date().transform((at) => at.toISOString()),
  vendorId: z.uuid(),
  vendorAccountId: z.uuid().nullable(),
  vendorShortcode: z.string(),
  vendorName: z.string(),
  vendorAliases: z.array(z.string()),
  effectivePurchaserId: z.uuid().nullable(),
  defaultProjectId: z.uuid().nullable(),
  spendingCategoryId: z.uuid().nullable(),
  removed: z.array(z.string()),
  readings: z.array(z.unknown()),
});

/** Whether a mail of this order printed that nothing was left to pay. Then no
 * charge is this order's until somebody says so. */
export const nothingDueSql = (id: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT ${id} AS id`)} link
  JOIN "OrderMailEvent" event ON event.id = link."eventId"
  WHERE link."purchaseId" = ${id} AND link.active
    AND link.decision = ${"linked" satisfies EmailPurchaseDecisionValue}
    AND event.payload->>'nothingDue' = 'true')`;

/** Whether another charge or refund in this window may belong to the Vendor:
 * its statement label starts with the Vendor's name or this charge's own label.
 * A store number, city or ".com" can follow. */
async function hasRivalCharge(
  db: Database,
  charge: {
    id: FinancialTransactionId;
    merchant: string | null;
    vendorId: VendorId;
  },
  first: string,
  last: string,
  /** Only a charge or refund of this amount counts. */
  amountMinor: bigint | null = null,
) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT v.aliases || v.name AS names,
      ARRAY(SELECT DISTINCT label FROM "FinancialTransaction" t,
          unnest(ARRAY[t.merchant, t."rawDescription"]) label
        WHERE t.id <> ${charge.id} AND ${notDeleted("t")} AND t.status <> ${"void"}
          AND coalesce(t."transactionDate", t."postedDate") BETWEEN ${first}::date AND ${last}::date
          AND label IS NOT NULL AND abs(t."amountMinor") = coalesce(${amountMinor}::bigint, abs(t."amountMinor"))
          AND (t."amountMinor" < 0 OR NOT EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" a
            WHERE a."transactionId" = t.id AND ${notDeleted("a")}))) AS labels
    FROM "Vendor" v WHERE v.id = ${charge.vendorId}`);
  const [{ names, labels } = { names: [], labels: [] }] = z
    .array(
      z.object({ names: z.array(z.string()), labels: z.array(z.string()) }),
    )
    .parse(rows);
  const own = [...names, charge.merchant ?? ""]
    .map(compactStatementMerchantKey)
    .filter(Boolean);
  return labels
    .map(compactStatementMerchantKey)
    .some((label) =>
      own.some((name) =>
        name.length < MIN_COMPACT_MERCHANT_KEY_LENGTH
          ? label === name
          : label.startsWith(name),
      ),
    );
}

/** An order with a number but no total, line or payment yet. */
const isEmptyOrder = sql`(p."orderId" IS NOT NULL AND p."statedTotalMinor" IS NULL
  AND p."sourceCurrency" IS NULL AND p."lifecycleDisposition" = ${"active"}
  AND NOT EXISTS (SELECT 1 FROM "Expense" e WHERE e."purchaseId" = p.id AND ${notDeleted("e")})
  AND NOT EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" a WHERE a."purchaseId" = p.id AND ${notDeleted("a")}))`;

/** Who placed it: its own purchaser or account, else the one member its mails came to. */
const orderOwner = sql`coalesce(p."purchaserOverrideId", account."ledgerPartyId", (
  SELECT CASE WHEN count(DISTINCT mail."ledgerPartyId") = 1
    THEN (array_agg(mail."ledgerPartyId"))[1] END
  FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT p.id AS id`)} link
  JOIN "Email" mail ON mail.id = link."emailId"
  WHERE link."purchaseId" = p.id AND link.active
    AND link.decision = ${"linked" satisfies EmailPurchaseDecisionValue}))`;

const mailedOrder = z.object({
  currency: z.string(),
  printedGrandTotal: z.number().nullish(),
  payments: z
    .array(
      z.object({ amount: z.number().nullish(), tender: z.string().nullish() }),
    )
    .nullish(),
});

/** The one amount every reading of an order's mails gives as its total or its
 * card payment, else null. */
function mailedTotalMinor(readings: readonly unknown[]) {
  const orders = z.array(mailedOrder).safeParse(readings).data ?? [];
  const payments = orders.flatMap((order) => order.payments ?? []);
  const amounts = new Set(
    [
      ...orders.map((order) => order.printedGrandTotal),
      ...payments.map((one) => one.amount),
    ]
      .filter((amount) => amount != null)
      .map((amount) => Number(moneyToMinor(amount))),
  );
  return amounts.size === 1 &&
    orders.every(({ currency }) => currency === "USD") &&
    payments.every(({ tender }) => tender !== paymentTender.enum.stored_value)
    ? [...amounts][0]!
    : null;
}

const differ = (line: string | null, order: string | null) =>
  line !== null && order !== null && line !== order;

/**
 * The orders that have a number but nothing else yet, for a charge that was
 * booked before them. One whose mail printed that nothing was left to pay is
 * none of them.
 */
export async function loadEmptyOrders(db: Database, purchaseId?: string) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.date::text AS date, p."orderId", p."updatedAt",
      p."vendorId", p."vendorAccountId", v.shortcode AS "vendorShortcode",
      v.name AS "vendorName", v.aliases AS "vendorAliases",
      ${orderOwner} AS "effectivePurchaserId", p."defaultProjectId", p."spendingCategoryId",
      ARRAY(SELECT a."transactionId"::text FROM "FinancialTransactionAllocation" a
        WHERE a."purchaseId" = p.id) AS removed,
      coalesce((SELECT jsonb_agg(o.extraction->'candidate') FROM "SourceOrderObservation" o
        WHERE o."purchaseId" = p.id AND o."sourceKind" = ${"mail_message"}
          AND jsonb_typeof(o.extraction->'candidate') = 'object'), '[]') AS readings
    FROM "Purchase" p
    JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE ${notDeleted("p")} AND p.date IS NOT NULL AND ${isEmptyOrder}
      AND NOT ${nothingDueSql(sql`p.id`)}
      ${purchaseId ? sql`AND p.id = ${purchaseId}` : sql``}`);
  return z
    .array(emptyOrder)
    .parse(rows)
    .map(({ removed, readings, ...order }): DuplicateSettlementOrderInput => ({
      ...order,
      orderTotalMinor: mailedTotalMinor(readings),
      settledMinor: 0,
      empty: {
        removedTransactionIds: removed,
        chargedFrom: shiftPlainDate(order.date, -POSTING_WINDOW_DAYS),
        isNamedBy: (statement: string | null) =>
          printsOrderNumber(statement, order.orderId),
        isContradictedBy: (line) =>
          differ(line.projectId, order.defaultProjectId) ||
          differ(line.spendingCategoryId, order.spendingCategoryId),
      },
    }));
}

/**
 * The open orders a new charge may pay: orders of its Vendor and member that
 * have a number but no total, line or payment yet. Nothing prints what they
 * cost, so an amount proves nothing. The charge joins only when one order fits,
 * was placed first, and that member has no other Purchase, unbooked charge or
 * refund at the Vendor within the match window. Otherwise somebody must choose,
 * also when a mail of the order printed that nothing was left to pay.
 */
export async function matchOpenOrder(
  db: Database,
  charge: {
    id: FinancialTransactionId;
    kind: string;
    amountMinor: bigint;
    merchant: string | null;
    date: string;
    vendorId: VendorId;
    purchaserId: LedgerPartyId | null;
    notThese: ReadonlySet<string>;
  },
) {
  if (charge.kind !== "purchase" || charge.amountMinor <= 0n)
    return { joins: false, orders: [] };
  const first = shiftPlainDate(charge.date, -DEFAULT_MATCH_WINDOW_DAYS);
  const last = shiftPlainDate(charge.date, DEFAULT_MATCH_WINDOW_DAYS);
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.date::text AS date, ${orderOwner} AS owner,
      (${isEmptyOrder}
        AND NOT EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" a
          WHERE a."purchaseId" = p.id AND a."transactionId" = ${charge.id})) AS open,
      ${nothingDueSql(sql`p.id`)} AS "nothingDue"
    FROM "Purchase" p
    LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
    WHERE p."vendorId" = ${charge.vendorId} AND ${notDeleted("p")}
      AND p.date BETWEEN ${first}::date AND ${last}::date
    ORDER BY p.shortcode`);
  const near = z
    .array(nearPurchase)
    .parse(rows)
    .filter(({ owner }) => arePurchasersCompatible(charge.purchaserId, owner));
  const orders = near.filter(
    ({ id, open }) => open && !charge.notThese.has(id),
  );
  const [order] = orders;
  return {
    joins:
      near.length === 1 &&
      order !== undefined &&
      !order.nothingDue &&
      charge.purchaserId !== null &&
      order.owner === charge.purchaserId &&
      charge.date >= shiftPlainDate(order.date, -POSTING_WINDOW_DAYS) &&
      !(await hasRivalCharge(db, charge, first, last)),
    orders,
  };
}

export const openOrderRefusal = (codes: readonly string[]) =>
  `This charge may pay an order that has no total yet: ${codes.join(", ")}. Set purchaseId to that order, or list each one in rejectedPurchaseIds if the charge is for something else.`;

export const joinReceipt = z.object({
  joinedExpenseId: z.uuid().transform((id) => parseEntityId("expense", id)),
  joinedTransactionId: z
    .uuid()
    .transform((id) => parseEntityId("financialTransaction", id)),
});

/** The one charge that is all an order without a total holds, else null. */
export async function joinedCharge(tx: Database, purchaseId: PurchaseId) {
  const { rows } = await repositoryQueries(tx).execute<
    Record<string, unknown>
  >(sql`
    SELECT e.id AS "joinedExpenseId", e.shortcode, a."transactionId" AS "joinedTransactionId"
    FROM "Purchase" p
    JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
    JOIN "FinancialTransactionAllocation" a ON a."purchaseId" = p.id AND ${notDeleted("a")}
    WHERE p.id = ${purchaseId} AND ${notDeleted("p")}
      AND p."orderId" IS NOT NULL AND p."statedTotalMinor" IS NULL
      AND e."lineBasis" = ${"allocation"} AND e."costMinor" = a."amountMinor"
      AND 1 = ALL (SELECT count(*) FROM "Expense" x WHERE x."purchaseId" = p.id AND ${notDeleted("x")}
        UNION ALL SELECT count(*) FROM "FinancialTransactionAllocation" x WHERE x."purchaseId" = p.id AND ${notDeleted("x")})`);
  return rows[0]
    ? joinReceipt.extend({ shortcode: expenseShortcode }).parse(rows[0])
    : null;
}

/** Whether another unbooked charge, or a refund, of the same amount may be this
 * order's too. */
export async function hasEqualRival(
  db: Database,
  transactionId: string,
  purchaseId: string,
) {
  const [pair] = await repositoryQueries(db)
    .select({
      id: financialTransaction.id,
      merchant: financialTransaction.merchant,
      amount: financialTransaction.amount,
      vendorId: purchase.vendorId,
      date: purchase.date,
    })
    .from(financialTransaction)
    .innerJoin(purchase, eq(purchase.id, parseEntityId("purchase", purchaseId)))
    .where(
      eq(
        financialTransaction.id,
        parseEntityId("financialTransaction", transactionId),
      ),
    );
  return (
    !pair?.date ||
    hasRivalCharge(
      db,
      pair,
      shiftPlainDate(pair.date, -DEFAULT_MATCH_WINDOW_DAYS),
      shiftPlainDate(pair.date, DEFAULT_MATCH_WINDOW_DAYS),
      pair.amount,
    )
  );
}

/** This charge does not pay this order, for every later pass. */
export const keptApart = (
  transactionId: FinancialTransactionId,
  purchaseId: PurchaseId,
) => ({
  channel: "identity" as const,
  kind: "distinct" as const,
  subject: `financialTransaction:${transactionId}`,
  slot: `purchase:${purchaseId}`,
  field: `purchase:${purchaseId}`,
  other: `purchase:${purchaseId}`,
});

/** Leave the receipt that lets a member take this charge off its order again. */
export async function recordOpenOrderJoin(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
) {
  const joined = await joinedCharge(tx, purchaseId);
  if (!joined) return false;
  const reconcileId = crypto.randomUUID();
  const { shortcode: _shortcode, ...receipt } = joined;
  await repositoryQueries(tx)
    .insert(decision)
    .values({
      channel: "assignment",
      subject: `purchase:${purchaseId}`,
      slot: `${DUPLICATE_FOLD_FIELD}:${reconcileId}`,
      field: DUPLICATE_FOLD_FIELD,
      kind: "set",
      value: { reconcileId, ...receipt },
      ...decisionActor(actor),
    });
  return true;
}
