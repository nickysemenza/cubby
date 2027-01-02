import type { ActorContext } from "@cubby/schemas/context";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { entityExternalIdKind } from "@cubby/schemas/external-id";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import {
  parseShortcodeFor,
  parseEntityId,
  type LedgerPartyId,
  type PurchaseId,
  type ShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  importSourceKind,
  type ExtractedOrderCandidate,
} from "@cubby/schemas/purchase-import";
import { runStatus } from "@cubby/schemas/run-fields";
import {
  minorToMoney,
  moneyToMinor,
  round2,
} from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  and,
  asc,
  between,
  count,
  eq,
  inArray,
  exists,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { alias, type SelectedFields } from "drizzle-orm/pg-core";
import type { z } from "zod";

import { emailLinkDecisionsReadForEmail } from "~/domains/email/server/repo/email-decision-sql";
import { readEmailPurchaseAssociations } from "~/domains/email/server/repo/email-purchase-associations";
import { emailPurchaseAssociationsSql } from "~/domains/email/server/repo/email-sql";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { settlementPartyConflictSql } from "~/domains/financial-transaction/server/repo/settlement-conflicts";
import {
  RETAINED_MAIL_PROVIDERS,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { printedOrderDate } from "~/domains/purchase-money/server/policy/order-booking";
import {
  explicitReceiptTarget,
  ORDER_ID_REUSE_DAYS,
  RECEIPT_DAYS,
  resolvePurchaseOwner,
} from "~/domains/purchase-money/server/policy/order-identity";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";
import { matchesPaymentCharge } from "~/domains/purchase-money/server/policy/payment-match";
import {
  acceptedOrders,
  acceptedOrdersBoundTo,
  acceptedOrdersBoundToSql,
  acceptedOrdersForEmailSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { hasCorroboratedUnnumberedOrderPurchase } from "~/domains/purchase-money/server/repo/open-order-charge";
import { purchaseForOrderAliases } from "~/domains/purchase-money/server/repo/order-aliases";
import {
  canonicalOrderId,
  findVendorOrderOwner,
  heldOrderKeys,
  normalizeOrderKey,
  purchaseOwnerFor,
  vendorOrderIdsSql,
  vendorOrderOwners,
} from "~/domains/purchase-money/server/repo/order-identity";
import {
  matchingOrderIdSql,
  normalizedOrderIdSql,
} from "~/domains/purchase-money/server/repo/order-identity-sql";
import { undoneSinceSql } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { isUneditedBankLump } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { recordRunWrites } from "~/domains/purchase-money/server/repo/run-audit";
import { mailProofVendor } from "~/domains/purchase-money/server/repo/sender-vendors";
import { lockPartySettlement } from "~/domains/purchase-money/server/repo/settlement-lock";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { resolveImportSourceOrder } from "~/domains/purchase-money/server/repo/source-claim-family";
import { sourceObservationIdentityMatches } from "~/domains/purchase-money/server/repo/source-observation-identity";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { purchaseDigestRow } from "~/domains/purchase/server/policy/purchase-points";
import { loadPurchaseFinancialAggregates } from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import { purchasePurchaserSql } from "~/domains/purchase/server/repo/purchase-purchaser";
import { printedAmounts } from "~/domains/retailer-capture/server/policy/printed-order";
import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  email as emailTable,
  expense,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  purchase,
  sourceOrderObservation,
  vendorAccount,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Most existing-order candidates a claim shows of each kind. */
export const ORDER_REVIEW_CANDIDATES_MAX = 5;
/**
 * A live Purchase that may be the order this Email describes, shown to the
 * coordinator so it targets the Purchase instead of creating a second one.
 * Candidacy proves nothing: `thread` means another Email in the same mailbox
 * thread already produced or links it; `statement_lump` means a card or bank
 * booking holds it as one unitemized line; `receipt_identity` means a
 * Purchase near the order date at this Vendor holds the printed total
 * (stated, else its signed Expense sum) on any
 * member's account. The coordinator confirms the same order from the Email's
 * own content (identifier, lines, total, date).
 */
export type OrderReviewCandidate = {
  id: ShortcodeFor<"purchase">;
  basis: "thread" | "statement_lump" | "receipt_identity";
  orderId: string | null;
  date: string | null;
  /** The Purchase's printed total, or the lump line's amount. */
  amount: number | null;
  /** `receipt_identity`: its live Expense amounts equal the order's lines. */
  sameLines?: boolean;
  /**
   * `receipt_identity`: both sides are itemized (two or more line amounts)
   * and the amounts differ, so it is a distinct order with an equal total.
   */
  differentLines?: boolean;
  /** `receipt_identity`: it sits on another member's Vendor Account. */
  otherMember?: boolean;
};

/**
 * An order's receipt identity: canonical Vendor, household-local
 * date, printed total and currency (USD only), with the sorted line amounts
 * as the stronger key.
 */
type ReceiptIdentity = {
  date: string;
  totalMinor: bigint;
  lineAmountsMinor: readonly bigint[];
  orderId: string | null;
  /** Only Pi cites the number: the index of its mail lacks it. */
  cited: boolean;
};

const orderedAmounts = (values: readonly bigint[]) =>
  [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const sortedAmounts = (values: readonly bigint[]) =>
  orderedAmounts(values).join(",");

// A PO, packing list and invoice can each print a different number. Require
// more than a recurring price (even if accompanied by a zero tax line).
const itemized = (amounts: readonly bigint[]) =>
  amounts.filter((amount) => amount !== 0n).length >= 2;

/** A Purchase's line amounts, or none when one is still unpriced. */
const pricedLines = (lines: readonly (string | null)[] | null) => {
  const priced = (lines ?? []).filter((amount) => amount !== null);
  return priced.length === lines?.length ? priced.map(BigInt) : [];
};

const line = alias(expense, "candidate_line");

/**
 * Existing-order candidates for one retained Email at its sender-proven
 * Vendor: Purchases linked from other Emails in its thread, and statement
 * lump Purchases near its date, and with `receipt`, Purchases holding the
 * order's receipt identity. All are read-only hints for the coordinator.
 * `limit` bounds only a display; the prepare guard reads every candidate, and
 * `lumpAmount` keeps only lumps of that exact total before any limit.
 */
export async function readOrderReviewCandidates(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId;
    mailboxId: string;
    messageId: string;
    threadId: string | null;
    receivedAt: Date | null;
  },
  options: {
    limit?: number;
    lumpAmount?: number | null;
    receipt?: ReceiptIdentity | null;
  } = {},
): Promise<OrderReviewCandidate[]> {
  const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
  const database = getDb(db);
  const fields = {
    shortcode: purchase.shortcode,
    orderId: purchase.orderId,
    date: purchase.date,
  };
  const candidates = <T extends SelectedFields>(selection: T) =>
    database
      .select(selection)
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      );
  const liveVendorPurchase = and(
    eq(purchase.vendorId, input.vendorId),
    notDeleted(purchase),
  );
  const ownAccount = or(
    isNull(vendorAccount.id),
    eq(vendorAccount.ledgerPartyId, input.ledgerPartyId),
  );
  const siblings = input.threadId
    ? await database
        .select({ id: emailTable.id })
        .from(emailTable)
        .where(
          and(
            eq(emailTable.ledgerPartyId, input.ledgerPartyId),
            inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
            eq(emailTable.mailboxId, input.mailboxId),
            eq(emailTable.threadId, input.threadId),
            ne(emailTable.messageId, input.messageId),
            notDeleted(emailTable),
          ),
        )
    : [];
  const thread = siblings.length
    ? await candidates({ ...fields, statedTotal: purchase.statedTotal })
        .where(
          and(
            liveVendorPurchase,
            ownAccount,
            sql`${purchase.id} IN (
              SELECT association."purchaseId" FROM "Email"
              CROSS JOIN LATERAL (${emailPurchaseAssociationsSql()}) association
              WHERE "Email"."id" = ANY(${uuidArrayParam(siblings.map((row) => row.id))})
            )`,
          ),
        )
        .orderBy(purchase.date, purchase.shortcode)
        .limit(limit)
    : [];
  const liveLines = and(eq(line.purchaseId, purchase.id), notDeleted(line));
  const nearDay = (day: string) =>
    between(
      purchase.date,
      shiftPlainDate(day, -ORDER_BANK_MATCH_WINDOW_DAYS),
      shiftPlainDate(day, ORDER_BANK_MATCH_WINDOW_DAYS),
    );
  const lumpAmount =
    options.lumpAmount === undefined
      ? undefined
      : options.lumpAmount === null
        ? null
        : round2(options.lumpAmount);
  const lumpDate = or(
    input.receivedAt
      ? nearDay(householdLocalDate(input.receivedAt))
      : undefined,
    options.receipt ? nearDay(options.receipt.date) : undefined,
  );
  const lumps =
    lumpDate && lumpAmount !== null
      ? await candidates({
          ...fields,
          amount: sql<number | null>`(${database
            .select({ cost: minorToDollarsSql(line.cost, "float8") })
            .from(line)
            .where(liveLines)
            .limit(1)})`,
        })
          .where(
            and(
              liveVendorPurchase,
              ownAccount,
              // A later mail of the order can come long after its charge.
              lumpDate,
              // Accepted import sources already itemize; only a bare booking qualifies.
              notExists(
                database
                  .select({ id: sql`1` })
                  .from(acceptedOrdersBoundTo((id) => eq(id, purchase.id))),
              ),
              exists(
                database
                  .select({ id: financialTransactionAllocation.id })
                  .from(financialTransactionAllocation)
                  .where(
                    and(
                      eq(
                        financialTransactionAllocation.purchaseId,
                        purchase.id,
                      ),
                      notDeleted(financialTransactionAllocation),
                    ),
                  ),
              ),
              // Exactly one live line, and it is a productless principal booking.
              eq(
                sql`(${database
                  .select({ lines: count() })
                  .from(line)
                  .where(liveLines)})`,
                1,
              ),
              exists(
                database
                  .select({ id: line.id })
                  .from(line)
                  .where(
                    and(
                      liveLines,
                      eq(line.lineKind, expenseLineKindSchema.enum.principal),
                      isNull(line.productId),
                      eq(
                        line.economicRole,
                        expenseEconomicRoleSchema.enum.vendor,
                      ),
                      eq(line.future, false),
                      lumpAmount === undefined
                        ? undefined
                        : eq(line.cost, moneyToMinor(lumpAmount)),
                    ),
                  ),
              ),
            ),
          )
          .orderBy(purchase.date, purchase.shortcode)
          .limit(limit)
      : [];
  const { receipt } = options;
  // A receipt lists what was bought, never a planned line.
  const incurredLines = and(liveLines, eq(line.future, false));
  const spent = sql<string>`(${database
    .select({ total: sql`coalesce(sum(${line.cost}), 0)` })
    .from(line)
    .where(incurredLines)})`;
  // A store's name before a number, without its spaces and punctuation.
  const compact = (text: SQLWrapper) =>
    sql`regexp_replace(lower(${text}), '[^[:alnum:]]', '', 'g')`;
  const sameTotals = receipt
    ? await candidates({
        ...fields,
        vendorId: purchase.vendorId,
        cited: sql<boolean>`coalesce((SELECT bool_and(o."emailId" IS NOT NULL AND ${purchase.orderId} IS NOT NULL
            AND (e."mailKeysChecksum" = e.checksum AND EXISTS (SELECT FROM "Vendor" v,
              jsonb_array_elements_text(CASE WHEN jsonb_typeof(e."orderKeys") = 'array' THEN e."orderKeys" END) AS key
              WHERE v.id = ${purchase.vendorId} AND ${notDeleted("v")} AND (key = ${normalizedOrderIdSql(purchase.orderId)}
                OR ${compact(sql`key`)} = ${compact(sql`v.name || ${purchase.orderId}`)}
                OR ${compact(sql`v.name || key`)} = ${compact(purchase.orderId)}))) IS NOT TRUE)
          FROM ${acceptedOrdersBoundToSql((id) => sql`${id} = ${purchase.id}`)} o LEFT JOIN ${emailTable} e ON e.id = o."emailId" AND ${notDeleted("e")}), false)`,
        statedTotal: purchase.statedTotal,
        spent,
        lines: sql<(string | null)[] | null>`(${database
          .select({ costs: sql`array_agg(${line.cost}::text)` })
          .from(line)
          .where(incurredLines)})`,
        accountPartyId: vendorAccount.ledgerPartyId,
      })
        .where(
          and(
            inArray(purchase.vendorId, [
              input.vendorId,
              ...(await loadSiblingVendorIds(db, input.vendorId)),
            ]),
            notDeleted(purchase),
            nearDay(receipt.date),
            sql`coalesce(${purchase.statedTotal}, ${spent}) = ${receipt.totalMinor}`,
          ),
        )
        .orderBy(purchase.date, purchase.shortcode)
    : [];
  // A number that Pi only cites, here or for that Purchase, parts no orders.
  const receipts = sameTotals.filter(
    (row) =>
      receipt?.cited ||
      row.cited ||
      (receipt &&
        row.vendorId === input.vendorId &&
        row.date &&
        Math.abs(plainDateDaysBetween(row.date, receipt.date)) <=
          RECEIPT_DAYS &&
        (receipt.orderId === null ||
          row.orderId === null ||
          (itemized(receipt.lineAmountsMinor) &&
            sortedAmounts(pricedLines(row.lines)) ===
              sortedAmounts(receipt.lineAmountsMinor)))),
  );
  // A differing document number disqualifies the thread alone. Keep the
  // stronger receipt match in that case, including on the same thread.
  const receiptIds = new Set(receipts.map((row) => row.shortcode));
  const threads = thread.filter(
    (row) =>
      !receiptIds.has(row.shortcode) ||
      !receipt?.orderId ||
      !row.orderId ||
      normalizeOrderKey(receipt.orderId) === normalizeOrderKey(row.orderId),
  );
  const listed = new Set([...threads, ...lumps].map((row) => row.shortcode));
  return [
    ...threads.map((row) => ({
      id: parseShortcodeFor("purchase", row.shortcode),
      basis: "thread" as const,
      orderId: row.orderId,
      date: row.date,
      amount: row.statedTotal === null ? null : minorToMoney(row.statedTotal),
    })),
    ...lumps.map((row) => ({
      id: parseShortcodeFor("purchase", row.shortcode),
      basis: "statement_lump" as const,
      orderId: row.orderId,
      date: row.date,
      amount: row.amount === null ? null : Number(row.amount),
    })),
    ...(receipt
      ? receipts
          .filter((row) => !listed.has(row.shortcode))
          .map((row) => ({
            id: parseShortcodeFor("purchase", row.shortcode),
            basis: "receipt_identity" as const,
            orderId: row.orderId,
            date: row.date,
            amount: minorToMoney(row.statedTotal ?? BigInt(row.spent)),
            sameLines:
              receipt.lineAmountsMinor.length > 0 &&
              pricedLines(row.lines).length > 0 &&
              sortedAmounts(pricedLines(row.lines)) ===
                sortedAmounts(receipt.lineAmountsMinor),
            differentLines:
              !receipt.cited &&
              !row.cited &&
              pricedLines(row.lines).length >= 2 &&
              receipt.lineAmountsMinor.length >= 2 &&
              sortedAmounts(pricedLines(row.lines)) !==
                sortedAmounts(receipt.lineAmountsMinor),
            otherMember:
              row.accountPartyId !== null &&
              row.accountPartyId !== input.ledgerPartyId,
          }))
      : []),
  ];
}

/**
 * The Purchases evidence that woke this Email's Evidence wait already holds:
 * the awaited Purchase, or a Purchase allocated to the accepted bank charge
 * the wait named. A readmitted import must target one of them or name it
 * distinct, whatever its date.
 */
async function readWokenOrderTargets(
  db: Database,
  email: { emailId: string; checksum: string },
  exactOrder?: { vendorId: VendorId; ledgerPartyId: LedgerPartyId },
) {
  const rows = await getDb(db).execute<{ shortcode: string | null }>(sql`
    WITH wait AS (
      SELECT o.result #> '{mailOutcome,judgment,waitingOn}' AS on_
      FROM "RunOperation" o
      WHERE o.kind = ${"target_outcome"} AND o.state = ${runStatus.enum.completed}
        AND o."hasMailOutcome" = true
        AND o."targetEntityId" = ${email.emailId}::uuid
        AND o.result #>> '{mailOutcome,checksum}' = ${email.checksum}
      ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1
    )
    SELECT DISTINCT p.shortcode FROM wait
    ${exactOrder ? sql`LEFT JOIN` : sql`JOIN`} ${purchase} p ON ${notDeleted("p")} AND (${
      exactOrder
        ? sql`wait.on_->>'kind' = ${"order"}
          AND p."vendorId" = ${exactOrder.vendorId}
          AND wait.on_->>'vendorId' = p."vendorId"::text
          AND ${matchingOrderIdSql(sql`p."orderId"`, sql`wait.on_->>'orderId'`)}
          AND (p."purchaserOverrideId" IS NULL OR p."purchaserOverrideId" = ${exactOrder.ledgerPartyId})
          AND (p."purchaserOverrideId" IS NOT NULL OR NOT EXISTS (
            SELECT 1 FROM ${vendorAccount} account
            WHERE account.id = p."vendorAccountId" AND ${notDeleted("account")}
              AND account."ledgerPartyId" <> ${exactOrder.ledgerPartyId}))`
        : sql`
      (wait.on_->>'kind' = ${"purchase"} AND p.id::text = wait.on_->>'purchaseId')
      -- includes-deleted: anchor event lifecycle uses retiredAt
      OR (wait.on_->>'kind' = ${"payment"} AND EXISTS (
        SELECT 1 FROM ${financialTransactionAllocation} allocation
        JOIN "FinancialTransaction" t ON t.id = allocation."transactionId" AND ${notDeleted("t")}
        JOIN "SourceTransactionRecord" occurrence ON occurrence.id = occurrence."eventId"
          AND occurrence."acceptedTransactionId" = t.id
          AND occurrence."withdrawnAt" IS NULL AND occurrence."retiredAt" IS NULL
        WHERE allocation."purchaseId" = p.id AND ${notDeleted("allocation")}
          AND t."amountMinor" = (wait.on_->>'amountMinor')::bigint
          AND coalesce(t."postedDate", t."transactionDate")
            BETWEEN (wait.on_->>'on')::date - 14 AND (wait.on_->>'on')::date + 14
          AND (wait.on_->>'accountId' IS NULL OR t."accountId"::text = wait.on_->>'accountId')))
    `
    })
    WHERE ${
      exactOrder
        ? sql`wait.on_->>'kind' = ${"order"} AND wait.on_->>'vendorId' IS NOT NULL`
        : sql`jsonb_typeof(wait.on_) = 'object'`
    }`);
  return {
    hasWait: rows.rows.length > 0,
    targets: rows.rows.flatMap(({ shortcode }) =>
      shortcode ? [parseShortcodeFor("purchase", shortcode)] : [],
    ),
  };
}

/**
 * The one live Purchase of this Vendor a retained Email is already linked
 * to. An order with no order id cannot converge on an existing Purchase by
 * (Vendor, order id), so importing it without a target would book its lines
 * a second time; the reviewed link is the target instead. An Email linked to
 * several Purchases stays ambiguous and keeps no default.
 */
async function soleLinkedPurchase(
  db: Database,
  mail: RetainedMail | null,
  vendorId: VendorId,
) {
  if (!mail) return null;
  const [message] = await getDb(db)
    .select({ id: emailTable.id })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, mail.ledgerPartyId),
        inArray(emailTable.provider, [...RETAINED_MAIL_PROVIDERS]),
        eq(emailTable.mailboxId, mail.mailboxId),
        eq(emailTable.messageId, mail.messageId),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  if (!message) return null;
  const linked = (
    await readEmailPurchaseAssociations(db, parseEntityId("email", message.id))
  ).filter((row) => !row.purchaseDeleted);
  const [only] = linked;
  if (!only || linked.length !== 1) return null;
  const [target] = await getDb(db)
    .select({ vendorId: purchase.vendorId, orderId: purchase.orderId })
    .from(purchase)
    .where(eq(purchase.id, only.id))
    .limit(1);
  if (target?.vendorId !== vendorId) return null;
  const links = emailLinkDecisionsReadForEmail(sql`${message.id}::uuid`);
  const byMember = await getDb(db)
    .select({
      decision: links.decision,
      undone: sql<boolean>`${undoneSinceSql(links.purchaseId, links.createdAt)}`,
    })
    .from(links)
    .where(
      and(
        eq(links.active, true),
        eq(links.authority, "member"),
        eq(links.purchaseId, only.id),
      ),
    );
  // Marked distinct once, it is not this Email's, whatever else links them.
  if (byMember.some(({ decision }) => decision === "distinct")) return null;
  const linkedNow = byMember.some(
    ({ decision, undone }) => decision === "linked" && !undone,
  );
  // An undo of its items ended the links from before it.
  if (!linkedNow && byMember.some(({ undone }) => undone)) return null;
  return { id: only.id, orderId: target.orderId, byMember: linkedNow };
}

