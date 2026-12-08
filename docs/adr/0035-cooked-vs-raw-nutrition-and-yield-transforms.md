# ADR 0035: Cooked-vs-raw nutrition, yield transforms, and costing guardrails

Status: Accepted. Extends [ADR 0002](0002-meal-recipe-preparations.md) and [ADR 0003](0003-meal-nutrition-entries.md).

## Context

Cubby derives recipe nutrition by summing linked product nutrition (`Ingredient → Product → labelNutrition | USDA fdc_id`) through `recipebridge`'s consumption model, then scales meal portions by `portion_grams / yield_basis_grams`. For water-only cooking changes — simmering curries, reducing sauces, or steaming weighed batches of dry rice — conservation of mass and energy makes `raw_sum × (portion_grams / actualYieldGrams)` exact for calories and macronutrients, and often more accurate than generic USDA cooked entries whose assumed hydration differs from the home kitchen.

Real meal logging exposed four concrete problems with this model:

1. Meal portion scaling (`gramsForRecipeYield` and `food_calculation.rs`) inspected only primary `recipe.yield`, ignoring weight entries in `recipe.yield.equivalents` (e.g. `"Makes 2 cups (480 g)"`).
2. Sub-recipe costing (`sub_recipe_pairs` in `crates/recipebridge/src/costing/engine.rs`) emitted a bidirectional `1 batch ↔ totals.weight g` edge whenever a sub-recipe lacked a declared weight yield, causing gram-denominated parent lines to divide silently by raw (or water-omitted dry) ingredient weight instead of matching `needs.rs`'s `Unscalable` refusal.
3. Unmeasured/measured `frying_medium` and `dredging` rows drew their `BasisFraction` from the entire recipe's own-full weight rather than the enclosing section, inflating fry-oil absorption when unrelated sauces or broths sat in sibling sections.
4. Standalone cooked ingredients (`cooked short-grain rice`, `cooked bacon`) were created as unlinked `Ingredient` rows with no cost or pantry continuity to raw purchased products, and raw-vs-cooked USDA mismatches were silent.

## Decision

1. **Keep water-only yield math in `recipe.yield` and `MealRecipe` yields.** Do not add synthetic water-evaporation, alcohol-evaporation, or per-vitamin retention tables: weighed cooked yield (`actualYieldGrams` > `estimatedYieldGrams` > weight-convertible `recipe.yield` or `recipe.yield.equivalents`) already captures water loss/gain accurately without fabricated precision.
2. **Make raw sub-recipe weight output-only.** When a sub-recipe has no declared weight yield, its raw `totals.weight` may still report grams when the parent references it by volume, count, or batch, but it must never serve as a reverse `g → batch` denominator for a gram-denominated parent line.
3. **Scope `frying_medium` and `dredging` basis weights to their section.** Multi-section recipes compute per-section own-full basis weight and use it for section-local frying/dredging estimates whenever positive, falling back to recipe-wide basis otherwise.
4. **Surface raw-vs-cooked USDA mismatches as structured `RowDiagnostic` warnings.** Derive deterministic `raw` / `cooked` state from USDA food descriptions and compare it against the recipe line's parsed `form` / authored cues so 2×–3× state mismatches are visible in `explainRecipe` without blocking costing.
5. **Model cooked-from-raw foods with a hybrid approach (Phase 2).** Batch-cooked household staples with variable hydration and leftovers (steamed rice, stocks) remain Staple `Recipe`s; standalone cooked ingredients (`cooked rice`, `cooked pasta`, `cooked bacon`) link to their raw source `Ingredient` via a max-depth-1 self-FK (`derivedFromIngredientId`, `yieldFactor`, `nutritionMode: "conserved" | "override"`), routing cost and pantry availability through raw grams (`cooked_g / yieldFactor`) while allowing either conserved raw nutrition or a cooked USDA override (solving rendered-fat foods such as bacon). A single optional `retainedFraction` override on recipe lines covers rare consumption/refuse exceptions without rebuilding USDA releases.
