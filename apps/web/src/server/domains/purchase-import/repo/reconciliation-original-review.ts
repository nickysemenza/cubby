import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  importExtractionOutcome,
  importSourceIdentity,
  type CommitAcceptedSourceOrderReconciliationInput,
} from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/shared";
import { and, eq, inArray } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  importPreparedOrder,
  importSourceClaim,
  importSourceOrder,
  ledgerParty,
  purchase,
} from "~/server/db/schema";
import { readRetainedMail } from "~/server/domains/mail/repo/retained-mail";
import { assertReviewedPreparationOriginal } from "~/server/domains/purchase-import/repo/import-scope";
import {
  type LiveSourceOrder,
  lockImportSourceClaimFamily,
  readImportSourceClaimFamily,
  readSourceFamilyOrder,
} from "~/server/domains/purchase-import/repo/source-claim-family";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  recordSourceOrderObservation,
  sourceObservationIdentityMatches,
} from "./reconciliation-observations";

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

/** A historical per-order key can join a current mailbox identity only from
 * identical owned retained bodies and headers, never from today's ledger.
 * That exact-copy proof is what resolves a legacy original's
 * `legacy-source-identity-unresolved` marker, so this path must not apply the
 * pre-review source-identity gate to the historical copy. */
async function proveReviewedLegacyOriginal(
  tx: DrizzleTransaction,
  association: LiveSourceOrder,
  family: Family,
  review: Review,
  actor: ActorContext,
  lock = true,
): Promise<{ family: Family; reviewedLegacyChecksum?: string }> {
  const historicalClaim = family.members.find(
    (claim) => claim.id === association.sourceClaimId,
  );
  if (!historicalClaim) return { family };
  const legacy = /^gmail:([^:]+):order:(.+)$/u.exec(
    historicalClaim.externalKey,
  );
  if (
    !legacy ||
    family.root.kind !== "mail_message" ||
    association.acceptedObservationId
  )
    return { family };
  if (
    family.members.some(
      (claim) => claim.id !== family.root.id && claim.id !== historicalClaim.id,
    )
  )
    throw new HistoricalOriginalUnavailable(
      "Legacy source history requires separate ownership review.",
    );
  const order = await readReviewedPreparation(tx, review, lock);
  const source = /^gmail:([^:]+):([^:]+)$/u.exec(order.sourceExternalKey);
  if (
    !source ||
    source[1]!.startsWith("legacy") ||
    source[2] !== legacy[1] ||
    order.targetPurchaseId !== association.purchaseId ||
    association.checksum !== historicalClaim.checksum ||
    (family.root.id !== historicalClaim.id &&
      family.root.externalKey !== order.sourceExternalKey &&
      /^gmail:legacy:[^:]+:([^:]+)$/u.exec(family.root.externalKey)?.[1] !==
        legacy[1])
  )
    throw new HistoricalOriginalUnavailable(
      "Reviewed preparation must establish the same legacy original and Purchase.",
    );
  const ownerId = parseEntityId("ledgerParty", family.root.ledgerPartyId);
  const original = await assertReviewedPreparationOriginal(
    databaseForTransaction(tx),
    order,
    actor,
    ownerId,
    lock,
  );
  const copies = (
    await readRetainedMail(
      tx,
      { ledgerPartyIds: [ownerId], messageId: legacy[1] },
      lock ? "share" : undefined,
    )
  ).filter(
    (row) =>
      row.mailboxId.startsWith("legacy:") &&
      row.rawChecksum === association.checksum,
  );
  const [historical] = copies;
  if (
    copies.length !== 1 ||
    !historical ||
    !original.sender ||
    !original.receivedAt ||
    historical.sender !== original.sender ||
    historical.subject !== original.subject ||
    historical.receivedAt?.getTime() !== original.receivedAt.getTime() ||
    historical.content.bodyText !== original.content.bodyText ||
    historical.content.bodyHtml !== original.content.bodyHtml
  )
    throw new HistoricalOriginalUnavailable(
      "Current and legacy retained originals must match exactly and unambiguously.",
    );
  const extraction = importExtractionOutcome.parse(order.extraction);
  if (
    extraction.status !== "ready" ||
    extraction.candidate.orderId !== legacy[2]
  )
    throw new HistoricalOriginalUnavailable(
      "The reviewed order must match the historical per-order source key.",
    );
  return { family, reviewedLegacyChecksum: order.sourceChecksum };
}

