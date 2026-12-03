# Kernel work

The kernel owns durable work under one claim protocol ([ADR 0029](adr/0029-evidence-facts-and-reconcilers.md)). Domain rows retain evidence, outcomes and member decisions. Run and RunStep retain workflow history, checkpoints and cost evidence.

New rules apply when a scope receives changed inputs or a member starts a
selected Reconciliation Sweep. The next ordinary visit to an unchanged
accepted scope records the current stamp and preserves existing work.

## Scopes, Asks and Passes

A dirty scope reconciles a record from its declared inputs. An Ask owns a
producer request and its retained Answer. A Pass owns resumable work whose
checkpoint does not belong to one record's reconciler. All three use a claim
token and deadline, renewal, attempts, backoff, wait cause and cancellation.
Publication requires the current live claim. An Ask counts as work only while
a scope or Run waits on it through a live `AskScope` link (hosted, external,
exhausted and `unknown` Asks always count); diagnostics, health and Background Work use the
runner's own waiter test. When a recompute drops a scope's last link to a
queued Ask that nothing started or names by id (no Answer, no image job), the
same statement deletes that Stranded Ask rather than cancelling it, which
would read as a member's abandonment once it is filed again. A remaining link
keeps shared work. An Ask kind can require an executable Run to use its
authority. A paused Run resuming releases that wait. A Pass claim lasts 90 seconds;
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
a failed cache read cannot establish that the answer is absent. An Ask given up while still
`queued` with no spent attempt sent nothing: it is not a member gap, and a
scope that still needs it re-queues it for its next eligible start. Any other given-up
Ask is a member's decision: the record shows it with an action to ask again,
and it is neither a gap nor a Needs you entry. Only its in-line host produces a hosted Ask, so a
hosted Ask left `queued` after a failed try retires its waiters and no longer
reads as owed work; the same request filed again restores them, and a retry
after a funding wait still finds and claims it. Background Work shows an
open hosted turn's Run execution deadline when its producer waits to retry.
An Answer's `costMicros` is the charged cost of the usage rows its produce
call wrote, or null when one is unknown.

An Ask or Pass declaration may name a `claimLimit` partition and slot count.
The household shares those slots across both tables, including inline
`withAsk` calls. Admission serializes under a short database lock, counts only
live uncancelled claims, and releases the lock before doing network work. A
full partition spends no attempt. Background Work shows the active slots and
limit for a queued Ask. Repeated refusals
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
| `purchase.discovery`         | `default`   | Email UUID pages for sender learning and retained mail, Shipment UUID pages for late linking. A budget stop checkpoints completed and skipped admission work. Skipped Emails appear in the page’s Pass error, are reported to Sentry, and are retried by the next census. |
| `purchase.mailbox-discovery` | `default`   | Gmail mailbox admission, independent of the retained census cursor. Bounds Run reconciliation, sender proof for configured Vendor addresses, planning, and per-mailbox admission transactions.                                                                            |
| `retention`                  | `default`   | Bounded pruning of execution rows, with immediate image-event pages until the cursor wraps                                                                                                                                                                                |
| `fields.reconcile`           | Request key | Admit a requested fields scope and attribute its model Asks to the requesting Run                                                                                                                                                                                         |
| `location.inventory`         | Location id | Requested inventory-evidence publication; each model turn is an Ask                                                                                                                                                                                                       |
| `calendar.invalidate`        | origin      | Retries an idempotent dirty mark after the post-commit fast path failed                                                                                                                                                                                                   |

Retained admission caps statements at 3 seconds after the household gate.
Member writes can wait up to 10 seconds for the gate within a 20-second
transaction budget. Background writers probe without joining PostgreSQL's
gate queue. Workflow steps and immediate Pass pages have a 20-second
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

