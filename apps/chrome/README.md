# Cubby Capture

Cubby Capture is the Chrome companion for clipping pages, capturing completed
receipts as you browse, and supplying browser evidence to Cubby Runs.

## Install and connect

Use Chrome 120 or later in a regular profile. On macOS, run
`bash apps/chrome/updater/install.sh` from a trusted checkout to install the
native updater and stage the release. In `chrome://extensions`, turn on
**Developer mode** and **Load unpacked** from
`~/Library/Application Support/Cubby Capture/Extension`. For a local build,
load `apps/chrome/dist` instead.

Open the extension and sign in to Cubby in the same Chrome profile. Capture
uses the existing Cubby session cookie and a non-secret installation ID. Use
**Settings → Connections → Browser Companion** in Cubby to see connected
browsers and manage excluded domains. The extension caches config with an
ETag and reports its version and Chrome host permissions in a heartbeat.

The manifest requests HTTPS host access (`https://*/*`) for reading eligible
pages and opening inactive evidence tabs. It also requests `activeTab`,
`scripting`, `storage`, `alarms`, `tabGroups`, `contextMenus`,
`nativeMessaging` and `sidePanel`. Chrome site access and Cubby's deny policy
both apply. Cubby's own pages and sensitive sites such as bank, mail and
sign-in pages are excluded. Development builds also allow local Cubby origins.
Scripts and WebAssembly ship in the extension.

## Clip and capture

Use the toolbar popup to see what Cubby already knows about a page and save,
itemize or enrich it where offered. Clips use `POST /api/capture/clip`.
The page reader collects bounded text and tables, selected metadata, links
and image candidates. It excludes form values, cookies and arbitrary script
state. Images can be staged through `/api/capture/media-upload`.
The statement comparison action compares visible transactions with a
selected Cubby account. It is read-only and follows the same deny policy.

With a connected, unpaused browser and host access, passive capture probes
settled pages locally. It requires a coherent receipt for a single order
with an unambiguous order number and corroborating transaction evidence.
Checkout forms, challenges, conflicting IDs and order lists cannot trigger
a passive clip. A qualifying receipt is rechecked before sending, and
recent fingerprints suppress repeats. The checkmark badge uses a cached
index of known URLs. A plus badge suggests a manual clip.

## Reconcile now and Pi browser reads

Open Capture on your store’s order history. On a recognized order grid,
Capture checks the store domain and visible order numbers against Cubby.
Follow the Vendor and Vendor Account links to check the match. Choose
**Review order history** or **Fix visible orders** to start a review.
Pi can follow a visible order number to its detail page even when the
store uses a separate opaque order key. Opening Capture alone does
not import orders or enroll the account in scheduled checks.

On a saved order, **Itemized** means Cubby has the line items. **Settled**
requires posted payments visible to you that cover the order and pass
reconciliation. A pending charge can leave the order at **Itemized**
even when all the other checks pass.

Use **Reconcile now** on a Purchase, Vendor or Vendor Account in Cubby, or the
reconciliation controls under **Ask Pi** when offered in the extension.
**Fill gaps** reuses fresh evidence and investigates missing, stale or
conflicting facts. **Refresh all** revisits original sources, including
prior successes. Either date bound on an account is inclusive and excludes
undated purchases. Setting a date also detaches the current page in the
extension. On eligible pages, **Attach this page** supplies current page
evidence and starts checked. Clear it to start without that attachment.
On a shared store platform, attaching the exact store history lets Pi
see the same paired order links as a direct read of that history.
Capture keeps links under that history even on numbered pages. A platform-wide
order list can supply links for review. Automatic checks require a history
specific to one store and a recognizable signed-in account. On a shared host,
Cubby also checks that the address matches the Vendor’s saved order history
before starting a check and again before accepting results. A bookmark alone
cannot grant access to a site.
Select **Use included credits and plan only** to prevent paid fallback for
this reconciliation. Cubby skips the separate AI summary for these Runs.
Identical requests join the active Run. The popup and side panel show the
mode and selected dates. Account scans show how many saved purchases Pi
loaded. When Capture pairs order numbers with links in the store history,
a separate count shows how many of those distinct detail pages opened.
It excludes orders without a usable link. An opened page can still need
review or import.

You can start from saved evidence
in Work without Capture on this browser. Site visits require a connected,
unpaused browser with access. Product investigations have their own action.

