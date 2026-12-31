import { type ActorContext, systemActor } from "@cubby/schemas/context";
import {
  type ExpenseId,
  type PurchaseId,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import {
  SETTLEMENT_ADJUSTMENT_FIELD,
  type SettlementAdjustmentPlan,
} from "~/domains/purchase-money/server/policy/cross-store-merge";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import type { Database } from "~/server/db";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import { expense, purchase } from "~/server/db/retained-tables";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

const internalStep = ({ runId, receiptRunId }: ActorContext): ActorContext => ({
  ...systemActor(),
  ...(runId ? { runId } : {}),
  ...(receiptRunId ? { receiptRunId } : {}),
});

/** Reads the Expense id owned by this Purchase's `settlement-adjustment` slot, if active. */
export async function readSettlementAdjustmentExpenseId(
  tx: Database,
  purchaseId: PurchaseId,
): Promise<ExpenseId | null> {
  const [row] = await repositoryQueries(tx)
    .select({ value: decisionCurrentState.value })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, `purchase:${purchaseId}`),
        eq(decisionCurrentState.slot, SETTLEMENT_ADJUSTMENT_FIELD),
        eq(decisionCurrentState.kind, "set"),
      ),
    )
    .limit(1);
  const parsed = z.uuid().safeParse(row?.value);
  return parsed.success ? parseEntityId("expense", parsed.data) : null;
}

/** Creates, updates, or retires the single provenance-owned settlement adjustment Expense. */
export async function applySettlementAdjustment(
  tx: Database,
  input: {
    keeperId: PurchaseId;
    defaultTrade: (typeof purchase.$inferSelect)["defaultTrade"];
    adjustment: SettlementAdjustmentPlan;
    actor: ActorContext;
    softDeleteExpenses: (ids: readonly ExpenseId[], now: Date) => Promise<void>;
  },
): Promise<void> {
  const { keeperId, defaultTrade, adjustment, actor, softDeleteExpenses } =
    input;
  if (adjustment.action === "none") return;
  const q = repositoryQueries(tx);
  const now = new Date();

  if (adjustment.action === "create") {
    const created = await repositoryTransaction(tx, (innerTx) =>
      insertPayloadWithIdentity(innerTx, expense, "expense", {
        purchaseId: keeperId,
        name: "Settlement adjustment",
        date: adjustment.date,
        cost: adjustment.deltaMinor,
        lineKind: "other_adjustment",
        lineBasis: "item_line",
        economicRole: "vendor",
        costType: "services",
        trade: defaultTrade ?? "other",
        productId: null,
        productQuantity: null,
        productQuantityUnit: null,
        projectId: null,
        spendingCategoryId: null,
        bookingTransactionCode: null,
        future: false,
      }),
    );
    await q.insert(decision).values({
      channel: "assignment",
      subject: `purchase:${keeperId}`,
      slot: SETTLEMENT_ADJUSTMENT_FIELD,
      field: SETTLEMENT_ADJUSTMENT_FIELD,
      kind: "set",
      value: created.id,
      ...decisionActor(actor),
    });
    await logAuditEntry(tx, internalStep(actor), {
      entityKind: "expense",
      entityId: created.id,
      action: "create",
      changes: {
        purchaseId: { from: null, to: keeperId },
        cost: { from: null, to: adjustment.deltaMinor.toString() },
        lineKind: { from: null, to: "other_adjustment" },
      },
    });
    return;
  }

  const existingId = adjustment.existingExpenseId
    ? parseEntityId("expense", adjustment.existingExpenseId)
    : null;
  if (!existingId) return;

  if (adjustment.action === "update") {
    const [prior] = await q
      .select({ cost: expense.cost })
      .from(expense)
      .where(eq(expense.id, existingId));
    await q
      .update(expense)
      .set({ cost: adjustment.deltaMinor, updatedAt: now })
      .where(eq(expense.id, existingId));
    await logAuditEntry(tx, internalStep(actor), {
      entityKind: "expense",
      entityId: existingId,
      action: "update",
      changes: {
        cost: {
          from: prior?.cost?.toString() ?? null,
          to: adjustment.deltaMinor.toString(),
        },
      },
    });
    return;
  }

  await q
    .update(expense)
    .set({ deletedAt: now, updatedAt: now })
    .where(eq(expense.id, existingId));
  await softDeleteExpenses([existingId], now);
  await q.insert(decision).values({
    channel: "assignment",
    subject: `purchase:${keeperId}`,
    slot: SETTLEMENT_ADJUSTMENT_FIELD,
    field: SETTLEMENT_ADJUSTMENT_FIELD,
    kind: "release",
    value: null,
    ...decisionActor(actor),
  });
  await logAuditEntry(tx, internalStep(actor), {
    entityKind: "expense",
    entityId: existingId,
    action: "update",
    changes: { deletedAt: { from: null, to: now.toISOString() } },
  });
}
