# Evidence arrives in any order

Status: agreed product direction. This journey describes the intended outcome;
current writer, source-admission and review contracts still govern available
actions. It does not establish deployed or live acceptance. GitHub Issues owns
implementation and remaining work.

Start with an Email, a financial transaction, a retailer order, a receipt, a
photo or a manual record. Cubby should connect that evidence to the same real
purchase, payment, transfer or exact Product, however the evidence arrives.
Useful work happens automatically; unresolved facts remain visible through
the [shared work model](work-queue.md).

## Follow one order

Start with what the household still needs to know. Several Emails can describe
one Purchase. One Purchase can have a complete receipt, an unidentified Product
and a payment that has yet to post.

On the web and iPhone, compare the expense lines with the stated total.
Even when they match, check payment and delivery separately. Each item
shows its category decision and any missing Product details. Open the
evidence trail to see when Cubby received the source and recorded the order.
The Purchase checks cover the receipt. A missing barcode can still leave
[Product research](product-identity-journey.md#research-after-an-import) open.

```mermaid
flowchart TD
  Mail["Confirmation email"] -->|Order number| Match{"Same seller<br/>and order?"}
  Page["Signed-in receipt"] -->|Account and order| Match
  Match -->|Conflict| Ask["One question in Work"]
  Match -->|Verified| Order["One Purchase<br/>Buyer from account"]
  Notice["Shipping notice"] -->|Same verified order| Order
  Order --> Lines["Receipt complete<br/>18 + 12 + 3 tax"]
  Order --> Product["One variant missing"]
  Order --> Parcel["Delivery unknown"]
  Lines --> Spend["33 spent once"]
  Product -->|Exact size and model| Linked["Both products linked"]
  Parcel -->|Matching parcel scan| Delivered["Delivery verified"]
  Spend -->|Proven split| Balance["18 posted · 15 left"]
  Balance -->|Final 15 posts| Paid["Settled · 0 left"]

  classDef complete fill:#edf8ef,stroke:#47865b,color:darkgreen
  classDef pending fill:#fff6e7,stroke:#b87326,color:maroon
  class Lines,Spend,Linked,Delivered,Paid complete
  class Ask,Product,Parcel,Balance pending
```

In this example the receipt proves $33 of spending. An $18 debit settles part
of it only if the evidence identifies a unique split. A later $15 debit closes
the balance. Neither debit adds to spending. If two packages could explain the
same debit, leave the allocation open.

### What should change when evidence arrives?

| New evidence                                      | Use it for                                                                             | Leave alone                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| A card charge arrives first                       | Prioritize a receipt search in the permitted mailbox                                   | The order number and parcel identity remain unknown                 |
| A confirmation matches the seller and exact order | Link the original to the Purchase. Derive the buyer from the verified retailer account | Keep any explicit purchaser decision                                |
| A mail names an unknown order without its total   | Start the empty Purchase when the store's mail proves the order number                 | The total, lines and money remain unknown                           |
| A shipping notice repeats that order              | Link the notice. Update a parcel only when the evidence identifies it                  | A repeated order number alone cannot identify one box among several |
| A product page proves the variant                 | Fill the missing [Product identity](product-identity-journey.md)                       | The receipt total and delivery state stay the same                  |
| A carrier check finds a milestone                 | Keep the verified result on the Run for the matching parcel                            | A browser observation alone does not edit the Shipment              |
| An original arrives again                         | Reuse its result. Revisit a decision only when the evidence changes the answer         | Preserve later edits and avoid duplicate expenses                   |

### Where the time goes

Today separate mail Runs can each load the same order, discover available
tools and try a parcel update before linking a notice. The target is to share
the order context across those Runs. Keep each original and its outcome so
one failed lookup can resume without replaying a completed import.

For example, if a notice has no tracking number and no supported parcel match,
Pi should link the proven order directly and skip the parcel write. If a
later scan identifies the parcel, resume there. Show a single question in
[Work](work-queue.md) if a member must resolve conflicting evidence.

Measure elapsed time from the first usable evidence to each verified outcome.
Track waiting for a bank posting separately. Compare the same orders before
and after a change, including unresolved cases, member interventions, retries,
duplicate records and provider cost. A completed Run alone proves none of these.

## Discover from financial history

Cubby resolves financial merchant descriptions to Vendors before creating
Purchases just to discover email. A processor or marketplace description is a
lead, not proof of the seller. Uncertain vendor identity and missing websites or
logos go to research through the shared queue. A Vendor Account records a
member's relationship with a Vendor, not proof of a login. Importing or linking
purchase evidence creates or reuses it only for the member that evidence proves
bought the order: the member's own purchaser decision, the order page of a
vendor account signed in in that member's browser on the Vendor's own site and
naming the order id, or a direct order Email from a non-personal domain. The
Email must address the mailbox owner in To, with no other household recipient,
household sender, forward or third-party judgment. Without purchaser evidence an import waits for
the other member's original (when their Mail import runs) or asks the member
who bought it; payment matching then uses the bound member's cards. Cubby
creates a missing Vendor after researching its identity; an existing Vendor
with the same website domain or spelling is a candidate the research must name
as the seller or as distinct, never reused on that match alone. Duplicates that
slip through appear in the duplicate-Vendor review.

A delivery alert can reach someone else at the same address. Cubby can match
a carrier notice to another household member’s Purchase when that member’s
linked Email identifies the same parcel by its exact tracking number within
the same delivery period. The alert alone cannot establish who bought it.
A standalone Shop tracking entry can mirror that alert. A merchant’s direct
shipping Email and an actual checkout retain their own account evidence.
A tracking mirror never transfers the buyer’s Purchase to the observer’s account.
An order reference in a carrier alert alone cannot authorize a match.
Background processing revisits unlinked Shipments as evidence arrives.
Conflicting matches and member decisions take precedence over automatic linking.

## Mail import

Mail import is one switch per connected mailbox (Settings → Mail import, or
`purchase_import.set_mail_import` over MCP). While it is on, the daily discovery pass needs
no further approval. It classifies new mail from every sender so an unfamiliar
Vendor can be discovered. **Historical mailbox import** is a separate household
setting, off by default. It enables the broad crawl and automatic historical
Vendor, sender and unallocated-charge searches. Turn it off to park that work at
its checkpoint and free its mailbox slots. Turning it on instructs Cubby to
resume or recreate the crawl from saved coverage, including after an earlier
member cancellation. Cancelling a crawl while the switch is on stops that Run
until the next off-to-on transition. Set it with MCP `purchase_import.set_mail_history` or CLI
`cubby call purchaseImport.setMailHistory`. With it on, an owned mailbox crawl can
also be started with `purchase_import.crawl_mail_history` or `cubby call purchaseImport.crawlMailHistory`
and a `mailboxId`. Every search excludes Spam and Trash.

Use **Import mail history** on a Vendor or owned Vendor Account for an explicit
scoped import, including when the household switch is off. MCP
`purchase_import.controlled_mail_import` accepts the mailbox and `vendorId`,
`vendorIds` for several Vendors, or `vendorAccountId`. Requests queue in order
behind the mailbox's current search, and automatic imports keep running. With
several Vendors, a search they share runs once and each import handles one
Vendor. Mail whose sender does not name exactly one of them is saved but not
imported by that request. It uses matching retained evidence before looking for missing
originals. Broad-acquired undecided Email appears as **History saved for scoped
import** while off. A scoped import or matching new-mail thread can reopen it
without a standing assignment or a change to existing verdicts.

During the day, a newly classified related Email or a free Mail import slot
wakes the newest-first mail pass. Vendor and order changes request a full
discovery pass after five minutes so nearby changes can share one walk.
If a walk is already running, CronGate remembers what arrived. The next
step checks for ready mail, and another walk covers evidence that arrived
after the current walk began.

When every Mail import slot stays full, the walk goes on without the mail
that waits and asks for another full pass half an hour after it ends. An
unreadable original is tried again an hour after it fails. Overnight, a walk
pauses unless a member asked for one with **Run now**; the morning walk takes
over what it left.

Daytime purchase discovery admits retained Emails whose relevance classifier
still owes a verdict. The Reclassify Run uses the current checksum and reads
stored Answers before requesting a model call. It admits up to 32 new classifier
requests or unsent retries per household day through the funding ladder.
Saved Related and Unrelated verdicts apply to eligible originals, including
retained evidence from a stopped history crawl. This replay uses the stored
Answer and requires neither a Gmail fetch nor a model request. Daily maintenance
clears Cubby's local snippet, body and unpromoted attachment files for Unrelated
Email when no accepted evidence protects it. Cubby keeps the headers, checksum
and decision history. Gmail keeps the original.
For an unknown send, an exhausted retry or a classifier abstention, review the
original in the Email classification queue or wait for new original evidence.

A Member session lists the work with `purchase_import_read.mail_classification_queue`, claims Email codes with `run.member_session_start`, reads the original with `purchase_import_read.mail_read`, then uses `purchase_import.classify_mail` at that original's checksum.
Follow the queue's `nextCursor` even if a page has no claimable Emails.
For an Email roster read independent of claim eligibility,
use `entity_read.list` with `filters.pendingRelevance: true`. It reads in shortcode
order without counting. Keep `pagination.pageIndex` at 0 and set
`filters.relevanceAfter` to the last Email's code for each next page.
If the session cannot classify the evidence, release its claim and send the
remaining selection together to `purchase_import.email_reclassify` with
`fallback: true`.

A shared platform or personal mail domain cannot identify the seller by itself. Confirm
an exact address on a Vendor to attribute its mail and search it; removing the
attribution records an exclusion that automatic learning cannot reverse.
Conflicting receipts mark a learned mapping disputed without rewriting earlier
Purchases. An Email from such an address still imports when nearly all of the
address's accepted mail is the mapped Vendor's, the Email prints that Vendor's
name, and nothing in it mentions another store the address wrote for. Known
generic addresses, such as a store builder's order sender, never belong to one
Vendor. Importing one Vendor's mail also searches them for its name or aliases;
automatic discovery does not.

Mail coverage lists each Vendor once per mailbox, gaps first: purchase charges
with no order, order Email Cubby kept but never linked to an order, Vendors
Cubby can't search, then searches still running or waiting. A headline totals
the charges with no order, and a tab filters to each kind of gap. A charge
belongs to its member, so it counts once, on that member's first mailbox. A
Vendor Cubby can't search says why (no website, a website on a shared mail
domain, or no attributed order sender) and its row opens the fix. Unattributed
senders and Charges with no Vendor show what Cubby cannot yet place. Counts can
overlap across Vendors, and a completed search describes the scope scanned, not
proof that every purchase was found. Open a row to import one Vendor's mail for
a date range; it waits for the mailbox's current search, and automatic imports
keep running.

