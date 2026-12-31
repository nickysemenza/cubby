import type {
  ProductQuantityLedgerOut,
  ProductQuantitySummaryOut,
} from "@cubby/schemas/product";

import { EACH_UNIT, onHandLabel } from "./quantity-label";

/** A recorded zero needs known pack counts; missing and weighed quantities keep the balance provisional. */
export const hasComparableQuantityHistory = (
  ledger: ProductQuantityLedgerOut,
) =>
  ledger.unknownAcquisitionLines === 0 &&
  ledger.unknownExitLines === 0 &&
  ledger.measuredAcquisitionLines === 0 &&
  ledger.measuredExitLines === 0 &&
  (ledger.acquiredUnits > 0 || ledger.exitedUnits > 0);

/** Acquisition units and installed Locations are counts, so weight/volume cannot be summed with them. */
export function deriveProductQuantitySummary(
  entries: readonly { amount: { value: number; unit: string } }[],
  quantityLedger: ProductQuantityLedgerOut,
  service = false,
): Pick<
  ProductQuantitySummaryOut,
  "quantityLedger" | "onHandUnits" | "onHandUnitsLabel" | "quantityVariance"
> {
  if (service)
    return {
      quantityLedger,
      onHandUnits: null,
      onHandUnitsLabel: null,
      quantityVariance: null,
    };
  const countable = entries.every((entry) => entry.amount.unit === EACH_UNIT);
  const onHandUnits =
    countable && (entries.length > 0 || quantityLedger.locationCount > 0)
      ? entries.reduce(
          (sum, entry) => sum + entry.amount.value,
          quantityLedger.locationCount,
        )
      : null;
  return {
    quantityLedger,
    onHandUnits,
    onHandUnitsLabel: onHandLabel(entries, quantityLedger.locationCount),
    quantityVariance:
      onHandUnits !== null && hasComparableQuantityHistory(quantityLedger)
        ? onHandUnits - quantityLedger.expectedQuantity
        : null,
  };
}
