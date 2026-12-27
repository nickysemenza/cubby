import type { PurchaseId } from "@cubby/schemas/identifiers";
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";

import { requestOrderLineEnrichment } from "~/domains/purchase-import/server/repo/order-line-enrichment";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { ITEMIZATION_UNDONE } from "~/domains/purchase-money/server/repo/itemization-undo";
import { recordExplicitLumpReplacement } from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  BROWSER_REVIEW_HOLD,
  CANCELLED_ORDER_WITHOUT_PURCHASE,
  reconcilePurchaseOrder,
  type OrderReconcileGap,
  type OrderRelatedPaymentOutcome,
  type ReconcilePurchaseOrderOptions,
  type ReconcilePurchaseOrderResult,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import type { Database } from "~/server/db";
import { withMoneyLock } from "~/server/db/money-lock";
import type { sourceOrderObservation } from "~/server/db/schema";

type SettleOrderGap = OrderReconcileGap;

export type SettleOrderOutcome = {
  scope: { kind: "purchaseEvent"; key: string };
  observationId: string;
  purchaseId: string | null;
  status: "settled" | "waiting" | "failed" | "conflict";
  gaps: SettleOrderGap[];
  error?: string;
  disagreements?: string[];
  result: ReconcilePurchaseOrderResult;
};

function paymentOutcomesFor(
  order: typeof sourceOrderObservation.$inferSelect,
  result: ReconcilePurchaseOrderResult,
  paymentOutcomes: readonly OrderRelatedPaymentOutcome[] | undefined,
): SettleOrderOutcome[] {
  if (!paymentOutcomes?.length) return [];
  const purchaseId =
    "purchaseId" in result
      ? (result.purchaseId ?? order.purchaseId ?? null)
      : (order.purchaseId ?? null);
  return paymentOutcomes.map(({ paymentKey, gap }) => ({
    scope: { kind: "purchaseEvent" as const, key: paymentKey },
    observationId: order.id,
    purchaseId,
    status: "waiting" as const,
    gaps: [gap],
    result,
  }));
}

function outcomesFromResult(
  order: typeof sourceOrderObservation.$inferSelect,
  result: ReconcilePurchaseOrderResult,
): SettleOrderOutcome[] {
  const scope = { kind: "purchaseEvent" as const, key: orderEventKey(order) };
  let primary: SettleOrderOutcome;
  switch (result.kind) {
    case "conservation_mismatch":
      primary = {
        scope,
        observationId: order.id,
        purchaseId: result.purchaseId ?? order.purchaseId ?? null,
        status: "failed",
        gaps: [],
        error: result.reason,
        result,
      };
      break;
    case "conflict": {
      const gaps = result.gaps ?? [];
      const hasActionableDecisionGap = gaps.some(
        (gap) => gap.kind === "decision" && gap.actions.length > 0,
      );
      primary = {
        scope,
        observationId: order.id,
        purchaseId: result.purchaseId ?? order.purchaseId ?? null,
        status: hasActionableDecisionGap ? "waiting" : "conflict",
        gaps,
        error: hasActionableDecisionGap
          ? undefined
          : (gaps[0]?.input ?? result.reason),
        disagreements: result.disagreements,
        result,
      };
      break;
    }
    case "ambiguous":
      primary = {
        scope,
        observationId: order.id,
        purchaseId: order.purchaseId ?? null,
        status: "waiting",
        gaps: [
          {
            kind: "decision",
            input:
              "Multiple existing purchases match this order; review the duplicate question.",
            actor: "member",
            workClass: "member_hold",
            holdKind: "identity_ambiguity",
            cause: "purchaseOrder.ambiguous_match",
            roster: "candidates",
            since: new Date().toISOString(),
            until: null,
            actions: [],
            inputHash: null,
          },
        ],
        result,
      };
      break;
    case "created_from_order":
    case "enriched_bank_purchase":
    case "merged_duplicate":
    case "allocated_existing":
    case "created_from_transaction":
      primary = {
        scope,
        observationId: order.id,
        purchaseId: result.purchaseId,
        status: "settled",
        gaps: [],
        result,
      };
      break;
    case "noop":
      if (result.reason === ITEMIZATION_UNDONE) {
        primary = {
          scope,
          observationId: order.id,
          purchaseId: order.purchaseId ?? null,
          status: "waiting",
          gaps: [],
          error: ITEMIZATION_UNDONE,
          result,
        };
        break;
      }
      if (result.reason === CANCELLED_ORDER_WITHOUT_PURCHASE) {
        const orderId = order.extraction.candidate?.orderId?.trim() || null;
        primary = {
          scope,
          observationId: order.id,
          purchaseId: null,
          status: "waiting",
          gaps: [
            {
              kind: "evidence",
              input: orderId
                ? `Waiting for the Purchase for order ${orderId} before applying its cancellation or refund.`
                : "Waiting for the order's Purchase before applying its cancellation or refund.",
              actor: "system",
              workClass: "evidence_wait",
              holdKind: null,
              cause: "purchaseEvent.order.cancelled_order_without_purchase",
              roster: "missing_evidence",
              since: new Date().toISOString(),
              until: null,
              actions: [],
              inputHash: null,
            },
          ],
          result,
        };
        break;
      }
      primary = {
        scope,
        observationId: order.id,
        purchaseId: result.purchaseId ?? order.purchaseId ?? null,
        status: "settled",
        gaps: [],
        result,
      };
      break;
  }
  const related =
    "paymentOutcomes" in result
      ? paymentOutcomesFor(order, result, result.paymentOutcomes)
      : [];
  return [primary, ...related];
}

