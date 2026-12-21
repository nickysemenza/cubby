import type {
  BrowserOrderStage,
  BrowserOrderStatus,
  BrowserRecommendedAction,
} from "@cubby/schemas/browser-companion";
import {
  dataCheckAssessed,
  dataCheckEssential,
  dataCheckKind,
  dataCheckWeight,
  dataChecksByEntity,
  qualityCompleteness,
  type QualityTerm,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { expenseLineBasisSchema } from "@cubby/schemas/expense-line-kind";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { importExtractionReviewReason } from "@cubby/schemas/purchase-import";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  calculateFinancialReconciliation,
  settleableExpenseTotal,
  settleableUnpricedExpenseCount,
} from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import { loadPurchaseFinancialAggregates } from "~/domains/purchase/server/repo/purchase-financial-aggregates";
import type { Database } from "~/server/db";
import { outer } from "~/server/db/helpers/related";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  purchase,
  qualitySnapshot,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { productHasDisplayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { isWaitingQualityReason } from "~/server/generic/data-quality/repo/exception-reasons";
import {
  loadExceptionsBatch,
  qualityExceptionKey,
} from "~/server/generic/data-quality/repo/stored";

import type { CaptureMember } from "./grants";
import { captureProductExpectedSql } from "./product-link-policy";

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
  /** Unwaived gaps from raw stored checks (excludes parked waiting waivers). */
  repairableGapCount: number;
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
  "paperwork_mismatch",
  "cancellation_integrity",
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
  waitingChecks?: ReadonlySet<string>;
  postedMatch?: boolean;
  unlinkedItemCount?: number;
  missingCoverCount?: number;
  hasHeldEvidence?: boolean;
}): PurchaseState {
  const purchaseChecks = dataChecksByEntity.purchase.options;
  const effectiveEntries =
    input.checks === null
      ? []
      : purchaseChecks.flatMap((check) => {
          const raw = input.checks?.[check];
          if (raw === undefined) return [];
          const state =
            raw === entityQualityCheckState.enum.waived &&
            input.waitingChecks?.has(check)
              ? entityQualityCheckState.enum.gap
              : raw;
          return [[check, state] as const];
        });
  const gaps = effectiveEntries
    .filter(([, state]) => state === entityQualityCheckState.enum.gap)
    .map(([check]) => check)
    .sort();
  const repairableGapCount =
    input.checks === null
      ? 0
      : purchaseChecks.filter(
          (check) => input.checks?.[check] === entityQualityCheckState.enum.gap,
        ).length;
  const terms: QualityTerm[] = effectiveEntries.map(([check, state]) => ({
    assessed: dataCheckAssessed[check],
    defect: dataCheckKind[check] === "defect",
    weight: dataCheckWeight[check],
    essential: dataCheckEssential[check],
    state:
      state === entityQualityCheckState.enum.pass
        ? "satisfied"
        : state === entityQualityCheckState.enum.gap
          ? "gap"
          : state === entityQualityCheckState.enum.waived
            ? "excepted"
            : "not_applicable",
  }));
  const score = input.checks === null ? null : qualityCompleteness(terms).score;
  const completenessScore = score === null ? null : score / 100;
  const settled =
    input.postedMatch === true &&
    input.checks?.settlement_reference === "pass" &&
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
    repairableGapCount,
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
  member?: CaptureMember,
): Promise<Map<string, PurchaseState>> {
  const ids = [...new Set(purchaseIds)];
  if (!ids.length) return new Map();
  const q = repositoryQueries(db);
  const brandedIds = ids.map((id) => parseEntityId("purchase", id));
  const [lines, snapshots, exceptionsByKey, extractions, held, payments] =
    await Promise.all([
      q
        .select({
          purchaseId: expense.purchaseId,
          lineKind: expense.lineKind,
          productExpected: captureProductExpectedSql(),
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
          total: member
            ? settleableExpenseTotal(outer(purchase.id))
            : sql<number>`0`,
          unpriced: member
            ? settleableUnpricedExpenseCount(outer(purchase.id))
            : sql<number>`0`,
        })
        .from(qualitySnapshot)
        .innerJoin(
          purchase,
          and(
            eq(purchase.id, qualitySnapshot.entityId),
            isNull(purchase.deletedAt),
          ),
        )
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
      loadExceptionsBatch(db, [{ kind: "purchase", ids }]),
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
      // History discovery only needs itemization. Never infer a payment
      // from missing checks or from a partial view of a split tender.
      member
        ? loadPurchaseFinancialAggregates(db, brandedIds, {
            tenderOwner: member.ledgerPartyId,
          })
        : undefined,
    ]);
  const linesById = new Map<string, (typeof lines)[number][]>();
  for (const line of lines) {
    const id = line.purchaseId as string;
    linesById.set(id, [...(linesById.get(id) ?? []), line]);
  }
  const heldIds = new Set(held.map((row) => row.purchaseId as string));
  const checksById = new Map(snapshots.map((row) => [row.entityId, row]));
  const extractionById = new Map(
    extractions.map((row) => [row.purchaseId as string, row.status]),
  );
  return new Map(
    brandedIds.map((id) => {
      const snapshot = checksById.get(id);
      const payment = payments?.get(id);
      const postedMatch =
        !!snapshot &&
        !!payment &&
        payment.postedTransactionCount > 0 &&
        calculateFinancialReconciliation({
          ...payment,
          settleableExpenseTotal: Number(snapshot.total),
          settleableUnpricedExpenseCount: Number(snapshot.unpriced),
        }).status === "match";
      const purchaseLines = linesById.get(id) ?? [];
      const itemization = itemizationOf(purchaseLines);
      const uncovered = new Set(
        purchaseLines
          .filter((line) => line.productId && line.covered === false)
          .map((line) => line.productId as string),
      );
      const waitingChecks = new Set(
        (exceptionsByKey.get(qualityExceptionKey("purchase", id)) ?? [])
          .filter(
            (e) => e.waitCurrent && isWaitingQualityReason(e.reason, e.check),
          )
          .map((e) => e.check),
      );
      return [
        id,
        purchaseStateOf({
          itemized: itemization.itemized,
          latestExtraction: extractionById.get(id) ?? null,
          checks:
            (snapshot?.checks as Record<string, string> | undefined) ?? null,
          waitingChecks,
          postedMatch,
          unlinkedItemCount: itemization.unlinkedItemCount,
          missingCoverCount: uncovered.size,
          hasHeldEvidence: heldIds.has(id),
        }),
      ];
    }),
  );
}
