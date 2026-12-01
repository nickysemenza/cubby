# One view of the work

Work is the household's operational entry point, the Work hub at `/work`. Its
Overview tab shows the Kernel work
health verdict and stuck records, followed by Needs you grouped by stage.
Needs you reads public records with a member-supplied kernel gap, one row per
cluster (same entity, gap and offered actions) with its size and first records.
Home, Work, sidebar and MCP read that population directly; each row links its
oldest record and carries the offered actions. A cluster opens its individual
records; a bulk answer applies only to explicitly selected records on that page.
Eligible answers can also be saved as a precedent for later matching records.
Approving a change to
accepted records is per record: it approves the exact proposal shown and is
never a precedent. Individual kernel questions offer an inline answer; the
write checks the displayed question and actions against the current gap. Needs you holds only
Member holds. A row explains the choice, the evidence and the effect of the
answer. Supporting research and evidence waits appear in Queue. See
[Hands-off resolution](../adr/0029-evidence-facts-and-reconcilers.md#hands-off-resolution).
A failed read shows raw diagnostics and Retry.
Waiting never implies failure. A Run's scopes, asks and passes appear on that
Run; record machinery holds the complete execution and evidence details.

The hub's other tabs are Background (`/work/background`), Queue (`/work/queue`
with its executor, family, owner and reason facets, its Agent view of
`executor: agent` work, newest first, and its Missing facts view of research
work), Changes by Cubby (`/work/suggestions`: Suggestions Cubby applied) and
History (`/work/history`: Run outcomes and recorded changes). Pending review is
Today's Needs you: `/work/queue?view=human` and a `/work/suggestions` link that
carries a review scope redirect there with that scope. `/work/agent-backlog` and `/work/missing-facts`
redirect to those views. Agent work never counts toward the sidebar badge or Home, and members keep every
action on its items. Maintenance lives at Settings → Maintenance.
Old `/activity?tab=…` links redirect to those owners; a `refresh=` locator opens the
value's record and a `runId=` filter opens that Run. Old `/jobs` links and `JOB-` codes
open Work, or the Run when the link named one. List
counts, detail and inspector suggestion review stay in place.
These views do not persist lanes, assignments or another work ledger. A record
can appear in more than one view when it has different actionable work.
The filtered browser `/work/queue` list discloses incomplete Project, diagnostic
and quality inputs. Those records contribute completeness metadata rather than
guessed gaps or actionable rows. Candidate filters, routing and planned-Purchase
deferral apply before counts and paging. Counts cover known work while any
admitted source has incomplete inputs. Known work and incomplete inputs share
one routed candidate relation.

Suggestion candidates read pending `Suggestion` rows and current authority gates
directly. Work does not capture suggestion evidence, enroll refreshes or
reconstruct eligibility on read.

The Work queue derives work from records, gaps, findings, execution, review
state and Problems detectors. Each domain declares its Work sources (reasons,
Work family, Executor, link, actions and a candidate query); the queue composes
them explicitly and owns filtering, search, sorting, Group by, saved views,
counts and paging. Its All, Automatic, Agent, Missing facts, Waiting and
Problems views share that one server read with record work sections, including
Runs; its Review view feeds Today's Needs you and is not a browser tab. GitHub
Issues owns delivery and remaining domain coverage.

Summary is the default layout on the filtered browser queue. It ranks reasons
by work-item count and shows each reason's share of all matching known work.
Pivot compares Reason × Type using the shared count/percentage matrix; Records
keeps the existing grouped table and its actions. Selecting a summary count or
pivot cell opens Records with its reason and type filters, preserving the
current member scope and other filters. The full queue keeps layout in the URL.
One record can have several work items, and one work item can carry several
reasons. Reason counts overlap; grand totals and Type margins count each work
item once. Neither layout derives counts from the loaded record page. Coverage
warnings remain visible in every layout.

## Review a Run

Run detail leads with its purpose, recorded outcomes and actionable work. Photo
review, purchase findings, prepared orders and Suggestion review keep their own
domain tools within the same record workspace. Items and outcomes is an inline
searchable table: a row opens evidence beside the list (a sheet on phones),
while its record name opens the source record. Input-target status, published
recommendations and actual record changes remain separate facts.

Review tables start at Needs attention when supported decisions exist, otherwise
Results. Results includes processing, skipped, blocked and completed items;
completion never implies every item succeeded. The live phase summary keeps Run
status current. Execution steps, diagnostics, transcripts and usage follow the
work and start folded. Section links open the
corresponding evidence without replacing the workspace.

