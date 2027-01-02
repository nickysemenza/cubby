import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import {
  type ShortcodeEntity,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { FOOD_EDIT_UNDO_SECTION } from "@cubby/schemas/food-edit-undo";
import { parseEntityRef } from "@cubby/schemas/identifiers";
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
  formatUndoConflictDetail,
  inspectLatestUndoableMerge,
  readWriteReceiptHeader,
  type UndoConflictMismatch,
  WriteReceiptUndoConflictError,
} from "~/server/db/write-recorder";
import { loadPurchaseMergeSeparation } from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import { undoMergeWriteReceipt } from "~/server/generic/merge/repo/write-recorder-invariants";
import {
  type EntityRef,
  lookupEntityLabels,
  resolveAllOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

const SHORTCODE_ENTITY_SET: ReadonlySet<string> = new Set(shortcodeEntities);

function asShortcodeEntity(
  kind: string | undefined,
): ShortcodeEntity | undefined {
  return kind && SHORTCODE_ENTITY_SET.has(kind)
    ? (kind as ShortcodeEntity)
    : undefined;
}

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

async function formatChangedRecords(
  db: Database,
  conflicts: readonly UndoConflictMismatch[],
) {
  const refs: EntityRef[] = [];
  for (const c of conflicts) {
    const entity = asShortcodeEntity(c.entityKind);
    if (entity && c.entityId) {
      refs.push(parseEntityRef(entity, c.entityId));
    }
  }
  const labels =
    refs.length > 0 ? await lookupEntityLabels(db, refs) : new Map();

  return conflicts.map((c) => {
    const entity = asShortcodeEntity(c.entityKind);
    const parsedCode = c.entityShortcode
      ? parseShortcode(c.entityShortcode)
      : null;
    const validRef =
      entity && parsedCode && parsedCode.type === entity
        ? {
            entity,
            id: parsedCode.shortcode,
            label: c.entityId
              ? (labels.get(entityRefKey(entity, c.entityId)) ?? null)
              : null,
          }
        : undefined;
    return {
      tableName: c.tableName,
      record:
        c.label ?? (c.detail ? `${c.tableName} (${c.detail})` : c.tableName),
      reason: c.reason,
      detail: formatUndoConflictDetail(c.reason),
      ...validRef,
      ...(c.blockingReceiptId
        ? { blockingReceiptId: c.blockingReceiptId }
        : {}),
      ...(c.changedColumns?.length ? { changedColumns: c.changedColumns } : {}),
    };
  });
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
  const base = { entity, id: shortcode };
  if (!roster.mergeUndo) {
    return {
      status: "unavailable",
      ...base,
      reason: `Merge undo is not available for ${roster.singular} records.`,
    };
  }

  const [survivorId] = await resolveAllOrThrow(db, entity, [shortcode]);
  const inspection = await inspectLatestUndoableMerge(db, entity, survivorId!);
  if (!inspection || inspection.status === "not_found") {
    return {
      status: "none",
      ...base,
      reason: "No merge receipt was found for this record.",
    };
  }

  const meta = {
    ...base,
    receiptId: inspection.receiptId,
    createdAt: inspection.createdAt.toISOString(),
  };
  if (inspection.status === "already_undone") {
    return {
      status: "already_undone",
      ...meta,
      undoneAt: inspection.undoneAt.toISOString(),
      reason: "This merge has already been undone.",
    };
  }
  if (inspection.status === "blocked") {
    return {
      status: "blocked",
      ...meta,
      reason: inspection.reason,
      changedRecords: await formatChangedRecords(db, inspection.conflicts),
    };
  }
  return {
    status: "undoable",
    ...meta,
    donorIds: await resolveDonorShortcodes(db, inspection.donorIds),
  };
}

export async function runUndoMerge(
  db: Database,
  input: UndoMergeInput,
  actor: ActorContext,
  requirePurchasePreview = false,
): Promise<UndoMergeOut> {
  const { entity, shortcode } = parseSubjectCode(input.id, input.entity);
  const roster = entityRoster[entity];
  const base = { entity, id: shortcode, receiptId: input.receiptId };
  if (!roster.mergeUndo) {
    return {
      status: "unavailable",
      ...base,
      reason: `Merge undo is not available for ${roster.singular} records.`,
    };
  }

  const [survivorId] = await resolveAllOrThrow(db, entity, [shortcode]);
  const header = await readWriteReceiptHeader(db, input.receiptId);
  if (!header || !header.sealedAt) {
    return {
      status: "refused",
      ...base,
      reason: "Merge receipt was not found.",
      changedRecords: [],
    };
  }
  if (header.section === FOOD_EDIT_UNDO_SECTION) {
    return {
      status: "refused",
      ...base,
      reason: "This receipt is a food-edit receipt, not a merge receipt.",
      changedRecords: [],
    };
  }
  if (header.entityKind !== entity || header.survivorId !== survivorId) {
    return {
      status: "refused",
      ...base,
      reason: "This merge receipt belongs to a different record.",
      changedRecords: [],
    };
  }

  try {
    const result =
      requirePurchasePreview && entity === "purchase"
        ? await (
            await loadPurchaseMergeSeparation()
          )(
            db,
            {
              kind: "merge",
              receiptId: header.id,
              survivorPurchaseId: parseEntityRef("purchase", survivorId).id,
            },
            actor,
            input.expectedState,
          )
        : await undoMergeWriteReceipt(db, input.receiptId, actor);
    return {
      status: "undone",
      ...base,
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
        ...base,
        reason: error.message,
        changedRecords: await formatChangedRecords(db, error.conflicts),
      };
    }
    throw error;
  }
}

export const mergeUndoHandlers = implementOperationDomain(mergeUndoContract, {
  undoMerge: (context, input) =>
    runUndoMerge(context.db, input, context.actorContext, true),
  latestUndoableMerge: (context, input) =>
    runLatestUndoableMerge(context.db, input),
});
