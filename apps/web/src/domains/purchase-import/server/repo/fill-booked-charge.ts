import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseId, RunId, VendorId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { isOpenTotal } from "~/domains/purchase-money/server/policy/import-plan";
import { orderEventKey } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  loadItemizationGraph,
  partyCents,
  recordItemization,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { SettleOrderOutcome } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { statesTotal } from "~/domains/retailer-capture/server/policy/printed-order";
import { repairWritesEnabled } from "~/domains/retailer-capture/server/repo/itemization-switch";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityLink, type sourceOrderObservation } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

type Observation = typeof sourceOrderObservation.$inferSelect;

/**
 * Whether this mail may fill the one booked charge it fits: a whole order
 * confirmation that labels exactly this total. A parcel it brings is not part
 * of the undo, so such a mail still asks.
 */
export async function mailFillsBooked(
  tx: Database,
  mail: RetainedMail | null,
  extraction: Observation["extraction"],
): Promise<boolean> {
  const order = extraction.candidate;
  if (
    !mail ||
    !order ||
    !(extraction.status === "ready" || isOpenTotal(extraction)) ||
    (order.sourceEvent ?? "confirmation") !== "confirmation" ||
    order.shipments?.length ||
    order.currency !== "USD" ||
    order.printedGrandTotal === null
  )
    return false;
  const { text, truncated } = readCompleteMail(mail.content);
  return (
    !truncated &&
    statesTotal(text, order.printedGrandTotal) &&
    (await repairWritesEnabled(tx))
  );
}

/** A booked charge this commit must fill from its evidence at `at`. */
export type BookedFill = {
  purchaseId: PurchaseId;
  mail: RetainedMail;
  vendorId: VendorId;
  extractionRevision: string;
  at: number;
};

/** Read what the booked charges hold before settlement. The returned step
 * proves each order filled exactly its own and records the undo receipt. */
export async function beginBookedFills(
  tx: Database,
  fills: readonly BookedFill[],
  observations: readonly Observation[],
) {
  const records: Awaited<ReturnType<typeof beginBookedFill>>[] = [];
  for (const fill of fills)
    records.push(await beginBookedFill(tx, fill, observations[fill.at]!));
  return async (...settled: Parameters<(typeof records)[number]>) => {
    for (const record of records) await record(...settled);
  };
}

async function beginBookedFill(
  tx: Database,
  fill: BookedFill,
  observation: Observation,
) {
  const { purchaseId, mail } = fill;
  const event = orderEventKey(observation);
  const orderSubjects = [
    event,
    `purchaseEvent:${event}`,
    `purchase:${purchaseId}`,
  ];
  const read = async () => {
    const graph = await loadItemizationGraph(tx, purchaseId, orderSubjects);
    const products = await repositoryQueries(tx).$count(
      entityLink,
      and(
        eq(entityLink.fromEntityId, purchaseId),
        liveLinks("purchaseProduct"),
      ),
    );
    return { graph, kept: `${products}:${await partyCents(tx, graph)}` };
  };
  const before = await read();
  return async (
    actor: ActorContext,
    run: { id: RunId; operationId: string },
    outcomes: readonly SettleOrderOutcome[],
  ) => {
    const result = outcomes.find(
      (row) => row.observationId === observation.id,
    )?.result;
    const createdExpenseIds =
      result?.kind === "enriched_bank_purchase"
        ? result.createdExpenseIds
        : result?.kind === "noop" && result.reason === "incomplete_order_linked"
          ? []
          : null;
    const after = await read();
    const receipt =
      createdExpenseIds &&
      result &&
      "purchaseId" in result &&
      result.purchaseId === purchaseId &&
      before.kept === after.kept
        ? await recordItemization(tx, actor, {
            runId: run.id,
            requestKey: `${run.operationId}:${observation.id}`,
            requestDigest: digestValue(observation.extraction),
            pageRef: null,
            commandId: null,
            mail: { emailId: mail.emailId, checksum: mail.rawChecksum },
            claimModel: null,
            readerModel: fill.extractionRevision,
            readingDigest: digestValue(observation.extraction),
            includedDiscount: null,
            generation: run.operationId,
            observationId: observation.id,
            effectiveVendorId: fill.vendorId,
            createdExpenseIds: [...createdExpenseIds],
            closedReviews: [],
            joined: null,
            purchaseId,
            heldCopies: [],
            orderSubjects,
            before: before.graph,
            after: after.graph,
          })
        : null;
    if (!receipt)
      throw createAppError(
        "ORDER_IDENTITY_CANDIDATE",
        "A booked charge fits this order, but Cubby could not fill it in a way it can undo. Compare them, then prepare again with targetPurchaseId set to its Purchase or name it in distinctFromPurchases.",
      );
  };
}
