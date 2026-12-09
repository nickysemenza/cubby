import type { ActorContext } from "@cubby/schemas/context";
import {
  financialConvergenceResult,
  type FinancialConvergenceInput,
} from "@cubby/schemas/financial-booking";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { readSettlementBooking } from "~/server/domains/financial-transaction/repo/financial-transaction-allocations";
import { reconcilePurchaseOrder } from "~/server/domains/purchase-money/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/server/domains/purchase-money/repo/settle-order-evidence";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Directly converges order and bank settlement evidence via `reconcilePurchaseOrder` (ADR 0036). */
export async function convergeFinancialEvidence(
  db: Database,
  input: FinancialConvergenceInput,
  actor: ActorContext,
) {
  const q = repositoryQueries(db),
    id = await resolveOrThrow(db, "financialTransaction", input.transactionId);
  // The dispatcher has proved the delegated posting against its accepted order.
  // Reconsidering other orders would publish outside the current claim.
  if (!actor.agentId?.startsWith("pi:")) {
    const observations = await q.select().from(sourceOrderObservation);
    await settleOrderEvidence(db, observations, { actor });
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
