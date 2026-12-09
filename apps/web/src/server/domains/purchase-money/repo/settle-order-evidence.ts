import type { ActorContext } from "@cubby/schemas/context";

import type { Database } from "~/server/db";
import type { sourceOrderObservation } from "~/server/db/schema";
import { orderEventKey } from "~/server/domains/purchase-money/policy/payment-keys";
import {
  reconcilePurchaseOrder,
  type OrderReconcileGap,
  type OrderRelatedPaymentOutcome,
  type ReconcilePurchaseOrderResult,
} from "~/server/domains/purchase-money/repo/reconcile-purchase-order";

export type SettleOrderGap = OrderReconcileGap;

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

/**
 * Directly reconciles each `SourceOrderObservation` via `reconcilePurchaseOrder`
 * under `withMoneyLock` (ADR 0036).
 */
export async function settleOrderEvidence(
  db: Database,
  orders: readonly (typeof sourceOrderObservation.$inferSelect)[],
  options?: { actor?: ActorContext },
): Promise<SettleOrderOutcome[]> {
  if (!orders.length) return [];
  const outcomes: SettleOrderOutcome[] = [];
  for (const order of orders) {
    const result = await reconcilePurchaseOrder(
      db,
      { kind: "order", observationId: order.id },
      { actor: options?.actor },
    );
    outcomes.push(...outcomesFromResult(order, result));
  }
  return outcomes;
}
