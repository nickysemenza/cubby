import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  type CommitAcceptedSourceOrderReconciliationInput,
  proposedImportFix,
  storedImportFix,
} from "@cubby/schemas/purchase-import";
import { and, eq, or, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  importSourceClaim,
  importSourceOrder,
  ledgerParty,
} from "~/server/db/schema";
import { ImportSourceUnavailable } from "~/server/domains/purchase-import/repo/import-scope";
import { importedLineMatchesExpense } from "~/server/domains/purchase-money/policy/import-lines";
import { lockPartySettlement } from "~/server/domains/purchase-money/repo/settlement-lock";
import {
  answerImportReview,
  publishImportReview,
  reviseImportReview,
} from "~/server/domains/run/repo/import-review-gaps";
import {
  importReviewHistory as runFinding,
  presentedReviewStatus,
} from "~/server/domains/run/repo/import-review-read";
import { enterWriteTransaction } from "~/server/kernel/gate";

import {
  HistoricalOriginalUnavailable,
  readHistoricalPreparation,
} from "./reconciliation-original-review";
import {
  historicalDiscrepancyFingerprint,
  loadSourceReconciliationState,
} from "./reconciliation-state";

type ReviewPreparation = NonNullable<
  CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"]
>;

export async function publishHistoricalDiscrepancy(
  db: Database,
  sourceOrderId: string,
  preparation: ReviewPreparation,
  actor: ActorContext,
) {
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    const authority = await lockHistoricalSettlement(tx, sourceOrderId, actor);
    if (!authority) return null;
    await refreshPurchaseReviews(tx, authority.id, authority.purchaseId, actor);
    return filePreparation(tx, sourceOrderId, preparation, actor);
  });
}

export async function lockHistoricalSettlement(
  tx: DrizzleTransaction,
  sourceOrderId: string,
  actor: ActorContext,
) {
  const [authority] = await tx
    .select({ id: ledgerParty.id, purchaseId: importSourceOrder.purchaseId })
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
  if (!authority) return null;
  await lockPartySettlement(tx, authority.id);
  return authority;
}

async function filePreparation(
  tx: DrizzleTransaction,
  sourceOrderId: string,
  preparation: ReviewPreparation,
  actor: ActorContext,
) {
  const original = await readHistoricalPreparation(
    tx,
    sourceOrderId,
    preparation,
    actor,
  );
  const owner = parseEntityId(
    "ledgerParty",
    original.family.root.ledgerPartyId,
  );
  const fix = {
    kind: "reconcile_source_order" as const,
    purchaseId: original.target.id,
    source: original.source,
    orderKey: original.association.orderKey,
    acceptedChecksum: original.association.checksum,
    proposedExtraction: original.extraction,
    retainedPreparation: {
      ...preparation,
      sourceOrderId,
      evidenceFingerprint: original.order.evidenceFingerprint,
    },
    reviewedFingerprint: original.order.evidenceFingerprint,
  };
  const state = await loadSourceReconciliationState(
    tx,
    fix,
    owner,
    undefined,
    false,
    actor,
  );
  const available = state.expenses.filter(
    (row) => row.lineBasis === "item_line" && row.economicRole === "vendor",
  );
  const missing = original.extraction.candidate.lines.some((line) => {
    const index = available.findIndex((row) =>
      importedLineMatchesExpense(
        {
          title: row.name,
          amount: row.cost,
          lineKind: row.lineKind,
          productQuantity: row.productQuantity,
        },
        line,
        "USD",
      ),
    );
    if (index < 0) return true;
    available.splice(index, 1);
    return false;
  });
  if (!missing) return null;
  const fingerprint = await historicalDiscrepancyFingerprint(state);
  fix.retainedPreparation.evidenceFingerprint = fingerprint;
  fix.reviewedFingerprint = fingerprint;
  const finding = await publishImportReview(tx, {
    runId: original.order.runId,
    ledgerPartyId: owner,
    entityKind: "purchase",
    entityId: original.target.id,
    kind: "source_financial_changed",
    summary: "Review printed order lines against the recorded Expenses.",
    evidenceFingerprint: fingerprint,
    proposedFix: proposedImportFix.parse(fix),
  });
  if (finding.open && !finding.created) {
    const [row] = await tx
      .select({ fix: runFinding.proposedFix })
      .from(runFinding)
      .where(eq(runFinding.id, finding.id));
    const stored = storedImportFix.parse(row?.fix);
    if (
      stored?.kind === "reconcile_source_order" &&
      stored.retainedPreparation
    ) {
      const references = [
        stored.retainedPreparation,
        ...(stored.otherPreparations ?? []),
      ];
      if (
        !references.some(
          (ref) =>
            ref.sourceOrderId === sourceOrderId &&
            ref.run === preparation.run &&
            ref.stableOrderId === preparation.stableOrderId,
        )
      )
        await reviseImportReview(tx, finding.id, {
          proposedFix: {
            ...stored,
            otherPreparations: [
              ...(stored.otherPreparations ?? []),
              {
                sourceOrderId,
                run: preparation.run,
                stableOrderId: preparation.stableOrderId,
              },
            ],
          },
        });
    }
  }
  return {
    purchaseId: parseShortcodeFor("purchase", original.target.shortcode),
    alreadyApplied: !finding.open,
    findingId: finding.id,
  };
}

