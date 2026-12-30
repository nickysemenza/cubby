# ADR 0036: Direct domain reconciliation and machinery retirement

Status: Accepted (supersedes ADR 0029 and ADR 0034; extends ADR 0028 and ADR 0032).

Shipments no longer have a reconciler. The `Shipment` row holds what evidence found and members chose, evidence leaves member decisions alone, and one advisory lock (`lockShipmentWrites`, taken after `cubby:money`) serializes identity writes.

The [triage follow-up](../plans/autonomous-triage-and-missing-facts.md) expanded item 4 to alerts and quiet missing facts. The [question definitions](../../apps/web/src/server/db/tables/needs-you.ts) list the current kinds. The [web component catalog](../../apps/web/DESIGN.md) returned for component coverage after item 6.

## Decision

Cubby is a two-person household application on Cloudflare Workers and Neon. Its generic reactive reconciliation kernel (`apps/web/src/server/kernel/`, 27.3k prod LOC, 12 Postgres tables) and multi-Durable-Object actor/scheduler/gate runtime (`apps/web/src/server/machinery/`, 13.4k prod LOC, 14 DO SQLite tables) currently total ~148.5k prod LOC of orchestration, projection, and observability code to drive six reconcilers. Nearly a quarter of the kernel exists only to defend accepted household history against its own re-reconciliation, while still manufacturing destructive diffs, stale account holds, and 15-second coordinator polling storms.

We will retire the generic reactive kernel and multi-DO actor runtime in **one consolidated squash-merged PR** (built as sequential test-verified commits on a clean branch after active burn-down PRs land, detailed in [tier-3-machinery-retirement.md](../plans/tier-3-machinery-retirement.md)) with zero intermediate throwaway patches against the retiring kernel:

1. **Direct transactional domain modules.** Replace the five money/mail/shipment reconcilers (`shipmentEvent`, `transferPair`, `emailState`, `bankEvent`, `purchaseEvent`) with five direct transactional TypeScript modules (`reconcileShipment`, `matchTransferPair`, `reconcileEmail`, `reconcileBankTransaction`, `reconcilePurchaseOrder`). Serialize money writes with a two-tier PostgreSQL transaction advisory lock (`pg_advisory_xact_lock` / `pg_advisory_xact_lock_shared`) and idempotent natural-key upserts instead of `ScopeDirty`, `ScopeState`, `RecordKey`, `EvidenceBinding`, `dependents.ts`, and speculative `seq`-fenced batch retries: graph-restructuring work takes exclusive `cubby:money`, while record-scoped writers take shared `cubby:money` plus sorted exclusive scope keys. Transaction-scoped holds acquired inside a savepoint (`withTransaction` or `repositorySavepoint`) transfer to the parent transaction only upon successful savepoint release and are discarded on rollback; upgrading shared-to-exclusive or expanding a shared hold with new scope keys mid-transaction is refused before issuing SQL (`MoneyLockUpgradeError`). Retries happen at the outer transaction boundary, not inside a partially held lock scope; other lock families (table row locks, shipment identity locks, decision slot locks) remain separate and maintain their own cycle-free ordering. Move AI field fills (`fields`) out of reconciliation into a plain async Queue job that checks `row[field] == null && !vetoed`.
2. **One thin `CronGateDO` for quiet hours and rate limits.** Collapse `HouseholdMachineryDurableObject`, `RunDurableObject`, and `ProviderGateDurableObject` (and their 14 SQLite tables, WAL `pending_commit`, WDRR scheduler, and `do-sql` surface) into one ~600-LOC `CronGateDO` holding only quiet-hours scheduling (ADR 0030, 23:00–07:00 America/Los_Angeles), provider backoff timestamps, and sync cursors, dispatching idempotent Cloudflare Queue jobs. Retire the old DO classes in the same deploy via `state: "deleted"` tombstones in `apps/web/cloudflare.config.ts`.
3. **Immutable accepted history without `Drift`.** Once a `Purchase` or `Expense` is accepted or itemized, automation never replays legacy `ManualEntry` baseline snapshots over it and never overwrites accepted money or order fields. Delete the `Drift` table, baseline-replay engine, and `previewDrift`/`approveDrift` workflow. Undo is served by `AuditLog`; unexpected anomalies bubble to `Problems`.
4. **Strict three-item `Needs you` contract.** Only three situations interrupt household members in `Needs you`:
   - a brand-new unmapped `FinancialAccount`,
   - a non-1:1 duplicate or conflict (always displaying both compared records side by side as `<EntityRefLink />` pills), and
   - a truly ambiguous purchaser when neither the original mailbox nor card/account evidence resolves it.
     Exact 1:1 matches auto-apply with `AuditLog` undo; everything else bubbles to `Problems`.
