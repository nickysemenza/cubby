import type { VendorId } from "@cubby/schemas/identifiers";
import { browserHoldReasons } from "@cubby/schemas/purchase-import";
import { cents } from "@cubby/schemas/values/money";

import type { Database } from "~/server/db";
import type { sourceOrderObservation } from "~/server/db/schema";

import { isAnsweredByRecord } from "../policy/ai-receipt-extraction";
import type { CaptureMember } from "../repo/grants";
import { findMemberPurchasesByOrder } from "../repo/order-memory";
import { isRecordedInFull } from "./order-enrichment";

type Hold = typeof sourceOrderObservation.$inferSelect;

/**
 * The first hold that still needs its member. The record answers one when its
 * order has a single Purchase with the same total and items, paid in full.
 * This only reads: once that Purchase differs, the hold applies again.
 */
export async function findOpenHold(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  holds: readonly Hold[],
): Promise<Hold | null> {
  for (const hold of holds) {
    const { candidate, ...extraction } = hold.extraction;
    const total = candidate?.printedGrandTotal ?? null;
    if (
      !candidate?.orderId ||
      total === null ||
      !("reason" in extraction) ||
      extraction.reason !== "browser_review_hold" ||
      !isAnsweredByRecord(browserHoldReasons(hold.extraction)) ||
      candidate.storedValueRefunds?.length ||
      candidate.payments.some(
        ({ tender, amount }) =>
          tender === "stored_value" || cents(amount) !== cents(total),
      )
    )
      return hold;
    const found = await findMemberPurchasesByOrder(
      db,
      member,
      vendorIds,
      [candidate.orderId],
      "history",
    );
    const [only, ...more] = [...found.values()].flat();
    const lines = candidate.lines
      .filter(({ lineKind }) => lineKind === "principal")
      .map((line) => ({ ...line, quantity: null, unit: null }));
    if (
      !only ||
      more.length ||
      only.total !== BigInt(cents(total)) ||
      !(await isRecordedInFull(db, only, { ...candidate, total, lines }))
    )
      return hold;
  }
  return null;
}