/** An order proposed earlier in the same batch. */
export type OrderBatch = {
  stableOrderId: string;
  orderId: string | null;
  vendorId: VendorId;
  date: string;
  totalMinor: bigint;
  lineAmountsMinor: readonly bigint[];
};

/**
 * Thread orders without a number that are not this one: their own posted
 * charges make another total. Without them, one can be an earlier receipt of
 * this order, whose charge came with a tip or a correction.
 */
async function otherPaidInThread(
  db: Database,
  candidates: readonly OrderReviewCandidate[],
  total: number | null,
) {
  const codes = candidates.flatMap(({ id, basis, orderId }) =>
    basis === "thread" && orderId === null ? [id] : [],
  );
  if (total === null || !codes.length) return [];
  const rows = await getDb(db)
    .select({
      id: purchase.id,
      code: purchase.shortcode,
      stated: purchase.statedTotal,
    })
    .from(purchase)
    .where(and(inArray(purchase.shortcode, codes), notDeleted(purchase)));
  const paid = await loadPurchaseFinancialAggregates(
    db,
    rows.map(({ id }) => id),
  );
  return rows.flatMap(({ id, code, stated }) =>
    stated !== null &&
    stated > 0n &&
    stated !== moneyToMinor(total) &&
    stated === moneyToMinor(paid.get(id)?.verifiedPostedTotal ?? 0)
      ? [code]
      : [],
  );
}

