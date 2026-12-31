import type { ActorContext } from "@cubby/schemas/context";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { sql } from "drizzle-orm";

import {
  type LatestUndoableMergeInput,
  type LatestUndoableMergeOut,
  mergeUndoContract,
  type UndoMergeInput,
  type UndoMergeOut,
} from "~/contracts/merge-undo.contract";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  inspectLatestUndoableMerge,
  inspectWriteReceiptUndo,
  type UndoConflictMismatch,
  WriteReceiptUndoConflictError,
} from "~/server/db/write-recorder";
import { createAppError } from "~/server/errors/app-error";
import { undoMergeWriteReceipt } from "~/server/generic/merge/repo/write-recorder-invariants";
import { resolveAllOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

function parseSubjectCode(
  code: string,
  declared?: ShortcodeEntity,
): { entity: ShortcodeEntity; shortcode: string } {
  const parsed = parseShortcode(code);
  if (!parsed) {
    throw createAppError("INVALID_INPUT", `Invalid entity shortcode: ${code}`);
  }
  const entity = parsed.type;
  if (declared && declared !== entity) {
    throw createAppError(
      "INVALID_INPUT",
      `Shortcode ${code} does not match declared entity ${declared}.`,
    );
  }
  return { entity, shortcode: parsed.shortcode };
}

function formatChangedRecords(conflicts: readonly UndoConflictMismatch[]) {
  return conflicts.map((c) => ({
    tableName: c.tableName,
    record:
      c.label ?? (c.detail ? `${c.tableName} (${c.detail})` : c.tableName),
    reason: c.reason,
    ...(c.blockingReceiptId ? { blockingReceiptId: c.blockingReceiptId } : {}),
    ...(c.changedColumns?.length
      ? { changedColumns: c.changedColumns.map((col) => col.column) }
      : {}),
  }));
}

async function resolveDonorShortcodes(
  db: Database,
  donorIds: readonly string[],
): Promise<string[]> {
  if (donorIds.length === 0) return [];
  const res = await getDb(db).execute<{
    id: string;
    shortcode: string | null;
  }>(sql`
    SELECT id, shortcode
    FROM "Entity"
    WHERE id = ANY(${uuidArrayParam(donorIds)})
  `);
  const byId = new Map(res.rows.map((r) => [r.id, r.shortcode]));
  return donorIds.flatMap((id) => {
    const code = byId.get(id);
    return code ? [code] : [];
  });
}

export async function runLatestUndoableMerge(
  db: Database,
  input: LatestUndoableMergeInput,
): Promise<LatestUndoableMergeOut> {
  const { entity, shortcode } = parseSubjectCode(input.id, input.entity);
  const roster = entityRoster[entity];
  if (!roster.mergeUndo) {
    return {
      status: "unavailable",
      entity,
      id: shortcode,
      reason: `Merge undo is not available for ${roster.singular} records.`,
    };
  }

  const [survivorId] = await resolveAllOrThrow(db, entity, [shortcode]);
  const inspection = await inspectLatestUndoableMerge(db, entity, survivorId!);
  if (!inspection || inspection.status === "not_found") {
    return {
      status: "none",
      entity,
      id: shortcode,
      reason: `No recorded merge receipt was found for ${shortcode}.`,
    };
  }

  if (inspection.status === "already_undone") {
    return {
      status: "already_undone",
      entity,
      id: shortcode,
      receiptId: inspection.receiptId,
      createdAt: inspection.createdAt.toISOString(),
      undoneAt: inspection.undoneAt.toISOString(),
      reason: `Latest merge receipt ${inspection.receiptId} for ${shortcode} has already been undone.`,
    };
  }

  if (inspection.status === "blocked") {
    return {
      status: "blocked",
      entity,
      id: shortcode,
      receiptId: inspection.receiptId,
      createdAt: inspection.createdAt.toISOString(),
      reason: inspection.reason,
      changedRecords: formatChangedRecords(inspection.conflicts),
    };
  }

  const donorShortcodes = await resolveDonorShortcodes(db, inspection.donorIds);
  return {
    status: "undoable",
    entity,
    id: shortcode,
    receiptId: inspection.receiptId,
    createdAt: inspection.createdAt.toISOString(),
    donorIds: donorShortcodes,
  };
}

export async function runUndoMerge(
  db: Database,
  input: UndoMergeInput,
  actor: ActorContext,
): Promise<UndoMergeOut> {
  const { entity, shortcode } = parseSubjectCode(input.id, input.entity);
  const roster = entityRoster[entity];
  if (!roster.mergeUndo) {
    return {
      status: "unavailable",
      entity,
      id: shortcode,
      receiptId: input.receiptId,
      reason: `Merge undo is not available for ${roster.singular} records.`,
    };
  }

  const [survivorId] = await resolveAllOrThrow(db, entity, [shortcode]);
  const precheck = await inspectWriteReceiptUndo(db, input.receiptId);
  if (precheck.status === "not_found") {
    return {
      status: "refused",
      entity,
      id: shortcode,
      receiptId: input.receiptId,
      reason: precheck.reason,
      changedRecords: [],
    };
  }
  if (precheck.entityKind !== entity || precheck.survivorId !== survivorId) {
    return {
      status: "refused",
      entity,
      id: shortcode,
      receiptId: input.receiptId,
      reason: `Merge receipt ${input.receiptId} does not belong to ${shortcode}.`,
      changedRecords: [],
    };
  }

  try {
    const result = await undoMergeWriteReceipt(db, input.receiptId, actor);
    return {
      status: "undone",
      entity,
      id: shortcode,
      receiptId: result.receiptId,
      alreadyUndone: result.alreadyUndone,
      restoredRows: result.restoredRows,
      deletedRows: result.deletedRows,
      reinsertedRows: result.reinsertedRows,
      restoredDecisions: result.restoredDecisions,
      appendedDecisions: result.appendedDecisions,
    };
  } catch (error) {
    if (error instanceof WriteReceiptUndoConflictError) {
      return {
        status: "refused",
        entity,
        id: shortcode,
        receiptId: input.receiptId,
        reason: error.message,
        changedRecords: formatChangedRecords(error.conflicts),
      };
    }
    throw error;
  }
}

export const mergeUndoHandlers = implementOperationDomain(mergeUndoContract, {
  undoMerge: (context, input) =>
    runUndoMerge(context.db, input, context.actorContext),
  latestUndoableMerge: (context, input) =>
    runLatestUndoableMerge(context.db, input),
});
