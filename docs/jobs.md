# Kernel work

The kernel owns [claims and gated publication](adr/0029-evidence-facts-and-reconcilers.md#invalidation-and-publication).
Domain records retain evidence and decisions. Runs retain execution and cost.
See [accepted history](adr/0032-accepted-history-stands.md) for revisits and Sweeps.

## Scopes, Asks and Passes

A dirty scope reconciles a record from its declared inputs. An Ask owns a
producer request and its retained Answer. A Pass owns resumable work whose
checkpoint does not belong to one record's reconciler. All three use a claim
token and deadline, renewal, attempts, backoff, wait cause and cancellation.
Publication requires the live claim. Work reads use the runner's waiter test.
Scope reconciliation retains links to current inputs and all Run links,
including cancelled ones for retry. When it drops the final link to an unsent,
unclaimed queued Ask with zero attempts, the kernel deletes it if it has no
Answer or image reference and no hosted, external or cancelled lifecycle.
The host retires failed hosted waiters by cancelling their links and restores
them on retry. Ask kinds can require a live Run. A Pass claim lasts 90 seconds;
Run execution renews every 30 seconds; the kernel arranges a recovery wake at
each claim deadline. Expired claims admit another worker. A funding or provider wait
keeps its deadline and cause without spending a failure attempt.
A dirty scope inherits admission from the claim that dirtied it. If
routine and immediate writes reach the same pending scope, it stays immediate
through settlement. Member controls and urgent Ask outcomes can dirty a scope
immediately. An automatic first claim waits until quiet hours end.
Database connection loss, including an unusable client after a drop, backs off
without spending a failure attempt. Shared connection, capacity and control
failures retain their batch; target or unclassified faults may split a batch
to isolate the affected record.
Exhausted scopes keep their inputs and get one automatic retry per hour
through the normal work wake. Work health counts them as stuck after a
failed revival, and Background Work shows the next retry. Redirtying a scope
does not restart an exhausted attempt ladder. A member edit, answer or
member-started Reconciliation Sweep can bring a scope forward while keeping
its attempt count. Automated Sweeps advance past scopes still cooling down.
A sent Ask whose producer call failed is `unknown` unless the call proves it sent
nothing: an admission hook refused it before the request, or the provider
answered with a classified funding or configuration stop. That Ask returns to
`queued` with its wait cause and no spent attempt, and a funding reset releases
it. A producer that finds its input stale also returns the Ask to `queued`
without spending an attempt and reruns its waiting scopes, which drop it when
their inputs moved on. A provider's definite rejection (400, 401, 403, 404,
405, 413, 415 or 422, from the gateway or the connected ChatGPT plan, when no
request of the call got any other response) returns the Ask to `queued` as a
failed attempt with its error. A rejection of the request's content (400, 413,
415 or 422, such as a password-protected attachment) spends every attempt and
wakes its waiters, except on a hosted Ask, which spends one attempt and
leaves the retry to its host's ladder (another rung may accept it); the call
and every later one for that input raise a
rejection carrying the provider's message, and a caller that can finish
without the answer settles without it (mail relevance keeps the Email
uncertain with that reason). The produce
ledger owns that classification; timeouts, aborts, other 4xx, 5xx and
malformed 2xx responses stay `unknown`. A non-hosted Ask that spent its
attempts on a content rejection is settled: it is not Stuck, not a member gap
and not unfinished work, a Run that waited on it counts it failed, and the
record shows the provider's reason with an action to ask again. A sent Ask
whose claim lapses is `unknown` with a lapse error that replaces any earlier
attempt's error. Recovery checks for a retained answer on an orphaned
unknown or exhausted Ask. A busy response cache keeps a timed check because
a failed cache read cannot prove absence. Without a retained Answer, recovery
settles eligible orphans as kept without an answer under their Ask-kind policy.
A hosted model turn retries response publication at the household write gate
for up to 20 seconds. A retained response awaiting publication has a timed wait
on the existing backoff ladder and spends no send attempt. The expiry owner
publishes the cache receipt even after the send lease lapses. Invalid receipts
settle terminally. Without a recorded response, an ambiguous send remains
fenced from automatic resends. Returned provider errors keep the host's funding
and provider fallback handling.

