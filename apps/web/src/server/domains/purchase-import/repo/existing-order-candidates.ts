import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type ShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { minorToMoney, moneyToMinor } from "@cubby/shared";
import {
  and,
  between,
  count,
  eq,
  exists,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  email as emailTable,
  expense,
  financialTransactionAllocation,
  purchase,
  vendorAccount,
} from "~/server/db/schema";
import { emailPurchaseAssociationsSql } from "~/server/domains/email/repo/email-sql";
import { acceptedOrdersBoundTo } from "~/server/domains/purchase-import/repo/accepted-order-read";

/** Most existing-order candidates a claim shows of each kind. */
export const EXISTING_ORDER_CANDIDATES_MAX = 5;
/** Days before and after an Email that a statement booking may sit. */
const LUMP_DAYS_BEFORE = 10;
const LUMP_DAYS_AFTER = 3;
/**
 * Days either side of the order's date that another source of the same
 * order may have dated it (order vs. receipt or shipment day).
 */
export const RECEIPT_DAYS = 3;

/**
 * A live Purchase that may be the order this Email describes, shown to the
 * coordinator so it targets the Purchase instead of creating a second one.
 * Candidacy proves nothing: `thread` means another Email in the same mailbox
 * thread already produced or links it; `statement_lump` means a card or bank
 * booking holds it as one unitemized line; `receipt_identity` means a
 * Purchase at this Vendor near the order's date, without a differing order
 * id, holds the printed total (stated, else its signed Expense sum), on any
 * member's account. The coordinator confirms the same order from the Email's
 * own content (identifier, lines, total, date).
 */