5. **Simplified unattended Gmail import.** Exclude `SENT` and `DRAFT` messages at Gmail sync (preserving incoming forwards from household members and others), persist Gmail `labelIds`, unify the two email classifiers so forwards never bypass the main classifier, cap `mail_import` Run creation to the concurrency limit, order classification retries newest-first, and cap unresolved mail attempts so zombie rows stop accumulating.
6. **Delete redundant shims, caches, and dev-only consoles.** Delete the `Suggestions` compatibility façade (the `Suggestion` table is already dropped), the `WorkItem` materialized table, and dev-only system UIs (`NOC` topology graph, `MachineryLens`, WDRR scheduler visualizer, and `/system/ui` catalog).
7. **Explicitly kept product surfaces.** Keep `Work` (`Needs you` plus active jobs), `Quality` (explicitly preserving Gmail processing progress and per-vendor-account breakdown), `Problems`, a slim `Pipelines` view (active syncs, runs, and errors), unattended mail import, and the full multi-hop `"Why this value"` `field-explanation` provenance graph.

## Considered Options

- **Keep ADR 0029 reactive kernel and ADR 0034 DO runtime; patch individual bugs.** Rejected. Fixing `bankEvent`, `purchase-event` baseline replay, `order-purchase-event` pair UI, and Gmail classification leaves ~148.5k prod LOC of platform overhead in place for two users and preserves the architectural contradiction between pure full-history replay (ADR 0029) and immutable accepted history (ADR 0032).
- **Three staged PRs (Wave A -> Wave B -> Wave C).** Rejected. Cubby's default production migration model (`docs/runbooks/production-migrations.md`) and Cloudflare DO tombstones (`apps/web/cloudflare.config.ts`) already support single-PR non-graceful migration. Staging three PRs would force writing throwaway fixes against `bank-event.ts`, `purchase-event.ts`, and `ScopeState` queries that are deleted days later, and require multiple codegen/TestFlight/migration cycles.

## Consequences

- **Footprint reduction.** Retires ~105–125k prod LOC plus ~35k test LOC, ~25+ Postgres and DO SQLite tables, and 2–3 Durable Object classes in one clean switchover.
- **Single preserving migration.** One Drizzle migration preserves member decisions and source/money records, creates the lightweight `NeedsYouQuestion` table (if backed by a table), and drops the retired kernel tables in one transaction under the non-graceful deployment runbook.
- **Preserved invariants.** The migration must maintain four load-bearing guarantees:
  - out-of-order convergence between bank feeds, Gmail receipts, and Shop orders without double-counting `Expense.cost`,
  - Neon overnight idle during quiet hours (23:00–07:00 America/Los_Angeles) via `CronGateDO`,
  - `AuditLog` undo for automated writes, and
  - live Gmail progress and per-vendor-account visibility in `Quality` plus full `"Why this value"` provenance in `field-explanation`.
- **Apple and MCP parity.** Breaking contract deletions (`Drift`, `Suggestions`, `WorkItem`, retired machinery endpoints) update generated clients, web, and Apple callers in the same PR.