/**
 * A mail order with no target must not silently become a second Purchase of
 * an order Cubby already holds. When no Purchase carries its order id, every
 * existing-order candidate (a Purchase from the same thread whose order id
 * does not differ, a statement lump of the printed total, or a Purchase with
 * the order's receipt identity on any member's account) must be the target
 * or named in `distinctFromPurchases`. Candidacy alone never chooses the
 * target. Prepare runs it and commit runs it again under the gate, where a
 * candidate that appeared since preparation refuses.
 */
async function assertExistingOrdersReviewed(
  db: Database,
  input: {
    mail: RetainedMail | null;
    vendorId: VendorId;
    candidate: ExtractedOrderCandidate;
    distinctFrom: readonly string[];
    phase: "prepare" | "commit";
    /** Commit: orders this batch already wrote, compared under the gate. */
    batch?: OrderBatch[];
    stableOrderId?: string;
    fillsBooked?: boolean;
    provenReceiptVendorId?: VendorId;
    undatedShopReceiptDay?: string;
    memberChooses?: boolean;
    /** The empty Purchase that a notice started for this order. */
    started?: string;
  },
  /** Asks only whether the order fills this one, and refuses nothing. */
  chosen?: string,
): Promise<{ id: PurchaseId; others: string[] } | null> {
  const { mail, candidate: order } = input;
  if (!mail || (chosen && !input.fillsBooked)) return null;
  const orderId = canonicalOrderId(order.orderId);
  const cited =
    orderId !== null &&
    !(
      await heldOrderKeys(db, input.vendorId, mail.orderKeys ?? [], [orderId])
    ).includes(normalizeOrderKey(orderId));
  const total = order.currency === "USD" ? order.printedGrandTotal : null;
  const receiptDate = order.orderedAt
    ? printedOrderDate(order.orderedAt)
    : (input.undatedShopReceiptDay ??
      (mail.receivedAt ? householdLocalDate(mail.receivedAt) : null));
  const lineAmountsMinor = order.lines.flatMap((line) =>
    line.amount === null ? [] : [moneyToMinor(line.amount)],
  );
  // Two Emails of one order in one commit both see no Purchase yet:
  // compare them with each other. Differing itemized lines clear a match.
  if (!chosen && input.batch && total !== null && receiptDate) {
    const totalMinor = moneyToMinor(total);
    const incomingAmounts = sortedAmounts(lineAmountsMinor);
    const incomingKey = orderId ? normalizeOrderKey(orderId) : null;
    const twin = input.batch.find((row) => {
      if (
        row.vendorId !== input.vendorId ||
        row.totalMinor !== totalMinor ||
        !(Math.abs(plainDateDaysBetween(row.date, receiptDate)) <= RECEIPT_DAYS)
      )
        return false;
      const sameAmounts =
        sortedAmounts(row.lineAmountsMinor) === incomingAmounts;
      if (
        row.orderId &&
        orderId &&
        (normalizeOrderKey(row.orderId) === incomingKey ||
          !itemized(lineAmountsMinor) ||
          !sameAmounts)
      )
        return false;
      return (
        row.lineAmountsMinor.length < 2 ||
        lineAmountsMinor.length < 2 ||
        sameAmounts
      );
    });
    if (twin)
      throw createAppError(
        "ORDER_IDENTITY_CANDIDATE",
        `Prepared orders ${twin.stableOrderId} and ${input.stableOrderId ?? "this order"} may be one order: same Vendor, date window and total. Commit one, then prepare the other again with targetPurchaseId set to its Purchase or naming it in distinctFromPurchases.`,
      );
    input.batch.push({
      orderId,
      stableOrderId: input.stableOrderId ?? "",
      vendorId: input.vendorId,
      date: receiptDate,
      totalMinor,
      lineAmountsMinor,
    });
  }
  // Every candidate, not the claim's display: a hidden match must still block.
  const candidates = await readOrderReviewCandidates(
    db,
    {
      ledgerPartyId: mail.ledgerPartyId,
      vendorId: input.vendorId,
      mailboxId: mail.mailboxId,
      messageId: mail.messageId,
      threadId: mail.threadId,
      receivedAt: mail.receivedAt,
    },
    {
      lumpAmount: total,
      receipt:
        total !== null && receiptDate
          ? {
              date: receiptDate,
              totalMinor: moneyToMinor(total),
              orderId,
              cited,
              lineAmountsMinor,
            }
          : null,
    },
  );
  // An installment invoice can have its own number and arrive months after
  // the order. Compare the payment date and allocated share, not the order
  // date or entire charge. Matching money prompts review, never a merge.
  const paymentDates = new Set([
    ...(receiptDate ? [receiptDate] : []),
    ...(mail.receivedAt ? [householdLocalDate(mail.receivedAt)] : []),
    ...order.payments.flatMap(({ amount, chargedAt }) =>
      amount === total && chargedAt ? [printedOrderDate(chargedAt)] : [],
    ),
  ]);
  const installments =
    total !== null && total > 0 && paymentDates.size > 0
      ? await getDb(db)
          .selectDistinct({ id: purchase.shortcode })
          .from(purchase)
          .innerJoin(
            financialTransactionAllocation,
            eq(financialTransactionAllocation.purchaseId, purchase.id),
          )
          .innerJoin(
            financialTransaction,
            eq(
              financialTransaction.id,
              financialTransactionAllocation.transactionId,
            ),
          )
          .where(
            and(
              eq(purchase.vendorId, input.vendorId),
              notDeleted(purchase),
              ne(purchase.lifecycleDisposition, "cancelled"),
              notDeleted(financialTransactionAllocation),
              notDeleted(financialTransaction),
              eq(financialTransaction.status, "posted"),
              eq(financialTransaction.kind, "purchase"),
              eq(
                financialTransactionAllocation.amountMinor,
                moneyToMinor(total),
              ),
              sql`${purchase.statedTotal} > ${financialTransactionAllocation.amountMinor}`,
              or(
                ...Array.from(paymentDates, (paymentDate) =>
                  between(
                    sql<string>`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`,
                    shiftPlainDate(paymentDate, -RECEIPT_DAYS),
                    shiftPlainDate(paymentDate, RECEIPT_DAYS),
                  ),
                ),
              ),
            ),
          )
      : [];
  const plausible = candidates.filter(
    (candidate) =>
      !candidate.differentLines &&
      // Settlement itself pairs a started order with its booked charge, or asks.
      !(input.started && candidate.basis === "statement_lump") &&
      (candidate.basis === "thread"
        ? candidate.orderId === null ||
          orderId === null ||
          normalizeOrderKey(candidate.orderId) === normalizeOrderKey(orderId)
        : total !== null),
  );
  // A readmitted wait's import must account for what woke it, at any date.
  const woken =
    input.phase === "commit"
      ? (
          await readWokenOrderTargets(db, {
            emailId: mail.emailId,
            checksum: mail.rawChecksum,
          })
        ).targets
      : [];
  // Every Purchase it may be, also one the caller names distinct.
  const idsWith = (some: readonly OrderReviewCandidate[]) => [
    ...new Set([
      ...some.map(({ id }) => id),
      ...installments.map(({ id }) => id),
      ...woken,
    ]),
  ];
  const possible = idsWith(plausible);
  // Another paid order in the thread stops no fill. With no fill, it still asks.
  const others = await otherPaidInThread(db, plausible, total);
  const fillable = idsWith(plausible.filter(({ id }) => !others.includes(id)));
  const booked = plausible.find(
    ({ id, basis }) =>
      basis === "statement_lump" && id === (chosen ?? fillable[0]),
  );
  if (
    input.fillsBooked &&
    total !== null &&
    receiptDate &&
    // Only a member can tell two charges of one amount apart.
    (fillable.length === 1 || (chosen && input.memberChooses)) &&
    !installments.length &&
    booked &&
    !input.distinctFrom.includes(booked.id)
  ) {
    const fits = await fittingCharge(db, {
      mail,
      vendorId: input.vendorId,
      provenReceiptVendorId: input.provenReceiptVendorId,
      code: booked.id,
      date: receiptDate,
      totalMinor: moneyToMinor(total),
      orderId: cited ? null : orderId,
      memberChose: !!chosen && !!input.memberChooses,
    });
    if (
      fits &&
      (await isUneditedBankLump(db, fits, !!chosen && !!input.memberChooses))
    ) {
      await assertUndatedShopBooking(db, {
        purchaseId: fits,
        booked,
        verifiedDay: input.undatedShopReceiptDay,
        payments: order.payments,
      });
      return { id: fits, others: fillable.filter((id) => id !== booked.id) };
    }
  }
  if (chosen) return null;
  const owner = resolvePurchaseOwner(
    {
      vendorId: input.vendorId,
      orderId,
      date: receiptDate,
      distinctFrom: input.distinctFrom,
    },
    { purchases: [], idless: possible },
  );
  if (owner.kind !== "review") return null;
  const payments = installments.filter(({ id }) =>
    owner.candidates.includes(id),
  );
  if (payments.length)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `${payments.map(({ id }) => id).join(", ")} has a posted payment matching this amount near the payment date. Compare the invoice with the full order. Link evidence of an installment to the existing Purchase without replacing its lines. If these are separate orders, a member can mark them distinct with distinctFromPurchases.`,
    );
  const unreviewed = plausible.filter(({ id }) =>
    owner.candidates.includes(id),
  );
  const unreviewedWakes = woken.filter(
    (id) =>
      owner.candidates.includes(id) &&
      !unreviewed.some((candidate) => candidate.id === id),
  );
  if (unreviewedWakes.length)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `${unreviewedWakes.join(", ")} (the evidence that reopened this Email's wait) may already hold this order. Prepare again with targetPurchaseId set to it, or name it in distinctFromPurchases.`,
    );
  const describe = (candidate: OrderReviewCandidate) =>
    `${candidate.id} (${
      candidate.basis === "thread"
        ? "same Email thread"
        : candidate.basis === "statement_lump"
          ? "statement booking"
          : `same Vendor, date window and total${candidate.sameLines ? " and line amounts" : ""}${candidate.otherMember ? ", on the other member's account" : ""}`
    })`;
  if (unreviewed.length)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `${unreviewed.map(describe).join(", ")} may already hold this order${
        input.phase === "commit"
          ? ", created since this import was prepared"
          : ""
      }. Compare identifiers, lines, totals and dates, then ${
        input.started
          ? `merge the same order with ${input.started}`
          : `${input.phase === "commit" ? "prepare again with " : "set "}targetPurchaseId to the same order`
      } or name each in distinctFromPurchases. Matching amounts alone do not prove identity. If the originals confirm the same accepted order, link the Email instead of importing.`,
    );
  return null;
}

