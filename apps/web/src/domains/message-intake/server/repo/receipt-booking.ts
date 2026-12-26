import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  type FinancialTransactionId,
  type LedgerPartyId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import { and, eq, isNull, sql } from "drizzle-orm";

import { acceptedOrderPurchasesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { bookedLines } from "~/domains/purchase-money/server/repo/booked-lines";
import {
  applyPurchaseRejectionPrecedence,
  loadBankBookingDecisions,
  loadPurchaseIdentityDecisions,
  resolveLiveEntityId,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";

const DECISION_LOOKBACK_DAYS = 60;

/** The order observation a receipt capture recorded. */
export async function readRecordedOrder(db: Database, observationId: string) {
  const [row] = await getDb(db)
    .select()
    .from(sourceOrderObservation)
    .where(eq(sourceOrderObservation.id, observationId));
  return row ?? null;
}

/**
 * The live Purchase an earlier copy of this link is already bound to, along
 * with the non-superseded earlier observation IDs bound to that Purchase.
 * Follows merged Purchases and deleted-Purchase reimports via the accepted
 * order projection.
 */
export async function readEarlierBoundOrderCopies(
  db: Database,
  input: {
    observationId: string;
    ledgerPartyId: LedgerPartyId | null;
    orderKey: string;
  },
): Promise<{
  purchaseId: PurchaseId;
  purchaseDate: string | null;
  activeObservationIds: string[];
} | null> {
  const { rows } = await getDb(db).execute<{
    observationId: string;
    purchaseId: string;
    purchaseDate: string | null;
    superseded: boolean;
  }>(sql`
    SELECT accepted.id::text AS "observationId",
      accepted."boundPurchaseId"::text AS "purchaseId",
      p.date AS "purchaseDate",
      EXISTS (
        SELECT 1 FROM "DecisionCurrentState" d
        WHERE d.channel = ${decisionChannel.enum.assignment}
          AND d.field LIKE 'source-head:%'
          AND d.kind = ${decisionKind.enum.set}
          AND jsonb_exists(d.value->'supersedes', accepted.id::text)
      ) AS superseded
    FROM ${acceptedOrderPurchasesSql} accepted
    JOIN "Purchase" p ON p.id = accepted."boundPurchaseId"
    WHERE accepted."orderKey" = ${input.orderKey}
      AND accepted."ledgerPartyId" IS NOT DISTINCT FROM ${input.ledgerPartyId}
      AND accepted.id <> ${input.observationId}
      AND accepted."boundPurchaseId" IS NOT NULL
    ORDER BY accepted."createdAt" DESC, accepted.id DESC`);
  const newest = rows[0];
  if (!newest) return null;
  const purchaseId = parseEntityId("purchase", newest.purchaseId);
  const forPurchase = rows.filter(
    (row) => row.purchaseId === newest.purchaseId,
  );
  const active = forPurchase.filter((row) => !row.superseded);
  return {
    purchaseId,
    purchaseDate: newest.purchaseDate,
    activeObservationIds: (active.length ? active : forPurchase).map(
      (row) => row.observationId,
    ),
  };
}

/** Whether any item booked by these earlier copies was removed or moved since. */
export async function earlierBookedItemsGone(
  db: Database,
  observationIds: readonly string[],
): Promise<boolean> {
  for (const id of observationIds) {
    if ((await bookedLines(db, id)).gone > 0) return true;
  }
  return false;
}

/** Live bank transaction IDs currently allocated to a Purchase. */
export async function readLiveAllocatedTransactionIds(
  db: Database,
  purchaseId: PurchaseId,
): Promise<Set<FinancialTransactionId>> {
  const rows = await getDb(db)
    .select({ transactionId: financialTransactionAllocation.transactionId })
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, purchaseId),
        notDeleted(financialTransactionAllocation),
      ),
    );
  return new Set(rows.map((row) => row.transactionId));
}

