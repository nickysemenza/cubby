# Cubby Capture (Chrome, private)

A Manifest V3 extension that sends order facts from retailer order pages the
member opens to their own Cubby. Build and package it locally for private use
in your usual Chrome profile. Only the automated tests need an isolated profile.

## What it reads, and what it never reads

- Each supported retailer starts **off**. Turning one on asks Chrome for that
  retailer's host only (`optional_host_permissions`, today
  `https://www.amazon.com/*`). Installed permissions are just `storage` and
  `scripting`; there are no content scripts and no broad host access.
- With a retailer on, the background worker reads a tab only when it finishes
  loading an order details page of that retailer or when you click **Capture now**
  on that page (`src/retailers.ts`). Opening the popup on Your Orders previews
  visible order cards locally. It never follows a link automatically. Search
  and product pages are ignored. Without the host grant
  Chrome does not tell the extension a tab's URL at all.
- On such a page it runs `src/extract-amazon.ts` and sends only the
  allowlisted fields of `retailerIntakeOrder`
  (`packages/schemas/src/retailer-intake.ts`): order number, page URL reduced
  to its path and `orderID`, order date, currency, grand total, item lines
  (title, quantity, line amount, canonical `/dp/<ASIN>` link, image, seller)
  and summary charges. It never reads cookies, credentials, addresses or
  payment methods, and it never sends page HTML or screenshots. It does not
  crawl: only pages the member opens are read.
- An unchanged revisit is not re-sent (SHA-256 of the facts, kept locally);
  Cubby also treats a repeated order as a replay.

## Grocery receipts

The Whole Foods reader includes collapsed rows in the existing page. It keeps
printed line totals after promotions, weights in pounds and product links. It
requires items plus printed tax to match the receipt total in cents. Fresh
order cards are preview-only. No list is submitted as purchase evidence.

## Checking a capture

**Sent** means Cubby received order evidence. A Purchase may still be pending.
Click an order number to search Cubby for it. **Open Cubby** opens Work → Laptop.
Orders showing a gift card or points payment stay local for review because the
current intake cannot represent those payments separately from discounts.

## Authority

Cubby web's **Desktop order capture** settings (`CaptureSettings`) issue a capture key
for one of the member's own accounts at a supported retailer and show a
one-time connection code (`cubbycap1.<base64url origin>.<token>`). The
extension sends it as `Authorization: CubbyCapture <token>`. The key can only
call `POST /api/capture/retailer` and read or revoke itself
(`GET|DELETE /api/capture/grant`). Cubby stores only its SHA-256, re-checks the
member and the account on every capture. Amazon hosts in-store Whole Foods
receipts too. Enable them separately in the popup. The server routes those
receipts only to a unique live Whole Foods Market account of that member.
Missing or competing accounts block the capture. The client never chooses a Purchase, Project or Product. Revoking the
key in Cubby, turning the retailer off, or using **Disconnect and revoke key**
stops capture.

## Build, package, install

```sh
pnpm --dir apps/chrome build     # dist/ (load unpacked)
pnpm --dir apps/chrome package   # out/cubby-capture-<version>.zip (local only)
```

In the Chrome profile you use for shopping, open `chrome://extensions`,
enable Developer mode, choose **Load unpacked** and pick `apps/chrome/dist`.
Paste the connection code into the extension's options and approve the retailer.

The connection code selects the Cubby account for captures. If you switch
retailer accounts in the same profile, turn capture off before switching and
connect the matching Cubby account before enabling capture again.

The build needs only Node 24+ (it strips types with `node:module`); it has no
bundler and no runtime dependencies.

## Tests

```sh
pnpm --dir apps/chrome test
```

Playwright loads the built extension into a disposable Chrome for Testing
profile. Retailer pages are the synthetic fixtures in `tests/fixtures/`, served
by request routing, and Cubby is the local mock in `tests/mock-cubby.ts`, which
validates every capture against the real intake schema. The suite covers no
grant, opt-in, capture content, dedupe, replay, server revocation, turning a
retailer off and disconnecting.

Chrome cannot accept its own permission prompt under automation, so the opt-in
tests load a copy whose manifest already holds the retailer host, which is the
state Chrome leaves after the member accepts. The extension's own approval
step is still required in those tests.

Responses: `200 { status: "ingested" | "replayed", externalKey, match }`, or
`{ error, message }` with `401 unauthorized | grant_revoked`,
`403 binding_invalid | origin_forbidden | retailer_mismatch`,
`409 account_conflict`, `413 payload_too_large`, `422 invalid_payload`.