Pi imports what is unambiguous and leaves the rest in the Work queue. Each
unresolved Email becomes its own Work item, routed to an agent, to you, or to
Cubby itself when it is only waiting for another source. A transient failure
retries automatically with the same model; other failures stop with the raw
error. When every AI funding source refuses, Runs pause and resume when funding
returns.

A store can print one order as "123456" in one mail and with its own name, as
"STORE-123456", in another. A mail's import takes the form that a Purchase of
that Vendor already carries, and then treats it as any order with that number.
Any other prefix, and every suffix, stays a different number.

Pi can cite an order number that the Email's index misses. Such a number never
proves a second order. If the same Vendor has a Purchase with an equal total
within 14 days, Cubby asks, whatever its number or items. The one booked charge
that the order fits is still filled. If the total differs, or the dates are more
than 14 days apart, a second Purchase is possible. Merge the two.

The purchase import service owns the admission, settlement, retry and coverage contracts.

### Replay synthetic mail locally

Run `pnpm --dir apps/web test:pi-mail` from the repository root. To try
the indexed receipt, append `-t "replays case 2"`. The scripted fifth case (fourth with real inference) checks a receipt
whose ID the index missed and Pi cites from the visible body. A link or a mailbox
snippet cannot supply this proof. Use
`-t "parcel lifecycle"` for an order-only notice followed by a tracked
delivery and a duplicate. Only scripted replay inserts the forced attempt-limit case at position three. The build uses
the local cache. Each case starts Cubby in workerd with a disposable
Postgres database and delivers the Run step captured at admission.

