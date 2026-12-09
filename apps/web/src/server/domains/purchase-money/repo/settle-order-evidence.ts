import type { ActorContext } from "@cubby/schemas/context";

import type { Database } from "~/server/db";
import type { sourceOrderObservation } from "~/server/db/schema";
import { orderEventKey } from "~/server/domains/purchase-money/policy/payment-keys";
import {
  reconcilePurchaseOrder,
  type ReconcilePurchaseOrderResult,
} from "~/server/domains/purchase-money/repo/reconcile-purchase-order";

export type SettleOrderGap = {
  kind: "decision" | "unsupported" | "evidence" | "time";
  input: string;
  actor: string;
  workClass: string;
  holdKind: string | null;
  cause: string;
  roster: string;
  since: string;
  until: string | null;
  actions: readonly unknown[];
  inputHash: string | null;
};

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

function outcomeFromResult(
  order: typeof sourceOrderObservation.$inferSelect,
  result: ReconcilePurchaseOrderResult,
): SettleOrderOutcome {
  const scope = { kind: "purchaseEvent" as const, key: orderEventKey(order) };
  switch (result.kind) {
    case "conservation_mismatch":
      return {
        scope,
        observationId: order.id,
        purchaseId: result.purchaseId ?? order.purchaseId ?? null,
        status: "failed",
        gaps: [],
        error: result.reason,
        result,
      };
    case "ambiguous":
      return {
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
    case "created_from_order":
    case "enriched_bank_purchase":
    case "merged_duplicate":
    case "allocated_existing":
    case "created_from_transaction":
      return {
        scope,
        observationId: order.id,
        purchaseId: result.purchaseId,
        status: "settled",
        gaps: [],
        result,
      };
    case "noop":
      return {
        scope,
        observationId: order.id,
        purchaseId: result.purchaseId ?? order.purchaseId ?? null,
        status: "settled",
        gaps: [],
        result,
      };
  }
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
    outcomes.push(outcomeFromResult(order, result));
  }
  return outcomes;
}
