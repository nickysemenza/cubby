# Cubby Capture (Chrome, private)

Cubby Capture 0.10.0 is a private Manifest V3 companion for Cubby, ready for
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
- **One clip path.** Every send goes through `clip.ts` to
  `POST /api/capture/clip`: the popup, passive capture, order-list syncs and
  background tasks, with `intent` (`save`, `itemize` or `enrich`),
  `trigger`, and `taskId` where one applies. A caller that expects a store
  or an order (`expectedHost`, `expectedOrderId`) sends nothing when the page
  shows another. Activity records the shortcode, stage and an enrichment
  summary such as "2 products enriched · 1 photo added".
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
  **Update cover**. A receipt Cubby holds for review with no Purchase yet
  shows **Held for review** with **Review in Cubby**, never **Save order**.
  The popup skips Cubby's own pages.
- **Universal clipper.** An unseen page gets one primary action. Orders and
  recipes save in one click. Products and PDFs show a compact preview and a
  searchable destination picker (create a Product, attach to a Project,
  Product or Purchase). An order with no Purchase gets **Save order**. On a
  store Cubby hasn't approved yet, **Remember <domain> for future captures**
  names the scope Cubby suggests (`suggestedApprovalDomain`), or the page's
  own host before Cubby answers or with live memory off. It sends
  `approveDomain: true` with `approveDomainScope` set to exactly the scope
  shown, so Cubby never approves more than the label says.
- **Cover photos.** **Set as Cubby Product cover photo** on any image (or
  **Update cover** in the popup) stages the image and shows a preview with a
  Product picker. The worker fetches the image itself; when the CDN refuses,
  it crops the image out of a screenshot of the visible tab; when that fails
  too, Cubby gets the image URL.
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
  `POST /api/capture/tasks/next`. A task runs only while its mode is on
  (the member default or the account's override) and its store is approved
  and not denied, checked before the tab opens and again before sending;
  otherwise it reports `skipped`. Each task opens at most one quiet tab,
  waits up to 15 s and closes the tab. Tasks are spaced 3–5 s apart and
  capped by `backgroundDailyCap`. The landed page must stay on the task's
  `expectedHost`, and an order page must show `expectedOrderId`. Otherwise
  the task reports `failed` with `identity_mismatch`, as it does when the
  page navigates while it is read. What the tab read goes to
  `POST /api/capture/clip` (`trigger: "background"`) first; then
  `POST /api/capture/tasks/:id/report` sends only the outcome and a
  `browserTaskFailureReason`. A receipt Cubby holds for review reports
  `failed` with `held_for_review`. A sign-in, CAPTCHA or Cloudflare challenge
  page closes the tab and reports `needs_human`. A worker that restarts
  mid-task closes the orphaned tab and reports the task `skipped`.
- **Sign-in handoffs.** Paused accounts appear as **Sign in to <store> to
  resume**. **Open to sign in** opens Cubby's `resumeUrl` (or the account's
  own site) in front and calls `POST /api/capture/handoffs/:id/resume`.
- **Downloaded PDFs.** When `downloadPdfPrompt` is on, a finished PDF
  download from a readable site badges the toolbar with **PDF**. The popup
  offers **Send <file> to Cubby** with a destination picker. Only Chrome's
  download id, the file name and the site's origin are stored; the
  download's URL, which may be signed, is looked up from Chrome's download
  history when it is sent.
- **Checkout badge.** With `checkoutBadgeDetection` on and **Allow on all
  sites** granted, an order-confirmation page on an unapproved store gets a
  `+` badge. URL, title and `schema.org/Order` cues are checked on this Mac
  only; nothing is sent until you click.

## Policy lives in Cubby

Cubby's **Settings → Browser Companion** (`/settings#browser-companion`, the
section the Mac app opens too) holds every policy: member
defaults, per-VendorAccount overrides, approved and denied domains, and
background limits. The extension syncs it from `GET /api/capture/config`
with `If-None-Match`/`ETag` when it starts, when the popup opens, and every
15 minutes. Each sync is followed by `POST /api/capture/heartbeat` with the
extension version and the Chrome host permissions this profile holds, so
Cubby can show policy-versus-Chrome gaps per browser.

