# Cubby verification map

This directory is the maintained map for verifying user-facing behavior in Cubby. Read this index before driving the app, then follow the matching feature file.

## Baseline preconditions

- Start an isolated local web instance with `CUBBY_DEV_INSTANCE=<slug> pnpm dev`.
- Run `CUBBY_DEV_INSTANCE=<slug> pnpm dev doctor --json` and require exit code `0` with `checks.ready: true` and `checks.database: true`.
- Authenticate the browser session through `GET <origin>/__dev/login?next=/` so the synthetic dev user (`dev@cubby.localhost`) holds a real session cookie.
- Expect the synthetic Cedar household corpus seeded by `apps/web/tooling/scenarios/corpus.ts`, including `Cedar Cotton Field Shirt`, `Cedar Cordless Drill`, `Cedar Breakfast Oats`, `Cedar Wardrobe`, `Cedar Pantry`, and `Cedar Raised Beds`.
- Never drive a running dev instance owned by another task or worktree.

## Driving conventions

- Start each recipe from the authenticated baseline state unless its preconditions specify signed-out or live production mode.
- Prefer ARIA roles, accessible names, and route URLs over CSS classes, DOM indices, or screen coordinates.
- Drive interactive web checks with T3 `preview_open`, `preview_snapshot`, `preview_act`, and `preview_wait_for`, or run the matching Playwright spec for isolated regression runs.
- Keep ad-hoc proof files in `/tmp/cubby-verify/<run-id>/<feature>/` so cleanup never removes evidence and the git worktree stays clean.
- Reset mutated local data with `CUBBY_DEV_INSTANCE=<slug> pnpm dev reset` when a test leaves dirty records behind.

## Proof and skip reporting

- Capture both the user action and the settled end state.
- Save a PNG screenshot (`preview_snapshot` with `save: true`) and the matching accessibility snapshot or API readout for every verified UI state.
- Confirm every write from a second read-only view such as a reload, list route, or `/api/operations/<operation>` read.
- Label each artifact with the feature ID and entry point used.
- Report an unreachable or failing precondition as a failure with the exact command and unmet condition. Never weaken a recipe to make it pass.

## Feature entry contract

Each feature file opens with an H1 title and a one-paragraph summary of user-visible behavior, followed by four H2 sections in exact order:

1. `Sub-features` lists short IDs with one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with T3 preview browser and Playwright` opens with `Preconditions:` and pairs each user action with exact commands and observable results.
4. `Gotchas` lists known traps that invalidate or stall verification.

Keep internal implementation details out of feature files. Record only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Today dashboard](./today-dashboard.md) covers authenticated landing, pulse and vitals, Needs you digest, key numbers, quick actions, and signed-out redirect.
- [Global search and command menu](./global-search.md) covers `/search`, type filters, preview inspection, empty and clear states, and the command palette.
- [Work and Needs you queue](./work-needs-you.md) covers `/work`, Handled and Rules navigation, quiet retry status, and System Pipelines cause drill-down.
- [Recipes and meal nutrition](./recipes-and-meals.md) covers creating a recipe with costed ingredients, unsaved-edit discard confirmation, and logging or editing meal product nutrition.
- [Products, inventory, and locations](./products-and-inventory.md) covers inspecting seeded products, valuation explanations, inventory placements, and nested locations with garden plantings.
