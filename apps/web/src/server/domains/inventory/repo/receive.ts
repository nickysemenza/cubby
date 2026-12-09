import type { ActorContext } from "@cubby/schemas/context";
import type { LocationId, ProductId } from "@cubby/schemas/identifiers";
import type { InventoryReceiveExpenseInput } from "@cubby/schemas/inventory";
import type { RawInventoryDetail } from "@cubby/schemas/inventory-raw-read";
import { and, eq } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { boundTransaction, getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { expense, inventoryEntry, product } from "~/server/db/schema";
import { resolveArrivedFindingsForPurchase } from "~/server/domains/purchase-import/repo/findings";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  addInventoryEntries,
  type ResolvedInventoryBulkAddPayload,
} from "./bulk";
import { updateInventoryEntry } from "./crud";

/** Check receiving against live stock inside the same gated transaction as the write. */
export async function assertReceivable(
  tx: DrizzleTransaction,
  {
    productId,
    locationId,
    action,
  }: {
    productId: ProductId;
    locationId: LocationId;
    action:
      | { kind: "create" }
      | { kind: "move"; entryId: string }
      | { kind: "add"; entryId: string; amount: { unit: string } };
  },
) {
  await advisoryXactLock(tx, "inventory-receive", productId);
  const [good] = await tx
    .select({ expectedQuantity: product.expectedQuantity })
    .from(product)
    .where(and(eq(product.id, productId), notDeleted(product)));
  if (!good)
    throw createAppError(
      "PRODUCT_NOT_FOUND",
      "The receiving Product was deleted.",
    );
  const stocked = await tx
    .select()
    .from(inventoryEntry)
    .where(
      and(
        eq(inventoryEntry.productId, productId),
        eq(inventoryEntry.placement, "stock"),
        notDeleted(inventoryEntry),
      ),
    );
  const existing =
    action.kind === "create"
      ? undefined
      : stocked.find((row) => row.shortcode === action.entryId);
  if (action.kind !== "create" && !existing)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The selected inventory entry no longer belongs to this Expense Product; review receiving again.",
    );
  if (
    good.expectedQuantity === 1 &&
    stocked.length > 0 &&
    action.kind !== "move"
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `A one-of-a-kind Product is already counted in ${stocked.map((row) => row.shortcode).join(", ")}. Move its existing entry or mark it counted.`,
    );
  }
  if (
    action.kind === "add" &&
    existing &&
    (existing.locationId !== locationId ||
      existing.amountUnit !== action.amount.unit)
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The inventory location or unit changed; review the current entry before adding.",
    );
  }
  const local =
    action.kind === "create"
      ? stocked.find((row) => row.locationId === locationId)
      : undefined;
  if (local)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `This Product is already stocked here in ${local.shortcode}; add to that entry or mark it counted.`,
    );
  return existing;
}

/** Inventory and the arrived finding share a boundary; no purchase writer calls this. */
export const receiveExpenseInventory = async (
  db: Database,
  input: InventoryReceiveExpenseInput,
  actor: ActorContext,
) =>
  withMoneyLock(db, async (transactionDb) => {
    const transaction = getDb(transactionDb);
    const expenseId = await resolveOrThrow(
      transactionDb,
      "expense",
      input.expenseId,
    );
    const locationId = await resolveOrThrow(
      transactionDb,
      "location",
      input.locationId,
    );
    const [line] = await transaction
      .select({ productId: expense.productId, purchaseId: expense.purchaseId })
      .from(expense)
      .where(and(eq(expense.id, expenseId), notDeleted(expense)));
    if (!line?.productId)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Receiving requires a live Expense with a Product.",
      );
    const [good] = await transaction
      .select({
        id: product.id,
        shortcode: product.shortcode,
      })
      .from(product)
      .where(and(eq(product.id, line.productId), notDeleted(product)));
    if (!good)
      throw createAppError(
        "PRODUCT_NOT_FOUND",
        "The Expense Product was deleted; review the Expense before receiving.",
      );
    if (good.shortcode !== input.expectedProductId)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The Expense Product changed; review receiving again before stocking it.",
      );
    const action = input.action;
    const existing = await assertReceivable(boundTransaction(transactionDb)!, {
      productId: good.id,
      locationId,
      action,
    });
    let item: RawInventoryDetail | undefined;
    if (action.kind === "move" && existing) {
      item = await updateInventoryEntry(
        transactionDb,
        existing.id,
        {
          locationId,
          ...(!existing.sourceExpenseId ? { sourceExpenseId: expenseId } : {}),
          ...(!existing.sourcePurchaseId && line.purchaseId
            ? { sourcePurchaseId: line.purchaseId }
            : {}),
        },
        actor,
      );
    } else if (action.kind === "create" || action.kind === "add") {
      const toAdd: ResolvedInventoryBulkAddPayload["items"][number] = {
        productId: good.id,
        amount: action.amount,
        sourceExpenseId: expenseId,
        sourcePurchaseId: line.purchaseId,
      };
      if (existing) {
        toAdd.placement = existing.placement;
        toAdd.ownership = {
          ownershipMode: existing.ownershipMode,
          ownerLedgerPartyId: existing.ownerLedgerPartyId,
        };
      }
      const added = await addInventoryEntries(
        transactionDb,
        { locationId, items: [toAdd] },
        actor,
      );
      item = added.items[0];
    }
    if (!item)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Receiving produced no inventory entry.",
      );
    const arrived = line.purchaseId
      ? await resolveArrivedFindingsForPurchase(
          transactionDb,
          { purchaseId: line.purchaseId },
          actor,
        )
      : { resolved: 0 };
    return { item, resolvedArrivedFindings: arrived.resolved };
  });
