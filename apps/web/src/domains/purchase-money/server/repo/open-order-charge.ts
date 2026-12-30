import type { ActorContext } from "@cubby/schemas/context";
import type { EmailPurchaseDecisionValue } from "@cubby/schemas/email-fields";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import {
  expenseShortcode,
  type FinancialTransactionId,
  type LedgerPartyId,
  parseEntityId,
  type PurchaseId,
  purchaseShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { normalizeOrderKey } from "@cubby/schemas/purchase-order-identity";
import {
  compactStatementMerchantKey,
  MIN_COMPACT_MERCHANT_KEY_LENGTH,
} from "@cubby/schemas/statement-answers";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sql, type SQLWrapper } from "drizzle-orm";
import { z } from "zod";

import {
  emailLinkDecisionsForEmailsSql,
  emailLinkDecisionsForPurchasesSql,
} from "~/domains/email/server/repo/email-decision-sql";
import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import { arePurchasersCompatible } from "~/domains/purchase-money/server/policy/order-match";
import { orderOnStatement } from "~/domains/purchase-money/server/policy/partial-settlement";
import {
  decisionActor,
  DUPLICATE_FOLD_FIELD,
} from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  mailFitsVendorSql,
  normalizedOrderIdSql,
} from "~/domains/purchase-money/server/repo/order-identity-sql";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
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

const mailedOrder = z.object({
  currency: z.string().nullish(),
  printedGrandTotal: z.number().nullish(),
  payments: z.array(z.object({ amount: z.number().nullish() })).nullish(),
});

