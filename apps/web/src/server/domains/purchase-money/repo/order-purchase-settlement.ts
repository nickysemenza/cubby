import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { decisionChannel } from "@cubby/schemas/kernel/stage";
import {
  commitPurchaseImportOut,
  importOperationStatusOut,
} from "@cubby/schemas/purchase-import";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { evidenceBinding } from "~/server/db/kernel-schema";
import {
  auditLog,
  expense,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { snapForeignPurchasesFxAfterCommit } from "~/server/domains/fx/repo/fx-snap";
import { verifyDeletedPurchaseReimport } from "~/server/domains/purchase-money/repo/deleted-purchase-reimport";
import {
  orderEventKey,
  orderPaymentKeys,
} from "~/server/domains/purchase-money/repo/order-evidence";
import { orderSettlementRoutes } from "~/server/domains/purchase-money/repo/order-identity";
import { PAYMENT_REVIEW_QUESTIONS } from "~/server/domains/purchase-money/repo/payment-match";
import { settleOrderEvidence } from "~/server/domains/purchase-money/repo/settle-order-evidence";
import { planFallbackExpenses } from "~/server/domains/purchase-money/repo/writer-plan";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { decide } from "~/server/kernel/api";
import { isDriftGap, type DecisionInput } from "~/server/kernel/declare";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

type Observation = typeof sourceOrderObservation.$inferSelect;

export async function commitOrderEvidence(
  database: Database,
  actor: ActorContext,
  input: {
    observations: Observation[];
    decisions: DecisionInput[];
    acceptedReplayObservations: Set<string>;
    reimportProofs: Parameters<typeof verifyDeletedPurchaseReimport>[1];
    applyDefaultTrade: boolean;
  },
) {
  const {
    observations,
    decisions,
    acceptedReplayObservations,
    reimportProofs,
    applyDefaultTrade,
  } = input;
  const previousChoices = decisions.length
    ? await getDb(database).execute<{
        subject: string;
        field: string;
        kind: string;
        value: unknown;
      }>(sql`SELECT DISTINCT ON (subject,slot) subject,field,kind,value FROM "Decision"
    WHERE channel=${decisionChannel.enum.assignment} AND subject=ANY(${textArrayParam([...new Set(decisions.map((row) => row.subject))])})
    ORDER BY subject,slot,at DESC,id DESC`)
    : { rows: [] };
  const changedSubjects = new Set(
    decisions
      .filter(
        (choice) =>
          !previousChoices.rows.some(
            (held) =>
              held.subject === choice.subject &&
              held.field === choice.field &&
              held.kind === choice.kind &&
              canonicalJson(jsonSnapshot.parse(held.value)) ===
                canonicalJson(jsonSnapshot.parse(choice.value)),
          ),
      )
      .map((row) => row.subject),
  );
  const retainedFacts = new Set(
    (
      await getDb(database)
        .select({ id: sourceOrderObservation.id })
        .from(sourceOrderObservation)
        .where(
          and(
            inArray(
              sourceOrderObservation.id,
              observations.map((row) => row.id),
            ),
            sql`${sourceOrderObservation.createdAt} < transaction_timestamp()`,
          ),
        )
    ).map((row) => row.id),
  );
  // A successful command receipt proves acceptance independently of a
  // later held proposal. Ambiguous preparation handles prove nothing.
  const acceptedCaptures = await getDb(database).execute<{
    id: string;
  }>(sql`
    SELECT DISTINCT observation.id FROM "SourceOrderObservation" observation
    JOIN "ImportPreparedOrder" prepared ON prepared."runId"=observation."runId"
      AND prepared."vendorId"=observation."vendorId"
      AND prepared."sourceKind"=observation."sourceKind"
      AND prepared."sourceExternalKey"=observation."sourceExternalKey"
      AND prepared."sourceChecksum"=observation.checksum
      AND prepared.extraction=observation.extraction
      AND prepared."primaryDocumentImageId" IS NOT DISTINCT FROM observation."primaryDocumentImageId"
      AND prepared."screenshotImageId" IS NOT DISTINCT FROM observation."screenshotImageId"
    JOIN "RunOperation" operation ON operation."runId"=prepared."runId"
      AND operation.kind='commit_purchase_import' AND operation.state=${sqlEnumConstant(importOperationStatusOut.shape.state, importOperationStatusOut.shape.state.enum.completed)}
      AND operation."completedAt">=prepared."createdAt"
    CROSS JOIN LATERAL jsonb_array_elements(operation.result->'items') item
    WHERE observation.id=ANY(${textArrayParam(observations.map((row) => row.id))}::uuid[])
      AND item->>'stableOrderId'=prepared."stableOrderId"
      AND item->>'outcome' IN (${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.created)},${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.updated)},${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.replayed)})
      AND NOT EXISTS (SELECT 1 FROM "ImportPreparedOrder" other
        WHERE other."runId"=prepared."runId" AND other."stableOrderId"=prepared."stableOrderId"
          AND other.id<>prepared.id)`);
  for (const row of acceptedCaptures.rows)
    acceptedReplayObservations.add(row.id);
  await decide(database, actor, decisions);
  const { result: outcomes, auditIds } = await withAuditReceipts(() =>
    settleOrderEvidence(database, observations, { actor }),
  );
  await verifyDeletedPurchaseReimport(database, reimportProofs);
  const settledPurchaseIds = [
    ...new Set(
      outcomes.flatMap((row) =>
        row.purchaseId ? [parseEntityId("purchase", row.purchaseId)] : [],
      ),
    ),
  ];
  if (applyDefaultTrade && settledPurchaseIds.length > 0) {
    const createdExpenses = await getDb(database)
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          inArray(expense.purchaseId, settledPurchaseIds),
          notDeleted(expense),
          sql`${expense.createdAt} >= transaction_timestamp()`,
        ),
      );
    if (createdExpenses.length)
      await updatePurchaseEventWhere(
        database,
        "expense",
        { trade: "other" },
        planFallbackExpenses(createdExpenses.map((row) => row.id)).where,
      );
  }
  // A foreign order's USD figures follow its money from the moment it books.
  if (settledPurchaseIds.length > 0) {
    const foreignOrders = await getDb(database)
      .selectDistinct({ id: purchase.id })
      .from(purchase)
      .where(
        and(
          inArray(purchase.id, settledPurchaseIds),
          isNotNull(purchase.sourceCurrency),
          notDeleted(purchase),
        ),
      );
    await snapForeignPurchasesFxAfterCommit(
      database,
      foreignOrders.map((row) => row.id),
    );
  }
  return {
    outcomes,
    auditIds,
    retainedFacts,
    changedSubjects,
    acceptedReplayObservations,
  };
}

