# Products, inventory, and locations

Products act as Cubby's shared catalog for groceries, clothing, tools, and seed packets, connecting inventory placements inside a nested location tree, purchase evidence, valuation provenance, and garden plantings.

## Sub-features

- `product-detail` shows product identity, attached photos, inventory placements, and purchase relations at `/products/PRD-...`.
- `product-valuation-why` opens the field explanation popover showing effective value, override source, and fallback value on web and macOS.
- `location-tree-and-plantings` opens nested locations at `/locations/LOC-...` and displays stored inventory plus `#plantings` and `#garden-entries` for garden beds.

## How to get to it (user POV)

- Choose `Products`, `Inventory`, or `Locations` in the `Inventory` sidebar section (`/products`, `/inventory`, `/locations`).
- Open a product or location shortcode directly (`/products/PRD-...`, `/locations/LOC-...`, or `/$shortcode`).
- Open the same product or location in the Cubby iOS or macOS app through Search or the Inventory tab.

## Driving it with T3 preview browser and Playwright

Preconditions:

- Local dev is healthy and signed in with the synthetic Cedar corpus (`Cedar Cotton Field Shirt`, `Cedar Cordless Drill`, `Cedar Wardrobe`, and `Cedar Raised Beds` exist).

- **Open a seeded product.** Navigate to `/products`, search or filter for `Cedar Cotton Field Shirt`, and open its link. Confirm the level 1 heading reads `Cedar Cotton Field Shirt`, its synthetic photo renders without broken-image errors, and the inventory placement link `Cedar Cotton Field Shirt · Cedar Wardrobe` is visible.
- **Inspect nested location and garden bed.** Follow `Cedar Wardrobe` or open `/locations` and choose `Cedar Raised Beds`. Navigate to `#plantings` on `Cedar Raised Beds` and confirm both `#plantings` and `#garden-entries` render, with `Cedar Lettuce cultivar · Lettuce` linked inside `#plantings`.
- **Run web household exploration proof.** Execute `pnpm test:e2e:household` (`apps/web/tests/e2e/household-exploration.spec.ts`) to assert the wardrobe product detail and garden bed plantings in an isolated Playwright run.
- **Run macOS valuation and purchase-evidence proof.** Execute `pnpm --dir apps/web exec tsx tooling/native/mac-import-e2e.ts` to verify the macOS valuation explanation popover (`field.explanation.popover`) and product-to-purchase relation evidence.
- **Run iOS simulator product proof.** With `CUBBY_E2E_AGENT_DEVICE` set from `device_open`, run `pnpm test:e2e:sim -- --product-clarity` (or `pnpm test:e2e:sim` for search and detail smoke).
- **Proof.** Save the product detail screenshot and location `#plantings` snapshot in `/tmp/cubby-verify/<run-id>/products-and-inventory/` (or inspect `apps/web/artifacts/<lane>/<run>/` for native runs).

## Gotchas

- The synthetic corpus intentionally seeds one missing-bytes image attachment on `Cedar Wool Layer With a Particularly Long Descriptive Name for Narrow Detail Screens` to exercise the unavailable-photo placeholder. Do not treat that specific item's placeholder as a storage outage.
- Deleting or editing a seeded product during ad-hoc web checks mutates the local dev database for subsequent recipes; run `CUBBY_DEV_INSTANCE=<slug> pnpm dev reset` if you change baseline items.
- Native `sim-e2e.ts` and `mac-import-e2e.ts` create and drop ephemeral `cubby_sim_<hex>` databases automatically; do not point them at `cubby_dev_*`.
