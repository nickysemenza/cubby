# Cubby Capture (Chrome, private)

Cubby Capture 0.7.0 is a private Manifest V3 extension. Build it locally for
the Chrome profile you use for shopping. The automated tests use a disposable
profile.

## Automatic capture

- Amazon starts off. Enabling it requests Chrome access to
  `https://www.amazon.com/*`. Whole Foods receipts require separate approval
  in the popup. Amazon Fresh uses Amazon approval and the paired Amazon account. Existing approvals carry forward on update.
- Only order receipt pages you open yourself are read. The extension never
  reads order lists or supporting pages and never opens tabs of its own.
- Opening an approved order detail sends it to Cubby. The extension checks
  permission and the capture key before reading. It sends the canonical
  order URL and printed order facts, including item lines, product links,
  product photos and summary charges. It omits payment-method identifiers,
  addresses, cookies, credentials, tracking parameters and page HTML. Only
  `storage` and `scripting` are requested at install.
- Every visit is sent; the extension keeps no fingerprint of what it already
  sent. Cubby replays an unchanged receipt and reports it as already
  recorded. Automatic failures get up to three attempts per order in 24
  hours, with a minute between attempts. **Sent** confirms that Cubby
  received the receipt. **View order** and order links search for the order
  on your connected Cubby. **Retry capture** appears after a failed capture.

## Gift cards and grocery receipts

For Amazon orders, the printed grand total stays as shown after gift card
tender. An explicit negative **Gift Card Amount** is sent separately as a
positive amount if it reconciles the printed total and the item and charge
amounts to the cent. Rewards and ambiguous tender need review. A gift card
refund requires an explicit completed credit, a positive printed amount,
a credit date and a stable printed refund reference. Pending and unknown
refunds do not change charges.

The Fresh reader requires a visible delivery or pickup confirmation. It checks the item count, printed line totals, delivery and bag
fees, tax and driver tip. It skips unsupported payments and unbalanced orders.
The popup shows the build version and Git revision at the bottom. Receipt
photos are part of receipt intake.

The Whole Foods reader includes collapsed rows already on the receipt page.
It keeps printed line totals after promotions, weights in pounds and product
links. Items plus printed tax must match the receipt total to the cent.

## Connection and permissions

In Cubby **Desktop order capture** settings, issue a capture key for your
retailer account and paste the one-time connection code into the extension.
The extension sends the key as `Authorization: CubbyCapture <token>` when
calling `POST /api/capture/retailer` and
`GET|DELETE /api/capture/grant`. Cubby stores the key hash and checks the
member and account on every request. It routes Whole Foods receipts to a
unique live Whole Foods Market account. The extension never selects a
Purchase, Project or Product.

A connection code is accepted only for a Cubby origin this build allows:
`localhost` and `127.0.0.1` always, plus the comma-separated `https://`
origins in `CUBBY_CAPTURE_ORIGINS` at build time. A build without that
variable connects only to a local Cubby.

Turn capture off before switching retailer accounts in the same Chrome
profile. Connect the matching Cubby account before enabling capture again.
You can stop capture in Cubby settings, in Chrome site permissions, or with
**Disconnect and revoke key** in the extension.

## Build, package and test

```sh
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome build
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome package
pnpm --dir apps/chrome typecheck
pnpm --dir apps/chrome test
```

In `chrome://extensions`, enable Developer mode and choose **Load unpacked**
with `apps/chrome/dist`. Packaging writes
`apps/chrome/out/cubby-capture-0.7.0.zip` for local use. The build uses
Node 24+. Receipts are checked locally by the same validator Cubby runs
(`packages/schemas/src/receipt-validator.ts`) before they are sent.

Playwright uses synthetic retailer pages and a local Cubby mock. The mock
validates detail captures against the intake schema. To simulate accepting Chrome's host permission prompt, some tests
load a copy of the manifest with host permission granted. They still require
the extension's own approval.
