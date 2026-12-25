import type { ActorContext } from "@cubby/schemas/context";
import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import {
  runEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { commitPurchaseImportOut } from "@cubby/schemas/purchase-import";
import { feedbackAuthority } from "@cubby/schemas/suggestion";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
import { acceptedOrders } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { purchaseDigestRow } from "~/domains/purchase/server/policy/purchase-points";
import { deletePurchases } from "~/domains/purchase/server/repo/purchase";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  expense,
  financialTransactionAllocation,
  purchase,
  run,
  runOperation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { kernelScaffold } from "~/server/entity-kernel/scaffolds";
import { getEntityConnections } from "~/server/generic/entity-links/repo/entity-edge-source";

const receipt = commitPurchaseImportOut.extend({
  auditIds: z.array(z.string()),
  undoDigest: z.string(),
});
const changed = () =>
  new Error(
    "This import has changed. Review the purchase and its linked records instead.",
  );

// Only a single, newly created booking is reversible. Fingerprint the original
// rows, including IDs and revisions, before any subsequent work can touch them.
async function bookingRows(
  db: Database,
  code: PurchaseShortcode,
  lock: boolean,
) {
  const q = getDb(db);
  const target = q
    .select()
    .from(purchase)
    .where(and(eq(purchase.shortcode, code), isNull(purchase.deletedAt)));
  const [record] = lock ? await target.for("update") : await target;
  if (!record || !record.runId) return null;
  const rows = q
    .select()
    .from(expense)
    .where(eq(expense.purchaseId, record.id))
    .orderBy(expense.id)
    .limit(26);
  const lines = lock ? await rows.for("update") : await rows;
  if (
    !lines.length ||
    lines.length > 25 ||
    lines.some((l) => l.deletedAt || l.cost === null)
  )
    return null;
  const digest = await sha256Hex(
    JSON.stringify([purchaseDigestRow(record), lines], (_, v: unknown) =>
      typeof v === "bigint" ? String(v) : v,
    ),
  );
  return { record, lines, digest };
}

export async function importUndoReceipt(
  db: Database,
  result: z.infer<typeof commitPurchaseImportOut>,
) {
  const [item] = result.items;
  if (
    result.items.length !== 1 ||
    item?.outcome !== "created" ||
    !item.purchaseId ||
    item.findingCount
  )
    return {};
  const rows = await bookingRows(db, item.purchaseId, false);
  return rows ? { undoDigest: rows.digest } : {};
}

async function eligible(
  db: Database,
  actor: ActorContext,
  partyId: LedgerPartyId,
  code: PurchaseShortcode,
  lock: boolean,
) {
  if (actor.agentId || actor.runId || actor.channel === "system") return null;
  const q = getDb(db);
  const rows = await bookingRows(db, code, lock);
  if (!rows) return null;
  const { record, lines, digest } = rows;
  if (!record.runId) return null;
  const commits = await q
    .select({
      result: runOperation.result,
      operationId: runOperation.operationId,
      code: run.shortcode,
    })
    .from(runOperation)
    .innerJoin(run, eq(run.id, runOperation.runId))
    .where(
      and(
        eq(run.id, runEntityId.parse(record.runId)),
        eq(run.actorUserId, actor.userId),
        eq(run.ledgerPartyId, partyId),
        eq(run.purpose, "file_import"),
        eq(run.status, "completed"),
        eq(runOperation.kind, "commit_purchase_import"),
        eq(runOperation.state, "completed"),
      ),
    )
    .limit(2);
  const [commit] = commits;
  if (!commit || commits.length !== 1) return null;
  const parsed = receipt.safeParse(commit.result);
  if (!parsed.success) return null;
  const { items, auditIds, undoDigest, runId, operationId } = parsed.data;
  if (
    undoDigest !== digest ||
    runId !== commit.code ||
    operationId !== commit.operationId ||
    items.length !== 1 ||
    items[0]?.outcome !== "created" ||
    items[0].purchaseId !== code
  )
    return null;
  const sources = await q
    .select({ id: acceptedOrders.id, party: acceptedOrders.ledgerPartyId })
    .from(acceptedOrders)
    .where(eq(acceptedOrders.purchaseId, record.id))
    .limit(2);
  const [source] = sources;
  if (sources.length !== 1 || source?.party !== partyId) return null;
  const ids = [record.id, ...lines.map((l) => l.id)];
  const evidence = z.object({
    kind: z.literal("evidence"),
    fact: z.object({
      kind: z.literal("orderObservation"),
      id: z.literal(source.id),
    }),
  });
  const [edited] = await q
    .select({ id: decision.id })
    .from(decision)
    .where(
      and(
        eq(decision.actorKind, "member"),
        inArray(decision.subject, [
          `purchase:${record.id}`,
          ...lines.map((l) => `expense:${l.id}`),
        ]),
      ),
    )
    .limit(1);
  if (edited) return null;
  // A member can also pin this purchase from the Email side.
  const [linked] = await q
    .select({ id: sql<string>`link.id` })
    .from(
      sql`${emailLinkDecisionsForPurchasesSql(sql`SELECT ${record.id}::uuid AS id`)} link`,
    )
    .where(
      sql`link.active AND link.authority=${feedbackAuthority.enum.member} AND link.decision=${emailPurchaseLinkState.enum.linked}`,
    )
    .limit(1);
  if (linked) return null;
  const audits = await q
    .select()
    .from(auditLog)
    .where(inArray(auditLog.entityId, ids))
    .limit(ids.length + 1);
  if (
    audits.length !== ids.length ||
    new Set(audits.map((a) => a.entityId)).size !== ids.length ||
    audits.some(
      (a) =>
        a.action !== "create" ||
        !auditIds.includes(a.id) ||
        !a.provenance?.inputs.some((i) => evidence.safeParse(i).success),
    )
  )
    return null;
  const [allocated] = await q
    .select({ id: financialTransactionAllocation.id })
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, record.id),
        isNull(financialTransactionAllocation.deletedAt),
      ),
    )
    .limit(1);
  if (allocated) return null;
  // The normal removal policy may detach links. This narrower action never should.
  for (const row of [record, ...lines]) {
    const { groups } = await getEntityConnections(
      db,
      { id: row.shortcode, operation: "delete", limitPerGroup: 1 },
      kernelScaffold,
    );
    if (
      groups.some(
        (g) =>
          g.direction === "incoming" &&
          !(
            row === record &&
            g.edgeKey === "Expense.purchaseId" &&
            g.count === lines.length
          ),
      )
    )
      return null;
  }
  return { lines, operationId, runId };
}