A finished Run (completed, failed or stopped for review) retires its hosted
Asks and its `run.execute` Pass: a member's
cancellation in its transaction, and `runs.reconcile` for every other finished
Run, leaving live claims to stop on their own. It keeps its Run summary and
other Passes, and shared scope Asks. A surviving Ask keeps its Run attribution
and uses its producer's funding and automatic-work rules when the Run ends.
Member cancellation and budget stops retain their admission refusal.
A retry, resume or paid run-now relaunches
the execution Pass at a new dispatch generation, whose hosted turns are new
Asks. A member pause cancels every Pass of the Run and its hosted Asks.

A member's abandonment settles only that Ask: a scope that asks the same
question again reads a member gap with the Ask again action and no Cubby
answer, which a member or a Member session can fill, and a changed question
files a new Ask that is sent as usual.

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
marginal cost. Prepaid credit is metered. For a priced uncertain-send retry,
Cubby authorizes a batch below $1 once under household funding. A batch of
$1 or more presents one priced member question. Missing price, unavailable
funding produces an Evidence wait naming what is missing. Classification waits
while its Run is paused. A finished Run or an unresolved classification after
the authorized retry keeps the Email unclassified. A field answer that remains
unresolved after its authorized retry ends with its error on the record.
Initial sends follow the ordinary funding policy.
A late Answer settles the same question once and wakes its consumers. The
recovery deadline schedules finished questions independently of model admission.
A discovery pause frees its mailbox slot and announces the vacancy after commit. A parked automatic discovery page keeps ownership of its query cursor or the mailbox history cursor. Other automatic discovery scopes can use the vacancy. The woken discovery Pass goes through mailbox admission before it resumes. Abandoning mailbox triage leaves an uncertain verdict for relevance or the member to decide. Abandoning relevance preserves the uncertain verdict. Both allow the page to advance coverage.

A mailbox-discovery Run that finds no free slot pauses as `mail_discovery_queued` and retains its frozen page, generation and FIFO demand. Its stored denial distinguishes capacity, a busy search cursor and a cursor parked on an unknown outcome. A vacancy releases the next Run. A capacity denial retries with jitter after five minutes; repeated unchanged denials back off to 15, 30 and then 60 minutes. A changed denial, successful admission, explicit member launch or new member promotion resets recovery. The Pass waits on a plain deadline, so Background Work reports the Run's queue reason, never provider capacity. A routine discovery page that meets database backpressure, such as a lock wait timing out, queues its Run again and frees the mailbox slot under the admission lock; a member-requested Run retries in place.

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

The verified upload transaction files a current identification, description
and cutout Ask. The kernel claims immediate image work using eight shared
identification and description slots and four cutout slots. A source-bound
receipt outlives its claim, and search reads the current accepted evidence.
The identification Ask owns the retry budget for its model calls. Retention
refiles current, unsent image Asks quarantined as unregistered, with a new input
hash and a fresh attempt budget. Cancelled Asks, uncertain sends and terminal
job diagnostics are retained.

Cutouts can be claimed by a capable companion immediately. A cutout still
unclaimed after 24 hours ends with `device_unavailable`. A capable device
hello reopens those jobs.

The image-processing doorbell keeps companions idle without PostgreSQL. A
pull that claims nothing marks its device's kinds drained for 10 minutes, unless a ring
arrived since the pull began. A pull answers from the doorbell without
PostgreSQL while every kind its device can claim is drained and its Device row
synced the same hello within an hour. A paused or non-participating device
also answers that way. Every ring and every `device_unavailable` cutout reopen
the affected kinds. Every Device edit or deletion forgets the synced rows. A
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

Between 23:00 and 07:00 Pacific, a new automatic job waits before Cubby opens
Postgres. Member requests and admitted work run at any hour. The 07:00 and
19:00 mail checks recover missed starts. The first check admits daily upkeep.

