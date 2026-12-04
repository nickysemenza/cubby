import type { ActorContext } from "@cubby/schemas/context";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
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
import { minorToMoney, moneyToMinor } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import {
  and,
  asc,
  between,
  count,
  eq,
  inArray,
  exists,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias, type SelectedFields } from "drizzle-orm/pg-core";
import type { z } from "zod";

import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  email as emailTable,
  expense,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
  vendorAccount,
  vendor,
} from "~/server/db/schema";
import { readEmailPurchaseAssociations } from "~/server/domains/email/repo/email-purchase-associations";
import { emailPurchaseAssociationsSql } from "~/server/domains/email/repo/email-sql";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { ORDER_ID_REUSE_DAYS } from "~/server/domains/purchase-import/policy/order-identity";
import { acceptedOrdersBoundTo } from "~/server/domains/purchase-import/repo/accepted-order-read";
import { type RetainedMailSource } from "~/server/domains/purchase-import/repo/import-scope";
import type { MailRuleCandidate } from "~/server/domains/purchase-import/repo/mail-rule-evidence";
import {
  canonicalOrderId,
  findVendorOrderOwner,
  normalizeOrderKey,
  reviewedVendorOrderOwner,
  vendorOrderIdsSql,
} from "~/server/domains/purchase-import/repo/order-identity";
import { matchingOrderIdSql } from "~/server/domains/purchase-import/repo/order-identity-sql";
import { recordRunWrites } from "~/server/domains/purchase-import/repo/run-audit";
import { lockPartySettlement } from "~/server/domains/purchase-import/repo/settlement-lock";
import { resolveImportSourceOrder } from "~/server/domains/purchase-import/repo/source-claim-family";
import { sourceOrderKey } from "~/server/domains/purchase-import/repo/source-order-key";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { enterWriteTransaction } from "~/server/kernel/gate";

/** Most existing-order candidates a claim shows of each kind. */
export const ORDER_REVIEW_CANDIDATES_MAX = 5;
/** Days before and after an Email that a statement booking may sit. */
const LUMP_DAYS_BEFORE = 10;
const LUMP_DAYS_AFTER = 3;
/**
 * Days either side of the order's date that another source of the same
 * order may have dated it (order vs. receipt or shipment day).
 */
const RECEIPT_DAYS = 3;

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
 * An id-less order's receipt identity: canonical Vendor, household-local
 * date, printed total and currency (USD only), with the sorted line amounts
 * as the stronger key.
 */
type ReceiptIdentity = {
  date: string;
  totalMinor: bigint;
  lineAmountsMinor: readonly bigint[];
  orderId: string | null;
};

