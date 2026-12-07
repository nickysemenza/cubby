---
name: cubby-meal-logging
description: Log a real eating event into Cubby's meal, recipe, ingredient, and nutrition model. Use when the user describes food eaten, asks to log calories/macros, identifies a Product/recipe they ate, or adds another person's portion.
---

# Log a meal in Cubby

Model what happened without fabricating precision. A distinct dish is a
distinct recipe in the meal: portions are per recipe per eater, so shared rice
and stir-fry cannot be one ingredient list.

## Read and decide

Start with summary/count reads, then page through a narrowed result, then fetch
the full record only when it is selected. `activity_read.report` defaults to counts;
to inspect a class, call it with an explicit `type` and `pageSize` (for example
`{ type: "…", pageSize: 25 }`), passing `nextCursor` back as `cursor` for the
next page.
`nutrition_read.costing_explanation` defaults to
`detail: "lines"`; request `detail: "full"` only when nutrient totals or drift
are needed.

Reuse an exact named recipe or Product. If several candidates match, ask. A
repeatable staple deserves instructions; a one-off plate can be an accurately
named ingredient list. List meals for the date before creating one and choose
`cooked`, `eating_out`/`takeout`, or `other` to match how it arrived.

Search an ingredient before `entity.resolve` (`entity: "ingredient"`): that resolver creates a new
one without an exact match. Prefer an existing nutrition-linked ingredient; put
descriptive detail in `rawLine`. Create a distinct ingredient only when a new
nutrition mapping would alter unrelated recipes using the shared one.

## Resolve nutrition and lines

Use the cheapest reliable source: exact existing Product/UPC, exact branded
label plus USDA (verify GTIN by searching exact product/label), a prep-matched SR
Legacy/Foundation `fdc_id`, or explicit `labelNutrition` on a meal-dated Product
for one-off estimates. For fresh generic foods, create `"<name> (generic)"` with
`fdc_id` and ingredient link. Preserve actual UPC identity even when a generic
`fdc_id` gives better nutrition. Skip trace seasonings and water; include oil or
material seasoning. Repoint a wrongly linked Product, never a shared ingredient
whose existing recipes must keep their nutrition.

Match cooked vs. raw state deliberately (check `warnings` on
`nutrition_read.costing_explanation` for `raw_cooked_mismatch` or
`subrecipe_weight_yield_missing`):

- **Weighed batch-cooked staples** (e.g., steamed rice, stocks, broth, sauces):
  model as a `Recipe` with `isStaple: true`, raw/dry ingredients, and a gram
  `yield` (or `actualYieldGrams` on the `MealRecipe`). That captures exact
  water-cookdown/hydration without per-batch ingredient bloat.
- **Standalone cooked ingredients used across recipes or logged directly** (e.g.,
  "cooked white rice", "cooked bacon"): configure a derived `Ingredient` with
  `derivedFromIngredientId` pointing at the raw/dry ingredient, `yieldFactor`
  (`cooked_g / raw_g`, e.g., `2.3` for hydrated white rice or `0.30` for crisp
  bacon), and `nutritionMode`: `"conserved"` for water-only hydration/evaporation
  (inherits cost, inventory, and nutrition from the source at `1 / yieldFactor`),
  or `"override"` for fat/solid loss or oil uptake (inherits cost and inventory
  from the source while using its own linked cooked USDA food for nutrition).
  Never borrow raw cup densities for cooked ingredients; add cooked volume
  mappings on the derived ingredient if measured by volume.
- **Partial consumption / refuse exceptions** (e.g., bone-in meat weighed with
  bones, marinade cooked down into a glaze, drained frying oil): set
  `retainedFraction` in `(0, 1]` on the `RecipeSectionIngredient` line (or in
  per-cook `decisions`) to scale eaten weight and nutrients while keeping
  purchased cost and shopping needs at 100%.

Use `nutrition_read.costing_explanation` lines to find missing coverage. A
nutrient-free item requires a serving mass and all-zero macros in
`labelNutrition` (rather than `usdaUnavailable`) to clear recipe coverage. Cost
and volume units require complete conversion mappings to the priced/gram unit
(e.g., both `1 scoop = 5 g` and `1 each = 500 g`). Read again until
`persisted.stale: false`; a stale browser recipe table is not a data gap.

## Log and verify

Add the recipe to the meal (`scale: 1` unless logging a fraction of an authored
multi-serving recipe), retain `mealRecipeId`, and save each eater's preparation.
Set `actualYieldGrams` equal to `grams` for a single-eater plate; use
`estimatedYieldGrams` for guesses and state the basis (ask when unknown yield is
material). For shared batches, `grams` is each person's share, so enlarge
ingredient quantities and batch yield proportionally before adding another
eater's portion (confirmed first-eater grams stay valid).

Verify `nutrition_read.daily_intake(date, partyId)` for every eater: it must be `logged`,
have nutrition, and include the meal. Report per-meal kcal/protein/carbs/fat
and clearly name every estimate.
