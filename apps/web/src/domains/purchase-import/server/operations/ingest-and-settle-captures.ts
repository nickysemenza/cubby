import type { ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";
import type {
  IngestRetailerCaptureInput,
  IngestRetailerCaptureItemOut,
  IngestRetailerCaptureOut,
} from "@cubby/schemas/retailer-capture";
import { eq, sql } from "drizzle-orm";
import { omit } from "es-toolkit";

import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { acceptedOrderLinesForObservationsSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { resolveCanonicalEntityId } from "~/domains/purchase-money/server/repo/canonical-entity";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { waitsUnderHold } from "~/domains/retailer-capture/server/repo/receipt-hold";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { reportServerError } from "~/server/errors/report-error";
import { lookupEntityReferences } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  ingestRetailerCapture,
  type RetailerCaptureIntakeItem,
} from "./ingest-retailer-capture";

type Settlement = {
  status: IngestRetailerCaptureItemOut["settlementStatus"];
  reason: string | null;
  purchaseId: string | null;
};

/**
 * How much of what this capture booked is still live on its Purchase. A
 * deleted Purchase does not count: a reimport may have replaced it.
 */
async function bookedLines(tx: Database, observationId: string) {
  const { rows } = await repositoryQueries(tx).execute<{
    live: number;
    gone: number;
    purchaseId: string | null;
  }>(sql`
    SELECT count(expense.id)::int AS live,
      count(line."expenseId") FILTER (WHERE expense.id IS NULL)::int AS gone,
      min(line."purchaseId"::text) AS "purchaseId"
    FROM ${acceptedOrderLinesForObservationsSql(sql`observation.id = ${observationId}`)} line
    LEFT JOIN "Expense" expense ON expense.id = line."expenseId"
      AND expense."purchaseId" = line."purchaseId" AND ${notDeleted("expense")}
    WHERE line."purchaseId" IS NOT NULL`);
  return rows[0]!;
}

const LINES_GONE = "Some items this order booked were removed or moved since.";

/** Settle one recorded capture unless it is booked, unready or held. */
async function settleCapture(
  tx: Database,
  actor: ActorContext,
  memberPartyId: LedgerPartyId,
  { observationId, extractionReason }: RetailerCaptureIntakeItem,
): Promise<Settlement> {
  // Read under the money lock: an earlier order of this batch, or another
  // writer, may have booked this one.
  const read = async () => {
    const [row] = await repositoryQueries(tx)
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, observationId));
    if (!row) throw new Error("Recorded capture is missing");
    return row;
  };
  const captured = await read();
  // A merged Purchase is named by the one that survived it.
  const booked = async (purchaseId: string | null) =>
    purchaseId ? resolveCanonicalEntityId(tx, purchaseId) : null;
  const untouched = async (
    status: Settlement["status"],
    reason: string | null,
  ): Promise<Settlement> => ({
    status,
    reason,
    purchaseId: await booked(captured.purchaseId),
  });
  if (isBrowserReviewHeld(captured.extraction))
    return untouched("held", "A member must release this capture.");
  if (captured.extraction.status !== "ready")
    return untouched("needs_review", extractionReason);
  // A capture is linked to the Purchase it names before it is booked there.
  const lines = captured.purchaseId
    ? await bookedLines(tx, observationId)
    : null;
  if (lines?.gone) return untouched("conflict", LINES_GONE);
  if (lines?.live)
    return {
      status: "already_settled",
      reason: null,
      purchaseId: lines.purchaseId,
    };
  // Another writer may have held this order since it was recorded.
  if (
    await waitsUnderHold(tx, memberPartyId, {
      vendorId: captured.vendorId,
      externalKey: captured.sourceExternalKey,
      orderId: captured.extraction.candidate.orderId,
      orderedAt: captured.extraction.candidate.orderedAt,
    })
  )
    return untouched("held", "A member must release this order's receipt.");

  const outcomes = await settleOrderEvidence(tx, [captured], { actor });
  const eventKey = orderEventKey(captured);
  const outcome =
    outcomes.find((entry) => entry.scope.key === eventKey) ?? outcomes[0];
  const purchaseId = await booked((await read()).purchaseId);
  if (
    outcome?.result.kind === "noop" &&
    outcome.result.reason === "member_deleted_purchase"
  )
    return {
      status: "conflict",
      reason: "The Purchase this order was booked on was deleted.",
      purchaseId: null,
    };
  // A changed copy shares the bindings of the order it repeats.
  if (outcome?.status === "settled" && purchaseId) {
    if ((await bookedLines(tx, observationId)).gone)
      return { status: "conflict", reason: LINES_GONE, purchaseId };
    return {
      status:
        captured.purchaseId && outcome.result.kind === "noop"
          ? "already_settled"
          : "settled",
      reason: null,
      purchaseId,
    };
  }
  return {
    status:
      !outcome || outcome.status === "settled" ? "waiting" : outcome.status,
    reason:
      outcome?.error ??
      outcome?.gaps[0]?.input ??
      "The order has not settled to one Purchase.",
    purchaseId,
  };
}

/**
 * Record a batch of retailer captures, then settle each one. Every order
 * settles in its own savepoint after the intake, so one that fails keeps its
 * evidence and the other orders, and the same capture sent again retries it.
 */
export async function ingestAndSettleRetailerCaptures(
  db: Database,
  actor: ActorContext,
  memberPartyId: LedgerPartyId,
  input: IngestRetailerCaptureInput,
): Promise<IngestRetailerCaptureOut> {
  const intake = await withMoneyLock(db, (tx) =>
    ingestRetailerCapture(tx, actor, memberPartyId, input, {
      // It waits for what the first copy waits for.
      findHold: async (locked, receipt) => {
        const detail = await waitsUnderHold(locked, memberPartyId, receipt);
        return detail ? { detail } : null;
      },
    }),
  );
  const settlements: Settlement[] = [];
  for (const [index, item] of intake.items.entries()) {
    try {
      settlements.push(
        await withTransactionDatabase(db, (savepoint) =>
          withMoneyLock(savepoint, (tx) =>
            settleCapture(tx, actor, memberPartyId, item),
          ),
        ),
      );
    } catch (error) {
      reportServerError(error, {
        operation: "imports.ingestRetailerCapture",
        stage: "settle",
        batchIndex: index,
      });
      settlements.push({
        status: "failed",
        reason:
          "Settlement failed and was rolled back. The evidence is stored; replay this capture to try again.",
        purchaseId: null,
      });
    }
  }
  const purchases = await lookupEntityReferences(
    db,
    "purchase",
    settlements.map((settlement) => settlement.purchaseId),
  );
  return {
    ...intake,
    items: intake.items.map((item, index) => {
      const { status, reason, purchaseId } = settlements[index]!;
      return {
        ...omit(item, ["observationId"]),
        settlementStatus: status,
        settlementReason: reason,
        purchaseId: purchaseId ? (purchases.get(purchaseId)?.id ?? null) : null,
      };
    }),
  };
}