const emptyOrder = z.object({
  id: z.uuid().transform((id) => parseEntityId("purchase", id)),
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
  removed: z.array(z.string()),
  readings: z.array(mailedOrder).catch([]),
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
) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT v.aliases || v.name AS names,
      ARRAY(SELECT DISTINCT label FROM "FinancialTransaction" t,
          unnest(ARRAY[t.merchant, t."rawDescription"]) label
        WHERE t.id <> ${charge.id} AND ${notDeleted("t")} AND t.status <> ${"void"}
          AND coalesce(t."transactionDate", t."postedDate") BETWEEN ${first}::date AND ${last}::date
          AND label IS NOT NULL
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

export const refusedPurchasesSql = (orderIds: readonly PurchaseId[]) =>
  sql`
    WITH wanted AS MATERIALIZED (
      SELECT id, "vendorId", ${normalizedOrderIdSql(sql`"orderId"`)} AS key
      FROM "Purchase" WHERE id = ANY(${uuidArrayParam(orderIds)}) AND "orderId" IS NOT NULL
    ), matched AS (
      SELECT wanted.id AS "order", wanted."vendorId", mail.id, mail.checksum, mail."orderMailId"
      FROM wanted
      JOIN "Email" mail ON ${notDeleted("mail")}
        AND jsonb_typeof(mail."orderKeys") = 'array'
        AND mail."orderKeys" ? wanted.key
      UNION
      SELECT wanted.id AS "order", wanted."vendorId", mail.id, mail.checksum, mail."orderMailId"
      FROM wanted
      JOIN "OrderMailEvent" event ON ${normalizedOrderIdSql(sql`event."orderId"`)} = wanted.key
      JOIN "Email" mail ON mail."orderMailId" = event."orderMailId"
        AND ${notDeleted("mail")}
    ), mails AS MATERIALIZED (
      SELECT matched."order", matched.id, matched.checksum
      FROM matched
      LEFT JOIN "OrderMail" original ON original.id = matched."orderMailId"
      WHERE ${mailFitsVendorSql(sql`original."vendorId"`, sql`matched."vendorId"`)}
    )
    SELECT DISTINCT mails."order", refused."purchaseId" AS id
    FROM ${emailLinkDecisionsForEmailsSql(sql`ARRAY(SELECT id FROM mails)`)} refused
    JOIN mails ON mails.id = refused."emailId" AND mails.checksum = refused."evidenceChecksum"
    WHERE refused.active AND refused.authority = ${feedbackAuthority.enum.member}
      AND refused.decision <> ${"linked" satisfies EmailPurchaseDecisionValue}`;

/** The Purchases a member refused for each of these orders: on an Email of its
 * Vendor that carries its number, in the text or on an event. A number that was
 * withdrawn still says which mail the member refused. */
export async function refusedPurchases(
  db: Database,
  orderIds: readonly PurchaseId[],
) {
  const refused = new Map<string, Set<PurchaseId>>();
  if (!orderIds.length) return refused;
  const { rows } = await repositoryQueries(db).execute<{
    order: string;
    id: string;
  }>(refusedPurchasesSql(orderIds));
  for (const { order, id } of rows)
    refused.set(
      order,
      (refused.get(order) ?? new Set()).add(parseEntityId("purchase", id)),
    );
  return refused;
}

/** The one total in dollars that every mail of an order gives, as total or as
 * its only payment. Nothing when they give several, or none. */
function mailedTotal(orders: readonly z.output<typeof mailedOrder>[]) {
  const amounts = new Set(
    orders.flatMap(({ currency, printedGrandTotal, payments }) => {
      const printed = [
        printedGrandTotal,
        ...(payments ?? []).map(({ amount }) => amount),
      ].filter((amount) => amount != null);
      const isClear = currency === "USD" && (payments ?? []).length < 2;
      return printed.map((amount) =>
        isClear ? Number(moneyToMinor(amount)) : null,
      );
    }),
  );
  return amounts.size === 1 ? [...amounts][0]! : null;
}

const corroboratedQueryRow = z.object({
  order: z.string(),
  id: z.uuid().transform((id) => parseEntityId("purchase", id)),
});

/**
 * Unnumbered live Purchases at the same Vendor that already hold verified
 * order-specific evidence for each requested `(vendorId, orderKey)`:
 * - an active linked Email with a fresh checksum, compatible owner, matching
 *   Vendor, and unambiguous normalized order key (`Email.orderKeys` or current
 *   `OrderMailEvent.orderId`), or
 * - a live Shipment carrying that normalized `orderId`,
 * excluding any Purchase carrying a live Shipment with a different order number.
 */
async function findCorroboratedUnnumberedPurchases(
  db: RepositoryQueryInput,
  requests: readonly {
    order: string;
    vendorId: string;
    orderKey: string;
    owner: string | null;
  }[],
): Promise<Map<string, Set<PurchaseId>>> {
  const result = new Map<string, Set<PurchaseId>>();
  const normalized = requests
    .map((req) => ({
      order: req.order,
      vendorId: req.vendorId,
      key: normalizeOrderKey(req.orderKey),
      owner: req.owner,
    }))
    .filter((req) => req.key.length > 0);
  if (!normalized.length) return result;

  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    WITH wanted AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(normalized)}::jsonb)
        AS w("order" text, "vendorId" uuid, key text, owner uuid)
    ), candidate_mails AS (
      SELECT wanted."order", wanted."vendorId", wanted.key, wanted.owner,
        mail.id, mail.checksum, mail."orderMailId", mail."orderKeys", mail."mailKeysChecksum"
      FROM wanted
      JOIN "Email" mail ON ${notDeleted("mail")}
        AND mail."mailKeysChecksum" = mail.checksum
        AND jsonb_typeof(mail."orderKeys") = 'array'
        AND mail."orderKeys" ? wanted.key
        AND (wanted.owner IS NULL OR mail."ledgerPartyId" IS NULL OR mail."ledgerPartyId" = wanted.owner)
      UNION
      SELECT wanted."order", wanted."vendorId", wanted.key, wanted.owner,
        mail.id, mail.checksum, mail."orderMailId", mail."orderKeys", mail."mailKeysChecksum"
      FROM wanted
      JOIN "OrderMailEvent" ev
        ON ev."supersededAt" IS NULL
       AND ev."orderId" IS NOT NULL
       AND ${normalizedOrderIdSql(sql`ev."orderId"`)} = wanted.key
      JOIN "Email" mail
        ON mail."orderMailId" = ev."orderMailId"
       AND ${notDeleted("mail")}
       AND (wanted.owner IS NULL OR mail."ledgerPartyId" IS NULL OR mail."ledgerPartyId" = wanted.owner)
    ), matched_mails AS MATERIALIZED (
      SELECT DISTINCT m."order", m."vendorId", m.key, m.owner, m.id, m.checksum
      FROM candidate_mails m
      LEFT JOIN "OrderMail" original ON original.id = m."orderMailId"
      WHERE ${mailFitsVendorSql(sql`original."vendorId"`, sql`m."vendorId"`)}
        AND NOT EXISTS (
          SELECT 1 FROM "OrderMailEvent" ev_other
          WHERE ev_other."orderMailId" = m."orderMailId"
            AND ev_other."supersededAt" IS NULL
            AND ev_other."orderId" IS NOT NULL
            AND ${normalizedOrderIdSql(sql`ev_other."orderId"`)} <> m.key
        )
        AND (
          m."mailKeysChecksum" IS DISTINCT FROM m.checksum
          OR jsonb_typeof(m."orderKeys") <> 'array'
          OR NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(m."orderKeys") elem
            WHERE ${normalizedOrderIdSql(sql`elem`)} <> m.key
          )
        )
    ), mail_targets AS (
      SELECT DISTINCT mails."order", mails."vendorId", mails.key, mails.owner,
        link."purchaseId" AS id
      FROM ${emailLinkDecisionsForEmailsSql(sql`ARRAY(SELECT id FROM matched_mails)`)} link
      JOIN matched_mails mails
        ON mails.id = link."emailId"
       AND mails.checksum = link."evidenceChecksum"
      WHERE link.active
        AND link.decision = ${"linked" satisfies EmailPurchaseDecisionValue}
    ), shipment_targets AS (
      SELECT DISTINCT wanted."order", wanted."vendorId", wanted.key, wanted.owner,
        s."purchaseId" AS id
      FROM wanted
      JOIN "Shipment" s
        ON ${notDeleted("s")}
       AND s."purchaseId" IS NOT NULL
       AND s."orderId" IS NOT NULL
       AND ${normalizedOrderIdSql(sql`s."orderId"`)} = wanted.key
    ), combined AS MATERIALIZED (
      SELECT c."order", c."vendorId", c.key, c.owner, target.id
      FROM (
        SELECT * FROM mail_targets
        UNION
        SELECT * FROM shipment_targets
      ) c
      JOIN "Purchase" target
        ON target.id = c.id
       AND ${notDeleted("target")}
       AND target."orderId" IS NULL
       AND target."vendorId" = c."vendorId"
      LEFT JOIN "VendorAccount" target_va
        ON target_va.id = target."vendorAccountId"
       AND ${notDeleted("target_va")}
      WHERE c.owner IS NULL
        OR coalesce(target."purchaserOverrideId", target_va."ledgerPartyId") IS NULL
        OR coalesce(target."purchaserOverrideId", target_va."ledgerPartyId") = c.owner
    ), target_linked_mails AS MATERIALIZED (
      SELECT DISTINCT link."purchaseId" AS id,
        mail."orderMailId", mail."orderKeys", mail."mailKeysChecksum", mail.checksum
      FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT DISTINCT id FROM combined`)} link
      JOIN "Email" mail
        ON mail.id = link."emailId"
       AND ${notDeleted("mail")}
       AND mail.checksum = link."evidenceChecksum"
      WHERE link.active
        AND link.decision = ${"linked" satisfies EmailPurchaseDecisionValue}
    )
    SELECT DISTINCT c."order", c.id
    FROM combined c
    WHERE NOT EXISTS (
        SELECT 1 FROM "Shipment" other_s
        WHERE other_s."purchaseId" = c.id
          AND ${notDeleted("other_s")}
          AND other_s."orderId" IS NOT NULL
          AND ${normalizedOrderIdSql(sql`other_s."orderId"`)} <> c.key
      )
      AND NOT EXISTS (
        SELECT 1 FROM target_linked_mails other_m
        WHERE other_m.id = c.id
          AND (
            (
              other_m."mailKeysChecksum" = other_m.checksum
              AND jsonb_typeof(other_m."orderKeys") = 'array'
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(other_m."orderKeys") elem
                WHERE ${normalizedOrderIdSql(sql`elem`)} <> c.key
              )
            )
            OR EXISTS (
              SELECT 1 FROM "OrderMailEvent" other_ev
              WHERE other_ev."orderMailId" = other_m."orderMailId"
                AND other_ev."supersededAt" IS NULL
                AND other_ev."orderId" IS NOT NULL
                AND ${normalizedOrderIdSql(sql`other_ev."orderId"`)} <> c.key
            )
          )
      )`);
  for (const row of z.array(corroboratedQueryRow).parse(rows)) {
    const set = result.get(row.order) ?? new Set<PurchaseId>();
    set.add(row.id);
    result.set(row.order, set);
  }
  return result;
}