export async function canonicalizeReviewedLegacyOriginal(
  tx: DrizzleTransaction,
  association: LiveSourceOrder,
  family: Family,
  review: Review,
  actor: ActorContext,
) {
  const proof = await proveReviewedLegacyOriginal(
    tx,
    association,
    family,
    review,
    actor,
  );
  if (!proof.reviewedLegacyChecksum) return proof;
  const order = await readReviewedPreparation(tx, review);
  const ownerId = parseEntityId("ledgerParty", family.root.ledgerPartyId);
  const canonical = await lockImportSourceClaimFamily(tx, {
    ledgerPartyId: ownerId,
    kind: "mail_message",
    externalKey: order.sourceExternalKey,
    checksum: order.sourceChecksum,
    vendorAccountId: family.root.vendorAccountId,
    firstRunId: order.runId,
    lastRunId: order.runId,
  });
  const existing = await readSourceFamilyOrder(
    tx,
    canonical,
    association.orderKey,
    "update",
  );
  if (existing && existing.association.id !== association.id)
    throw new HistoricalOriginalUnavailable(
      "The canonical original already has an accepted order association.",
    );
  if (canonical.root.id !== family.root.id)
    await tx
      .update(importSourceClaim)
      .set({ canonicalClaimId: canonical.root.id })
      .where(
        inArray(
          importSourceClaim.id,
          family.members.map((claim) => claim.id),
        ),
      );
  const joined = await readImportSourceClaimFamily(tx, canonical.root, {
    lock: "update",
  });
  if (!joined)
    throw new HistoricalOriginalUnavailable(
      "Reviewed canonical source was not retained.",
    );
  return { family: joined, reviewedLegacyChecksum: order.sourceChecksum };
}

/** Current member review creates new provenance; the unknown historical
 * originalOrder is never filled from today's Expenses or this preparation. */
async function readReviewedOriginalEvidence(
  tx: DrizzleTransaction,
  association: LiveSourceOrder,
  family: NonNullable<Awaited<ReturnType<typeof readImportSourceClaimFamily>>>,
  review: NonNullable<
    CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"]
  >,
  actor: ActorContext,
  reviewedLegacyChecksum?: string,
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
    (!reviewedLegacyChecksum &&
      order.sourceExternalKey !== family.root.externalKey) ||
    order.sourceChecksum !== (reviewedLegacyChecksum ?? association.checksum) ||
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

async function previewReviewedOriginal(
  tx: DrizzleTransaction,
  association: LiveSourceOrder,
  family: Family,
  review: Review,
  actor: ActorContext,
  lock = true,
) {
  const proof = await proveReviewedLegacyOriginal(
    tx,
    association,
    family,
    review,
    actor,
    lock,
  );
  return readReviewedOriginalEvidence(
    tx,
    association,
    family,
    review,
    actor,
    proof.reviewedLegacyChecksum,
    lock,
  );
}

export async function recordReviewedOriginal(
  tx: DrizzleTransaction,
  association: LiveSourceOrder,
  family: Family,
  review: Review,
  actor: ActorContext,
  reviewedLegacyChecksum?: string,
) {
  const { target, order, extraction, source } =
    await readReviewedOriginalEvidence(
      tx,
      association,
      family,
      review,
      actor,
      reviewedLegacyChecksum,
    );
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

/** Review against the owned live association, including historical Gmail aliases. */
export async function readHistoricalPreparation(
  tx: DrizzleTransaction,
  sourceOrderId: string,
  review: Review,
  actor: ActorContext,
  lock = true,
) {
  const [row] = await tx
    .select({ association: importSourceOrder, claim: importSourceClaim })
    .from(importSourceOrder)
    .innerJoin(
      importSourceClaim,
      eq(importSourceClaim.id, importSourceOrder.sourceClaimId),
    )
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, importSourceClaim.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .where(eq(importSourceOrder.id, sourceOrderId));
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
  const evidence = await previewReviewedOriginal(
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