/** Re-evaluate each distinct retained source for this Purchase under the owner's settlement lock. */
export async function refreshPurchaseReviews(
  tx: DrizzleTransaction,
  owner: typeof ledgerParty.$inferSelect.id,
  purchaseId: string | null,
  actor: ActorContext,
) {
  if (!purchaseId) return;
  const rows = await tx
    .select({
      id: runFinding.id,
      fix: runFinding.proposedFix,
      status: runFinding.status,
    })
    .from(runFinding)
    .where(
      and(
        eq(runFinding.ledgerPartyId, owner),
        eq(runFinding.entityKind, "purchase"),
        eq(runFinding.entityId, purchaseId),
        or(
          eq(presentedReviewStatus(runFinding), "open"),
          eq(runFinding.status, "rejected"),
        ),
        sql`${runFinding.proposedFix}->'retainedPreparation' IS NOT NULL`,
      ),
    )
    .orderBy(runFinding.id);
  for (const row of rows) {
    const fix = storedImportFix.parse(row.fix);
    if (fix?.kind !== "reconcile_source_order" || !fix.retainedPreparation)
      continue;
    let currentSource = false;
    for (const ref of [
      fix.retainedPreparation,
      ...(fix.otherPreparations ?? []),
    ]) {
      try {
        const current = await filePreparation(
          tx,
          ref.sourceOrderId,
          ref,
          actor,
        );
        if (!current) continue;
        if (current.findingId !== row.id || currentSource) continue;
        currentSource = true;
        if (ref !== fix.retainedPreparation && row.status === "pending") {
          const original = await readHistoricalPreparation(
            tx,
            ref.sourceOrderId,
            ref,
            actor,
          );
          await reviseImportReview(tx, row.id, {
            proposedFix: {
              ...fix,
              source: original.source,
              orderKey: original.association.orderKey,
              acceptedChecksum: original.association.checksum,
              proposedExtraction: original.extraction,
              retainedPreparation: {
                ...ref,
                evidenceFingerprint: fix.reviewedFingerprint,
              },
              otherPreparations: [
                fix.retainedPreparation,
                ...(fix.otherPreparations ?? []).filter(
                  (other) => other !== ref,
                ),
              ],
            },
          });
        }
      } catch (error) {
        if (
          !(
            error instanceof HistoricalOriginalUnavailable ||
            error instanceof ImportSourceUnavailable
          )
        )
          throw error;
      }
    }
    if (currentSource || row.status !== "pending") continue;
    await answerImportReview(tx, row.id, {
      verdict: "dismissed",
      intent: "history",
      actorUserId: null,
      authority: "automatic",
      status: "superseded",
    });
  }
}
