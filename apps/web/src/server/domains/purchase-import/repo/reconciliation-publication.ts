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
} from "@cubby/schemas/purchase-import";
import { and, eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  runFinding,
  sourceOrderObservation,
} from "~/server/db/schema";
import { importedLineMatchesExpense } from "~/server/domains/purchase-import/policy/import-lines";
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
  resolveRunFindingRow,
  runFindingStatusSql,
} from "~/server/domains/run/repo/run-finding";
import { enterWriteTransaction } from "~/server/kernel/gate";

import { readHistoricalPreparation } from "./reconciliation-original-review";
import {
  historicalDiscrepancyFingerprint,
  loadSourceReconciliationState,
} from "./reconciliation-state";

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
    const superseded = await tx
      .select({ id: runFinding.id })
      .from(runFinding)
      .where(
        and(
          eq(runFinding.ledgerPartyId, owner),
          eq(runFinding.entityKind, "purchase"),
          eq(runFinding.entityId, original.target.id),
          eq(runFindingStatusSql, "open"),
          sql`${runFinding.proposedFix}#>>'{retainedPreparation,sourceOrderId}' = ${sourceOrderId}`,
          sql`${runFinding.evidenceFingerprint} <> ${fingerprint}`,
        ),
      )
      .for("update");
    for (const row of superseded)
      await resolveRunFindingRow(tx, row.id, {
        verdict: "dismissed",
        intent: "history",
        actorUserId: null,
        authority: "automatic",
        status: "superseded",
        metadata: { reason: "recorded order discrepancy changed" },
      });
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
    return {
      purchaseId: parseShortcodeFor("purchase", original.target.shortcode),
      alreadyApplied: false,
      findingId: finding.id,
    };
  });
}