An order page is captured passively only when all of these hold:

- The store is in Cubby's `approvedDomains` (approval comes from nowhere
  else).
- The store's effective `passiveCapture` is on: its VendorAccount's value,
  else the member default.
- Chrome grants host access.
- This browser isn't paused.

The extension requests `https://*/*` host permission up front so approved stores
work without per-site prompts. If a profile restricts site access in Chrome, the
popup lists any Cubby-enabled store that is missing Chrome access, with
**Grant Chrome access**.

Locally the extension keeps only:

- the connection: origin, key, device label and refusal;
- the cached config and its `ETag`;
- the **Pause this browser** switch;
- recent activity, with entity shortcodes and stages;
- a pending PDF prompt (download id, file name and origin, never its URL);
- the rolling daily count of background tabs.

In-flight work stays in `chrome.storage.session`, which Chrome clears when
it quits: the runner's tab, a staged cover photo, sync progress counts and
the receipt fingerprints passive capture already sent.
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
token meta tags, hidden or editable regions, or cookies. Email addresses,
card-length numbers and long token-like strings in text are redacted.
Images and PDFs go through `POST /api/capture/media-upload` and a direct
`PUT` to the presigned URL.

## Connection and permissions

In Cubby, issue a connection code for this browser and paste it into the
popup. The extension sends the key as `Authorization: CubbyCapture <token>`.
**Disconnect and revoke key** calls `DELETE /api/capture/grant`. Revoking
the key in Cubby stops the extension at its next request.

A connection code is accepted only for a Cubby origin this build allows:
`localhost` and `127.0.0.1` always, plus the comma-separated `https://`
origins in `CUBBY_CAPTURE_ORIGINS` at build time.

Install-time permissions are `storage`, `scripting`, `activeTab`,
`contextMenus`, `alarms` and `downloads`, with `https://*/*` host access so
approved stores work without prompts. A profile that restricts site access
can grant a store's own origin from the popup. The
extension ships no remote code, and its CSP is `script-src 'self';
object-src 'none'; base-uri 'none'`.

## Build, package and test

```sh
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome build
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome package
pnpm --dir apps/chrome typecheck
pnpm --dir apps/chrome test
```

In `chrome://extensions`, enable Developer mode and choose **Load unpacked**
with `apps/chrome/dist`. Packaging writes
`apps/chrome/out/cubby-capture-0.10.0.zip`. The build uses Node 24+.

For a Chrome Web Store upload, add `-- --release` to the package command. It
refuses an empty or local `CUBBY_CAPTURE_ORIGINS`, checks the built files,
and prints the zip path, SHA-256 and version. The private trusted-testers
listing, submission copy and update flow are in
[Chrome Web Store release](../../docs/guide/chrome-web-store-release.md).

Playwright uses synthetic pages and a local mock of every capture endpoint
(`tests/mock-cubby.ts`). Every request is parsed with the server's own schema
from `@cubby/schemas/browser-companion`, and every mock answer with the server's output schema, so contract drift fails
the test that hit it. `src/api.ts` takes its wire types from the same module, type-only, so the
build loads no shared code at run time. The store pages are a synthetic
Shopify-style account (`tests/fixtures/shop-order*.html`). Some tests stand in for things Chrome for Testing can't do under
automation:

- **Accepting a host-permission prompt:** they load a copy of the manifest
  with host access already granted.
- **The activeTab grant from a toolbar click:** the cover-crop test adds
  `<all_urls>` to that copy.
- **Downloads of routed responses:** Chrome cancels them, so the PDF test
  starts from the state the downloads listener records.

`tests/capture.spec.ts` covers passive capture (approval, SPA route changes,
revisit dedup, conflicts) and the switches that stop it.
`tests/companion.spec.ts` covers config sync, live memory with gaps and
Enrich, the clipper, covers, order-list sync and enrichment, the background
runner, handoffs and the deny list. `tests/hardening.spec.ts` covers landing
checks, late navigation, the daily cap, sync recovery and what a bundle never
carries.
