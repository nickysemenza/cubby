import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseUpdateData } from "@cubby/schemas/purchase";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, isNull, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { orderNumberTouchesMail } from "~/domains/email/server/repo/email-purchase-links";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import { currentOrderObservationSql } from "~/domains/purchase-money/server/repo/order-observation-keys";
import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import {
  auditLog,
  email,
  ledgerParty,
  orderMail,
  sourceOrderObservation,
  purchase,
  vendorAccount,
} from "~/server/db/schema";
import { decisionCurrentState as state } from "~/server/db/tables/field-provenance";
import { createAppError } from "~/server/errors/app-error";
import {
  decodeAuditCursor,
  encodeAuditCursor,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";
import { isDirectMember } from "~/server/lib/member-actor";

import { readPurchaseUndoEvidence } from "./purchase-cancellation-undo";

type Row = typeof purchase.$inferSelect;

function stale(): never {
  throw createAppError(
    "RECORD_WORK_STALE",
    "Review the purchase, accepted receipt and current order links before changing this number.",
  );
}

// Run inside the ordinary Purchase writer's money lock. A direct edit remains
// distinct from an evidence-backed correction and never issues an undo receipt.
export async function prepareReceiptNumber(
  tx: DrizzleTransaction,
  before: Row,
  data: PurchaseUpdateData,
  actor: ActorContext,
) {
  const request = data.receiptNumber;
  if (
    !request ||
    !isDirectMember(actor) ||
    Object.entries(data).some(
      ([k, v]) => k !== "receiptNumber" && v !== undefined,
    )
  )
    stale();
  const { email: source, number, undoEntryKey } = request;
  const { vendorId, vendorAccountId } = before;
  if (
    !vendorId ||
    !vendorAccountId ||
    before.orderId !== (undoEntryKey ? number : null)
  )
    stale();
  const db = databaseForTransaction(tx);
  const [original] = await tx
    .select({
      id: email.id,
      party: email.ledgerPartyId,
      keys: email.orderKeys,
      provider: email.provider,
      mailbox: email.mailboxId,
      message: email.messageId,
      sourceVendor: orderMail.vendorId,
      content: orderMail.contentObjectKey,
    })
    .from(email)
    .innerJoin(orderMail, eq(orderMail.id, email.orderMailId))
    .innerJoin(ledgerParty, eq(ledgerParty.id, email.ledgerPartyId))
    .innerJoin(vendorAccount, eq(vendorAccount.ledgerPartyId, ledgerParty.id))
    .where(
      and(
        eq(ledgerParty.userId, actor.userId),
        eq(ledgerParty.kind, "member"),
        isNull(ledgerParty.deletedAt),
        eq(vendorAccount.id, vendorAccountId),
        eq(vendorAccount.shortcode, request.vendorAccountId),
        eq(vendorAccount.vendorId, vendorId),
        isNull(vendorAccount.deletedAt),
        eq(email.shortcode, source.id),
        eq(email.checksum, source.expectedChecksum),
        eq(email.mailKeysChecksum, email.checksum),
        eq(email.classification, "related"),
        inArray(email.status, ["unsettled", "completed"]),
        isNull(email.deletedAt),
        isNull(email.contentClearedAt),
        eq(orderMail.rawChecksum, email.checksum),
        eq(orderMail.ledgerPartyId, ledgerParty.id),
      ),
    )
    .for("share");
  const key = normalizeOrderKey(number);
  if (
    !original?.party ||
    !original.content ||
    (original.sourceVendor && original.sourceVendor !== vendorId) ||
    (before.purchaserOverrideId &&
      before.purchaserOverrideId !== original.party) ||
    !key ||
    original.keys?.length !== 1 ||
    original.keys[0] !== key
  )
    stale();
  const party = original.party;
  const checkMail = async () => {
    if (await orderNumberTouchesMail(db, party, vendorId, [number])) stale();
  };
  await checkMail();
  const snapshot = await readPurchaseUndoEvidence(tx, before);
  const { orders } = snapshot;
  const [order] = orders;
  if (
    orders.length !== 1 ||
    !order ||
    order.purchaseId !== before.id ||
    order.vendorId !== vendorId ||
    order.ledgerPartyId !== party ||
    order.emailId !== original.id ||
    order.sourceKind !== "mail_message" ||
    order.sourceExternalKey !==
      [original.provider, original.mailbox, original.message].join(":") ||
    order.checksum !== source.expectedChecksum ||
    order.orderKey !== vendorId + "/order/" + key ||
    order.extraction.status !== "ready"
  )
    stale();
  const subject = "purchaseEvent:" + orderEventKey(order);
  const [head] = await tx
    .select({ id: sourceOrderObservation.id })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.id, order.id),
        currentOrderObservationSql(sql`${subject}::text`),
      ),
    );
  if (!head) stale();
  const { candidate } = order.extraction;
  if (
    candidate.orderId !== number ||
    normalizeOrderKey(candidate.sourceReferences?.orderId ?? "") !== key ||
    before.lifecycleDisposition !== "active" ||
    before.sourceCurrency !== null ||
    !before.date ||
    candidate.orderedAt?.slice(0, 10) !== before.date ||
    candidate.currency !== "USD" ||
    candidate.printedGrandTotal == null
  )
    stale();
  const total = moneyToMinor(candidate.printedGrandTotal);
  if (
    (before.statedTotal !== null && before.statedTotal !== total) ||
    !snapshot.lines.length ||
    snapshot.lines.some((line) => line.cost === null) ||
    snapshot.lines.reduce((sum, line) => sum + (line.cost ?? 0n), 0n) !== total
  )
    stale();
  await checkAssignment(
    tx,
    before,
    actor,
    number,
    snapshot.digest,
    undoEntryKey,
  );
  return {
    orderId: undoEntryKey ? null : number,
    record: async (after: Row) => {
      await checkMail();
      const binding = await numberAssignment(tx, after);
      if (
        !binding ||
        (undoEntryKey
          ? binding.kind !== "release"
          : binding.kind !== "set" || binding.value !== number)
      )
        stale();
      await logAuditEntry(tx, actor, {
        entityKind: "purchase",
        entityId: before.id,
        action: "update",
        changes: undoEntryKey
          ? { undoReceiptNumber: { from: null, to: undoEntryKey } }
          : {
              receiptNumber: {
                from: null,
                to: await sha256CanonicalJson([
                  (await readPurchaseUndoEvidence(tx, after)).digest,
                  binding.decisionId,
                ]),
              },
              receiptEmail: { from: null, to: source.id },
            },
      });
    },
  };
}

