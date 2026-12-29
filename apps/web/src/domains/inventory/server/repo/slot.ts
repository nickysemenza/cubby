import type {
  LedgerPartyId,
  LocationId,
  ProductId,
} from "@cubby/schemas/identifiers";
import type { InventoryPlacement } from "@cubby/schemas/inventory";
import type { InventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import type { InventoryShelfCare } from "@cubby/schemas/inventory-shelf";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, isNull } from "drizzle-orm";

import { inventoryEntry } from "~/server/db/retained-tables";
import { createAppError } from "~/server/errors/app-error";

export type InventoryRawOwnership = {
  ownershipMode: InventoryOwnershipMode;
  ownerLedgerPartyId: LedgerPartyId | null;
};

export const inventorySlotKey = (slot: {
  productId: ProductId;
  locationId: LocationId;
  placement: InventoryPlacement;
  ownershipMode: InventoryOwnershipMode;
  ownerLedgerPartyId: LedgerPartyId | null;
}): string =>
  [
    slot.productId,
    slot.locationId,
    slot.placement,
    slot.ownershipMode,
    slot.ownerLedgerPartyId ?? "none",
  ].join("\u0000");

export const inventoryOwnershipSlotCondition = (
  ownership: InventoryRawOwnership,
) =>
  and(
    eq(inventoryEntry.ownershipMode, ownership.ownershipMode),
    ownership.ownerLedgerPartyId === null
      ? isNull(inventoryEntry.ownerLedgerPartyId)
      : eq(inventoryEntry.ownerLedgerPartyId, ownership.ownerLedgerPartyId),
  );

export const assertValidRawInventoryOwnership = (
  ownership: InventoryRawOwnership,
): void => {
  if (
    ownership.ownershipMode === "inherit" &&
    ownership.ownerLedgerPartyId !== null
  ) {
    throw new Error("Inherited ownership cannot retain an owner");
  }
};

export function assertInventoryShelfCareOwnerChangeAllowed(
  hasPrivateDetails: boolean,
): void {
  if (hasPrivateDetails) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Review the stock notes and linked tasks before changing this stock’s owner.",
    );
  }
}

export const inventorySnapshotToken = async (
  rows: ReadonlyArray<{
    id: string;
    productId: ProductId;
    locationId: LocationId;
    placement: InventoryPlacement;
    ownershipMode: InventoryOwnershipMode;
    ownerLedgerPartyId: LedgerPartyId | null;
    amountValue: number;
    amountUnit: string;
  }>,
  careById?: ReadonlyMap<string, InventoryShelfCare>,
): Promise<string> => {
  const snapshot = rows
    .map((row) => ({
      id: row.id,
      productId: row.productId,
      locationId: row.locationId,
      placement: row.placement,
      ownershipMode: row.ownershipMode,
      ownerLedgerPartyId: row.ownerLedgerPartyId,
      // Unit before value: the key order the jsonb column used to hand back,
      // so a token issued before the column split still matches.
      amount: { unit: row.amountUnit, value: row.amountValue },
      care: careById?.get(row.id),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return sha256Hex(JSON.stringify(snapshot));
};
