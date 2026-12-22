import {
  browserRepairUndoRecord,
  type RunRepairWrite,
} from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import { decisionChannel } from "@cubby/schemas/field-provenance";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type RunId,
  type UserId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, type SQL } from "drizzle-orm";
import { z } from "zod";

import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import { readRunItemizations } from "~/domains/purchase-money/server/repo/purchase-itemization";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decisionCurrentState, run } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { jsonSnapshot } from "~/server/lib/canonical-json";

/**
 * The receipts of a repair Run's direct writes, except itemizations, which
 * keep their own. One Decision slot holds one receipt: `set` once written,
 * `none` with the same receipt once undone.
 */
const SUBJECT = "repairWrite";
const repairWrite = z.object({
  receiptRef: z.string(),
  kind: z.literal("save_order_page"),
  runId: z.string(),
  requestKey: z.string(),
  requestDigest: z.string(),
  generation: z.string(),
  /** The page that proved the write, the read that stored it, and the model
   * of the Run. */
  pageRef: z.string(),
  commandId: z.string(),
  model: z.string().nullable(),
  purchaseId: z.string(),
  /** What the write replaced and what it left, for undo to compare. */
  undo: browserRepairUndoRecord,
});
export type RepairWrite = z.output<typeof repairWrite>;

async function findRepairWrite(tx: Database, where: SQL | undefined) {
  const rows = await repositoryQueries(tx)
    .select({
      kind: decisionCurrentState.kind,
      value: decisionCurrentState.value,
    })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.subjectType, SUBJECT),
        eq(decisionCurrentState.channel, decisionChannel.enum.assignment),
        where,
      ),
    )
    .orderBy(desc(decisionCurrentState.at), desc(decisionCurrentState.slot));
  return rows.map(({ kind, value }) => ({
    receipt: repairWrite.parse(value),
    undone: kind === "none",
  }));
}

/** What this Run already wrote under a request key, whatever it touched. */
export const readRepairRequest = async (
  tx: Database,
  runId: RunId,
  requestKey: string,
) =>
  (await findRepairWrite(tx, eq(decisionCurrentState.subjectKey, runId))).find(
    ({ receipt }) => receipt.requestKey === requestKey,
  );

export const readPurchaseRepairWrite = async (
  tx: Database,
  purchaseId: PurchaseId,
  receiptRef: string,
) =>
  (await findRepairWrite(tx, undefined)).find(
    ({ receipt }) =>
      receipt.receiptRef === receiptRef && receipt.purchaseId === purchaseId,
  );

/** Everything a repair Run changed directly, for its member to undo. */
export async function readRunRepairWrites(
  db: Database,
  runId: RunId,
  owner?: UserId,
): Promise<RunRepairWrite[]> {
  if (owner) {
    const [own] = await repositoryQueries(db)
      .select({ id: run.id })
      .from(run)
      .where(and(eq(run.id, runId), eq(run.actorUserId, owner)));
    if (!own) return [];
  }
  const [itemizations, pages] = await Promise.all([
    readRunItemizations(db, runId),
    findRepairWrite(db, eq(decisionCurrentState.subjectKey, runId)),
  ]);
  return [
    ...itemizations,
    ...pages.map(({ receipt, undone }) => ({
      kind: receipt.kind,
      receiptRef: receipt.receiptRef,
      purchaseShortcode: parseShortcodeFor(
        "purchase",
        receipt.undo.purchaseShortcode ?? "",
      ),
      orderId: receipt.undo.after?.orderId ?? "",
      undone,
    })),
  ];
}

async function fileReceipt(
  tx: Database,
  actor: ActorContext,
  receipt: RepairWrite,
  kind: "set" | "none",
) {
  await repositoryQueries(tx)
    .insert(decision)
    .values({
      channel: "assignment",
      kind,
      subject: `${SUBJECT}:${receipt.runId}`,
      slot: `${receipt.requestKey}:${receipt.purchaseId}`,
      field: SUBJECT,
      value: jsonSnapshot.parse(receipt),
      ...decisionActor(actor),
    });
  await logAuditEntry(tx, actor, {
    entityKind: "purchase",
    entityId: parseEntityId("purchase", receipt.purchaseId),
    action: "update",
    changes: {
      repairWrite:
        kind === "set"
          ? { from: null, to: receipt.receiptRef }
          : { from: receipt.receiptRef, to: null },
    },
  });
}

export async function recordRepairWrite(
  tx: Database,
  actor: ActorContext,
  write: Omit<RepairWrite, "receiptRef">,
): Promise<RepairWrite> {
  const receipt = {
    ...write,
    receiptRef: `repair_${crypto.randomUUID().replaceAll("-", "")}`,
  };
  await fileReceipt(tx, actor, receipt, "set");
  return receipt;
}

export const recordRepairUndo = (
  tx: Database,
  actor: ActorContext,
  receipt: RepairWrite,
) => fileReceipt(tx, actor, receipt, "none");
