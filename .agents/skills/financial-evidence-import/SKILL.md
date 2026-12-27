---
name: financial-evidence-import
description: Import financial evidence into Cubby from Monarch MCP or Monarch, Mint, Copilot and Apple Card CSV exports. Use for historical backfill, routine transaction sync, source revisions or confirmed withdrawals; order and receipt itemization belongs to purchase-import.
---

# Financial evidence import

Fetch or parse authorized source evidence, normalize it, and
call Cubby `finance` with `action: "record"`. Read the live tool schema
and [source-transaction-record.ts](../../../packages/schemas/src/source-transaction-record.ts) before
building requests. That schema owns field names and batch limits. This skill
does not write back to Monarch.

Submit approved `preview_book_transactions` results unchanged to `book_transactions`.
Refusals roll back the batch. Verify allocations and totals. For changed charges,
show `preview_amount_revision` evidence and deltas for approval before `revise_amount`.
Keep the revision for `undo_amount_revision`. Stop on conflicts or stale dependencies.

Treat personal payment-app counterparties as shared-cost repayments. Never create
Vendors or aliases for people or generic payment-app labels.

Record evidence and inspect its receipts. Use the existing settlement and
identity writers under [session authority](../../../docs/guide/work-queue.md#session-authority).
Research mapping and coverage from retained records and route gaps through
[open work](../../../docs/guide/work-queue.md#open-work). Use [Purchase import](../purchase-import/SKILL.md)
for order and receipt itemization.

## Monarch MCP collection

1. Discover the connected Monarch tools and their actual capabilities. Inventory
   authorized accounts and transaction access, including hidden/manual accounts.
   Flag Finicity-connected accounts as unsupported by Monarch MCP; do not mark
   them covered or change their connection. Distinguish unavailable accounts
   from accounts with an enumerated empty window. Keep budgets, holdings, goals
   and balance-history import outside this workflow.
2. Routine pulls use a rolling two-week overlap and do not wait on historical
   reconciliation. Older edits require a targeted older refresh;
   ordinary pulls cannot detect them. Enable recurrence only on explicit
   instruction after verifying the execution host, credentials, cadence and
   replay. This skill itself installs no scheduler.
3. Enumerate by account and bounded date window, recording expected count,
   fetched occurrences, IDs, signed totals and visibility for every partition,
   including empty ones. Monarch `GetTransactions` pages with `offset` and
   `next_offset`, and caps detailed responses at 20 per page; recheck the
   current tools. Its `account_ids` filter is silently ignored: filter by
   `accounts` name, and verify every returned row's account ID.
   An accepted request alone does not prove account scope. Use basic enumeration plus targeted detail reads,
   subdividing accounts/date windows until all identities can be enumerated.
   A nontruncated flag, a short page, count agreement or signed-total agreement
   alone does not prove completeness. Reconcile actual identity coverage with
   source counts, page boundaries and filters. A saturated minimum window that
   cannot be exhausted remains incomplete. Moving queries are not atomic
   snapshots: verify boundaries/counts again and report instability.
4. Validate currency, sign, date meaning, provider-ID scope/stability, hidden
   visibility, manual records and split parent/child representation from actual
   source metadata. Unknown semantics remain a blocker to the affected mapping.
   Keep split metadata without representing both the parent and its category
   children as separate bank money. Source categorization does not allocate
   Expenses. Count each genuine occurrence, including identical purchases and
   zero values. Pending/posted status is optional: preserve explicit values;
   use `providerStatus: null` when unavailable. Monarch rows carry an explicit
   `pending` boolean: record `true` as pending and `false` as posted. A row
   without that field has unknown status; its absence never establishes posting
   and does not by itself make enumeration incomplete.
5. Preserve the unmodified provider response in `providerData`. For Monarch
   MCP it is exactly `{"transaction": <GetTransactions row>, "account":
   {"id", "displayName"}}`: the raw row with its notes, tags, category,
   amounts, timestamps and IDs. Do not add derived keys such as description
   kind, date meaning, currency or pending flags. `providerData` is an
   annotation: a re-observation whose facts are unchanged keeps the first
   stored annotation and records as `unchanged`. Pass `providerTransactionId` and, when known,
   `providerAccountId` separately. A Monarch transaction ID identifies the
   event on its own; the account is agreeing evidence, and a conflicting
   account or reused ID holds for review. CSV exports (Monarch, Copilot, Mint,
   Apple Card) carry no provider ID and need none. Never replace a missing
   provider ID with a hash or a Cubby ID.

## Normalize and record

- `providerAmount` is charges-negative: Monarch keeps its sign; Copilot and
  Apple Card invert theirs; Mint debit is negative and credit positive.
  Preserve original signed values/direction in `providerData`. Cubby handles
  its own ledger sign. Validate supported currency before recording; never
  combine currencies or invent an exchange rate.
- Keep the provider account descriptor and full mask, raw description, merchant,
  category and notes. When bank-original description is unavailable, use an
  empty `rawDescription`; the cleansed text stays in `providerData` under its
  original field name. For Monarch, fetch each row with `include_details: true`
  before recording it. Derive every fact from that response. Never copy a
  pending description onto a posted row. Cubby fills a blank from the incoming
  payload. Dry-run overlaps and investigate unexpected inserts or revisions.
  Read back each revised event to verify the intended observation is current.
- Cubby resolves the account itself from a unique alias,
  provider account id, a last four backed by a card in force on the row's
  date, its card network and its issuer named in the descriptor, or an
  accepted-transaction match under the same provider account id
  (per the shared financial planner);
  research a last-four-only candidate before using an offered account answer.
  Record a [standing answer](../../../docs/guide/entity-connections.md#standing-answers)
  for an independently proved descriptor.
  Set `dateKind` only from established date semantics; a
  date-shaped string alone establishes none. Unknown provider status is null,
  never an invented `posted` value. Include zero-value observations.
- Give each immutable collection a stable fingerprint of its exact retained
  source bytes, observation time and explicit account/date/visibility scope
  where proven. Keep new observations of changed provider facts; replay the
  same bytes with their original fingerprint and attested original positions. A legacy collection with unpositioned retained rows must refuse a parser-supplied position rather than mint another event; preserve its rows and explicit ignores. Never backfill positions from a new parse or renumbering. A row from a different
  export of the same source joins its existing occurrence only when its
  original reference matches exactly one; otherwise it stays separate. Any mix
  of sources may report one bank event: record every export as it is, and
  statement booking books it once and attaches the other sources' copies. Provider revisions are
  evidence, not permission to overwrite accepted money by arrival order.
  The server derives observation and charge identities. Do not compute
  external IDs or collapse rows by equal date/amount/description.
  For MCP, retain a snapshot envelope containing observation time, scope and
  raw responses; hash its exact bytes and assign unique, stable `rowPosition`
  values to its enumerated occurrences. A later pull is a new observation,
  while a retry reuses the envelope and positions unchanged.
- Submit at most the schema's row limit per call, with the same `import`
  metadata and total `rowCountDeclared` across chunks. Use `dryRun: true` to
  inspect normalization without scheduling or mutation. Then submit the same
  payload with `dryRun: false`. Preserve every receipt; resume an interrupted
  collection by replaying its exact requests, not by creating a delta import
  with a different declared count. A registered fingerprint proves neither
  complete recording nor completed reconciliation.
- Keep `complete: false` until every enumerated occurrence has been recorded
  and the server's `rowCountStored` agrees with the declared collection count.
  Reconcile inserted/unchanged/revised/refreshed results and sign warnings before a final completion call. For a proven account/window,
  supply `coverage: {account, from, to, visibility}` using the schema's date
  fields, with `account` equal to the row's provider account ID when available,
  otherwise its exact descriptor. Completion requires this single-account
  coverage; `visible` scope cannot prove all-account absence. Preserve a valid
  empty collection as an explicit empty window, rather than silently skipping
  it. If the live schema cannot express required scope/proof, report that gap.

### Accept retained history

For a charge assigned to a Member session, `finance.record` accepts
`memberSession: {run, target}` with the Run and FinancialTransaction
shortcodes. Submit one provider row with explicit posted or pending status and
the same retained provider
transaction and account identity, day and amount. Keep its recorded date kind
and normalized merchant fields. The account holder must own the session, and
the operation records its evidence receipt with intake. Exact replay can
reuse the observation for another live session. If the lookup cannot establish
the exact occurrence, keep the original source wait and the member's existing
identity actions available. Never build a receipt from a nearby transaction.

Book retained history automatically when the current posted original proves the
account, occurrence, signed amount and date, the booking has one supported
outcome, and ownership and duplicate checks agree. This authority applies
across accounts and dates. Honor explicit limits on the operation.

Use `finance`
with `action: "apply"` and `history: { accounts: "all" }`, or set
`history.accountId` to the resolved Financial Account shortcode. Optional
`from` and `to` are inclusive statement dates. Read the accepted, already-booked
and skipped counts. Each call handles one page; repeat the same selector with
`after` set to the returned `nextAfter` and sum the counts until it is null.
Apply reads only open, ready, unbooked occurrences.
Set `history.preview` to `true` to inspect the selection without accepting it,
paging the same way and summing the per-account counts. Distinguish proven copies of booked
charges, likely-duplicate holds, new charges and other evidence waits. Count
selection collisions per affected head. Cross-source neighbors four to seven
days apart are outside the booking matcher and may double-book. Before applying
a selector, verify that its entire write set meets the booking rule. Narrow a
mixed selector. Read back the occurrence owner, ledger effects and receipt.
Background Work shows the selection draining under the household window pace
and budget, including the merchant and loan questions its bookings require. Existing acceptances are safe to replay. Inspect likely duplicates through
the bank-event identity actions. Leave unresolved evidence for its owning rule.

### Withdrawals

`confirmedWithdrawals` requires **both** an exhaustive complete window in the
same source/account scope and explicit source confirmation that each named
provider record is absent. Check date movement, changed IDs, split replacement,
visibility changes and corroborating evidence first. Use the exact selector
required by the live tool, obtained from retained evidence. Never infer deletion
from one page, visible-only filters, a missing search result or an old file.
Uncertain disappearance remains unresolved. Retain original observations and
references; the server decides whether a guarded correction is eligible or
needs review. Withdrawal from one provider is not proof the charge never happened.

## Local CSV branch

Use the stdlib-only [parser](scripts/parse_statement_csv.py) for the four legacy
export schemas. It performs no network or Cubby writes:

```sh
python3 .agents/skills/financial-evidence-import/scripts/parse_statement_csv.py \
  /private/export.csv --output /private/evidence.json
```

Keep originals and generated JSON outside the repository and model transcript;
inspect aggregate summaries locally. Never print or commit private files.
The JSON contains a `summary` with per-account/day counts and signed totals,
and `batches` containing record requests. Each defaults to dry run and incomplete;
submit the batch object, not the wrapper. File SHA-256 uses exact bytes (including
BOM/newlines); `rowPosition` is the physical starting line including the header,
blank lines and quoted multiline cells. All original columns, including tags,
IDs, notes, status and source signs, survive in `providerData.fields`.
The parser supplies no coverage claim. Add a proven single-account window to
the metadata before the first write if justified; a mixed-account file can
prove file ingestion counts but cannot complete one account/window collection.
Report that limitation separately from missing rows or spending reconciliation.

Monarch `Id` is recognized; other attested ID/account-ID/status columns can be
selected with `--id-column`, `--account-id-column`, `--status-column`.
`--observed-at` preserves an established ISO observation time. Unknown status
stays null. Apple Card's Transaction Date is transaction-kind; other exports
default to unknown date-kind until verified. Unsupported/ambiguous headers,
invalid rows and missing columns fail the whole parse without printing source
data. A file proves its own row count, not exhaustive provider-window coverage.
Verify currency, account identity and export scope separately. Do not hand-edit
or transcribe thousands of evidence rows through a model.

## Inspect retained evidence

Use `entity_read` with uniform `{ action, input }` (`{ action: "list", input: { entity: "sourceTransactionRecord", ... } }` or `{ action: "get", input: { entity: "sourceTransactionRecord", id: "STR-…" } }`) for the declared evidence projection and `entity: "transactionImport"` for collection counts, scope and completion. Use `cubby call --batch` or Cloudflare Code Mode (`codemode`) when inspecting multiple collections or occurrences. Consult `entity_read({ action: "describe", input: { actions: ["list", "get"] } })` for filters, related records and projection fields; the import fingerprint alone proves neither retained membership nor complete coverage.

Use `finance_read.summary` to distinguish matched, held and unmatched evidence; heldHistorical and heldWithoutHistoricalLinks separate retained matching history from evidence without a historical link. Neither authorizes booking while held; a never-matched hold may still represent unbooked spending after explicit reviewed identity resolution. SourceRecord historicalTransactionIds are labelled historical evidence and never imply accepted ownership. Use
`finance_read.drift` to investigate possible descriptor revisions and pending holds whose posted twin moved date or amount. These are
workflow computations, not roster APIs. Judgment corrections use the declared
`entity.update` fields on `sourceTransactionRecord`; obtain record IDs from
retained reads before setting a reviewed successor. Exact replay preserves a selected head and withdrawal. Stronger holds survive revisions. For an actual explicit identity judgment, the same entity.update accepts identityResolution (distinct, accept_existing or assign) with expectedDisposition, the observation fingerprint, owner version, accepted owner, complete live historical transaction set, account and decision note from the reviewed read. Never invent that judgment merely to clear a hold; preserve the existing evidence-backed review. Re-read affected evidence before each write. Transaction imports remain
read-only outside intake. Provider facts and memberships change only through
recording source evidence, preserving create/merge restrictions and deletion guards.

## Working the statement backlog

Recording normalized evidence discovers bank-event and purchase-event work;
supported charges reconcile automatically, while each record's machinery surfaces
unresolved inputs, decisions, and baseline drift.

1. Read the current observation, occurrence identity, and any accepted
   FinancialTransaction before deciding; equal amount, merchant, and nearby dates
   are candidates only — preserve genuine repeated purchases and every source observation.
2. Apply with `finance.apply` (`observationId` + `application` action: `create`,
   `attach`, `supersede`, `void`, `book`, or `reject`). Supply `account` only when
   established; name `transactionId` on attach/supersession; use explicit `fields`
   (`amount`, `postedDate`, `status`); keep `kindOverride` distinct from provider
   categories. Read `rejectedCandidateIds` on ambiguous identity gaps before picking
   same vs distinct.
3. Supported charges book one bare Purchase, aggregate Expense, and allocation;
   preserve recorded splits and overrides. `application.booking` carries explicit
   booking choices (`booking.spendingCategoryId` only when confident; never hold a
   booking for an uncertain category — book Uncategorized and categorize later).
   Never rewrite accepted money or attribution solely to satisfy baseline drift.
4. Accept reviewed transfer pairs via `finance.accept_transfer_pair` (the outflow
   and inflow FTX- legs); cross-owner pairs use a LedgerTransfer. Handle payment-app person repayments via
   the [household ledger](../purchase-import/references/household-ledger.md), never
   inventing a Vendor from a person's name or booking artificial ATM/cash-balance spend.
5. Reject non-transaction observations via `application: { action: "reject" }`.
   Every genuine household charge is in scope; preserved holds and accepted ledger
   rows require explicit correction commands or complete-window confirmation under
   [Withdrawals](#withdrawals).

## Completion

Report account/date/visibility partitions with expected, fetched and recorded
counts, proven empty windows, interrupted or unsupported scope, and replay
results. Separate evidence coverage from reconciliation and spending coverage:
historical backfill is complete only after existing Purchases/Expenses were
matched first and genuinely missing eligible spending was booked through Cubby's
shared rules/review. Transfers, card payments and ordinary income create no
Expenses. Report pending/unknown status, revisions, withdrawals, correction
reviews and failed durable work without claiming source capabilities from
synthetic tests. Link unsettled work and execution failures to their current
record and Run diagnostics.

Monarch rows with a provider transaction ID join that ID's one occurrence automatically, from any export. Rows held in `identity_conflict` (conflicting decisions, accounts or provider claims) still need reviewed resolution: check `finance_read.drift` and distinguish historical aliases from accepted owners, prefer versioned re-derivation and strict proved one-to-one matches first, and reserve reviewed `entity.commands` batches (up to 50 independent `entity: "sourceTransactionRecord"` updates) for the residue. Each item carries its own fresh `expectedDisposition`, fact fingerprint, occurrence version, accepted owner and complete live historical set; never share one `bulkUpdate` judgment across unrelated rows. Preserve per-row receipts, re-read affected records immediately before each bounded batch, and resubmit only `not_started` items with the original payload/idempotency key (never retry a failed precondition without re-reading). Only explicitly authorized, evidence-backed decisions may be submitted; unresolved items remain held, visible, and money-unchanged.
