import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  type CommitAcceptedSourceOrderReconciliationInput,
  importSourceKind,
  proposedImportFix,
  storedImportFix,
} from "@cubby/schemas/purchase-import";
import { and, eq, or, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  importSourceOrder,
  importSourceClaim,
  runFinding,
  sourceOrderObservation,
} from "~/server/db/schema";
import { importedLineMatchesExpense } from "~/server/domains/purchase-import/policy/import-lines";
import { ImportSourceUnavailable } from "~/server/domains/purchase-import/repo/import-scope";
import {
  reconciliationFingerprint,
  sourceObservationOwnsPurchase,
} from "~/server/domains/purchase-import/repo/reconciliation-observations";
import {
  lockImportSourceClaimFamily,
  readImportSourceClaimFamily,
  readSourceFamilyOrder,
} from "~/server/domains/purchase-import/repo/source-claim-family";
import {
  publishRunFinding,
  updateRunFinding,
  resolveRunFindingRow,
  runFindingStatusSql,
} from "~/server/domains/run/repo/run-finding";
import { enterWriteTransaction } from "~/server/kernel/gate";

import {
  HistoricalOriginalUnavailable,
  readHistoricalPreparation,
} from "./reconciliation-original-review";
import {
  historicalDiscrepancyFingerprint,
  loadSourceReconciliationState,
  lockFindingSettlement,
} from "./reconciliation-state";
import { lockPartySettlement } from "./settlement-lock";

/** A held capture enters the existing member financial review without accepting its money. */
export async function publishSourceOrderReconciliation(
  db: Database,
  input: { observationId: string; purchaseId: string; runId: RunId },
  actor: ActorContext,
) {
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
    const [owned] = await tx
      .select({ observation: sourceOrderObservation })
      .from(sourceOrderObservation)
      .innerJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, sourceOrderObservation.ledgerPartyId),
          eq(ledgerParty.userId, actor.userId),
          notDeleted(ledgerParty),
        ),
      )
      .where(eq(sourceOrderObservation.id, input.observationId));
    const observation = owned?.observation;
    const purchaseId = parseEntityId("purchase", input.purchaseId);
    if (
      !observation?.ledgerPartyId ||
      !(await sourceObservationOwnsPurchase(tx, observation, purchaseId))
    )
      throw new Error(
        "The held source no longer belongs to this member and Purchase",
      );
    const source = {
      kind: importSourceKind.parse(observation.sourceKind),
      externalKey: observation.sourceExternalKey,
      checksum: observation.checksum,
    };
    const identity = {
      ledgerPartyId: observation.ledgerPartyId,
      kind: source.kind,
      externalKey: source.externalKey,
    };
    const family =
      (await readImportSourceClaimFamily(tx, identity, {
        lock: "update",
        writable: true,
      })) ??
      (await lockImportSourceClaimFamily(tx, {
        ...identity,
        checksum: observation.checksum,
        firstRunId: observation.runId ?? input.runId,
        lastRunId: input.runId,
        vendorAccountId: null,
      }));
    const accepted = await readSourceFamilyOrder(
      tx,
      family,
      observation.orderKey,
      "update",
    );
    if (accepted && accepted.association.purchaseId !== purchaseId)
      throw new Error(
        "The source review changed its accepted Purchase identity",
      );
    const evidenceFingerprint = await reconciliationFingerprint({
      source,
      orderKey: observation.orderKey,
      observationId: observation.id,
      purchaseId,
    });
    return publishRunFinding(tx, {
      runId: input.runId,
      ledgerPartyId: observation.ledgerPartyId,
      entityKind: "purchase",
      entityId: purchaseId,
      kind: "source_financial_changed",
      summary: "Review source evidence against recorded spending.",
      evidenceFingerprint,
      proposedFix: proposedImportFix.parse({
        kind: "reconcile_source_order",
        purchaseId,
        source,
        orderKey: observation.orderKey,
        acceptedChecksum: accepted?.association.checksum ?? null,
        proposedExtraction: observation.extraction,
        observationId: observation.id,
        reviewedFingerprint: evidenceFingerprint,
      }),
    });
  });
}

export async function publishHistoricalDiscrepancy(
  db: Database,
  sourceOrderId: string,
  preparation: NonNullable<
    CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"]
  >,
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

type ReviewPreparation = NonNullable<
  CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"]
>;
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
  const finding = await publishRunFinding(tx, {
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
        await updateRunFinding(tx, finding.id, {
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
  let open = finding.open;
  if (!open) {
    const restored = await tx
      .update(runFinding)
      .set({
        status: "pending",
        active: true,
        autoApplied: false,
        runId: original.order.runId,
        proposedFix: proposedImportFix.parse(fix),
      })
      .where(
        and(
          eq(runFinding.id, finding.id),
          eq(runFinding.status, "superseded"),
          eq(runFinding.autoApplied, true),
        ),
      )
      .returning({ id: runFinding.id });
    open = restored.length > 0;
  }
  return {
    purchaseId: parseShortcodeFor("purchase", original.target.shortcode),
    alreadyApplied: !open,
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
        or(eq(runFindingStatusSql, "open"), eq(runFinding.status, "rejected")),
        sql`${runFinding.proposedFix}->'retainedPreparation' IS NOT NULL`,
      ),
    )
    .orderBy(runFinding.id)
    .for("update");
  for (const row of rows) {
    const fix = storedImportFix.parse(row.fix);
    if (fix?.kind !== "reconcile_source_order" || !fix.retainedPreparation)
      continue;
    let survivor: string | null = null;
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
        survivor = current.findingId;
        if (current.findingId !== row.id || currentSource) continue;
        currentSource = true;
        if (ref !== fix.retainedPreparation && row.status === "pending") {
          const original = await readHistoricalPreparation(
            tx,
            ref.sourceOrderId,
            ref,
            actor,
          );
          await updateRunFinding(tx, row.id, {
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
    await resolveRunFindingRow(tx, row.id, {
      verdict: "dismissed",
      intent: "history",
      actorUserId: null,
      authority: "automatic",
      status: "superseded",
      metadata: {
        reason: "retained order review refreshed",
        findingId: survivor,
      },
    });
  }
}

export async function refreshHistoricalFinding(
  db: Database,
  id: string,
  actor: ActorContext,
) {
  return withTransaction(db, async (tx) => {
    await lockFindingSettlement(tx, id, actor);
    const [row] = await tx
      .select({
        owner: runFinding.ledgerPartyId,
        purchase: runFinding.entityId,
        fix: runFinding.proposedFix,
      })
      .from(runFinding)
      .where(eq(runFinding.id, id));
    const fix = storedImportFix.parse(row?.fix);
    if (
      !row ||
      fix?.kind !== "reconcile_source_order" ||
      !fix.retainedPreparation
    )
      throw new Error("Historical order review unavailable.");
    await refreshPurchaseReviews(tx, row.owner, row.purchase, actor);
    return { refreshed: true };
  });
}
