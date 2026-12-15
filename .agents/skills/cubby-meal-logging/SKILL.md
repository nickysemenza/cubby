---
name: cubby-meal-logging
description: Log a real eating event into Cubby's meal, recipe, ingredient, and nutrition model. Use when the user describes food eaten, asks to log calories/macros, identifies a Product/recipe they ate, or adds another person's portion.
---

# Log a meal in Cubby

Model what happened without fabricating precision. A distinct dish is a
distinct recipe in the meal: portions are per recipe per eater, so shared rice
and stir-fry cannot be one ingredient list.

## Read and decide

Start with summary/count reads, narrow via paging, then fetch the selected
record. `activity_read.report` defaults to counts; pass `type`, `pageSize`, and
`nextCursor` to inspect a class. `nutrition_read.costing_explanation` defaults
to `detail: "lines"`; request `detail: "full"` only for nutrient totals or
drift.

Reuse an exact named recipe or Product; ask if several match. A repeatable
staple deserves instructions; a one-off plate can be a named ingredient list.
List meals for the date first and set `cooked`, `eating_out`/`takeout`, or
`other`.

Search before `entity.resolve` (`entity: "ingredient"`), which creates on miss.
Prefer an existing nutrition-linked ingredient and put detail in `rawLine`.
Create a distinct ingredient only when a new mapping would alter unrelated
recipes.

## Resolve nutrition and lines

Use the cheapest reliable source: exact Product/UPC, branded label plus USDA
(verify GTIN), prep-matched SR Legacy/Foundation `fdc_id`, or `labelNutrition`
on a meal-dated Product for one-off estimates. For generic foods, create
`"<name> (generic)"` with `fdc_id` and ingredient link; preserve actual UPCs.
Skip trace seasonings and water; include oil or material seasoning. Repoint a
wrongly linked Product, never a shared ingredient.

Match cooked vs. raw state (watch `raw_cooked_mismatch` and
`subrecipe_weight_yield_missing` warnings):

- **Batch-cooked staples** (steamed rice, stocks): `Recipe` with
  `isStaple: true`, raw/dry ingredients, and gram `yield` (or `actualYieldGrams`).
- **Standalone cooked ingredients**: set `derivedFromIngredientId` (raw source),
  `yieldFactor` (`cooked_g / raw_g`, e.g., `2.3` rice, `0.30` bacon), and
  `nutritionMode`: `"conserved"` (water-only; scales source cost, stock, and
  nutrients by `1 / yieldFactor`) or `"override"` (fat loss/oil uptake; source
  cost/stock, own cooked food nutrients). Add cooked volume mappings on the
  derived ingredient when measured by volume.
- **Refuse / retention exceptions** (bone-in meat, reduced marinade, drained
  oil): set `retainedFraction` in `(0, 1]` on the line or per-cook `decisions`
  to scale eaten weight/nutrients while keeping cost and shopping needs at 100%.

Use `costing_explanation` lines to fix gaps. Nutrient-free items need serving
mass and zero macros in `labelNutrition` (not `usdaUnavailable`). Cost and
volume need complete mappings to the priced/gram unit. Re-read until
`persisted.stale: false`.

## Log and verify

Add the recipe (`scale: 1` unless logging a fraction of a multi-serving recipe),
retain `mealRecipeId`, and save each eater's preparation. Set `actualYieldGrams`
to `grams` for a single-eater plate; use `estimatedYieldGrams` for guesses and
state the basis. For shared batches, scale ingredients and yield proportionally
before adding another eater's portion.

Set `intakeIntent: "logged"` only for portions eaten. For each eater, call
`nutrition_read.daily_intake(date, partyId, includeFoods: true)`. Verify the
food’s `intakeState` is `logged` even when planned meals make the day `partial`.
Report consumed kcal/protein/carbs/fat from `nutrition`. Label projections,
estimates, assumed meals and missing values.