A cloud image Ask with an exhausted authorized retry and no live receipt
claim closes its job as failed and retains the provider-outcome failure.
An Ask given up while still
`queued` with no spent attempt sent nothing: it is not a member gap, and a
scope that still needs it re-queues it for its next eligible start. Any other given-up
Ask is a member's decision. The record offers Ask again. Open hosted turns
show their Run deadline while waiting to retry. An Answer's
`costMicros` is the cost of the producer's usage rows, or null if unknown.

An Ask or Pass declaration may name a `claimLimit` partition and slot count.
The household shares those slots across both tables, including inline
`withAsk` calls. Admission serializes under a short database lock, counts only
live uncancelled claims, and releases the lock before doing network work. A
full partition spends no attempt. Background Work shows the active slots and
limit while the partition is full. If a slot has opened during the retry delay,
the Ask shows its next slot check. Repeated refusals
double the previous delay from a 15-second floor up to one hour, with 20% jitter. Renewals keep a slot; completion, cancellation or expiry frees it.
All declarations using one partition must use the same slot count.

An ordinary `startPass` advances a wake sequence. A holder publishing an older
page cannot overwrite a newer cursor, completion or wait. Dispatch event
admission and funding resets can use the same sequence. A start of an active
`purchase.discovery` with attempts left records one pending restart without advancing that sequence.
The fresh census is due at the later of completion or 15 minutes after the
current census started. A start after completion follows the same floor, and
starts before the queued census begins share that census. An active
`purchase.mailbox-discovery` records one pending rerun, due at completion.

`workflows/kernel-passes.ts` registers the platform passes:

| Pass                         | Key         | Checkpoint and outcome owner                                                                                                                                                                                                                                              |
| ---------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `household.drain`            | `default`   | One authenticated explicit drain receipt and its progress. The claim owns the quiet-hours exception across runnable slices.                                                                                                                                               |
| `run.execute`                | Run id      | Coordinator, step-ledger, AI-work and mailbox-discovery Runs; the cursor names the generation and frozen provider page; `RunStep` and Run progress keep committed outcomes                                                                                                |
| `derived.snapshot`           | `default`   | One ordered snapshot cursor: target, last UUID, page attempts and aggregate progress                                                                                                                                                                                      |
| `runs.reconcile`             | `default`   | Projects exhausted Run Passes and stopped dispatch execution onto Run status; checks due Runs during daylight and on explicit recovery                                                                                                                                    |
| `runs.retire-hosted-turns`   | `default`   | Checks the response cache and cancels hosted turns whose Run or dispatch generation ended                                                                                                                                                                                 |
| `purchase.discovery`         | `default`   | Email UUID pages for sender learning and retained mail, Shipment UUID pages for late linking. A budget stop checkpoints completed and skipped admission work. Skipped Emails appear in the page’s Pass error, are reported to Sentry, and are retried by the next census. |
| `purchase.mailbox-discovery` | `default`   | Gmail mailbox admission, independent of the retained census cursor. Bounds Run reconciliation, sender proof for configured Vendor addresses, planning, and per-mailbox admission transactions.                                                                            |
| `retention`                  | `default`   | Bounded pruning of execution rows, with immediate image-event pages until the cursor wraps                                                                                                                                                                                |
| `fields.reconcile`           | Request key | Admit a requested fields scope and attribute its model Asks to the requesting Run                                                                                                                                                                                         |
| `location.inventory`         | Location id | Requested inventory-evidence publication; each model turn is an Ask                                                                                                                                                                                                       |
| `calendar.invalidate`        | origin      | Retries an idempotent dirty mark after the post-commit fast path failed                                                                                                                                                                                                   |

