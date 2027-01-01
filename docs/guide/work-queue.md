# One view of the work

**Work** opens the ledger (`/work`). Choose **Decide** (`/work?tab=decide`)
for questions that need a member. **Chrome** (`/work?tab=laptop`) groups
unresolved orders by verified retailer account. **Engineering**
(`/work?tab=engineering`) shows extraction failures.
**Changes** (`/work/handled`) remains available.
`workQueue.status` gives Work its Priority badge (`alertCount`, as on Apple)
and System its stuck badge (`stuckCount`) and full question count (`needsYouCount`).
Today on web and Apple shows the first five groups from the same
Needs you digest. A group opens its records, evidence and current answer
actions in place. Stuck work, schedules, shared limits, recent activity and
goal progress live in **Background work** (`/system/background`).
See [open work](#open-work) for routing.

Decide loads **Priority** first and groups optional questions below it. The
inbox requests 50 groups at a time and keeps loading while you review. You
can skip a group for this visit. Open **Record checks** to see missing
evidence by cause. Opening one cause loads the affected records. A partial
read leaves a retry option.

Under **How Cubby knows this**, choose **View work for this record** to open
its ledger casebook (`/work?record=<shortcode>`). Use **Review in Work** on a
question to open it directly. If that
question closes or you lose access, the link stops there. **Copy for MCP**
copies a read-only request with the question ID. The receiving client must
sign in and read the current question with its own access. Copying the
request grants no permissions.

| Surface                                | Purpose                                                                                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ledger (`/work`)                       | Work in progress, open checks, waits, and work linked to a record.                                                                                               |
| Decide (`/work?tab=decide`)            | Member questions (`NeedsYouQuestion`) answered in place with `AuditLog` undo.                                                                                    |
| Changes (`/work/handled`)              | Receipts by day with domain and record filters; Cubby's changes via `AuditLog`.                                                                                  |
| Background work (`/system/background`) | Shared limits, goal ledger, recent activity with "why" panel, stuck items, and drill-downs (`view=queue`, `mail`, `reconciliation`, `providers`, `jobs`, `map`). |
| System → Runs (`/system/runs`)         | Retained Runs; a Run's record stays at `/runs/$shortcode`.                                                                                                       |
| Settings → Maintenance                 | Upkeep and one-off repairs.                                                                                                                                      |

## Reading the ledger

Select a row to see why it ranked there, what evidence is missing and which
attempts ran. The rank is a forecast. Mail and Chrome can run at the same
time. Each checks its own permissions, limits and prerequisites before it
starts. A completed store visit can leave an order open if the page didn't
identify the exact order or item.

Open **Partial coverage** to see which checks couldn't finish. Missing sources
can change the order of the list. If Work can't confirm a record's priority,
it hides the priority controls. Choose **Refresh Work** to try again.

Deadlines come first. Within a turn, Cubby weighs time waiting, purchase
recency, capped value and the checks the step could resolve. Older orders
can use a spare browser turn once per member per household day. A failed
attempt waits for a retry opportunity or new evidence.

- **Move up** follows the outcome into later steps until it's verified or
  dismissed. Give a reason and use **Undo move up** to restore its usual
  priority. Other checks on the same record keep their place.
- **Pause source** shows which mail searches will stop. Check the scope
  before confirming. Undo uses the saved setting and checks for later edits.

The score belongs to the record. A possible gain assumes the named check
passes. Exemptions alone don't schedule work.

## Needs you questions (`NeedsYouQuestion`)

Per [ADR 0036](../adr/0036-direct-domain-reconciliation-and-machinery-retirement.md),
`machinery.needsYou`, `workQueue.status`, and `workQueue.forRecord` read directly
from the `"NeedsYouQuestion"` table rather than a `WorkItem` or `ScopeState`
projection. The [question kinds](../../apps/web/src/server/db/tables/needs-you.ts) describe what needs a decision. Urgency determines whether the question raises an alert or stays quiet. Account mapping, duplicate conflicts and purchaser choices share this list with triage decisions and anomalies.

A member reads and answers shared questions and their own. A viewer without a
linked member sees only shared questions and cannot answer. `domain` narrows a
list or group to questions whose primary record belongs to that domain. Member
and domain filters apply before counts, grouping and paging.

An answer applies only to the question it names. Matching that follows it can
still settle a related review. Mapping an account can save the alias for later
statement rows, but other open questions about that account stay open until
they are answered or their records are reconciled again. A bulk answer names
its questions: the server rechecks that each is still open,
visible, in the group and offering that exact action, and leaves every other
question unchanged.

Domain reconciliation runs directly and transactionally inside each domain
module under `pg_advisory_xact_lock(hashtext('cubby:money'))`, writing
directly to domain tables and `AuditLog` without `Drift` proposals.

## Review a Run

Run detail shows its purpose, recorded outcomes, open work and domain actions.
Items and outcomes opens evidence beside the list or in a sheet on phones.
The record name opens the source record. **Needs attention** appears when
supported decisions exist. **Results** includes unfinished and failed items.
Evidence and agent traces start folded; diagnostics, step timelines, logs and
AI usage live in the **Telemetry** tab. Run commands come from the server's
current `availableCommands` list.

Live updates refresh admitted rows in place. **Show new items** adds arrivals.
Selected rows take precedence over the active view when applying a batch. The
impact summary and current action basis precede publication. Retry keeps the
original Run and its receipts readable.

## Retailer intake

Read retained observations and the current Purchase first. When an original
already exists, inspect its extraction or pending reconciliation. Check
`work.retailer_shortlist` before asking for an export or browser visit.
A conflicting or unproven account stays unassigned. Payment ownership cannot
establish who placed the order.

In Work → Chrome, preview an Amazon order-history export or eBay transaction report.
Review every unmatched row, duplicate and conflicting itemization. eBay seller
payouts, fees and refunds supply settlement evidence only.

[Chrome Capture](import-journey.md#chrome-capture-and-pi) can review the
current receipt or, with **Check these orders**, an open order history. Carrier tracking sites supplied by
automatic setup start on with explicit per-site opt-out.
If the page does not confirm the account, keep the order open until another
authorized source supplies it.

Match each item to its exact variant. Keep existing item assignments and
hold conflicting identifiers for review. A stored-value debit preserves
the gross price. A credit requires explicit refund evidence. Check the
payment section separately before treating a movement as posted.

After authorized intake, read `work.capture_convergence` and check Purchase
itemization, Product identity and payment allocations independently. An accepted
observation or a queued job cannot close an outstanding check by itself.

## Member Pi

Open a question in Decide and choose **Ask Pi about these records**. The
session URL reopens its transcript for the same member. Review the exact
arguments on a change card before approving. Pi can edit selected text fields
and log completed maintenance on the selected Project without asking first.
For example, tell Pi what you did and when. A retry of the same report returns
the existing Task. If a similar Task might describe the same work, check it
before recording another. Choose **Undo maintenance log** on the applied card
to withdraw a mistaken entry.

Extracting from an outside source makes every subsequent change require
approval. End the session to expire pending cards. Undo refuses to overwrite
a later edit. The Apple shortcut opens the selected record in Work and leaves
starting the session to the member.

## Shared work, different ways to complete it

Summary counts records within each visible cause. A record can belong to more
than one cause. Pivot compares Cause × Type. Selecting either opens Records in
the same scope, ordered Valuable or Oldest. The URL keeps the layout, cause
and order. Partial coverage names the unavailable inputs and omits totals.

Each quality check has one Work source. Domain sources keep their actions.
Work groups the remaining checks by record for investigation. Seeing a gap
grants no new permission to edit that record. For example, a missing vendor
account can appear in Work while the evidence still leaves two accounts possible.

Work checks purchase access before counting missing carriers or grouping
shipped products for photos. If two parcels contain the same product, each
member sees the latest date among the parcels they can access.

An incoming parcel linked to a live purchase needs its own item evidence.
Work flags a parcel with no recorded items even when a sibling parcel has them.
A valid item link establishes that item's presence. It cannot prove the whole
box is accounted for. When a line points to the wrong product or purchase,
or parcel quantities exceed the line, Work flags the conflict. The repair
context marks the affected parcels with `itemConflict` and leaves their
contents unresolved. Other parcels can still supply evidence. Unknown
direction requires classification before applying the incoming parcel check.

For a whole-line repair, quote the contents and the complete tracking number
from the observed page. The number can be the parcel’s primary number or a
saved handoff number. A quote cut inside a longer number cannot prove a match.
If another parcel on the purchase shares the number, leave the contents open.

When a saved tracking link points to a numbered parcel, its page must show
a complete number for that parcel. Spaces between groups of digits are fine.
Cubby checks the link and parcel again before recording an update. A delivery
for another box leaves the linked parcel open.

Before review and again under the money lock at apply time, Cubby checks
whether another parcel claims the line or lists the product without a line
on this purchase. Each attachment needs member approval. If one fails, other
approved actions can still succeed. Undo checks ownership and the exact item
revision, so correcting a handoff number alone does not prevent removal of
the item or restore the old number.

When a search cannot establish a fact, the gap stays visible under Waiting.
The list and record both exclude that check from repeat research until new
evidence arrives. Other checks on the same record remain available.

Work uses published assessments from the current rules. An older or missing
assessment makes coverage partial. Opening a record evaluates its checks
directly. Daily maintenance revisits missing and outdated assessments after
search indexing. The weekly rebuild still checks the full collection.

In the quality scorecard, **Not applicable** means a rule excludes the check.
**Unassessed** means the current publication lacks the result. Both stay
outside the pass rate. A record with missing scored results cannot count as
complete. **Unavailable** counts records without a current publication.

Owner represents current source authority. Member sessions can work shared
and ownerless records within that authority. Private originals, account work and writes follow their
source access. Apply that fence before counts or paging. **Me** includes shared
work. **No value** selects unresolved owners. Reason uses stable source, gap
and Problem keys. A record details view scopes the same work read to its record.

Open Pending Suggestions on their records and account proposals on the account.
Purchase gaps wait while the date is in the future or every line is planned.
An undated Purchase with no lines stays actionable. Purchase amounts sum live Expenses, including credits.

When a member clears an Expense’s Product link, Work keeps the missing link
and quantity in Waiting until the member releases that decision or selects a
Product. Other gaps on the same line stay actionable. The hold leaves the
quality score unchanged.

## Package and nutrition proposals

Daily maintenance checks direct diary entries and recipe ingredients from the last 90 days. It rotates through up to 100 products per pass and opens at most three reviews. It skips ingredients with an open or closed nutrition review.

The scan checks container weights, explicit serving sizes, saved label readings and USDA barcode matches. For common fresh produce, a matching raw food can supply a generic reference. Confirm the form before approval. A cup or individual piece alone does not establish a serving.

For other researched products, use `product_enrichment.stage_nutrition_repair` with the ingredient, each product and its source. Supply a single package mass, a measured label with serving grams, or a missing serving weight. Keep the retail package separate from the serving. An existing USDA label serving in grams or milliliters already supports serving entry.

In **Work → Decide** on the web, select products to see each product’s own nutrition before and after. A package weight alone cannot establish calories. The review lists up to ten directly linked recipes and ten recent portions that could change. Check substitutions before assuming a particular meal will change. Approval saves only checked products and closes the group. Skip keeps the proposal available for later. Dismiss closes it without changing any product.

## Problems and declared actions

Problems exposes declared repairs for cross-record integrity diagnostics and
product conversion coverage. Saved views on entity lists own per-entity filter
backlogs (such as unused Ingredients or unpriced Products). Deletions follow
[member-session authority](../adr/0031-member-sessions-answer-record-gaps.md#authority).

## Choose the executor

```mermaid
flowchart TD
  Records["Records, gaps and actions"] --> Choice["Actionable member choice"] --> NeedsYou["Needs you"] --> Answer["Answer"]
  Records --> Research["Accessible research action"] --> Gaps["entity_read.list (research-queue)"]
  Records --> Wait["Evidence wait"] --> Gaps
  Gaps -->|Research selected by member| Session["Member session"]
  Gaps -->|Evidence changes| Producer["Owning producer revisits the wait"]
  Work["Runs, scheduled passes, provider waits and device work"] --> Background["Background Work"]
```

Use [open work](#open-work) and [session authority](#session-authority).
Open **Work → Research** to see missing facts across the records you can
access. Each row represents one record. Expand it to see the other gaps,
attempts and supporting evidence. **History** links resolved attempts to
their Runs. The `research-queue` saved views on individual lists remain
available through `entity_read.list`.

The quality score measures the whole record. A receipt can balance while a
product on it still lacks a model number. A Run can finish without solving
its target. Check the reason and next step before retrying. Automatic
eligibility tells you whether Cubby has a way to investigate the gap.
It makes no promise about a start time.

For a store sign-in, check the account and device before opening Chrome.
Choose your login in 1Password or your preferred password manager and
complete any store checks in Chrome. Returning to the expected store
page starts a fresh check of the account and order. If the store sends
you somewhere else, use **Check access again** in Research.

When a store redirects to a new site, check the displayed host before
approving it. Cubby still needs to associate the site with the store.
If an earlier attempt only recorded `denied_domain`, the reason for the
redirect may be unknown. That code alone cannot establish that a sign-in
expired.

Member research sessions work the records the member selects. Background
Work tracks operational work and its dependencies.

Email relevance is classified by Mail import. Retained originals awaiting a
classifier answer appear in Waiting. A Member session can retrieve and
classify a retained original. Missing originals wait for the mailbox. An
executable purchaser or Purchase-link choice follows its Email event. The
[Email link owner](entity-connections.md#email-and-purchase-links) checks the
original and current evidence.

When statement revisions disagree and Cubby cannot tell which came last,
Work shows one review item for the event. Compare the retained observations
before choosing a successor. An earlier booking can still need this review.

A Purchase waiting for posting names the statement and deadline. Once due, the
agent compares posted transactions, allocations and incurred lines. A source-order
approval requiring proof stays with its Purchase. Missing source or payment
authority names an Evidence wait. A ready file preparation shows **Approve
and import** in **Prepared orders** on its Run.
A preparation with unresolved Product identities opens one Needs you item.
Follow its Run link to choose Products and approve the batch. Stocking waits on
eligible Product lines. Use the order and settlement rules before writing.

MCP reads offered answers with `machinery_read.needs_you`, research gaps and
waits via each entity's `research-queue` saved view (`entity_read.list`), and
background queue diagnostics with `machinery_read.background_work`. Member MCP edits work directly without a lease or
session. To group a batch for provenance, optionally start a lightweight
non-execution Member session Run (`execution: false`) with
`run.member_session_start` and mark records done with
`run.member_session_complete`. See [record work](../../.agents/skills/record-work/SKILL.md)
for batch grouping, receipts and completion. A Member session Run's start time
bounds its own writes for reopening a research wait; Purchase and expense
evidence can reopen it regardless of which Run produced that evidence.

## Dependencies and resumption

A dependency belongs to its action. Missing Vendor website evidence can block
a domain search while independent logo research stays eligible. A known receipt
sender can support discovery. Record a research wait when public sources have
been checked or the record could not be identified. Include the evidence read
time. Completion verifies the saved outcome and checks that
no other eligible work remains. The owning record and its `research-queue` view
show the research wait and its reopening condition. New evidence from outside the Run that parked a check can reopen it.
A possible duplicate belongs in Needs you, where a member can review a merge
or keep the records separate. A dependent action still needs its own evidence.

When a prerequisite changes, recheck only affected work through its owning
writer. Reuse Run references and preserve explicit stops and completed receipts.

## CronGate, direct domain reconciliation, and background jobs

The [system map](cloudflare-platform.md#cubby-system-map) shows how CronGate
dispatches work after checking quiet hours, provider limits and available slots.
The queue sends Run steps to hosted Pi and direct jobs such as embedding and
cover lookup to domain operations. Apple devices claim image processing jobs
and publish results separately.

For [purchase discovery](import-journey.md), CronGate remembers the work
still owed. The queue message carries the page cursor. Each delivery claims
one step and renews its lease while it runs. A new request can join the walk
without starting a second copy. If the next message never arrives, a daytime
tick can restart the outstanding work after the lease expires.

Parcel checks deliveries in provider order. Consecutive repeats can share a
transaction when the stored evidence still agrees and no link or delivery
mail needs attention. These checks advance sync and sighting times without
adding another identical package observation. A changed delivery goes through
full intake before the next group is checked.

Work diagnostics groups stuck work by producer and failure cause. Gate
diagnostics show current PostgreSQL waiters and the holder's transaction age,
when visible. Try-lock retries, historical refusals and holder class have no
complete retained measurement.

Open an item in its owning record or Run workspace. A Background Work item lookup
links to those owners and names the producer and current wait. Inspection reads evidence
and retained transcripts. Commands check eligibility on write. Show the
expected effect before a reviewed action and link the resulting receipt after
publication. Resolved work leaves actionable views and stays in record history.

## Open work

Each domain supplies its own checks. `workQueue.causes` groups the checks
visible to the signed-in member and pages results for a selected cause.
The record can appear under several causes. A missing fact becomes a
question when the domain has an answer to offer. A Run that needs an
external source records what it is waiting for. Run receipts and record
decisions preserve completed outcomes.

## Session authority

Pi and external MCP sessions may finish one verified outcome within the
current member’s access. Apply the same policy during a conversation and
when work continues in the background. Use the owning writer. Apply a change quietly only
when the evidence identifies the target uniquely, no accepted decision
conflicts, and a tested inverse covers all dependent effects. Read back
the result independently. Keep original evidence through merges and undo.

For example, link an exact receipt to its order when the writer can undo
the link and its consequences. A matching amount alone cannot identify a
payment. Hold conflicts for the member. A historical correction or a batch
across outcomes follows the same rule without approval: dry-run it, apply a
small sample, read it back, then finish and report the counts. An approval
covers later writes of that kind in the session. New permissions, policy
changes and changes without a tested inverse need approval. Deleting
household data, marking a kept Email unrelated or resuming a member-stopped
Run requires explicit instruction.

A connected agent has exactly its member's permissions
([ADR 0044](../adr/0044-one-permission-set-per-member.md)). The rules above say
when to use them without asking.

For a blank order ID, a direct member can read `run_read.repair_context`
with the Purchase shortcode. Review the proposed `receiptNumber` against
the original. When they match, send that object unchanged as the only field
in `entity.update`. Its revision binds the edit
to the Purchase, lines, settlement and accepted sources you reviewed.
The writer checks the accepted original, current index, date and USD total.
A prior decision or matching mail that could change links stops the edit.
Read back the Purchase and keep the `receiptNumber` audit entry key. To undo,
repeat the request with that key in `undoEntryKey`. Undo releases the assignment
so later evidence can fill the number. Changed evidence requires review.

When a receipt corrects the split between item prices on one order, review
the charges and refunds separately. Each subtotal must stay the same.
After approval, a direct member can send `lineCostCorrection` alone in
`entity.update` on the Purchase. Include the vendor account ID, order ID
and each affected line’s `expenseId`, `name`, `from` and `to` in dollars.
The writer checks the owner and current amounts and saves the lines together.
Independent `entity.commands` edits can succeed separately.

Read back the lines and settlement. Keep the original request and the
`lineCostCorrection` audit entry key. To undo, send that same request with
the key in `undoEntryKey`. A later assignment, even for the same amount,
requires another review.

If Work reports a simultaneous order line assignment and clear, compare
the accepted order with its live Expenses and shares. A direct member can
submit `lineReferenceCorrection` alone through `entity.update` on the Purchase.
Include `vendorAccountId` and a `lines` array. Each row needs the zero-based
`lineIndex`, Expense shortcode in `expenseId`, exact `name`, dollar `amount`
and `missingShares` count. The writer checks each share’s party, role and
weight before changing its reference. It leaves amounts and allocations intact.

Read back the order and Work findings. To undo, repeat the request with the
`lineReferenceCorrection` audit entry key in `undoEntryKey`. This restores
the prior effective choices and reopens the findings. A later choice or a
change to the underlying evidence blocks undo.

When a Purchase holds only a bank placeholder, its private repair Run can
replace that line with the items printed on an order page it already read.
Pi cites the saved page and calls `run.itemize_purchase`. Cubby refuses at
once when its own copy of the page is incomplete, shows a refund or a second order, or lacks a stated value. A
second reader then extracts the order from that copy without seeing Pi's
values. Both must agree on the order number, date, currency, total, items,
charges and payment. Cubby books Pi's values or nothing, never a mix.
One title may be longer than the other when only that one item fits both, and
either may give no payment.
A struck-out price or "You're saving" is no charge. For a weighed item the
quantity is the final weight, not a count of pieces beside it. When a page folds
its items away, Pi itemizes from the page's own item list, invoice or print
view. A refund or cancellation on any page of the order this Run read refuses,
unless one final charge paid exactly the order's total. Then the words of a page or
mail do not count, only a title or subject that names a cancellation, refund, return,
credit or gift card, a status in the page's own order markup, and what either reading
gives as a refund or as other money. A mail Cubby already knows as a cancellation or
refund always refuses.
A placeholder a member only renamed, put in a category, linked to an outing or
shared between people is replaced too. The Purchase takes over that category, and
every new line, charges too, the outing and the people with their weights. Any
other edit by a member still refuses, as does any of these on a charge whose tip
was charged apart.

The order then goes through ordinary settlement. It must match the Run's
Purchase, and its total and each person's share must stay the same. Every
card a reading names must stand on the page, and every card on the page must
belong to the paying account. If the page prints no year or no paid amount, the recorded bank payment must
supply it. If a reading gives no payment, one final charge of the whole total must
stand for it. A refusal saves nothing and returns the reason, with the field
when the readings disagree.

Some stores charge a tip apart from its order, so the bank feed books two
Purchases. If the page prints one tip and a total, and the Run's Purchase holds
exactly the tip or the rest, Cubby joins the other one into it before booking
the items. Each amount must be exactly one settled charge on the printed card
near the order date, on an otherwise untouched Purchase of the same store and
buyer, and all on one account. A charge without a bank status counts as settled after 14 days, unless a
posted one could be the same. The parts may share a category, trade, project or
purchaser. Cubby refuses when several charges fit, naming them, when one
charge paid the whole total, or when any stored copy of another order at the
store, even one held, cancelled or unreadable, could be one of these charges by
its total, tip or payment. A member combines the two when the other Purchase
has Product links, stock or merged Purchases of its own, when a member said it
or its charge is not this order, when a charge was once taken off either one,
or when either has a page saved as another order's. A Run that Cubby started
by itself joins nothing. The Purchase that joins the other may already have
this order's number, unless another live Purchase has it too. The items take
the order's date, and each bank charge keeps its own.

Pi can cite a receipt mail instead of a page. Its total must be the Purchase's one final
charge, so a mail waits while the charge is pending or in parts, and it may not be linked to
another Purchase. A mail that says the order was cancelled or refunded is no receipt. An
unlinked mail is also refused when another mail with its number says so. Whoever sent it, a
mail counts when it is linked to this Purchase.

Often only the shipping mail belongs to the Purchase, and the store's confirmation lies
beside it unlinked. While the Purchase has no order number, such a confirmation counts as
linked if all the Purchase's own mails that name an order name this one. Mails its parcel
came from are its own too. The claim must give that number.

A Run may also take a mail that nothing links, from within two weeks of the
Purchase, also when Cubby started it by itself. It must come from the store's own address. Many shops send through one platform,
such as Square or Toast, and a mail from there counts when its sender or subject
names the store or one of its aliases. One recorded as another store's is refused, and a
sibling store's mail counts only by the order number. A card it prints must be the paying
account's. If both readings or the bank's text say that a wallet paid, a card number that no account has is
the device's own and speaks against nothing. A mail linked to the Purchase may print
such a number too, as cards get replaced. Without an order number on the Purchase, another
account's card still refuses it.

Without an order number on the Purchase, the mail is also refused beside any other that
could be meant. That is another mail of the store that prints the same total or cannot be
read, unless it is of the same order. A second copy of the mail is, and so is one that
prints its order number, except a notice of a cancellation or refund. A mail linked to the Purchase whose import is not done
counts as one that cannot be read. It is also another Purchase of the household at that store
with the same amount, within two weeks. One with a number of its own counts only when the
mail prints none. A mail with an order number is not offered when the Purchase's own mails
name another.

The bank says what was paid and with what. Pi and
the second reader each answer three questions about the cited receipt page or email.
Does it show one whole purchase? Does that purchase stand? Does it list every item
with its own price? A "no" or "unsure" from either books nothing, and the reason says which. No
later reading replaces it. A mail for one service, such as a ride or a plan, may print
only a total, which is then its price. A promotion or credit of the seller's own is a
discount. A paid invoice for one billing period is one whole purchase. Both readings also
get the text of the attached PDFs, unless it is too long, also of one its sender gave no
type but a `.pdf` name.

The order must also add up to the charge, and the mail must print its number and every
amount and word booked. A mail without a number is booked without one, if neither
reading gives one and the Purchase has none. If only Pi gives one, such as a payment's ID,
Pi may send the same order once more without it. A page is never booked without one. Neither
reading may name a payment by gift card, points or a split one. A gift card with a price of
its own is an item that was bought. Both must have the same items,
each with the same count, unit and price, and the same charges. One item on either side
is the same item if the price is, whatever the two readings call it. A count or unit on
which they differ is left out. Where only the names of several
items differ, even in one capital letter, one more model call gets the two lists of
names, without prices, and says which item is which. Each item must get one of its own
on the other list, and code then compares the price, count and unit of each pair.
Without an answer nothing is booked. Units may differ, unless one is a weight, a volume
or a length with a number. Only one that both give is booked. A price of one without a
count is the amount. The mail must print every word of Pi's names. Pi's name is booked,
unless the mail prints only the second reader's as one phrase.

The second reader may miss a number the Purchase has. It may also give the first eight
or more characters of it where the mail prints both, unless another Purchase of the
store has exactly that number. When a mail prints no day for the order, both readers
give none, and never the day the mail came. Each day they give must be within two
weeks before the charge or three days after it, and the later one is booked. If neither
gives one, the order gets the day of its charge, if the mail came within two weeks of it. A
store may charge only when it ships, so the mail may come up to two weeks before its charge,
unless a reading dates the order after the mail.

Such bookings are the Runs with a `browser.order_reading` operation whose
`result.order.answers` is set.

A printed discount can already be in the printed prices: the order adds up
without it and not with it. Cubby works that out from the sums, for the claim
and the second reading alike. It books the prices as printed and keeps the
discount in the receipt. The page must print the subtotal, and one discount alone
must explain the difference. It is refused where the page prints that same amount
on a row that neither the order nor the discount explains.

A Run makes one claim about a purchase. When the claim's own amounts disagree,
or its page does not print one of its amounts, titles, charges or its day, the
Run may send one corrected claim for the same page or mail. Cubby counts the
claims, and refuses any other as `already_done`. It gives this second try
only before the second reader is asked, so no refusal shows what that reader
said.

Each page is read a second time once per Run, before any lock is taken. A
corrected request is compared with that same reading. If the reader is
unavailable or over budget, retry the same request later. Two readers can
still make the same mistake, so undo remains the last safeguard.
Investigations and scripts cannot itemize.

A plan or subscription has charges but no orders. When the store's billing
history names what a charge was for, `run.fill_from_billing` turns the
Purchase's one bank placeholder into that item. Pi cites the row and which of
its columns say the day, the name, the amount and that it was paid, in whatever
words the store uses. A second reader gets that row without Pi's citation. It
must find the same name, in one completed payment of the plan's own full price.
A Run cites one row for a Purchase: once the second reader answered, Cubby takes
no other. Code checks the rest: the Purchase's exact date and amount, US
dollars, no other amount in the row, and that a card it prints is a known card
of the paying account. Several fitting rows count as one answer when they say
the same. Cubby refuses when they differ, when there are fewer rows than
Purchases with that date and amount, or when the table may go on past the 40
rows Capture reads. The reason is in the Run's result, and the Purchase stays
without its items. A Purchase with neither a purchaser nor a store account is
nobody's, so no Run can fill it from a billing page until a member sets who
bought it. Amount, date and payment never change. The item gets the Product of
the store's other charges with the same plan name and price, before or after it,
if there is exactly one. Undo restores the line, and no Run links a Product to
it again.

A member can start this from Capture. On a page Cubby has no record of, it says
how many of the member's charges at that store need details. One press sends the
page's address and tables, and starts one Run on them. The Run may change only
the member's open charges there that a row fits, at most 30, and opens no page.
Each fill has its own receipt and undo. The popup shows the Run like any other,
and says nothing is saved before it is. A press of the same history again joins
that Run. A press leaves a charge alone whose fill the member undid, and says
so. The member can still name it by hand or ask for a repair Run. The button
shows only where an open charge's amount was paid in another month too.

While charges are missing and the page has a next page, the answer asks for it.
Capture then presses that one button in the member's own tab, waits for other
rows and sends the rows of all pages it read. It decides nothing else. The
button must be called "Next" or "Next page" and stand among nothing but page
numbers and other paging buttons, never in a form, dialog or link. Cubby stops
asking when nothing is missing or after eight pages, and the tab stays on the
last page. Then the Run starts, on all of them. A charge whose row is the last
one waits for the next page, which could contradict it. After Stop nothing
starts. A page that is still loading gets 20 seconds. When a page does not come,
the popup says why, the Run gets the pages before it, and the timing log keeps
the reason. Rows of all pages are checked together. In a history that is not in
date order, a contradicting row on a page nobody read goes unseen.

A request that Cubby received finishes when the popup closes. Reading on is not
proven to, so the popup asks to stay open. Opened again, it says what was filled
in during the last day. A store where nobody in the household
has an account also works, if the Purchase's purchaser is this member. That
holds for Pi's own fills too.

A page counts as a billing history when a row of a table prints a day and an
amount. HTML tables and ARIA tables and grids are read. A history made of plain
blocks is not recognized and fills nothing. The page is stored for the Run like
any other.

The Run can also save an order page it already read as the page of its
Purchase, with `run.save_order_page`. The link is the page's own address. A
missing order number is added only when a link saved earlier for this
Purchase already has that number, and only when no retained mail carries it.
Without that link the result is `needs_member` and nothing is saved. No Run
replaces an existing number or link by itself. The page must be on the Purchase's
store and the member's one account there, as for itemizing. An account Run
may do this for any Purchase of its account inside its dates.

The Run links items of the Purchase to Products with `run.link_products`. The request names the Purchase's complete order page,
and one choice for each item: an existing Product, or a new one named by the
item's title. The proof is one listing at the Purchase's store that the page
links from the item's exact title. If the pages the Run read link that title
to several places, the result is `needs_member`.

If the page links no listing at the store for an item, the names decide and nobody is asked. One
Product is linked when its name is the same words, numbers and sizes as the title, in any order.
Otherwise Cubby
makes a new Product when the page prints the title by itself and it says what the thing is, in at
least two words besides sizes and numbers. A cut, general or longer line, a free item, a service or a gift card
is `held`: the item stays without a Product until a page says more. A printed weight, as in
"(0.92 lb)", is no part of a new Product's name. Cubby still asks when the Run names a Product with
another name, or several, or when the page speaks against the choice. A Product linked this way
gains no listing.

A title Cubby linked before keeps its meaning. If the same whole title on the store's other
Purchases only ever meant one Product, and their names share a word, that Product is linked, also
when the Run offers a new one. If the page links a listing nobody has, the Product must have no page
at the store, and gains this one. Cubby still asks when another item of the order has the title,
when another Product has it as its name, when the page speaks against the choice or states a size,
color or model the Product lacks, or after a member undid such a link or left the item without a
Product.

Some mails cut an item's name short and end it in dots. The page's title then
stands for it, if that is the one thing the page prints that starts with the
name, and no other item could be it. A new Product gets the full title. The item
keeps its cut name, because the order's next mail has to find it by that name.

- An existing Product must already have exactly that listing, and be the only
  one that does. If the title or page contradicts it, Cubby asks. That includes
  the size, amount or color in the parts below the title, such as "S / Blue".
  While no Product has it, the one Product with the store's code for the item
  links too, if the page gives no other size, pack count, version, model, color
  or brand. The listing's address has to have the code exactly where another
  saved listing of the store has its code, and no parameter that the Product's
  own saved address lacks. The title has to have most words of the Product's
  name, and every number with its unit. A word it lacks asks if the title has
  another word instead. A code the page only prints counts if the names are
  equal, with the same rule for parameters. The link then saves the listing. A
  matching name or barcode is not enough.
- An item that already has its Product can be sent with that Product. If the
  Product has no page at the store, its name shares a word with the item's
  title, and nothing on the page speaks against it, Cubby saves the listing on
  it. Otherwise the result is `already_done`, and
  nobody is asked. Undo takes back only the listing, and no Run adds it again.
- A new Product must be the first with that listing and with that name. It
  gets the brand only when the title or row prints one Cubby knows, and it
  never gets a store code.
- Codes and sizes can only stop a link. Cubby takes everything the pages the
  Run read print with the item, also from before a restart. It gives
  `needs_member` for two codes of one kind, for a code, size or variant that is
  not the chosen Product's, and for another Product's code. A size or variant in
  the item's title stands, whatever is printed around it. The lines around it
  count only for what the title leaves out and the Product has. A code
  between two items could be either's, so both ask. When the Product has a
  code on this listing, that is the one the page must match. A Product whose
  own code is just not printed still links.
- Of several choices Cubby takes the Product with the listing, or with its code
  as above. Without one it takes the choice that is left when the title denies
  the size, version or brand of every other.
- When the Run also offers a new Product, and no Product has the item's listing,
  a Product that only stands for a recipe's ingredient is no choice. Nobody ever
  bought it, and it has no brand, code or listing. If it is a commodity, or its
  name has the first word of the item's title, mostly the brand, Cubby asks.

Two unlinked items with one title also give `needs_member`. An item a member
left without a Product stays that way. Each item is written or refused by
itself and has its own receipt. No amount or share changes.

The Run gives a Product its first cover with `run.save_product_cover`: one photo from a page the Run read. The Product must be on an item of the
Purchase and have no cover. The page must be the listing saved on this Product
and on no other. For a Product without a listing at the store, the request
names the Purchase's complete order page, which must link the item, and no
other item, to exactly that page. The item, the Product and the page's title
must not name different sizes or variants, because a saved listing can be
another size's.

A model must then recognize the Product in the photo. Cubby attaches only the
bytes the model saw, and only after it has checked everything again under the
lock. A refusal attaches nothing and keeps the photo for another try. It never
asks the member. Undo removes the cover unless it changed since, and a cover
that was undone is not added again.

When saving an order page or linking a Product, `needs_member` also asks the
Purchase's owner in Needs you on Work and Today. Only the owner sees the question and can answer it. A Purchase has
one open question at most, with one part for each item and one for the order
page. A later Run updates the part it asks about again. The Run does not wait
for the answer. A part closes by itself once the item has a Product, the page
is saved, or the Purchase stops needing it. When the owner says the order is
right, Cubby saves it and, if its items are missing, starts one repair Run to read them.

The owner's Apple devices with background alerts on are told. If the owner started the Run,
that is once, two minutes after its first question. Everything else, and what was asked in the
quiet hours, comes in one notice at the first daytime check. A question settled before then is
left out. An MCP client reads the same questions from `cubby.needs_you.opened`.

The listed actions cover every change a repair Run makes by itself. A member can make
each of them for the Run too. The list is `PURCHASE_REPAIR_WRITES`. The Run's
catalog, its client, the write gate and the Run's capabilities all read it.
Pi proposes no changes. What these actions cannot save, such as another name or
brand, a better photo, a parcel's contents or a price difference, it reports as
a finding, and the Run ends without waiting. Older proposals can still be
approved and undone. A Run that saved or asked something and then
stopped without its summary still completes, marked "No summary". When a
temporary model error stops a Run that saved something, it completes too,
marked "Pi stopped before it finished".

Each part gives the reason and its answers. For an item these are the likely
Products, first the one that has the page's listing or else the item's store
code, then a new Product, or none. For an order page the owner can save it,
which replaces a page already saved for the order when the question says so,
or leave the Purchase as it is.
What speaks against another answer than the Run's own is part of that answer.
Several parts share one save, which writes all of them or none. Parts without
an answer stay open.

Before anything is written, each answered part is looked at again: the
Purchase with its date and total, the item, the offered Products with their
codes and listings, the page's address and links, and every reason to ask. If any of it changed, also for "leave it", nothing is saved and the part
shows what is true now. A part whose page or item is gone is dropped.

An answer makes the write its Run could not make, with the same checks,
receipt and undo. When the owner picks an existing Product and no Product has
the page's listing, Cubby saves the listing on it, so the same item links by
itself next time. An address the page links from two items of the Purchase
proves neither, so it always asks and is never saved. Nor is one that two
parts of the question link. Leaving an item as it is lasts until its title or
its listing changes, and leaving a page until its address does. Until the
member sets that order number by hand, no Run saves or itemizes the order for
this Purchase either. Leaving also works while a member has stopped these changes.

Undoing a link clears the Product and restores the item's earlier Product
and quantity decisions. It refuses if anyone decided the Product or
quantity again since, even to the same value, or changed a code or listing
saved with the link. That listing is removed. A new Product is too, unless it
was edited or something else uses it. The item is then held, so only a member
can link it.

A member can reverse any of these changes in the Purchase page's Payment
section, or with `run.undo_repair_write` and its
`receiptRef`. The result returns it, and `run_read.work_snapshot` lists all
of a Run's receipts under `repairWrites`.

For a one-off receipt, use the reference on the investigation Run. One undo
reverses the booking and its links to the initiating record together. It removes
a Purchase created by the import and keeps a Purchase that already existed.
If later changes depend on the booking, Cubby leaves it intact.

Undoing an order page restores the
prior number and link. No repair Run can then write that order's number or
link to the Purchase again, under any address, by itemizing it or through an
older proposal, until the member changes the order number to it by hand or
answers yes when a Run asks about that page. An
older proposal the member approves after the undo still applies, for that one
change.

Undoing an itemization restores the placeholder and its links
exactly, along with any Purchase that was joined into this one, and refuses if anything on the Purchase or its items changed
afterwards. An order that a saved page moved to its sibling store goes back to the
store and account it was at, and the undo refuses if either is gone. A Product the
itemization made is removed, unless it was edited or something else uses it. It also marks that member's order at that store as undone. A
released receipt or a new email or import of the same order then waits
instead of booking it. Only a new itemize request lifts the mark. An order undone without
a number marks its Purchase. Any other email or import without a number, of the same store
and total and within two weeks, then waits too, unless a member names it as another order. A
request to itemize one Purchase meets only what was undone on that one, or an order with
its own number. A member
can stop all these changes for the whole household with `run.set_repair_writes`.
Replays and undo keep working while it is off.

Every undo that takes back an order number or link, those of older proposals
and receipt-number corrections included, refuses if a later order page or
itemization was saved on it, and names the receipt to undo first. For a link
an older proposal saved, it names the Run to undo it in. It also refuses once the number or link changed or the Purchase moved to another
vendor.

The same setting has an `unattended` flag. It is off until a member
turns it on, and covers only that member and their own browsers. The household
stop stays above it. With it on, Cubby starts a repair by itself for a recent Purchase with an order number that lacks its
items. The Purchase needs a recorded payment or, before it, the mail described below, and the order page itself has to
show whose login it is: its number, date, total and
card must all match before anything is saved. The page has to print one card
in the payment itself and one clear total, and the order's day may be at most a week before the recorded date. If
others use that card too, the items are filled and the store account stays
empty.

Before any payment is recorded, one mail can take its place: the store's own
order confirmation in that member's mailbox. The mail provider must have
confirmed the sender by DMARC, the copy must not be a forwarded one, and the
Purchase's number, total and date must be the mail's. A mail that prints no order
date counts for the household day it came on, without tolerance, so an order placed just before
midnight waits for its payment. The page then has to show the same number, date
and total, but need not name a card, and the store account stays empty. A
second confirmation, a cancellation, a refund or a mail about the order that is not settled
yet makes it wait. Once a payment is recorded, only the payment counts. A later
charge of the exact total leaves the items and their undo as they are. A
charge of another amount is booked on a Purchase of its own, and shows as a settlement
mismatch once it is linked to the order.

The proof holds for that one dispatch and payment: every read of the
page, before and after the items are saved, has to show the same total and card.
A later dispatch does not read the page again. Such a Run makes the same changes as any other, for that one Purchase alone,
and asks its owner where only they can decide. The order page must stay
at the address the Run started at, be that order's own, and show no other number built like it. Cubby keeps
its text and tables, and drops any other page unread. It keeps a link only
when its label is the title of an item already saved on the Purchase, so the
Run reads the page a second time after it itemized. Pictures of an order page never leave the browser.
Capture neither reveals nor uploads them, and a Capture build too old for that is never given any of its pages.

For a saved item whose Product has no photo, the Run may then open the item's
listing and save its photo. Cubby allows only the address the proven order page
links from that item's exact title, when the title has no other link, no other
item has that one, and it is on the same store. It opens at most three listings
in a Run, each once, and keeps only their title and pictures. A listing that
fails, leads elsewhere or is refused leaves the saved items as they are, and
its Product stays a finding. Nothing tries it again by itself. The photo
has the same receipt and undo as in any other Run. When a listing asks for a sign-in or
a check, the Run opens no other, and Runs Cubby starts open none for that account until
what ends such a stop for its orders, below, has happened. They go on reading its orders, and
Work asks nobody to sign in.

The order number has to be a part of the address's path. If it is only in the
query, the vendor needs a saved order list address, which the order page must
differ from. Any other store waits for a
member. Everything the Run started on is checked again before each page, model
request and write: the flag, the payment or mail, the Purchase, its number, date, account and address. When one
fails, the Run stops. Its member can still see what it read, also after it ended, and undo what it wrote. A sign-in or a check ends these
Runs for that account, and Work says "Needs sign-in" on its Purchases. Two things
end the stop: a later history check that finds an order there, or an order or
order list of that store that the same browser reads after it for a Run the member started.
A history check that meets another person's login also ends these Runs for the
account. A later check by the same browser that finds an order there ends
that stop, and so does a repair the member starts at that store. Their start also ends a
stop by a browser that is disconnected. It proves no login, so a Run Cubby starts there
still has to show whose login it is before it saves anything.
A Run Cubby starts never tests or ends one. Capture has stopped making history
checks. The ones earlier releases finished still count.

When nothing else is left to start, Cubby may search a store's order history for
Purchases with a recorded payment and no order number. It first opens an order
of that account whose saved page already matched its payment in full. The page
has to match again: number, date, total and a card only this member uses. If it does
not, Cubby keeps nothing of it and reads no order list. Without such an order it
does not search. In the same browser it then opens the
vendor's saved order list address and at most five of that history's own
pages, reached by links that differ only in `page`. The page's text and rows
go to the coordinator, without pictures. One search answers for up to 50 Purchases at that store
and account, runs at most once a day, and leaves leads in its report. It leaves out
a Purchase recorded as another member's, paid with a card that another member alone uses, or with a payment that has no date.
A lead changes nothing. It counts only when the list goes on below its order to one Cubby knows from more
than a week before the Purchase's date, with no page left out or cut off, and prints the Purchase's total exactly once. It ends when the Purchase's date or payment changes, or when a
newer search looks for that Purchase. When exactly one order fits a Purchase and no other, a separate
repair starts on that order's page, which has to show number, date, total and the card that paid.
That card may be shared with the member, but not one that another member alone uses. A receipt mail
cannot stand in for a page the search found.
A list that links to an order whose number another member's account holds ends the search and
drops its leads. A number that is only printed does not. After that, or after a search that never got
to read the list or did not finish, that browser searches no history of this account for 30 days, or
until the member starts a repair at that store. After a search that finished, only the Purchases it
looked for wait like that.
Repairs still start there, as each page has to prove itself.
A member's own Run at the account cancels a search under way there, and a site
the member blocked is never searched.

With the flag on, Cubby also starts a repair for a Purchase of any age that lacks its
items and has a receipt in that member's own mailbox. That receipt is linked, or it is one of
the store's unlinked mails described above and the Purchase is recorded as that member's. The Run opens no page, so it needs
neither an open browser nor an order number, and no store's sign-in or history stops it. It starts when a Mail import or a
repair completes, and once each morning, with the newest Purchase first. A member has
one such Run at a time. The same linked mails and payment are tried once, by Cubby or by the member.
Without a linked mail, the payment is tried once. When Cubby finds no mail for a Purchase, it looks
again the next day.
Another charge counts as new, also one of the same amount. A Purchase whose fill from a
billing page a member undid is left alone.
A Run that fails starts the next one too. Two failures in a row start none, so the next import or
the morning goes on from there.

A Purchase with neither a purchaser nor a store account can be repaired from a receipt when every
mail linked to it came to one member's own mailboxes. That member's Run may then read it, save its
items from the mail and undo that. Nothing else treats the Purchase as theirs.

The receipt has to pass every check that a receipt mail cited in any other repair passes. It may be linked to
no other Purchase, and one final charge must have paid the whole order and
nothing else, with a card that no other member alone uses. The Run saves items only. Their
Products stay open.

Cubby starts Runs that open a page one after another, and none for a member while another of theirs
is running. When two in a row stop before they finish, or get only wrong or slow pages, Cubby starts
the next one the day after, or once one of them finishes. No Run starts close to or in quiet hours,
and the same browser tries a Purchase again only when its evidence changes or no browser took its
page. A Purchase whose items a member took back is never tried again.

A repair whose page no browser took ends with "Chrome was away" as its reason,
in the popup, on its Run page and in Work. If it read no page, saved nothing and
asked nothing, Cubby starts another at the browser's next idle poll and one more
on a later day. That also holds for a repair the member started, but not for one
that only investigates, was stopped or came after another the member started.
A repair started in one browser is tried again only by that browser. All the
rules above still apply.
Work says when Cubby tries again, or that it will not and what to choose instead.

Two cases are left out. A search of an order history that no browser took waits
as described above. A page that a browser took and never returned, as when the
computer sleeps while it loads, ends as `timeout` and is not tried again.

In **Reconcile now**, **Use included credits and plan only** limits a single
Run. MCP callers can set `includedOnly: true` on `run.start_repair` for a
Purchase or Vendor Account. The restriction follows the Run through retries
and image verification. Cubby skips the separate AI summary because that
job runs after the coordinator stops.

The funding ladder chooses how to pay for an eligible request. Source access
and purpose determine whether Cubby can make the request. Public product
research uses a registered barcode and a fixed search question. A matching
quote on a fetched public page can support a preview. A search result alone
cannot verify a product. Each material revision allows two discovery calls,
including failed calls across Runs. Mail keeps its separate allowance.
