import type { Amount } from "@cubby/schemas/codec";
import type { ActorContext } from "@cubby/schemas/context";
import type {
  ExpenseId,
  InventoryId,
  LedgerPartyId,
  LocationId,
  ProductId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import type {
  InventoryBulkAddItem,
  InventoryPlacement,
} from "@cubby/schemas/inventory";
import type { InventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import type { InventoryShelfCare } from "@cubby/schemas/inventory-shelf";
import { and, asc, eq, inArray, max, or } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { match } from "ts-pattern";

import {
  inventorySlotKey,
  inventorySnapshotToken,
  type InventoryRawOwnership,
} from "~/domains/inventory/server/repo/slot";
import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLocks } from "~/server/db/advisory-lock";
import { stockOnly } from "~/server/db/computed/inventory-placement";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { updateAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  amountToColumns,
  parseInventoryAmount,
} from "~/server/db/helpers/transform";
import { expense, inventoryEntry, location, product } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  type AuditEntryInput,
  computeChanges,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { readInventoryEntries } from "./crud";
import {
  assertLiveTargets,
  inventoryAuditRow,
  inventoryAuditUpdate,
} from "./helpers";
import {
  assertNoUndatedInventoryShelfReminders,
  assertInventoryShelfReminderRetained,
  emptyInventoryShelfCare,
  loadInventoryShelfCare,
  mergeInventoryShelfCare,
  saveInventoryShelfCare,
  splitInventoryShelfCare,
  inventoryShelfCareAfterRecount,
} from "./inventory-shelf-care";
import { lockInventoryShelfReminders } from "./inventory-shelf-write-state";
import { assertIndividualOwner } from "./ownership";
import { sumStockQuantities } from "./stock-quantity";

type InventoryRow = typeof inventoryEntry.$inferSelect;

export type ResolvedReconcileSessionPayload = {
  locationId: LocationId;
  expectedInventoryEntryIds: InventoryId[];
  snapshotUpdatedAt: Date | null;
  snapshotToken?: string;
  resolutions: Array<
    | { kind: "verify"; inventoryEntryId: InventoryId }
    | {
        kind: "adjust";
        inventoryEntryId: InventoryId;
        amount: Amount;
      }
    | { kind: "remove"; inventoryEntryId: InventoryId }
    | {
        kind: "relocate";
        inventoryEntryId: InventoryId;
        targetLocationId: LocationId;
      }
  >;
};

export const getInventoryLocationSnapshotToken = async (
  db: Database,
  locationId: LocationId,
  placement: InventoryPlacement | "all" = "stock",
): Promise<string> => {
  const rows = await getDb(db)
    .select({
      id: inventoryEntry.id,
      productId: inventoryEntry.productId,
      locationId: inventoryEntry.locationId,
      placement: inventoryEntry.placement,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
      amountValue: inventoryEntry.amountValue,
      amountUnit: inventoryEntry.amountUnit,
    })
    .from(inventoryEntry)
    .where(
      and(
        eq(inventoryEntry.locationId, locationId),
        placement === "all"
          ? undefined
          : eq(inventoryEntry.placement, placement),
        notDeleted(inventoryEntry),
      ),
    );
  const care = await loadInventoryShelfCare(
    db,
    rows.map((row) => row.id),
  );
  return await inventorySnapshotToken(rows, care);
};

/** The written entries, read back through the declared read after commit. */
const writtenInventoryIds = (resultIds: readonly string[]): InventoryId[] =>
  resultIds.map((id) => parseEntityId("inventory", id));

const assertInventoryProductsLive = async (
  tx: DrizzleTransaction,
  productIds: ProductId[],
) => {
  if (productIds.length === 0) return;
  const liveProducts = await tx
    .select({ id: product.id })
    .from(product)
    .where(and(inArray(product.id, productIds), notDeleted(product)));
  const liveIds = new Set(liveProducts.map((row) => row.id));
  const missing = productIds.find((id) => !liveIds.has(id));
  if (missing) {
    throw createAppError(
      "PRODUCT_NOT_FOUND",
      `Product ${missing} does not exist or has been deleted`,
    );
  }
};

const assertInventoryOwnersLive = async (
  tx: DrizzleTransaction,
  ownerIds: LedgerPartyId[],
) => {
  for (const ownerId of ownerIds) await assertIndividualOwner(tx, ownerId);
};

export type ResolvedMoveInventoryEntriesPayload = {
  items: Array<{
    inventoryEntryId: InventoryId;
    targetLocationId: LocationId;
    /** Omitted = move whatever is left of the entry. */
    quantity?: Amount;
  }>;
};

/**
 * A row's identity in the partial unique index
 * `(productId, locationId, placement)`.
 *
 * Placement is part of the key because a spare on the shelf and one wired into
 * the wall are two legitimate rows for one product in one room. Drop it and the
 * planner collapses them into a single slot, so a move silently folds stock
 * into the fixture and hard-deletes the source — no error, no audit trail.
 */
type ResolvedInventoryBulkAddItem = {
  productId: ProductId;
  amount: InventoryBulkAddItem["amount"];
  placement?: InventoryPlacement;
  ownership?: InventoryRawOwnership;
  sourceExpenseId?: ExpenseId | null;
  sourcePurchaseId?: PurchaseId | null;
};

export type ResolvedInventoryBulkAddPayload = {
  locationId: LocationId;
  items: ResolvedInventoryBulkAddItem[];
};

const validateAddedInventoryItems = async (
  tx: DrizzleTransaction,
  locationId: LocationId,
  items: ResolvedInventoryBulkAddItem[],
) => {
  await assertLiveTargets(tx, { locationId });
  const productIds = uniq(items.map((item) => item.productId));
  await assertInventoryProductsLive(tx, productIds);
  await assertInventoryOwnersLive(
    tx,
    uniq(
      items.flatMap((item) =>
        item.ownership?.ownerLedgerPartyId
          ? [item.ownership.ownerLedgerPartyId]
          : [],
      ),
    ),
  );

  const seenSlots = new Set<string>();
  for (const item of items) {
    const key = inventorySlotKey({
      productId: item.productId,
      locationId,
      placement: item.placement ?? "stock",
      ownershipMode: item.ownership?.ownershipMode ?? "inherit",
      ownerLedgerPartyId: item.ownership?.ownerLedgerPartyId ?? null,
    });
    if (seenSlots.has(key)) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Product ${item.productId} is listed more than once for this location`,
      );
    }
    seenSlots.add(key);
  }
  return productIds;
};

const loadAddedInventoryTargets = async (
  tx: DrizzleTransaction,
  locationId: LocationId,
  productIds: ProductId[],
) => {
  if (productIds.length === 0) return [];
  return tx
    .select()
    .from(inventoryEntry)
    .where(
      and(
        eq(inventoryEntry.locationId, locationId),
        inArray(inventoryEntry.productId, productIds),
        notDeleted(inventoryEntry),
      ),
    )
    .orderBy(asc(inventoryEntry.id))
    .for("update");
};

type AddedInventoryResult = {
  id: string;
  action: "create" | "merge";
  audit: AuditEntryInput;
};

type StockAcquisition = Pick<
  InventoryRow,
  "sourceExpenseId" | "sourcePurchaseId"
>;

/** Keep retained acquisition links coherent when a later receipt adds stock. */
export async function fillStockAcquisition(
  tx: DrizzleTransaction,
  current: StockAcquisition,
  incoming: Partial<StockAcquisition>,
): Promise<Partial<StockAcquisition>> {
  if (!current.sourceExpenseId && !current.sourcePurchaseId) {
    return {
      ...(incoming.sourceExpenseId
        ? { sourceExpenseId: incoming.sourceExpenseId }
        : {}),
      ...(incoming.sourcePurchaseId
        ? { sourcePurchaseId: incoming.sourcePurchaseId }
        : {}),
    };
  }
  if (!current.sourceExpenseId && incoming.sourceExpenseId) {
    const [source] = await tx
      .select({ purchaseId: expense.purchaseId })
      .from(expense)
      .where(
        and(eq(expense.id, incoming.sourceExpenseId), notDeleted(expense)),
      );
    if (source?.purchaseId === current.sourcePurchaseId)
      return { sourceExpenseId: incoming.sourceExpenseId };
  }
  if (
    !current.sourcePurchaseId &&
    current.sourceExpenseId &&
    incoming.sourcePurchaseId
  ) {
    const [source] = await tx
      .select({ purchaseId: expense.purchaseId })
      .from(expense)
      .where(and(eq(expense.id, current.sourceExpenseId), notDeleted(expense)));
    if (source?.purchaseId === incoming.sourcePurchaseId)
      return { sourcePurchaseId: incoming.sourcePurchaseId };
  }
  return {};
}

const applyAddedInventoryItem = async (
  tx: DrizzleTransaction,
  locationId: LocationId,
  item: ResolvedInventoryBulkAddItem,
  existing: InventoryRow | undefined,
  care: InventoryShelfCare | undefined,
): Promise<AddedInventoryResult> => {
  if (existing) {
    const before = parseInventoryAmount(existing);
    if (before.unit !== item.amount.unit) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot add ${item.amount.unit} to ${before.unit}: the existing entry for product ${item.productId} carries a different unit. Reconcile the units before adding.`,
      );
    }
    const nextAmount = {
      value: sumStockQuantities(before.value, item.amount.value),
      unit: before.unit,
    };
    const nextCare = inventoryShelfCareAfterRecount(care, before, nextAmount);
    const updateCols: Partial<typeof inventoryEntry.$inferInsert> = {
      ...amountToColumns(nextAmount),
      ...(await fillStockAcquisition(tx, existing, item)),
    };
    const updated = await updateAndReturn(
      tx,
      inventoryEntry,
      updateCols,
      eq(inventoryEntry.id, existing.id),
    );
    if (nextCare !== care) {
      await saveInventoryShelfCare(
        tx,
        updated.id,
        nextCare ?? emptyInventoryShelfCare,
      );
    }
    const changes = computeChanges(
      inventoryAuditRow(existing),
      inventoryAuditRow(updated),
      ["amount", "sourceExpenseId", "sourcePurchaseId"],
    );
    return {
      id: updated.id,
      action: "merge",
      audit: inventoryAuditUpdate(existing.id, changes),
    };
  }

  const values: Parameters<typeof insertWithShortcode<"inventory">>[2] = {
    productId: item.productId,
    locationId,
    ...amountToColumns(item.amount),
  };
  if (item.placement) values.placement = item.placement;
  if (item.ownership) {
    values.ownershipMode = item.ownership.ownershipMode;
    values.ownerLedgerPartyId = item.ownership.ownerLedgerPartyId;
  }
  if (item.sourceExpenseId !== undefined)
    values.sourceExpenseId = item.sourceExpenseId;
  if (item.sourcePurchaseId !== undefined)
    values.sourcePurchaseId = item.sourcePurchaseId;
  const created = await insertWithShortcode(tx, "inventory", values);
  return {
    id: created.id,
    action: "create",
    audit: {
      entityKind: "inventory",
      entityId: created.id,
      action: "create",
    },
  };
};

