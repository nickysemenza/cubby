import type { ActorContext } from "@cubby/schemas/context";
import {
  financialConvergenceResult,
  type FinancialConvergenceInput,
} from "@cubby/schemas/financial-booking";
import type { EntityId } from "@cubby/schemas/identifiers";
import { importExtractionReviewReason } from "@cubby/schemas/purchase-import";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { and, eq, sql, type SQL } from "drizzle-orm";

import { paymentAmountKey } from "~/domains/financial-transaction/server/policy/payment-amount-key";
import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import { readSettlementBooking } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { safeSqlUtcDate } from "~/domains/purchase-money/server/repo/sql-date-guard";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  sourceOrderObservation,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Orders placed this far from the bank date can still settle the charge. */
const CONVERGENCE_ORDER_WINDOW_DAYS = 14;
/** Bounds one converge call; the household-wide sweep belongs to the drain. */
const CONVERGENCE_OBSERVATION_LIMIT = 50;

const fundedPurchase = (
  id: string,
) => sql`${sourceOrderObservation.purchaseId} IN (
  SELECT allocation."purchaseId" FROM "FinancialTransactionAllocation" allocation
  WHERE allocation."transactionId" = ${id} AND ${notDeleted("allocation")})`;

/**
 * Observations that could settle this transaction: those already bound to a
 * Purchase it funds, plus orders placed within the window whose printed grand
 * total or an individual payment leg equals the charge (anchoring dated
 * payment legs and shipment invoice dates to `±POSTING_WINDOW_DAYS`), never a
 * held Browser Companion clip. Never the whole household table (HTTP 503).
 */
export function relatedObservationsWhere(
  id: string,
  charge: { amountMinor: bigint; date: string | null },
): SQL {
  const extraction = sourceOrderObservation.extraction;
  const window = sql.raw(String(CONVERGENCE_ORDER_WINDOW_DAYS));
  const postingWindow = sql.raw(String(POSTING_WINDOW_DAYS));
  const orderedAt = safeSqlUtcDate(
    sql`${extraction}->'candidate'->>'orderedAt'`,
  );
  const magnitude =
    charge.amountMinor < 0n ? -charge.amountMinor : charge.amountMinor;
  const amountFactKey = paymentAmountKey(magnitude);
  const indexedPaymentFactKey = sql`(${sourceOrderObservation.factKeys} @> ARRAY[${amountFactKey}]::text[]
    OR cardinality(${sourceOrderObservation.factKeys}) = 0)`;
  const obsTimeDate = safeSqlUtcDate(sql`obs->'time'->>'value'`);
  const paymentChargedAtDate = safeSqlUtcDate(sql`payment->>'chargedAt'`);
  const nearbyShipment = charge.date
    ? sql`jsonb_typeof(${extraction}->'candidate'->'shipments') = 'array'
        AND jsonb_array_length(${extraction}->'candidate'->'payments') <= 1
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(${extraction}->'candidate'->'shipments') shipment,
               jsonb_array_elements(coalesce(shipment->'observations', '[]'::jsonb)) obs
          WHERE obs->>'kind' = ${shipmentEventKind.enum.vendor_shipped}
            AND obs->>'timeBasis' = ${shipmentTimeBasis.enum.stated_event}
            AND obs->'time'->>'kind' IN (${"date"}, ${"instant"})
            AND ${obsTimeDate} BETWEEN ${charge.date}::date - ${postingWindow} AND ${charge.date}::date + ${postingWindow}
        )`
    : sql`false`;
  const nearbyOrder = charge.date
    ? sql` OR (${orderedAt} BETWEEN ${charge.date}::date - ${window} AND ${charge.date}::date + ${window}
      AND ${extraction}->'candidate'->>'printedGrandTotal' ~ '^-?[0-9]+(\\.[0-9]+)?$'
      AND round((${extraction}->'candidate'->>'printedGrandTotal')::numeric * 100) = ${magnitude.toString()}::numeric)
      OR (${indexedPaymentFactKey}
        AND jsonb_typeof(${extraction}->'candidate'->'payments') = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(${extraction}->'candidate'->'payments') payment
          WHERE payment->>'amount' ~ '^-?[0-9]+(\\.[0-9]+)?$'
            AND round((payment->>'amount')::numeric * 100) = ${magnitude.toString()}::numeric
            AND (
              (${paymentChargedAtDate} BETWEEN ${charge.date}::date - ${postingWindow} AND ${charge.date}::date + ${postingWindow})
              OR (coalesce(payment->>'chargedAt', '') = ''
                AND (${orderedAt} BETWEEN ${charge.date}::date - ${window} AND ${charge.date}::date + ${window}
                  OR (${nearbyShipment})))
            )
        ))`
    : sql``;
  // A held Browser Companion clip never settles a bank charge until a member
  // releases it, however exactly its total matches.
  const notHeld = sql`NOT (${extraction} ? 'browserReviewHold')
    AND coalesce(${extraction}->>'reason', '') <> ${importExtractionReviewReason.enum.browser_review_hold}`;
  return sql`((${fundedPurchase(id)}${nearbyOrder}) AND ${notHeld})`;
}

