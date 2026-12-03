import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  inventoryReceivingContextInput,
  InventoryReceivingContextOut,
} from "@cubby/schemas/inventory";
import type { RawReceivingInventoryStock } from "@cubby/schemas/inventory-raw-read";
import type { z } from "zod";

import type { Database } from "~/server/db";
import {
  getProductExpectedQuantity,
  listProductStock,
} from "~/server/domains/inventory/repo/product-stock";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { deriveReceivingGuidance } from "./receiving-guidance";

/** Read-only: what already counts for a Product before an Expense is received. */
export async function getReceivingContext(
  db: Database,
  input: z.output<typeof inventoryReceivingContextInput>,
): Promise<
  Omit<InventoryReceivingContextOut, "stock"> & {
    stock: RawReceivingInventoryStock[];
  }
> {
  const productId = await resolveOrThrow(db, "product", input.productId);
  const [stockRows, expectedQuantity] = await Promise.all([
    listProductStock(db, productId),
    getProductExpectedQuantity(db, productId),
  ]);
  const stock = stockRows.map((row) => ({
    id: parseShortcodeFor("inventory", row.shortcode),
    locationId: parseShortcodeFor("location", row.locationShortcode),
    locationName: row.locationName,
    amount: { value: row.value, unit: row.unit },
  }));
  return {
    productId: input.productId,
    stock,
    ...deriveReceivingGuidance({ expectedQuantity, stock }),
  };
}
