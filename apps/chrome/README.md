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
browsers or turn one off. The extension caches config with an
ETag and reports its version and Chrome host permissions in a heartbeat.

The manifest requests HTTPS host access (`https://*/*`) for reading eligible
pages and opening inactive evidence tabs. It also requests `activeTab`,
`scripting`, `storage`, `alarms`, `tabGroups`, `contextMenus`,
`nativeMessaging` and `sidePanel`. Capture reads any HTTPS page Chrome lets it
reach, mail and bank pages included. It never opens or reads Cubby's own pages,
sign-in and CAPTCHA pages, IP addresses or internal hosts. Development builds also allow local Cubby origins.
Scripts and WebAssembly ship in the extension.

## Clip and capture

The toolbar popup and the side panel give one answer about the open page:
what Cubby knows, two or three facts, at most one next step and a link to the
record. When Cubby already has everything, there is nothing to do. The side
panel adds the pages Cubby read and recent activity. The settings button
holds everything else.

On a new page, the main button saves a product, recipe or order. **More ways
to save** adds a note, a wishlist, and a project or task. A page that is none
of those can go to a project or task. Capture offers nothing to save on bank
pages. Clips use `POST /api/capture/clip`.
The page reader collects bounded text and tables, selected metadata, links
and image candidates. It excludes form values, cookies and arbitrary script
state. Text a page shows is sent as it is, a card number included. Images can
be staged through `/api/capture/media-upload`.

With a connected, unpaused browser and host access, passive capture probes
settled pages locally. It requires a coherent receipt for a single order
with an unambiguous order number and corroborating transaction evidence.
Checkout forms, challenges, conflicting IDs and order lists cannot trigger
a passive clip. A qualifying receipt is rechecked before sending, and
recent fingerprints suppress repeats. The checkmark badge uses a cached
index of known URLs. A plus badge suggests a manual clip.

## Fill in orders and Pi browser reads

Open Capture on a store’s order history. On a recognized order grid,
Capture checks the store domain and visible order numbers against Cubby
and says how many of them Cubby has. Choose **Fill in the rest** or
**Check these orders** to have Cubby work on the others. On a single order
with missing details, choose **Fill in this order**. Cubby can follow a
visible order number to its detail page even when the store uses a separate
opaque order key. Opening Capture alone does not import orders.

On a saved order, **Itemized** means Cubby has the line items. **Settled**
requires posted payments visible to you that cover the order and pass
reconciliation. A pending charge can leave the order at **Itemized**
even when all the other checks pass.

Capture shows **Cubby is working on this** until the Run ends, then reads the
open page again and says what changed. Capture always fills gaps: it reuses
fresh evidence and investigates missing, stale or conflicting facts. To
revisit original sources, choose dates or limit a Run to included credits,
use **Reconcile now** on the Purchase, Vendor or Vendor Account in Cubby.
Identical requests join the active Run.

A Run starts with evidence from the page you have open. On a shared store
platform, starting from the exact store history lets Pi see the same paired
order links as a direct read of that history. Capture keeps links under that
history even on numbered pages. A platform-wide order list can supply links
for review. A bookmark alone cannot grant access to a site.

You can start from saved evidence
in Work without Capture on this browser. Site visits require a connected,
unpaused browser with access. Start a Product investigation in Cubby.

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
also carries a purchase order ID.

Cubby checks the Run's allowed origins, and the browser checks HTTPS, host
permission, blocked addresses and the landing page. The browser claims commands
through `/api/capture/commands/next` and reports to
`/api/capture/commands/:id/result`. Pi investigations allow up to eight pages per Run
or 64 for account reconciliation, including a page attached at launch.

In a tab Cubby opened, and only while nobody is looking at it, Capture first
opens the page's folded items: closed `<details>`, and buttons that show items,
packages or a receipt breakdown. It never presses a button that names an action,
such as cancel, return, buy or pay, or one that submits a form or sits in a
menu, dialog, header or footer. The observation names each one it opened. If a
button leads to another page, Capture loads the first page again and presses
nothing.

Each observation can include 24,000 characters of text, 200 links in reading
order, 40 image references and parsed tables. Menus come after the page's own
links. Pi sees the text with each link and photo marked where it stands. The
usual navigation checks still apply. Capture stages up to ten image files for an order observation
and up to four for other observations. A reference alone doesn't establish a Product match.
Pi chooses which visible link to follow from its label and destination. A
product-shaped path alone cannot establish a listing. Capture looks for
an explicit Product URL in the page's structured markup. Pi can also
read the destination to gather product evidence.

