import type { InventoryReceivingContextOut } from "@cubby/schemas/inventory";
import type { RawReceivingInventoryStock } from "@cubby/schemas/inventory-raw-read";

const DEFAULT_RECEIVING_UNIT = "each";

type Guidance = Pick<
  InventoryReceivingContextOut,
  | "alreadyCounted"
  | "defaultQuantity"
  | "defaultUnit"
  | "suggestedPlan"
  | "locationPlans"
>;

/**
 * The one definition of receiving defaults; web and native render it as-is.
 * Importing a purchase never stocks, so a Product that already has stock
 * prefills no quantity.
 * An already stocked one-of-a-kind item (`expectedQuantity === 1`) can move
 * or stay counted. Receiving never offers another copy.
 */
export function deriveReceivingGuidance(input: {
  expectedQuantity: number | null;
  stock: Array<
    Pick<RawReceivingInventoryStock, "id" | "locationId"> & {
      amount: { unit: string };
    }
  >;
}): Guidance {
  const alreadyCounted = input.stock.length > 0;
  const stockedSingleton = input.expectedQuantity === 1 && alreadyCounted;
  const move =
    stockedSingleton && input.stock.length === 1 ? input.stock[0] : undefined;
  const locationCounts = new Map<string, number>();
  for (const { locationId } of input.stock)
    locationCounts.set(locationId, (locationCounts.get(locationId) ?? 0) + 1);
  return {
    alreadyCounted,
    defaultQuantity: alreadyCounted ? null : 1,
    defaultUnit: DEFAULT_RECEIVING_UNIT,
    suggestedPlan: move
      ? { kind: "move", entryId: move.id, fromLocationId: move.locationId }
      : { kind: "create" },
    locationPlans: stockedSingleton
      ? []
      : input.stock
          .filter((entry) => locationCounts.get(entry.locationId) === 1)
          .map((entry) => ({
            locationId: entry.locationId,
            plan: {
              kind: "add" as const,
              entryId: entry.id,
              unit: entry.amount.unit,
            },
          })),
  };
}