/**
 * Whether any live unnumbered Purchase at `vendorId` already carries verified
 * linked mail or shipment evidence for `orderKey` (under the same member or
 * unattributed). Used under the money lock to avoid spawning a duplicate empty
 * order Purchase when a charge Purchase already owns that order's notices.
 */
export async function hasCorroboratedUnnumberedOrderPurchase(
  db: RepositoryQueryInput,
  input: {
    vendorId: VendorId;
    orderKey: string;
    ledgerPartyId: LedgerPartyId | null;
  },
): Promise<boolean> {
  const found = await findCorroboratedUnnumberedPurchases(db, [
    {
      order: "check",
      vendorId: input.vendorId,
      orderKey: input.orderKey,
      owner: input.ledgerPartyId,
    },
  ]);
  return (found.get("check")?.size ?? 0) > 0;
}

/** The orders that have a number but nothing else yet. One whose mail printed
 * that nothing was left to pay needs no charge. */
export async function loadEmptyOrders(db: Database, purchaseId?: string) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.date::text AS date, p."orderId", p."updatedAt",
      p."vendorId", p."vendorAccountId", v.shortcode AS "vendorShortcode",
      v.name AS "vendorName", v.aliases AS "vendorAliases",
      ${orderOwner} AS "effectivePurchaserId",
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
  const orders = z.array(emptyOrder).parse(rows);
  const [refused, corroborated] = await Promise.all([
    refusedPurchases(
      db,
      orders.map(({ id }) => id),
    ),
    findCorroboratedUnnumberedPurchases(
      db,
      orders.map(({ id, vendorId, orderId, effectivePurchaserId }) => ({
        order: id,
        vendorId,
        orderKey: orderId,
        owner: effectivePurchaserId,
      })),
    ),
  ]);
  return orders.map(
    ({ removed, readings, ...order }): DuplicateSettlementOrderInput => {
      const corroboratedIds = corroborated.get(order.id);
      return {
        ...order,
        orderTotalMinor: 0,
        settledMinor: 0,
        empty: {
          mailedTotalMinor: mailedTotal(readings),
          mayTake: ({ id, transactionIds }) =>
            !refused.get(order.id)?.has(parseEntityId("purchase", id)) &&
            !transactionIds.some((paid) => removed.includes(paid)),
          orderOn: (texts) => orderOnStatement(texts, order.orderId),
          isCorroborated: ({ id }) =>
            corroboratedIds?.has(parseEntityId("purchase", id)) ?? false,
          corroboratedPurchaseIds: [...(corroboratedIds ?? [])].toSorted(),
        },
      };
    },
  );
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
  const first = shiftPlainDate(charge.date, -ORDER_BANK_MATCH_WINDOW_DAYS);
  const last = shiftPlainDate(charge.date, ORDER_BANK_MATCH_WINDOW_DAYS);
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