While Cubby reads a page it opened, or one you save, the page carries a soft
green edge glow, a live phase pill with a **Stop reading** button, and a green
working tab favicon. Background tabs stay tucked in a collapsed green
**⏳ Cubby** tab group. After a stop nothing more from the page is sent, and
the tab stays open. The Run goes on; cancel it on its page in Cubby. A page
Cubby may not read never carries the reading frame, apart from the warm orange
**⚠️ Cubby** alert group, orange tab icon, and wait pill on a tab that waits
for your sign-in or security check. Once you pass the page, a brief green toast
confirms Cubby is continuing.

Commands have no general click, typing, form submission or arbitrary script
action. Sign-in and challenges require the member.

If Pi asks a question or needs a missing page, answer in the popup, the side
panel or on the Run page. **Continue** checks whether Pi can read a pasted
HTTPS URL within the current selection. If Cubby refuses the URL, you can edit
it or choose **Skip this question** (**Skip wait** on the Run page).
Skipping sends your optional note without the URL and lets
Pi continue with the evidence it already has. For a date range, Pi uses saved
pages and verified links. Pasting a new URL cannot establish an order date.

The Run records progress and any decisions or requests for help. Cubby can
apply verified, reversible repairs under member policy and holds conflicts
for review. Starting reconciliation does not authorize overriding member
edits or decisions.

## Automatic Product research

With unattended work enabled, an idle browser can help fill missing Product
details after Cubby checks public sources. This includes earlier purchases.
Capture can read a matching order directly, or follow links through up to
20 order history pages to find it. It checks the account and order before
following the purchased item's listing. These reads leave folded sections
alone and skip image collection.

If a store opens with a different color selected, its default barcode
doesn't identify the item you bought. Cubby can keep a proven family
fact while leaving the variant open. Open the Purchase's evidence trail
to see the latest research outcome. A store sign-in can wait without
holding up the receipt.

## Parcel checks

Capture reads a store’s order history when a Run opens it or when you choose
**Check these orders** on it. It keeps no list of store accounts, and it
removes the history addresses that earlier releases saved.

Under **Check incoming packages**, Cubby turns on tracking sites supplied by
automatic setup by default (up to 20 exact HTTPS origins). Expand
**Manage sites** to turn individual sites on or off; turning a site off stores
a browser-wide opt-out that persists across reloads and browser re-enables.
Once one or more tracking sites are active, use **Pause package checks**
or **Resume package checks** to pause or resume parcel checks while preserving
your choices.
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
through the Cubby app's native bridge. Parcel checks require
Chrome.

When a scheduled check finds work, Capture checks the next eligible package
after each verified result. Each scheduled poll handles up to five commands.
If it reaches that limit, the next scheduled poll can continue. The 15-minute
discovery interval starts when Cubby reports no more eligible work and no
other local check is running. If Cubby skipped a site because a
previous check still holds its lease, Capture tries again on the next poll.

**Check now** asks for eligible work. It can return **No new check started**
when nothing is available. When a carrier pauses tracking, the Capture
icon shows **!** unless the current page has its own badge. Open Capture
to see which carrier needs attention. Open the verification tab there if it’s
still available, or open the carrier’s tracking page in Chrome. Verification
tab links stay available for up to 24 hours, and only for that exact open page in the same Chrome
session and active browser grant. Complete any verification, or if the tracking
page loads normally, choose **Resume** for that carrier to restart checks.
Resuming clears that verification shortcut and leaves the tab open.
Restore Chrome site access if needed. Then choose **Retry parcel** in
**Recent activity** for the selected failed check to retry just that parcel,
even during quiet hours. The carrier must still be enabled. Automatic checks
respect quiet hours.

## Pi commands

When Pi queues a command, Cubby signals connected Chrome browsers for the
member who started the Run. No Cubby tab needs to be open. The signal carries
only a revision. Capture checks for commands with its existing grant, even
during quiet hours for a manual Run. The signal never starts a parcel check. If the connection drops, Capture checks for a missed signal
on reconnect and keeps its regular minute alarm outside quiet hours. After
repeated failures it tries again every 15 minutes, including overnight.

The overlay explains why Capture opened the page. **View run** opens the
related Run in Cubby when one exists. Product research and other store
checks share the orange **⚠️ Cubby** group. It expands once when you need
to sign in and respects your choice to collapse it again.

