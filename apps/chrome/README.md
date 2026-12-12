# Cubby Capture (Chrome, private)

A Manifest V3 extension that sends order facts from retailer order pages the
member opens to their own Cubby. It is built and packaged locally, loaded into
a separate Chrome profile, and never published to a store, a release or any
other browser.

## What it reads, and what it never reads

- Each supported retailer starts **off**. Turning one on asks Chrome for that
  retailer's host only (`optional_host_permissions`, today
  `https://www.amazon.com/*`). Installed permissions are just `storage` and
  `scripting`; there are no content scripts and no broad host access.
- With a retailer on, the background worker reads a tab only when it finishes
  loading an order details page of that retailer (`src/retailers.ts`). Search,
  product, list and every other page is ignored, and without the host grant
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

## Authority

Cubby web's **Desktop order capture** settings (`CaptureSettings`) issue a capture key
for one of the member's own accounts at a supported retailer and show a
one-time connection code (`cubbycap1.<base64url origin>.<token>`). The
extension sends it as `Authorization: CubbyCapture <token>`. The key can only
call `POST /api/capture/retailer` and read or revoke itself
(`GET|DELETE /api/capture/grant`). Cubby stores only its SHA-256, re-checks the
member and the account on every capture, and files captures under that
account. The client never chooses a Purchase, Project or Product. Revoking the
key in Cubby, turning the retailer off, or using **Disconnect and revoke key**
stops capture.

## Build, package, install

```sh
pnpm --dir apps/chrome build     # dist/ (load unpacked) + build/ios/
pnpm --dir apps/chrome package   # out/cubby-capture-<version>.zip (local only)
```

Create a dedicated Chrome profile, open `chrome://extensions`, enable
Developer mode, choose **Load unpacked** and pick `apps/chrome/dist`. Then
paste the connection code into the extension's options and allow the
retailer.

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

## iOS Share intake

The iOS Share extension posts the same contract with the member's native
session:

```http
POST /api/capture/retailer
Authorization: Bearer <native session token>
Content-Type: application/json

{
  "version": 1,
  "client": "ios_share",
  "vendorAccountId": "VACCT-…",
  "order": { "retailer": "amazon", "orderId": "…", "pageUrl": "…", "orderedAt": "YYYY-MM-DD", "currency": "USD", "grandTotal": 0, "lines": […], "charges": […], "extractorVersion": "amazon-ios-…" }
}
```

`vendorAccountId` must be the member's own live account for that retailer.
The app lists those accounts with `GET /api/capture/grants` under the same
bearer (`eligibleAccounts`). Issuing and revoking keys stays with Cubby web.

`build/ios/CubbyCaptureSharePreprocessing.js` is a Safari
`NSExtensionJavaScriptPreprocessingFile` generated from the same extractor. It
returns `{ cubbyRetailerIntake: { ok: true, order } | { ok: false, reason } }`.
The file is checked in so Apple CI needs no `pnpm install`;
`node apps/chrome/scripts/build.ts --check` fails when it drifts from
`src/extract-amazon.ts`. When a share carries only a link, use explicit sharing
instead: the server never fetches retailer pages.

Responses: `200 { status: "ingested" | "replayed", externalKey, match }`, or
`{ error, message }` with `401 unauthorized | grant_revoked`,
`403 binding_invalid | origin_forbidden | retailer_mismatch`,
`409 account_conflict`, `413 payload_too_large`, `422 invalid_payload`.
