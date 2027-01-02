import type { ActorContext } from "@cubby/schemas/context";
import type { ExpenseId, InventoryId } from "@cubby/schemas/identifiers";
import type { InventoryOwnershipSelection } from "@cubby/schemas/inventory-ownership";
import { and, asc, eq } from "drizzle-orm";

import { readExpenseById } from "~/domains/expense/server/repo/crud";
import { replaceExpenseAttributionRole } from "~/domains/expense/server/repo/expense-attribution";
import {
  assertInventoryShelfCareOwnerChangeAllowed,
  type InventoryRawOwnership,
} from "~/domains/inventory/server/repo/slot";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { updateAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  amountToColumns,
  parseInventoryAmount,
} from "~/server/db/helpers/transform";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import {
  expense,
  expenseAttribution,
  inventoryEntry,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  type AuditEntryInput,
  computeChanges,
  logAuditEntry,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { inventoryAuditRow, inventoryAuditUpdate } from "./helpers";
import {
  assertInventoryShelfCareHasExplicitOwner,
  assertNoArchivedInventoryShelfReminders,
  assertNoUndatedInventoryShelfReminders,
  emptyInventoryShelfCare,
  hasInventoryShelfPrivateCare,
  loadInventoryShelfCare,
  mergeInventoryShelfCare,
  saveInventoryShelfCare,
  splitInventoryShelfCare,
} from "./inventory-shelf-care";
import {
  assertIndividualOwner,
  loadEffectiveInventoryOwnership,
} from "./ownership";
import { sumStockQuantities } from "./stock-quantity";

type InventoryOwnershipRow = InventoryRawOwnership &
  Pick<typeof inventoryEntry.$inferSelect, "id" | "productId">;

export async function assertInventoryShelfOwnerUnchanged(
  tx: DrizzleTransaction,
  before: InventoryOwnershipRow,
  after: InventoryOwnershipRow,
): Promise<void> {
  if (
    before.ownershipMode === after.ownershipMode &&
    before.ownerLedgerPartyId === after.ownerLedgerPartyId
  )
    return;
  await assertNoArchivedInventoryShelfReminders(tx, [before.id]);
  const care = (await loadInventoryShelfCare(tx, [before.id])).get(before.id);
  assertInventoryShelfCareHasExplicitOwner(after.ownershipMode, care);
  assertInventoryShelfCareOwnerChangeAllowed(
    hasInventoryShelfPrivateCare(care) &&
      before.ownerLedgerPartyId !== after.ownerLedgerPartyId,
  );
}

const withInventoryOwnershipWrite = async <Result>(
  db: Database,
  confirm: (tx: DrizzleTransaction) => Promise<Result>,
): Promise<Result> =>
  withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    return confirm(tx);
  });

const resolveRawOwnership = async (
  tx: DrizzleTransaction,
  selection: InventoryOwnershipSelection,
): Promise<InventoryRawOwnership> => {
  const ownerLedgerPartyId =
    selection.mode === "explicit" && selection.ownerId
      ? await resolveOrThrow(tx, "ledgerParty", selection.ownerId)
      : null;
  const ownership = {
    ownershipMode: selection.mode,
    ownerLedgerPartyId,
  };
  if (ownerLedgerPartyId) {
    await assertIndividualOwner(tx, ownerLedgerPartyId);
  }
  return ownership;
};