/** A notice started this order without money. Its first money is reviewed like a
 * new order's, or an order entered without its number would count twice. */
async function assertStartedOrderReviewed(
  db: Database,
  input: ReviewOrderInput,
  { shortcode, orderId, statedTotal }: typeof purchase.$inferSelect,
) {
  const { sourceEvent } = input.candidate;
  if (
    orderId === null ||
    statedTotal !== null ||
    sourceEvent === "cancelled" ||
    sourceEvent === "refunded"
  )
    return;
  await assertExistingOrdersReviewed(db, {
    ...input,
    fillsBooked: false,
    started: shortcode,
    distinctFrom: [...input.distinctFrom, shortcode],
  });
}

/**
 * A booked charge that paid a part of this order would count twice beside it.
 * So ask about each one near the order for an amount below the total that the
 * mail prints or Pi read as a payment. Settlement pairs the charges itself only
 * when every payment has one and they make the total.
 */
async function assertNoPartBooked(
  db: Database,
  {
    mail,
    vendorId,
    candidate: order,
    distinctFrom,
    undatedShopReceiptDay,
  }: ReviewOrderInput,
) {
  if (!mail || order.currency !== "USD" || order.printedGrandTotal === null)
    return null;
  const totalMinor = moneyToMinor(order.printedGrandTotal);
  const paid = order.payments.map(({ amount }) => moneyToMinor(amount));
  const { text } = readCompleteMail(mail.content);
  const said = new Set([...Array.from(printedAmounts(text), BigInt), ...paid]);
  const receiptDate = order.orderedAt
    ? printedOrderDate(order.orderedAt)
    : undatedShopReceiptDay;
  const near = await readOrderReviewCandidates(
    db,
    { ...mail, vendorId },
    {
      receipt: receiptDate
        ? {
            date: receiptDate,
            totalMinor,
            orderId: null,
            cited: false,
            lineAmountsMinor: [],
          }
        : null,
    },
  );
  const parts = near.flatMap(({ id, basis, amount }) => {
    const minor = moneyToMinor(amount ?? 0);
    const isPart = minor > 0n && minor < totalMinor && said.has(minor);
    return basis === "statement_lump" && isPart && !distinctFrom.includes(id)
      ? [{ id, minor }]
      : [];
  });
  const remainingParts = parts.map(({ minor }) => minor);
  const isSet =
    sumMinor(paid) === totalMinor &&
    paid.every((amount) => {
      const index = remainingParts.indexOf(amount);
      if (index < 0) return false;
      remainingParts.splice(index, 1);
      return true;
    });
  if (!parts.length || isSet) return null;
  throw createAppError(
    "ORDER_IDENTITY_CANDIDATE",
    `This Email's total is higher than the booked charge of ${parts.map(({ id }) => id).join(", ")}, but it also names that amount, so the charge may have paid part of this order. Nothing was imported. Leave the Email unresolved as missing_evidence. Cubby then asks the member about the charge if they can answer. Do not target it.`,
  );
}

