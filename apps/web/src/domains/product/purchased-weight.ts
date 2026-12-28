import { wasm } from "~/lib/wasm";

interface PurchasedWeightInput {
  name: string;
  notes: string | null;
  productQuantity: number | null;
  productQuantityUnit: string | null;
  size: string | null;
}

const weighedReceiptNote = /^([^@]+)@\s*\$\s*\d+(?:\.\d+)?\s*\/\s*[a-z]+/i;
const weighedReceiptSuffix = /\(([^()]*)\)\s*$/;

function sameLabelMass(a: number, b: number): boolean {
  // Printed metric equivalents and conversions can round the same mass.
  return Math.abs(a - b) <= Math.max(a, b) * 0.001;
}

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

  const suffix = name.match(weighedReceiptSuffix)?.[1];
  const suffixMass = suffix ? wasm.parse_mass_lb(suffix) : undefined;
  if (
    productQuantityUnit === null &&
    productQuantity !== null &&
    Number.isSafeInteger(productQuantity) &&
    productQuantity > 0 &&
    size !== null
  ) {
    const pack = wasm.parse_pack_mass(size);
    if (pack !== undefined) {
      // A suffix repeating the verified pack or piece size can be a catalog
      // label copied onto the receipt. Apply the purchase count in that case.
      if (
        suffixMass !== undefined &&
        !sameLabelMass(suffixMass, pack.total_lb) &&
        (pack.piece_lb == null || !sameLabelMass(suffixMass, pack.piece_lb))
      ) {
        return suffixMass;
      }
      const totalMass = pack.total_lb * productQuantity;
      return Number.isFinite(totalMass) ? totalMass : null;
    }
  }
  return suffixMass ?? null;
}
