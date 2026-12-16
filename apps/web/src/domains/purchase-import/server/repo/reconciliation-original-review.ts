import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  importExtractionOutcome,
  importSourceIdentity,
  type CommitAcceptedSourceOrderReconciliationInput,
} from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";

import { assertReviewedPreparationOriginal } from "~/domains/purchase-import/server/repo/import-scope";
import {
  type LiveSourceOrder,
  readImportSourceClaimFamily,
  readOwnedSourceOrder,
  readSourceFamilyOrder,
} from "~/domains/purchase-money/server/repo/source-claim-family";
import { sourceObservationIdentityMatches } from "~/domains/purchase-money/server/repo/source-observation-identity";
import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { importPreparedOrder, purchase } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { recordSourceOrderObservation } from "./reconciliation-observations";

export class HistoricalOriginalUnavailable extends Error {}

type Review = NonNullable<
  CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"]
>;
type Family = NonNullable<
  Awaited<ReturnType<typeof readImportSourceClaimFamily>>
>;

/** A preview uses ordinary reads; writers acquire locks after the settlement gate. */
export function reconciliationRows<T>(
  query: PromiseLike<T> & { for(mode: "share" | "update"): PromiseLike<T> },
  lock: "share" | "update" | undefined,
): Promise<T> {
  return Promise.resolve(lock ? query.for(lock) : query);
}

async function readReviewedPreparation(
  tx: DrizzleTransaction,
  review: Review,
  lock = true,
) {
  const runId = await resolveOrThrow(tx, "run", review.run);
  const [order] = await reconciliationRows(
    tx
      .select()
      .from(importPreparedOrder)
      .where(
        and(
          eq(importPreparedOrder.runId, runId),
          eq(importPreparedOrder.stableOrderId, review.stableOrderId),
        ),
      ),
    lock ? "share" : undefined,
  );
  if (!order)
    throw new HistoricalOriginalUnavailable(
      "Reviewed preparation is unavailable.",
    );
  return order;
}

/** Current member review creates new provenance; the unknown historical
 * originalOrder is never filled from today's Expenses or this preparation. */
async function readReviewedOriginalEvidence(
  tx: DrizzleTransaction,
  association: LiveSourceOrder,
  family: Family,
  review: Review,
  actor: ActorContext,
  lock = true,
) {
  const order = await readReviewedPreparation(tx, review, lock);
  const [target] = await reconciliationRows(
    tx
      .select()
      .from(purchase)
      .where(
        and(eq(purchase.id, association.purchaseId), notDeleted(purchase)),
      ),
    lock ? "update" : undefined,
  );
  if (
    !order ||
    !target ||
    order.targetPurchaseId !== target.id ||
    !order.vendorId ||
    !(await sourceObservationIdentityMatches(
      tx,
      "vendor",
      order.vendorId,
      target.vendorId,
    )) ||
    order.sourceKind !== family.root.kind ||
    order.sourceExternalKey !== family.root.externalKey ||
    order.sourceChecksum !== association.checksum ||
    order.evidenceChecksum !== order.sourceChecksum
  )
    throw new HistoricalOriginalUnavailable(
      "Reviewed preparation must name this Purchase and its unchanged canonical original.",
    );
  const original = await assertReviewedPreparationOriginal(
    databaseForTransaction(tx),
    order,
    actor,
    parseEntityId("ledgerParty", family.root.ledgerPartyId),
    lock,
  );
  const extraction = importExtractionOutcome.parse(order.extraction);
  if (
    extraction.status !== "ready" ||
    !extraction.candidate ||
    extraction.candidate.orderId !== target.orderId
  )
    throw new HistoricalOriginalUnavailable(
      "Reviewed original must establish the existing order identity.",
    );
  return {
    target,
    order,
    originalContent: original.content,
    extraction,
    source: importSourceIdentity.parse({
      kind: order.sourceKind,
      externalKey: order.sourceExternalKey,
      checksum: order.sourceChecksum,
    }),
  };
}

export async function recordReviewedOriginal(
  tx: DrizzleTransaction,
  association: LiveSourceOrder,
  family: Family,
  review: Review,
  actor: ActorContext,
) {
  const { target, order, extraction, source } =
    await readReviewedOriginalEvidence(tx, association, family, review, actor);
  if (source.externalKey !== family.root.externalKey)
    throw new HistoricalOriginalUnavailable(
      "The reviewed original must have its canonical source identity before publication.",
    );
  return recordSourceOrderObservation(
    tx,
    {
      sourceClaimId: association.sourceClaimId,
      orderKey: association.orderKey,
      purchaseId: target.id,
    },
    {
      runId: order.runId,
      vendorId: target.vendorId,
      source,
      extraction,
      primaryDocumentImageId: order.primaryDocumentImageId,
      screenshotImageId: order.screenshotImageId,
    },
  );
}

/** Review against the owned live association. */
export async function readHistoricalPreparation(
  tx: DrizzleTransaction,
  sourceOrderId: string,
  review: Review,
  actor: ActorContext,
  lock = true,
) {
  const row = await readOwnedSourceOrder(tx, sourceOrderId, actor.userId);
  if (!row)
    throw new HistoricalOriginalUnavailable(
      "Historical source association unavailable.",
    );
  const family = await readImportSourceClaimFamily(tx, row.claim, {
    lock: lock ? "update" : undefined,
  });
  const owned =
    family &&
    (await readSourceFamilyOrder(
      tx,
      family,
      row.association.orderKey,
      lock ? "update" : undefined,
    ));
  if (
    !family ||
    owned?.association.id !== sourceOrderId ||
    owned.association.acceptedObservationId
  )
    throw new HistoricalOriginalUnavailable(
      "The historical source association changed.",
    );
  const evidence = await readReviewedOriginalEvidence(
    tx,
    owned.association,
    family,
    review,
    actor,
    lock,
  );
  const candidate = evidence.extraction.candidate;
  if (
    !candidate.orderId ||
    candidate.currency !== "USD" ||
    candidate.printedGrandTotal === null ||
    evidence.target.statedTotal !== moneyToMinor(candidate.printedGrandTotal)
  )
    throw new HistoricalOriginalUnavailable(
      "Historical review requires the same printed order ID and USD total as the recorded Purchase.",
    );
  return { ...evidence, family, association: owned.association };
}