When you save a Product, Capture can send a printed serving weight, measured
nutrients, ingredients and package weight from the listing to Work. Cubby
requires one Product with a matching barcode and an existing Ingredient link.
A private Product repair can use the same evidence from completed page reads.
Investigations never open these reviews. Check the variant and serving on the
package before selecting it. A listing cannot replace a saved label or USDA
link. Missing nutrients stay unknown.

Pi can request read-only browser commands for an active investigation
scoped to a Purchase, Vendor Account or Product. A read needs an authorized
starting URL. A reread needs a starting URL or a page already visited in the
Run. A follow needs a verified link from an earlier observation in that Run.
During a commanded read, Capture can pair an order with a detail link on
a subdomain of the requested site when the link's order ID matches the
number printed on the same card. It keeps both identifiers when the link
also carries a purchase order ID. This does not enroll a sign-in or expand
automatic order checks.

Cubby checks the Run's allowed origins, and the browser checks HTTPS, host
permission, deny policy and the landing page. The browser claims commands
through `/api/capture/commands/next` and reports to
`/api/capture/commands/:id/result`. Cubby allows up to eight pages per Run
or 64 for account reconciliation, including a page attached at launch.
Each observation can include 24,000 characters of text, 40 navigation links,
40 image references and parsed tables. On crowded pages Capture can include
up to 40 extra visible links that share a destination with a labeled photo.
The usual navigation checks still apply. Capture stages at most four image files per
page. Pi can inspect the remaining labels and dimensions in the full
observation. A reference alone doesn't establish a Product match.
When a page is crowded, Pi can reread from an exact visible heading to
bring later text and links into view. A missing or repeated heading keeps
the original view. Capture reserves room for menus and pagination. Pi
chooses which visible link to follow from its label and destination. A
product-shaped path alone cannot establish a listing. Capture looks for
an explicit Product URL in the page's structured markup. Pi can also
read the destination to gather product evidence.

Commands have no general click, typing, form submission or arbitrary script
action. Sign-in and challenges require the member.

If Pi asks for a missing page, paste its HTTPS URL in the side panel or on
the Run page. **Continue** checks whether Pi can read that page within the
current selection. If Cubby refuses the URL, you can edit it or choose
**Skip wait**. Skipping sends your optional note without the URL and lets
Pi continue with the evidence it already has. For a date range, Pi uses saved
pages and verified links. Pasting a new URL cannot establish an order date.

The Run records progress and any decisions or requests for help. Cubby can
apply verified, reversible repairs under member policy and holds conflicts
for review. Starting reconciliation does not authorize overriding member
edits or decisions.

## Order and parcel evidence opt-ins

When Cubby enables automatic setup in Capture's config, opening a signed-in
order history automatically enrolls that store account if its visible orders
match Cubby's local order index and you have not stopped checks for that store
or account. Automatic pauses (for example after a temporary sign-in challenge)
can resume on your next signed-in visit when the same account is verified,
at most once every 24 hours. Manual pauses and **Stop checking** always stay
in effect across browser re-enables and config refreshes.

You can also enroll or re-enable manually: open a signed-in order list in
Chrome and, in **Capture settings → Order history**, choose
**Enable checks for this account**. The control requires a matching
Cubby Vendor Account and a history address without a query or fragment.
Chrome keeps the history path locally. The enrollment sent to Cubby contains
the account reference, site origin and digests for the profile and address.
Capture verifies the signed-in profile and checks it again on every page.
It follows a visible Next link or the next number in a page navigation menu
when the link changes only the page number in a query or a trailing
`/page/2` path. Chrome keeps a fingerprint of that link for the Run, for
up to 14 days. If the fingerprint is missing or competing links disagree,
Capture leaves the check unresolved.
If the list is still loading or needs a button click to show more orders,
Capture leaves the check unresolved. It never clicks that button.
A filtered list can still confirm a matching order or provide a next page.
If Capture detects an active search, a date or status filter, or a partial
result count, it leaves an unmatched order unresolved at the end of the list.
A miss on an unfiltered enrolled history means only that Capture did
not find the order on the pages it checked. If the history shows the number
but Capture cannot verify the matching order, the check stays unresolved.
Capture never sends the sought order number as a search query.

