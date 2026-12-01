---
name: member-session-drain
description: Drain Cubby's agent work with one lead agent and parallel research workers on the member's own subscription. Use when a member asks to work through record gaps, run a Member session, or burn down the agent backlog across entities.
---

# Drain record gaps as a Member session

A Member session ([ADR 0031](../../../docs/adr/0031-member-sessions-answer-record-gaps.md))
answers Cubby's record gaps at no cost to the household: it reads related
records, browses, inspects retained media, and records what it finds. Cubby
needs nothing from it; the Worker and the Pi keep their behaviour when no
session runs. A **lead** agent plans and verifies; about six **workers** each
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

## 1. Lead: page the worklist

Page `machinery_read.gaps` to its end before any worker writes (writes shrink
the population and shift later pages). Page through the reported totalCount even when a page returns fewer records than pageSize: live checks can remove stale candidates after pagination. Each item names its `entity`,
`shortcode`, `reason` and `gaps`: the failing check, the `field` it names, and
`ask`, Cubby's own field Ask (`queued`, `unknown`, or null). The default order
is most valuable, then oldest; `order: "oldest"` and an `entity` filter narrow
it. Keep the snapshot and every outcome in a private checkpoint outside the
repository, as [resumption](../product-enrichment/references/resumption.md)
describes.

Leave these out of every partition; they stay with their owners:

- Member work: `machinery_read.needs_you` is the member's, not the session's.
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

Background work that waits only for its window or for mailbox admission needs
no new session. The lead may open one bounded routine window now with
`machinery.open_work_window` (at most 40 minutes; nothing is added while a
window is open), and move a Mail discovery Run waiting on its mailbox to the
front of that mailbox's line with `run.promote_mail_discovery`. Neither grants
paid AI. After a deploy that changes the Drift rules, call
`machinery.reclassify_drifts` once so existing Needs you items re-derive under
them in routine windows. Write no statement account aliases by hand: one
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

Purchase-import Runs are a money write: work them only when the member asked
for the drain to include them. Follow the `purchase-import` playbook path
`purchase_import.prepare` → `purchase_import.commit` → `purchase_import.mail_resolve`,
one stable `_runExecution.operationId` per write so a retry replays instead of
duplicating. `mail_resolve` also names `expected`, the Email's `state` from
`purchase_import_read.mail_read`, and as `run` the Run its batch already has
(the `runId` its first resolve or preparation returned), so a batch keeps one
Run; after a timeout read it back with
`purchase_import_read.operation_status` before retrying. Partition Emails by
order and settlement as well as by Email set, so two workers never import one
order from two Emails. Start nothing: `purchase_import.email_import` starts
the Pi and stays out of a drain. Hunt priced evidence in bank transactions,
the mailbox and the member's signed-in vendor pages before leaving an
Evidence wait (`missing_evidence` naming its `waitingOn`); a signed-in order
page is also the purchaser evidence (`purchaser`) that binds the member's
Vendor Account. Research an `identity_ambiguity` first when retained source,
account access or candidate details could change which order is correct. If
those sources do not settle it, leave the likely duplicate for the member with
`identity_ambiguity`. Research retained source evidence for an older settlement
conflict before the member decides. Once the evidence is exhausted, the
settlement choice belongs to the member: resolve the Email unresolved as
`member_decision`, or call
`activity.resolve_run_finding` with `action: "ask_member"` and one specific
question, so it lands in Needs you.

For researchable Agent work the member asked this session to handle, assign
records with `run.member_session_start({ records: [shortcodes] })` and use its
returned Run. Call `run.member_session_read({ run })` before resuming and
`run.member_session_heartbeat({ run })` while work continues; the heartbeat
renews unfinished assignments for 30 minutes. For a research field, pass the
Run to `suggestions.research`. It validates the active assignment and records
a same-Run evidence receipt only when the write is `recorded`, not when it is
`in_progress` or `already_answered`. For Email work, use `mail_resolve` in that
Run, a stable `_runExecution.operationId`, and `expected` from the matching
`mail_read`. After a timeout, read the operation receipt before retrying.
Read the record back, then call `run.member_session_complete({ run, record })`
only when a matching same-Run completed evidence receipt exists and no Agent
work remains. The last completed assignment closes the Run. Keep private
settlement choices and purchaser answers with the member.

When an Email original is confirmed deleted, search retained and sibling mail
for the exact order and exhaust those sources before recording
`email_original_missing` as "searched, not available" with
`data_exception.set_exception`, reason `unavailable`, and a free-form note
listing the exact query and retained and sibling sources checked. This closes only that exhausted research gap;
keep the Email and its open Evidence waits. Restoring the original or adding an
event for the same vendor and exact order reference reopens matching research.
Do not close or resolve a dependent wait merely because the awaited original
was deleted.

For a laptop or another high-value order, use the same purchase-import lane:
establish the order and purchaser from retained mail, the member's own
account evidence and, when needed, the member's signed-in vendor order page.
A public product listing does not establish what was bought or paid. Pi owns
unattended Mail Runs and already uses its bounded, read-only Code Mode path for
Mail reads. A Member session may do browser research and typed purchase writes;
it does not start or retry Pi, duplicate its read orchestration, or infer a
purchase from a listing.

A worker is done when its report names its checkpoint artifact and accounts for
every assigned record as recorded, written, excepted, handed to the member, or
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
written records, and page `machinery_read.gaps` again. Report verified
suggestions and writes separately from exceptions, member handoffs and
unresearched records.
