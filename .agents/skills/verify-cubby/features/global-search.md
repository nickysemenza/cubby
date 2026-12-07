# Global search and command menu

Global search finds products, recipes, locations, purchases, and notes across Cubby from `/search` or the global command menu, filters results by entity type, previews a hit in place, and opens the record detail page.

## Sub-features

- `search-open` reaches `/search` directly or via navigation and opens the command menu from the header Search button or `Meta+k`.
- `search-match` returns matching records from the synthetic household corpus such as `Cedar Cotton Field Shirt` and `Cedar Breakfast Oats`.
- `search-filter` narrows results using the `Filter search by type` strip.
- `search-inspect-and-open` previews a selected hit in `Result preview` and opens its record detail page.
- `search-empty-and-clear` shows an empty state for a non-matching query and restores the default view via `Clear search`.

## How to get to it (user POV)

- Navigate directly to `/search` or `/search?q=<query>`.
- Choose `Search` in the mobile bottom navigation bar.
- Choose the `Search` button in the top header or press `Cmd+K` (`Ctrl+K` on non-Mac) from any authenticated page to open the global command menu.

## Driving it with T3 preview browser and Playwright

Preconditions:

- Local dev is healthy and signed in (`GET <origin>/__dev/login?next=/search`).
- The synthetic Cedar corpus contains `Cedar Cotton Field Shirt`, `Cedar Cordless Drill`, and `Cedar Breakfast Oats`.

- **Open search page.** Call `preview_open({ profileId: "incognito", target: { kind: "environment-port", port, path: "/__dev/login?next=/search" } })` (follow with `preview_status` or `preview_navigate({ timeoutMs: 45000 })` if cold Vite compilation exceeds 15 seconds) and `preview_snapshot`. The page heading reads `Search` and the search input labeled `Search Cubby` is visible.
- **Query a seeded product.** Type `Cedar Cotton Field Shirt` into `Search Cubby` via `preview_act({ action: "type", locator: 'role=searchbox[name="Search Cubby"]', text: "Cedar Cotton Field Shirt", clear: true })` and wait with `preview_wait_for({ text: "Cedar Cotton Field Shirt" })`. The URL updates to `/search?q=Cedar+Cotton+Field+Shirt` and lists `Cedar Cotton Field Shirt`.
- **Filter by type.** Click the `Products` filter with `preview_act({ action: "click", locator: "role=button[name=/^Products/]" })`. The URL updates with `type=product` and `Cedar Cotton Field Shirt` remains listed.
- **Inspect and open result.** Click `Cedar Cotton Field Shirt` with `preview_act({ action: "click", locator: 'role=link[name="Cedar Cotton Field Shirt"]' })` and wait with `preview_wait_for({ text: "Cedar Wardrobe" })`. The browser opens `/products/PRD-...` with level 1 heading `Cedar Cotton Field Shirt` alongside `Cedar Wardrobe`.
- **Check empty and clear states.** Return to `/search`, type `zzznomatchcubbyverify` into `Search Cubby`, and wait for `urlIncludes: "zzznomatchcubbyverify"`. Click `Clear search` (`locator: 'role=button[name="Clear search"]'`). The input empties and the URL drops the `q` parameter.
- **Verify command menu entry.** On `/`, click the top header `Search` button or press `k` with `modifiers: ["Meta"]`. Confirm the command menu dialog opens with search input focused, then press `Escape`.
- **Proof.** Save the populated `/search?q=Cedar+Cotton+Field+Shirt` snapshot and PNG (`preview_snapshot({ tabId, save: true })`) plus the opened `/products/PRD-...` detail screenshot into `/tmp/cubby-verify/<run-id>/global-search/`.

## Gotchas

- Local offline dev disables external AI providers, so semantic vector fallback does not run unless `CUBBY_DEV_PROFILE=integrations` is configured. Assert lexical matches from the Cedar corpus in offline dev.
- Search updates after a short debounce. Wait on visible result text or settled URL query parameters with `preview_wait_for` instead of fixed sleeps.
- Opening a result changes the URL to `/products/<shortcode>`. Navigate back to `/search` before testing a second query.
