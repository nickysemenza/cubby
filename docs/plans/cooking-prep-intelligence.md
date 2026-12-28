# Cooking & Preparation Intelligence — Unified Minimal Design

Status: **Proposal / Design** (branch `t3/cooking-prep-intelligence`; no schema migrations or production mutations applied).

> **Core thesis:** **Zero new database tables, zero new pages.** Add two scalar columns on durable `Product` (`tareGrams`, `usableCapacityMl`) and four small optional columns on `MealRecipe` (`yieldDetails`, `cookNote`, `sharedGrams`, `closedAt`).

> **Privacy note:** All worked examples below are synthetic.

---

## 1. Exact Scope (One Release, Zero New Tables)

### A. Schema Delta — 2 Existing Tables Only

1. **`Product`** (`packages/schemas/src/entity-definitions/00-product.entity.ts`, surfaced on `kind = "durable"`):
   - `tareGrams`: `doublePrecision` nullable (`> 0`) — measured empty weight of a container, lid, pot, or pan.
   - `usableCapacityMl`: `doublePrecision` nullable (`> 0`) — working liquid/food capacity (not brim-full nominal).
   - Because lids and containers are already distinct durable `Product`s (and one lid SKU often fits multiple container sizes), each `Product` carries its own single `tareGrams`. Weighing a container + lid simply selects both `Product`s and sums their tares. Appliance-specific quirks stay in `Product.notes`.

2. **`MealRecipe`** (`apps/web/src/server/db/tables/food.ts`):
   - `yieldDetails`: `jsonb<YieldDetails>` nullable — optional container breakdown when weighed with tares (stays `null` for plain net-weight entry):
     ```ts
     type YieldDetails = {
       containers: Array<{
         productIds?: string[]; // durable Product IDs (e.g. [containerId, lidId])
         label: string; // copied at save time (e.g. "4 qt container + lid")
         grossGrams: number; // > tareGrams
         tareGrams: number; // >= 0, copied at save time so future edits never rewrite history
       }>;
       approximateVolumeMl?: number; // optional visual/fill-mark volume; never auto-derived from mass
     };
     ```
   - `cookNote`: `text` nullable — plain kitchen note (vessel used, timing tweaks, held-back finishing, deviations).
   - `sharedGrams`: `integer` NOT NULL default `0` — food served to guests/crowd outside individual `MealRecipePortion` entries (keeps personal nutrition exact without fake guest eaters).
   - `closedAt`: `timestamp` nullable — hides a finished or discarded batch from `Add leftovers` without attributing the remainder to an eater.

   - **Projection & legacy rules:**
     - Direct net entry writes `actualYieldGrams` and leaves `yieldDetails = null` (identical to today).
     - Container weigh-ins sum `(grossGrams - tareGrams)` in `crates/recipebridge` (validating `grossGrams > tareGrams`) and write the rounded total to `actualYieldGrams`.
     - Existing legacy `actualYieldGrams` rows stay untouched (`yieldDetails = null`).

### B. Four Exact UI Enhancements (Inside Existing Screens Only)

1. **Product detail (durable kitchenware)** (`apps/web/src/domains/product/ui/`):
   - Optional `tareGrams` (empty weight) and `usableCapacityMl` (usable capacity) fields on durable `Product`s.
2. **Recipe ingredients and method — "Last time" & quiet pot-fit tip** (`apps/web/src/domains/recipe/ui/recipe-workflow.tsx`, `RecipeSummaryView.swift`):
   - Right under the scale control: shows the most recent genuine cook (`Date · Scale · Made X g · "cookNote"`) with `Use this scale` and a `Previous cooks` disclosure.
   - Quiet tip **only** when the selected scale's known volume exceeds an owned vessel's `usableCapacityMl`. Hidden whenever everything fits.
3. **Kitchen Mode — inline scaled quantities, pinned timers & cook note** (`apps/web/src/domains/recipe/ui/recipe-cook-spread.tsx`, `RecipeCookModeView.swift`):
   - Verified inline scaled ingredient quantities anchored to `RecipeFlowPlan` (scales ingredients only — never times, temperatures, or pan sizes; preserves original prose + trailing chip when divided amounts are ambiguous).
   - Running timers stay visible across steps.
   - Inline **`Add note`** (`MealRecipe.cookNote`) and tap-an-ingredient **`Change for this cook`** (`MealRecipe.decisions`).
4. **Preparation / Portion sheet & smarter `Add leftovers`** (`apps/web/src/domains/meal/ui/meal-preparation/portion-sheet.tsx`, `use-meal-preparation-controller.ts`, Apple `report-meal.ts`):
   - **Default:** Single `Food weight (g)` input — identical speed to today.
   - **Opt-in `Use containers`:** Pick durable `Product`(s) with saved `tareGrams` (e.g. container + matching lid, or a one-off custom tare), enter `Scale reads (g)`, `+ Add container` for multi-container batches, and optional `Approximate volume`.
   - **Party / leftover closure right inside the existing sheet:**
     - Optional `Shared / guests (g)` field with a 1-tap **"Reweigh what's left"** calculator (subtracts container tare and computes `made − consumedPortions (date <= today) − left = shared`, never counting future planned meals as eaten).
     - Simple **`Mark finished`** toggle (`closedAt`) so finished/tossed dishes drop out of `Add leftovers`.
   - **Smarter `Add leftovers` picker:** Filters out `closedAt != null` and empty batches by default, showing remaining grams and container label on open dishes (and exposed on Apple via `meal.composition` report commands).

### C. Engine, MCP & Correctness Fixes

- **`crates/recipebridge`**: Pure Rust helpers for gross−tare validation/summation, `usableCapacityMl` fit checks, and verified `InstructionQuantityMention` scaling.
- **Additive MCP contracts** (`apps/web/src/contracts/*.contract.ts`):
  - `nutrition_read`: extend `meal.preparationsDetail` (`yieldDetails`, `cookNote`, `sharedGrams`, `closedAt`, `physicalRemainingGrams`), add `recipe.previousCooks`.
  - `nutrition`: extend `meal.savePreparation` with optional `yieldDetails`, `cookNote`, `sharedGrams`, `closedAt` (omitted fields never clear existing values).
  - `entity` / `product`: `tareGrams` and `usableCapacityMl` exposed natively on `Product`.
- **Two included bug fixes:**
  1. Align `resolve_line` (`crates/recipebridge/src/decisions.rs:322`) and `hasNutritionAffectingDecisions` (`apps/web/src/lib/recipe-decisions.ts:107`) when `subRecipeMode: "on_hand"` overrides `defaultSubstituteIngredientId`.
  2. Stop `PortionSheet` (`portion-sheet.tsx:218`) and Apple's `report-meal.ts:407` from resending null yield scalars and overwriting weighed yields when editing portions.

---

## 2. Explicitly Out of Scope

- No new database tables (`TareReference`, `PreparationLot`, `PreparationDisposition`, etc.).
- No JSONB `kitchenSpec`, `tareEstimated`, or `limits[]` (appliance quirks stay in `Product.notes`).
- No dedicated "In the fridge" page or `savedForLater` tracking workflow.
- No per-container nutrition engines, split trees, successor lots, or physical sub-recipe transfer ledgers (for partial finishing, exclude held-back lines in `decisions` + note it in `cookNote`, or add a second `MealRecipe` row if separate macros matter).
- No statistical yield models, formula fingerprints, Recipe VCS, BLE scales, QR scanning, or auto-decrementing `InventoryEntry`.