To compare independent reads, run the same scripted fixtures twice.

```sh
MAIL_REPLAY_READ_CODE=1 pnpm --dir apps/web test:pi-mail
MAIL_REPLAY_READ_CODE=1 MAIL_REPLAY_SERIAL_READS=1 pnpm --dir apps/web test:pi-mail
```

The second script waits for the first Product lookup before starting the
second. Compare `nested MCP spans` in each case’s diagnostics. Run detail
counts overlapping intervals once and excludes idle time between calls.
Report setup and settlement separately. Neither run measures a model’s
decision time or browser navigation. Follow the [Pi acceptance scorecard](pi-acceptance.md)
for comparisons with real clients.

The coordinator, MCP tools and writers run locally. The model follows a
script. This checks whether the tools can finish the job without Gmail,
household records or paid inference. It cannot tell you which tool a
model would choose after a prompt edit. To exercise model choice, run
`pnpm --dir apps/web test:pi-mail:subscription -t "replays case 2"`.
This uses a signed-in ChatGPT subscription through Codex for each turn.
The subscription test offers Code Mode according to the Mail manifest.
Set `MAIL_REPLAY_READ_CODE=0` to measure the same task without it. Compare
the selected tools and actions in the report to see what Pi actually used.
Append `-t "hosted receipt"` to test a seller named by a payment platform.
When neither the sender nor the Run establishes the seller, Pi should
retain the identity gap in one turn, without public research or an import attempt.
Pi executes the selected tools against the same local fixtures. The replay command
rejects private inputs and has no paid fallback. Its timings include CLI
startup and its token usage is unknown. The separate `eval:mail-replay`
command uses native Gateway inference with an evaluation budget.

