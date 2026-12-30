import { subRecipeBlockReason } from "@cubby/schemas/availability";

import { toWAmount } from "~/lib/recipe-costing";
import { wasm } from "~/lib/wasm";

import type {
  MassGramsPort,
  YieldFractionPort,
  YieldPorts,
} from "./recipe-tree";

// Inject these adapters so tree construction and Markdown projection can run
// without importing WASM.

const yieldFraction: YieldFractionPort = (recipeYield, amounts) => {
  const out = wasm.recipe_yield_fraction({
    recipe_yield: recipeYield ? toWAmount(recipeYield) : null,
    ...(recipeYield?.equivalents?.length
      ? { recipe_yield_equivalents: recipeYield.equivalents.map(toWAmount) }
      : {}),
    amounts: amounts.map(toWAmount),
  });
  return {
    fraction: out.fraction ?? null,
    // The same verdict the shopping list discloses, so the prep sheet's
    // "batch est." chip can say which fix is needed rather than just that
    // something was guessed.
    reason: subRecipeBlockReason.nullable().parse(out.reason ?? null),
  };
};

const massGrams: MassGramsPort = (amount) => {
  try {
    // No mappings: this asks only whether the unit is a mass on its own terms,
    // which is exactly what a yield denominator needs. A non-mass unit throws.
    return wasm.conv_amount_to_kind([], "weight", amount).value;
  } catch {
    return null;
  }
};

export const WASM_YIELD_PORTS: YieldPorts = { yieldFraction, massGrams };
