import type { ActorContext } from "@cubby/schemas/context";
import {
  financialConvergenceResult,
  type FinancialConvergenceInput,
} from "@cubby/schemas/financial-booking";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { readSettlementBooking } from "~/server/domains/financial-transaction/repo/financial-transaction-allocations";
import { settleOrderEvidence } from "~/server/domains/purchase-import/repo/settle-order-evidence";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { reconcileNow } from "~/server/kernel/api";

/** Nudge the existing event owners; identity proof and conservation belong to them. */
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
    await settleOrderEvidence(db, observations);
  }
  const outcomes = await reconcileNow(
    db,
    [{ kind: "purchaseEvent", key: id }],
    { revive: actor },
  );
  const saved = await readSettlementBooking(db, id);
  return financialConvergenceResult.parse(
    saved
      ? { status: "applied", ...saved }
      : {
          status: "review_required",
          reason:
            outcomes
              .flatMap((row) => row.error ?? row.gaps.map((gap) => gap.input))
              .join("; ") || "Waiting for accepted evidence",
        },
  );
}
