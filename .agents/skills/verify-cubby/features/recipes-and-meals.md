# Recipes and meal nutrition

Recipes link structured ingredients to stocked products for live cost and weight totals, while meals record per-person portions and recompute calories and macros when foods are added, edited, or removed.

## Sub-features

- `recipe-create` creates a recipe on `/recipes/new`, calculates derived cost and weight from linked products, and redirects to `/recipes/RCP-...`.
- `recipe-unsaved-guard` prompts `Discard unsaved edits?` when canceling an edited recipe and keeps or discards changes according to the chosen button.
- `meal-food-nutrition` adds a product portion in a meal's `Add food` dialog, updates estimated weight and nutrient labels, edits the amount, and removes the item.

## How to get to it (user POV)

- Choose `Recipes` in the `Cook` sidebar section (`/recipes`), or open `/recipes/new` to create one.
- Choose `Meals` in the `Plan` sidebar section (`/meals`), or click `Log meal` from the Today header (`/`).
- Open any seeded recipe such as `Cedar Breakfast Oats` or seeded meal (`Cedar Pantry Lunch 1`) from `/recipes`, `/meals`, or `/search`.

## Driving it with T3 preview browser and Playwright

Preconditions:

- Local dev is healthy and signed in with the synthetic Cedar corpus (`Cedar Rolled oats`, `Cedar Breakfast Oats`, and `Cedar Pantry Lunch 1` exist).

- **Create a recipe.** Navigate to `/recipes/new`, snapshot the form, and fill `Enter recipe name` (`Verify Cedar Oats`), `Yield Value (Optional)` (`2`), and `Yield Unit` (`bowls`). Click the `Ingredient` button, select `Cedar Rolled oats` in the `Ingredient` combobox, fill `Amount` (`100`) and `Unit` (`g`), click `Add Instruction`, fill `Step` (`Simmer for five minutes.`), and click `Create`. The browser navigates to `/recipes/RCP-...` with level 1 heading `Verify Cedar Oats`, `Recipe Ingredients Table` linking to `Cedar Rolled oats`, and `Recipe summary` displaying derived cost and weight.
- **Verify persistence in list view.** Navigate to `/recipes?name=Verify+Cedar+Oats&view=table`. Confirm the row shows `Verify Cedar Oats` and `2 bowls`.
- **Exercise unsaved-edit guard.** Open `/recipes/RCP-...?edit=true`, append ` draft` to `Name`, and click `Cancel`. Confirm alertdialog `Discard unsaved edits?` appears. Click `Keep editing` to stay on `edit=true`, then click `Cancel` and `Discard edits` to return to the clean detail view.
- **Verify meal nutrition loop.** Open a seeded meal from `/meals`, open entity actions, click `Add food`, pick `Cedar Household Member` and `Cedar Rolled oats package`, enter `100` and `g`, and submit `Add food`. Confirm the member nutrition region updates calories and macros, then edit the amount or remove the added food so seeded data stays clean.
- **Run scripted Playwright proofs.** Run `pnpm --dir apps/web run test:e2e -- tests/e2e/create-recipe-full-flow.spec.ts tests/e2e/meal-nutrition.spec.ts`.
- **Proof.** Save screenshots and snapshots of the created recipe detail page, its `/recipes` table row, and the updated meal nutrition region in `/tmp/cubby-verify/<run-id>/recipes-and-meals/`.

## Gotchas

- Wait for form hydration before typing into `/recipes/new` or `?edit=true` so React does not overwrite early input.
- The ingredient-add button and row combobox both use the accessible name `Ingredient`. Distinguish them by role (`button` versus `combobox`).
- Logging a meal never deducts pantry inventory; do not assert inventory decreases after saving meal food.
