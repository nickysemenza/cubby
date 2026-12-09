# Tier 3 Machinery Retirement Plan (Single-PR Execution)

Companion execution plan for [ADR 0036](../adr/0036-direct-domain-reconciliation-and-machinery-retirement.md).

**Prerequisite:** Start from a fresh branch off `main` after active burn-down PRs finish merging so there is zero rebase drag. Build as sequential, test-verified commits on **one branch** (zero throwaway patches against the dying kernel), then squash-merge as one PR with one preserving Postgres migration and one Cloudflare DO tombstone deploy.

## Baseline Measured on 2026-12-08

- **Machinery footprint:** 148,498 prod LOC (+ 44,571 test LOC = ~193k LOC), ~20% of `apps/web/src` and ~26% of server prod code.
- **Database surface:** 168 tables (139 Postgres + 29 DO SQLite across 12 DO/Agent classes).
- **Core engine ratio:** 28,116 prod LOC generic kernel + 13,437 prod LOC DO machinery driving 6 reconcilers (14,180 prod LOC total).
- **Live production `Needs you` (121 rows across 4 clusters):**
  - 117 bogus `"the financial account"` holds on known accounts (`current = false` `SourceTransactionRecord` rows hitting `bank-event.ts:915` with `observation = null`).
  - 2 bogus `Drift` holds (`EXP-C3R9W` Walmart Sales tax $1.98, `EXP-V8XWR` Google AI Pro $19.99) from `purchase-event.ts:2679-2834` replaying retired cutover `legacy:` baseline seeds over itemized Purchases.
  - 1 duplicate pair (`EXP-HWBX3` / `PUR-ACZC6` vs `PUR-J57H6`, Souvla $66.99) rendered with only one record and unlabeled buttons.
  - 1 bogus Guild House forward hold (`EML-52J2C`, `"Which member bought this order from gmail.com"`) caused by Gmail syncing `SENT` mail and `ingest.ts:859` routing forwards past the throttled `uncertainMailAsk` path.
- **Live production backlog:** 1,720 emails sent by `14nicholasse@gmail.com`, 464 `Fwd:` emails marked `related`, 5,667 `"Unresolved mail import"` agent rows, 769 `uncertain` emails stuck in a 32/day random-shortcode lottery, and 72 `mail_import` runs (68 polling a 4-slot cap every 15s behind a misleading `"Waiting for a household write to finish"` label).

## Preserved Surfaces and Non-Negotiable Invariants

- **Keep in UI:** `Work` (`Needs you` + active jobs), `Quality` (explicitly preserving Gmail processing progress and per-vendor-account breakdown), `Problems`, slim `Pipelines` (active syncs, runs, errors), and the full multi-hop `"Why this value"` `field-explanation` provenance graph.
- **Keep in data/money:** `SUM(Expense.cost)` is the sole source of spend; `FinancialTransaction` is settlement evidence; out-of-order bank/Gmail/Shop imports converge idempotently without double-booking; `AuditLog` records automated writes for undo; Neon sleeps during quiet hours (23:00–07:00 America/Los_Angeles).

---

## Single-PR Commit Sequence (Zero Throwaway Kernel Work)

Each commit leaves the branch green on its own checks so any regression is trivially bisectable before squash-merge.

### Commit 1: Delete dead UI consoles and `Suggestions` façade (~16.5k prod LOC)

- Delete dev-only system consoles: `/system/` NOC topology graph (`noc-*.ts`, ~3,192 LOC), WDRR `queue-scheduler-page.tsx` (~1,084 LOC), `MachineryLens` (~884 LOC), and `/system/ui` kitchen-sink catalog (~7,467 LOC).
- Delete `apps/web/src/server/generic/suggestions/` (1,720 LOC), `suggestion.contract.ts`, `suggestions.contract.ts`, `transfer-pair-suggestions`, and Apple `RecordSuggestions` / `FieldSuggestionReviewModel` adapters.
- Preserve `Work`, `Quality` (with Gmail progress and per-vendor-account breakdown), `Problems`, slim `Pipelines`, and `field-explanation`.

### Commit 2: Define the direct `NeedsYouQuestion` contract + fix 2-record comparison UI

- Introduce the small, explicit `NeedsYouQuestion` schema/table (strict 3-item contract: `unmapped_account`, `duplicate_or_conflict` carrying both `primaryRef` and `secondaryRef`, `ambiguous_purchaser`) and direct answer handler writing `AuditLog`.
- Update `NeedsYouRow` (`apps/web/src/features/home/needs-you.tsx`), `DecisionSheet` (`apps/web/src/features/activity/work-page.tsx`), `ClusterRecords`, and Apple `TodayNeedsYouModel` to:
  - render **both** records side by side as `<EntityRefLink />` pills on duplicate/conflict questions (showing the actual `Purchase` or `FinancialTransaction` pills, never a single bank `Expense`),
  - deduplicate repeated `name === vendor` pill labels (`Souvla Souvla`), and
  - use unique keys per candidate action.

