import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseUpdateData } from "@cubby/schemas/purchase";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import { writeReviewedExpenseCosts } from "~/domains/expense/server/repo/crud";
import type { DrizzleTransaction } from "~/server/db";
import {
  auditLog,
  expenseAttribution,
  ledgerParty,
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
import { recordChange } from "~/server/generic/changes/repo/change";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";
import { isDirectMember } from "~/server/lib/member-actor";

import { readPurchaseUndoEvidence } from "./purchase-cancellation-undo";

function stale(): never {
  throw createAppError(
    "RECORD_WORK_STALE",
    "Review the account, order, line costs and current assignments together before correcting these lines.",
  );
}

type Row = typeof purchase.$inferSelect;

// Called with the Purchase writer's exclusive money lock. Keep the current
// assignment ids in the receipt so even a same-value member edit blocks undo.
export async function correctLineCosts(
  tx: DrizzleTransaction,
  row: Row,
  data: PurchaseUpdateData,
  actor: ActorContext,
) {
  const request = data.lineCostCorrection;
  if (
    !request ||
    Object.entries(data).some(
      ([key, value]) => key !== "lineCostCorrection" && value !== undefined,
    ) ||
    row.sourceCurrency !== null ||
    row.lifecycleDisposition !== "active" ||
    row.orderId !== request.orderId
  )
    stale();
  await requireLineOwner(tx, row, request.vendorAccountId, actor);
  const { undoEntryKey, ...review } = request;
  const snapshot = await readPurchaseUndoEvidence(tx, row);
  if (snapshot.orders.length) stale();
  const reversed = new Set(snapshot.lines.map((line) => line.offsetsExpenseId));
  const byCode = new Map(snapshot.lines.map((line) => [line.shortcode, line]));
  const ids = review.lines.map(({ expenseId, name, from, to }) => {
    const line = byCode.get(expenseId);
    if (
      !line ||
      line.name !== name ||
      line.cost !== moneyToMinor(undoEntryKey ? to : from) ||
      line.economicRole !== "vendor" ||
      line.lineKind !== "principal" ||
      line.lineBasis !== "item_line" ||
      line.productId ||
      line.sourceCostMinor !== null ||
      line.offsetsExpenseId ||
      reversed.has(line.id)
    )
      stale();
    return line.id;
  });
  if (new Set(ids).size !== ids.length) stale();
  let charges = 0n,
    credits = 0n;
  for (const { from, to } of review.lines) {
    if (!from || !to || from === to || Math.sign(from) !== Math.sign(to))
      stale();
    const delta = moneyToMinor(to) - moneyToMinor(from);
    if (from > 0) charges += delta;
    else credits += delta;
  }
  if (charges || credits) stale();
  const [assigned] = await tx
    .select({ id: expenseAttribution.expenseId })
    .from(expenseAttribution)
    .where(inArray(expenseAttribution.expenseId, ids))
    .limit(1);
  if (assigned) stale();
  const bindings = () =>
    tx
      .select({
        subject: state.subject,
        id: state.decisionId,
        kind: state.kind,
        value: state.value,
      })
      .from(state)
      .where(
        and(
          eq(state.channel, "assignment"),
          eq(state.slot, "cost"),
          inArray(
            state.subject,
            ids.map((id) => "expense:" + id),
          ),
        ),
      )
      .orderBy(state.subject);
  const before = await bindings();
  if (undoEntryKey) {
    const entry = await lineCorrectionAudit(tx, row, undoEntryKey, actor);
    if (
      entry.changes?.lineCostCorrection?.to !==
      (await sha256CanonicalJson([review, snapshot.digest, before]))
    )
      stale();
  } else if (before.some((b) => b.kind !== "release")) stale();
  await writeReviewedExpenseCosts(
    tx,
    review.lines.map((line) => ({
      id: line.expenseId,
      data: { cost: undoEntryKey ? line.from : line.to },
    })),
    actor,
    !!undoEntryKey,
  );
  const after = await bindings();
  if (
    after.length !== ids.length ||
    after.some((b) => b.kind !== (undoEntryKey ? "release" : "set"))
  )
    stale();
  const [saved] = await tx
    .select()
    .from(purchase)
    .where(eq(purchase.id, row.id));
  if (!saved) stale();
  await recordChange(tx, { kind: "source", categories: ["expense"] });
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: row.id,
    action: "update",
    changes: undoEntryKey
      ? { undoLineCostCorrection: { from: null, to: undoEntryKey } }
      : {
          lineCostCorrection: {
            from: null,
            to: await sha256CanonicalJson([
              review,
              (await readPurchaseUndoEvidence(tx, saved)).digest,
              after,
            ]),
          },
        },
  });
}

export async function requireLineOwner(
  tx: DrizzleTransaction,
  row: Row,
  account: NonNullable<
    PurchaseUpdateData["lineCostCorrection"]
  >["vendorAccountId"],
  actor: ActorContext,
) {
  if (!row.vendorAccountId || !row.vendorId || !isDirectMember(actor)) stale();
  const [owner] = await tx
    .select({ party: ledgerParty.id })
    .from(vendorAccount)
    .innerJoin(ledgerParty, eq(ledgerParty.id, vendorAccount.ledgerPartyId))
    .where(
      and(
        eq(vendorAccount.id, row.vendorAccountId),
        eq(vendorAccount.shortcode, account),
        eq(vendorAccount.vendorId, row.vendorId),
        isNull(vendorAccount.deletedAt),
        eq(ledgerParty.kind, "member"),
        isNull(ledgerParty.deletedAt),
        eq(ledgerParty.userId, actor.userId),
      ),
    )
    .for("share");
  if (
    !owner ||
    (row.purchaserOverrideId && row.purchaserOverrideId !== owner.party)
  )
    stale();

  return owner.party;
}
export async function lineCorrectionAudit(
  tx: DrizzleTransaction,
  row: Row,
  undoEntryKey: string,
  actor: ActorContext,
) {
  let auditId: string;
  try {
    auditId = z.uuid().parse(decodeAuditCursor(undoEntryKey).id);
  } catch {
    // SILENT: Treat malformed and stale undo receipts alike.
    stale();
  }
  const [entry] = await tx
    .select({
      id: auditLog.id,
      createdAt: auditLog.createdAt,
      changes: auditLog.changes,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.id, auditId),
        eq(auditLog.entityKind, "purchase"),
        eq(auditLog.entityId, row.id),
        eq(auditLog.userId, actor.userId),
        eq(auditLog.action, "update"),
      ),
    );

  if (!entry || encodeAuditCursor(entry) !== undoEntryKey) stale();
  return entry;
}