When the order number is part of a detail link’s path, Capture checks
the number printed on the link or in a heading on the same card or table
row. If the row gives conflicting numbers or competing detail links,
Capture leaves that match unresolved. It does not open the detail link.

A history can point to order details on another host under the same store
domain. Capture can confirm an order when the only link in a section is
a detail link and its order ID matches the number printed beside the order
label. That match proves presence only. Capture leaves the link unopened
and sends no receipt from it.

On an enrolled page, a store can also identify its main list with Schema.org
`ItemList` and `Order` markup. Capture can verify an order without an English
list heading when its printed `orderNumber` appears inside the only link
in that row and matches the last segment of the same-origin URL. Without
a recognized heading, Capture leaves a missing match unresolved.

**Pause checks for this account** keeps the enrollment. To resume, open the saved history
page with the original account and choose **Verify this account**.
**Stop checking** removes the enrollment. A browser grant can hold up to
20 account enrollments. If a site omits a verifiable account marker,
Capture cannot enroll it for automatic checks. When Cubby recognizes the
Vendor Account, **Ask Pi** can still review the order history without
enrollment. A visible order number alone does not identify its detail link.

**Check this account** looks for one eligible order on the selected
enrollment. It follows verified pages for that Run only. It leaves other
accounts, parcels, Pi commands and the regular discovery schedule alone.
Explicit checks can run during quiet hours. Capture checks pause state,
permissions and the signed-in account on every page. Use **Reconcile now** on the Vendor Account to review a
wider period.

Capture shows the vendor name when Cubby confirms that the open page matches
the saved Vendor Account. To resume a paused check, open the original store
account and choose **Verify this account**. Stopping a check removes its
enrollment. To enable it again, use the signed-in order list and matching
Cubby Vendor Account.

A miss means the check did not find the order in the pages it read.

Under **Check incoming packages**, Cubby turns on tracking sites supplied by
automatic setup by default (up to 20 exact HTTPS origins). Expand
**Manage sites** to turn individual sites on or off; turning a site off stores
a browser-wide opt-out that persists across reloads and browser re-enables.
Once one or more tracking sites are active, use **Pause package checks**
or **Resume package checks** to pause or resume parcel checks while preserving
your choices. Existing grants migrate once from legacy carrier slugs
to their exact HTTPS origins.
When your Shop order includes a direct tracking link for that exact package,
Capture can use it on an enabled tracking origin. The link must carry only
the tracking number. Cubby checks the link again before accepting evidence.
If no link qualifies, Capture uses the Vendor's tracking URL template.

A carrier check can submit the matching tracking number and parcel excerpt
for Pi to interpret using the connected subscription. The dedicated carrier
reader can open a recognized tracking-details disclosure. Cubby verifies the
quoted evidence and records the outcome on the Run. These checks supply
evidence and previews. They do not save clips, book a Purchase or update
Shipment or financial records. Safari supports clipping and Run commands
through the Cubby app's native bridge. These order and parcel checks
require Chrome.

When a scheduled check finds work, Capture checks the next eligible package
or order after each verified result. It requests pending pages first when
an order spans several pages. Each scheduled poll handles up to five commands.
If it reaches that limit, the next scheduled poll can continue. The 15-minute
discovery interval starts when Cubby reports no more eligible work and no
other local check is running. If Cubby skipped a site or account because a
previous check still holds its lease, Capture tries again on the next poll.

**Check now** asks for eligible work. It can return **No new check started**
when nothing is available. When a carrier pauses tracking, the Capture
icon shows **!** unless the current page has its own badge. Open Capture
to see which carrier needs attention. Open the verification tab there if it’s
still available, or open the carrier’s tracking page in Chrome. Verification
tab links stay available for up to 24 hours for carrier checks and 30 minutes
for order history checks, and only for that exact open page in the same Chrome
session and active browser grant. Complete any verification, or if the tracking
page loads normally, choose **Resume** for that carrier to restart checks.
Resuming clears that verification shortcut and leaves the tab open.
Restore Chrome site access if needed. Then choose **Retry parcel** in
**Recent activity** for the selected failed check to retry just that parcel,
even during quiet hours. The carrier must still be enabled. Automatic checks
respect quiet hours.

An account mismatch pauses automatic order checks for that profile. Open
the original account and choose **Verify this account**. If the Run is
still eligible, Capture can resume on the same history page after the retry
delay. The first delay is five minutes and the second is ten. Verification
does not reset the three attempts per page or extend the approval.

