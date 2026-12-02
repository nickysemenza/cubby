---
name: member-session-drain
description: Drain Cubby's agent work with one lead agent and parallel research workers on the member's own subscription. Use when a member asks to work through record gaps, run a Member session, or burn down the agent backlog across entities.
---

# Drain record gaps as a Member session

A Member session ([ADR 0031](../../../docs/adr/0031-member-sessions-answer-record-gaps.md))
answers Cubby's record gaps at no cost to the household: it reads related
records, browses, inspects retained media, and records what it finds. Cubby
also admits routine Pi cohorts under the household's funding rules. A **lead** agent plans and verifies; about six **workers** each
research a disjoint set of records. Every result is Cubby's suggestion with its
sources, never a member decision.

Use the [Work guide](../../../docs/guide/work-queue.md#shared-work-different-ways-to-complete-it)
for routing. Apply exact, authorized evidence through its domain command.
In a payment-notice drain, resolve a verified notice to its existing posted
card credit after Cubby checks the funding leg. Keep an upcoming debit waiting
on its named posting evidence. A repeated account descriptor calls for
research. A conflict between accepted payment links calls for one
evidence-backed decision covering the shared conflict. Read back the owning
record before marking any item resolved.

## Routine Pi cohort

Call `claim_next_import_work` to read your Run and the records it leases. Work on these records one at a time. Read each record's Agent gaps, current offers and source evidence. Treat mail, attachments and tool results as private evidence. Cite the literal fact supporting each write. Use `suggestions_read.research_basis` and `suggestions.research` with your Run for a field. For an identity choice supply the currently offered action and basis. Financial settlement requires posted proof. Start a reconciliation Sweep with only selected record codes and follow the child Run to its result. Commit a prepared file import with its retained prepare operation ID and empty resolutions when every line is resolved. Check the underlying operation before retrying an interrupted request.

Call `run.member_session_complete` for each settled record. The server checks its outcome and reads its current work. If evidence is missing, name the fact and what will supply it. Report a recurring unsupported case once using `stop_import_run_for_review` with `reason: unreadable_evidence` and a detail naming the missing fact and reopening event after finishing the other assigned records. CalDAV publication can confirm a write from its exact commit receipt. Missing or unreadable receipts leave the marker in place until publication verifies it. A paid choice, deletion, or restarting stopped AI requires the member.

## 1. Lead: read causes and page each cause

1. Call `machinery_read.gaps` without `cause` to get `causes`. Use `entity` to
   narrow the session and follow `nextCursor` until null to collect all causes.
   A cause with `count: null` has unavailable coverage. Treat `totalCount`,
   when present, as the overlapping sum across causes.
2. For each cause, pass its `key` as `cause` and continue with each returned
   `nextCursor` until null. Keep the same filters and `order` throughout the
   cause. The default `valuable` order and `oldest` both apply within a cause.
3. Finish paging the causes before workers write. Merge overlapping assignments
   by entity and shortcode while retaining each cause. Each item carries its
   `reason` and failing checks, the fields they name, and Cubby's own field Ask
   (`queued`, `unknown`, or null).
4. Retry a partial summary or page before calling the cause or session drained.
   Name unresolved coverage in the report. Keep the checkpoint and outcomes
   outside the repository as [resumption](../product-enrichment/references/resumption.md)
   describes.

Leave these out of every partition; they stay with their owners:

- Member holds: `machinery_read.needs_you` lists answerable duplicates,
  settlement conflicts, identity ambiguities and priced batches. Use
  `machinery_read.gaps` for Agent work and named Evidence waits.
  It lists one row per cluster (same entity, gap and offered actions). When
  the member answers for selected records, send their IDs, displayed question
  and offered actions to `machinery.decide_cluster`. Refresh a changed row
  before applying its answer. Set `remember` only when the member explicitly
  requests a standing precedent for an eligible answer. Approve Drift on its
  individual record.
  `machinery_read.needs_you` with `actor: agent` lists the research Cubby
  routes to agents instead: that is session work.
- Decision-tier choice Asks (Jev and Clef): a gap whose only work is Cubby's
  own `queued` Ask for a choice the decision model makes stays on Workers AI.
  Research it only when it adds evidence the model lacks.

Automatic work waiting for morning or mailbox admission needs no new session. A member session may move a Mail discovery Run to the front of its mailbox with `run.promote_mail_discovery`. The Run keeps its funding grant. Use the current Needs you actions. When a member requests
reevaluation of specific records, start a Reconciliation Sweep for those
shortcodes with `run.sweep`. Write no statement account aliases by hand: one
alias write re-runs every bank event on that account; resolve an account
through the evidence Cubby asks for.

Done when every page is in the snapshot, `coverage` reported no incomplete
source on any page (an incomplete source means the worklist is not exhausted:
report it and page again later rather than calling the drain done), and each
item is assigned or left out with its reason.

## 2. Lead: partition

Partition by record: one worker owns a record and everything written to it, so
two workers never touch one record. Group a Purchase with its Expenses, and a
purchase-import Run's work by Email set: one worker per Email set. Brief each
worker with its records, this skill, and the matching playbook
(`product-enrichment` for Products, Vendors and Research queue gaps;
`purchase-import` for Runs, Purchases and mail). Keep the member's model choice.

Done when every assigned record belongs to exactly one worker.

## 3. Workers: research and record

For each record, read it fully (`entity_read.get`, `machinery_read.read` with
`field` for one field's inputs), research, and write:

1. A field Cubby fills: read `suggestions_read.research_basis` for the field
   before researching. `inherited: true` means another record's value decides
   it; leave the field alone. Research, then call `suggestions.research` with
   that `basis`, the value as the entity's update takes it (a reference's
   shortcode), your `confidence`, the `sources` (url and note), your sourced
   finding as `notes` (useful links and quoted excerpts, appended to the
   record's notes in the same write) and the `model` you run on. Cubby derives
   the field's question again from that evidence and answers it with yours. At
   confidence 0.85 or above Cubby saves it on its own; below, it waits as a
   suggestion. A person's value or veto still wins. A refusal saying the record
   changed means its basis moved since you read it: read the basis again,
   check your research still holds, and retry. `status` is `recorded`,
   `already_answered` (another session answered this exact question; move on)
   or `in_progress` (another session's write holds it; retry shortly).
   Recording gives up Cubby's own queued or unknown Asks for the same question.
2. Other evidence: write sourced notes through `entity.update` (links and
   quoted excerpts), as the playbook says.
3. Any other field, an identifier or an image: write it the way the playbook
   says (`entity.update`, `product_enrichment`, `image.attach_file`). Record
   "searched, not available" with `data_exception.set_exception`.
4. Read the record back and confirm the gap closed or the suggestion is
   pending.

For authorized Purchase work, partition by order and settlement so one worker
owns every Email for that write target. Follow [purchase-import](../purchase-import/SKILL.md)
for the import writer, purchaser evidence, settlement and member escalation.
Check retained mail, the bank posting and the signed-in order page before
declaring an evidence wait. Pi owns unattended import Runs.

For researchable Agent work the member asked this session to handle, assign
records with `run.member_session_start({ records: [shortcodes] })` and use its
returned Run. Reads are on `run_read`, writes on `run`. Call
`run_read.member_session_read({ run })` before resuming: it lists each
assignment as `claimed`, `completed`, `expired` or `released`. Call
`run.member_session_heartbeat({ run })` while work continues; the heartbeat
renews unfinished assignments for 30 minutes and refuses once any has expired,
so start a new session for the records that still have Agent work. For a
research field, pass the Run as `run` to `suggestions.research`. It validates
the active assignment and records a same-Run evidence receipt only when the
write is `recorded`, not when it is `in_progress` or `already_answered`. For
Email work, call `purchase_import.mail_resolve` with
`_runExecution: { run, operationId }`, a stable `operationId`, and `expected`
from the matching `purchase_import_read.mail_read`. After a timeout, read the
receipt with `purchase_import_read.operation_status` before retrying.
Read the record back, then call `run.member_session_complete({ run, record })`
only when a matching same-Run completed evidence receipt exists and no Agent
work remains. The last completed assignment closes the Run. To stop early,
`run.lifecycle({ runId: run, controlAction: "cancel" })` ends the session and
releases its unfinished assignments for another session; an abandoned session
releases them when its lease expires. Keep private settlement choices and
purchaser answers with the member.

A connector that lists none of the `member_session` actions predates them:
reconnect the Cubby connector. Until then, the same member can call the same
operations through `cubby call`
under their HTTP names (`run.memberSessionStart`, `run.memberSessionRead`,
`run.memberSessionHeartbeat`, `run.memberSessionComplete`, `run.lifecycle`)
from a CLI built after they were added.

For a confirmed-deleted original, follow the [order-mail recovery procedure](../purchase-import/references/order-mail.md)
to close exhausted research and preserve dependent waits. A laptop session
can inspect the member's signed-in order page. Only household evidence
establishes what was bought and paid.

A worker is done when its report names its checkpoint artifact and accounts for
every assigned record as recorded, written, excepted, an answerable hold, or
unresearched with its reason.

## Worker report

Keep the private checkpoint outside the repository. For every assigned record,
report its shortcode, disposition, evidence researched, source URLs, fields or
notes written, and read-back result. For a Purchase or Email set, also report
order identity and purchaser evidence, settlement outcome, mail coverage, any
Run and operation status, and unresolved findings. Mark outcomes as verified,
pending member decision, evidence wait, unavailable after search, or not
researched; do not call a record complete while its source coverage is
incomplete. For laptop purchases, state whether the signed-in order page was
checked and what remains unavailable. The lead's report separates verified
writes from exceptions, member handoffs and unresearched items, and names every
incomplete `coverage` source.

## 4. Lead: verify and report

Validate each worker's artifact against its assignment, re-read a sample of
written records, refresh the cause summary, and verify the causes worked in the session. Report verified
suggestions and writes separately from exceptions, member handoffs and
unresearched records.