async function isChargeRuledOutForPurchase(
  db: Database,
  transactionId: FinancialTransactionId,
  purchaseId: PurchaseId,
): Promise<boolean> {
  const [rawBookingDecisions, identityDecisions] = await Promise.all([
    loadBankBookingDecisions(db, transactionId),
    loadPurchaseIdentityDecisions(db, [
      `financialTransaction:${transactionId}`,
      `purchaseEvent:${transactionId}`,
    ]),
  ]);
  const bookingDecisions = await applyPurchaseRejectionPrecedence(
    db,
    rawBookingDecisions,
    identityDecisions.distinctAtById,
  );
  if (identityDecisions.distinctIds.has(purchaseId)) return true;
  if (
    identityDecisions.sameIds.size > 0 &&
    !identityDecisions.sameIds.has(purchaseId)
  )
    return true;
  if (bookingDecisions.purchaseChoice?.kind === "none") return true;
  if (bookingDecisions.purchaseChoice?.kind === "set") {
    const chosenId = await resolveLiveEntityId(
      db,
      "purchase",
      bookingDecisions.purchaseChoice.value,
    );
    if (chosenId !== purchaseId) return true;
  }
  return false;
}

/**
 * Snapshot, before settlement, the live bank transactions in the receipt's
 * window that a member has ruled out for `purchaseId` via identity (`distinct`,
 * or `same` with another Purchase) or `purchaseId` assignment (`set` to another
 * Purchase, or `none`). Read before settling because a fold merges the other
 * Purchase and redirects its identity.
 */
export async function loadRuledOutTransactionIdsForPurchase(
  db: Database,
  input: {
    purchaseId: PurchaseId;
    orderedAt: string | null;
    purchaseDate: string | null;
  },
): Promise<Set<FinancialTransactionId>> {
  const dates = [input.orderedAt?.slice(0, 10), input.purchaseDate].filter(
    (d): d is string => Boolean(d),
  );
  const minDate = dates.length
    ? shiftPlainDate(dates.toSorted()[0]!, -DECISION_LOOKBACK_DAYS)
    : null;
  const maxDate = dates.length
    ? shiftPlainDate(
        dates.toSorted()[dates.length - 1]!,
        DECISION_LOOKBACK_DAYS,
      )
    : null;

  const { rows } = await getDb(db).execute<{ id: string }>(sql`
    SELECT DISTINCT ft.id::text AS id
    FROM "FinancialTransaction" ft
    JOIN "DecisionCurrentState" d
      ON (
        d.channel = ${decisionChannel.enum.assignment}
        AND d.slot = 'purchaseId'
        AND d.subject IN ('financialTransaction:' || ft.id::text, 'purchaseEvent:' || ft.id::text)
      ) OR (
        d.channel = ${decisionChannel.enum.identity}
        AND (
          d.subject IN ('financialTransaction:' || ft.id::text, 'purchaseEvent:' || ft.id::text)
          OR d.other IN ('financialTransaction:' || ft.id::text, 'purchaseEvent:' || ft.id::text)
        )
      )
    WHERE ${notDeleted("ft")}
      ${
        minDate && maxDate
          ? sql`AND (
              coalesce(ft."transactionDate", ft."postedDate") IS NULL
              OR coalesce(ft."transactionDate", ft."postedDate") BETWEEN ${minDate} AND ${maxDate}
            )`
          : sql``
      }`);

  const ruledOut = new Set<FinancialTransactionId>();
  for (const row of rows) {
    const txId = parseEntityId("financialTransaction", row.id);
    if (await isChargeRuledOutForPurchase(db, txId, input.purchaseId)) {
      ruledOut.add(txId);
    }
  }
  return ruledOut;
}

/** Whether a Purchase's live total and booked lines still match this receipt. */
export async function purchaseMatchesReceipt(
  db: Database,
  input: {
    purchaseId: PurchaseId;
    observationId: string;
    totalMinor: bigint;
  },
): Promise<boolean> {
  const { purchaseId, observationId, totalMinor } = input;
  const q = getDb(db);
  const [[row], expenses, lines] = await Promise.all([
    q
      .select({ statedTotal: purchase.statedTotal })
      .from(purchase)
      .where(and(eq(purchase.id, purchaseId), notDeleted(purchase))),
    q
      .select({ cost: expense.cost })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, purchaseId),
          notDeleted(expense),
          eq(expense.economicRole, "vendor"),
          eq(expense.future, false),
          isNull(expense.offsetsExpenseId),
        ),
      ),
    bookedLines(db, observationId),
  ]);
  if (row?.statedTotal !== totalMinor) return false;
  if (lines.gone > 0) return false;
  if (lines.live > 0 && lines.liveCostMinor !== totalMinor) return false;
  if (!expenses.length || expenses.some((item) => item.cost === null))
    return false;
  const liveSum = expenses.reduce((sum, item) => sum + item.cost!, 0n);
  return liveSum === totalMinor;
}