export const applyInventoryOwnershipInTransaction = async (
  tx: DrizzleTransaction,
  id: InventoryId,
  ownership: InventoryRawOwnership,
  quantity: number | undefined,
  actor: ActorContext,
  options?: { refuseFold?: string },
): Promise<InventoryId[]> => {
  // The gate before the slot locks: a folded entry is reported removed.
  await enterRemovalGate(tx);
  const [sourceSlot] = await tx
    .select({
      productId: inventoryEntry.productId,
      locationId: inventoryEntry.locationId,
      placement: inventoryEntry.placement,
    })
    .from(inventoryEntry)
    .where(and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)))
    .limit(1);
  if (!sourceSlot) {
    throw createAppError("INVENTORY_NOT_FOUND", "Inventory entry not found");
  }

  // Lock the complete physical slot in ID order. Opposite-direction transfers
  // therefore acquire the same rows in the same order, and every amount used
  // below reflects mutations that committed before this transfer acquired them.
  const lockedSlotRows = await tx
    .select()
    .from(inventoryEntry)
    .where(
      and(
        eq(inventoryEntry.productId, sourceSlot.productId),
        eq(inventoryEntry.locationId, sourceSlot.locationId),
        eq(inventoryEntry.placement, sourceSlot.placement),
        notDeleted(inventoryEntry),
      ),
    )
    .orderBy(asc(inventoryEntry.id))
    .for("update");
  const source = lockedSlotRows.find((row) => row.id === id);
  if (!source) {
    throw createAppError(
      "INVENTORY_STALE",
      "Inventory changed during ownership reassignment. Refresh and try again.",
    );
  }
  const sourceAmount = parseInventoryAmount(source);
  const transferValue = quantity ?? sourceAmount.value;
  if (transferValue > sourceAmount.value) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cannot reassign ${transferValue}; only ${sourceAmount.value} is available.`,
    );
  }
  if (
    source.ownershipMode === ownership.ownershipMode &&
    source.ownerLedgerPartyId === ownership.ownerLedgerPartyId
  ) {
    return [source.id];
  }

  const target = lockedSlotRows.find(
    (row) =>
      row.ownershipMode === ownership.ownershipMode &&
      row.ownerLedgerPartyId === ownership.ownerLedgerPartyId,
  );
  if (target && options?.refuseFold) {
    throw createAppError("CONSTRAINT_VIOLATION", options.refuseFold);
  }
  if (piPublicationCheck() && (target || quantity !== undefined))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Confirming ownership must leave the leased inventory entry intact.",
    );
  const fullTransfer = transferValue === sourceAmount.value;
  const movedAmount = { value: transferValue, unit: sourceAmount.unit };
  const careIds = target ? [source.id, target.id] : [source.id];
  await assertNoArchivedInventoryShelfReminders(tx, careIds);
  const care = await loadInventoryShelfCare(tx, careIds);
  const sourceCare = care.get(source.id);
  if (fullTransfer) {
    assertInventoryShelfCareHasExplicitOwner(
      ownership.ownershipMode,
      sourceCare,
    );
    assertInventoryShelfCareOwnerChangeAllowed(
      hasInventoryShelfPrivateCare(sourceCare),
    );
  }
  if (target || !fullTransfer) {
    await assertNoUndatedInventoryShelfReminders(tx, careIds);
  }
  const { remaining: remainingCare, moved } = splitInventoryShelfCare(
    sourceCare,
    sourceAmount,
    transferValue,
  );
  if (!fullTransfer) {
    assertInventoryShelfCareHasExplicitOwner(ownership.ownershipMode, moved);
    assertInventoryShelfCareOwnerChangeAllowed(!!moved?.reminders.length);
  }
  // On a partial transfer between owners, the original notes stay with the source.
  const movedCare = !fullTransfer && moved ? { ...moved, notes: null } : moved;
  const audit: AuditEntryInput[] = [];
  const resultIds: InventoryId[] = [];

  if (target) {
    const targetAmount = parseInventoryAmount(target);
    if (targetAmount.unit !== sourceAmount.unit) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot combine ${sourceAmount.unit} with ${targetAmount.unit}; reconcile the units first.`,
      );
    }
    const mergedCare = mergeInventoryShelfCare(
      care.get(target.id),
      targetAmount,
      movedCare,
      movedAmount,
    );
    const nextTargetAmount = {
      value: sumStockQuantities(targetAmount.value, transferValue),
      unit: targetAmount.unit,
    };
    const updatedTarget = await updateAndReturn(
      tx,
      inventoryEntry,
      amountToColumns(nextTargetAmount),
      eq(inventoryEntry.id, target.id),
    );
    if (mergedCare) await saveInventoryShelfCare(tx, target.id, mergedCare);
    const changes = computeChanges(
      inventoryAuditRow(target),
      inventoryAuditRow(updatedTarget),
      ["amount"],
    );
    audit.push(inventoryAuditUpdate(target.id, changes));
    resultIds.push(target.id);
  } else if (fullTransfer) {
    const updated = await updateAndReturn(
      tx,
      inventoryEntry,
      ownership,
      eq(inventoryEntry.id, source.id),
    );
    const changes = computeChanges(source, updated, [
      "ownershipMode",
      "ownerLedgerPartyId",
    ]);
    audit.push(inventoryAuditUpdate(source.id, changes));
    resultIds.push(source.id);
  } else {
    const created = await insertWithShortcode(tx, "inventory", {
      productId: source.productId,
      locationId: source.locationId,
      placement: source.placement,
      verifiedAt: source.verifiedAt,
      sourceExpenseId: source.sourceExpenseId,
      sourcePurchaseId: source.sourcePurchaseId,
      ...ownership,
      ...amountToColumns(movedAmount),
    });
    if (movedCare) await saveInventoryShelfCare(tx, created.id, movedCare);
    audit.push({
      entityKind: "inventory",
      entityId: created.id,
      action: "create",
    });
    resultIds.push(created.id);
  }

  if (fullTransfer && target) {
    await tx.delete(inventoryEntry).where(eq(inventoryEntry.id, source.id));
    await cascadeRemoval(tx, {
      entity: "inventory",
      ids: [source.id],
      audit: { into: audit },
    });
  } else if (transferValue < sourceAmount.value) {
    const remaining = {
      value: sumStockQuantities(sourceAmount.value, -transferValue),
      unit: sourceAmount.unit,
    };
    const updatedSource = await updateAndReturn(
      tx,
      inventoryEntry,
      amountToColumns(remaining),
      eq(inventoryEntry.id, source.id),
    );
    if (remainingCare !== sourceCare) {
      await saveInventoryShelfCare(
        tx,
        source.id,
        remainingCare ?? emptyInventoryShelfCare,
      );
    }
    const changes = computeChanges(
      inventoryAuditRow(source),
      inventoryAuditRow(updatedSource),
      ["amount"],
    );
    audit.push(inventoryAuditUpdate(source.id, changes));
    resultIds.unshift(source.id);
  }
  await logAuditEntries(tx, actor, audit);
  return resultIds;
};