## Pi commands

When Pi queues a command, Cubby signals connected Chrome browsers for the
member who started the Run. No Cubby tab needs to be open. The signal carries
only a revision. Capture checks for commands with its existing grant, even
during quiet hours for a manual Run. The signal never starts an order history
or parcel check. If the connection drops, Capture checks for a missed signal
on reconnect and keeps its regular minute alarm outside quiet hours.

## Diagnostics and recovery

- With the Chrome native host installed, run
  `pnpm --dir apps/chrome native-host:call '{"command":"inspectChecks"}'`
  to see site access for package checks and saved order accounts on this browser. Browser pause and
  quiet hours are shown separately. Under `alarms`, `tasks` and `config` give the
  next scheduled times in Unix milliseconds. A null means the alarm is
  missing. Capture restores missing alarms on worker startup or a
  `wakeAgentCommands` request. That request polls for Pi commands immediately
  and leaves parcel and order checks on their regular schedule.
  If a manual Run started through MCP is waiting for Chrome, use
  `pnpm --dir apps/chrome native-host:call '{"command":"wakeAgentCommands"}'`
  to avoid waiting for the next minute alarm. If Pi spends longer than 30 seconds
  analyzing a page, Capture also checks for pending commands when it checks
  the retained tab’s Run status. These background checks respect quiet hours.
  A verification pause records an earlier
  interruption. The site may already load normally. This local check opens
  no tabs and returns no tracking numbers, account IDs or page content.
- To enroll an already-permitted store's order history from the local host, run
  `pnpm --dir apps/chrome native-host:call '{"command":"enrollOrderHistory","payload":{"url":"https://store.example/orders"}}'`
  (optional `vendorAccount` asserts a match against the store's resolved Vendor
  Account shortcode). It uses the same Chrome host-permission, account-proof,
  order-list, and Cubby context checks as Capture settings and closes its
  temporary tab afterward.

- Use **Page diagnostics → Refresh** to inspect classification, order
  candidates, parsed structure, image candidates and access clues.
  **Copy JSON** also includes Cubby page context. Use synthetic pages for
  shared diagnostics because the snapshot can contain page text and IDs.
- On Chrome with the native host installed, use
  `pnpm --dir apps/chrome native-host:call '{"command":"inspectActiveTab"}'`
  or `{"command":"inspectUrl","payload":{"url":"https://shop.example/orders"}}`
  for a permitted page. Both use the same local snapshot as Page diagnostics.
  They require no DevTools connection. For a slow `inspectUrl` read, compare
  `loadMs` (opening and loading the tab) with `settleMs` (waiting for the DOM).
  When available, `dom.ready` reports whether the primary content looked ready
  and `dom.settled` reports whether the page went quiet before the deadline.
  Corpus exports omit these diagnostics.
  The `navigationDiagnostics` counts
  show where links dropped out, without saving rejected URLs. Compare
  `selected` with `navigationLinkCount` for further filtering before Pi.
  For a direct read of the current URL, **Order rows with Pi links** compares `linkedOrderCount` with
  `visibleOrderCount`. It counts distinct rows that retain a navigation
  reference after filtering and the link limit, including orders whose
  detail URL uses a different identifier. It does not verify the buyer.
  When the text labels order numbers, `orderReferences` counts distinct
  printed numbers and visible links containing one as a whole path segment
  or query value. Multiple links may refer to one order. For references
  rejected as another origin, `unpaired` counts where the row checks
  stopped. An unselected row matched the printed number but did not yield
  a unique retained link. The counts omit destinations and labels. They
  cannot authorize a visit or associate a purchase.
  A zero count does not prove that an order is absent. On order pages,
  `accountProof` distinguishes a missing marker, an invalid or conflicting
  marker, a change during inspection, and recognized profile sources.
  When generic proof is missing or conflicting, `accountSignals` shows
  which visible markers exist in the header or navigation. These flags
  contain no identifiers and cannot authorize an account. Recognition
  alone does not enroll an account.
- If signed out, sign in to Cubby in the same profile. If config sync fails,
  use **Retry sync**. Check **Chrome access** if the extension reports missing
  site access. Use **Pause browser** to stop all browser reads temporarily. Use **Disable
  this browser** to revoke its Cubby grant and **Re-enable this browser** to
  reconnect an explicitly disabled installation.
