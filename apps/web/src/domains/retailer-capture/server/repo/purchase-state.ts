import type {
  BrowserOrderStage,
  BrowserOrderStatus,
  BrowserRecommendedAction,
} from "@cubby/schemas/browser-companion";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { importExtractionReviewReason } from "@cubby/schemas/purchase-import";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { expenseProductExpectedSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  qualitySnapshot,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

/**
 * An observation still held for the member's review by the Browser
 * Companion: only the member's release lifts it.
 */
export const browserHoldSql = () => {
  const extraction = sourceOrderObservation.extraction;
  return sql<boolean>`((${extraction} ? 'browserReviewHold')
    OR coalesce(${extraction}->>'reason', '') = ${sqlEnumConstant(importExtractionReviewReason, importExtractionReviewReason.enum.browser_review_hold)})`;
};

export type PurchaseState = {
  stage: BrowserOrderStage;
  completenessScore: number | null;
  openGapCount: number;
  openGaps: string[];
  itemized: boolean;
  /** Lines missing a Product under the expense quality policy. */
  unlinkedItemCount: number;
  /** Distinct Products on the order with no displayable image. */
  missingCoverCount: number;
  /** An unreleased Browser Companion review hold on this Purchase. */
  hasHeldEvidence: boolean;
};

/** One live line-item Expense of a Purchase, as itemization reads it. */
type ItemLine = {
  productExpected: boolean;
  lineKind: string;
  productId: string | null;
};

const ITEM_KINDS = new Set(["principal", "unclassified"]);

/**
 * Whether a Purchase's lines itemize it: at least one principal (item) line,
 * or several item lines. No lines, or one unclassified line standing for the
 * whole total, is not itemized.
 */
function itemizationOf(lines: readonly ItemLine[]): {
  itemized: boolean;
  unlinkedItemCount: number;
} {
  const items = lines.filter((line) => ITEM_KINDS.has(line.lineKind));
  return {
    itemized:
      items.some((line) => line.lineKind === "principal") || items.length > 1,
    unlinkedItemCount: items.filter(
      (line) => line.productExpected && !line.productId,
    ).length,
  };
}

/** The shared order status for a known Purchase. */
export function orderStatusOf(state: PurchaseState): BrowserOrderStatus {
  if (state.hasHeldEvidence || state.stage === "needs_review") return "held";
  if (!state.itemized) return "unitemized";
  return state.unlinkedItemCount > 0 || state.missingCoverCount > 0
    ? "needs_enrichment"
    : "complete";
}

/** The popup's primary action for a known Purchase. */
export function recommendedActionOf(
  state: PurchaseState,
): BrowserRecommendedAction {
  switch (orderStatusOf(state)) {
    case "held":
      return "review";
    case "unitemized":
      return "itemize";
    case "needs_enrichment":
      return "enrich";
    default:
      return "view";
  }
}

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
  unlinkedItemCount?: number;
  missingCoverCount?: number;
  hasHeldEvidence?: boolean;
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
    unlinkedItemCount: input.unlinkedItemCount ?? 0,
    missingCoverCount: input.missingCoverCount ?? 0,
    hasHeldEvidence: input.hasHeldEvidence ?? false,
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
  const [lines, snapshots, extractions, held] = await Promise.all([
    q
      .select({
        purchaseId: expense.purchaseId,
        lineKind: expense.lineKind,
        productExpected: sql<boolean>`${expenseProductExpectedSql("Expense")}`,
        productId: expense.productId,
        covered: sql<
          boolean | null
        >`CASE WHEN ${expense.productId} IS NULL THEN NULL ELSE ${productHasDisplayableImageSql(sql.raw('"Expense"."productId"'))} END`,
      })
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
    q
      .selectDistinct({ purchaseId: sourceOrderObservation.purchaseId })
      .from(sourceOrderObservation)
      .where(
        and(
          inArray(sourceOrderObservation.purchaseId, brandedIds),
          browserHoldSql(),
        ),
      ),
  ]);
  const linesById = new Map<string, (typeof lines)[number][]>();
  for (const line of lines) {
    const id = line.purchaseId as string;
    linesById.set(id, [...(linesById.get(id) ?? []), line]);
  }
  const heldIds = new Set(held.map((row) => row.purchaseId as string));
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
    ids.map((id) => {
      const purchaseLines = linesById.get(id) ?? [];
      const itemization = itemizationOf(purchaseLines);
      const uncovered = new Set(
        purchaseLines
          .filter((line) => line.productId && line.covered === false)
          .map((line) => line.productId as string),
      );
      return [
        id,
        purchaseStateOf({
          itemized: itemization.itemized,
          latestExtraction: extractionById.get(id) ?? null,
          checks: checksById.get(id) ?? null,
          unlinkedItemCount: itemization.unlinkedItemCount,
          missingCoverCount: uncovered.size,
          hasHeldEvidence: heldIds.has(id),
        }),
      ];
    }),
  );
}