export async function previewImportUndo(
  db: Database,
  actor: ActorContext,
  partyId: LedgerPartyId,
  code: PurchaseShortcode,
) {
  const found = await eligible(db, actor, partyId, code, false);
  if (!found) return null;
  const { lines, operationId, runId } = found;
  return {
    operationId,
    runId,
    lineCount: lines.length,
    totalMinor: String(
      lines.reduce((sum, line) => sum + (line.cost ?? 0n), 0n),
    ),
  };
}

export async function undoImport(
  db: Database,
  actor: ActorContext,
  partyId: LedgerPartyId,
  input: { purchaseId: PurchaseShortcode; operationId: string; runId: string },
) {
  return withMoneyLock(db, async (tx) => {
    const found = await eligible(tx, actor, partyId, input.purchaseId, true);
    if (
      !found ||
      found.operationId !== input.operationId ||
      found.runId !== input.runId
    )
      throw changed();
    const codes = found.lines.map((l) =>
      parseShortcodeFor("expense", l.shortcode),
    );
    const { result } = await deleteExpensesWithPurchaseEffects(
      tx,
      codes,
      actor,
    );
    if (
      result.deleted !== codes.length ||
      !codes.every((id) => result.deletedIds.includes(id)) ||
      !result.newlyEmptyPurchaseIds.includes(input.purchaseId)
    )
      throw changed();
    const removed = await deletePurchases(tx, [input.purchaseId], actor);
    if (
      removed.deleted !== 1 ||
      removed.financialTransactionIds.length ||
      removed.detachedImageKeys.length
    )
      throw changed();
    return { removed: codes.length };
  });
}