- Local extension storage holds the installation ID, connection status,
  cached config and index, pause setting, up to 40 recent activity entries,
  and order history and tracking-origin enrollment and check state scoped to
  the grant. Activity can include order IDs, totals and item previews. Session
  storage holds runner state, active Runs, verification tabs and recent receipt
  fingerprints. Chrome clears session storage on exit. Both areas are
  restricted to trusted extension contexts.

## Native updates and development

The macOS installer registers `com.cubby.capture.updater`. The host checks
the release archive's size and SHA-256 against the `chrome-latest` metadata
before staging it. The extension checks on startup and the config alarm.
If a Run, capture or open panel delays an automatic update, the next
scheduled task poll retries activation after its work finishes. It checks
the staged version locally without downloading again. The native
`inspectChecks` response includes `deferredUpdate` with the version and
last reason while a retry is pending. Use **Capture settings → Check for
updates** or **Reload now** when offered, or run the local-only
`pnpm --dir apps/chrome native-host:call '{"command":"activateUpdate"}'`
command to activate a staged or updated disk build when Capture is idle (it
defers the reload briefly so the reply flushes). This update path uses the
installed unpacked directory. The separate `com.cubby.capture` native host is
the local inspection and capture bridge.

Use the Node version in `.nvmrc` and run `pnpm install` at the root. A cold
capture WebAssembly build needs Rust and `wasm-pack`.

```sh
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome build
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome package -- --release
CUBBY_CAPTURE_ORIGINS=https://cubby.example pnpm --dir apps/chrome build:safari
pnpm --dir apps/chrome sync
```

`package` writes a versioned ZIP under `apps/chrome/out`. Release packaging
requires configured non-local HTTPS Cubby origins and disables local origins.
`build:safari` writes the extension embedded by the Cubby Apple apps.
On macOS, `sync` installs a developer build in the updater's shared
`Extension` directory. Reload it in `chrome://extensions`. Use **Reset to
release** to leave the local override.

### Local feedback loop

Run a focused check with `pnpm --dir apps/chrome test tests/capture.spec.ts -g "any non-denied store" --workers=1`.
This builds Capture, connects a disposable Chrome profile to a loopback
mock and checks what the server received. For test-only edits, use
`pnpm --dir apps/chrome exec playwright test` with the same filters to
reuse the build. Rebuild after changing extension code.

For a real local Cubby server, use a separate Chrome profile. The
development and release manifests share an extension ID. Load
`apps/chrome/dist` as an unpacked extension in the development profile. Open
**Capture settings**, enter the local origin and choose **Use server**.
The choice replaces the current connection in that profile. Leave the
installed release connected to production.