/** Report the settled owner, receipt outcome and unresolved inputs for each original. */
export async function readOrderSettlement(
  database: Database,
  input: {
    observations: Observation[];
    orders: readonly { observationId: string; stableOrderId: string }[];
    accepted: readonly { observationId: string; purchaseId: string | null }[];
    settlement: Awaited<ReturnType<typeof commitOrderEvidence>>;
    includeAgentGaps: boolean;
  },
) {
  const { observations, orders, accepted, includeAgentGaps } = input;
  const {
    outcomes,
    auditIds,
    retainedFacts,
    changedSubjects,
    acceptedReplayObservations,
  } = input.settlement;
  const bindings = await getDb(database)
    .select()
    .from(evidenceBinding)
    .where(
      and(
        eq(evidenceBinding.factKind, "orderObservation"),
        inArray(
          evidenceBinding.factId,
          observations.map((row) => row.id),
        ),
      ),
    );
  const routes = orderSettlementRoutes(observations, bindings);
  const observationPurchaseId = new Map<string, string>();
  for (const outcome of outcomes) {
    if (outcome.purchaseId) {
      observationPurchaseId.set(outcome.observationId, outcome.purchaseId);
    }
  }
  if (observations.length > 0) {
    const freshObs = await getDb(database)
      .select({
        id: sourceOrderObservation.id,
        purchaseId: sourceOrderObservation.purchaseId,
      })
      .from(sourceOrderObservation)
      .where(
        inArray(
          sourceOrderObservation.id,
          observations.map((row) => row.id),
        ),
      );
    for (const row of freshObs) {
      if (row.purchaseId) observationPurchaseId.set(row.id, row.purchaseId);
    }
  }
  const purchaseIdsToLoad = [
    ...new Set(
      [...observationPurchaseId.values()].map((pid) =>
        parseEntityId("purchase", pid),
      ),
    ),
  ];
  const purchaseRows =
    purchaseIdsToLoad.length > 0
      ? await getDb(database)
          .select({
            id: purchase.id,
            shortcode: purchase.shortcode,
            createdThisCommit: sql<boolean>`${purchase.createdAt} >= transaction_timestamp()`,
          })
          .from(purchase)
          .where(
            and(inArray(purchase.id, purchaseIdsToLoad), notDeleted(purchase)),
          )
      : [];
  const purchaseRowById = new Map(purchaseRows.map((p) => [p.id, p]));
  const purchases = observations.flatMap((obs) => {
    const pid = observationPurchaseId.get(obs.id);
    if (!pid) return [];
    const row = purchaseRowById.get(parseEntityId("purchase", pid));
    if (!row) return [];
    const scopeKey = routes.get(obs.id) ?? orderEventKey(obs);
    return [{ scopeKey, ...row }];
  });
  const bookedPurchases = new Set(
    auditIds.length &&
      outcomes.some((row) =>
        row.gaps.some(
          (gap) => gap.kind === "decision" || gap.kind === "unsupported",
        ),
      )
      ? (
          await getDb(database)
            .selectDistinct({ id: expense.purchaseId })
            .from(auditLog)
            .innerJoin(
              expense,
              and(eq(auditLog.entityId, expense.id), notDeleted(expense)),
            )
            .where(
              and(
                inArray(auditLog.id, auditIds),
                eq(auditLog.entityKind, "expense"),
                eq(auditLog.action, "create"),
              ),
            )
        ).map(({ id }) => id)
      : [],
  );
  const sourceReviews = new Set<string>();
  const items = orders.map((prepared) => {
    const observation = observations.find(
      (row) => row.id === prepared.observationId,
    )!;
    const key = routes.get(observation.id) ?? orderEventKey(observation);
    const saved = purchases.find((row) => row.scopeKey === key);
    const relatedScopes = new Set([
      key,
      orderEventKey(observation),
      ...orderPaymentKeys(observation),
    ]);
    const relatedOutcomes = outcomes.filter((row) =>
      relatedScopes.has(row.scope.key),
    );
    const gaps = [
      ...new Map(
        relatedOutcomes
          .flatMap((row) => row.gaps)
          .map((gap) => [`${gap.kind}:${gap.input}`, gap] as const),
      ).values(),
    ];
    // A disagreement whose question an agent owns (equal totals, only
    // the line mapping open) still needs the source-order review; its
    // Drift's own approval gap is not that question.
    const disagrees = relatedOutcomes.some(
      (row) => !!row.disagreements?.length,
    );
    const decisionGaps = gaps.filter(
      (gap) =>
        (gap.kind === "decision" || gap.kind === "unsupported") &&
        !(disagrees && isDriftGap(gap)),
    );
    const needsDecision =
      decisionGaps.length > 0 ||
      disagrees ||
      relatedOutcomes.some(
        (row) => row.status === "failed" || row.status === "conflict",
      );
    // Choosing among bank charges can wait after the order books its
    // Expenses. Ownership disputes still block source acceptance.
    const bookedWithReview =
      saved &&
      needsDecision &&
      bookedPurchases.has(saved.id) &&
      accepted.some(
        (row) =>
          row.observationId === observation.id && row.purchaseId === saved.id,
      ) &&
      !disagrees &&
      relatedOutcomes.every(
        (row) =>
          row.status !== "failed" &&
          row.status !== "conflict" &&
          row.gaps.every(
            (gap) =>
              (gap.kind !== "decision" && gap.kind !== "unsupported") ||
              (row.scope.key.startsWith("payment:") &&
                row.scope.key !== key &&
                row.scope.key !== orderEventKey(observation) &&
                gap.kind === "decision" &&
                gap.input.startsWith(PAYMENT_REVIEW_QUESTIONS.chargeChoice)),
          ),
      );
    const acceptedReplay =
      !!saved &&
      retainedFacts.has(observation.id) &&
      acceptedReplayObservations.has(observation.id) &&
      !changedSubjects.has(`purchaseEvent:${orderEventKey(observation)}`) &&
      !changedSubjects.has(orderEventKey(observation)) &&
      !outcomes.some(
        (row) =>
          row.scope.key === key &&
          (row.status === "failed" || row.status === "conflict"),
      );
    if (
      !acceptedReplay &&
      !bookedWithReview &&
      (decisionGaps.some(
        (gap) => gap.kind === "decision" && !gap.actions.length,
      ) ||
        (disagrees && !decisionGaps.length))
    )
      sourceReviews.add(observation.id);
    // Count these PurchaseEvent gaps on the receipt without filing more work.
    const gapCount =
      includeAgentGaps && !acceptedReplay && needsDecision
        ? new Set([
            ...decisionGaps.map((gap) => gap.input),
            ...(decisionGaps.length
              ? []
              : relatedOutcomes.flatMap((row) => row.disagreements ?? [])),
            ...relatedOutcomes.flatMap((row) =>
              row.status === "failed" || row.status === "conflict"
                ? [
                    scrubErrorMessage(
                      row.error ?? "The order could not be reconciled.",
                    ),
                  ]
                : [],
            ),
          ]).size
        : 0;
    return {
      stableOrderId: prepared.stableOrderId,
      outcome: acceptedReplay
        ? "replayed"
        : saved && (!needsDecision || bookedWithReview)
          ? saved.createdThisCommit
            ? "created"
            : retainedFacts.has(observation.id) &&
                !changedSubjects.has(
                  `purchaseEvent:${orderEventKey(observation)}`,
                ) &&
                !changedSubjects.has(orderEventKey(observation))
              ? "replayed"
              : "updated"
          : "conflict",
      purchaseId: saved?.shortcode ?? null,
      findingCount: gapCount,
    };
  });
  return { purchases, items, sourceReviews };
}