/**
 * Stock many products at one location, additively, in one transaction.
 *
 * Additive, never delete-on-omit: this flow only ever creates or sums into the
 * rows its own items name; everything else at the location is untouched.
 *
 * An item whose slot `(productId, locationId, placement)` is already occupied
 * sums into that row rather than colliding with the partial unique index;
 * placement is part of the slot on purpose (see {@link slotKey}), so an item
 * targeting stock never merges into — or disturbs — an installed fixture of
 * the same product.
 */
export const addInventoryEntries = async (
  db: Database,
  payload: ResolvedInventoryBulkAddPayload,
  actor: ActorContext,
) => {
  const { locationId, items } = payload;

  const processed = await withTransaction(
    db,
    async (tx: DrizzleTransaction) => {
      await advisoryXactLocks(
        tx,
        "inventory-receive",
        items
          .filter(({ placement }) => placement !== "installed")
          .map(({ productId }) => productId),
      );
      const submittedProductIds = await validateAddedInventoryItems(
        tx,
        locationId,
        items,
      );

      // Every live row this request could land on — any placement, so an
      // existing installed fixture is visible for the slotKey check below even
      // though nothing here will ever write to it unless an item explicitly asks
      // for placement "installed".
      const existingItems = await loadAddedInventoryTargets(
        tx,
        locationId,
        submittedProductIds,
      );
      const existingBySlot = new Map(
        existingItems.map((entry) => [inventorySlotKey(entry), entry]),
      );

      const care = await loadInventoryShelfCare(
        tx,
        existingItems.map((entry) => entry.id),
      );
      const resultIds: string[] = [];
      const auditEntries: AuditEntryInput[] = [];
      let createdCount = 0;
      let mergedCount = 0;

      for (const item of items) {
        const existing = existingBySlot.get(
          inventorySlotKey({
            productId: item.productId,
            locationId,
            placement: item.placement ?? "stock",
            ownershipMode: item.ownership?.ownershipMode ?? "inherit",
            ownerLedgerPartyId: item.ownership?.ownerLedgerPartyId ?? null,
          }),
        );
        const applied = await applyAddedInventoryItem(
          tx,
          locationId,
          item,
          existing,
          existing && care.get(existing.id),
        );
        resultIds.push(applied.id);
        auditEntries.push(applied.audit);
        if (applied.action === "merge") mergedCount += 1;
        else createdCount += 1;
      }

      if (auditEntries.length > 0) {
        await logAuditEntries(tx, actor, auditEntries);
      }

      const results = writtenInventoryIds(resultIds);

      // Deliberately does NOT stamp `location.lastBulkInventory` (see the NOTE
      // on `moveInventoryEntries` below, ~line 730): only an explicit audit
      // completion marks a location audited, so stocking in a delivery can't
      // make a bin read "audited" with zero recount.
      return { results, createdCount, mergedCount };
    },
  );

  return {
    items: await readInventoryEntries(db, processed.results),
    createdCount: processed.createdCount,
    mergedCount: processed.mergedCount,
  };
};