Retained admission caps statements at 3 seconds after the household gate.
See the [household write gate](adr/0029-evidence-facts-and-reconcilers.md#invalidation-and-publication).
Workflow steps and immediate Pass pages have a 20-second
transaction budget. Routine pages, background scope applies and Ask recovery
use a 1.5-second budget. Contention releases a Pass without spending attempts.
A publication timeout reduces an adaptive page size, and repeated timeouts
at its smallest size spend the Pass retry budget.
Retained admission stops starting transactions with 30 seconds left on the
90-second claim, giving roughly 60 seconds to start work on a page. A budget
stop settles the partial page successfully and the next claim resumes at the
saved mailbox, admission stage and sources. The next clean page clears the
Pass error.

A model, embedding or image request is an Ask. Inline model calls use
`withAsk` with their Run and Pass requester. The generic Ask runner owns
cloud image processing; a capable device can claim its supported image work
through the external claim protocol. Hosted agent Asks retain each turn's
Answer while the coordinator owns the transcript and tools.

The search-vector Pass follows the record and source hash. It verifies a
retained remote vector against its payload hash before reusing it. If the
vector service is unconfigured the Pass completes without registering a
shared configuration wait. A configured Pass uses the embedding Ask and
fences publication against the current document.

`statement.accept-history` continues a member's retained statement selection.
`statement.classify-history` runs for each accepted occurrence, shares one
household slot and hosts its funded classification Ask. Both follow routine quiet-hour admission. The bank scope reads the Answer and owns the ledger write.

## Waits and limits

A hosted coordinator turn belongs to the Run and dispatch generation in its Ask input.
Ending a Run or superseding a generation schedules retirement in
`runs.retire-hosted-turns`. A member pause stops the execution Pass and closes that
generation because resume dispatches a fresh one. A system pause with an
open execution Pass can still resume the same generation. A current turn
may reattach a waiter when its host files it again after an idle Pass.

Retirement checks the response cache outside the household write gate.
It cancels obsolete turns under the gate, records a retained cache answer
on the cancellation receipt, and leaves shared scope Asks alone. An unknown
turn without a host or open execution Pass closes through the same path.
Retirement never sends to a provider.

A member's abandonment settles that Ask. The same input keeps the recorded
decision. A changed question can file a new Ask.

Funding waits are `funding` waits on Asks and Passes. Resetting funding makes waits due in database time and increments their wake versions in one statement, so a holder cannot publish an older wait over the reset. Background Work shows a provider rate limit when gateway admission is honoring an upstream 429, with the retry deadline as the next eligible time. Background Work names a stored cause only until its deadline passes; after that a routine item reads as waiting for daytime admission. A Run step's own pacing and an unexplained timed pause are deadlines with no cause. A member pause or cancellation revokes the execution claim; retaining paid Answers does not authorize another model call.

Recovering a Run that conflicts with another active Run waits 30 seconds with
`provider_capacity` before rechecking admission. The wait spends no attempt.

Scheduled Sweeps run one at a time, oldest first. A scheduled Sweep's page
waits five minutes, with no cause, while an older scheduled Sweep is due or another scheduled Sweep holds a live
claim. A Sweep waiting on capacity shows that wait and lets later Sweeps run.
A finishing Sweep brings the next eligible one forward.
New import Products join the newest scheduled category Sweep whose steps are
all queued, under a lock on its Run and unclaimed Pass, so imports that land
before it runs share one Sweep. A member's Sweep never waits.

A member Reconciliation Sweep stores up to 50 record shortcodes at admission.
Its step resolves records and their current scopes in checkpointed pages,
counts selected records, and independently gates each distinct scope. A record
without a current eligible scope is reported on the Run. An already-started
Sweep with a resolved selection finishes that selection.

Retained statement-transaction Sweep steps have no executable driver. They contribute no source work and require no source-level lock.

A field
Sweep's evaluate step links its Run's Pass to the Run's unsettled Asks: an
Answer or a member's decision brings the Pass forward. The Pass waits
`in_flight`, and an Answer wakes such a Pass no sooner than five seconds after
its last page, so Answers that settle together share one page. Settlement, claim expiry and an unknown send wake
linked Passes. When all remaining Asks are held, park until one can move;
a funding or Evidence wait with no deadline waits for its writer. Unchanged
pages with runnable dependencies back off outside quiet hours. Run
reconciliation can release an existing parked Pass whose dependencies have
settled or become unknown. An AI-work Run settles one Email a page
and its next page is due at once.

A sent Ask with an uncertain outcome can replay within its attempt limit
only when the saved route and the actual retry transport both guarantee zero
marginal cost. Prepaid credit is metered. Priced retries use household funding
and ask for any required approval.
Missing price or funding is a named Evidence wait. A paused classification
waits. A terminal failure leaves the Email unclassified or the field error visible.
A late Answer settles the original question once and wakes its consumers.
Terminal recovery runs independently of model admission at the later of claim
expiry and the late-answer backoff deadline, or immediately when neither applies.
A discovery pause frees its mailbox slot and announces the vacancy after commit. A parked automatic discovery page keeps ownership of its query cursor or the mailbox history cursor. Other automatic discovery scopes can use the vacancy. The woken discovery Pass goes through mailbox admission before it resumes. Abandoning mailbox triage leaves an uncertain verdict for relevance or the member to decide. Abandoning relevance preserves the uncertain verdict. Both allow the page to advance coverage.

A mailbox-discovery Run that finds no free slot pauses as `mail_discovery_queued` and retains its frozen page, generation and position in the tiered admission order. Its stored denial distinguishes capacity, a busy search cursor and a cursor parked on an unknown outcome. A vacancy releases the next Run. A capacity denial retries with jitter after five minutes; repeated unchanged denials back off to 15, 30 and then 60 minutes. A changed denial, successful admission, explicit member launch or new member promotion resets recovery. A waiter blocked by a running broad crawl parks until the crawl releases the mailbox. Its next wake is the vacancy itself, followed by daytime admission for an unadmitted routine waiter during quiet hours. An already-filed classification Ask reads retained Email evidence by checksum. Its owning Run supplies funding and cancellation authority and must be running, waiting for mailbox admission, or parked by Historical mailbox import. Other paused owners leave the Ask waiting for the Run to resume. An admission-queued or history-parked Ask uses included credit or the existing automatic funding limit, with a funding wait on the Ask until the window renews. An absent original waits on Email retention. A changed checksum settles the Ask as changed evidence. Broad acquisition creates no classification Asks. A routine discovery page that times out on a database lock or loses its database connection queues its Run again and frees the mailbox slot under the admission lock. A database connection retry waits on its checkpoint deadline even if a vacancy wakes the Pass. It backs off with jitter, starting at 30 seconds and doubling after each failure. Six failures at the same checkpoint fail the Run with a reason and leave its page available to retry. Advancing the checkpoint or explicitly relaunching the Run clears the retry count. A member-requested Run retries in place except for a broad crawl's database connection retry. A broad crawl retains its Pass promotion and stays in the broad tier. It frees its mailbox slot during its bounded retry. A fresh member promotion clears the cooldown.

Mailbox admission and vacancy release use the same order. New mail, controlled, recovery, and member-requested work share the first tier. Broad crawls follow, then automatic targeted searches. Within each tier, request time and Run ID break ties. An eligible waiter can take the slot of a routine owner whose next eligible page is more than three minutes away, including quiet hours and a delayed classification Ask. The first eligible waiter in admission order can take that slot once the owner’s Pass is unclaimed. An older eligible waiter turned away by a busy search cursor keeps its place ahead of later waiters. The yielded owner keeps its checkpoint, queue position, and next wake and spends no attempt. A shared Gmail rate limit or a waiter for the same frozen search cursor leaves the owner in place. Ordinary page-boundary yields remain eligible for a vacancy wake. A broad Run suspends new automatic targeted starts while the crawl is incomplete if its Pass is live or the Run is paused for funding or offline. Paginated new-mail catch-up continues between discovery Runs. Broad acquisition applies deterministic relevance rules only to newly fetched mail and records known and newly selected counts on committed pages.

Historical mailbox import is off by default. It gates broad and automatic
targeted acquisition. Off parks a running page at a batch boundary and releases
its slot while keeping the frozen page and mailbox cursor. Parked history is
visible in Runs and excluded from Background Work. A member enabling the
setting resumes saved coverage. A subsequent member cancellation still stops
its crawl. New mail and member-selected Vendor and Vendor Account imports have
their own eligibility.

Vacancies wake eligible live waiters immediately in queue order and bump their wake versions, so a page still parking cannot overwrite the wake. A yield or authorization pause announces under the mailbox admission lock in the transaction that frees the slot. Completion, cancellation and exhausted-Run reconciliation hold the household gate first, so they record an immediate admission-release Pass in their transaction and use an after-commit fast announcement. A funding pause records that release before committing, independently of its frozen execution deadline. The release Pass belongs to the notification rather than the source Run, so funding, stopping and retirement cannot cancel or delay it. A failed fast announcement is reported while the committed release retries through the kernel; a crash after commit also leaves it durable. The release finishes after announcing and has no idle recheck. Waiters check and park under the same admission lock. Their bounded deadline also covers an unannounced queued-owner Pass ending or a failed delivery beyond the release's attempt budget. No recovery spends an attempt on the waiting Run, changes its funding or replays an unknown paid request.

The coordinator advances under a fenced `run.execute` claim. Pi's scheduler
notification ends the slice when it parks or finishes. A page allows new model
sends for two minutes from claim entry, including startup, then parks at the next
unsent turn. The continuation spends no Ask attempt. A turn already in flight finishes
under its original claim. Four coordinator pages can hold claims at once.
A parked page releases its claim and can wake at the named deadline, including
the held lease of a model Ask or the next funding window. A funding pause
without a retained deadline checks for a window already open before parking.
The Durable Object keeps its transcript and lifecycle alarms.

## Image processing

The verified upload transaction files a current identification and description
Ask and records the pending cutout job. The kernel claims cloud image work
using eight shared identification and description slots. A source-bound
receipt outlives its claim, and search reads the current accepted evidence.
The identification Ask owns the retry budget for its model calls. Retention
refiles current, unsent image Asks quarantined as unregistered, with a new input
hash and a fresh attempt budget. Cancelled Asks, uncertain sends and terminal
job diagnostics are retained.

A capable companion's pull files and claims device Asks together for its
available slots, up to four concurrent cutouts. Active Runs lead, then pulls
take the oldest eligible jobs, preferring a different device for retries.
Companions pull again as slots free up. A released assignment leaves Background
Work when its Ask closes. An assignment recovering an expired lease can stay in
Background Work until settlement or another pull. Between assignments, the
Evidence waits section counts images waiting for an Apple device.

The image-processing doorbell keeps companions idle without PostgreSQL. A
pull that claims nothing marks its device's kinds drained for 10 minutes, unless a ring
arrived since the pull began. A pull answers from the doorbell without
PostgreSQL while every kind its device can claim is drained and its Device row
synced the same hello within an hour. A paused or non-participating device
also answers that way. Every ring reopens the affected kinds. Every Device edit or deletion forgets the synced rows. A
new subscriber is greeted `ready` when every kind is drained, otherwise with a
ring. A verified retained JPEG permits cloud analysis
of an AVIF image. Without one the affected cloud steps end with
`format_unsupported`.

An automatic AI stop parks automatic claims until resume. A cancelled
requester stops its work. A budget stop prevents paid dispatch. Funding
and capacity waits spend no attempts. Included sends can be retried on
lease loss. Four failed cloud attempts end the job with a reason.
Retrying included work belongs to Agent work. Paid approval is a priced
Member decision.

## Wakes and progress

The daytime 07:00 and 19:00 Pacific checks admit due mail and recover missed
starts. The morning check admits upkeep. With nothing runnable, crons start
no work. [Quiet hours](adr/0030-bounded-windows-for-routine-background-work.md)
govern routine admission.

`machinery.drain_now` (CLI `cubby call machinery.drainNow`) starts or joins the
one household drain at any hour. It admits due work in a short surge across
runnable slices and brief, named waits, then ends so the database can sleep.
Background Work shows its receipt, phase and processed count. A mailbox
history crawl (`run.crawl_mail_history`, CLI `cubby call run.crawlMailHistory`)
yields to new mail and targeted searches. A drain can advance due crawl pages
within its slice. Crawl pages alone never extend the drain, and the Pass wakes itself.

`maintenance.run` starts or joins a maintenance Run with its own step
ledger. Its cleanup and repair steps cover images, photos, Runs, retained
originals, search artifacts and the calendar projection. Mail and Pi
admission belong to the check shared by cron and the drain.

Queue permits carry a claim opportunity. The next deadline uses the runner's
eligibility predicates. The household `DB_FRESHNESS` Durable Object holds the
single pending wake for the earliest admitted deadline. A worker acknowledges a
late automatic permit before opening Postgres.
A live claim retains its lease recovery. Empty deliveries back off with jitter
for up to four retries. Four failed recovery replays leave the work for daylight.
Ask expiry and cache recovery stop taking new rows when the slice expires.
Rows whose cache checks started can finish settling. An ordinary delivery
still offers one Pass page if recovery used the slice before its first claim
round. Paid Ask retry admission and quote publication run after the first
claim round.
The outer runner owns this check for nested drains and shares each feature's
price across admission and publication in that invocation. The quote uses the
latest 25 positive usage samples for that feature. A failed check records its
cause and offers a delayed wake while ordinary claims continue.

Starting or retrying a Run with attempts left preserves its active transient
backoff. Work offers a retry after the Pass spends its attempts. The scheduled
snapshot start revives an exhausted snapshot and preserves active transient
backoff while attempts remain. An explicit rebuild clears snapshot backoff
and makes the retained page due now.

The daytime mail check revives spent `runs.reconcile`, `runs.retire-hosted-turns` and `retention` Passes.
Run reconciliation also starts hosted-turn retirement so existing obsolete turns get a cache check.
The daytime mail check starts `purchase.discovery` without revival.
Spent discovery Passes stay Stuck in Work until a member retries them.
A Work retry of `purchase.discovery` resumes the retained census at its saved
cursor and requests Gmail mailbox planning in the same transaction.
Email links reconcile from changes to the affected Email and order evidence.
A `maintenance.purchase-discovery` task requests mailbox planning only if its
census start leaves the census with attempts remaining. A member can also
request mailbox discovery directly. Each purchase census page requests Run
recovery. Daily upkeep also reconciles stopped Runs.

Work health and Background Work share the kernel projection of pending scopes,
Asks and Passes. Health groups stuck work by kind and reason, including private
or unlinked work. Background Work and technical details fence record visibility.
Diagnostics group the latest write refusal per open item. The operation log
counts refusals by class and lane and shows measured wait and elapsed time.

`machinery.backgroundWork` supplies the Background Work page and the read-only
MCP action with counts of active, eligible and waiting work, and keyset pages within one group. A group page that times out identifies the group and omits its count.
The overview groups the full visible backlog by work, state and reason, with
counts and example targets. Work health lists scopes whose revival failed with their kind and failure class. Provider backoff, dependencies
and the end of quiet hours have distinct explanations. Ownership filters apply
before counting, selecting examples and paging. A member can run a specific
deferred item now when the server confirms authority and eligibility.
A promoted record scope stays immediate until its pending reconciliation
settles. The normal claim still enforces attempts, deadlines and funding. Run references follow the
current live source account or member party. Source-free member Runs follow
their actor. Source-free system Runs remain private. Mixed Ask requesters
select an authorized Run and scope. Queued Asks use the kernel's scheduling
class across all live requesters. Sent Asks await immediate settlement or claim
recovery. Ask settlement stores the owed retry, and the runner publishes the member’s priced hold or the evidence it needs. No-cost retries keep their pinned route. The statement-history Pass and bank reconciler publish failure and stale acceptance gaps. Routine scope and retry
eligibility includes admission and the stored retry deadline. A prepared file import awaiting its
original commit appears as Agent work with the reason “Prepared, waiting to
commit” when the preparation resolves its Product identities. Preparations with unresolved identities name that missing evidence. The read creates no work. The page
refreshes on open or demand and derives its observation age and countdown locally.

The derived snapshot Pass walks views and typed snapshots in one scheduled bulk cycle. Reads use the last published page while the next snapshot waits for daylight; its page writes probe the household write gate and get an early turn among
routine Passes. Each claim publishes one bounded page and advances its cursor
before returning to the queue. The snapshot and vector Passes retry exhausted
work at most once an hour from the saved cursor. Background Work shows the
first timed retry as waiting. A failed revival without progress also counts
as stuck and keeps its next eligible time. A committed page restores the
normal retry schedule. A single-record page that repeatedly exceeds its database budget
keeps its last published value, records the failed page in rebuild status, and advances
the cursor. A page's attempt record fences the claim without the gate. `machinery.gaps` re-evaluates its page's quality checks live without publishing, so a write that closes a gap drops the row before the next cycle. The cursor lives in Pass; current snapshot state is the derived progress read.

Retention prunes completed Passes after eight days and cancelled Passes after fourteen. It pages through image events older than 30 days in timestamp and ID order. Each page rechecks eligibility under the publication fence and commits the deletion with the cursor. The cursor advances past protected events and wraps at the cutoff, then waits an hour. Unfinished work, Answers, the latest receipt for each image attempt, bound evidence, source evidence, decisions, Run and RunStep stay. Calendar invalidation keeps its post-commit Durable Object fast path; only a failed mark starts the origin-keyed fallback Pass.

See [background derived data](entities.md#background-derived-data) for snapshot families and [database capacity](infrastructure.md#postgresql-and-hyperdrive) for connection limits.

## Open work

Open work is derived from scope gaps, Asks, Passes and Runs. Run receipts and
record Decisions retain outcomes. Findings and mail-suggestion review have no
separate store. [Email owns its Purchase links](guide/entity-connections.md#email-and-purchase-links).

Needs you contains only duplicates, settlement conflicts and identity
ambiguity, each with an offered answer. Agent work requires an executable action
and an accessible source. Evidence waits name a producer or prerequisite. Optional
fields without either create no Work. [Priced approvals](adr/0031-member-sessions-answer-record-gaps.md#authority)
have their own surface. See [Work](guide/work-queue.md) for reads and links.

## Background result alerts

Opted-in household members receive Apple push alerts for committed unattended
Task, Purchase, Expense and Shipment creations. Entity declarations own eligibility,
amount fields and related-result grouping; an Expense belonging to a Purchase
appears as that Purchase. Supporting records, updates, duplicate matches, direct
manual creation, foreground imports, interactive agent sessions and unapplied
proposals do not notify. Run-attributed creation receipts prove unattended origin
through their scheduled or discovery ancestry. Manually launching a workflow
whose Run declaration is scheduled also qualifies its background results. Manual
interactive work, foreground and backfill ancestors remain excluded. Kernel apply
receipts alone do not prove origin.

A creation receipt admits each enabled device's delivery in the same transaction.
Delivery identity is the device and created record, independent of retries or Run
successors. A fixed two-minute window starts with the oldest pending result;
later arrivals cannot extend it. Claimed batch membership and its collapse key
survive retries. Network requests run outside database transactions. The existing
background queue carries deadline wakes and the next daytime check recovers missed
wakes. APNs acceptance records provider acceptance, not device display; ambiguous
retries can repeat a displayed alert.

Alerts contain titles, details and amounts where available. An existing cover may
supply a JPEG bounded to 2048 pixels on both axes for the expanded notification;
image failure leaves complete text. Single-result taps
wait for restored sign-in and open the live entity; missing targets and digests open Changes by Cubby. Neither
image research nor enrichment delays an alert.

Device notification registrations are private credentials bound to the current
member, authenticated app session, app identity and APNs environment. Notification
Settings opts this device into background results independently of photo-import
preferences and Live Activities. Token rotation preserves pending results for the
same member and fences late delivery responses; opt-out, logout and owner changes
make old registrations ineligible. Retiring a Device removes its delivery state.
The web Device Notifications section sends a test through the same transport and
reports APNs acceptance or the provider failure.
