import type {
  WAvailabilityInput,
  WAvailabilityResult,
  WDerivedNeedsInput,
  WDerivedNeedsResult,
  WNeedsInput,
  WNeedsResult,
} from "@cubby/recipebridge/worker";

import { wasm } from "~/server/wasm";

/**
 * Evaluate ingredient availability for a batch of groups in ONE WASM call. The
 * gram-first reconciliation + status verdict live in Rust (recipebridge's
 * worker-only `availability` module), shared with the costing engine's
 * conversion kernel; `AvailabilityService` owns the DB loads and reshapes the
 * result into the zod `IngredientAvailability` / `AggregatedNeed` output types.
 */
export const evaluateAvailability = (
  input: WAvailabilityInput,
): WAvailabilityResult => wasm.evaluate_availability(input);

export const convertDerivedNeeds = (
  input: WDerivedNeedsInput,
): WDerivedNeedsResult => wasm.convert_derived_needs(input);

/**
 * Flatten planned recipe lines into scaled per-ingredient needs, recursing
 * through sub-recipes by yield. Returns the needs plus every sub-recipe that
 * could NOT be expanded, which the caller is obliged to disclose.
 */
export const expandRecipeNeeds = (input: WNeedsInput): WNeedsResult =>
  wasm.expand_recipe_needs(input);
