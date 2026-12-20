import type { ActorContext } from "@cubby/schemas/context";
import type { PurchaseUpdateData } from "@cubby/schemas/purchase";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";

import {
  planOrderReferenceCorrection,
  staleOrderReferences as stale,
} from "~/domains/purchase-money/server/policy/order-reference-correction";
import {
  currentOrderObservationSql,
  orderScopeSubjectsOfObservationSql,
} from "~/domains/purchase-money/server/repo/order-observation-keys";
import { assertCurrentOrderReferences } from "~/domains/purchase-money/server/repo/order-reference-decisions";
import type { DrizzleTransaction } from "~/server/db";
import {
  expense,
  expenseAttribution,
  sourceOrderObservation,
  type purchase,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { lineCorrectionAudit, requireLineOwner } from "./line-cost-correction";
import { readPurchaseUndoEvidence } from "./purchase-cancellation-undo";

async function history(
  tx: DrizzleTransaction,
  purchaseId: string,
  source: string,
) {
  return tx
    .select({
      id: decision.id,
      subject: decision.subject,
      slot: decision.slot,
      kind: decision.kind,
      value: decision.value,
      actor: decision.actorId,
      actorKind: decision.actorKind,
      // Compare exact database timestamps, including fractions beyond JS precision.
      at: sql<string>`${decision.at}::text`,
      batch: sql<string>`"Decision".xmin::text`,
    })
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        or(
          eq(decision.subject, "purchaseEvent:purchase:" + purchaseId),
          sql`${decision.subject} IN ${orderScopeSubjectsOfObservationSql(sql`${source}`)}`,
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));
}

type Choice = Awaited<ReturnType<typeof history>>[number];
export async function correctLineReferences(
  tx: DrizzleTransaction,
  row: typeof purchase.$inferSelect,
  data: PurchaseUpdateData,
  actor: ActorContext,
) {
  const request = data.lineReferenceCorrection;
  if (
    !request ||
    Object.entries(data).some(
      ([key, value]) =>
        key !== "lineReferenceCorrection" && value !== undefined,
    ) ||
    row.sourceCurrency !== null ||
    row.lifecycleDisposition !== "active"
  )
    stale();
  const owner = await requireLineOwner(tx, row, request.vendorAccountId, actor);
  const snapshot = await readPurchaseUndoEvidence(tx, row);
  const [order] = snapshot.orders;
  if (
    !order ||
    snapshot.orders.length !== 1 ||
    order.vendorId !== row.vendorId ||
    order.ledgerPartyId !== owner ||
    order.extraction.candidate?.currency !== "USD" ||
    !snapshot.lines.length
  )
    stale();
  // A source can remain attached to this purchase after another version
  // has superseded it. Check the raw owner and every order scope.
  const [current] = await tx
    .select({ id: sourceOrderObservation.id })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.id, order.id),
        eq(sourceOrderObservation.purchaseId, row.id),
        sql`(SELECT bool_and(${currentOrderObservationSql(sql`scope.subject`)}) FROM ${orderScopeSubjectsOfObservationSql(sql`${order.id}`)} AS scope(subject))`,
      ),
    );
  if (!current) stale();
  const shares = await tx
    .select()
    .from(expenseAttribution)
    .where(
      inArray(
        expenseAttribution.expenseId,
        snapshot.lines.map((e) => e.id),
      ),
    )
    .orderBy(asc(expenseAttribution.id));
  const { undoEntryKey, ...review } = request;
  const digest = (records: Choice[]) =>
    sha256CanonicalJson(
      jsonSnapshot.parse([review, snapshot.digest, shares, records]),
    );
  const before = await history(tx, row.id, order.id);
  if (undoEntryKey) {
    const receipt = await lineCorrectionAudit(tx, row, undoEntryKey, actor);
    if (receipt.changes?.lineReferenceCorrection?.to !== (await digest(before)))
      stale();
  }
  const { changes, missing } = planOrderReferenceCorrection(
    order,
    order.extraction.candidate.lines,
    snapshot.lines,
    shares,
    before,
    request,
  );
  // includes-deleted: an id that ever belonged to an Expense is not provisional.
  if (
    missing.size &&
    (
      await tx
        .select({ id: expense.id })
        .from(expense)
        .where(
          sql`${expense.id} = ANY(ARRAY[${sql.join(
            [...missing].map((id) => sql`${id}::uuid`),
            sql`,`,
          )}])`,
        )
        .limit(1)
    ).length
  )
    stale();
  const written = await tx
    .insert(decision)
    .values(
      [...changes].map(([slot, { prior, value }]) => ({
        channel: "assignment" as const,
        subject: prior.subject,
        slot,
        field: slot,
        kind: undoEntryKey ? prior.kind : ("set" as const),
        value: undoEntryKey ? prior.value : value,
        actorKind: "member" as const,
        actorId: actor.userId,
      })),
    )
    .returning({
      id: decision.id,
      slot: decision.slot,
      subject: decision.subject,
    });
  // Reopen the original finding for exactly this restored slot version. A
  // subsequent assignment supersedes it, even when the value is identical.
  const ids = written.map((d) => d.id);
  if (undoEntryKey) {
    const restored = await tx
      .insert(decision)
      .values(
        written
          .filter((d) => d.slot.startsWith("line-record:"))
          .map((d) => ({
            channel: "assignment" as const,
            kind: "set" as const,
            subject: d.subject,
            slot: "restored:" + d.slot,
            field: "restored:" + d.slot,
            value: jsonSnapshot.parse({
              restored: d.id,
              expenseId: changes.get(d.slot)!.value,
            }),
            actorKind: "member" as const,
            actorId: actor.userId,
          })),
      )
      .returning({ id: decision.id });
    ids.push(...restored.map((d) => d.id));
  }
  await assertCurrentOrderReferences(tx, ids);
  await recordChange(tx, { kind: "source", categories: ["expense"] });
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: row.id,
    action: "update",
    changes: undoEntryKey
      ? { undoLineReferenceCorrection: { from: null, to: undoEntryKey } }
      : {
          lineReferenceCorrection: {
            from: await digest(before),
            to: await digest(await history(tx, row.id, order.id)),
          },
        },
  });
}