### Commit 3: Overhaul Gmail sync, classification, and unattended mail import

- **Exclude `SENT` and `DRAFT` at Gmail sync:** Add `-in:sent -in:drafts` to `eligibleMailSearchQuery()` (`vendor-mail-scope.ts:15-17`), filter out `SENT`/`DRAFT` in `listHistory()` / `ingest.ts`, and persist `labelIds` on `Email`. Incoming forwards from Rebecca or others remain ingested.
- **Unify classification and kill the 32/day random lottery:**
  - Remove the `ingest.ts:859` `Fwd:` fast-lane bypass so vendor originals and incoming forwards share one classification pipeline.
  - Fix `uncertainMailAsk` failure modes (clean text truncation for >24 KB emails instead of permanent dead-end; do not convert transient errors into permanent `uncertain`).
  - Order pending classification retries by `receivedAt DESC` (newest receipts first) instead of `ORDER BY shortcode LIMIT 32`.
- **Cap unresolved mail retries and fix purchaser prompt:** Transition unresolved emails after 2 attempts without new evidence to `unresolved_exhausted` instead of infinite agent backlog, and display extracted merchant/subject instead of forwarder envelope domain (`from gmail.com`).
- **Fix `#3206` email quality speed and `not_assessed` gap** so `Quality`'s Gmail progress and per-vendor-account views stay fast and accurate.

### Commit 4: Pull AI `fields` out of the kernel (~8k LOC decoupled)

- Replace `apps/web/src/server/ai/fields/reconciler.ts` (1,509 LOC) with a plain async Cloudflare Queue handler triggered on entity create/update.
- Check `row[field] == null && !vetoed`, write directly with `AuditLog` + field authority metadata so `"Why this value"` `field-explanation` keeps working unchanged.
- Route AI prompt caching directly through existing `AiResponseCacheDO` (removing `Ask`/`Answer` indirection for field fills).

### Commit 5: Build the 5 direct transactional domain modules (replacing all 5 remaining reconcilers)

Write clean, deep domain modules behind minimal interfaces, backed by synthetic unit/integration tests proving money conservation and out-of-order convergence:

1. **`reconcileShipment(tx, trackingKey)`** (replaces `shipmentEvent`, 212 LOC).
2. **`matchTransferPair(tx, transactionId)`** (replaces `transferPair`, 858 LOC) — auto-links unambiguous 1:1 opposite-sign posted transfers with `AuditLog`; writes a 2-record `NeedsYouQuestion` only on multi-candidate ties; supports direct twin-transaction merge (`#2655`).
3. **`reconcileEmail(tx, emailId)`** (replaces `emailState`, 2,448 LOC) — collapses 8 overlapping state layers to `Email` + `Run` + `Purchase` links + `AuditLog`.
4. **`reconcileBankTransaction(tx, sourceRecordId)`** (replaces `bankEvent`, 1,428 LOC) — operates strictly on current observations (`current = true`), matches `FinancialAccount` aliases deterministically (eliminating all 117 bogus `"the financial account"` holds), and inserts a `NeedsYouQuestion` only for genuinely unmapped accounts.
5. **`reconcilePurchaseOrder(tx, orderKey)`** (replaces `purchaseEvent` + `order-purchase-event`, 7,725 LOC) — takes one `pg_advisory_xact_lock('money')`, performs idempotent natural-key upserts, enforces immutable accepted history (never replays cutover `legacy:` seeds or wipes `orderId`/`statedTotal`/`vendorAccountId`), auto-proves exact 1:1 `(vendorId, orderId)` / unique vendor+date+amount matches with `AuditLog` undo, inserts a 2-record `NeedsYouQuestion` only for genuine ambiguity, and bubbles hard conservation mismatches to `Problems`.

### Commit 6: Collapse 3 Machinery DOs into 1 thin `CronGateDO` (~600 LOC)

- Replace `HouseholdMachineryDurableObject`, `RunDurableObject`, and `ProviderGateDurableObject` (13,437 prod LOC, 14 SQLite tables, WAL `pending_commit`, `commitSeq`, `do-sql`, WDRR passes) with:
  - **`CronGateDO` (~600 LOC, 2 SQLite tables):** enforces quiet hours (23:00–07:00 America/Los_Angeles) without waking Neon, tracks per-provider rate-limit backoff timestamps (Gmail, Shop, AI), and holds sync cursors + 4-slot mail-import concurrency cap (eliminating the 68-Run 15s polling storm and misleading `"Waiting for a household write to finish"` label).
  - **Idempotent Cloudflare Queue consumers** invoking the 5 direct domain modules and mail import directly.
  - **Slim `Run` log** keeping photo-import review (`photo-group-review.tsx`) and plain status/counts/errors for slim `Pipelines`.