async function numberAssignment(tx: DrizzleTransaction, row: Row) {
  const [binding] = await tx
    .select({
      decisionId: state.decisionId,
      kind: state.kind,
      value: state.value,
    })
    .from(state)
    .where(
      and(
        eq(state.subject, "purchase:" + row.id),
        eq(state.channel, "assignment"),
        eq(state.slot, "orderId"),
      ),
    );
  return binding;
}

async function checkAssignment(
  tx: DrizzleTransaction,
  before: Row,
  actor: ActorContext,
  number: string,
  digest: string,
  undoEntryKey?: string,
) {
  const binding = await numberAssignment(tx, before);
  if (!undoEntryKey) {
    if (binding && binding.kind !== "release") stale();
    return;
  }
  if (binding?.kind !== "set" || binding.value !== number) stale();
  let auditId: string;
  try {
    auditId = z.uuid().parse(decodeAuditCursor(undoEntryKey).id);
  } catch {
    // SILENT: malformed audit keys get the same stale response as missing entries.
    stale();
  }
  const [entry] = await tx
    .select()
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "purchase"),
        eq(auditLog.entityId, before.id),
        eq(auditLog.userId, actor.userId),
        eq(auditLog.id, auditId),
      ),
    );
  if (
    !entry ||
    encodeAuditCursor(entry) !== undoEntryKey ||
    entry.changes?.receiptNumber?.to !==
      (await sha256CanonicalJson([digest, binding.decisionId]))
  )
    stale();
}