/**
 * A statement booking the order fills without a question: an unnumbered
 * Purchase of this member, or of nobody known, within the receipt window, paid
 * by one whole posted charge of the order's total, that no member edited or
 * refused for this Email. Without a known owner, its card must admit this
 * member that day, and a card only another member uses makes it theirs.
 * A member's link of this Email to another Purchase refuses it too.
 * Unless a member chose it, no other Purchase near the order may have its total:
 * a later mail can split that total differently. Two different numbers part them.
 */
export async function fittingCharge(
  db: Database,
  order: {
    mail: RetainedMail;
    vendorId: VendorId;
    provenReceiptVendorId?: VendorId;
    code: ShortcodeFor<"purchase">;
    date: string;
    totalMinor: bigint;
    orderId: string | null;
    /** Only to ask about it: the number the charge has, which the mail prints. */
    heldNumber?: string | null;
    memberChose: boolean;
  },
): Promise<PurchaseId | null> {
  if (
    (order.provenReceiptVendorId ??
      (await mailProofVendor(db, order.mail))?.vendor.id) !== order.vendorId
  )
    return null;
  const links = emailLinkDecisionsReadForEmail(
    sql`${order.mail.emailId}::uuid`,
  );
  const rival = alias(purchase, "rival");
  const [fits] = await getDb(db)
    .select({ id: purchase.id })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(
      and(
        eq(purchase.shortcode, order.code),
        eq(purchase.vendorId, order.vendorId),
        notDeleted(purchase),
        order.heldNumber
          ? eq(purchase.orderId, order.heldNumber)
          : isNull(purchase.orderId),
        eq(purchase.lifecycleDisposition, "active"),
        between(
          purchase.date,
          shiftPlainDate(order.date, -RECEIPT_DAYS),
          shiftPlainDate(order.date, RECEIPT_DAYS),
        ),
        purchaseOwnerMatchesPartySql({
          purchaserOverrideId: purchase.purchaserOverrideId,
          accountPartyId: sql`coalesce(${vendorAccount.ledgerPartyId}, (SELECT buyer.id
            FROM ${ledgerParty} buyer WHERE buyer.shortcode = ${purchasePurchaserSql}))`,
          partyId: sql`${order.mail.ledgerPartyId}::uuid`,
        }),
        sql`(SELECT array_agg(CASE WHEN t.status = ${"posted"} AND t.kind = ${"purchase"} AND t."amountMinor" = a."amountMinor"
            AND (coalesce(${purchase.purchaserOverrideId}, ${vendorAccount.ledgerPartyId}) IS NOT NULL
              OR NOT ${settlementPartyConflictSql(sql.raw("card"), sql.raw("t"), sql`${order.mail.ledgerPartyId}::uuid`)})
            THEN a."amountMinor" END)
          FROM ${financialTransactionAllocation} a JOIN ${financialTransaction} t ON t.id = a."transactionId" AND ${notDeleted("t")}
          JOIN ${financialAccount} card ON card.id = t."accountId"
          WHERE a."purchaseId" = ${purchase.id} AND ${notDeleted("a")}) = ARRAY[${order.totalMinor}::bigint]`,
        order.memberChose
          ? undefined
          : notExists(
              getDb(db)
                .select({ id: rival.id })
                .from(rival)
                .where(
                  and(
                    eq(rival.vendorId, order.vendorId),
                    ne(rival.id, purchase.id),
                    notDeleted(rival),
                    between(
                      rival.date,
                      shiftPlainDate(order.date, -ORDER_BANK_MATCH_WINDOW_DAYS),
                      shiftPlainDate(order.date, ORDER_BANK_MATCH_WINDOW_DAYS),
                    ),
                    order.orderId === null ? undefined : isNull(rival.orderId),
                    sql`coalesce(${rival.statedTotal}, (${getDb(db)
                      .select({ spent: sql`sum(${line.cost})` })
                      .from(line)
                      .where(
                        and(
                          eq(line.purchaseId, rival.id),
                          notDeleted(line),
                          eq(line.future, false),
                        ),
                      )})) = ${order.totalMinor}`,
                  ),
                ),
            ),
        notExists(
          getDb(db)
            .select({ id: links.id })
            .from(links)
            .where(
              and(
                eq(links.active, true),
                or(
                  and(
                    eq(links.purchaseId, purchase.id),
                    order.memberChose
                      ? eq(links.decision, "dismissed")
                      : inArray(links.decision, ["dismissed", "distinct"]),
                  ),
                  order.memberChose
                    ? undefined
                    : and(
                        ne(links.purchaseId, purchase.id),
                        eq(links.decision, "linked"),
                        eq(links.authority, "member"),
                      ),
                ),
              ),
            ),
        ),
      ),
    );
  return fits?.id ?? null;
}

/** Recheck the corroborated date and printed tender before replacing a booked charge. */
async function assertUndatedShopBooking(
  db: Database,
  {
    purchaseId,
    booked,
    verifiedDay,
    payments,
  }: {
    purchaseId: PurchaseId;
    booked: OrderReviewCandidate;
    verifiedDay?: string;
    payments: ExtractedOrderCandidate["payments"];
  },
) {
  if (!verifiedDay) return;
  if (booked.date !== verifiedDay)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `The verified Shop date differs from the statement booking for ${booked.id}. Which Purchase belongs to this receipt?`,
    );
  const [payment, second] = payments;
  if (!payment || second) return;
  const [posting] = await getDb(db)
    .select({
      id: financialTransaction.id,
      amountMinor: financialTransaction.amount,
      day: sql<
        string | null
      >`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})::text`,
      cardNumbers: financialAccount.cardNumbers,
      identity: financialAccount.identity,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      and(
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
        notDeleted(financialTransaction),
      ),
    )
    .innerJoin(
      financialAccount,
      and(
        eq(financialAccount.id, financialTransaction.accountId),
        notDeleted(financialAccount),
      ),
    )
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, purchaseId),
        notDeleted(financialTransactionAllocation),
      ),
    );
  if (
    !posting?.day ||
    !matchesPaymentCharge(
      {
        amountMinor: moneyToMinor(payment.amount),
        chargedAt: payment.chargedAt ? new Date(payment.chargedAt) : null,
        cardLastFour: payment.cardLastFour ?? null,
        tender: payment.tender ?? "unknown",
      },
      {
        ...posting,
        occurredAt: new Date(`${posting.day}T12:00:00Z`),
        cardLastFours: cardLastFoursOn(posting.cardNumbers, posting.day),
        storedValue: posting.identity.kind === "stored_value",
      },
    )
  )
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `The printed tender does not match the posted charge for ${booked.id}. Which Purchase belongs to this receipt?`,
    );
}

/**
 * The known sibling retailer's Purchase of this exact order id (an Amazon
 * Purchase for a Whole Foods Market order, or the reverse), which reconcile
 * converges this order onto. Only a same-member order in the reuse window
 * qualifies; another member's is an ownership question and several are
 * ambiguous.
 */
async function siblingOrderOwner(
  db: Database,
  input: {
    vendorId: VendorId;
    orderId: string;
    partyId: LedgerPartyId;
    date: string | null;
  },
) {
  const siblings = await loadSiblingVendorIds(db, input.vendorId);
  if (!siblings.length) return null;
  const owners = (
    await Promise.all(
      siblings.map((vendorId) =>
        findVendorOrderOwner(db, { vendorId, orderId: input.orderId }),
      ),
    )
  ).flatMap(vendorOrderOwners);
  const review = (
    reason: "ambiguous_order" | "other_party",
    rows: readonly (typeof purchase.$inferSelect)[],
  ) => ({
    kind: "review" as const,
    reason,
    candidates: rows.map((row) => row.shortcode),
  });
  if (owners.length > 1) return review("ambiguous_order", owners);
  const [target] = owners;
  if (
    !target ||
    (target.date &&
      input.date &&
      Math.abs(plainDateDaysBetween(target.date, input.date)) >
        ORDER_ID_REUSE_DAYS)
  )
    return null;
  const [account] =
    !target.purchaserOverrideId && target.vendorAccountId
      ? await getDb(db)
          .select({ party: vendorAccount.ledgerPartyId })
          .from(vendorAccount)
          .where(
            and(
              eq(vendorAccount.id, target.vendorAccountId),
              notDeleted(vendorAccount),
            ),
          )
          .limit(1)
      : [];
  const party = target.purchaserOverrideId ?? account?.party ?? null;
  if (party === null) return null;
  if (party !== input.partyId) return review("other_party", [target]);
  return { kind: "existing" as const, purchase: target };
}

/**
 * The order's owning Purchase at this Vendor or, when this Vendor holds none,
 * at its known sibling retailer by the exact order id (Amazon mail of a Whole
 * Foods Market order), which is where reconcile converges it. Same-vendor
 * ownership and conflicts are always checked first so sibling lookup never
 * bypasses same-vendor guards.
 */
