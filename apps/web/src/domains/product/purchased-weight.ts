import { wasm } from "~/lib/wasm";

interface PurchasedWeightInput {
  name: string;
  notes: string | null;
  productQuantity: number | null;
  productQuantityUnit: string | null;
  size: string | null;
}

const weighedReceiptNote = /^([^@]+)@\s*\$\s*\d+(?:\.\d+)?\s*\/\s*[a-z]+/i;
const weighedReceiptSuffix = /\(([^()]*?([a-z]+(?:\s+[a-z]+)*))\.?\s*\)\s*$/i;

/** Pounds for a measured receipt line or a positive whole count of verified packs. */
export function purchasedWeightLb({
  name,
  notes,
  productQuantity,
  productQuantityUnit,
  size,
}: PurchasedWeightInput): number | null {
  if (productQuantity !== null && productQuantityUnit !== null) {
    const mass = wasm.mass_to_lb(productQuantity, productQuantityUnit);
    if (mass !== undefined) return mass;
  }

  const noteMass = notes?.match(weighedReceiptNote)?.[1];
  const measuredMass = noteMass ? wasm.parse_mass_lb(noteMass) : undefined;
  if (measuredMass !== undefined) return measuredMass;

  if (productQuantityUnit !== null) return null;

  if (size !== null) {
    if (
      productQuantity === null ||
      !Number.isSafeInteger(productQuantity) ||
      productQuantity <= 0
    ) {
      return null;
    }
    const packMass = wasm.parse_pack_mass(size);
    if (packMass === undefined) return null;
    const totalMass = packMass * productQuantity;
    return Number.isFinite(totalMass) ? totalMass : null;
  }

  // A packless vendor import can retain the measured weight in its title
  // alone. When a quantity is present, require it to agree with the suffix.
  const suffix = name.match(weighedReceiptSuffix);
  const label = suffix?.[1];
  const unit = suffix?.[2];
  if (!label || !unit) return null;
  const suffixMass = wasm.parse_mass_lb(label);
  if (suffixMass === undefined) return null;
  if (productQuantity === null) return suffixMass;
  return suffixMass === wasm.mass_to_lb(productQuantity, unit)
    ? suffixMass
    : null;
}
