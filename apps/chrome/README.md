# Cubby Capture (Chrome, private)

Cubby Capture 0.6.3 is a private Manifest V3 extension. Build it locally for
the Chrome profile you use for shopping. The automated tests use a disposable
profile.

## Automatic capture

- Amazon starts off. Enabling it requests Chrome access to
  `https://www.amazon.com/*`. Whole Foods receipts require separate approval
  in the popup. Amazon Fresh uses Amazon approval and the paired Amazon account. Existing approvals carry forward on update.
- Opening Amazon **Your Orders** sends up to 50 visible, approved order
  summaries to Cubby. Each summary includes the order ID, merchant, date,
  total, unique product ASINs and explicit return status where shown. The summary endpoint returns
  missing and held IDs.
- For missing orders on that page, Cubby Capture opens up to 10 approved detail
  links in inactive tabs, one at a time. It follows the canonical same-host
  links from the current list and leaves pagination and recommendations alone. It closes its own tabs only while they remain inactive on the
  expected page. Activating a tab or navigating it away leaves that tab open.
  Sign-in, challenges, timeouts, revocation and disconnect stop the batch.
- Opening an approved order detail yourself uses the same capture.
  The extension checks permission and the capture key before reading. It sends
  the canonical order URL and printed order facts, including item lines,
  product links, product photos and summary charges. It omits payment-method
  identifiers, addresses, cookies, credentials, tracking parameters and page
  HTML. Only `storage` and `scripting` are requested at install.
- Unchanged direct visits are skipped using a local fingerprint. Orders
  requested by Cubby are submitted for acknowledgment. Automatic failures get
  up to three attempts per order in 24 hours, with a minute between attempts. **Sent** confirms that Cubby received evidence. **View order** and
  order links open the order detail on your connected Cubby. **Retry capture**
  appears after a failed detail capture.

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
The popup shows the build version and Git revision at the bottom. Product
previews from list cards stay local. Receipt photos are part of receipt intake.

The Whole Foods reader includes collapsed rows already on the receipt page.
It keeps printed line totals after promotions, weights in pounds and product
links. Items plus printed tax must match the receipt total to the cent.

## Additional Amazon pages

Open **Capture settings** to opt into any of the following. Each starts off.
Opening Your Orders also checks approved pages automatically for gaps reported by Cubby.
Up to ten additional tabs open sequentially. Each available page type gets a turn
before the queue repeats a type. Product IDs must match locally, tracking
and return links come from the order, and gift activity is checked once per batch.
Only matching facts go to Cubby. Unresolved pages share the bounded retry policy.
The popup keeps payment review visible when it rechecks saved evidence. Complete refers to the supported checks for
that list, not financial settlement. The extension keeps the most recent 50 accepted summaries and 50 capture results for
local matching. Revisit a receipt to refresh the list after updating.

- **Products from captured orders** matches an exact product ID locally before
  reading a title, brand, model or image. Unrelated browsing stays private.
- **Package tracking** requires an order number, a tracking ID and a recognized
  shipping status.
- **Returns and refund status** requires an order number and return reference.
  Starting a return does not prove a refund.
- **Order-linked gift card activity** requires a dated, signed amount and
  transaction reference. No claim codes or available balances are sent.

These observations appear under **Evidence** on the order. They cannot book a
purchase, charge or credit. If a layout lacks the necessary identifiers,
the extension skips it. Server checks run against the paired account.

## Connection and permissions

In Cubby **Desktop order capture** settings, issue a capture key for your
retailer account and paste the one-time connection code into the extension.
The extension sends the key as `Authorization: CubbyCapture <token>` when
calling `POST /api/capture/evidence`, `POST /api/capture/history`, `POST /api/capture/retailer`, and
`GET|DELETE /api/capture/grant`. Cubby stores the key hash and checks the
member and account on every request. It routes Whole Foods receipts to a
unique live Whole Foods Market account. The extension never selects a
Purchase, Project or Product.

Turn capture off before switching retailer accounts in the same Chrome
profile. Connect the matching Cubby account before enabling capture again.
You can stop capture in Cubby settings, in Chrome site permissions, or with
**Disconnect and revoke key** in the extension.

## Build, package and test

```sh
pnpm --dir apps/chrome build
pnpm --dir apps/chrome package
pnpm --dir apps/chrome typecheck
pnpm --dir apps/chrome test
```

In `chrome://extensions`, enable Developer mode and choose **Load unpacked**
with `apps/chrome/dist`. Packaging writes
`apps/chrome/out/cubby-capture-0.6.3.zip` for local use. The build uses
Node 24+ and the repository Rust/WASM toolchain. The module runs locally.

Playwright uses synthetic retailer pages and a local Cubby mock. The mock
validates detail captures against the intake schema and simulates the history
endpoint. To simulate accepting Chrome's host permission prompt, some tests
load a copy of the manifest with host permission granted. They still require
the extension's own approval.