A member or Member session can start or join an explicit household drain
through `machinery.drainNow` (MCP `machinery.drain_now`). It checks eligible
mailboxes without recording a scheduled check, includes Pi record-work
admission and admits due daily upkeep once. Background Work includes the
drain receipt, phase and number of claims processed. A broad mailbox crawl
runs on its own member-started Pass. The drain's Pass owns quiet-hours admission through runnable slices and named
waits of up to 60 seconds on work it visited. A member can join and request
another mail check. Runnable work keeps the drain open across slices. New routine starts follow the normal clock
when the drain ends. A due coordinator dispatch runs in a separate delivery
under its own claim. Provider deadlines, budget, stops and approval rules
apply during a drain.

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
Paid Ask retry admission and quote publication run after the first claim round.
The outer runner owns this check for nested drains and shares each feature's
price across admission and publication in that invocation. The quote uses the
latest 25 positive usage samples for that feature. A failed check records its
cause and offers a delayed wake while ordinary claims continue.

Starting or retrying a Run with attempts left preserves its active transient
backoff. Work offers a retry after the Pass spends its attempts. The scheduled
snapshot start revives an exhausted snapshot and preserves active transient
backoff while attempts remain. An explicit rebuild clears snapshot backoff
and makes the retained page due now.

The daytime mail check revives spent `runs.reconcile` and `retention` Passes.
It starts `purchase.discovery` without revival.
Spent discovery Passes stay Stuck in Work until a member retries them.
A Work retry of `purchase.discovery` resumes the retained census at its saved
cursor and requests Gmail mailbox planning in the same transaction.
Email links reconcile from changes to the affected Email and order evidence.
A `maintenance.purchase-discovery` task requests mailbox planning only if its
census start leaves the census with attempts remaining. A member can also
request mailbox discovery directly. Each purchase census page requests Run
recovery. Daily upkeep also reconciles stopped Runs.

`machinery` reads a record's scopes, gaps, inputs and Passes. `runWork` reads a Run's scopes, requesting Asks and Passes with stages and costs; Run waiting summaries read those claims. A Pass that reports a page duration keeps the latest twelve samples for pace and ETA. Recording a sample requires only the Pass claim fence. `needsYou` reports records requiring member input and serves the Work page, Home, navigation and MCP. The browser combines kernel gaps with distinct records from the member's human Work queue. Kernel rows come first, with their actions and ordering preserved. One kernel statement returns the requested page and exact combined count. The browser's filtered `/work/queue` list evaluates its sources live.

Work diagnostics group the latest retained database write failure per open item
by class. The `database write refused` operation log counts individual refusal
responses by class and gate lane, with gate wait when measured and operation
elapsed time when available.

Work health and navigation read aggregate kernel status. The status groups
every stuck queue item by kind and reason, including work with no visible
record, and sums the groups for the stuck count. Technical details resolves
individual failures with the existing record visibility checks.

`machinery.backgroundWork` supplies the Background Work page and the read-only
MCP action with counts of active, eligible and waiting work, and keyset pages within one group. A group page that times out identifies the group and omits its count.
The overview groups the full visible backlog by work, state and reason, with
counts and example targets. Exhausted scopes appear as Work health findings with their kind and retained failure class. Provider backoff, dependencies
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
routine Passes. A claim publishes and checkpoints each page before starting
another, until its lease runs short. The next claim
continues an unfinished cycle from its saved cursor. A page's attempt record fences the claim without the gate. `machinery.gaps` re-evaluates its page's quality checks live without publishing, so a write that closes a gap drops the row before the next cycle. The cursor lives in Pass; current snapshot state is the derived progress read.

Retention prunes completed Passes after eight days and cancelled Passes after fourteen. It pages through image events older than 30 days in timestamp and ID order. Each page rechecks eligibility under the publication fence and commits the deletion with the cursor. The cursor advances past protected events and wraps at the cutoff, then waits an hour. Unfinished work, Answers, the latest receipt for each image attempt, bound evidence, source evidence, decisions, Run and RunStep stay. Calendar invalidation keeps its post-commit Durable Object fast path; only a failed mark starts the origin-keyed fallback Pass.

See [background derived data](entities.md#background-derived-data) for snapshot families and [database capacity](infrastructure.md#postgresql-and-hyperdrive) for connection limits.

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
