import type { ActorContext } from "@cubby/schemas/context";
import {
  financialConvergenceResult,
  type FinancialConvergenceInput,
} from "@cubby/schemas/financial-booking";
import type { EntityId } from "@cubby/schemas/identifiers";
import { importExtractionReviewReason } from "@cubby/schemas/purchase-import";
import { and, eq, sql, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  sourceOrderObservation,
} from "~/server/db/schema";
import { readSettlementBooking } from "~/server/domains/financial-transaction/repo/financial-transaction-allocations";
import { reconcilePurchaseOrder } from "~/server/domains/purchase-money/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/server/domains/purchase-money/repo/settle-order-evidence";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Orders placed this far from the bank date can still settle the charge. */
const CONVERGENCE_ORDER_WINDOW_DAYS = 14;
/** Bounds one converge call; the household-wide sweep belongs to the drain. */
const CONVERGENCE_OBSERVATION_LIMIT = 50;

/**
 * Observations that could settle this transaction: those already bound to a
 * Purchase it funds, plus orders placed within the window whose printed grand
 * total equals the charge, never a held Browser Companion clip. Never the
 * whole household table (HTTP 503).
 */
export function relatedObservationsWhere(
  id: string,
  charge: { amountMinor: bigint; date: string | null },
): SQL {
  const extraction = sourceOrderObservation.extraction;
  const window = sql.raw(String(CONVERGENCE_ORDER_WINDOW_DAYS));
  const orderedAt = sql`CASE WHEN ${extraction}->'candidate'->>'orderedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
    THEN left(${extraction}->'candidate'->>'orderedAt', 10)::date END`;
  const fundedPurchase = sql`${sourceOrderObservation.purchaseId} IN (
    SELECT allocation."purchaseId" FROM "FinancialTransactionAllocation" allocation
    WHERE allocation."transactionId" = ${id} AND ${notDeleted("allocation")})`;
  const magnitude =
    charge.amountMinor < 0n ? -charge.amountMinor : charge.amountMinor;
  const nearbyOrder = charge.date
    ? sql` OR (${orderedAt} BETWEEN ${charge.date}::date - ${window} AND ${charge.date}::date + ${window}
      AND ${extraction}->'candidate'->>'printedGrandTotal' ~ '^-?[0-9]+(\\.[0-9]+)?$'
      AND round((${extraction}->'candidate'->>'printedGrandTotal')::numeric * 100) = ${magnitude.toString()}::numeric)`
    : sql``;
  // A held Browser Companion clip never settles a bank charge until a member
  // releases it, however exactly its total matches.
  const notHeld = sql`NOT (${extraction} ? 'browserReviewHold')
    AND coalesce(${extraction}->>'reason', '') <> ${importExtractionReviewReason.enum.browser_review_hold}`;
  return sql`((${fundedPurchase}${nearbyOrder}) AND ${notHeld})`;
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
    .orderBy(sourceOrderObservation.createdAt)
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
  const outcome = await reconcilePurchaseOrder(
    db,
    { kind: "transaction", transactionId: id },
    { actor },
  );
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
