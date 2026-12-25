import type { ActorContext } from "@cubby/schemas/context";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { sumBy } from "es-toolkit";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { watchNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  digestOtherPurchases,
  loadItemizationGraph,
  recordItemization,
  withoutPhotos,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { SETTLEMENT_CANDIDATE_WINDOW_DAYS } from "~/domains/purchase/server/repo/settlement-predicates";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialTransaction,
  financialTransactionAllocation,
  purchase,
} from "~/server/db/schema";

import type { StoredPart } from "../policy/ai-receipt-extraction";
import { ItemizationRefused, refuse } from "../policy/printed-order";
import type { CaptureMember } from "../repo/grants";
import { findMemberPurchasesByOrder } from "../repo/order-memory";
import { orderKeyAt } from "./itemize-purchase";

/**
 * Book the items of an order that stored value helped to pay, at their full
 * price, on the member's own purchase with its number, so that they can undo
 * it. Books no payment. Null, with nothing written, when anything is in doubt.
 */
export async function bookStoredPart<
  Saved extends { purchaseId: string | null; reviewReasons: string[] },
>(
  db: Database,
  actor: ActorContext,
  member: CaptureMember,
  vendorId: VendorId,
  { order, label, storedMinor, restMinor }: StoredPart,
  save: (tx: Database) => Promise<Saved>,
): Promise<Saved | null> {
  const totalMinor = storedMinor + restMinor;
  const { orderId, orderedAt } = order;
  if (!orderId || !orderedAt) return null;
  const vendorIds = [vendorId, ...(await loadSiblingVendorIds(db, vendorId))];
  const [own, ...others] =
    (await findMemberPurchasesByOrder(db, member, vendorIds, [orderId])).get(
      normalizeOrderKey(orderId),
    ) ?? [];
  if (!own || others.length || own.state.itemized || own.vendorId !== vendorId)
    return null;
  const purchaseId = parseEntityId("purchase", own.id);
  // The bank can have this order's charge already, on a purchase without the
  // number or on none. Either day can be the near one, or missing.
  const near = await repositoryQueries(db).execute<{ id: string }>(sql`
    SELECT t.id FROM ${financialTransaction} t
      LEFT JOIN ${financialTransactionAllocation} paid
        ON paid."transactionId" = t.id AND ${notDeleted("paid")}
      LEFT JOIN ${purchase} p ON p.id = paid."purchaseId"
    WHERE ${notDeleted("t")} AND t.status <> ${financialTransactionStatus.enum.void}
      AND coalesce(paid."amountMinor", t."amountMinor") IN (${restMinor}, ${totalMinor})
      AND (paid.id IS NULL AND t.kind = ${financialTransactionKind.enum.purchase} OR p."orderId" IS NULL
        AND p.id <> ${purchaseId} AND p."vendorId"::text = ANY(${textArrayParam(vendorIds)}))
      AND coalesce(least(abs(p.date - ${orderedAt}::date),
        abs(coalesce(t."transactionDate", t."postedDate") - ${orderedAt}::date))
        <= ${SETTLEMENT_CANDIDATE_WINDOW_DAYS}, true)
    LIMIT 1`);
  if (near.rows.length) return null;
  const orderSubjects = vendorIds.flatMap((id) => {
    const key = orderKeyAt(id, member.ledgerPartyId, orderId);
    return [key, `purchaseEvent:${key}`];
  });
  orderSubjects.push(`purchase:${purchaseId}`);
  try {
    return await withTransactionDatabase(db, async (tx) => {
      const load = async () =>
        withoutPhotos(
          await loadItemizationGraph(tx, purchaseId, orderSubjects),
        );
      const before = await load();
      const stated = before.purchase.statedTotalMinor;
      if (
        before.attributions.length ||
        before.allocations.length > 1 ||
        before.allocations.some((paid) => paid.amountMinor !== restMinor) ||
        (stated !== null && stated !== restMinor && stated !== totalMinor)
      )
        refuse("total_differs", "Cubby has other money for this purchase.");
      const closedQuestions = await watchNeedsYouQuestions(tx, [purchaseId]);
      const elsewhere = await digestOtherPurchases(tx, purchaseId);
      const saved = await save(tx);
      const after = await load();
      const isNew = (rows: { id: string }[]) => (row: { id: string }) =>
        !rows.some(({ id }) => id === row.id);
      const [observation] = after.observations.filter(
        isNew(before.observations),
      );
      if (
        !observation ||
        saved.reviewReasons.length ||
        saved.purchaseId !== purchaseId ||
        after.purchase.statedTotalMinor !== totalMinor ||
        sumBy(after.expenses, (line) => Number(line.costMinor)) !==
          totalMinor ||
        elsewhere !== (await digestOtherPurchases(tx, purchaseId))
      )
        refuse("total_differs", "This would change more than the items.");
      const receipt = await recordItemization(tx, actor, {
        runId: null,
        requestKey: `press:${observation.id}`,
        requestDigest: digestValue(order),
        pageRef: null,
        commandId: null,
        mail: null,
        claimModel: null,
        readerModel: "browser-order-extraction",
        readingDigest: digestValue(order),
        includedDiscount: null,
        generation: "",
        observationId: observation.id,
        effectiveVendorId: vendorId,
        createdExpenseIds: after.expenses
          .filter(isNew(before.expenses))
          .map(({ id }) => id),
        purchaseId,
        heldCopies: [],
        closedQuestions: await closedQuestions(),
        closedReviews: [],
        orderSubjects,
        before,
        after,
        joined: null,
        stored: { minor: storedMinor, label, date: orderedAt },
      });
      return receipt
        ? saved
        : refuse("needs_member", "An undo could not put this back.");
    });
  } catch (error) {
    if (error instanceof ItemizationRefused) return null;
    throw error;
  }
}
