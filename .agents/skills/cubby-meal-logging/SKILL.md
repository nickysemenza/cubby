---
name: cubby-meal-logging
description: Log a real eating event into Cubby's meal, recipe, ingredient, and nutrition model. Use when the user describes food eaten, asks to log calories/macros, identifies a Product/recipe they ate, adds another person's portion, or previews historical food logs.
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

Reuse the matching Product, Ingredient or Recipe. Verify the barcode, label,
portion units and preparation state before linking. A catalog link uses live
nutrition, so a correction to the catalog can change earlier servings.

For an unidentified dish, log a named manual food on the meal with the known
nutrients for that serving. Mark estimates explicitly. Leave missing nutrients
unknown and preserve reported zeros. Create a Recipe when the ingredients and
yield are known and portions or leftovers matter. Skip trace seasonings and
water and include oil or material seasoning.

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

## Preview a historical food log

1. Group one member's individual servings by household date and meal slot.
   Keep source times in evidence. Use a stable source slug and a unique
   `rowKey` per original serving, including identical servings. Keep keys
   stable across sorting, retries and overlapping exports.
2. Call `nutrition_read.preview_historical_batch` with up to 64 rows across
   up to 32 slots. Compare the existing foods and portions side by side with
   incoming foods. Check conversions against the source serving. Keep daily
   totals and estimates of weight trend or expenditure for local comparison.
   Exclude mirrored Health dietary records.
3. Review overlaps with the member. Choose `targetMealId` to append to a
   particular meal, choose `add` or `skip` per overlap, then preview again.
   Stop at preview unless the member has authorized the write.
4. Send the reviewed batch unchanged with its `previewToken` to
   `nutrition.apply_historical_batch`. Retry a lost response using the same
   keys. On a stale preview or a changed or deleted entry, inspect the new
   preview before proceeding. Never mint fresh keys to bypass conflicts.
5. Verify the affected days with `nutrition_read.daily_intake`. Explain
   differences from the source using the reviewed amounts, catalog nutrition,
   omitted duplicates and day boundaries. Keep the original log intact.