/**
 * The in-memory ledger a move plans against before it writes anything.
 *
 * Planning in memory rather than writing per item is what makes many→many
 * safe. With a single source location the two lookups could be plain
 * pre-fetches, because `InventoryEntry_productId_locationId_key` guarantees one
 * row per product per location — so no two items could ever touch the same row.
 * Once each item carries its own target that guarantee is gone in both
 * directions: two entries of the same product moving in from different shelves
 * land on ONE destination row, and one entry split across two drawers is drawn
 * down twice. Against a stale pre-fetch the second write of either pair
 * computes from the pre-move value and silently discards the first.
 */
type PlannedRow = {
  id: InventoryId | null;
  productId: ProductId;
  locationId: LocationId;
  placement: InventoryPlacement;
  ownershipMode: InventoryOwnershipMode;
  ownerLedgerPartyId: LedgerPartyId | null;
  value: number;
  unit: string;
  /** The row as loaded, for `computeChanges`. Null for a row this move creates. */
  original: InventoryRow | null;
  care: InventoryShelfCare | undefined;
};

type InventoryMovePlan = {
  plannedBySlot: Map<string, PlannedRow>;
  slotByEntryId: Map<InventoryId, string>;
  splitOrFoldIds: Set<InventoryId>;
};

const buildInventoryMovePlan = (
  sourceEntries: InventoryRow[],
  destinationEntries: InventoryRow[],
  care: Map<InventoryId, InventoryShelfCare>,
): InventoryMovePlan => {
  const plannedBySlot = new Map<string, PlannedRow>();
  for (const entry of [...sourceEntries, ...destinationEntries]) {
    const key = inventorySlotKey(entry);
    if (plannedBySlot.has(key)) continue;
    const parsed = parseInventoryAmount(entry);
    plannedBySlot.set(key, {
      id: entry.id,
      productId: entry.productId,
      locationId: entry.locationId,
      placement: entry.placement,
      ownershipMode: entry.ownershipMode,
      ownerLedgerPartyId: entry.ownerLedgerPartyId,
      value: parsed.value,
      unit: parsed.unit,
      original: entry,
      care: care.get(entry.id),
    });
  }
  return {
    plannedBySlot,
    slotByEntryId: new Map(
      sourceEntries.map((entry) => [entry.id, inventorySlotKey(entry)]),
    ),
    splitOrFoldIds: new Set(),
  };
};