export const setInventoryOwnership = async (
  db: Database,
  id: InventoryId,
  selection: InventoryOwnershipSelection,
  quantity: number | undefined,
  actor: ActorContext,
): Promise<InventoryId[]> =>
  await withInventoryOwnershipWrite(db, async (tx) =>
    applyInventoryOwnershipInTransaction(
      tx,
      id,
      await resolveRawOwnership(tx, selection),
      quantity,
      actor,
    ),
  );

const loadConfirmedInventoryOwner = async (
  tx: DrizzleTransaction,
  id: InventoryId,
  expectedEvidenceFingerprint: string,
  missingOwnerMessage: string,
  beforeEvidence?: (row: typeof inventoryEntry.$inferSelect) => Promise<void>,
) => {
  const [row] = await tx
    .select()
    .from(inventoryEntry)
    .where(and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)))
    .limit(1);
  if (!row) {
    throw createAppError("INVENTORY_NOT_FOUND", "Inventory entry not found");
  }
  await beforeEvidence?.(row);
  const effective = (await loadEffectiveInventoryOwnership(tx, [row])).get(id);
  if (
    !effective ||
    effective.evidenceFingerprint !== expectedEvidenceFingerprint
  ) {
    throw createAppError(
      "INVENTORY_STALE",
      "Ownership evidence changed before confirmation. Refresh and review it again.",
    );
  }
  if (!effective.effectiveOwner) {
    throw createAppError("CONSTRAINT_VIOLATION", missingOwnerMessage);
  }
  const ownerId = await resolveOrThrow(
    tx,
    "ledgerParty",
    effective.effectiveOwner.id,
  );
  await assertIndividualOwner(tx, ownerId);
  return {
    row,
    effective,
    ownerId,
    ownerShortcode: effective.effectiveOwner.id,
  };
};

