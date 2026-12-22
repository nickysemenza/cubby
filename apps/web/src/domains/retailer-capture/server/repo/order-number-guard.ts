import type { BrowserRepairUndoRecord } from "@cubby/schemas/browser-repair";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, isNull, ne, sql } from "drizzle-orm";

import { repairLineSubject } from "~/domains/expense/server/repo/product-link-hold";
import { readItemizations } from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { Database } from "~/server/db";
import {
  browserOrderLocator,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, run } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { constraintViolation } from "~/server/errors/app-error";

import { orderMemoryKey } from "./order-memory";
import { findRepairWrites } from "./repair-writes";

/**
 * Whether a member undid saving this order for this Purchase, or said it is
 * not this Purchase, whatever address its page has. Every repair that would
 * write the order's number or link asks this first. Only the member's own
 * later change to this number, a later approval of the very change, or a page
 * saved since, which took the member's own answer, settles it. What a Run, a
 * settlement or an undo writes does not.
 */
export async function isOrderTakenBack(
  tx: Database,
  target: { id: PurchaseId; orderId: string | null },
  orderId: string | null | undefined,
  approvedAt?: Date | null,
) {
  const orderKey = orderId && orderMemoryKey(orderId);
  if (!orderKey) return false;
  const writes = (
    await findRepairWrites(tx, {
      kind: "save_order_page",
      purchaseId: target.id,
    })
  ).filter(({ receipt }) => receipt.undo.orderKey === orderKey);
  const declined = await repositoryQueries(tx)
    .select({ at: decision.at })
    .from(decision)
    .where(
      and(
        eq(decision.subject, `${repairLineSubject}:${target.id}`),
        sql`${decision.value}->>'orderKey' = ${orderKey}`,
      ),
    );
  const undone = [...writes.filter((entry) => entry.undone), ...declined];
  if (!undone.length) return false;
  const [change] = await repositoryQueries(tx)
    .select({ at: sql`max(${auditLog.createdAt})`.mapWith(auditLog.createdAt) })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "purchase"),
        eq(auditLog.entityId, target.id),
        ne(auditLog.channel, "system"),
        isNull(auditLog.writeSource),
        isNull(auditLog.runId),
        sql`${auditLog.changes}->'orderId'->>'to' = ${target.orderId}`,
      ),
    );
  const answers = [
    change?.at,
    approvedAt,
    ...writes.flatMap((entry) => (entry.undone ? [] : entry.at)),
  ];
  return undone.some(
    ({ at }) => !answers.some((answer) => answer && answer > at),
  );
}

/**
 * The Run whose applied proposal saved the link this order number has now,
 * unless the receipt being undone saved it. A link changed since then is no
 * longer the proposal's to undo, so it does not count.
 */
async function proposalLinkOn(
  tx: Database,
  orderId: string,
  ownVerifiedAt: string | null | undefined,
) {
  const orderKey = orderMemoryKey(orderId);
  if (!orderKey) return undefined;
  const links = await repositoryQueries(tx)
    .select({
      ledgerPartyId: browserOrderLocator.ledgerPartyId,
      verifiedAt: browserOrderLocator.verifiedAt,
    })
    .from(browserOrderLocator)
    .where(eq(browserOrderLocator.orderKey, orderKey));
  for (const { ledgerPartyId, verifiedAt } of links) {
    const locatorVerifiedAt = verifiedAt?.toISOString();
    if (!locatorVerifiedAt || locatorVerifiedAt === ownVerifiedAt) continue;
    const saved = {
      outcomes: [
        { status: "applied", undo: { orderKey, after: { locatorVerifiedAt } } },
      ],
    };
    const [proposal] = await repositoryQueries(tx)
      .select({ run: run.shortcode })
      .from(browserRepairProposal)
      .innerJoin(run, eq(run.id, browserRepairProposal.runId))
      .where(
        and(
          eq(browserRepairProposal.ledgerPartyId, ledgerPartyId),
          sql`${browserRepairProposal.applyResult} @> ${JSON.stringify(saved)}::jsonb`,
        ),
      )
      .limit(1);
    if (proposal) return `the order link saved in ${proposal.run}`;
  }
  return undefined;
}

/**
 * Refuse an undo that would take back an order number or link a later receipt
 * was written on, and name the receipt to undo first. Every undo that restores
 * either one asks this before it changes anything.
 */
export async function refuseUnderLaterReceipt(
  tx: Database,
  target: { id: PurchaseId; vendorId: string },
  {
    vendorId,
    orderKey,
    before,
    after,
  }: Pick<
    BrowserRepairUndoRecord,
    "vendorId" | "orderKey" | "before" | "after"
  >,
  /** The receipt being undone. */
  own?: string,
) {
  const number =
    before?.orderId !== undefined && before.orderId !== after?.orderId
      ? after?.orderId
      : null;
  if (!number && !orderKey) return;
  if (vendorId && vendorId !== target.vendorId)
    constraintViolation(
      "The purchase was moved to another vendor since. Undo is refused.",
    );
  const page = (
    await findRepairWrites(tx, {
      kind: "save_order_page",
      purchaseId: target.id,
    })
  ).find(
    ({ undone, receipt: { receiptRef, undo } }) =>
      !undone &&
      receiptRef !== own &&
      ((number && undo.before?.orderId === number) ||
        (orderKey &&
          undo.orderKey === orderKey &&
          after?.locatorVerifiedAt &&
          undo.before?.locatorVerifiedAt === after.locatorVerifiedAt)),
  );
  // An itemization restores the whole purchase as it found it.
  const items = number
    ? (await readItemizations(tx, target.id)).find(
        ({ undone, receipt }) => !undone && receipt.receiptRef !== own,
      )
    : undefined;
  const later =
    (page ?? items)?.receipt.receiptRef ??
    (number && (await proposalLinkOn(tx, number, after?.locatorVerifiedAt)));
  if (later)
    constraintViolation(
      `A later change was saved on this order number or link. Undo ${later} first.`,
    );
}
