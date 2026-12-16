# Cubby Capture (Chrome, private)

Cubby Capture is a private Manifest V3 companion for Cubby, ready for
a Chrome Web Store private trusted-testers listing. It keeps the name of
earlier builds, so an installed extension upgrades in place. Automated tests
use a disposable profile.

## What it does

- **One reader for every store.** No store has its own code. A page is read
  once by `compactPageBundle` (`compact-bundle.ts`) and ranked by
  `inspectBundle` (`inspect.ts`) into a page kind (`pdf`, `recipe`, `order`,
  `order_list`, `product` or `page`) and:
  - **Order number.** The number comes from JSON-LD, a labeled heading
    ("Order #501234"), the page title, or a query parameter the page also
    shows. Up to five candidates are kept, and tracking numbers are never
    candidates. Two different strong numbers on one page are a conflict, and
    such a page is never sent on its own.
  - **Order locator.** An opaque detail path such as
    `/orders/9000001234567` is sent as `orderLocatorUrl`, never as the order
    number.
  - **Order lines.** Each line carries its title, variant, quantity, amount,
    SKU and product link (origin and path, plus a `variant` or `sku`
    parameter), at most 100 lines. Each line's thumbnail is staged and
    referenced by its own `stagedMediaKey`.
  - **Order lists.** List rows pair an order number with a same-origin
    detail link in the same row. Action links ("Buy again", "Track
    package") and rows that name two orders are skipped. One card on an
    order list path (`/orders`) whose link leads to its detail page is
    still a list, never an order.
  - **Product identifiers** and a SHA-256 receipt fingerprint over the
    store host, order number, lines (with their product links and photos),
    total, and any refund, return, cancellation, adjustment or status line.
    Order numbers compare as Cubby keys them: `#AB-123` is `AB-123`, never
    `AB123`.
- **One clip path.** Every clip goes through `clip.ts` to
  `POST /api/capture/clip`: the popup, passive capture, order-list syncs and
  background tasks, with `intent` (`save`, `itemize` or `enrich`),
  `trigger`, and `taskId` where one applies. A caller that expects a store
  or an order (`expectedHost`, `expectedOrderId`) sends nothing when the page
  shows another. Activity records the shortcode, stage and an enrichment
  summary such as "2 products enriched · 1 photo added".
- **Missing orders.** Chrome handles background order and carrier checks.
  Safari can still clip pages and poll for Pi commands. Its native bridge
  cannot supply the Chrome extension origin required for evidence checks.
  An authorized check reads the signed-in account's
  history in an inactive tab. If Cubby requests receipt support, Chrome
  looks for one delivered Amazon or eBay order with the exact order number.
  Its structured data must give quantities and USD unit prices that add up
  to the printed total. Chrome sends at most 20 item titles, quantities,
  unit prices and the total with the matching order number. If the lines
  are ambiguous, the check can still report **Order found**. Cubby keeps
  an accepted preview on the Run. The check never sends a clip, books a
  purchase or adds a bank transaction.
- **Check incoming packages.** Enable each carrier in Capture settings on
  this browser. Previous tracking preferences do not opt you into sharing
  parcel details with Pi. Chrome follows redirects on the approved carrier
  origin and sends the matching parcel text and tracking number to Cubby.
  Pi uses the connected subscription. Cubby checks its quotes and records
  the outcome on the Run. Shipment and financial records stay unchanged.
  **Check now** asks for the next eligible job immediately. Open parcels
  become eligible again after four hours, or one hour when out for delivery.
  A transient failure waits one hour, then twelve on repeat. A challenge
  or lost permission pauses that carrier. Restore access and enable it again.
  Delivered parcels and shipments outside the 30-day window leave the queue.
- **Passive capture.** On an approved store whose policy turns passive
  capture on, an order page is sent once it settles (600 ms after load, an
  in-page route change or a title change). A page that shows no order yet
  is read once more 2 s later, unless it navigates or closes first. Three
  things must hold: one strong unambiguous order number, receipt signals
  (lines or a total), and no checkout form or challenge. Cubby's own pages
  are never read. A revisit with the same receipt fingerprint sends nothing.
- **Live Cubby memory.** When the popup opens on a page, it asks
  `POST /api/capture/context` what Cubby already knows. It sends the page URL,
  canonical URL, order number or candidates, order locator, identifiers and
  title. A known Purchase shows its stage, completeness and gaps ("2 items
  need Product links · 1 missing photo") with Cubby's recommended action:
  **Itemize order**, **Enrich order**, **Review in Cubby** or **View in
  Cubby** with **Refresh**. A known Product shows "Bought N× · last $X" and
  links to open it in Cubby. A receipt Cubby holds for review with no
  Purchase yet shows **Held for review** with **Review in Cubby**, never
  **Save order**. The popup skips Cubby's own pages.
- **Universal clipper.** An unseen page gets one primary action. Orders and
  recipes save in one click. Products show a compact preview and a
  searchable destination picker (create a Product or attach to a Project).
  An order with no Purchase gets **Save order**. On a store Cubby hasn't
  approved yet, **Remember <domain> for future captures** names the scope
  Cubby suggests (`suggestedApprovalDomain`), or the page's own host before
  Cubby answers or with live memory off. It sends `approveDomain: true` with
  `approveDomainScope` set to exactly the scope shown, so Cubby never
  approves more than the label says.
- **Order-list sync.** On any store's order list, the popup sends the
  visible order numbers with the page's origin and path to
  `POST /api/capture/missing-orders`. It then offers **Sync N missing
  orders** (missing and unitemized orders) and **Enrich N existing orders**
  (orders whose lines lack Product links or photos). The sync re-reads the
  list and opens each detail link in one reusable background tab. It checks
  that the landed page is on the same store and shows the expected order.
  After the line photos are staged, it checks again that the tab is still
  on the origin and path it landed on and still shows that order; otherwise
  nothing is sent. A sync is bound to the connection that started it: a
  disconnect, account switch, revocation or pause stops it at once, and
  nothing goes out under a replacement connection.
  It pauses between orders and stops at a sign-in. On an approved store with
  quiet backfill on, the sync starts when the page loads, within the rolling
  daily cap. The extension never stores an order list or detail links.
- **Background tasks.** When Cubby enables background order fetch or Product
  enrichment, a one-minute alarm claims one task at a time from
  `POST /api/capture/tasks/next`. A task runs only while its mode is on and
  its store is approved and not denied, checked before the tab opens and
  again before sending; otherwise it reports `skipped`. Each task opens at
  most one quiet tab, waits up to 15 s and closes the tab. Tasks are spaced
  3–5 s apart and capped by `backgroundDailyCap`. The landed page must stay
  on the task's `expectedHost`, and an order page must show
  `expectedOrderId`. Otherwise the task reports `failed` with
  `identity_mismatch`, as it does when the page navigates while it is read.
  What the tab read goes to `POST /api/capture/clip` (`trigger: "background"`)
  first; then `POST /api/capture/tasks/:id/report` sends only the outcome and
  a `browserTaskFailureReason`. A receipt Cubby holds for review reports
  `failed` with `held_for_review`. A sign-in, CAPTCHA or Cloudflare challenge
  page closes the tab immediately, reports `needs_human`, and puts that store
  on a 6-hour cooldown. A worker that restarts mid-task closes the orphaned
  tab and reports the task `skipped`.
- **Checkout badge.** With `checkoutBadgeDetection` on and **Allow on all
  sites** granted, an order-confirmation page on an unapproved store gets a
  `+` badge. URL, title and `schema.org/Order` cues are checked on this Mac
  only; nothing is sent until you click.

## Policy lives in Cubby

Open **Settings → Connections → Browser Companion** in Cubby to manage member
defaults, approved and denied domains, and background limits. The Mac app opens
the same section at `/settings/connections#browser-companion`. The extension
syncs these policies from
`GET /api/capture/config` with `If-None-Match`/`ETag` when it starts, when
the popup opens, and every 15 minutes. Each sync is followed by
`POST /api/capture/heartbeat` with the extension version and the Chrome host
permissions this profile holds, so Cubby can show policy-versus-Chrome gaps
per browser.

An order page is captured passively only when all of these hold:

- The store is in Cubby's `approvedDomains` (approval comes from nowhere
  else).
- `passiveOrderCapture` is on in Cubby settings.
- Chrome grants host access.
- This browser isn't paused.

The extension requests `https://*/*` host permission up front so approved stores
work without per-site prompts. If a profile restricts site access in Chrome, the
popup lists any approved store that is missing Chrome access, with
**Grant Chrome access**.

Locally the extension keeps only:

- the connection: origin, key, device label and refusal;
- the cached config and its `ETag`;
- the **Pause this browser** switch;
- up to 40 recent activity entries, including entity shortcodes, stages
  and accepted receipt previews with item titles, quantities and amounts;
- the rolling daily count of background tabs.

In-flight work stays in `chrome.storage.session`, which Chrome clears when
it quits: the runner's tab, sync progress counts and the receipt fingerprints
passive capture already sent.
Both storage areas are restricted to trusted extension contexts with
`setAccessLevel("TRUSTED_CONTEXTS")`, so no page script can read the key.

## Privacy and the deny list

Before any feature runs a script in a tab or sends a URL, it checks the deny
list. The built-in list covers banks and brokerages, mail, sign-in and OAuth
hosts and paths, work and internal tools, and healthcare portals. Non-https
pages, IP addresses and `.local`/`.internal`/`.corp` hosts are denied too.
Cubby's `effectiveDeniedDomains` adds to it. A denied page shows **Cubby
doesn’t read this page.**, and nothing about it is sent.

Clips carry a compact bundle:

- JSON-LD and OpenGraph metadata;
- visible text and tables, bounded in size;
- the canonical URL, product and order links, and candidate image URLs;
- for recipes, a cleaned copy of the recipe card markup;
- for orders, the order number, locator, fingerprint and line evidence.
  Product links lose tracking and signed query parameters. Thumbnails are
  fetched by the worker from their full URL, but Cubby sees only the bare
  image URL.

The bundle never includes form fields, passwords, inline scripts, CSRF or
token meta tags, hidden or editable regions, or cookies.
Images go through `POST /api/capture/media-upload` and a direct `PUT` to the
presigned URL.

## Connection and permissions

In Cubby, issue a connection code for this browser and paste it into the
popup. The extension sends the key as `Authorization: CubbyCapture <token>`.
**Disconnect and revoke key** calls `DELETE /api/capture/grant`. Revoking
the key in Cubby stops the extension at its next request.

A connection code is accepted only for a Cubby origin this build allows:
`localhost` and `127.0.0.1` always, plus the comma-separated `https://`
origins in `CUBBY_CAPTURE_ORIGINS` at build time.

Install-time permissions are `storage`, `scripting`, `activeTab` and `alarms`,
with `https://*/*` host access so approved stores work without prompts. A
profile that restricts site access can grant a store's own origin from the
popup. The extension ships no remote code, and its CSP is
`script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'`.

## Build, package and test

Run `pnpm install` at the repository root with the Node version in `.nvmrc`.
The build and typecheck commands restore the capture bindings through Nx.
Install Rust and `wasm-pack` for a cold build. esbuild bundles the extension
modules and the capture bindings. The extension loads the packaged WASM file
from its own origin.

```sh
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome build
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome build:safari
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome package
pnpm --dir apps/chrome typecheck
pnpm --dir apps/chrome test
```

The Safari target strips Chrome-only manifest keys (`sidePanel`, `tabGroups`, `key`, `minimum_chrome_version`, `incognito`), keeps `nativeMessaging` so `/api/capture/*` calls proxy through `SafariWebExtensionHandler` using the containing Cubby app's Keychain session token, reuses `apps/web/public/favicon.svg` as a single SVG extension icon, disables the Chrome native updater, and writes into `apps/apple/App/SafariExtension/dist` for embedding in both `Cubby-macOS` and `Cubby-iOS` (`CubbySafariExtension`).

In `chrome://extensions`, enable Developer mode and choose **Load unpacked**
with `apps/chrome/dist`. Packaging writes
a versioned ZIP in `apps/chrome/out/`.

For a Chrome Web Store upload, add `-- --release` to the package command. It
refuses an empty or local `CUBBY_CAPTURE_ORIGINS`, checks the built files,
and prints the zip path, SHA-256 and version. The private trusted-testers
listing, submission copy and update flow are in
[Chrome Web Store release](../../docs/guide/chrome-web-store-release.md).

For a parcel reader change, reproduce the layout with synthetic HTML in
`tests/parcel-reader.spec.ts`. Replay the injected reader, report schema and quote checks with synthetic model answers while iterating. Check the built extension once for navigation and reporting.

```sh
pnpm --dir apps/chrome exec playwright test tests/parcel-reader.spec.ts
pnpm --dir apps/chrome test tests/browser-evidence.spec.ts --workers=1 -g 'parcel disclosure|repeated tracking'
```

Playwright uses synthetic pages and a local mock of every capture endpoint
(`tests/mock-cubby.ts`). Every request is parsed with the server's own schema
from `@cubby/schemas/browser-companion`, and every mock answer with the server's output schema, so contract drift fails
the test that hit it. `src/api.ts` imports only types from that module. The store pages are a synthetic
Shopify-style account (`tests/fixtures/shop-order*.html`). Some tests stand in for things Chrome for Testing can't do under
automation:

- **Accepting a host-permission prompt:** they load a copy of the manifest
  with host access already granted.

`tests/capture.spec.ts` covers passive capture (approval, SPA route changes,
revisit dedup, conflicts) and the switches that stop it.
`tests/companion.spec.ts` covers config sync, live memory with gaps and
Enrich, the clipper, order-list sync and enrichment, the background runner
and the deny list. `tests/hardening.spec.ts` covers landing checks, late
navigation, the daily cap, sync recovery and what a bundle never carries.