Live updates refresh existing values without reordering admitted rows or closing
the inspector. New items wait behind Show new items. A resolved item stays in the
current attention view until the member refreshes that view. Filters and explicit
selection define batch scope: selected rows take precedence; otherwise only ready
items matching the current view apply. The impact summary precedes the write.
Unsupported or stale decisions cannot become writes just by opening the inspector;
review actions come from the shared domain queue and retain its fingerprints.

Completed Runs retain evidence, changes, supported corrections and existing retry
controls. A retry keeps its execution lineage rather than rewriting the original
Run's history. Table views and selection are session state, not another stored
work ledger.

## Shared work, different ways to complete it

The Work queue, a record's work section, and a Run's progress should explain
the same work from different starting points. Automatic work, interactive
research, review and waiting are views over that work. A change of executor
does not create another copy of the underlying problem.

Keep durable evidence, decisions and execution in their existing owners:
entity declarations and data-quality checks describe missing facts; findings
and Suggestions retain unresolved decisions; Runs record execution; domain
commands own writes. Add a Work source in the owning domain rather than
introducing another task ledger, workflow engine, or entity-specific queue
state. Queue reads explain current work without launching inference or
mutations.
Counts cover known candidates while Project attention inputs are unavailable.
The queue reports those incomplete Projects from the same request-local
attention read, and displays that limitation beside its results.

Pending reviewable suggestions produce one row per live record, combining their
family reason keys and opening that record's Suggestions. A field suggestion
offers a proposed value for that record. An unanswered Ask that needs explicit
permission to retry appears under its request reason in Work Overview's Needs you
and in the record's machinery. Statement proposals
belong to their financial account. There are no family-only suggestion rows.
Needs you excludes optional field and connection proposals; a reason filter
prunes those families before any suggestion evidence is read. Suggestions remain
available in the full Work queue, Suggestions, and record work sections. Unrelated record reads skip statement
evidence entirely; account reads scope evidence before materialization.
Purchase amounts are the sum of live Expense costs, including credits; other
records carry their own amount and calendar date. Planned purchases are deferred
across every family before counting or paging.

The queue is declared over its sources' union, so its filters behave as entity
list filters do: Type, Owner, Family, Executor and
Reason each accept their `Exclude` input, Type and Owner accept No value, and
Owner accepts Me. The Reason filter selects stable `reasonKeys`: data-check
keys, Problem keys and source keys such as `finding:sum_mismatch`.
A reason filter prunes sources that cannot emit any selected reason before the
union, and search matches a row's name, reason and shortcode. Totals, view
counts and group counts are computed in the same pass and describe all matching
work; only the page's rows receive quality gaps and thumbnails.

Owners follow the authority a source needs, never inventory ownership. Shared
work lists every member, so filtering by a member (including Me) includes it;
Unresolved is the Owner filter's No value. An agent's MCP read sees shared work
and work owned only by its own member.
Sources whose resolved authority can name only one current member may declare
that necessary owner to narrow admission before routing. Full current authority
checks still decide access and counts. Owner presence widens selected owners,
so mixed presence/inclusion requests retain the full population; joint-authority
sources do not declare a sole-owner hint.

A row states its Reason, Executor, Owner and the source's declared actions.
Executor is who acts — Cubby automatically, an agent session, a member, or
something outside the household — and is separate from Owner: an automatic
step can still wait on a member's evidence, and Waiting covers posting windows,
the AI budget and paused Runs.

Mail identity ambiguity goes to an agent session first while source or
candidate research can change the match. A purchaser question and a current
explicit member choice stay with the member at any age. A recent settlement
conflict also stays with the member; an older unresolved settlement conflict
starts with agent research. This age fallback remains a heuristic, not a
member decision. Agent research does not grant authority to settle an
unresolved member choice.

A reconciliation investigation is actionable member work even when the
automatic writer lacks evidence. Running status alone does not establish
automatic execution: the Run source requires a Workflow-backed purpose or a
retained dispatch event. Unscheduled interactive Runs keep their domain handoff
instead of appearing as automatic work; authorized Vendor-history prerequisite
waits remain visible.

## Problems and declared actions

Problems is the queue's saved view of the `problem` Work family. A Problem never
restates a gap that its record already shows as Research work: missing Vendor
logos and Product images appear once, as Research rows. Each Problems
declaration is a Work source: record-grain detectors contribute one row per
record, and derived diagnostics contribute one row per count that filters the
queue to its reason group. A source declares its remediations as actions: an
item action on each row, and a group action on its reason group's header
(Group by Reason) that re-reads the source's own query rather than trusting
loaded rows. Guided flows open their domain's dialog; the web client's
`workActions` feature table performs each declared action, typed from the
declarations so a missing or renamed handler fails to compile. Maintenance
tools that are not a Problem's remediation live in Settings → Maintenance.

