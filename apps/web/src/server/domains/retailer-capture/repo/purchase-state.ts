import type { BrowserOrderStage } from "@cubby/schemas/browser-companion";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  qualitySnapshot,
  sourceOrderObservation,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

export type PurchaseState = {
  stage: BrowserOrderStage;
  completenessScore: number | null;
  openGapCount: number;
  openGaps: string[];
  itemized: boolean;
};

const SETTLEMENT_CHECKS = new Set([
  "settlement_reference",
  "settlement_mismatch",
  "settlement_party_conflict",
  "settlement_tender_conflict",
]);

/** Pure stage and score from a Purchase's stored facts. */
export function purchaseStateOf(input: {
  itemized: boolean;
  latestExtraction: string | null;
  checks: Record<string, string> | null;
}): PurchaseState {
  const entries = Object.entries(input.checks ?? {});
  const gaps = entries
    .filter(([, state]) => state === entityQualityCheckState.enum.gap)
    .map(([check]) => check)
    .sort();
  const scored = entries.filter(
    ([, state]) => state !== entityQualityCheckState.enum.not_applicable,
  ).length;
  const completenessScore =
    input.checks === null || scored === 0
      ? null
      : Math.round(((scored - gaps.length) / scored) * 100) / 100;
  const settled =
    input.checks !== null &&
    input.itemized &&
    !gaps.some((check) => SETTLEMENT_CHECKS.has(check));
  const stage: BrowserOrderStage =
    input.latestExtraction === "needs_review" ||
    input.latestExtraction === "unreadable"
      ? "needs_review"
      : settled
        ? "settled"
        : input.itemized
          ? "itemized"
          : "captured";
  return {
    stage,
    completenessScore,
    openGapCount: gaps.length,
    openGaps: gaps,
    itemized: input.itemized,
  };
}

/** Live stage, quality score and open gaps for each Purchase. */
export async function readPurchaseStates(
  db: Database,
  purchaseIds: readonly string[],
): Promise<Map<string, PurchaseState>> {
  const ids = [...new Set(purchaseIds)];
  if (!ids.length) return new Map();
  const q = repositoryQueries(db);
  const brandedIds = ids.map((id) => parseEntityId("purchase", id));
  const [itemized, snapshots, extractions] = await Promise.all([
    q
      .selectDistinct({ purchaseId: expense.purchaseId })
      .from(expense)
      .where(
        and(
          inArray(expense.purchaseId, brandedIds),
          isNull(expense.deletedAt),
          eq(expense.lineBasis, expenseLineBasisSchema.enum.item_line),
        ),
      ),
    q
      .select({
        entityId: qualitySnapshot.entityId,
        checks: qualitySnapshot.checks,
      })
      .from(qualitySnapshot)
      .where(
        and(
          inArray(qualitySnapshot.entityId, ids),
          eq(qualitySnapshot.kind, "purchase"),
          eq(
            qualitySnapshot.rulesVersion,
            storedEntryFor("purchase").rulesVersion,
          ),
        ),
      ),
    q
      .selectDistinctOn([sourceOrderObservation.purchaseId], {
        purchaseId: sourceOrderObservation.purchaseId,
        status: sql<string>`${sourceOrderObservation.extraction}->>'status'`,
      })
      .from(sourceOrderObservation)
      .where(inArray(sourceOrderObservation.purchaseId, brandedIds))
      .orderBy(
        sourceOrderObservation.purchaseId,
        desc(sourceOrderObservation.createdAt),
      ),
  ]);
  const itemizedIds = new Set(itemized.map((row) => row.purchaseId as string));
  const checksById = new Map(
    snapshots.map((row) => [
      row.entityId,
      row.checks as Record<string, string>,
    ]),
  );
  const extractionById = new Map(
    extractions.map((row) => [row.purchaseId as string, row.status]),
  );
  return new Map(
    ids.map((id) => [
      id,
      purchaseStateOf({
        itemized: itemizedIds.has(id),
        latestExtraction: extractionById.get(id) ?? null,
        checks: checksById.get(id) ?? null,
      }),
    ]),
  );
}
