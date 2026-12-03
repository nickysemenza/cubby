import type { ActorContext } from "@cubby/schemas/context";
import type { ExpenseId, InventoryId } from "@cubby/schemas/identifiers";
import type { InventoryOwnershipSelection } from "@cubby/schemas/inventory-ownership";
import { and, asc, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { updateAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import {
  amountToColumns,
  parseInventoryAmount,
} from "~/server/db/helpers/transform";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import {
  expense,
  expenseAttribution,
  inventoryEntry,
} from "~/server/db/schema";
import { readExpenseById } from "~/server/domains/expense/repo/crud";
import { replaceExpenseAttributionRole } from "~/server/domains/expense/repo/expense-attribution";
import {
  assertValidRawInventoryOwnership,
  type InventoryRawOwnership,
} from "~/server/domains/inventory/repo/slot";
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
import { enterWriteTransaction } from "~/server/kernel/gate";

import { inventoryAuditRow } from "./helpers";
import {
  assertIndividualOwner,
  loadEffectiveInventoryOwnership,
} from "./ownership";

const withOwnershipConfirmation = async <Result>(
  db: Database,
  confirm: (tx: DrizzleTransaction) => Promise<Result>,
): Promise<Result> =>
  withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "member" });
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
  assertValidRawInventoryOwnership(ownership);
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
  if (piPublicationCheck() && (target || quantity !== undefined))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Confirming ownership must leave the leased inventory entry intact.",
    );
  const movedAmount = { value: transferValue, unit: sourceAmount.unit };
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
    const nextTargetAmount = {
      value: targetAmount.value + transferValue,
      unit: targetAmount.unit,
    };
    const updatedTarget = await updateAndReturn(
      tx,
      inventoryEntry,
      amountToColumns(nextTargetAmount),
      eq(inventoryEntry.id, target.id),
    );
    const changes = computeChanges(
      inventoryAuditRow(target),
      inventoryAuditRow(updatedTarget),
      ["amount"],
    );
    const targetAudit: AuditEntryInput = {
      entityKind: "inventory",
      entityId: target.id,
      action: "update",
    };
    if (changes) targetAudit.changes = changes;
    audit.push(targetAudit);
    resultIds.push(target.id);
  } else if (transferValue === sourceAmount.value) {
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
    const ownershipAudit: AuditEntryInput = {
      entityKind: "inventory",
      entityId: source.id,
      action: "update",
    };
    if (changes) ownershipAudit.changes = changes;
    audit.push(ownershipAudit);
    resultIds.push(source.id);
  } else {
    const created = await insertWithShortcode(tx, "inventory", {
      productId: source.productId,
      locationId: source.locationId,
      placement: source.placement,
      ...ownership,
      ...amountToColumns(movedAmount),
    });
    audit.push({
      entityKind: "inventory",
      entityId: created.id,
      action: "create",
    });
    resultIds.push(created.id);
  }

  if (transferValue === sourceAmount.value && target) {
    const removed = await tx
      .delete(inventoryEntry)
      .where(eq(inventoryEntry.id, source.id))
      .returning();
    await cascadeRemoval(tx, {
      entity: "inventory",
      ids: [source.id],
      audit: { into: audit },
      removed,
    });
  } else if (transferValue < sourceAmount.value) {
    const remaining = {
      value: sourceAmount.value - transferValue,
      unit: sourceAmount.unit,
    };
    const updatedSource = await updateAndReturn(
      tx,
      inventoryEntry,
      amountToColumns(remaining),
      eq(inventoryEntry.id, source.id),
    );
    const changes = computeChanges(
      inventoryAuditRow(source),
      inventoryAuditRow(updatedSource),
      ["amount"],
    );
    const sourceAudit: AuditEntryInput = {
      entityKind: "inventory",
      entityId: source.id,
      action: "update",
    };
    if (changes) sourceAudit.changes = changes;
    audit.push(sourceAudit);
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
  await withTransaction(db, async (tx) =>
    applyInventoryOwnershipInTransaction(
      tx,
      id,
      await resolveRawOwnership(tx, selection),
      quantity,
      actor,
    ),
  );

export const confirmInventoryOwnership = async (
  db: Database,
  id: InventoryId,
  expectedEvidenceFingerprint: string,
  quantity: number | undefined,
  actor: ActorContext,
): Promise<InventoryId[]> =>
  await withOwnershipConfirmation(db, async (tx) => {
    const row = await tx.query.inventoryEntry.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)),
          ),
      },
    });
    if (!row) {
      throw createAppError("INVENTORY_NOT_FOUND", "Inventory entry not found");
    }
    const effective = (await loadEffectiveInventoryOwnership(tx, [row])).get(
      id,
    );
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
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "There is no individual owner to confirm.",
      );
    }
    const ownerId = await resolveOrThrow(
      tx,
      "ledgerParty",
      effective.effectiveOwner.id,
    );
    await assertIndividualOwner(tx, ownerId);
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
  await withOwnershipConfirmation(db, async (tx) => {
    const inventory = await tx.query.inventoryEntry.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(eq(inventoryEntry.id, inventoryId), notDeleted(inventoryEntry)),
          ),
      },
    });
    if (!inventory) {
      throw createAppError("INVENTORY_NOT_FOUND", "Inventory entry not found");
    }
    const targetExpense = await tx.query.expense.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(eq(expense.id, expenseId), notDeleted(expense)),
          ),
      },
      columns: { productId: true },
    });
    if (!targetExpense) {
      throw createAppError("EXPENSE_NOT_FOUND", "Expense not found");
    }
    if (targetExpense.productId !== inventory.productId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The selected expense must reference the inventory entry's product.",
      );
    }
    const effective = (
      await loadEffectiveInventoryOwnership(tx, [inventory])
    ).get(inventoryId);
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
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "There is no individual inventory owner to record as the beneficiary.",
      );
    }
    const ownerId = await resolveOrThrow(
      tx,
      "ledgerParty",
      effective.effectiveOwner.id,
    );
    await assertIndividualOwner(tx, ownerId);

    const before = await readExpenseById(tx, expenseId);
    const beneficiaries = [
      { partyId: effective.effectiveOwner.id, weight: 1 },
    ] as const;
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