Unused Ingredients are optional coverage cleanup. Their Problems and filtered
Ingredient lists keep the member's delete actions. These rows appear in the
Problems view without entering Needs You, Agent work, or the general queue.

## Choose the executor

Cubby owns deterministic retrieval, replay, validation and derived state. Pi
interprets available import evidence and coordinates supported unattended
work. Jev/Clef make bounded semantic decisions and rank uncertain candidates;
the domain writer independently checks whether a proposed change can apply.

Expenses missing their effective spending category enter Research alongside
unresolved Product identity. Supported financial spending can be booked as an
Uncategorized aggregate while categorization remains in Work.

Claude/Codex handles adaptive web research, vendor websites and logos, Product
enrichment, and logged-in retailer investigation in the member's browser.
These gaps enter the shared Work queue for the member's session to pick up;
queue membership does not launch a session. Follow [Burn-down](burn-down.md)
for that workflow. The Vendor Research queue selects missing websites and
logos, including ordinary Vendors created only as Brands before any Purchase.
Generic / Unbranded is exempt from both checks and does not enter that queue. A supported website
exception closes that gap without suppressing independent logo research.

Only a member decides a merge, a delete, booking money on a judgment, moving
stock, contradicting what a person recorded, and anything needing the member's
own sign-in, a physical errand or a file only they hold. Every work reason
declares which of these it needs, or none; work with none is agent work, and
only work that names one is Needs you. Cubby resolves work from current evidence under the rules of its owning
domain. Group shared causes so a provider account mapping or source-order
conflict yields one question with the affected records. An abandoned optional
answer stays in record history with its retry action. An unresolved required
answer still needs an owner and a path to resolution. The browser's Agent view shows agent work newest first. MCP exposes member
gaps through `machinery_read.needs_you`, agent work over every entity through
`machinery_read.gaps`, and the complete record machinery through
`machinery_read.read`; research comes from the entity's `research-queue` saved
view. A Member session drains agent work on the member's own subscription and
records researched field values as Cubby's suggestions with sources
([`member-session-drain`](../../.agents/skills/member-session-drain/SKILL.md)). A Claude or ChatGPT session acts with the connected member's authority
and settles what the evidence allows. When it cannot decide, it calls
`resolve_run_finding` with `action: "ask_member"` and one specific `question`:
that closes its finding and files a member question on the same record, routed
to Needs you; the member answers by acting and then dismisses it. For a Mail
import Email, resolving it unresolved with the `member_decision` or
`identity_ambiguity` category is the handoff. A standalone resolution retains
its reason and category for the reviewed Email checksum, and an explicit
member handoff stays in Needs you regardless of the Email's age. A newer Run
outcome for that checksum supplies the current judgment and routing. An agent
inside a Run (the in-app purchase agent) cannot take member-decision actions. Queue membership never
launches a session.

The Agent view can start a Member session for selected records. Its Run holds
the assignments for a renewable 30-minute lease; another session can claim a
record after the lease expires or the Run ends. The session supplies its Run
when recording supported research or mail outcomes. A record is complete only
when that Run has a matching receipt and the record has no remaining Agent
work. Incomplete queue inputs prevent completion. A copied prompt alone does
not claim work, and these assignments do not claim provider Asks. End session
releases outstanding assignments; the existing stale-Run sweep closes abandoned
sessions after their leases expire.

Email relevance decided by a rule, the decision model or the relevance model is
final. Accepted Purchase evidence or a reviewed link for the current Email
settles the relevance question. An active Mail import owns its question until
it records an outcome. Other uncertain relevance, unpublished inputs and
missing originals go to an agent who can re-read the original. An Email a
Mail import left unresolved is its own item, routed by its gap. Without an
explicit standalone handoff, a Needs you Email received within 365 days goes
to the member, older mail and every Needs research Email go to an agent, and a Waiting Email (a held source, a
transient failure or an Evidence wait) is no item because Cubby re-runs it by itself when its source settles or
the evidence it waits on is accepted.