async function resolveOrderOwner(
  db: Database,
  input: {
    vendorId: VendorId;
    orderId: string | null;
    requestedId: string | null;
    aliasOwner: string | null;
    partyId: LedgerPartyId;
    receiptTargetId: string | null;
    date: string | null;
  },
) {
  const { orderId, requestedId, aliasOwner } = input;
  const own = await purchaseOwnerFor(db, {
    vendorId: input.vendorId,
    orderId,
    explicit: requestedId ?? aliasOwner,
    partyId: input.partyId,
    receiptTargetId: input.receiptTargetId,
    date: input.date,
  });
  if (own.kind === "existing") return own;
  if (!orderId || aliasOwner) return own;
  if (own.kind === "new" && !requestedId) {
    return (await siblingOrderOwner(db, { ...input, orderId })) ?? own;
  }
  // Prepare selects a sibling Purchase; commit passes its ID as `requestedId`,
  // which `purchaseOwnerFor` reports as `target_conflict` because its vendorId
  // differs. Accept it only when this Vendor has no live owner of `orderId`
  // and `siblingOrderOwner` resolves to that exact Purchase.
  if (
    own.kind === "review" &&
    own.reason === "target_conflict" &&
    requestedId !== null
  ) {
    const sameVendorOwners = vendorOrderOwners(
      await findVendorOrderOwner(db, { vendorId: input.vendorId, orderId }),
    );
    if (sameVendorOwners.length > 0) return own;
    const sibling = await siblingOrderOwner(db, { ...input, orderId });
    if (sibling?.kind === "existing" && sibling.purchase.id === requestedId)
      return sibling;
  }
  return own;
}

/** Promote one historical accepted source to its observation; null when it has none. */
type PromoteAcceptedObservation = (
  tx: DrizzleTransaction,
  sourceOrderId: string,
) => Promise<string | null | undefined>;

type ReviewOrderInput = {
  ledgerPartyId: LedgerPartyId;
  vendorId: VendorId;
  sourceKind: z.infer<typeof importSourceKind>;
  sourceExternalKey: string;
  candidate: ExtractedOrderCandidate;
  mail: RetainedMail | null;
  distinctFrom: readonly string[];
  /** The mail states this order's final total, so it may fill the one booked
   * charge it fits. */
  fillsBooked?: boolean;
  /** A sealed repair independently authenticated its official Shop seller. */
  provenReceiptVendorId?: VendorId;
  undatedShopReceiptDay?: string;
  /** A member named the target. An unnamed one is a member's only when a member
   * linked it. */
  memberChooses?: boolean;
} & (
  | { phase: "prepare"; requestedPurchase?: ShortcodeFor<"purchase"> | null }
  | {
      phase: "commit";
      targetPurchaseId: string | null;
      memberSelectedTarget?: boolean;
      targetFingerprint: string;
      batch: OrderBatch[];
      stableOrderId: string;
      /** Evidence intake promotes a historical accepted source to its observation. */
      promoteObservation: PromoteAcceptedObservation;
    }
);

async function resolveDocumentOwner(
  db: Database,
  input: ReviewOrderInput,
  orderKey: string,
  orderId: string | null,
  requestedId: string | null,
  aliasOwner: string | null,
  receiptTargetId: string | null,
) {
  const database = getDb(db);
  // A reviewed source can retain a PO number after its Purchase takes the
  // invoice number. Only the exact accepted Email can replay that binding.
  // Check for another live owner of the printed number first.
  const replayOwners =
    input.mail &&
    orderId &&
    !aliasOwner &&
    (input.phase === "commit" ? !input.memberSelectedTarget : !requestedId)
      ? (
          await database.execute<{ id: string }>(sql`
      SELECT DISTINCT accepted."boundPurchaseId" AS id
      FROM ${acceptedOrdersForEmailSql(sql`${input.mail.emailId}::uuid`, sql`${input.ledgerPartyId}::uuid`)} accepted
      WHERE accepted.checksum = ${input.mail.rawChecksum}
        AND accepted."sourceKind" = ${input.sourceKind}
        AND accepted."sourceExternalKey" = ${input.sourceExternalKey}
        AND accepted."vendorId" = ${input.vendorId}::uuid
        AND accepted."orderKey" = ${orderKey}
        AND accepted."boundPurchaseId" IS NOT NULL
    `)
        ).rows
      : [];
  const replay = replayOwners.length === 1 ? replayOwners[0]?.id : undefined;
  if (
    replayOwners.length > 1 ||
    (replay && requestedId && requestedId !== replay)
  )
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      "The reviewed document owner changed.",
    );
  let resolution = await resolveOrderOwner(db, {
    vendorId: input.vendorId,
    orderId,
    requestedId: replay ? null : requestedId,
    aliasOwner,
    partyId: input.ledgerPartyId,
    receiptTargetId,
    date: input.candidate.orderedAt
      ? printedOrderDate(input.candidate.orderedAt)
      : (input.undatedShopReceiptDay ?? null),
  });
  if (replay && resolution.kind === "new")
    resolution = await purchaseOwnerFor(db, {
      vendorId: input.vendorId,
      orderId: null,
      explicit: replay,
      partyId: input.ledgerPartyId,
      receiptTargetId: null,
      date: null,
    });
  if (
    replay &&
    resolution.kind === "existing" &&
    resolution.purchase.id !== replay
  )
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      "The printed number and reviewed document have different owners.",
    );
  // The original document number remains evidence after a fold. A later
  // revision may change the date, price and checksum. Require review even
  // when it no longer looks like the survivor's receipt.
  if (resolution.kind === "new" && orderId) {
    const owners = await database
      .selectDistinct({ code: purchase.shortcode })
      .from(acceptedOrders)
      .innerJoin(purchase, eq(purchase.id, acceptedOrders.purchaseId))
      .where(
        and(
          eq(purchase.vendorId, input.vendorId),
          eq(acceptedOrders.vendorId, input.vendorId),
          eq(acceptedOrders.orderKey, orderKey),
          notDeleted(purchase),
        ),
      );
    const unknown = owners.filter(
      (row) => !input.distinctFrom.includes(row.code),
    );
    if (unknown.length)
      throw createAppError(
        "ORDER_IDENTITY_CANDIDATE",
        `An accepted document on ${unknown.map((row) => row.code).join(", ")} uses this order number. Link the evidence or review distinctFromPurchases.`,
      );
  }
  return resolution;
}

/** An unnumbered order goes only to a Purchase that its Email's wait names. */
async function assertWaitedTarget(
  db: Database,
  input: ReviewOrderInput,
  mail: RetainedMail,
  target: string | undefined,
) {
  const { hasWait, targets: waited } = await readWokenOrderTargets(
    db,
    { emailId: mail.emailId, checksum: mail.rawChecksum },
    { vendorId: input.vendorId, ledgerPartyId: input.ledgerPartyId },
  );
  if (input.phase === "commit" && hasWait && !waited.length)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      "This Email's order wait has no live Purchase for the reviewed Vendor and purchaser. Resolve the wait before importing an order without its printed ID.",
    );
  if (waited.length && !waited.some((code) => code === target))
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `This Email waits for the order held by ${waited.join(", ")}. Link it there or prepare again with that Purchase as the target.`,
    );
}

/** The Purchase this order is for before review, and whether a member chose it. */
async function requestedTarget(
  db: Database,
  input: ReviewOrderInput,
  orderId: string | null,
): Promise<{ id: string | null; memberChooses?: boolean }> {
  if (
    input.phase === "commit" &&
    (input.memberSelectedTarget || !input.memberChooses)
  )
    return { id: input.targetPurchaseId, memberChooses: input.memberChooses };
  if (input.phase === "prepare" && input.requestedPurchase)
    return {
      id: await resolveOrThrow(db, "purchase", input.requestedPurchase),
      memberChooses: input.memberChooses,
    };
  const sole = await soleLinkedPurchase(db, input.mail, input.vendorId);
  // A printed number finds its own Purchase, unless a member chose a charge.
  const linked =
    orderId === null || (sole?.byMember && sole.orderId === null) ? sole : null;
  // The member's link chose it, so it counts only while that link stands.
  if (
    input.phase === "commit" &&
    !(linked?.byMember && linked.id === input.targetPurchaseId)
  )
    throw createAppError(
      "PURCHASE_IMPORT_PREPARATION_STALE",
      "Prepared target or evidence changed before commit",
    );
  return { id: linked?.id ?? null, memberChooses: linked?.byMember };
}

export const emptyOrderTargetFingerprint = () =>
  orderTargetFingerprint({ claim: null, target: null, expenses: [] });

function orderTargetFingerprint(value: {
  claim: unknown;
  target: unknown;
  expenses: readonly unknown[];
}) {
  return sha256Hex(JSON.stringify(value));
}

/**
 * Order-phase target and graph basis. Prepare returns the target to review.
 * Commit supplies the stored target and verifies the same basis under the money gate.
 */