For a paired comparison, use the same authorized credit ledger and pricing
snapshot for every model. Set `MAIL_REPLAY_BUDGET_FILE` and
`MAIL_REPLAY_PRICING_FILE` to their absolute paths. Run one model at a time.

```sh
unset MAIL_REPLAY_INPUT_URL MAIL_REPLAY_SUBSCRIPTION MAIL_REPLAY_SCRIPTED MAIL_REPLAY_ESCALATION_MODEL
MAIL_REPLAY_READ_CODE=1 MAIL_REPLAY_MODEL=gpt-6-luna \
  pnpm --dir apps/web eval:mail-replay -t 'replays case (2|4)'
```

Check the actual model on every usage receipt and keep failed attempts in
the comparison. Stop on missing receipts or outstanding reservations.
Both receipt cases verify the saved order ID and Vendor in Postgres.
On the first Mail submission, the host can supply a complete admitted
Email with the first request. Partial reads and pending questions still
use the ordinary claim tool. A new claim ends reuse of the first read.

## Chrome Capture and Pi

See the [Cubby system map](cloudflare-platform.md#cubby-system-map) for the wider system.

Suppose a receipt is missing a product photo. A member can save the order page
from [Cubby Capture](../../apps/chrome/README.md), or start a Run and let Pi
look for the photo. The store session stays in Chrome. Cubby hosts Pi and
checks what the connected browser can read for that Run.

For a new private investigation the host loads the first page through
`run_read.repair_context` before the model starts. Pi can ask for subsequent
pages with `inspect_target_purchase`. The first page stays in the private Run
and is supplied only to requests in the original dispatch generation.
Public research does not receive it. Each visible
payment includes the signed amount allocated to this purchase, its kind,
status, transaction date and posting date. A pending refund does not reduce
posted spend. Missing payments may belong to another account, so this view
cannot establish an unpaid balance. Check the basis of a delivery event
before reporting that the parcel arrived.

If a saved order lacks a fact, Pi can use `run_read.repair_receipt` with
the purchase and Email shortcodes from the same order. A member must also
supply the active private Run shortcode. Each page checks the order selection,
current link, ownership and retained checksum. If the classifier could not
verify a quote, Pi can still read the completed Email through a current
order or parcel link. That exception cannot start a browser visit or
change the Email’s classification. A Run a member started on one purchase can also read the
store's Emails from within two weeks of its date that nothing else claims. They
must carry its order number or, when it has none, not another purchase's. Its
context lists them as `unlinked`. The response contains compact
text and a continuation for longer messages. Existing Run transcripts and tool traces
can retain returned text after the source is cleared. Clearing a receipt
blocks new reads. A missing or truncated receipt
leaves the fact open. Reading it grants no authority to change an order.

For a single online order with no starting page, Pi can open a direct
order link printed on a receipt. Cubby compares the pages identified by
up to six matching receipts and skips orders with more. Each sender must
identify the vendor. A shipping notice without a link can accompany a
confirmation that supplies one.
The page must carry the exact order number and use an already allowed
store host. When the number labels a single order detail link, Cubby can
request that link once without cookies and check the destination before
Chrome opens it. Cubby skips cross-origin redirects and ambiguous matches.
It checks the receipt set again before Chrome visits the page and when
Chrome returns evidence. The link alone cannot fill the saved order URL or
confirm delivery.

During account reconciliation, a complete order detail can also reveal an
unlinked receipt. Pi can read it using the order number and Email shortcode
shown together in the account context. The sender must identify the same
vendor and the original must belong to the member. The same retention
rules apply. The match alone neither links the receipt nor merges orders.

When several receipt lines already have authorized listings, Pi can pass up
to five URLs to one `browser_read` call. Chrome reads them in order. Each
distinct URL gets the same scope and budget checks as a single read. Pi
sleeps while Chrome works and reuses the child result after each wake.
A refusal or challenge stops the group and preserves earlier observations.
The preview includes the page reference and staged image keys. Ask for
the full page before relying on details missing from a preview.

```mermaid
sequenceDiagram
  participant Store as Store tab
  participant Ext as Chrome Capture
  participant API as Cubby Worker
  participant Pi as Hosted Pi

  Note over Store,Pi: Save one receipt
  Ext->>Store: Read order details
  Store-->>Ext: Items, totals and photos
  Ext->>API: Send clip and staged photo keys
  API->>API: Check permission, order identity and prior decisions
  alt Order needs a reading
    API-->>Ext: Return the new or matching Run
    API->>Pi: Supply the saved page
    Pi->>API: Cite that page and submit the items
    API->>API: Check an independent reading and reconcile money
    Ext->>API: Read the Run outcome
  else Existing result
    API-->>Ext: Return the record or hold
  end

  Note over Store,Pi: Investigate a missing product photo
  API->>Pi: Start Run with existing evidence
  opt A page read can fill the gap
    Pi->>API: Queue a browser read
    Ext->>API: Poll for work
    API-->>Ext: Return an eligible command
    Ext->>Store: Read approved page
    alt Store requires sign-in
      Store-->>Ext: Verification prompt
      Ext->>API: Report the interruption
      Note over Store,Ext: Member signs in before retry
    else Evidence available
      Store-->>Ext: Product details and photo
      Ext->>API: Post sanitized observation
      API-->>Pi: Resume Run with result
    end
  end
  opt Pi has evidence to cite
    Pi->>API: Cite the source and its photo
    alt Investigate
      API->>API: Keep findings on the Run
    else Repair allowed and exact product verified
      API->>API: Fill missing cover with Undo
    else Cover already set or product unproven
      API->>API: Save no photo and keep a finding
    end
  end
```

**Save a receipt.** The popup, passive capture on approved stores and order
sync all use `/api/capture/clip`. Capture checks eligibility locally and
stages thumbnails in R2. When the order needs a reading, Cubby starts or
reuses a private Run. Its first reply identifies the Run. Check the Run
outcome to see what Cubby saved.

Pi can cite only the supplied page. It cannot open another page or ask the
member a question. Cubby checks the claim against an independent reading
and the [payment evidence](#evidence-intake). A member can retry after undo
or a failed reading. Passive visits respect the undo.

Product clips enrich photos, titles and
identifiers. Recipe and PDF clips go to recipes and documents.

**Investigate a Purchase.** When Pi queues a command, the server signals
the member’s connected Chrome browsers. Capture requests work through
`/api/capture/commands/next` with its browser grant and
posts each result to `/api/capture/commands/{id}/result`. If the store asks
for sign-in, the Run waits a minute for the member and then ends. By day Cubby
asks for the sign-in on their phone, and it starts one more Run once Chrome is
past that page. In **Investigate** mode the
Run keeps the findings. In **Investigate & repair**, Cubby can also add the
order's items, save its order page, link items to Products and fill a missing
cover. Each change passes [its own checks](work-queue.md#session-authority)
and has Undo. If a Product match or order page needs a choice, Cubby asks the
Purchase's owner. The Run reports what else it could not save as findings.

**Background checks** can use the same poll. An authorized order lookup can
return a receipt preview, and a carrier check can send tracking text for Pi
to interpret. Both report to the Run. Neither creates a Purchase.

## Evidence intake

[Shop can track Shopify orders directly](https://help.shop.app/en/shop/delivery-tracking/track-orders).
It can also use a separately connected inbox. Cubby imports Gmail and Shop
independently and matches their evidence. An email-only Shop entry can help
locate a purchase without establishing spending.

For Monarch, an external agent reads transactions through Monarch MCP or
processes an export, then submits evidence through Cubby MCP. See the
[financial evidence playbook](../../.agents/skills/financial-evidence-import/SKILL.md).

```mermaid
flowchart TD
  Merchant["Merchant"] -->|Receipt| Gmail
  Merchant -->|Shopify order| Shop["Shop MCP"]
  Gmail -->|Optional inbox tracking| Shop
  Shop -->|Structured order| Order
  Shop -->|Email match| Email
  Gmail["Gmail discovery"] --> Email["Retained Email"]
  Email --> MailRun["mail_import Run"]
  MailRun --> Order["SourceOrderObservation"] --> PurchaseEvent["Direct purchase reconciliation"]
  MailRun --> Payment["PurchasePaymentEvidence"] --> PurchaseEvent
  MailRun --> Catalog["Vendor and Product resolution"] --> PurchaseEvent
  Chrome["Cubby Capture (Chrome MV3)"] -->|Receipt| Saved["Saved page Run"] --> Order
  Chrome -->|Product| Catalog
  Monarch["Monarch MCP"] --> Agent["Claude Code or Codex"]
  CSV["Statement export"] --> Agent
  Agent -->|finance.record| SourceRecord["SourceTransactionRecord"] --> Occurrence["SourceOccurrence"]
  Occurrence --> BankEvent["Direct bank reconciliation"] --> Transaction["FinancialTransaction"] --> PurchaseEvent
  Manual["ManualEntry"] --> BankEvent
  Manual --> PurchaseEvent
  PurchaseEvent --> Spending["Purchase, Expense and allocations"]
  PurchaseEvent -->|Unresolved choice| Needs["Needs you"]
  Needs -->|Member decision| PurchaseEvent
  Upload["Apple photo upload"] --> Images["Image and ImageSighting"] --> PhotoRun["photo_inventory Run"]
  PhotoRun --> Review["Photo review writer"] --> Stock["Product and Inventory"]
```

## Why Assign suggested a record

Open the image on Apple or web to inspect the latest saved suggestions.
Through MCP, call `entity_read.get` with `entity` set to `image`, the image
`id`, and `fields` set to `["capturedAt", "suggestionSnapshot"]`. Older images, web uploads and
bulk imports may have no saved suggestions. Opening the record never reruns recognition.

On Apple, choose **Assign** to run recognition and ranking again on the original
image. **Resume assignment** does the same for a pending upload whose bytes
arrived. Cancel to leave the image alone, or choose a destination to save the
attachment. A confirmed assignment replaces the previous saved ranking.

Assign shows five suggestions first. Expand **More suggestions** for the rest.
The device looks up image owners, records near the capture date, barcode and recognized text matches,
and assignments in the current batch. For meals it looks on the capture day.
A photo taken between 11 AM and 3 PM local time favors lunch or brunch over
a record that only matches the day. Cubby compares the capture hour with the meal slot.

A barcode match, verified image owner or decisive visual match goes ahead of
other candidates. Within each group the device combines identity, text, time
and batch evidence as `1 - (1 - identity) × (1 - text) × (1 - date) × (1 - batch)`.
It adds up to 0.08 for the image classifier and caps the score at 1. The label
names the strongest signal. Both recognized text and server search hits can
produce “Label text”. Use the score to compare records.

For a batch, compare each photo's rank with the batch rank. The shared list
uses each record's strongest photo. Check the candidate count before concluding
that a missing record was never considered. Cubby keeps up to 20 matches per photo, plus the first five batch matches and the chosen record if the engine scored it.

## Follow the evidence

A delivery event can lead to its order confirmation, receipt and payment.
Within the authorized mailbox, Pi should search, open and import supporting
originals for the same purchase without requiring a person to preselect every
message. Record the source identity and checksum; a search result alone does
not prove a purchase. Contextual reading and authority to mutate remain
separate, even when both can proceed automatically.

A standing purchaser fact lives on the mailbox owner's Vendor Account. Needs
you groups verified direct originals by Vendor and mailbox owner and shows how
many open records the answer covers. The same answer applies when another
direct original from that Vendor reaches that owner's mailbox. An
order-specific purchaser answer stays with the original Email and checksum.
A forwarded receipt alone does not establish the recipient's purchase or
VendorAccount: its import refuses until purchaser evidence exists, and linking
it to an existing Purchase binds nothing. Retaining a separate forwarded Email is not
by itself a duplicate purchase. Equivalent sources should converge without
duplicating canonical purchases, associations or spending: two Emails of one
order without an order id share its receipt identity (Vendor, date, total and
line amounts), and the second one's import refuses until it targets the first
Purchase or is reviewed as distinct.

## Converge on the financial event

One bank transaction is not necessarily one Purchase. Shipment charges or split
tender can settle one order, and one payment can cover several orders. Refunds,
card repayments, reimbursements, incoming payments and account transfers keep
their own financial meanings. Venmo email and Monarch evidence belong in this
same model, rather than a separate Venmo spending ledger.

For a distinct purchase event, reuse the existing Purchase and spending first.
If no receipt is available, supported booking can establish an orderless
Purchase with aggregate spending. Later itemization should replace that
aggregate through reconciliation, preserving truthful totals and attribution.
Neither a second source nor the payment's funding leg books the spending again.

Preserve each source's original dates, names, amounts and identifiers. Posting
can change observations. A transfer's two sides can retain different dates and
descriptions. Prefer provider identity links when available. Accepted bank
records keep their accounts and accepted bookings keep their Vendors. A moved
standing alias asks once per cohort when both accounts are live.

Automatically apply uniquely supported matches, booking and itemized
replacement when identity, attribution and money reconcile under the writer's
contract. Cubby can propose ambiguous relationships; review explains the
choice, supporting evidence and changes. Conflicts with accepted facts need
explicit reconciliation. Evidence convergence
owns the financial rules; [Product identity](product-identity-journey.md) owns
exact variants, itemization and physical ownership.

## Finish or explain what remains

Every entry point should show the connected records, committed changes and
remaining work. A missing website can wait for Claude/Codex research; a transfer
can wait for its posted counterpart; ambiguous settlement can wait for a
decision. Independent logo research never blocks an otherwise valid import.
When an import books the spending, the Email is imported and the Run counts the
booking. The Run shows each report against its record. Reusing the same evidence
returns the accepted Purchase. Work checks the current record to see what
remains. An arrival report waits for missing product lines or remaining stock
receipts. Work and Run attention use the same current receiving check. Stock
added outside receiving clears the wait while that stock is present. A
recorded receiving resolution closes the report. Cubby can itemise a recorded
Purchase from its first retained order Email when the lines, identity and
payment evidence agree and the recorded spending and settlement stay exact.
Findings that still need evidence remain on the Purchase for a Member session
or member review. An order review requires the retained source and current
source and payment ownership before offering a financial action.

Arrival, itemization and settlement do not receive or remove inventory.
Source coverage, financial correctness and physical ownership are separate
outcomes, each with its own evidence.

## Evidence routes and sources

Order evidence records how it reached Cubby in `evidenceRoute`
(`packages/schemas/src/data-sources.ts`):

| Route value       | Label                 | What records it                                                                                                              |
| ----------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `order_export`    | Order export          | Committing an imported store order history file (`order-export-import.ts`).                                                  |
| `browser_capture` | Browser capture       | The browser extension capturing a page (`capture-routes.ts`), or a page the member's Capture press sent along with a repair. |
| `pi_browser_read` | Page read by Pi       | A page Pi asked for in a repair.                                                                                             |
| `agent_page`      | Page read by an agent | A page a member's own agent asked for.                                                                                       |
| `message_receipt` | Text message receipt  | Capturing a forwarded text message receipt (`toast-receipt-handler.ts`).                                                     |

`pageRouteOf` in `browser-policy.ts` tells the three repair pages apart, for
both the writer and the trace.

A `null` route renders as **Route not recorded** (`evidenceRouteLabel(null)`).
Never infer a route from a key prefix.

To add a new **data source**: add its key to `householdDataSourceKey` or
`memberDataSourceKey` and its entry to `DATA_SOURCES` in
`packages/schemas/src/data-sources.ts`, then add its freshness read in
`apps/web/src/domains/observability/server/repo/source-freshness.ts`.

To add a new **evidence route**: add the value to `evidenceRoute` and its label
to `evidenceRouteLabels` in `packages/schemas/src/data-sources.ts`, and pass
`{ route: "<value>" }` at the entry point that writes the observation. The
database check constraint in `apps/web/src/server/db/tables/imports.ts` reads
from `evidenceRoute`, so a new value also needs a migration: run
`pnpm --dir apps/web db:generate`, then `pnpm generate`.
