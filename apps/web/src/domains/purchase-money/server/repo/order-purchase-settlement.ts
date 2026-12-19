import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  commitPurchaseImportOut,
  importOperationStatusOut,
} from "@cubby/schemas/purchase-import";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { snapForeignPurchasesFxAfterCommit } from "~/domains/fx/server/repo/fx-snap";
import { isForeignCurrency } from "~/domains/purchase-money/server/policy/order-match";
import { verifyDeletedPurchaseReimport } from "~/domains/purchase-money/server/repo/deleted-purchase-reimport";
import {
  orderEventKey,
  orderPaymentKeys,
} from "~/domains/purchase-money/server/repo/order-evidence";
import { PAYMENT_REVIEW_QUESTIONS } from "~/domains/purchase-money/server/repo/payment-match";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { planFallbackExpenses } from "~/domains/purchase-money/server/repo/writer-plan";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  expense,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

type Observation = typeof sourceOrderObservation.$inferSelect;

export type OrderCommitDecision = {
  channel: "assignment" | "identity" | "rejection" | "veto";
  kind: "set" | "none" | "release" | "same" | "distinct" | "reject" | "veto";
  subject: string;
  field?: string;
  value?: typeof decision.$inferInsert.value;
};

export async function commitOrderEvidence(
  database: Database,
  actor: ActorContext,
  input: {
    observations: Observation[];
    decisions: OrderCommitDecision[];
    acceptedReplayObservations: Set<string>;
    reimportProofs: Parameters<typeof verifyDeletedPurchaseReimport>[1];
    explicitReceiptObservationIds: readonly string[];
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
  const observationIds = observations.map((row) => row.id);
  const [previousChoices, retainedFactRows] = await Promise.all([
    decisions.length
      ? getDb(database).execute<{
          subject: string;
          field: string;
          kind: string;
          value: unknown;
        }>(sql`SELECT DISTINCT ON (subject,slot) subject,field,kind,value FROM "Decision"
    WHERE channel=${"assignment"} AND subject=ANY(${textArrayParam([...new Set(decisions.map((row) => row.subject))])})
    ORDER BY subject,slot,at DESC,id DESC`)
      : Promise.resolve({ rows: [] }),
    observationIds.length
      ? getDb(database)
          .select({ id: sourceOrderObservation.id })
          .from(sourceOrderObservation)
          .where(
            and(
              inArray(sourceOrderObservation.id, observationIds),
              sql`${sourceOrderObservation.createdAt} < transaction_timestamp()`,
            ),
          )
      : Promise.resolve([]),
  ]);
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
  const retainedFacts = new Set(retainedFactRows.map((row) => row.id));
  const retainedToCheck = [...retainedFacts].filter(
    (id) => !acceptedReplayObservations.has(id),
  );
  if (retainedToCheck.length > 0) {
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
      WHERE observation.id=ANY(${textArrayParam(retainedToCheck)}::uuid[])
        AND item->>'stableOrderId'=prepared."stableOrderId"
        AND item->>'outcome' IN (${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.created)},${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.updated)},${sqlEnumConstant(commitPurchaseImportOut.shape.items.element.shape.outcome, commitPurchaseImportOut.shape.items.element.shape.outcome.enum.replayed)})
        AND NOT EXISTS (SELECT 1 FROM "ImportPreparedOrder" other
          WHERE other."runId"=prepared."runId" AND other."stableOrderId"=prepared."stableOrderId"
            AND other.id<>prepared.id)`);
    for (const row of acceptedCaptures.rows)
      acceptedReplayObservations.add(row.id);
  }

  const actorKind =
    actor.channel === "system"
      ? ("system" as const)
      : actor.agentId
        ? ("agent" as const)
        : ("member" as const);
  const actorId = actor.agentId ?? actor.userId;
  if (decisions.length) {
    await getDb(database)
      .insert(decision)
      .values(
        decisions.map((item) => {
          if (item.channel === "identity" && item.field) {
            const [subject, other] = [item.subject, item.field].sort();
            return {
              channel: "identity" as const,
              kind: item.kind,
              subject: subject!,
              slot: other!,
              field: null,
              value: item.value ?? null,
              other: other!,
              actorKind,
              actorId,
            };
          }
          return {
            channel: item.channel,
            kind: item.kind,
            subject: item.subject,
            slot: item.channel === "rejection" ? "" : (item.field ?? ""),
            field: item.channel === "rejection" ? null : (item.field ?? null),
            value: item.value ?? null,
            other: null,
            actorKind,
            actorId,
          };
        }),
      );
  }

  const { result: outcomes, auditIds } = await withAuditReceipts(() =>
    settleOrderEvidence(database, observations, { actor }),
  );
  // The reconciler books one item Expense per accepted line, in line order.
  // Record that correspondence so accepted-line reads, merges and later
  // reviews follow each line to the Expense it booked.
  const lineRecords = outcomes.flatMap((outcome) => {
    const created =
      outcome.result.kind === "created_from_order" ||
      outcome.result.kind === "enriched_bank_purchase"
        ? outcome.result.createdExpenseIds
        : [];
    const observation = observations.find(
      (row) => row.id === outcome.observationId,
    );
    if (
      !observation ||
      !created.length ||
      created.length !== observation.extraction.candidate?.lines.length
    )
      return [];
    return created.map((expenseId, lineIndex) => {
      const field = `line-record:${
        observation.productBindings.find((row) => row.lineIndex === lineIndex)
          ?.stableLineId ?? lineIndex
      }`;
      return {
        channel: "assignment" as const,
        kind: "set" as const,
        subject: `purchaseEvent:${outcome.scope.key}`,
        slot: field,
        field,
        value: expenseId,
        other: null,
        actorKind,
        actorId,
      };
    });
  });
  const explicitReceiptObservations = new Set(
    input.explicitReceiptObservationIds,
  );
  const observationById = new Map(observations.map((row) => [row.id, row]));
  const capturedAccountInputs = outcomes.flatMap((row) =>
    row.status === "settled" &&
    row.purchaseId &&
    !explicitReceiptObservations.has(row.observationId)
      ? [{ observationId: row.observationId, purchaseId: row.purchaseId }]
      : [],
  );
  const settledPurchaseIds = [
    ...new Set(
      outcomes.flatMap((row) =>
        row.purchaseId ? [parseEntityId("purchase", row.purchaseId)] : [],
      ),
    ),
  ];
  const maybeForeignPurchaseIds = [
    ...new Set(
      outcomes.flatMap((row) => {
        if (!row.purchaseId) return [];
        const observation = observationById.get(row.observationId);
        if (
          row.result.kind === "created_from_order" &&
          observation &&
          !isForeignCurrency(observation.extraction.candidate?.currency)
        )
          return [];
        return [parseEntityId("purchase", row.purchaseId)];
      }),
    ),
  ];
  const [, capturedAccounts, createdExpenses, foreignOrders] =
    await Promise.all([
      lineRecords.length
        ? getDb(database).insert(decision).values(lineRecords)
        : Promise.resolve(),
      capturedAccountInputs.length > 0
        ? getDb(database).execute<{
            purchaseId: string;
            vendorAccountId: string;
          }>(sql`
            SELECT DISTINCT p.id AS "purchaseId", account.id AS "vendorAccountId"
            FROM jsonb_to_recordset(${JSON.stringify(capturedAccountInputs)}::jsonb) AS settled("observationId" uuid, "purchaseId" uuid)
            JOIN "SourceOrderObservation" observation ON observation.id = settled."observationId"
            JOIN "Purchase" p ON p.id = settled."purchaseId"
              AND p."vendorAccountId" IS NULL
              AND ${notDeleted("p")}
            JOIN "Run" capture ON capture.id = observation."runId"
              AND capture."vendorAccountId" IS NOT NULL
            JOIN "VendorAccount" account ON account.id = capture."vendorAccountId"
              AND account."vendorId" = p."vendorId"
              AND account."ledgerPartyId" = observation."ledgerPartyId"
              AND ${notDeleted("account")}`)
        : Promise.resolve({ rows: [] }),
      applyDefaultTrade && settledPurchaseIds.length > 0
        ? getDb(database)
            .select({ id: expense.id })
            .from(expense)
            .where(
              and(
                inArray(expense.purchaseId, settledPurchaseIds),
                notDeleted(expense),
                sql`${expense.createdAt} >= transaction_timestamp()`,
              ),
            )
        : Promise.resolve([]),
      maybeForeignPurchaseIds.length > 0
        ? getDb(database)
            .selectDistinct({ id: purchase.id })
            .from(purchase)
            .where(
              and(
                inArray(purchase.id, maybeForeignPurchaseIds),
                isNotNull(purchase.sourceCurrency),
                notDeleted(purchase),
              ),
            )
        : Promise.resolve([]),
    ]);
  for (const row of capturedAccounts.rows)
    await updatePurchaseEventWhere(
      database,
      "purchase",
      {
        vendorAccountId: parseEntityId("vendorAccount", row.vendorAccountId),
      },
      and(
        eq(purchase.id, parseEntityId("purchase", row.purchaseId)),
        sql`${purchase.vendorAccountId} IS NULL`,
      ),
      actor,
    );
  if (reimportProofs.length > 0)
    await verifyDeletedPurchaseReimport(database, reimportProofs);
  if (createdExpenses.length)
    await updatePurchaseEventWhere(
      database,
      "expense",
      { trade: "other" },
      planFallbackExpenses(createdExpenses.map((row) => row.id)).where,
    );
  if (foreignOrders.length > 0) {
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
  const observationPurchaseId = new Map<string, string>();
  for (const outcome of outcomes) {
    if (outcome.purchaseId) {
      observationPurchaseId.set(outcome.observationId, outcome.purchaseId);
    }
  }
  const missingObservationIds = observations
    .filter((row) => !observationPurchaseId.has(row.id))
    .map((row) => row.id);
  if (missingObservationIds.length > 0) {
    const freshObs = await getDb(database)
      .select({
        id: sourceOrderObservation.id,
        purchaseId: sourceOrderObservation.purchaseId,
      })
      .from(sourceOrderObservation)
      .where(inArray(sourceOrderObservation.id, missingObservationIds));
    for (const row of freshObs) {
      if (row.purchaseId && !observationPurchaseId.has(row.id)) {
        observationPurchaseId.set(row.id, row.purchaseId);
      }
    }
  }
  const purchaseIdsToLoad = [
    ...new Set(
      [...observationPurchaseId.values()].map((pid) =>
        parseEntityId("purchase", pid),
      ),
    ),
  ];
  const needsBookedPurchases =
    auditIds.length > 0 &&
    outcomes.some((row) =>
      row.gaps.some(
        (gap) => gap.kind === "decision" || gap.kind === "unsupported",
      ),
    );
  const [purchaseRows, bookedPurchaseRows] = await Promise.all([
    purchaseIdsToLoad.length > 0
      ? getDb(database)
          .select({
            id: purchase.id,
            shortcode: purchase.shortcode,
            createdThisCommit: sql<boolean>`${purchase.createdAt} >= transaction_timestamp()`,
          })
          .from(purchase)
          .where(
            and(inArray(purchase.id, purchaseIdsToLoad), notDeleted(purchase)),
          )
      : Promise.resolve([]),
    needsBookedPurchases
      ? getDb(database)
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
      : Promise.resolve([]),
  ]);
  const purchaseRowById = new Map(purchaseRows.map((p) => [p.id, p]));
  const purchases = observations.flatMap((obs) => {
    const pid = observationPurchaseId.get(obs.id);
    if (!pid) return [];
    const row = purchaseRowById.get(parseEntityId("purchase", pid));
    if (!row) return [];
    return [{ scopeKey: orderEventKey(obs), ...row }];
  });
  const bookedPurchases = new Set(bookedPurchaseRows.map(({ id }) => id));
  const sourceReviews = new Set<string>();
  const items = orders.map((prepared) => {
    const observation = observations.find(
      (row) => row.id === prepared.observationId,
    )!;
    const key = orderEventKey(observation);
    const saved = purchases.find((row) => row.scopeKey === key);
    const relatedScopes = new Set([key, ...orderPaymentKeys(observation)]);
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
    const disagrees = relatedOutcomes.some(
      (row) => !!row.disagreements?.length,
    );
    const decisionGaps = gaps.filter(
      (gap) => gap.kind === "decision" || gap.kind === "unsupported",
    );
    const needsDecision =
      decisionGaps.length > 0 ||
      disagrees ||
      relatedOutcomes.some(
        (row) => row.status === "failed" || row.status === "conflict",
      );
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
                gap.kind === "decision" &&
                gap.input.startsWith(PAYMENT_REVIEW_QUESTIONS.chargeChoice)),
          ),
      );
    const acceptedReplay =
      !!saved &&
      retainedFacts.has(observation.id) &&
      acceptedReplayObservations.has(observation.id) &&
      !changedSubjects.has(`purchaseEvent:${key}`) &&
      !changedSubjects.has(key) &&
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
    const gapCount =
      includeAgentGaps && !acceptedReplay && needsDecision
        ? new Set([
            ...decisionGaps.map((gap) => gap.input),
            ...(decisionGaps.length
              ? []
              : relatedOutcomes.flatMap((row) => row.disagreements ?? [])),
            ...relatedOutcomes.flatMap((row) =>
              row.status === "failed" || row.status === "conflict"
                ? [row.error ?? "The order could not be reconciled."]
                : [],
            ),
          ]).size
        : 0;
    const waitingForEvidence =
      !saved &&
      !needsDecision &&
      relatedOutcomes.some(
        (row) =>
          row.status === "waiting" &&
          row.gaps.some((gap) => gap.kind === "evidence"),
      );
    // A payment or sibling observation may share the scope. Only the
    // original order's own conservation check proves this discrepancy.
    const own = relatedOutcomes.find(
      (row) =>
        row.observationId === observation.id &&
        row.scope.kind === "purchaseEvent" &&
        row.status === "failed",
    )?.result;
    const totalMismatch =
      !saved &&
      own?.kind === "conservation_mismatch" &&
      (own.reason === "extracted_lines_sum_mismatch" ||
        own.reason === "lines_sum_differs_from_order_total") &&
      own.expectedMinor !== null &&
      own.actualMinor !== null &&
      own.expectedMinor !== own.actualMinor
        ? {
            printedMinor: own.expectedMinor.toString(),
            linesMinor: own.actualMinor.toString(),
          }
        : null;
    return {
      stableOrderId: prepared.stableOrderId,
      outcome: acceptedReplay
        ? "replayed"
        : saved && (!needsDecision || bookedWithReview)
          ? saved.createdThisCommit
            ? "created"
            : retainedFacts.has(observation.id) &&
                !changedSubjects.has(`purchaseEvent:${key}`) &&
                !changedSubjects.has(key)
              ? "replayed"
              : "updated"
          : waitingForEvidence
            ? "waiting"
            : "conflict",
      purchaseId: saved?.shortcode ?? null,
      ...(totalMismatch ? { totalMismatch } : {}),
      findingCount: gapCount,
    };
  });
  return { purchases, items, sourceReviews };
}
