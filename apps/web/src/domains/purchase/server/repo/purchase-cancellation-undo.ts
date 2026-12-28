import type { ActorContext } from "@cubby/schemas/context";
import { expenseShortcode } from "@cubby/schemas/identifiers";
import { fxStatusSchema } from "@cubby/schemas/money";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { expenseReceiptRow } from "~/domains/expense/server/repo/helpers";
import { updatePurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { hasCompleteCancellationOffsets } from "~/domains/purchase-money/server/policy/cancellation-offsets";
import { purchaseDigestRow } from "~/domains/purchase/server/policy/purchase-points";
import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import {
  auditLog,
  expense,
  financialTransactionAllocation,
  ledgerSourceClaim,
  purchase,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  decodeAuditCursor,
  encodeAuditCursor,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { readFoldSources } from "./purchase-fold-evidence";

type Purchase = typeof purchase.$inferSelect;

const cancellationReceipt = z.object({
  evidence: z.hash("sha256"),
  previousStatedTotalMinor: z
    .string()
    .regex(/^-?\d+$/u)
    .nullable(),
  previousFxStatus: fxStatusSchema.nullable().optional(),
  pairs: z
    .array(
      z.object({ originalId: expenseShortcode, reversalId: expenseShortcode }),
    )
    .min(1)
    .max(500),
});

/** Read under the money lock at correction and again before undo. */
export async function readPurchaseUndoEvidence(
  tx: DrizzleTransaction,
  row: Purchase,
) {
  const lines = await tx
    .select()
    .from(expense)
    .where(eq(expense.purchaseId, row.id))
    .orderBy(asc(expense.id));
  const [allocations, claims, orders] = await Promise.all([
    tx
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.purchaseId, row.id))
      .orderBy(asc(financialTransactionAllocation.id)),
    lines.length
      ? tx
          .select()
          .from(ledgerSourceClaim)
          .where(
            inArray(
              ledgerSourceClaim.expenseId,
              lines.map((line) => line.id),
            ),
          )
          .orderBy(asc(ledgerSourceClaim.id))
      : [],
    readFoldSources(databaseForTransaction(tx), [row.id]),
  ]);
  return {
    orders,
    lines: lines.filter((line) => line.deletedAt === null),
    hasSettlement: allocations.some(
      (allocation) => allocation.deletedAt === null,
    ),
    digest: await sha256CanonicalJson(
      jsonSnapshot.parse({
        row: purchaseDigestRow(row),
        lines: lines.map(expenseReceiptRow),
        allocations,
        claims,
        orders,
      }),
    ),
  };
}

export async function manualCancellationReceipt(
  tx: DrizzleTransaction,
  before: Purchase,
  after: Purchase,
  pairs: z.input<typeof cancellationReceipt>["pairs"],
  fxOverridden: boolean,
) {
  return {
    pairs,
    previousStatedTotalMinor: before.statedTotal?.toString() ?? null,
    previousFxStatus: fxOverridden ? before.fxStatus : undefined,
    evidence: (await readPurchaseUndoEvidence(tx, after)).digest,
  };
}

function staleCancellation() {
  return createAppError(
    "RECORD_WORK_STALE",
    "This manual cancellation cannot be undone because its receipt or purchase evidence is no longer current.",
  );
}

/** Undo only the pairs installed by the selected cancellation audit entry. */
export async function undoManualCancellation(
  tx: DrizzleTransaction,
  row: Purchase,
  entryKey: string,
  actor: ActorContext,
) {
  if (row.lifecycleDisposition !== "cancelled" || row.statedTotal !== 0n)
    throw staleCancellation();
  let auditId: string;
  try {
    auditId = z.uuid().parse(decodeAuditCursor(entryKey).id);
  } catch {
    throw staleCancellation();
  }
  const entries = await tx
    .select({
      id: auditLog.id,
      createdAt: auditLog.createdAt,
      changes: auditLog.changes,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.entityKind, "purchase"),
        eq(auditLog.entityId, row.id),
        eq(auditLog.action, "update"),
        sql`(${auditLog.id} = ${auditId}
        OR ${auditLog.changes}->'undoCancellation'->>'to' = ${entryKey})`,
      ),
    )
    .limit(2);
  const [entry] = entries;
  const receipt = cancellationReceipt.safeParse(
    entry?.changes?.manualCancellation?.to,
  );
  if (
    entries.length !== 1 ||
    !entry ||
    entry.id !== auditId ||
    encodeAuditCursor(entry) !== entryKey ||
    !receipt.success
  )
    throw staleCancellation();

  const evidence = await readPurchaseUndoEvidence(tx, row);
  if (
    evidence.digest !== receipt.data.evidence ||
    evidence.hasSettlement ||
    !hasCompleteCancellationOffsets(evidence.lines)
  )
    throw staleCancellation();

  const byCode = new Map(evidence.lines.map((line) => [line.shortcode, line]));
  const unpair = receipt.data.pairs.map(({ originalId, reversalId }) => {
    const original = byCode.get(originalId);
    const reversal = byCode.get(reversalId);
    if (!original || !reversal || reversal.offsetsExpenseId !== original.id)
      throw staleCancellation();
    return { id: reversal.id, values: { offsetsExpenseId: null } };
  });
  const { previousFxStatus, previousStatedTotalMinor } = receipt.data;
  const db = databaseForTransaction(tx);
  await updatePurchaseEventRecords(db, "expense", unpair, actor);
  await updatePurchaseEventRecords(
    db,
    "purchase",
    [
      {
        id: row.id,
        values: {
          lifecycleDisposition: "active",
          statedTotal:
            previousStatedTotalMinor === null
              ? null
              : BigInt(previousStatedTotalMinor),
          fxStatus: previousFxStatus,
        },
      },
    ],
    actor,
  );
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: row.id,
    action: "update",
    changes: { undoCancellation: { from: null, to: entryKey } },
  });
}