const assertMoveUnitsMatch = (
  movingUnit: string,
  source: PlannedRow,
  target: PlannedRow | undefined,
) => {
  for (const [label, unit] of [
    ["the entry", source.unit],
    ["the destination", target?.unit],
  ] as const) {
    if (unit !== undefined && unit !== movingUnit) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Cannot move ${movingUnit} into ${unit}: ${label} carries a different unit. Reconcile the units before moving.`,
      );
    }
  }
};

const applyInventoryMoveItem = (
  plan: InventoryMovePlan,
  item: ResolvedMoveInventoryEntriesPayload["items"][number],
): string => {
  const sourceSlot = plan.slotByEntryId.get(item.inventoryEntryId);
  const source = sourceSlot ? plan.plannedBySlot.get(sourceSlot) : undefined;
  if (!sourceSlot || !source) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Inventory entry ${item.inventoryEntryId} was already fully moved earlier in this request`,
    );
  }
  if (source.locationId === item.targetLocationId) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Source and target locations must be different",
    );
  }
  const moveQuantity = item.quantity?.value ?? source.value;
  if (moveQuantity > source.value) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cannot move ${moveQuantity} ${item.quantity?.unit ?? source.unit} - only ${source.value} available`,
    );
  }
  const targetSlot = inventorySlotKey({
    ...source,
    locationId: item.targetLocationId,
  });
  const target = plan.plannedBySlot.get(targetSlot);
  const movingUnit = item.quantity?.unit ?? source.unit;
  assertMoveUnitsMatch(movingUnit, source, target);
  if (target || moveQuantity < source.value) {
    if (source.id) plan.splitOrFoldIds.add(source.id);
    if (target?.id) plan.splitOrFoldIds.add(target.id);
  }
  const amount = { value: source.value, unit: source.unit };
  const { remaining: remainingCare, moved } = splitInventoryShelfCare(
    source.care,
    amount,
    moveQuantity,
  );
  if (target) {
    target.care = mergeInventoryShelfCare(
      target.care,
      { value: target.value, unit: target.unit },
      moved,
      { value: moveQuantity, unit: movingUnit },
    );
  }
  const remaining = sumStockQuantities(source.value, -moveQuantity);
  if (remaining === 0 && target) {
    target.value = sumStockQuantities(target.value, moveQuantity);
    plan.plannedBySlot.delete(sourceSlot);
    plan.slotByEntryId.delete(item.inventoryEntryId);
  } else if (remaining === 0) {
    plan.plannedBySlot.delete(sourceSlot);
    source.locationId = item.targetLocationId;
    plan.plannedBySlot.set(targetSlot, source);
    plan.slotByEntryId.set(item.inventoryEntryId, targetSlot);
  } else {
    source.value = remaining;
    source.care = remainingCare;
    if (target) target.value = sumStockQuantities(target.value, moveQuantity);
    else {
      plan.plannedBySlot.set(targetSlot, {
        id: null,
        productId: source.productId,
        locationId: item.targetLocationId,
        placement: source.placement,
        ownershipMode: source.ownershipMode,
        ownerLedgerPartyId: source.ownerLedgerPartyId,
        value: moveQuantity,
        unit: movingUnit,
        original: null,
        care: moved,
      });
    }
  }
  return targetSlot;
};

const persistInventoryMovePlan = async (
  tx: DrizzleTransaction,
  payload: ResolvedMoveInventoryEntriesPayload,
  sourceEntries: InventoryRow[],
  destinationEntries: InventoryRow[],
  care: Map<InventoryId, InventoryShelfCare>,
  plan: InventoryMovePlan,
  resultSlots: string[],
  actor: ActorContext,
) => {
  const auditEntries: AuditEntryInput[] = [];
  const hardDeletedSourceIds: InventoryId[] = [];
  const hardDeletedSources: (typeof inventoryEntry.$inferSelect)[] = [];
  const idBySlot = new Map<string, InventoryId>();
  const sourceById = new Map(sourceEntries.map((entry) => [entry.id, entry]));
  const occupantBySlot = new Map<string, InventoryId>(
    [...sourceEntries, ...destinationEntries].map((entry) => [
      inventorySlotKey(entry),
      entry.id,
    ]),
  );
  for (const item of payload.items) {
    if (plan.slotByEntryId.has(item.inventoryEntryId)) continue;
    const entry = sourceById.get(item.inventoryEntryId);
    if (!entry || hardDeletedSourceIds.includes(entry.id)) continue;
    hardDeletedSources.push(
      ...(await tx
        .delete(inventoryEntry)
        .where(eq(inventoryEntry.id, entry.id))
        .returning()),
    );
    hardDeletedSourceIds.push(entry.id);
    occupantBySlot.delete(inventorySlotKey(entry));
  }
  const pending = [...plan.plannedBySlot];
  while (pending.length > 0) {
    const ready = pending.filter(([key, row]) => {
      const occupant = occupantBySlot.get(key);
      return occupant === undefined || occupant === row.id;
    });
    if (ready.length === 0) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This move swaps a product between locations in a single request, which cannot be applied without an intermediate state. Split it into two calls.",
      );
    }
    for (const [key, row] of ready) {
      if (row.id === null) {
        const created = await insertWithShortcode(tx, "inventory", {
          productId: row.productId,
          locationId: row.locationId,
          placement: row.placement,
          ownershipMode: row.ownershipMode,
          ownerLedgerPartyId: row.ownerLedgerPartyId,
          ...amountToColumns({ value: row.value, unit: row.unit }),
        });
        if (row.care) await saveInventoryShelfCare(tx, created.id, row.care);
        idBySlot.set(key, created.id);
        occupantBySlot.set(key, created.id);
        auditEntries.push({
          entityKind: "inventory",
          entityId: created.id,
          action: "create",
        });
        continue;
      }
      if (!row.original) {
        throw new Error(`Planned inventory row ${row.id} has no original`);
      }
      idBySlot.set(key, row.id);
      const updated = await updateAndReturn(
        tx,
        inventoryEntry,
        {
          ...amountToColumns({ value: row.value, unit: row.unit }),
          locationId: row.locationId,
        },
        eq(inventoryEntry.id, row.id),
      );
      if (row.care !== care.get(row.id)) {
        await saveInventoryShelfCare(
          tx,
          row.id,
          row.care ?? emptyInventoryShelfCare,
        );
      }
      occupantBySlot.delete(inventorySlotKey(row.original));
      occupantBySlot.set(key, row.id);
      const changes = computeChanges(
        inventoryAuditRow(row.original),
        inventoryAuditRow(updated),
        ["amount", "locationId"],
      );
      if (changes) {
        auditEntries.push({
          entityKind: "inventory",
          entityId: row.id,
          action: "update",
          changes,
        });
      }
    }
    pending.splice(
      0,
      pending.length,
      ...pending.filter((entry) => !ready.includes(entry)),
    );
  }
  await cascadeRemoval(tx, {
    entity: "inventory",
    ids: hardDeletedSourceIds,
    audit: { into: auditEntries },
    removed: hardDeletedSources,
  });
  if (auditEntries.length > 0) await logAuditEntries(tx, actor, auditEntries);
  return resultSlots.flatMap((key) => {
    const id = idBySlot.get(key);
    return id ? [id] : [];
  });
};

/**
 * Move inventory entries to per-item destinations, in one transaction.
 *
 * The general form of a move: each item names an entry and where it should end
 * up, so one call can fan a shelf out across a dozen drawers, consolidate a
 * dozen drawers onto a shelf, or both at once.
 *
 * Four outcomes per item:
 *   - full move, nothing at the destination → the row's `locationId` moves;
 *   - full move onto an existing row       → quantities sum, source row is
 *     HARD-deleted (a soft delete would leave a zero-quantity ghost that
 *     `notDeleted()` hides but valuation and duplicate scans resurface);
 *   - partial move onto an existing row    → source draws down, destination sums;
 *   - partial move to an empty destination → source draws down, a row is minted.
 */
export const moveInventoryEntries = async (
  db: Database,
  payload: ResolvedMoveInventoryEntriesPayload,
  actor: ActorContext,
) => {
  // Transaction boundary: every row this move touches commits or rolls back as
  // one unit. That is the property the old per-source-group loop could not
  // offer — it issued one request per source location, so a failure partway
  // through left the earlier groups moved and the rest where they started.
  const processedItems = await withTransaction(
    db,
    async (tx: DrizzleTransaction) => {
      // The gate before the first row lock: removed entries are reported.
      await enterRemovalGate(tx);
      const targetLocationIds = uniq(
        payload.items.map((item) => item.targetLocationId),
      );
      // Never move inventory onto a soft-deleted location — every distinct
      // destination, not just the one the old signature could name.
      for (const locationId of targetLocationIds) {
        await assertLiveTargets(tx, { locationId });
      }

      const sourceIds = uniq(
        payload.items.map((item) => item.inventoryEntryId),
      );
      const sourceProducts = tx
        .select({ productId: inventoryEntry.productId })
        .from(inventoryEntry)
        .where(
          and(
            inArray(inventoryEntry.id, sourceIds),
            notDeleted(inventoryEntry),
          ),
        );
      const locked = await tx
        .select()
        .from(inventoryEntry)
        .where(
          and(
            notDeleted(inventoryEntry),
            or(
              inArray(inventoryEntry.id, sourceIds),
              and(
                inArray(inventoryEntry.productId, sourceProducts),
                inArray(inventoryEntry.locationId, targetLocationIds),
              ),
            ),
          ),
        )
        .orderBy(asc(inventoryEntry.id))
        .for("update");
      const sourceEntries = locked.filter((entry) =>
        sourceIds.includes(entry.id),
      );
      const sourceById = new Map(sourceEntries.map((e) => [e.id, e]));
      for (const id of sourceIds) {
        if (!sourceById.has(id)) {
          throw createAppError(
            "INVENTORY_NOT_FOUND",
            `Inventory entry ${id} not found`,
          );
        }
      }

      const destinationEntries = locked.filter((entry) =>
        targetLocationIds.includes(entry.locationId),
      );
      const lockedIds = locked.map((entry) => entry.id);
      await lockInventoryShelfReminders(tx, lockedIds);
      const care = await loadInventoryShelfCare(tx, lockedIds);
      const plan = buildInventoryMovePlan(
        sourceEntries,
        destinationEntries,
        care,
      );
      // Destination slots in request order — the response echoes the rows the
      // caller asked to fill, deduped, not every row the plan touched.
      const resultSlots: string[] = [];

      for (const item of payload.items) {
        const targetSlot = applyInventoryMoveItem(plan, item);
        if (!resultSlots.includes(targetSlot)) resultSlots.push(targetSlot);
      }
      await assertNoUndatedInventoryShelfReminders(tx, [
        ...plan.splitOrFoldIds,
      ]);

      // Persist only after the complete in-memory plan is valid. Consumed rows
      // are deleted first to free unique slots, then the remaining DAG writes.
      const resultIds = await persistInventoryMovePlan(
        tx,
        payload,
        sourceEntries,
        destinationEntries,
        care,
        plan,
        resultSlots,
        actor,
      );
      return writtenInventoryIds(resultIds);
    },
  );

  return readInventoryEntries(db, processedItems);
};

/**
 * Commit a location's recount as one atomic diff, then stamp the location's
 * `lastBulkInventory`. The expected-id set + row snapshot timestamp provide a
 * lightweight stale-tab guard: if the location changed after the client loaded,
 * the entire commit is rejected. Each resolution is one staged decision about an
 * expected row: `verify` records `verifiedAt`; `adjust` updates the amount (+
 * valuation + `verifiedAt`); `remove` soft-deletes; `relocate` moves the whole
 * row and merges at the destination when needed.
 */
export const reconcileLocationSession = async (
  db: Database,
  {
    locationId,
    expectedInventoryEntryIds,
    snapshotUpdatedAt,
    snapshotToken,
    resolutions,
  }: ResolvedReconcileSessionPayload,
  actor: ActorContext,
) => {
  const { processed, removedIds, recomputeNeeded } = await withTransaction(
    db,
    async (tx: DrizzleTransaction) => {
      // The gate before the first row lock: removed entries are reported.
      await enterRemovalGate(tx);
      await assertLiveTargets(tx, { locationId });
      const relocationTargets = uniq(
        resolutions
          .filter((resolution) => resolution.kind === "relocate")
          .map((resolution) => resolution.targetLocationId),
      );
      for (const targetLocationId of relocationTargets) {
        if (targetLocationId === locationId) {
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "Relocation destination must differ from the audited location",
          );
        }
        await assertLiveTargets(tx, { locationId: targetLocationId });
      }

      const now = new Date();
      const expectedIds = uniq(expectedInventoryEntryIds);
      const resolutionIds = uniq(
        resolutions.map((resolution) => resolution.inventoryEntryId),
      );

      // Read the complete live snapshot in the transaction. Id-set equality
      // catches add/remove/move races; max(updatedAt) catches quantity/product
      // edits that leave the ids unchanged.
      //
      // BOTH queries are stock-only, and they must stay that way TOGETHER.
      // Installed fixtures are outside a recount's jurisdiction, so the client
      // never counts them (`getInventoryByLocationIds` with placement "stock").
      // If `existing` were narrowed and this `max(updatedAt)` were not, merely
      // editing a fixture's amount would raise the server's watermark above the
      // client's and throw INVENTORY_STALE on every recount at that location,
      // with no visible cause and no way for the operator to clear it.
      //
      // The converse — flipping a row stock→installed mid-session — SHOULD
      // throw: the row leaves `liveIds` while still in `expectedIds`, so the
      // snapshot genuinely changed. That is asserted, not accidental.
      const existing = await tx
        .select()
        .from(inventoryEntry)
        .where(
          and(
            eq(inventoryEntry.locationId, locationId),
            stockOnly(),
            notDeleted(inventoryEntry),
          ),
        )
        .orderBy(asc(inventoryEntry.id))
        .for("update");
      const existingIds = existing.map((entry) => entry.id);
      await lockInventoryShelfReminders(tx, existingIds);
      const sourceCare = await loadInventoryShelfCare(tx, existingIds);
      const latestRows = await tx
        .select({ latest: max(inventoryEntry.updatedAt) })
        .from(inventoryEntry)
        .where(
          and(
            eq(inventoryEntry.locationId, locationId),
            stockOnly(),
            notDeleted(inventoryEntry),
          ),
        );
      const latest = latestRows[0]?.latest ?? null;
      const currentSnapshotToken = await inventorySnapshotToken(
        existing,
        sourceCare,
      );
      const liveIds = new Set(existing.map((entry) => entry.id));
      const expectedSet = new Set(expectedIds);
      const resolutionSet = new Set(resolutionIds);
      const sameIds =
        liveIds.size === expectedSet.size &&
        [...liveIds].every((id) => expectedSet.has(id));
      const everyExpectedResolved =
        expectedSet.size === resolutionSet.size &&
        [...expectedSet].every((id) => resolutionSet.has(id));

      if (
        !sameIds ||
        !everyExpectedResolved ||
        resolutions.length !== resolutionIds.length ||
        (snapshotToken
          ? currentSnapshotToken !== snapshotToken
          : existing.some((entry) => entry.ownershipMode !== "inherit") ||
            latest?.getTime() !== snapshotUpdatedAt?.getTime())
      ) {
        throw createAppError(
          "INVENTORY_STALE",
          "Inventory at this location changed during the recount — refresh and review the bin again.",
        );
      }

      const existingById = new Map(existing.map((e) => [e.id, e]));

      const relocationProductIds = uniq(
        resolutions
          .filter((resolution) => resolution.kind === "relocate")
          .map(
            (resolution) =>
              existingById.get(resolution.inventoryEntryId)?.productId,
          )
          .filter((id): id is ProductId => id != null),
      );
      const targetRows =
        relocationTargets.length > 0 && relocationProductIds.length > 0
          ? await tx
              .select({
                id: inventoryEntry.id,
                productId: inventoryEntry.productId,
                locationId: inventoryEntry.locationId,
                placement: inventoryEntry.placement,
                ownershipMode: inventoryEntry.ownershipMode,
                ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
                amountValue: inventoryEntry.amountValue,
                amountUnit: inventoryEntry.amountUnit,
              })
              .from(inventoryEntry)
              .where(
                and(
                  inArray(inventoryEntry.locationId, relocationTargets),
                  inArray(inventoryEntry.productId, relocationProductIds),
                  notDeleted(inventoryEntry),
                ),
              )
              .orderBy(asc(inventoryEntry.id))
              .for("update")
          : [];
      const targetIds = targetRows.map((entry) => entry.id);
      await lockInventoryShelfReminders(tx, targetIds);
      const targetCare = await loadInventoryShelfCare(tx, targetIds);
      // Keyed by placement too, or a relocate folds a stock row into a fixture
      // of the same product at the destination and hard-deletes the source —
      // silent data loss with no error.
      const targetRowsByLocationProduct = new Map(
        targetRows.map((entry) => [inventorySlotKey(entry), entry]),
      );

      const auditEntries: AuditEntryInput[] = [];
      const resultIds: string[] = [];
      const removedIds: InventoryId[] = [];
      const removedRows: (typeof inventoryEntry.$inferSelect)[] = [];
      let recomputeNeeded = false;

      const rememberTargetRow = (
        targetKey: string,
        row: typeof inventoryEntry.$inferSelect,
      ) => {
        targetRowsByLocationProduct.set(targetKey, {
          id: row.id,
          productId: row.productId,
          locationId: row.locationId,
          placement: row.placement,
          ownershipMode: row.ownershipMode,
          ownerLedgerPartyId: row.ownerLedgerPartyId,
          amountValue: row.amountValue,
          amountUnit: row.amountUnit,
        });
      };

      for (const r of resolutions) {
        const before = existingById.get(r.inventoryEntryId);
        if (!before)
          throw new Error(
            `Validated sweep resolution missing locked inventory row: ${r.inventoryEntryId}`,
          );

        // Exhaustive match so a future resolution kind is a compile error, not a
        // silent fall-through to the (destructive) delete branch.
        await match(r)
          .with({ kind: "verify" }, async () => {
            await tx
              .update(inventoryEntry)
              .set({ verifiedAt: now })
              .where(eq(inventoryEntry.id, before.id));
            resultIds.push(before.id);
            auditEntries.push(inventoryAuditUpdate(before.id));
          })
          .with({ kind: "adjust" }, async ({ amount: adjusted }) => {
            const care = sourceCare.get(before.id);
            const nextCare = inventoryShelfCareAfterRecount(
              care,
              parseInventoryAmount(before),
              adjusted,
            );
            const updated = await updateAndReturn(
              tx,
              inventoryEntry,
              { ...amountToColumns(adjusted), verifiedAt: now },
              eq(inventoryEntry.id, before.id),
            );
            if (nextCare !== care) {
              await saveInventoryShelfCare(
                tx,
                updated.id,
                nextCare ?? emptyInventoryShelfCare,
              );
            }
            recomputeNeeded = true;
            resultIds.push(updated.id);
            const changes = computeChanges(
              inventoryAuditRow(before),
              inventoryAuditRow(updated),
              ["amount"],
            );
            auditEntries.push(inventoryAuditUpdate(before.id, changes));
          })
          .with({ kind: "remove" }, async () => {
            assertInventoryShelfReminderRetained(sourceCare.get(before.id));
            const removed = await tx
              .update(inventoryEntry)
              .set({ deletedAt: now })
              .where(eq(inventoryEntry.id, before.id))
              .returning();
            removedRows.push(
              ...removed.map((row) => ({ ...row, deletedAt: null })),
            );
            recomputeNeeded = true;
            removedIds.push(before.id);
          })
          .with({ kind: "relocate" }, async ({ targetLocationId }) => {
            const sourceAmount = parseInventoryAmount(before);
            const targetKey = inventorySlotKey({
              ...before,
              locationId: targetLocationId,
            });
            const target = targetRowsByLocationProduct.get(targetKey);

            if (target) {
              const targetAmount = parseInventoryAmount(target);
              if (targetAmount.unit !== sourceAmount.unit) {
                throw createAppError(
                  "CONSTRAINT_VIOLATION",
                  `Cannot relocate ${sourceAmount.unit} into ${targetAmount.unit}; reconcile the units first.`,
                );
              }
              await assertNoUndatedInventoryShelfReminders(tx, [
                before.id,
                target.id,
              ]);
              const mergedCare = mergeInventoryShelfCare(
                targetCare.get(target.id),
                targetAmount,
                sourceCare.get(before.id),
                sourceAmount,
              );
              const nextAmount = {
                value: sumStockQuantities(
                  targetAmount.value,
                  sourceAmount.value,
                ),
                unit: sourceAmount.unit,
              };
              const updatedTarget = await updateAndReturn(
                tx,
                inventoryEntry,
                { ...amountToColumns(nextAmount), verifiedAt: now },
                eq(inventoryEntry.id, target.id),
              );
              if (mergedCare) {
                await saveInventoryShelfCare(tx, target.id, mergedCare);
                targetCare.set(target.id, mergedCare);
              }
              const targetChanges = computeChanges(
                inventoryAuditRow(target),
                inventoryAuditRow(updatedTarget),
                ["amount"],
              );
              auditEntries.push(inventoryAuditUpdate(target.id, targetChanges));
              removedRows.push(
                ...(await tx
                  .delete(inventoryEntry)
                  .where(eq(inventoryEntry.id, before.id))
                  .returning()),
              );
              removedIds.push(before.id);
              resultIds.push(updatedTarget.id);
              rememberTargetRow(targetKey, updatedTarget);
            } else {
              const updated = await updateAndReturn(
                tx,
                inventoryEntry,
                { locationId: targetLocationId, verifiedAt: now },
                eq(inventoryEntry.id, before.id),
              );
              const changes = computeChanges(before, updated, ["locationId"]);
              auditEntries.push(inventoryAuditUpdate(before.id, changes));
              resultIds.push(updated.id);
              const care = sourceCare.get(before.id);
              if (care) targetCare.set(before.id, care);
              rememberTargetRow(targetKey, updated);
            }
            recomputeNeeded = true;
          })
          .exhaustive();
      }

      // One call over the mixed set: `remove` soft-deletes, a merge-at-
      // destination relocation hard-deletes, and both get the same soft-deleted
      // embedding — which is why no mode parameter is needed here.
      await cascadeRemoval(tx, {
        entity: "inventory",
        ids: removedIds,
        audit: { into: auditEntries },
        removed: removedRows,
      });

      await tx
        .update(location)
        .set({ lastBulkInventory: now })
        .where(eq(location.id, locationId));
      if (auditEntries.length > 0) {
        await logAuditEntries(tx, actor, auditEntries);
      }

      const processed = writtenInventoryIds(resultIds);
      return { processed, removedIds, recomputeNeeded };
    },
  );

  return {
    items: await readInventoryEntries(db, processed),
    removedIds,
    recomputeNeeded,
  };
};