export async function reviewOrderTarget(db: Database, given: ReviewOrderInput) {
  const orderId = canonicalOrderId(given.candidate.orderId);
  const { id: requestedId, memberChooses } = await requestedTarget(
    db,
    given,
    orderId,
  );
  const input = { ...given, memberChooses };
  const receiptTargetId = explicitReceiptTarget(
    input.sourceKind,
    (
      input.phase === "prepare"
        ? input.requestedPurchase != null
        : input.memberSelectedTarget
    )
      ? requestedId
      : null,
  );
  const database = getDb(db);
  const orderKey = sourceOrderKey({
    vendorId: input.vendorId,
    orderId: input.candidate.orderId,
  });
  const retained = await resolveImportSourceOrder(
    database,
    {
      ledgerPartyId: input.ledgerPartyId,
      kind: input.sourceKind,
      externalKey: input.sourceExternalKey,
      orderKey,
      vendorId: input.vendorId,
    },
    { lock: input.phase === "commit" ? "update" : "share", writable: true },
  );
  const claim = retained?.association;
  const aliasOwner = await purchaseForOrderAliases(
    db,
    input.candidate.orderAliases,
  );
  if (requestedId && aliasOwner && requestedId !== aliasOwner)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      "The selected Purchase and order identifiers disagree.",
    );
  const resolution = await resolveDocumentOwner(
    db,
    input,
    orderKey,
    orderId,
    requestedId,
    aliasOwner,
    receiptTargetId,
  );
  if (resolution.kind === "review") {
    const messages = {
      ambiguous_order:
        "Several Purchases of this Vendor carry this order ID, or the chosen one does not carry it. Choose a Purchase that does, or merge them if they are one order.",
      target_conflict: resolution.candidates.length
        ? "The reviewed Purchase target has a different vendor or order identity."
        : "The reviewed Purchase target no longer exists.",
      other_party:
        "This printed order ID needs an ownership decision for the source account.",
      reused_order_id:
        "This Vendor reused a printed order ID outside the order date window. Review the Purchases before importing.",
      idless_candidates: "Another Purchase may already hold this order.",
    };
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      messages[resolution.reason],
    );
  }
  const chosen =
    resolution.kind === "existing" ? resolution.purchase : undefined;
  if (chosen && input.distinctFrom.includes(chosen.shortcode))
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `${chosen.shortcode} already holds this order, by its order number or by the chosen target, so it cannot be distinct from it. Prepare again without it in distinctFromPurchases.`,
    );
  if (chosen && claim && claim.purchaseId !== chosen.id)
    throw new Error("This source already belongs to a different Purchase.");
  if (orderId === null && input.mail)
    await assertWaitedTarget(db, input, input.mail, chosen?.shortcode);
  // Naming the one booked charge this order fills says no more than the fit.
  const named =
    chosen?.orderId === null
      ? await assertExistingOrdersReviewed(db, input, chosen.shortcode)
      : null;
  const target = named ? undefined : chosen;
  const expenses = target
    ? await database
        .select({ id: expense.id, updatedAt: expense.updatedAt })
        .from(expense)
        .where(and(eq(expense.purchaseId, target.id), notDeleted(expense)))
        .orderBy(asc(expense.id))
    : [];
  const fingerprint = await orderTargetFingerprint({
    claim: claim
      ? {
          id: claim.id,
          checksum: claim.checksum,
          purchaseId: claim.purchaseId,
          updatedAt: claim.updatedAt.toISOString(),
        }
      : null,
    target: target
      ? {
          ...purchaseDigestRow(target),
          statedTotal:
            target.statedTotal === null
              ? null
              : minorToMoney(target.statedTotal),
          updatedAt: target.updatedAt.toISOString(),
        }
      : null,
    expenses: expenses.map((row) => ({
      id: row.id,
      updatedAt: row.updatedAt.toISOString(),
    })),
  });
  if (input.phase === "commit" && fingerprint !== input.targetFingerprint)
    throw createAppError(
      "PURCHASE_IMPORT_PREPARATION_STALE",
      "Prepared target or evidence changed before commit",
    );
  if (target && !expenses.length)
    await assertStartedOrderReviewed(db, input, target);
  const fill = target
    ? null
    : (named ??
      (await assertExistingOrdersReviewed(db, input)) ??
      (await assertNoPartBooked(db, input)));
  const original =
    input.phase === "commit" && retained
      ? await restoreOrderOriginal(
          db,
          retained.association,
          input.vendorId,
          input.promoteObservation,
        )
      : undefined;
  return {
    targetPurchaseId: target?.id ?? null,
    memberChooses,
    /** Prepare keeps the name, so that commit asks about the same charge. */
    preparedTargetId: target?.id ?? named?.id ?? null,
    targetPurchaseCode: target
      ? parseShortcodeFor("purchase", target.shortcode)
      : null,
    targetFingerprint: fingerprint,
    receiptTargetId,
    /** Settlement must fill this Purchase, or the commit fails. */
    bookedChargeId: fill?.id ?? null,
    /** Other booked charges that fit. A member chose between them. */
    unchosen: fill?.others ?? [],
    orderKey: retained?.association.orderKey ?? orderKey,
    retained,
    original,
  };
}

async function restoreOrderOriginal(
  db: Database,
  association: NonNullable<
    Awaited<ReturnType<typeof resolveImportSourceOrder>>
  >["association"],
  vendorId: VendorId,
  promoteObservation: PromoteAcceptedObservation,
) {
  const observationId =
    association.acceptedObservationId ??
    (await withTransaction(db, (tx) => promoteObservation(tx, association.id)));
  if (!observationId) return undefined;
  association.acceptedObservationId = observationId;
  const database = getDb(db);
  const [original] = await database
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId));
  if (
    original &&
    !(await sourceObservationIdentityMatches(
      database,
      "vendor",
      original.vendorId,
      vendorId,
    ))
  )
    throw new Error(
      "The accepted source and prepared Vendor have different identities",
    );
  return original;
}

/**
 * Create the empty Purchase a notice names by its Vendor order number, inside
 * the caller's transaction, so the notice links to it in the same commit. Null
 * when any live Purchase at that Vendor already holds the order number: that
 * Purchase is the target, never a second one. Null too when somebody deleted
 * the Purchase of that number: no later notice brings it back.
 * The settlement lock serializes this with other order bookings.
 */
export async function bookUnconfirmedOrder(
  tx: DrizzleTransaction,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId;
    orderKey: string;
    /** The notice's household-local day; the confirmation replaces it. */
    day: string;
    actor: ActorContext;
  },
): Promise<ShortcodeFor<"purchase"> | null> {
  if (!input.actor.runId)
    throw new Error("A notice Purchase is written under its mail import Run");
  await acquireMoneyLock(tx);
  await lockPartySettlement(tx, input.ledgerPartyId);
  const owner = await purchaseOwnerFor(tx, {
    vendorId: input.vendorId,
    orderId: (await heldOrderKeys(tx, input.vendorId, [input.orderKey]))[0]!,
    date: input.day,
    partyId: input.ledgerPartyId,
  });
  if (owner.kind !== "new") return null;
  if (
    await hasCorroboratedUnnumberedOrderPurchase(tx, {
      vendorId: input.vendorId,
      orderKey: input.orderKey,
      ledgerPartyId: input.ledgerPartyId,
    })
  )
    return null;
  // includes-deleted: the deleted Purchase is the decision to respect.
  const [removed] = await tx
    .select({ id: purchase.id })
    .from(purchase)
    .innerJoin(
      decision,
      and(
        eq(decision.channel, "rejection"),
        eq(decision.subject, sql`'purchase:' || ${purchase.id}::text`),
      ),
    )
    .where(
      and(
        eq(purchase.vendorId, input.vendorId),
        vendorOrderIdsSql(purchase.orderId, [input.orderKey]),
        isNotNull(purchase.deletedAt),
      ),
    )
    .limit(1);
  if (removed) return null;
  const created = await createPurchaseEventRecord(tx, "purchase", {
    vendorId: input.vendorId,
    // A shipping notice identifies the recipient, not a retailer account.
    vendorAccountId: null,
    purchaserOverrideId: input.ledgerPartyId,
    runId: input.actor.runId,
    orderId: input.orderKey,
    date: input.day,
  });
  await recordRunWrites(tx, input.actor, [
    {
      entityKind: "purchase",
      entityId: created.id,
      action: "create",
      fields: [
        "vendorId",
        "vendorAccountId",
        "purchaserOverrideId",
        "orderId",
        "date",
      ],
    },
  ]);
  return parseShortcodeFor("purchase", created.shortcode);
}

/** Lock the reviewed Purchases in a stable order before checking their Email evidence. */
export async function lockOrderLinkTargets(
  db: Database,
  ids: readonly PurchaseId[],
) {
  const uniqueIds = [...new Set(ids)];
  const targets = await getDb(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
      vendorId: purchase.vendorId,
      date: purchase.date,
      vendorMember: sql<LedgerPartyId | null>`CASE WHEN ${vendorAccount.vendorId} = ${purchase.vendorId} THEN ${vendorAccount.ledgerPartyId} END`,
      accountPartyId: sql<LedgerPartyId | null>`coalesce(${purchase.purchaserOverrideId}, ${vendorAccount.ledgerPartyId})`,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(and(inArray(purchase.id, uniqueIds), notDeleted(purchase)))
    .orderBy(purchase.id)
    .for("update", { of: purchase });
  if (targets.length !== uniqueIds.length)
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      "A reviewed Purchase no longer exists.",
    );
  return targets;
}