export const confirmInventoryOwnership = async (
  db: Database,
  id: InventoryId,
  expectedEvidenceFingerprint: string,
  quantity: number | undefined,
  actor: ActorContext,
): Promise<InventoryId[]> =>
  await withInventoryOwnershipWrite(db, async (tx) => {
    const { row, effective, ownerId } = await loadConfirmedInventoryOwner(
      tx,
      id,
      expectedEvidenceFingerprint,
      "There is no individual owner to confirm.",
    );
    const scoped = piPublicationCheck();
    if (actor.agentId?.startsWith("pi:") && !scoped)
      throw createAppError(
        "RUN_CONTROL_REFUSED",
        "The Run has no approved record assignment.",
      );
    if (scoped) {
      const sources = effective.evidence?.expenseIds;
      if (
        effective.source !== "inherited_beneficiary" ||
        sources?.length !== 1 ||
        !sources[0]
      )
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "Ownership needs one acquisition Expense with a recorded beneficiary.",
        );
      const source = await resolveOrThrow(tx, "expense", sources[0]);
      const beneficiaries = await tx
        .select({ owner: expenseAttribution.ledgerPartyId })
        .from(expenseAttribution)
        .innerJoin(expense, eq(expense.id, expenseAttribution.expenseId))
        .where(
          and(
            eq(expenseAttribution.expenseId, source),
            eq(expense.productId, row.productId),
            notDeleted(expense),
            eq(expenseAttribution.role, "beneficiary"),
            notDeleted(expenseAttribution),
          ),
        )
        .limit(2);
      if (beneficiaries.length !== 1 || beneficiaries[0]?.owner !== ownerId)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "The recorded beneficiary must match the current inventory owner.",
        );
      await scoped([id, source]);
    }
    return await applyInventoryOwnershipInTransaction(
      tx,
      id,
      {
        ownershipMode: "explicit",
        ownerLedgerPartyId: ownerId,
      },
      quantity,
      actor,
    );
  });

export const confirmInventoryExpenseBeneficiary = async (
  db: Database,
  inventoryId: InventoryId,
  expenseId: ExpenseId,
  expectedEvidenceFingerprint: string,
  actor: ActorContext,
) =>
  await withInventoryOwnershipWrite(db, async (tx) => {
    const { ownerShortcode } = await loadConfirmedInventoryOwner(
      tx,
      inventoryId,
      expectedEvidenceFingerprint,
      "There is no individual inventory owner to record as the beneficiary.",
      async (inventory) => {
        const [targetExpense] = await tx
          .select({ productId: expense.productId })
          .from(expense)
          .where(and(eq(expense.id, expenseId), notDeleted(expense)))
          .limit(1);
        if (!targetExpense) {
          throw createAppError("EXPENSE_NOT_FOUND", "Expense not found");
        }
        if (targetExpense.productId !== inventory.productId) {
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "The selected expense must reference the inventory entry's product.",
          );
        }
      },
    );

    const before = await readExpenseById(tx, expenseId);
    const beneficiaries = [{ partyId: ownerShortcode, weight: 1 }] as const;
    await replaceExpenseAttributionRole(
      tx,
      expenseId,
      "beneficiary",
      beneficiaries,
    );
    const after = await readExpenseById(tx, expenseId);
    const changes = computeChanges(before, after, ["beneficiaries"]);
    if (changes) {
      await logAuditEntry(tx, actor, {
        entityKind: "expense",
        entityId: expenseId,
        action: "update",
        changes,
      });
    }
    return { beneficiaries: [...beneficiaries] };
  });
