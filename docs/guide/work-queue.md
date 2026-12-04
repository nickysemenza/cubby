# One view of the work

Work (`/work`) shows Kernel health and Needs you grouped by cause. The sidebar
uses the accessible total. Today on web and Apple shows the first five groups
from the same digest. A group opens its records, evidence and current answer
actions in Work Overview. A stuck model request shows its own retry and give-up
actions.
See [open work](../jobs.md#open-work) for routing.

An exact approval previews the writes and Ask costs for one proposal or the
visible group with the same change shape. Confirmation covers only the
previewed proposals. The server skips any whose inputs or effects changed.
From eligible record machinery, **Reconcile in a Sweep** opens a Run for
review under the [accepted-history rule](../adr/0032-accepted-history-stands.md).

| Surface                                | Purpose                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------------ |
| Background (`/work/background`)        | Runnable work, deadlines, stops and failures.                                              |
| Queue (`/work/queue`)                  | Live sources with Type, Owner, Family, Executor and Reason filters.                        |
| Changes by Cubby (`/work/suggestions`) | Applied Suggestions and receipts. A record, family or Run scope opens pending Suggestions. |
| History (`/work/history`)              | Retained Runs and changes.                                                                 |
| Settings → Maintenance                 | Upkeep and one-off repairs.                                                                |

Work shows the next eligible time or the prerequisite it needs. See [wakes
and progress](../jobs.md#wakes-and-progress) for schedules and explicit drains.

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

Owner represents current source authority. Web and MCP include shared and
ownerless Agent work. Private originals, account work and writes follow their
source access. Apply that fence before counts or paging. **Me** includes shared
work. **No value** selects unresolved owners. Reason uses stable source, gap
and Problem keys. A record details view scopes the same work read to its record.

Pending Suggestions open scoped review from their affected records. Financial
Account proposals follow that account. Planned Purchases are deferred across
families. A Purchase row's amount sums its live Expenses, including credits.

## Problems and declared actions

Problems exposes declared repairs. A check already visible in Research appears
once. A group action re-reads its own eligible records and uses the owning
writer. Unused Ingredients are optional cleanup in Problems and Ingredient
lists. Deletions follow [member-session authority](../adr/0031-member-sessions-answer-record-gaps.md#authority).

## Choose the executor

Use [open work](../jobs.md#open-work) and [session authority](../adr/0031-member-sessions-answer-record-gaps.md#authority).
Product and Vendor public research waits for Member research sessions.
A record the agent attempted without finding proof waits for new evidence.
An offered assignment without a reported attempt can retry once after one hour.
If the retry also ends without an attempt, the record waits for new evidence.
A new original checksum or a newer decision basis reopens the work. A member
stop continues to prevent automatic admission.

For Email, Pi can classify an owned retained original as related using
its checksum and a verbatim confirmation clause. Missing originals wait for
the mailbox. A Member session can retrieve and classify the original. An executable purchaser or Purchase-link choice follows its
Email event. The [Email link owner](entity-connections.md#email-and-purchase-links)
checks the original and current evidence.

A Purchase waiting for posting names the statement and deadline. Once due, the
agent compares posted transactions, allocations and incurred lines. A source-order
approval requiring proof goes to Agent work. Missing source or payment authority
names an Evidence wait. A ready file preparation offers commit in Agent work.
A preparation with unresolved Product identities opens one Needs you item.
Follow its Run link to choose Products and approve the batch. Stocking waits on
eligible Product lines. Use the
[order and settlement rules](../import-evidence-convergence.md) before writing.

MCP reads offered answers with `machinery_read.needs_you`, Agent work and waits
with `machinery_read.gaps`, and full record machinery with `machinery_read.read`.
Agent work and member research rows in Waiting can start a Member session. See [record work](../../.agents/skills/record-work/SKILL.md)
for claims, receipts and completion. Member-session heartbeats renew the
30-minute record assignment. Assignment-bound writes and completion check the
lease under the household write gate. A Pi assignment is bounded by its cohort's
lifetime. The assignment's lease boundary also bounds the session's own writes
for reopening a research wait. Purchase and expense evidence can reopen it
regardless of which Run produced that evidence.

## Dependencies and resumption

A dependency belongs to its action. Missing Vendor website evidence can block
a domain search while independent logo research stays eligible. A known receipt
sender can support discovery. Record a research wait when public sources have
been checked or the record could not be identified. Include the evidence read
time or live assignment. Completion verifies the saved outcome and checks that
no other eligible work remains. Background Work and Evidence waits show the
research outcome and its reopening condition. New evidence from outside the Run
that parked a check can reopen it.
A possible duplicate belongs in Needs you, where a member can review a merge
or keep the records separate. A dependent action still needs its own evidence.

When a prerequisite changes, recheck only affected work through its owning
writer. Reuse Run references and preserve explicit stops and completed receipts.
See [accepted history](../adr/0032-accepted-history-stands.md) and [kernel work](../jobs.md).

## Show the flow and its effects

Open **Work flow** on Background Work to read counts by producer and cause for
the last seven Pacific calendar days. Routine hours filter to the daytime
admission schedule. The series counts dated gaps still in the current projection,
dirty scopes still in the queue, and retained Ask and Pass timestamps. Earlier
episodes can be missing. The read reports coverage per population and per row.
Needs you and Agent work include dated gaps that are still open, so their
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
