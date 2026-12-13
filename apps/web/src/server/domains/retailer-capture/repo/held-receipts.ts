import type { ActorContext } from "@cubby/schemas/context";
import {
  importExtractionOutcome,
  isBrowserReviewHeld,
  type ImportExtractionOutcome,
} from "@cubby/schemas/purchase-import";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { settleOrderEvidence } from "~/server/domains/purchase-money/repo/settle-order-evidence";

import type { CaptureMember } from "./grants";

/**
 * The extraction a member's release leaves: the Browser Companion hold is
 * dropped, and an order held only by it reads as ready again. Any arithmetic
 * reason (unpriced lines, a foreign currency) stays and books as it would
 * for any other capture.
 */
function releasedExtraction(
  extraction: ImportExtractionOutcome,
): ImportExtractionOutcome {
  const { browserReviewHold: _released, ...rest } = extraction;
  return importExtractionOutcome.parse(
    rest.status === "needs_review" && rest.reason === "browser_review_hold"
      ? { status: "ready", candidate: rest.candidate }
      : rest,
  );
}

/**
 * Release one of the member's held Browser Companion receipts, then settle it
 * like any other capture. The only path by which a held receipt books money:
 * reconcile, bank convergence and enrichment all skip it until then. False
 * when the observation is not the member's or is not held.
 */
export async function releaseHeldReceipt(
  db: Database,
  actor: ActorContext,
  member: CaptureMember,
  observationId: string,
): Promise<
  { released: false } | { released: true; purchaseId: string | null }
> {
  const released = await withMoneyLock(db, async (tx) => {
    const q = repositoryQueries(tx);
    const [row] = await q
      .select()
      .from(sourceOrderObservation)
      .where(
        and(
          eq(sourceOrderObservation.id, observationId),
          eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        ),
      )
      .for("update");
    if (!row || !isBrowserReviewHeld(row.extraction)) return null;
    const extraction = releasedExtraction(row.extraction);
    const [updated] = await q
      .update(sourceOrderObservation)
      .set({ extraction })
      .where(eq(sourceOrderObservation.id, row.id))
      .returning();
    return updated!;
  });
  if (!released) return { released: false };
  const [outcome] = await settleOrderEvidence(db, [released], { actor });
  return { released: true, purchaseId: outcome?.purchaseId ?? null };
}
