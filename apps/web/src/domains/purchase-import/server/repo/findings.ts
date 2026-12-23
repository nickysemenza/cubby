import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  reviewImportEvidenceInput,
  reviewImportEvidenceOut,
  type ReviewImportEvidenceInput,
  storedImportFix,
} from "@cubby/schemas/purchase-import";
import { and, eq } from "drizzle-orm";

import { answerImportReview } from "~/domains/run/server/repo/import-review-gaps";
import { importReviewHistory as runFinding } from "~/domains/run/server/repo/import-review-read";
import {
  findingHasExpired,
  importReviewColumns,
  importReviewStatus,
} from "~/domains/run/server/repo/import-review-read";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { ledgerParty } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

import { commitSourceOrderReconciliation } from "./reconciliation";
import { refreshPurchaseReviews } from "./reconciliation-publication";
import { lockFindingSettlement } from "./reconciliation-state";
import {
  loadSourceReconciliationState,
  historicalDiscrepancyFingerprint,
} from "./reconciliation-state";

/** Owner eligibility stays stable without blocking another Product writer's Finding FK. */
async function assertFindingOwner(
  tx: DrizzleTransaction,
  actor: ActorContext,
  ownerId: typeof ledgerParty.$inferSelect.id,
) {
  const [owner] = await tx
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, ownerId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .for("share");
  if (!owner) throw new Error("Import finding owner changed for this member.");
}

export async function reviewImportEvidence(
  db: Database,
  rawInput: ReviewImportEvidenceInput,
  actor: ActorContext,
) {
  const input = reviewImportEvidenceInput.parse(rawInput);
  return withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    await lockFindingSettlement(tx, input.id, actor);
    const [finding] = await tx
      .select({
        id: importReviewColumns.id,
        status: importReviewColumns.status,
        storedStatus: runFinding.status,
        expiresAt: importReviewColumns.expiresAt,
        proposedFix: importReviewColumns.proposedFix,
        runId: importReviewColumns.runId,
        ledgerPartyId: importReviewColumns.ledgerPartyId,
        entityKind: importReviewColumns.entityKind,
        entityId: importReviewColumns.entityId,
      })
      .from(runFinding)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, runFinding.ledgerPartyId),
          eq(ledgerParty.userId, actor.userId),
          notDeleted(ledgerParty),
        ),
      )
      .where(eq(runFinding.id, input.id))
      .limit(1);
    if (!finding) throw new Error("Import finding not found for this member.");
    await assertFindingOwner(tx, actor, finding.ledgerPartyId);
    const historical = storedImportFix.parse(finding.proposedFix);
    if (input.action === "dismiss" && historical?.retainedPreparation) {
      const basis = historical.retainedPreparation.evidenceFingerprint;
      if (basis !== input.reviewedFingerprint)
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "Review the current order lines before keeping the recorded Expenses.",
        );
      if (finding.storedStatus === "rejected")
        return reviewImportEvidenceOut.parse({
          id: finding.id,
          status: finding.status,
        });
      const state = await loadSourceReconciliationState(
        tx,
        historical,
        parseEntityId("ledgerParty", finding.ledgerPartyId),
        undefined,
        undefined,
        actor,
      );
      if ((await historicalDiscrepancyFingerprint(state)) !== basis)
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "The recorded Expenses or source evidence changed.",
        );
    }
    if (finding.status !== importReviewStatus.enum.open) {
      const fix = storedImportFix.parse(finding.proposedFix);
      if (
        finding.status === importReviewStatus.enum.applied &&
        input.action === "apply" &&
        fix?.review &&
        (!input.reviewedFingerprint ||
          input.reviewedFingerprint === fix.reviewedFingerprint)
      )
        return reviewImportEvidenceOut.parse({
          id: finding.id,
          status: finding.status,
        });
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_STALE",
        "This import finding has already been resolved.",
      );
    }
    if (input.action === "apply") {
      if (findingHasExpired(finding.expiresAt))
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "This import finding has expired. Review fresh source evidence before applying a fix.",
        );
      const fix = storedImportFix.parse(finding.proposedFix);
      if (!fix) throw new Error("This import finding has no applicable fix.");
      if (
        finding.entityKind !== "purchase" ||
        finding.entityId !== fix.purchaseId
      )
        throw new Error(
          "The proposed fix no longer targets the finding's original record.",
        );
      if (actor.runId || actor.agentId?.startsWith("pi:"))
        throw new Error(
          "Replacing recorded order lines requires a household member.",
        );
      await commitSourceOrderReconciliation(
        tx,
        fix,
        actor,
        parseEntityId("ledgerParty", finding.ledgerPartyId),
        input,
      );
    }
    const applied = input.action === "apply";
    await answerImportReview(tx, finding.id, {
      verdict: applied ? "correct" : "dismissed",
      intent: applied ? "apply" : "history",
      actorUserId: actor.userId,
      ...(actor.runId && { authority: "automatic" as const }),
      status: applied ? "applied" : "rejected",
    });
    if (historical?.retainedPreparation) {
      await refreshPurchaseReviews(
        tx,
        finding.ledgerPartyId,
        finding.entityId,
        actor,
      );
    }
    return reviewImportEvidenceOut.parse({
      id: finding.id,
      status: applied
        ? importReviewStatus.enum.applied
        : importReviewStatus.enum.dismissed,
    });
  });
}