When a store asks a Run for a sign-in or a check, Capture leaves that page open
in the background, one per site, and stops using the tab. **Open the site**
shows it, with a note that says what Cubby needs. Once the tab is past the
sign-in or check, or any tab shows your orders there, Cubby goes on by itself.
The Run waits a minute, and **Continue** works that long. After it ended, Cubby
starts one more Run when you are past the page within a day, unless you restarted
Chrome. A store that answers with its homepage shows no sign-in to wait for, so
there only your orders tell.

In Chrome, turn on **Notify me when a site needs me** in Settings to get one
desktop notification per Run and store. Chrome asks for the permission then. Safari has
no notifications for extensions.

## Diagnostics and recovery

- With the Chrome native host installed, run
  `pnpm --dir apps/chrome native-host:call '{"command":"inspectChecks"}'`
  to see site access for package checks on this browser. Browser pause and
  quiet hours are shown separately. Under `alarms`, `tasks` and `config` give the
  next scheduled times in Unix milliseconds. A null means the alarm is
  missing. Capture restores missing alarms on worker startup or a
  `wakeAgentCommands` request. That request polls for Pi commands immediately
  and leaves parcel checks on their regular schedule.
  If a manual Run started through MCP is waiting for Chrome, use
  `pnpm --dir apps/chrome native-host:call '{"command":"wakeAgentCommands"}'`
  to avoid waiting for the next minute alarm. If Pi spends longer than 30 seconds
  analyzing a page, Capture also checks for pending commands when it checks
  the retained tab’s Run status. These background checks respect quiet hours.
  A verification pause records an earlier
  interruption. The site may already load normally. This local check opens
  no tabs and returns no tracking numbers or page content.
- If signed out, sign in to Cubby in the same profile. If config sync fails,
  use **Try again**. If site access is missing, use **Allow on all sites** at
  the top of Capture. Use **Pause this browser** to stop all browser reads
  temporarily. Use **Disable this browser** to revoke its Cubby grant and
  **Turn Cubby back on** to reconnect an explicitly disabled installation.
- Local extension storage holds the installation ID, connection status,
  cached config and index, pause setting, up to 40 recent activity entries,
  and tracking-site choices and check state scoped to the grant. Activity can include order IDs, totals and item previews. Session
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
capture WebAssembly build needs Rust.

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

Run a focused check with `pnpm --dir apps/chrome test tests/capture.spec.ts -g "any store" --workers=1`.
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
without changing the installed connection, start a repair Run for it, or use
the DevTools bridge below.

### Private Capture corpus

Open **System → Capture corpus** in Cubby to inspect the observations for your
signed-in account. Search by case ID, site, title, type, `reviewed` or
`unreviewed`. A reviewed case has reference data. Unreviewed cases are useful
for reproducing failures but have no answer key. Record the Git revision with
the case ID when comparing results.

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

For offline testing with loaded resources, open the page through the
[DevTools bridge](../../.agents/skills/record-work/references/retailer-browser-evidence.md)
and run `pnpm cubby cdp mhtml <targetId> /private/path/example.mhtml` with a
new path outside the checkout. Scroll lazy photos into view first. Content
behind interactions or outside a virtualized list can still be absent. This
file may contain private data, embedded frames and signed URLs. Keep it
private and out of the corpus viewer.

On a background investigation page, Capture can load a labelled placeholder's
declared photo anonymously without a referrer. The URL must be one Capture
may open and match a visible photo on the same CDN except for one path
segment. Capture doesn't scroll the page.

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
exit. Restart for other source or archive changes. Test loading and staging in
the extension.

Chromium opens the archive offline with page scripts disabled. The command
prints counts for each archive. Chrome may save only the photo selected for the
original screen density. Pass `--scale=2` before the paths to replay a 2×
capture (default 1, range 1–4). Compare `orderPhotos.candidates` to see how
many distinct image URLs the reader kept.

The check exits with a nonzero status if a file cannot be read or has no HTTPS
address. It cannot recover missing bytes or confirm that a photo depicts the
ordered variant. Recapture the live page to test lazy loading.

`orderPhotos` counts
order rows and rendered photo occurrences, including repeats. The digest
covers photo URLs and their text offsets. Score the model’s order and photo
associations against reviewed answers separately.

`orderLinks` counts unambiguous order and detail URL pairs
and reports conflicting rows separately. Its digest covers the sorted pairs,
so changes to destinations show up even when the photos match. Compare
against the same archive because tracking parameters can change between
visits. `renderedDigest` covers every field in the investigation bundle,
including tables, row references and rendered positions. A missing row or
photo changes it even when the order pairs agree.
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
