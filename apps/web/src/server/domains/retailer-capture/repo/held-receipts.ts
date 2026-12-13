import type { ActorContext } from "@cubby/schemas/context";
import {
  importExtractionOutcome,
  importExtractionReviewReason,
  isBrowserReviewHeld,
  withoutBrowserReviewHold,
} from "@cubby/schemas/purchase-import";
import { and, eq, inArray, or, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { releaseHeldCaptureDecisions } from "~/server/domains/purchase-import/repo/capture-decisions";
import { settleOrderEvidence } from "~/server/domains/purchase-money/repo/settle-order-evidence";

import type { CaptureMember } from "./grants";

/**
 * The member's unreleased held observation of this receipt at this Vendor,
 * by its clip key or its order key, or null. A re-clip of a held receipt
 * waits for the member's release however its gates read now: only
 * {@link releaseHeldReceipt} lifts a hold.
 */
export async function findUnreleasedHold(
  db: Database,
  member: CaptureMember,
  receipt: {
    vendorId: string;
    externalKey: string;
    alternateExternalKeys?: readonly string[];
    orderKey: string;
  },
): Promise<string | null> {
  const extraction = sourceOrderObservation.extraction;
  const externalKeys = [
    ...new Set([receipt.externalKey, ...(receipt.alternateExternalKeys ?? [])]),
  ];
  const [row] = await repositoryQueries(db)
    .select({ id: sourceOrderObservation.id })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        eq(sourceOrderObservation.vendorId, receipt.vendorId as never),
        or(
          inArray(sourceOrderObservation.sourceExternalKey, externalKeys),
          eq(sourceOrderObservation.orderKey, receipt.orderKey),
        ),
        sql`((${extraction} ? 'browserReviewHold')
          OR coalesce(${extraction}->>'reason', '') = ${importExtractionReviewReason.enum.browser_review_hold})`,
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * Release one of the member's held Browser Companion receipts, then settle it
 * like any other capture. The only path by which a held receipt books money:
 * reconcile, bank convergence and enrichment all skip it until then. The
 * release drops the hold (an order held only by it reads as ready again; any
 * arithmetic reason stays) and records the decisions, its VendorAccount
 * among them, the capture parked while held. False when the observation is
 * not the member's or is not held.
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
    const extraction = importExtractionOutcome.parse(
      withoutBrowserReviewHold(row.extraction),
    );
    const [updated] = await q
      .update(sourceOrderObservation)
      .set({ extraction })
      .where(eq(sourceOrderObservation.id, row.id))
      .returning();
    await releaseHeldCaptureDecisions(tx, actor, updated!);
    return updated!;
  });
  if (!released) return { released: false };
  const [outcome] = await settleOrderEvidence(db, [released], { actor });
  return { released: true, purchaseId: outcome?.purchaseId ?? null };
}