Each open Run finding is one item named by its routing kind (reason key
`finding:<kind>`). Member kinds are a possible duplicate Product, a total that
does not match its lines, duplicate lines, another currency, a return or refund
kind, a kit booked twice, delivered or ready to receive, a refund not booked, a
return window, a vendor sign-in, an unrelated Email with an accepted
Purchase, and an agent's member question. A source-order finding follows the
Purchase event. It appears in Needs you while that event asks a member.
Research and automatic checks continue through their owning work. Other finding
kinds are agent work. Each Email in a Run's unresolved-targets finding has its own
`email:import-gap` item. A finding closes when it is fixed or dismissed.
Run needs attention follows the Run's
stop: photo-inventory group proposals go to the member, a paused Run is
Waiting, a failed or dispatch-failed Run is Automatic (Background work lists
and retries it), and any other stop goes to an agent. Suggestions (statement
transactions, product and transfer pairs, unapplied corrections) stay member
work.

People resolve material ambiguity and conflicting accepted facts. Supported
unambiguous work should complete automatically within the Mail import switch
and the AI budget; review should explain the unresolved choice and exact impact,
rather than ask the person to repeat a judgment the evidence already settles.
Physical receiving remains an explicit human action.

Executor choice never grants access to another member's originals or expands
the AI budget. Runtime and tool availability can narrow the eligible path;
a guide cannot enable an unsupported writer or bypass its review contract.

## Dependencies and resumption

Dependencies belong to actions, not to an entire record's completeness score.
A missing Vendor website may block a domain-based mail search. A missing logo
is independent research and does not block mail import or settlement. A known
receipt sender can support discovery even without a website.

Use the generic data exceptions when research establishes that a fact is
unavailable or not applicable. Record what was checked and why. An exception
closes that research gap; it does not supply the missing fact or prove that a
dependent search ran. Changed evidence can make an exception stale.

After research, review or posting changes a prerequisite, re-evaluate the
affected work from current evidence. Resume newly eligible work that is
already enabled, within the AI budget. Preserve explicit
pauses and completed receipts; replay-safe wakeups must not create duplicate
imports, spending or execution. A prerequisite's completion is a reason to
recheck eligibility, not permission to repeat every downstream operation.

Reuse Run execution references for continuation. Store only intent that cannot
be reconstructed from those records; derive readiness from current
prerequisites. Recheck the Mail import switch, Run liveness and the AI budget
before dispatch. Recovery must also find eligible continuations after a missed
wakeup. Discovery recomputes its Vendor and transaction targets on every pass,
so research that adds a verified sender needs no separate wake. Explicit pauses
and completed receipts never reopen.

## Show the flow and its effects

The queue is the scannable overview: record identity, reason, Executor, Owner
and actions. Opening an item shows its evidence and supported commands in the
record's own workspace; record pages and Run progress read the same rows.
Reuse report timelines for the overall journey and DecisionSteps for the
member's decisions before one apply; DecisionStep status is not the lifecycle
of a background job. Clients do not reconstruct eligibility or a second
workflow from labels.

Inspection is passive. Run links open retained progress and transcripts.
Conversation observations read retained storage without constructing an agent
harness; prompts and execution controls remain explicit writes.

Use a compact sequence with dependency links when work branches. Keep
independent gaps separate, and distinguish needs input, waiting for an external
event, paused, running, failed and completed outcomes. Failures retain their
raw diagnostics and supported recovery action. A completed step links to the
actual result and recorded changes, rather than leaving a forecast as proof.

Expected effects come from command declarations and server previews where
current inputs are required. Existing prepared-import forms have effect notes;
they are not yet a universal structured impact contract. Show affected records and known money or inventory
changes before an action, and committed results afterwards. Automatic actions
need the same inspectable explanation without adding a confirmation dialog to
every supported write. Existing finance and identity contracts still own what
may change; the shared UI presents their verdicts.

Resolved work leaves actionable views. Its evidence, decisions, receipts and
outcomes remain in the owning record and Run history, without introducing a
second completed-task ledger.

### Work entry point

Work's Needs you reads public records with a member-supplied kernel gap, one row
per cluster grouped by stage, with links to affected records. A member can select records with the same
question and apply one offered answer to that selection. Saving an eligible
answer for future records is a separate choice. Automatic
recovery and ordinary waits stay in each record's machinery; stopped work
appears under Kernel work ([execution](../jobs.md#wakes-and-progress)).
All Work queue executor views remain available at `/work/queue`.
History opens retained Runs and audit changes; it is not a second completed-task
ledger. Settings → Maintenance holds the nightly pass and one-off repairs.
Recipe re-parsing previews a bounded
Current/Proposed sample before application; the server recomputes eligibility
at execution, so preview is not a record lock or a frozen write promise.