- Mark `HouseholdMachineryDurableObject`, `RunDurableObject`, and `ProviderGateDurableObject` as `state: "deleted"` in `apps/web/cloudflare.config.ts`.

### Commit 7: Delete `server/kernel/`, `Drift`, `WorkItem`, and write the single preserving migration

- Delete `apps/web/src/server/kernel/` (27,289 prod LOC + 11,053 test LOC), `packages/schemas/src/kernel/`, `Drift` / `previewDrift` / `approveDrift`, `WorkItem` projection, and obsolete Apple `MachineryPanel` drift/kernel code.
- Write **one preserving Drizzle migration** (covered by a synthetic predecessor migration test under `apps/web/tooling/db/` per `docs/runbooks/production-migrations.md`):
  - creates `NeedsYouQuestion` and adds `Email.labelIds`,
  - migrates any active member decisions (explicit distinct/purchaser/account choices) and retires the 1,720 existing self-sent (`14nicholasse@gmail.com`) `Email` rows,
  - drops `Drift`, `WorkItem`, `ScopeState`, `ScopeDirty`, `RecordKey`, `EvidenceBinding`, `Ask`, `AskScope`, `StatementHistorySelection`, and cutover `ManualEntry` scaffolding in the same transaction.
- Run `pnpm generate` to regenerate all contracts, web clients, and Apple clients.

---

## Disposition of the 10 Held Burn-Down GitHub Issues

| Issue            | Title                                                                       | Disposition in This PR                                                                          |
| ---------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `#2654`          | Apple parity for unified Suggestion queue & auto-decision audit             | **Close as obsolete** (`Suggestions` façade deleted in Commit 1).                               |
| `#2809`          | Reconcile pre-#1894 statement rows unreachable by mask upgrade              | **Resolved** by direct `reconcileBankTransaction` (Commit 5).                                   |
| `#2133`          | Fix import commit errors after a completed durable operation                | **Resolved** by replacing `RunDO` WAL/commitSeq with idempotent Queue jobs (Commit 6).          |
| `#4235`          | Bound Mail discovery searches that triage unrelated history                 | **Resolved** in Commit 3 (exclude `SENT`/`DRAFT`, unify classifier, newest-first order).        |
| `#2766`          | Replay Mail import outcomes with full catalog/attachment/supporting context | **Absorbed/simplified** in Commit 3 + Commit 5 (`reconcileEmail`).                              |
| `#2120`          | Complete durable historical discovery coverage and transport evidence       | **Resolved** in Commit 3 (persist `labelIds`, remove 32/day random lottery).                    |
| `#3206`          | Verify stored quality backfill, preserved decisions, and read performance   | **Resolved** in Commit 3 (fix 12,699 `not_assessed` Emails and slow facet SQL).                 |
| `#2655`          | Merge twin FinancialTransactions through a reviewed Assessment              | **Simplified & resolved** in Commit 5 (direct merge with `AuditLog` undo).                      |
| `#2267`          | Record who proposed other reviewed decisions                                | **Close as obsolete** (`AuditLog` records actor; reviewed-decision kernel deleted in Commit 7). |
| `#2269`, `#2277` | Dependent batch program / `RunFinding` as a manifest entity                 | **Close as obsolete** (`dependents.ts` and heavy `Run` machinery deleted in Commits 6–7).       |

---

## Verification & Post-Deploy Live Cutover

1. **Pre-merge checks:** `pnpm generate`, `pnpm exec oxlint .`, `pnpm --dir apps/web run typecheck:app`, `pnpm exec oxfmt --check`, `pnpm apple check lint`, migration integration test with synthetic predecessor data, and targeted `vitest` (`unit`, `ui`, `mcp-contract`) including money-conservation and out-of-order convergence suites.
2. **Post-deploy production verification:**
   - Confirm Neon migration applied cleanly and Cloudflare Worker deployed with old DO tombstones.
   - Verify live `Needs you` dropped from 121 to ~0 (117 bankEvent holds gone, 2 Drift holds gone, Guild House `EML-52J2C` retired and originals `EML-H58ZS`/`EML-RFVAD` classified/imported).
   - Merge Souvla (`PUR-ACZC6` + `PUR-J57H6`) if not auto-merged on cutover.
   - Verify `Work`, `Quality` (Gmail progress + per-vendor-account breakdown), `Problems`, slim `Pipelines`, and `"Why this value"` provenance in production.
   - Trigger Apple TestFlight workflow on `main`.
   - Verify Sentry, Cloudflare logs, and Neon idle suspend during quiet hours (23:00–07:00 PT).
   - Close all resolved/obsolete GitHub issues from the table above.