async function observationsRelatedTo(
  db: Database,
  id: EntityId<"financialTransaction">,
) {
  const q = repositoryQueries(db);
  const [ft] = await q
    .select({
      amount: financialTransaction.amount,
      transactionDate: financialTransaction.transactionDate,
      postedDate: financialTransaction.postedDate,
    })
    .from(financialTransaction)
    .where(
      and(eq(financialTransaction.id, id), notDeleted(financialTransaction)),
    )
    .limit(1);
  if (!ft) return [];
  return q
    .select()
    .from(sourceOrderObservation)
    .where(
      relatedObservationsWhere(id, {
        amountMinor: ft.amount,
        date: ft.transactionDate ?? ft.postedDate,
      }),
    )
    .orderBy(
      sql`${fundedPurchase(id)} DESC NULLS LAST`,
      sourceOrderObservation.createdAt,
      sourceOrderObservation.id,
    )
    .limit(CONVERGENCE_OBSERVATION_LIMIT);
}

/** Directly converges order and bank settlement evidence via `reconcilePurchaseOrder` (ADR 0036). */
export async function convergeFinancialEvidence(
  db: Database,
  input: FinancialConvergenceInput,
  actor: ActorContext,
) {
  const id = await resolveOrThrow(
    db,
    "financialTransaction",
    input.transactionId,
  );
  // The dispatcher has proved the delegated posting against its accepted order.
  // Reconsidering other orders would publish outside the current claim.
  if (!actor.agentId?.startsWith("pi:")) {
    const observations = await observationsRelatedTo(db, id);
    if (observations.length) {
      await settleOrderEvidence(db, observations, { actor });
    }
  }
  const match = (tx: Database) =>
    reconcilePurchaseOrder(
      tx,
      { kind: "transaction", transactionId: id },
      { actor },
    );
  const check = actor.agentId?.startsWith("pi:")
    ? piPublicationCheck()
    : undefined;
  if (actor.agentId?.startsWith("pi:") && actor.runId && !check)
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "The Run has no settlement proof.",
    );
  const outcome = check
    ? await withMoneyLock(db, async (tx) => {
        const result = await match(tx);
        await check(
          result.kind === "allocated_existing" && !result.settlementFoldId
            ? [result.transactionId, result.purchaseId]
            : [],
          [],
          tx,
        );
        return result;
      })
    : await match(db);
  const saved = await readSettlementBooking(db, id);
  const fallbackReason =
    outcome.kind === "conservation_mismatch"
      ? outcome.reason
      : outcome.kind === "ambiguous"
        ? "Multiple existing purchases match this bank charge; review the duplicate question."
        : "Waiting for accepted evidence";
  return financialConvergenceResult.parse(
    saved
      ? { status: "applied", ...saved }
      : {
          status: "review_required",
          reason: fallbackReason,
        },
  );
}
