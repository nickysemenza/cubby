import {
  browserRepairApplySummary,
  type BrowserRepairUndoRecord,
} from "@cubby/schemas/browser-repair";
import type { PurchaseId, VendorId } from "@cubby/schemas/identifiers";
import { and, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import { repairLineSubject } from "~/domains/expense/server/repo/product-link-hold";
import { readItemizations } from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { Database } from "~/server/db";
import {
  browserOrderLocator,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import { isoTimestampSql } from "~/server/db/helpers/query";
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
 * later change to this number, or a page saved since, which took the member's
 * own answer, settles it. What a Run, a settlement or an undo writes does not.
 */
export async function isOrderTakenBack(
  tx: Database,
  target: { id: PurchaseId; orderId: string | null },
  orderId: string | null | undefined,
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
    ...writes.flatMap((entry) => (entry.undone ? [] : entry.at)),
  ];
  return undone.some(
    ({ at }) => !answers.some((answer) => answer && answer > at),
  );
}

/**
 * Every link this order number has now that an applied proposal saved, in a
 * stable order, or only those at one Purchase or its store. A link changed
 * since then is no longer the proposal's to undo, so it does not count.
 */
export async function proposalLinksOn(
  tx: Database,
  orderId: string,
  at?: { purchaseId: PurchaseId; vendorId: VendorId },
) {
  const orderKey = orderMemoryKey(orderId);
  if (!orderKey) return [];
  const { applied } =
    browserRepairApplySummary.shape.outcomes.element.shape.status.enum;
  const verifiedAt = isoTimestampSql(sql`${browserOrderLocator.verifiedAt}`);
  return repositoryQueries(tx)
    .select({
      locatorId: browserOrderLocator.id,
      verifiedAt: sql<string>`${verifiedAt}`,
      proposalId: browserRepairProposal.id,
      run: run.shortcode,
    })
    .from(browserOrderLocator)
    .innerJoin(
      browserRepairProposal,
      and(
        eq(
          browserRepairProposal.ledgerPartyId,
          browserOrderLocator.ledgerPartyId,
        ),
        sql`${browserRepairProposal.applyResult} @> jsonb_build_object('outcomes', jsonb_build_array(
          jsonb_build_object('status', ${applied}::text, 'undo', jsonb_build_object(
            'orderKey', ${browserOrderLocator.orderKey},
            'after', jsonb_build_object('locatorVerifiedAt', ${verifiedAt})))))`,
      ),
    )
    .innerJoin(run, eq(run.id, browserRepairProposal.runId))
    .where(
      and(
        eq(browserOrderLocator.orderKey, orderKey),
        isNotNull(browserOrderLocator.verifiedAt),
        at &&
          or(
            eq(browserOrderLocator.purchaseId, at.purchaseId),
            eq(browserOrderLocator.vendorId, at.vendorId),
          ),
      ),
    )
    .orderBy(browserOrderLocator.id, browserRepairProposal.id);
}

/** Names a link of {@link proposalLinksOn}, unless the receipt being undone
 * saved it. */
async function proposalLinkOn(
  tx: Database,
  orderId: string,
  ownVerifiedAt: string | null | undefined,
) {
  const link = (await proposalLinksOn(tx, orderId)).find(
    ({ verifiedAt }) => verifiedAt !== ownVerifiedAt,
  );
  return link && `the order link saved in ${link.run}`;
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
  const items =
    !page && number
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
