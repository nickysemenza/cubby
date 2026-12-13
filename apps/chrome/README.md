# Cubby Capture (Chrome, private)

Cubby Capture 0.8.0 is a private Manifest V3 companion for Cubby, ready for
a Chrome Web Store private trusted-testers listing. It keeps the name of
earlier builds, so an installed extension upgrades in place. Automated tests
use a disposable profile.

## What it does

- **Receipt capture.** Amazon, Amazon Fresh and Whole Foods order details
  pages you open are read by the deterministic readers (`extract-amazon.ts`,
  `fresh.ts`, `grocery.ts`), checked by the shared receipt validator and sent
  to `POST /api/capture/retailer`. The popup shows Cubby's answer: the stage
  (**Settled**, **Itemized**, **Needs review** or **Captured**), the
  completeness score, and links to the Purchase on the web
  (`<origin>/PUR-…`) and in the app (`cubby://entity/PUR-…`).
- **Live Cubby memory.** When the popup opens on a page, it asks
  `POST /api/capture/context` what Cubby already knows: a Purchase with its
  stage and completeness, or a Product with "Bought N× · last $X" and
  **Update cover**.
- **Universal clipper.** An unseen page gets one primary action. Orders and
  recipes save in one click. Products and PDFs show a compact preview and a
  searchable destination picker (create a Product, attach to a Project,
  Product or Purchase). On a store Cubby hasn't approved yet, **Remember
  <domain> for future captures** sends `approveDomain: true`.
- **Cover photos.** **Set as Cubby Product cover photo** on any image (or
  **Update cover** in the popup) stages the image and shows a preview with a
  Product picker. The worker fetches the image itself; when the CDN refuses,
  it crops the image out of a screenshot of the visible tab; when that fails
  too, Cubby gets the image URL.
- **Your Orders sync.** On Amazon Your Orders, the popup sends the visible
  order numbers to `POST /api/capture/missing-orders` and offers **Sync N
  missing orders**. The sync reads those detail pages in one reusable
  background tab. With quiet backfill on in Cubby, the sync starts when the
  page loads. The extension never stores an order list.
- **Background tasks.** When Cubby enables background order fetch or Product
  enrichment, a one-minute alarm claims one task at a time from
  `POST /api/capture/tasks/next`. Each task opens at most one quiet tab,
  waits up to 15 s and closes the tab. Tasks are spaced 3–5 s apart and
  capped by `backgroundDailyCap`. What the tab read goes to
  `POST /api/capture/retailer` (a receipt) or `POST /api/capture/clip` first;
  then `POST /api/capture/tasks/:id/report` sends only the outcome and a
  `browserTaskFailureReason`. A sign-in, CAPTCHA or Cloudflare challenge
  page closes the tab and reports `needs_human`. A worker that restarts
  mid-task closes the orphaned tab and reports the task `skipped`.
- **Sign-in handoffs.** Paused accounts appear as **Sign in to <store> to
  resume**. **Open to sign in** opens Cubby's `resumeUrl` (or the account's
  own site) in front and calls `POST /api/capture/handoffs/:id/resume`.
- **Downloaded PDFs.** When `downloadPdfPrompt` is on, a finished PDF
  download from a readable site badges the toolbar with **PDF**. The popup
  offers **Send <file> to Cubby** with a destination picker.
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

A retailer is captured only when all of these hold:

- Cubby's `passiveCapture.value` is on for its VendorAccount. A Whole Foods
  `/fopo/` receipt on amazon.com belongs to the one account whose
  `vendorDomains` name wholefoodsmarket.com.
- Chrome grants host access.
- This browser isn't paused.

The extension requests `https://*/*` host permission up front so approved stores
work without per-site prompts. If a profile restricts site access in Chrome, the
popup lists any Cubby-enabled retailer that is missing Chrome access, with
**Grant Chrome access**.

Locally the extension keeps only:

- the connection: origin, key, device label and refusal;
- the cached config and its `ETag`;
- the **Pause this browser** switch;
- recent activity, with entity shortcodes and stages;
- a pending PDF prompt;
- the automatic-retry throttle.

In-flight work stays in `chrome.storage.session`, which Chrome clears when
it quits: the runner's tab, a staged cover photo and sync progress counts.
Both storage areas are restricted to trusted extension contexts with
`setAccessLevel("TRUSTED_CONTEXTS")`, so no page script can read the key.

## Privacy and the deny list

Before any feature runs a script in a tab or sends a URL, it checks the deny
list. The built-in list covers banks and brokerages, mail, sign-in and OAuth
hosts and paths, work and internal tools, and healthcare portals. Non-https
pages, IP addresses and `.local`/`.internal`/`.corp` hosts are denied too.
Cubby's `effectiveDeniedDomains` adds to it. A denied page shows **Cubby
doesn’t read this page.**, and nothing about it is sent.

Receipts carry only allowlisted order facts. Clips carry a compact bundle:

- JSON-LD and OpenGraph metadata;
- visible text and tables, bounded in size;
- the canonical URL, product and order links, and candidate image URLs;
- for recipes, a cleaned copy of the recipe card markup.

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
`contextMenus`, `alarms` and `downloads`. Host access is optional:
`https://www.amazon.com/*` for Amazon, a store's own origin when you grant
it, and `https://*/*` only if you allow the checkout badge on all sites. The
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
`apps/chrome/out/cubby-capture-0.8.0.zip`. The build uses Node 24+.

Playwright uses synthetic pages and a local mock of every capture endpoint
(`tests/mock-cubby.ts`). Every request is parsed with the server's own schema
from `@cubby/schemas/browser-companion` (receipts with the intake schema), and
every mock answer with the server's output schema, so contract drift fails
the test that hit it. `src/api.ts` takes its wire types from the same module. Some tests stand in for things Chrome for Testing can't do under
automation:

- **Accepting a host-permission prompt:** they load a copy of the manifest
  with host access already granted.
- **The activeTab grant from a toolbar click:** the cover-crop test adds
  `<all_urls>` to that copy.
- **Downloads of routed responses:** Chrome cancels them, so the PDF test
  starts from the state the downloads listener records.

`tests/capture.spec.ts` covers receipt capture, and
`tests/receipt-engine.spec.ts` runs the shared golden receipt vectors in the
service worker. `tests/companion.spec.ts` covers config sync, live memory, the
clipper, covers, Your Orders sync, the background runner, handoffs and the
deny list.
