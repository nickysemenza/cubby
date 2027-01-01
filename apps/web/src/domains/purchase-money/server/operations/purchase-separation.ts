import type { ActorContext } from "@cubby/schemas/context";
import { entityRefKey } from "@cubby/schemas/entity";
import { publicImpactItemSchema } from "@cubby/schemas/entity-integrity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import type {
  DuplicateFoldUndoInput,
  PurchaseSeparationPreviewInput,
} from "@cubby/schemas/financial-booking";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";

import type { Database } from "~/server/db";
import {
  formatUndoConflictDetail,
  readWriteReceiptHeader,
  type UndoWriteReceiptResult,
  WriteReceiptUndoConflictError,
} from "~/server/db/write-recorder";
import { createAppError, createBlockedError } from "~/server/errors/app-error";
import { undoMergeWriteReceipt } from "~/server/generic/merge/repo/write-recorder-invariants";
import {
  lookupShortcodes,
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  prepareDuplicateFoldSeparation,
  undoDuplicateFold,
} from "../repo/duplicate-fold";
import {
  commitPurchaseSeparation,
  previewPurchaseSeparation,
  type PurchaseSeparationInverse,
  type PurchaseSeparationTarget,
} from "../repo/separation-preview";

type MergeTarget = Extract<PurchaseSeparationTarget, { kind: "merge" }>;
type FoldTarget = Extract<PurchaseSeparationTarget, { kind: "fold" }>;

function requireExpectedState(expectedState: string | undefined): string {
  if (expectedState !== undefined) return expectedState;
  throw createAppError(
    "INVALID_INPUT",
    "Preview this purchase separation and supply its expectedState.",
  );
}

function purchaseMergeInverse(
  target: MergeTarget,
  actor: ActorContext,
  onUndone?: (result: UndoWriteReceiptResult) => void,
): PurchaseSeparationInverse {
  const { receiptId, survivorPurchaseId } = target;
  async function readReceipt(tx: Database) {
    const header = await readWriteReceiptHeader(tx, receiptId);
    if (
      !header?.sealedAt ||
      header.entityKind !== "purchase" ||
      header.survivorId !== survivorPurchaseId
    )
      throw createAppError(
        "INVALID_INPUT",
        "This merge receipt does not belong to the selected purchase.",
      );
    return header;
  }
  return {
    prepare: async (tx) => {
      const header = await readReceipt(tx);
      if (header.undoneAt)
        throw createAppError(
          "RECORD_WORK_STALE",
          "This purchase merge has already been undone.",
        );
      return {
        donorPurchaseIds: header.donorIds.map((id) =>
          parseEntityId("purchase", id),
        ),
        revision: header,
      };
    },
    run: async (tx) => {
      const header = await readReceipt(tx);
      const result = await undoMergeWriteReceipt(tx, receiptId, actor);
      onUndone?.(result);
      return {
        restoredPurchaseIds: header.donorIds.map((id) =>
          parseEntityId("purchase", id),
        ),
        replayed: result.alreadyUndone,
      };
    },
  };
}

function purchaseFoldInverse(
  target: FoldTarget,
  purchaseId: PurchaseShortcode,
  actor: ActorContext,
): PurchaseSeparationInverse {
  const { reconcileId, survivorPurchaseId } = target;
  const input = { purchaseId, reconcileId };
  return {
    prepare: (tx) =>
      prepareDuplicateFoldSeparation(tx, survivorPurchaseId, input),
    run: async (tx) => {
      const result = await undoDuplicateFold(tx, input, actor);
      return {
        restoredPurchaseIds: await resolveAllOrThrow(
          tx,
          "purchase",
          result.restoredPurchaseIds,
        ),
        replayed: result.replayed,
      };
    },
  };
}

export async function runPreviewPurchaseSeparation(
  db: Database,
  input: PurchaseSeparationPreviewInput,
  actor: ActorContext,
) {
  const survivorPurchaseId = await resolveOrThrow(
    db,
    "purchase",
    input.purchaseId,
  );
  if ("reconcileId" in input) {
    const target = {
      kind: "fold",
      reconcileId: input.reconcileId.toLowerCase(),
      survivorPurchaseId,
    } satisfies FoldTarget;
    return previewPurchaseSeparation(
      db,
      target,
      actor,
      purchaseFoldInverse(target, input.purchaseId, actor),
    );
  }

  const target = {
    kind: "merge",
    receiptId: input.receiptId.toLowerCase(),
    survivorPurchaseId,
  } satisfies MergeTarget;
  try {
    return await previewPurchaseSeparation(
      db,
      target,
      actor,
      purchaseMergeInverse(target, actor),
    );
  } catch (error) {
    if (!(error instanceof WriteReceiptUndoConflictError)) throw error;
    throw createBlockedError(
      "RECORD_WORK_STALE",
      error.message,
      error.conflicts.map((conflict) => {
        const record = conflict.entityShortcode
          ? parseShortcode(conflict.entityShortcode)
          : null;
        return publicImpactItemSchema.parse({
          code: conflict.reason,
          effect: "block",
          label: record ? entityRoster[record.type].singular : "Related record",
          description: formatUndoConflictDetail(conflict.reason),
          total: 1,
          byTargetId: record ? { [record.shortcode]: 1 } : {},
        });
      }),
    );
  }
}

export async function commitPurchaseMergeSeparation(
  db: Database,
  target: MergeTarget,
  actor: ActorContext,
  expectedState: string | undefined,
): Promise<UndoWriteReceiptResult> {
  let undone: UndoWriteReceiptResult | undefined;
  const { replayed } = await commitPurchaseSeparation(
    db,
    target,
    actor,
    requireExpectedState(expectedState),
    purchaseMergeInverse(target, actor, (result) => {
      undone = result;
    }),
  );
  if (replayed)
    return {
      receiptId: target.receiptId,
      alreadyUndone: true,
      restoredRows: 0,
      deletedRows: 0,
      reinsertedRows: 0,
      restoredDecisions: 0,
      appendedDecisions: 0,
      tablesTouched: [],
    };
  if (!undone)
    throw new Error(
      "Committed purchase merge separation has no inverse result",
    );
  return undone;
}

export async function runCommitDuplicateFold(
  db: Database,
  input: DuplicateFoldUndoInput,
  actor: ActorContext,
) {
  const expectedState = requireExpectedState(input.expectedState);
  const target = {
    kind: "fold",
    reconcileId: input.reconcileId.toLowerCase(),
    survivorPurchaseId: await resolveOrThrow(db, "purchase", input.purchaseId),
  } satisfies FoldTarget;
  const { restoredPurchaseIds, replayed } = await commitPurchaseSeparation(
    db,
    target,
    actor,
    expectedState,
    purchaseFoldInverse(target, input.purchaseId, actor),
  );
  const codes = await lookupShortcodes(
    db,
    restoredPurchaseIds.map((id) => ({ entity: "purchase", id })),
  );
  return {
    purchaseId: input.purchaseId,
    restoredPurchaseIds: restoredPurchaseIds.map((id) =>
      parseShortcodeFor("purchase", codes.get(entityRefKey("purchase", id))),
    ),
    replayed,
  };
}