const sortedAmounts = (values: readonly bigint[]) =>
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
            eq(emailTable.provider, "gmail"),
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
  const lumpAmount =
    options.lumpAmount === undefined
      ? undefined
      : options.lumpAmount === null
        ? null
        : Math.round(options.lumpAmount * 100) / 100;
  const lumps =
    input.receivedAt && lumpAmount !== null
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
    ? await candidates({
        ...fields,
        statedTotal: purchase.statedTotal,
        spent,
        lines: sql<string[] | null>`(${database
          .select({ costs: sql`array_agg(${line.cost}::text)` })
          .from(line)
          .where(liveLines)})`,
        accountPartyId: vendorAccount.ledgerPartyId,
      })
        .where(
          and(
            liveVendorPurchase,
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
        AND o.result #>> '{target,entityId}' = ${email.emailId}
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
  mail: RetainedMailSource | null,
  vendorId: VendorId,
) {
  if (!mail) return null;
  const [message] = await getDb(db)
    .select({ id: emailTable.id })
    .from(emailTable)
    .where(
      and(
        eq(emailTable.ledgerPartyId, mail.ledgerPartyId),
        eq(emailTable.provider, "gmail"),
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
    .select({ vendorId: purchase.vendorId })
    .from(purchase)
    .where(eq(purchase.id, only.id))
    .limit(1);
  return target?.vendorId === vendorId
    ? { id: only.id, shortcode: only.shortcode }
    : null;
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
/** An id-less order committed earlier in the same batch. */
export type OrderBatch = {
  stableOrderId: string;
  vendorId: VendorId;
  date: string;
  totalMinor: bigint;
  lineAmountsMinor: readonly bigint[];
};

async function assertExistingOrdersReviewed(
  db: Database,
  input: {
    mail: RetainedMailSource | null;
    vendorId: VendorId;
    candidate: ExtractedOrderCandidate;
    distinctFrom: readonly string[];
    phase: "prepare" | "commit";
    /** Commit: id-less orders this batch already wrote, compared under the gate. */
    batch?: OrderBatch[];
    stableOrderId?: string;
  },
) {
  const { mail, candidate: order } = input;
  if (!mail) return;
  const orderId = canonicalOrderId(order.orderId);
  const total = order.currency === "USD" ? order.printedGrandTotal : null;
  const receiptDate = order.orderedAt
    ? householdLocalDate(new Date(order.orderedAt))
    : mail.receivedAt
      ? householdLocalDate(mail.receivedAt)
      : null;
  const lineAmountsMinor = order.lines.flatMap((line) =>
    line.amount === null ? [] : [moneyToMinor(line.amount)],
  );
  // Two Emails of one id-less order in one commit both see no Purchase yet:
  // compare them with each other. Differing itemized lines clear a match.
  if (input.batch && !orderId && total !== null && receiptDate) {
    const totalMinor = moneyToMinor(total);
    const twin = input.batch.find(
      (row) =>
        row.vendorId === input.vendorId &&
        row.totalMinor === totalMinor &&
        Math.abs(plainDateDaysBetween(row.date, receiptDate)) <= RECEIPT_DAYS &&
        !(
          row.lineAmountsMinor.length >= 2 &&
          lineAmountsMinor.length >= 2 &&
          sortedAmounts(row.lineAmountsMinor) !==
            sortedAmounts(lineAmountsMinor)
        ),
    );
    if (twin)
      throw createAppError(
        "ORDER_IDENTITY_CANDIDATE",
        `Prepared orders ${twin.stableOrderId} and ${input.stableOrderId ?? "this order"} may be one order: same Vendor, date window and total. Commit one, then prepare the other again with targetPurchaseId set to its Purchase or naming it in distinctFromPurchases.`,
      );
    input.batch.push({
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
              lineAmountsMinor,
            }
          : null,
    },
  );
  const distinct = new Set(input.distinctFrom);
  const unreviewed = candidates.filter(
    (candidate) =>
      !distinct.has(candidate.id) &&
      !candidate.differentLines &&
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
        ).targets.filter(
          (id) => !distinct.has(id) && !unreviewed.some((row) => row.id === id),
        )
      : [];
  if (woken.length)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      `${woken.join(", ")} (the evidence that reopened this Email's wait) may already hold this order. Prepare again with targetPurchaseId set to it, or name it in distinctFromPurchases.`,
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
        input.phase === "commit" ? "prepare again with " : "set "
      }targetPurchaseId to the same order or name each in distinctFromPurchases. A Purchase with the same line amounts and an accepted source is this order: link the Email to it instead of importing.`,
    );
}

type TargetRow = typeof purchase.$inferSelect;

/** The writer's own target fences, checked at prepare and again at commit. */
function assertReviewedTarget(
  input: {
    vendorId: VendorId;
    orderId: string | null;
    targetPurchaseId?: string | null;
  },
  found: {
    chosen: TargetRow | undefined;
    ordered: TargetRow | undefined;
    claim: { purchaseId: string } | undefined;
  },
) {
  const { chosen, ordered, claim } = found;
  if (input.targetPurchaseId && !chosen)
    throw new Error("The reviewed Purchase target no longer exists.");
  // A fresh no-ID original may converge on the reviewed Purchase that already
  // knows its order id; accepting the source preserves that known identity.
  if (
    chosen &&
    (chosen.vendorId !== input.vendorId ||
      (chosen.orderId !== null &&
        input.orderId !== null &&
        normalizeOrderKey(chosen.orderId) !== normalizeOrderKey(input.orderId)))
  )
    throw new Error(
      "The reviewed Purchase target has a different vendor or order identity.",
    );
  if (chosen && ordered && chosen.id !== ordered.id)
    throw new Error(
      "Another Purchase already owns this vendor order. Review the two Purchases before importing.",
    );
  const target = chosen ?? ordered;
  if (target && claim && claim.purchaseId !== target.id)
    throw new Error("This source already belongs to a different Purchase.");
}

/**
 * Order-phase target and graph basis. Prepare returns the target to review.
 * Commit supplies the stored target and verifies the same basis under the money gate.
 */
export async function reviewOrderTarget(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId;
    sourceKind: z.infer<typeof importSourceKind>;
    sourceExternalKey: string;
    candidate: ExtractedOrderCandidate;
    mail: RetainedMailSource | null;
    distinctFrom: readonly string[];
  } & (
    | { phase: "prepare"; requestedPurchase?: ShortcodeFor<"purchase"> | null }
    | {
        phase: "commit";
        targetPurchaseId: string | null;
        targetFingerprint: string;
        batch: OrderBatch[];
        stableOrderId: string;
      }
  ),
) {
  const orderId = canonicalOrderId(input.candidate.orderId);
  const requestedId =
    input.phase === "commit"
      ? input.targetPurchaseId
      : input.requestedPurchase
        ? await resolveOrThrow(db, "purchase", input.requestedPurchase)
        : orderId === null
          ? ((await soleLinkedPurchase(db, input.mail, input.vendorId))?.id ??
            null)
          : null;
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
  const ordered = await reviewedVendorOrderOwner(
    db,
    { vendorId: input.vendorId, orderId },
    requestedId,
  );
  const [chosen] = requestedId
    ? await database
        .select()
        .from(purchase)
        .where(
          and(
            eq(purchase.id, parseEntityId("purchase", requestedId)),
            notDeleted(purchase),
          ),
        )
        .limit(1)
    : [];
  assertReviewedTarget(
    { vendorId: input.vendorId, orderId, targetPurchaseId: requestedId },
    { chosen, ordered, claim },
  );
  const target = chosen ?? ordered;
  if (orderId === null && input.mail) {
    const { hasWait, targets: waited } = await readWokenOrderTargets(
      db,
      { emailId: input.mail.emailId, checksum: input.mail.rawChecksum },
      { vendorId: input.vendorId, ledgerPartyId: input.ledgerPartyId },
    );
    if (input.phase === "commit" && hasWait && !waited.length)
      throw createAppError(
        "ORDER_IDENTITY_CANDIDATE",
        "This Email's order wait has no live Purchase for the reviewed Vendor and purchaser. Resolve the wait before importing an order without its printed ID.",
      );
    if (waited.length && !waited.some((code) => code === target?.shortcode))
      throw createAppError(
        "ORDER_IDENTITY_CANDIDATE",
        `This Email waits for the order held by ${waited.join(", ")}. Link it there or prepare again with that Purchase as the target.`,
      );
  }
  const [account] = target?.vendorAccountId
    ? await database
        .select({ owner: vendorAccount.ledgerPartyId })
        .from(vendorAccount)
        .where(
          and(
            eq(vendorAccount.id, target.vendorAccountId),
            notDeleted(vendorAccount),
          ),
        )
        .limit(1)
    : [];
  const targetParty = target?.purchaserOverrideId ?? account?.owner;
  if (targetParty && targetParty !== input.ledgerPartyId)
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      "This printed order ID needs an ownership decision for the source account.",
    );
  const printedDay = input.candidate.orderedAt
    ? householdLocalDate(new Date(input.candidate.orderedAt))
    : null;
  if (
    !requestedId &&
    ordered?.date &&
    printedDay &&
    Math.abs(plainDateDaysBetween(ordered.date, printedDay)) >
      ORDER_ID_REUSE_DAYS
  )
    throw createAppError(
      "ORDER_IDENTITY_CANDIDATE",
      "This Vendor reused a printed order ID outside the order date window. Review the Purchases before importing.",
    );
  const expenses = target
    ? await database
        .select({ id: expense.id, updatedAt: expense.updatedAt })
        .from(expense)
        .where(and(eq(expense.purchaseId, target.id), notDeleted(expense)))
        .orderBy(asc(expense.id))
    : [];
  const fingerprint = await sha256Hex(
    JSON.stringify({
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
            ...target,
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
    }),
  );
  if (input.phase === "commit" && fingerprint !== input.targetFingerprint)
    throw new Error("Prepared target or evidence changed before commit");
  if (!target) await assertExistingOrdersReviewed(db, input);
  const original =
    input.phase === "commit" && retained
      ? await restoreOrderOriginal(db, retained.association, input.vendorId)
      : undefined;
  return {
    targetPurchaseId: target?.id ?? null,
    targetPurchaseCode: target
      ? parseShortcodeFor("purchase", target.shortcode)
      : null,
    targetFingerprint: fingerprint,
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
) {
  const {
    promoteHistoricalAcceptedObservation,
    sourceObservationIdentityMatches,
  } =
    await import("~/server/domains/purchase-import/repo/reconciliation-observations");
  const observationId =
    association.acceptedObservationId ??
    (await withTransaction(db, (tx) =>
      promoteHistoricalAcceptedObservation(tx, association.id),
    ));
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
 * Create the empty Purchase a shipping or delivery notice names by its
 * Vendor order number, inside the caller's transaction, so the notice links
 * to it in the same commit. Null when any live Purchase at that Vendor already
 * holds the order number: that Purchase is the target, never a second one.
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
    memberRequested: boolean;
  },
): Promise<ShortcodeFor<"purchase"> | null> {
  if (!input.actor.runId)
    throw new Error("A notice Purchase is written under its mail import Run");
  await enterWriteTransaction(tx, {
    lane: "money",
    mode: input.memberRequested ? "member" : "background",
  });
  await lockPartySettlement(tx, input.ledgerPartyId);
  const owner = await findVendorOrderOwner(tx, {
    vendorId: input.vendorId,
    orderId: input.orderKey,
  });
  if (owner.kind !== "none") return null;
  const accounts = await tx
    .select({ id: vendorAccount.id })
    .from(vendorAccount)
    .where(
      and(
        eq(vendorAccount.vendorId, input.vendorId),
        eq(vendorAccount.ledgerPartyId, input.ledgerPartyId),
        notDeleted(vendorAccount),
      ),
    )
    .limit(2);
  const created = await createPurchaseEventRecord(tx, "purchase", {
    vendorId: input.vendorId,
    // One account names the member; several leave it to the confirmation.
    vendorAccountId: accounts.length === 1 ? accounts[0]!.id : null,
    runId: input.actor.runId,
    orderId: input.orderKey,
    date: input.day,
  });
  await recordRunWrites(tx, input.actor, [
    {
      entityKind: "purchase",
      entityId: created.id,
      action: "create",
      fields: ["vendorId", "vendorAccountId", "orderId", "date"],
    },
  ]);
  return parseShortcodeFor("purchase", created.shortcode);
}

/** Lock the reviewed Purchases in a stable order before checking their Email evidence. */
export async function lockOrderLinkTargets(
  db: Database,
  ids: readonly PurchaseId[],
) {
  const targets = await getDb(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
      vendorId: purchase.vendorId,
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
    .where(and(inArray(purchase.id, ids), notDeleted(purchase)))
    .orderBy(purchase.id)
    .for("update", { of: purchase });
  if (targets.length !== ids.length)
    throw createAppError(
      "PURCHASE_NOT_FOUND",
      "A reviewed Purchase no longer exists.",
    );
  return targets;
}

/** A candidate as the claim also shows it to the coordinator. */
type MailOrderPurchase = MailRuleCandidate & {
  vendorShortcode: ShortcodeFor<"vendor">;
  orderId: string;
  date: string | null;
};

/**
 * Every live Purchase at this Vendor whose normalized order id equals one of
 * the Email's normalized order keys. Another Vendor's equal number is never a
 * candidate.
 */
export async function readKeyedOrderTargets(
  db: Database,
  input: {
    ledgerPartyId: LedgerPartyId;
    vendorId: VendorId;
    orderKeys: readonly string[];
  },
): Promise<MailOrderPurchase[]> {
  const orderKeys = [...new Set(input.orderKeys.map(normalizeOrderKey))];
  if (!orderKeys.length) return [];
  const rows = await getDb(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorId: purchase.vendorId,
      vendorShortcode: vendor.shortcode,
      orderId: purchase.orderId,
      date: purchase.date,
      accountPartyId: vendorAccount.ledgerPartyId,
      accountVendorId: vendorAccount.vendorId,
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
        eq(purchase.vendorId, input.vendorId),
        vendorOrderIdsSql(purchase.orderId, orderKeys),
        notDeleted(purchase),
      ),
    );
  const boundOrders = acceptedOrdersBoundTo((id) =>
    inArray(
      id,
      rows.map((row) => row.id),
    ),
  );
  const accepted = rows.length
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
  return rows.flatMap(
    ({ id, shortcode, vendorId, vendorShortcode, orderId, date, ...account }) =>
      vendorId && orderId
        ? [
            {
              purchaseId: parseShortcodeFor("purchase", shortcode),
              vendorId,
              vendorShortcode: parseShortcodeFor("vendor", vendorShortcode),
              orderId,
              date,
              ownAccount:
                account.accountPartyId === input.ledgerPartyId &&
                account.accountVendorId === vendorId,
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
        : [],
  );
}