Offline Cubby disables coordinator dispatch. Use the
[subscription replay](../../docs/guide/pi-acceptance.md#real-inference-with-simulated-surroundings)
for model checks with fictional pages. To inspect a real signed-in page
without changing the installed connection, use the native bridge below.

### Private Capture corpus

Open **System → Capture corpus** in Cubby to inspect the observations for your
signed-in account. Search by case ID, site, title, type, `reviewed` or
`unreviewed`. A reviewed case has reference data. Unreviewed cases are useful
for reproducing failures but have no answer key. Record the Git revision with
the case ID when comparing results.

The native host accepts
`{"command":"inspectUrl","payload":{"url":"https://shop.example/orders","corpus":true}}`.
It returns simplified rendered HTML in `data.snapshot.html` locally. The
extension omits scripts, controls and hidden elements. Same-origin HTTPS
links keep readable paths, including short counts between words. A link
keeps its query only when it contains a single numeric `variant` value.
Treat the remaining text as private. The command never publishes a case.

The private development repository stores a JSON index and one file per
case under the SHA-256 digest of the account's user ID. Each case has
`id`, `observation`, nullable `expected` and optional `html`. Use a fresh case
ID for a new observation. For offline comparisons, use the observation as
input and keep expected results separate until scoring. The viewer displays
HTML as text. Keep page content, URLs and reference data out of source control
in this project.

Search for `html` to find cases with rendered markup. Captured tables keep
visible cells in order, including empty cells. Row numbers in `rowAssets`
start at zero and refer to the links and images in that observation. Optional
`thumbnails` map image references to embedded JPEG data URLs. The viewer
does not contact stores to load images. An order may link to a product
without displaying its photo. Capture the product page separately in that case.

In Run detail and the corpus viewer, **Photos in page order** shows photo
references in reading order, including repeats. For older captures without positions,
open **From Chrome · saved report** to inspect the original photo references.
A photo’s position alone cannot verify a Product
match. If scope checks remove a link or order, Capture drops the sequence.

For offline testing with loaded resources, run
`node apps/chrome/native-host/archive.mjs https://shop.example/orders /private/path/example.mhtml`
with a new path outside the checkout. Chrome saves the rendered page after
a bounded wait for lazy images. In the temporary tab, Capture scrolls to
offscreen rows with tiny placeholder images, then restores the scroll position.
On a temporary archive or background investigation page, Capture can load
a labelled placeholder's declared photo anonymously without a referrer.
The URL must pass the browser deny policy and match a visible photo on the
same CDN except for one path segment. Background investigations don't scroll.
Check `images.placeholders` for large visible slots still showing tiny or missing
images. The `loaded` count excludes spacers, including hidden tracking pixels.
Content behind interactions or outside a virtualized list can still be absent.
This local archive may contain private data, embedded frames and signed URLs.
Keep it private and out of the corpus viewer. Use the simplified HTML and
reviewed thumbnails for shared development cases. Safari lacks this export.

To check one or more saved photo pages against the current source, pass
their paths from the repo root. Generate the Capture WebAssembly bindings once
with `node tools/ensure.ts capture-web`. The check runs without building the
extension or opening a signed-in profile.

```sh
pnpm exec vpx apps/chrome/scripts/check-archive.ts /private/path/example.mhtml
```

For quick edits to `src/compact-bundle.ts`, pass `--loop` before any scale or
paths. Choose a few archives with HTTPS snapshot addresses. Press Enter after
each edit to run the reader again on the same offline pages. `changed` compares
the full investigation bundle with the first read. Press Ctrl-D to
exit. Restart for other source or archive changes. Only the first pass checks
the snapshot and placeholders. Test loading and staging in the extension.

Chromium opens the archive offline with page scripts disabled. The command
prints counts for each archive. `snapshotLinks` counts links in the simplified
HTML using the HTTPS address saved in the archive. Chrome may save only the photo selected
for the original screen density. Local archive replies report that density
as `archive.scale`. Pass `--scale=2` before the paths to
replay a 2× capture (default 1, range 1–4). Compare `orderPhotos.candidates`
to see how many distinct image URLs the reader kept.

The check exits with a nonzero status if a file
cannot be read, a visible photo slot still contains a placeholder or the
snapshot kept no HTTPS image URLs. It cannot recover
missing bytes or confirm that a photo depicts the ordered variant.
Recapture the live page to test lazy loading.

For a Chrome archive with an HTTPS snapshot address, `orderPhotos` counts
order rows and rendered photo occurrences, including repeats. The digest
covers photo URLs and their text offsets. Score the model’s order and photo
associations against reviewed answers separately.

`orderLinks` counts unambiguous order and detail URL pairs
and reports conflicting rows separately. Its digest covers the sorted pairs,
so changes to destinations show up even when the photos match. Compare
against the same archive because tracking parameters can change between
visits. `renderedDigest` covers every field in the investigation bundle,
including tables, row references and rendered positions. A missing row or
photo changes it even when the order pairs agree. A missing address yields `null`.
This check stops before
the browser sends evidence to Pi. Keep the output with the private archive.

In Run detail, expand **Evidence → Capture exchange** for a command. The
request shows the saved command fields. The report includes the observation
after Cubby checks the permitted links, or a recorded error. Grant IDs and
claim tokens are excluded. An initial page supplied by Capture has no
outbound command. The viewer reads saved data without visiting the store.

Image staging time covers the whole batch. When available, the breakdown
shows the longest individual fetch (including reading the body), encode,
upload reservation request and upload. These operations can overlap across
photos, so their durations needn’t add up to the total. A missing duration
means the phase wasn’t recorded. An attempted upload can still fail.

For synthetic cases, set `CUBBY_CAPTURE_RECORD_DIR` to an existing private
directory outside the checkout when running Chrome tests. The mock writes a
case per reported command, pairing the request and response by command and
lease. It never publishes them. In the private corpus, search for `synthetic`
or `production` to filter labelled cases. Older recordings may lack a request.
