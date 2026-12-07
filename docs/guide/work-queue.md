# One view of the work

The household hub **Needs you** (`/work`) has three tabs: **Needs you**
(`/work`), **Handled** (`/work/handled`) and **Rules** (`/work/standing-rules`).
Operator machinery lives in **System** (`/system`). The Needs you badge reads
`needsYouCount` and the System badge reads `stuckCount` from `workQueue.status`
in one query. Today on web and Apple shows the first five groups from the same
Needs you digest. A group opens its records, evidence and current answer
actions in place. Stuck work shows one calm line on Needs you and its
diagnostics, retry and give-up actions in System → Pipelines.
See [open work](#open-work) for routing.

An exact approval previews the writes and Ask costs for one proposal or the
visible group with the same change shape. Confirmation covers only the
previewed proposals. The server skips any whose inputs or effects changed.
From eligible record machinery, **Reconcile in a Sweep** opens a Run for
review under the accepted-history rule.

| Surface                                  | Purpose                                                                                             |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Needs you (`/work`)                      | Member questions by cause, answered in place.                                                       |
| Handled (`/work/handled`)                | Receipts by day with domain and record filters; Cubby's changes; a scope opens pending Suggestions. |
| Rules (`/work/standing-rules`)           | Standing account identities, Vendor aliases and mail purchasers.                                    |
| System → Pipelines (`/system/pipelines`) | Kernel pulse, scheduled and recurring jobs, stuck work; `pane=background` and `pane=queue`.         |
| System → Runs (`/system/runs`)           | Retained Runs; a Run's record stays at `/runs/$shortcode`.                                          |
| Settings → Maintenance                   | Upkeep and one-off repairs.                                                                         |

Work shows the next eligible time or the prerequisite it needs.

## WorkItem projection, consistency check and rebuild

Kernel gap reads (`machinery.needsYou`, `workQueue.status`, `workQueue.queue`,
and `machinery.gaps`) read from the maintained `"WorkItem"` projection table
instead of scanning and expanding `"ScopeState".gaps` JSONB on every request.
Writers update `"WorkItem"` transactionally at four choke points:

1. Kernel reconciliation and drift publication (`apply.ts`, `drift.ts`).
2. Standalone `ScopeState` work publishers (`work-publication.ts`, `claim.ts`,
   data-quality derived gaps, shipment packet holds, and statement-history failures).
3. Entity identity tombstones, merges, and `RecordKey` rejection/merge repoints.
4. Derived live overlays (`preparedImport` runs, catalog research waits, isolated
   failures, and `askRetry` gaps) joined directly at read time.

To audit or repair the projection after manual SQL intervention or migration:

- **`workQueue.workItemConsistency`** compares `"WorkItem"` against the live
  `ScopeState` projection and reports `consistent`, `storedCount`, `liveCount`,
  `missingCount`, `extraCount`, `mismatchedCount`, and up to 25 drifting scopes.
- **`workQueue.rebuildWorkItems`** transactionally deletes and repopulates
  `"WorkItem"` from live `ScopeState` and returns the rebuilt `rowCount`.

## Standing rules

Work → Standing rules lists matching descriptors, the owning record and
available audit evidence. Change a rule on its owning record. See [standing
answers](entity-connections.md#standing-answers).

## Review a Run

Run detail shows its purpose, recorded outcomes, open work and domain actions.
Items and outcomes opens evidence beside the list or in a sheet on phones.
The record name opens the source record. **Needs attention** appears when
supported decisions exist. **Results** includes unfinished and failed items.
Execution steps, transcripts and usage start folded.

Live updates refresh admitted rows in place. **Show new items** adds arrivals.
Selected rows take precedence over the active view when applying a batch. The
impact summary and current action basis precede publication. Retry keeps the
original Run and its receipts readable.

## Shared work, different ways to complete it

Summary counts records within each visible cause. A record can belong to more
than one cause. Pivot compares Cause × Type. Selecting either opens Records in
the same scope, ordered Valuable or Oldest. The URL keeps the layout, cause
and order. Partial coverage names the unavailable inputs and omits totals.

Owner represents current source authority. Member sessions can work shared
and ownerless records within that authority. Private originals, account work and writes follow their
source access. Apply that fence before counts or paging. **Me** includes shared
work. **No value** selects unresolved owners. Reason uses stable source, gap
and Problem keys. A record details view scopes the same work read to its record.

Pending Suggestions open scoped review from their affected records. Financial
Account proposals follow that account. Planned Purchases are deferred across
families. A Purchase row's amount sums its live Expenses, including credits.

## Problems and declared actions

Problems exposes declared repairs for cross-record integrity diagnostics and
product conversion coverage. Saved views on entity lists own per-entity filter
backlogs (such as unused Ingredients or unpriced Products). Deletions follow
[member-session authority](../adr/0031-member-sessions-answer-record-gaps.md#authority).

## Choose the executor

```mermaid
flowchart TD
  Records["Records, gaps and actions"] --> Choice["Actionable member choice"] --> NeedsYou["Needs you"] --> Answer["Answer"]
  Records --> Research["Accessible research action"] --> Gaps["machinery_read.gaps"]
  Records --> Wait["Evidence wait"] --> Gaps
  Gaps -->|Research selected by member| Session["Member session"]
  Gaps -->|Evidence changes| Producer["Owning producer revisits the wait"]
  Work["Run, scheduled pass, Ask or dirty scope"] --> Background["Background Work read-only view"]
```

Use [open work](#open-work) and [session authority](#session-authority).
Optional Product and Vendor catalog research lives on the owning records and
in `machinery_read.gaps`. Member research sessions work the records the member
selects. Background Work tracks operational work and its dependencies.

Email relevance is classified by Mail import. Retained originals awaiting a
classifier answer appear in Waiting. A Member session can retrieve and
classify a retained original. Missing originals wait for the mailbox. An
executable purchaser or Purchase-link choice follows its Email event. The
[Email link owner](entity-connections.md#email-and-purchase-links) checks the
original and current evidence.

A Purchase waiting for posting names the statement and deadline. Once due, the
agent compares posted transactions, allocations and incurred lines. A source-order
approval requiring proof stays with its Purchase. Missing source or payment
authority names an Evidence wait. A ready file preparation shows **Approve
and import** in **Prepared orders** on its Run.
A preparation with unresolved Product identities opens one Needs you item.
Follow its Run link to choose Products and approve the batch. Stocking waits on
eligible Product lines. Use the order and settlement rules before writing.

MCP reads offered answers with `machinery_read.needs_you`, research gaps and
waits with `machinery_read.gaps`, and full record machinery with
`machinery_read.read`. Member MCP edits work directly without a lease or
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
no other eligible work remains. The owning record and `machinery_read.gaps`
show the research wait and its reopening condition. New evidence from outside the Run that parked a check can reopen it.
A possible duplicate belongs in Needs you, where a member can review a merge
or keep the records separate. A dependent action still needs its own evidence.

When a prerequisite changes, recheck only affected work through its owning
writer. Reuse Run references and preserve explicit stops and completed receipts.

## Scopes, Asks, Run actors and scheduled passes

```mermaid
flowchart TD
  Wake["Cron, notifyDirty or member drain"] --> Machinery["HouseholdMachineryDO"]
  Machinery --> Scope["ScopeDirty drain"]
  Machinery --> Scheduled["Scheduled passes"]
  Machinery --> RunDO["RunDO (active Runs)"] --> Pi["Hosted Pi (coordinator claim / generation fence)"] --> Ops["Public operations"] --> Receipts["Receipts"]
  Machinery --> Ask["Ask"] --> Answer["Answer"] --> Scope
  Device["Apple device"] --> ImageClaim["Claim image job"] --> ImageResult["Publish image result"]
  Member["Member MCP (optional non-execution Member session Run)"] --> Chrome["Research in Chrome"] --> Ops
```

## Reconciler publication

```mermaid
flowchart TD
  Inputs["Observation, Answer or Decision"] --> Keys["Dependents rules over current rows"] --> Dirty["ScopeDirty"]
  Dirty --> Compute["Claim and compute"]
  Compute -->|Unchanged accepted inputs| Stamp["Update policy stamp"] --> State["ScopeState"]
  Compute -->|Open unbooked scope or changed inputs| Plan["Plan effects"]
  Sweep["Member-initiated scoped Sweep"] -->|Preview| Plan
  Plan -->|Ordinary acceptance guard allows publication| Publish["Fenced publication"]
  Plan -->|Protected change needs review| Drift["Drift proposal"]
  Drift --> Approve["Guarded approval"]
  Approve -->|Matching effect| Publish
  Approve -->|Changed effect| Recheck["Refresh or retire proposal"] --> State
  Drift --> Keep["Keep as recorded"] --> State
  Publish --> Records["Records, RecordKey and EvidenceBinding"]
  Publish --> State
```

## Show the flow and its effects

Open **Work flow** on Background Work to read counts by producer and cause for
the last seven Pacific calendar days. Routine hours filter to the daytime
admission schedule. The series counts dated gaps still in the current projection,
dirty scopes still in the queue, and retained Ask and Pass timestamps. Earlier
episodes can be missing. The read reports coverage per population and per row.
Needs you includes dated gaps that are still open, so their
resolution counts are null. Background Work reports null resolutions for dirty
scopes. A zero on an Ask or Pass row counts zero resolutions in the retained
timestamps for that bucket.
The same counts are available through `machinery_read.work_flow` or
`cubby call machinery.workFlow --json-body '{}'`.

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

Scope gaps, Asks, Passes, and Runs derive open work, while Run receipts and
record Decisions preserve completed outcomes. Needs you surfaces only
duplicates, settlement conflicts, and identity ambiguity when an offered answer
exists. A Member session requires both an accessible source and an executable
action, and Evidence waits name the blocking producer or prerequisite; optional
fields without either create no Work.

## Session authority

In-app Pi and external member MCP sessions share tool authority over owned and
ownerless records within current source access, writing through the owning
writer, verifying read-back receipts, and preserving retired evidence across
merges. Two actions require explicit member instruction: deleting household
data (including marking a kept Email unrelated) and resuming a member-paused or
stopped Run. Metered reads and paid web search apply only inside a Member
session.