export type ExistingOrderCandidate = {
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
 * An id-less order's receipt identity: canonical Vendor, household-local
 * date, printed total and currency (USD only), with the sorted line amounts
 * as the stronger key.
 */
export type ReceiptIdentity = {
  date: string;
  totalMinor: bigint;
  lineAmountsMinor: readonly bigint[];
  orderId: string | null;
};

export const sortedAmounts = (values: readonly bigint[]) =>
  [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(",");

const line = alias(expense, "candidate_line");

/**
 * Existing-order candidates for one retained Email at its sender-proven
 * Vendor: Purchases linked from other Emails in its thread, and statement
 * lump Purchases near its date, and with `receipt`, Purchases holding the
 * order's receipt identity. All are read-only hints for the coordinator.
 * `limit` bounds only a display; the prepare guard reads every candidate, and
 * `lumpAmount` keeps only lumps of that exact total before any limit.
 */
export async function readExistingOrderCandidates(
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
): Promise<ExistingOrderCandidate[]> {
  const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
  const database = getDb(db);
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
            eq(emailTable.provider, "gmail"),
            eq(emailTable.mailboxId, input.mailboxId),
            eq(emailTable.threadId, input.threadId),
            ne(emailTable.messageId, input.messageId),
            notDeleted(emailTable),
          ),
        )
    : [];
  const thread = siblings.length
    ? await database
        .select({
          shortcode: purchase.shortcode,
          orderId: purchase.orderId,
          date: purchase.date,
          statedTotal: purchase.statedTotal,
        })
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
            eq(purchase.vendorId, input.vendorId),
            notDeleted(purchase),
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
  const lumpAmount =
    options.lumpAmount === undefined
      ? undefined
      : options.lumpAmount === null
        ? null
        : Math.round(options.lumpAmount * 100) / 100;
  const lumps =
    input.receivedAt && lumpAmount !== null
      ? await database
          .select({
            shortcode: purchase.shortcode,
            orderId: purchase.orderId,
            date: purchase.date,
            amount: sql<number | null>`(${database
              .select({ cost: minorToDollarsSql(line.cost, "float8") })
              .from(line)
              .where(liveLines)
              .limit(1)})`,
          })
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
              eq(purchase.vendorId, input.vendorId),
              notDeleted(purchase),
              ownAccount,
              between(
                purchase.date,
                shiftPlainDate(
                  householdLocalDate(input.receivedAt),
                  -LUMP_DAYS_BEFORE,
                ),
                shiftPlainDate(
                  householdLocalDate(input.receivedAt),
                  LUMP_DAYS_AFTER,
                ),
              ),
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
  const spent = sql<string>`(${database
    .select({ total: sql`coalesce(sum(${line.cost}), 0)` })
    .from(line)
    .where(liveLines)})`;
  const receipts = receipt
    ? await database
        .select({
          shortcode: purchase.shortcode,
          orderId: purchase.orderId,
          date: purchase.date,
          statedTotal: purchase.statedTotal,
          spent,
          lines: sql<string[] | null>`(${database
            .select({ costs: sql`array_agg(${line.cost}::text)` })
            .from(line)
            .where(liveLines)})`,
          accountPartyId: vendorAccount.ledgerPartyId,
        })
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
            eq(purchase.vendorId, input.vendorId),
            notDeleted(purchase),
            between(
              purchase.date,
              shiftPlainDate(receipt.date, -RECEIPT_DAYS),
              shiftPlainDate(receipt.date, RECEIPT_DAYS),
            ),
            receipt.orderId === null ? undefined : isNull(purchase.orderId),
            sql`coalesce(${purchase.statedTotal}, ${spent}) = ${receipt.totalMinor}`,
          ),
        )
        .orderBy(purchase.date, purchase.shortcode)
        .limit(limit)
    : [];
  const listed = new Set([
    ...thread.map((row) => row.shortcode),
    ...lumps.map((row) => row.shortcode),
  ]);
  return [
    ...thread.map((row) => ({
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
    ...receipts
      .filter((row) => !listed.has(row.shortcode))
      .map((row) => ({
        id: parseShortcodeFor("purchase", row.shortcode),
        basis: "receipt_identity" as const,
        orderId: row.orderId,
        date: row.date,
        amount: minorToMoney(row.statedTotal ?? BigInt(row.spent)),
        sameLines:
          receipt !== null &&
          receipt !== undefined &&
          sortedAmounts((row.lines ?? []).map((cost) => BigInt(cost))) ===
            sortedAmounts(receipt.lineAmountsMinor),
        differentLines:
          !!receipt &&
          (row.lines ?? []).length >= 2 &&
          receipt.lineAmountsMinor.length >= 2 &&
          sortedAmounts((row.lines ?? []).map((cost) => BigInt(cost))) !==
            sortedAmounts(receipt.lineAmountsMinor),
        otherMember:
          row.accountPartyId !== null &&
          row.accountPartyId !== input.ledgerPartyId,
      })),
  ];
}

/**
 * The Purchases evidence that woke this Email's Evidence wait already holds:
 * the awaited Purchase, or a Purchase allocated to the accepted bank charge
 * the wait named. A readmitted import must target one of them or name it
 * distinct, whatever its date.
 */
export async function readWaitWokenPurchases(
  db: Database,
  email: { emailId: string; checksum: string },
): Promise<ShortcodeFor<"purchase">[]> {
  const rows = await getDb(db).execute<{ shortcode: string }>(sql`
    WITH wait AS (
      SELECT o.result #> '{mailOutcome,judgment,waitingOn}' AS on_
      FROM "RunOperation" o
      WHERE o.kind = ${"target_outcome"} AND o.state = ${runStatus.enum.completed}
        AND o.result #>> '{target,entityId}' = ${email.emailId}
        AND o.result #>> '{mailOutcome,checksum}' = ${email.checksum}
      ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1
    )
    SELECT DISTINCT p.shortcode FROM wait
    JOIN ${purchase} p ON ${notDeleted("p")} AND (
      (wait.on_->>'kind' = ${"purchase"} AND p.id::text = wait.on_->>'purchaseId')
      OR (wait.on_->>'kind' = ${"payment"} AND EXISTS (
        SELECT 1 FROM ${financialTransactionAllocation} allocation
        JOIN "FinancialTransaction" t ON t.id = allocation."transactionId" AND ${notDeleted("t")}
        JOIN "SourceOccurrence" occurrence ON occurrence."acceptedTransactionId" = t.id
          AND occurrence."withdrawnAt" IS NULL AND ${notDeleted("occurrence")}
        WHERE allocation."purchaseId" = p.id AND ${notDeleted("allocation")}
          AND t."amountMinor" = (wait.on_->>'amountMinor')::bigint
          AND coalesce(t."postedDate", t."transactionDate")
            BETWEEN (wait.on_->>'on')::date - 14 AND (wait.on_->>'on')::date + 14
          AND (wait.on_->>'accountId' IS NULL OR t."accountId"::text = wait.on_->>'accountId')))
    )
    WHERE jsonb_typeof(wait.on_) = 'object'`);
  return rows.rows.map((row) => parseShortcodeFor("purchase", row.shortcode));
}