/** Outcomes whose line bindings are worth reading for Product enrichment. */
const ENRICHABLE_RESULTS = new Set<ReconcilePurchaseOrderResult["kind"]>([
  "created_from_order",
  "enriched_bank_purchase",
  "merged_duplicate",
  "allocated_existing",
  "created_from_transaction",
  "noop",
]);

/**
 * Directly reconciles each `SourceOrderObservation` via `reconcilePurchaseOrder`
 * under `withMoneyLock` (ADR 0036). Every caller (import commit, background
 * convergence, receipt intake, review and relink) records the order's
 * binding-safe Product enrichment requests in that same money transaction, so
 * a request exists exactly when its line binding does. Nothing is fetched
 * here, and a failed request cannot roll back the settlement.
 */
export async function settleOrderEvidence(
  db: Database,
  orders: readonly (typeof sourceOrderObservation.$inferSelect)[],
  /** What belongs to one Purchase counts only for a single order. */
  options?: Pick<
    ReconcilePurchaseOrderOptions,
    "actor" | "placeholderId" | "askedPurchaseId"
  > & {
    /** By observation: the Purchases its reviewer named as other orders. */
    distinctFrom?: ReadonlyMap<string, readonly PurchaseId[]>;
  },
): Promise<SettleOrderOutcome[]> {
  if (!orders.length) return [];
  const outcomes: SettleOrderOutcome[] = [];
  for (const order of orders) {
    // A held Browser Companion clip waits for its member: no reconcile and
    // no Product enrichment request until it is released.
    if (isBrowserReviewHeld(order.extraction)) {
      outcomes.push({
        scope: { kind: "purchaseEvent", key: orderEventKey(order) },
        observationId: order.id,
        purchaseId: order.purchaseId ?? null,
        status: "waiting",
        gaps: [],
        error: BROWSER_REVIEW_HOLD,
        result: { kind: "noop", reason: BROWSER_REVIEW_HOLD },
      });
      continue;
    }
    const result = await withMoneyLock(db, async (tx) => {
      const reconciled = await reconcilePurchaseOrder(
        tx,
        { kind: "order", observationId: order.id },
        {
          actor: options?.actor,
          placeholderId:
            orders.length === 1 ? options?.placeholderId : undefined,
          askedPurchaseId:
            orders.length === 1 ? options?.askedPurchaseId : undefined,
          distinctFrom: options?.distinctFrom?.get(order.id),
          recordLumpReplacement: recordExplicitLumpReplacement,
        },
      );
      if (
        ENRICHABLE_RESULTS.has(reconciled.kind) &&
        !(
          reconciled.kind === "noop" &&
          (reconciled.reason === BROWSER_REVIEW_HOLD ||
            reconciled.reason === ITEMIZATION_UNDONE ||
            reconciled.reason === CANCELLED_ORDER_WITHOUT_PURCHASE)
        )
      )
        await requestOrderLineEnrichment(tx, {
          observationIds: [order.id],
        });
      return reconciled;
    });
    outcomes.push(...outcomesFromResult(order, result));
  }
  return outcomes;
}