/** A Purchase a mail rule may link an order Email to. */
export type MailRuleCandidate = {
  purchaseId: ShortcodeFor<"purchase">;
  vendorId: VendorId;
  /**
   * Its VendorAccount is the Email owner's at the same Vendor, so recipient
   * attribution cannot change what a link writes.
   */
  ownAccount: boolean;
  /** An import already accepted a source for it, so a confirmation adds no lines. */
  importedSource: boolean;
  acceptedSourceFingerprint?: string;
};

type MailOrderPurchase = MailRuleCandidate & {
  vendorShortcode: ShortcodeFor<"vendor">;
  orderId: string;
  date: string | null;
};

/**
 * Every live Purchase at this Vendor whose normalized order id equals one of
 * the Email's normalized order keys. Another Vendor's equal number is never a
 * candidate. Without a Vendor, every Vendor's Purchases count.
 */
export async function readKeyedOrderTargets(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId?: VendorId;
    orderKeys: readonly string[];
    /** Also check sibling retailers strictly by exact printed orderId, explicit same-member ownership, and reuse window. */
    includeSiblings?: boolean;
    receivedAt?: Date | null;
  },
): Promise<MailOrderPurchase[]> {
  const orderKeys = [...new Set(input.orderKeys.map(normalizeOrderKey))];
  if (!orderKeys.length) return [];
  const siblingIds =
    input.includeSiblings && input.vendorId
      ? await loadSiblingVendorIds(db, input.vendorId)
      : [];
  const sameVendorFilter = input.vendorId
    ? eq(purchase.vendorId, input.vendorId)
    : undefined;
  const directOrderMatchSql = vendorOrderIdsSql(purchase.orderId, orderKeys);
  // Sibling lookup matches strictly by exact printed orderId (never alias/Shop/Shipment).
  const siblingMatch = siblingIds.length
    ? and(inArray(purchase.vendorId, siblingIds), directOrderMatchSql)
    : undefined;
  // The printed order id, a Shop identity retained on the Purchase or its
  // linked ShopOrder, or—when the Purchase has no orderId yet—a linked
  // Shipment's orderId so mail citing it converges on the same Purchase.
  const candidatePurchases = getDb(db)
    .$with("candidate_purchases")
    .as(
      getDb(db)
        .select({
          id: purchase.id,
          shortcode: purchase.shortcode,
          vendorId: purchase.vendorId,
          vendorShortcode: sql<string>`${vendor.shortcode}`.as(
            "vendor_shortcode",
          ),
          orderId: purchase.orderId,
          date: purchase.date,
          override: purchase.purchaserOverrideId,
          accountPartyId: vendorAccount.ledgerPartyId,
          accountVendorId: sql<VendorId | null>`${vendorAccount.vendorId}`.as(
            "account_vendor_id",
          ),
          directOrderMatch: sql<boolean>`(${directOrderMatchSql})`.as(
            "direct_order_match",
          ),
          aliasKey: sql<string | null>`CASE
            WHEN ${directOrderMatchSql} THEN NULL
            ELSE coalesce(
              (SELECT upper(x."externalId") FROM "EntityExternalId" x
                WHERE x."entityKind" = ${"purchase"} AND x."entityId" = ${purchase.id} AND ${notDeleted("x")}
                  AND x.kind IN (${entityExternalIdKind.enum.platform_order_id}, ${entityExternalIdKind.enum.order_status_token})
                  AND upper(x."externalId") = ANY(${textArrayParam(orderKeys)}) LIMIT 1),
              (SELECT upper(so."shopifyOrderId") FROM "ShopOrder" so
                WHERE so."linkedPurchaseId" = ${purchase.id} AND ${notDeleted("so")}
                  AND upper(so."shopifyOrderId") = ANY(${textArrayParam(orderKeys)}) LIMIT 1),
              CASE WHEN ${purchase.orderId} IS NULL THEN
                (SELECT s."orderId" FROM "Shipment" s
                  WHERE s."purchaseId" = ${purchase.id} AND ${notDeleted("s")}
                    AND ${vendorOrderIdsSql(sql`s."orderId"`, orderKeys)} LIMIT 1)
              END)
          END`.as("alias_key"),
        })
        .from(purchase)
        .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
        .leftJoin(
          vendorAccount,
          and(
            eq(vendorAccount.id, purchase.vendorAccountId),
            notDeleted(vendorAccount),
          ),
        )
        .where(
          and(
            siblingMatch
              ? or(sameVendorFilter, siblingMatch)
              : sameVendorFilter,
            notDeleted(purchase),
          ),
        ),
    );
  const rows = await getDb(db)
    .with(candidatePurchases)
    .select({
      id: candidatePurchases.id,
      shortcode: candidatePurchases.shortcode,
      vendorId: candidatePurchases.vendorId,
      vendorShortcode: candidatePurchases.vendorShortcode,
      orderId: candidatePurchases.orderId,
      date: candidatePurchases.date,
      override: candidatePurchases.override,
      accountPartyId: candidatePurchases.accountPartyId,
      accountVendorId: candidatePurchases.accountVendorId,
      aliasKey: candidatePurchases.aliasKey,
    })
    .from(candidatePurchases)
    .where(
      or(
        eq(candidatePurchases.directOrderMatch, true),
        isNotNull(candidatePurchases.aliasKey),
      ),
    );
  const siblingIdSet = new Set(siblingIds);
  const mailDay = input.receivedAt
    ? householdLocalDate(input.receivedAt)
    : null;
  const eligibleRows = rows.filter((row) => {
    if (!siblingIdSet.has(row.vendorId)) return true;
    const exactPrinted =
      row.orderId !== null &&
      orderKeys.includes(normalizeOrderKey(row.orderId));
    if (!exactPrinted) return false;
    const ownerParty = row.override ?? row.accountPartyId ?? null;
    if (ownerParty !== input.ledgerPartyId) return false;
    if (
      mailDay &&
      row.date &&
      Math.abs(plainDateDaysBetween(row.date, mailDay)) > ORDER_ID_REUSE_DAYS
    )
      return false;
    return true;
  });
  const boundOrders = acceptedOrdersBoundTo((id) =>
    inArray(
      id,
      eligibleRows.map((row) => row.id),
    ),
  );
  const accepted = eligibleRows.length
    ? await getDb(db)
        .select({
          purchaseId: boundOrders.purchaseId,
          checksum: boundOrders.checksum,
          sourceClaimId: boundOrders.sourceClaimId,
          orderKey: boundOrders.orderKey,
        })
        .from(boundOrders)
    : [];
  const imported = new Set(accepted.map((row) => row.purchaseId));
  return eligibleRows.flatMap(
    ({
      id,
      shortcode,
      vendorId,
      vendorShortcode,
      orderId: printedOrderId,
      aliasKey,
      date,
      ...account
    }) => {
      const orderId =
        printedOrderId && orderKeys.includes(normalizeOrderKey(printedOrderId))
          ? printedOrderId
          : (aliasKey ?? printedOrderId);
      const isSibling = siblingIdSet.has(vendorId);
      return vendorId && orderId
        ? [
            {
              purchaseId: parseShortcodeFor("purchase", shortcode),
              vendorId,
              vendorShortcode: parseShortcodeFor("vendor", vendorShortcode),
              orderId,
              date,
              ownAccount:
                (!account.override ||
                  account.override === input.ledgerPartyId) &&
                ((account.accountPartyId === input.ledgerPartyId &&
                  account.accountVendorId === vendorId) ||
                  (isSibling && account.override === input.ledgerPartyId)),
              importedSource: imported.has(id),
              acceptedSourceFingerprint: JSON.stringify(
                accepted
                  .filter((row) => row.purchaseId === id)
                  .map((row) => [row.sourceClaimId, row.orderKey, row.checksum])
                  .sort((a, b) =>
                    JSON.stringify(a).localeCompare(JSON.stringify(b)),
                  ),
              ),
            },
          ]
        : [];
    },
  );
}

/**
 * The one Purchase with the Email's one order number, among these Vendors or
 * all of them, when it is on the owner's own account and dated near the Email.
 */
export async function readSoleOwnOrder(
  db: Database,
  input: {
    mail: Pick<RetainedMail, "ledgerPartyId" | "receivedAt">;
    vendorIds?: readonly VendorId[];
    orderKeys: readonly string[];
  },
) {
  const { mail, vendorIds = [undefined], orderKeys } = input;
  if (orderKeys.length !== 1) return null;
  const found = await Promise.all(
    [...new Set(vendorIds)].map((vendorId) =>
      readKeyedOrderTargets(db, {
        ledgerPartyId: mail.ledgerPartyId,
        vendorId,
        orderKeys,
      }),
    ),
  );
  const [only, ...others] = found.flat();
  return only?.ownAccount &&
    !others.length &&
    only.date &&
    mail.receivedAt &&
    Math.abs(
      plainDateDaysBetween(only.date, householdLocalDate(mail.receivedAt)),
    ) <= ORDER_ID_REUSE_DAYS
    ? only
    : null;
}
