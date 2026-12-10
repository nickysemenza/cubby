# Autonomous Triage, Proof Tiers, and Missing Facts

## Goal

Eliminate artificial human review across Cubby while keeping totals accurate and surfacing only real-world anomalies and material missing facts.

After deterministic and fast-tier triage reduced the statement backlog to roughly a thousand open cards, auditing the remainder showed almost none were genuine missing data:

- Roughly half were symmetric duplicate choices (identical same-day transit or repeat charges where multiple candidates are indistinguishable even to a human).
- Dozens were high-confidence duplicate attaches blocked by a dollar cap even though attaching creates zero new spending.
- Roughly a third were single-line bank strings classified without cross-table context (opposite-account transfers, prior-purchase refunds, emails, orders, or cluster history).
- Only a small slice lacked external facts (such as a blank paper check or memo-less person-to-person transfer with no receipt).

This plan replaces blocking review with a book-always, proof-tiered, self-correcting pipeline unified across all four `NeedsYouQuestion` emitters: bank statement reconciliation, ledger transfer pairing, purchase-order matching, and email reconciliation.

## Core Policy

1. **Book-always with proof tiers.** Every transaction, transfer link, purchase match, and email classification applies immediately at its best hypothesis, stamped with `proofTier`:
   - `member_pinned` (rank 4): explicitly set or confirmed by a household member.
   - `proven` (rank 3): backed by deterministic identity, cross-table proof (exact transfer leg, refund pair, email/order receipt), or issuer-native authority.
   - `inferred` (rank 2): settled by an active `StandingRule`, fast-tier AI with verified evidence, or the strong-tier cluster investigator.
   - `assumed` (rank 1): best-guess default when external facts are missing.
   - `assumed` and unexplained bookings stay included in default spending totals with a subtle badge and filter chip so totals never under-count.

2. **Self-correcting source authority.** Higher proof tiers and higher-authority sources may silently upgrade or retire lower-tier automated money. Automation never modifies or retires `member_pinned` decisions.
   - Source authority order: **issuer-native exports** (`apple-card`, bank/card CSV or statement PDF) > **live aggregator sync** (`monarch` MCP) > **historical aggregator CSVs** (`monarch` CSV, `copilot`, `mint`).
   - Within equal-authority aggregators, max-count applies so real charges are never silently dropped.

3. **Two-band `NeedsYouQuestion` contract (upgraded in place).**
   - `urgency: "alert" | "missing_fact"` (indexed; default `"missing_fact"`).
   - Badge counts (`workQueue.status.needsYouCount`, household pulse, Apple Today/Activity badges) drive strictly from open `alert` rows. `missing_fact` rows remain quiet and optional.
   - **`alert` triggers (evaluated across all dates, historical and live):**
     1. Unrecognized new merchant at or above `$100` with no matching email or order receipt within 3 days.
     2. Per-snapshot / ledger cardinality invariant violation (`count_S > count_ledger` or `count_ledger > max_S`).
     3. Obvious merchant double-bill (two identical posted charges on the same account and day from one source without matching multi-order evidence) or sudden recurring price jump (`>= 25%` and `>= $25` above trailing median).
     4. Any single `assumed` charge at or above `$500`.
   - **`missing_fact` triggers:** emitted only when automation names a concrete `missingFact` payload (`{ fact, searchesTried, supplier: "member" | "connector" | "document", unblocks[], materialityMinor, suggestedDrop? }`) AND meets materiality (`>= $250` single row or `>= $500` cluster). When one file drop clears `>= 5` rows, `suggestedDrop` recommends the bulk export (for example a payment-app CSV or bank PDF).

## Unified 5-Tier Resolution Ladder

Applies across bank reconciliation (`reconcile-bank-transaction`), transfer pairing (`match-transfer-pair`), purchase matching (`reconcile-purchase-order`), and email reconciliation (`reconcile-email`):

1. **Tier 1 — Fungible snapshot and pair matching.**
   - Partition statement observations by snapshot (`physicalImportId`, falling back to `batchId` / `source`) and equivalence class `K = (accountId, signedAmountMinor, normalizedMerchant)`.
   - Fold snapshots in authority order with an order-preserving two-pointer max matching within `|deltaDate| <= postingWindowDays`. Matched rows attach deterministically (id-order tie-break); unmatched rows create transactions.
   - Apply the exact same fungible max-matching rule to multi-leg transfer pairing in `match-transfer-pair` so symmetric equal-amount transfer legs pair deterministically instead of emitting pair cards.
   - Remove the `$1,000` dollar cap on `duplicate_attach`; gate duplicate attachment on collision probability (frequency of that exact amount on that account) rather than dollar magnitude.
   - Verify the per-class cardinality invariant after folding; any violation emits one class-level `alert` rather than per-row cards.

2. **Tier 2 — Cross-table evidence packets (per cluster, before any LLM).**
   - Build one evidence packet per unresolved cluster from Postgres before placing any model call:
     - Opposite-account transfer leg (exact amount, opposite sign, own household account, within posting window).
     - Card-payment pair (checking outflow matching credit-card inflow).
     - Same-merchant refund pair (inflow no larger than a prior purchase at the same merchant within 120 days).
     - `Email` and `SourceOrderObservation` matches (receipts, refund notices, payout emails, flight confirmations).
     - Recurring-series precedent and active `StandingRule`s.
   - Verified cross-table pairs book directly at `proofTier = "proven"` with zero LLM spend.

3. **Tier 3 — Fast-tier AI over cluster packets.**
   - Run the existing cached fast-tier funnel (`triage-statement-kind`, `triage-p2p-counterparty`, `triage-duplicate-judge`) enriched with the Tier 2 evidence packet and cluster summary. Cited record ids are verified in code before applying at `proofTier = "inferred"`.

4. **Tier 4 — Strong-tier cluster investigator.**
   - Escalate only clusters Tiers 1–3 could not prove or infer cleanly.
   - Uses Cubby's `quality` / `standard` chat tier with bounded read-only investigation over transactions, emails, orders, and calendar, capped at **`$15` per backfill run** and **`$2/day` routine**.
   - Auto-activates induced `StandingRule`s (`status = "active"`, `source = "ai"`) across `finance`, `email`, and `purchase` so future rows settle deterministically at Tier 2.
   - Emits a structured `MissingFact` only when the required fact genuinely does not exist in Cubby.

5. **Tier 5 — Book best guess (`assumed`).**
   - Remaining unexplained statement rows book immediately at `proofTier = "assumed"` (using the safest kind from direction and account type, never creating person Vendors on payment apps).
   - Reversible, immaterial purchase/email ties pick the best deterministic/inferred candidate at `proofTier = "inferred"` or `"assumed"` and never block on `NeedsYouQuestion`.

## Data Model & Contract Changes

- **`FinancialTransaction` (`packages/schemas/src/entity-definitions/14-financialTransaction.entity.ts` & `financial-transaction-fields.ts`):**
  - Add stored enum column `proofTier` (`member_pinned | proven | inferred | assumed`, default `"proven"`, CHECK constraint).
  - Add filter control, status badge metadata (`member_pinned` and `proven` quiet; `inferred` subtle; `assumed` warning), and an `Assumed` saved view.
- **`NeedsYouQuestion` (`apps/web/src/server/db/tables/needs-you.ts` & `packages/schemas/src/needs-you.ts`):**
  - Add `urgency` (`"alert" | "missing_fact"`, default `"missing_fact"`, CHECK constraint, partial open index by `(urgency, createdAt)`).
  - Add `"world_anomaly"` to `NeedsYouQuestionKind` and `"acknowledge_alert"` / `"upload_evidence"` to `NeedsYouQuestionAction.kind`.
  - Add optional `urgency`, `missingFact`, and `anomaly` fields to `NeedsYouQuestionWire`, plus `alertCount` and `missingFactCount` on `NeedsYouListResponse`.
  - `countOpenNeedsYouQuestions` returns `alertCount` as primary `count` (plus `missingFactCount` and `totalCount`), driving shell and Today badges strictly from alerts.
- **Drain contract (`source-transaction-record.contract.ts`, `drain-statement-history.ts`):**
  - Raise default AI drain cap to `$15` (`15_000_000` micros), support `investigate: boolean` (strong-tier cluster investigator pass), and expose `proofTierCounts`, `alertsOpened`, and `missingFactsOpened` in drain progress.

## Disjoint Implementation Slices

### Phase A (Backend — 4 disjoint workers on `claude-opus-5-5`)

- **Slice A1 (Schema, Migration, NeedsYou & StandingRules):**
  - `packages/schemas/src/financial-transaction-fields.ts`
  - `packages/schemas/src/entity-definitions/14-financialTransaction.entity.ts`
  - `packages/schemas/src/needs-you.ts`
  - `packages/schemas/src/standing-rule.ts`
  - `apps/web/src/server/db/tables/needs-you.ts`
  - `apps/web/src/server/db/migrations/*` (new Drizzle migration + journal)
  - `apps/web/src/server/domains/needs-you/**`
  - `apps/web/src/server/domains/standing-rules/**`
  - `apps/web/src/server/domains/work/service/work-status.ts`
- **Slice A2 (Tier 1 Fungible Matching, Source Authority, World Anomalies & Transfers):**
  - `apps/web/src/server/domains/financial-transaction/policy/fungible-dedup.ts` (+ unit test)
  - `apps/web/src/server/domains/financial-transaction/policy/world-anomalies.ts` (+ unit test)
  - `apps/web/src/server/domains/financial-transaction/policy/bipartite-dedup.ts`
  - `apps/web/src/server/domains/ledger-transfer/repo/match-transfer-pair.ts` (+ unit test)
- **Slice A3 (Tier 2 Evidence Packets, Tier 3 Enriched Funnel & Tier 4 Cluster Investigator):**
  - `apps/web/src/server/domains/financial-transaction/repo/evidence-packet.ts` (+ unit test)
  - `apps/web/src/server/ai/policy/triage-features.ts`
  - `apps/web/src/server/ai/triage-funnel.ts` (+ unit test)
  - `apps/web/src/server/ai/cluster-investigator.ts` (+ unit test)
- **Slice A4 (Unify Bank, Purchase, Email Emitters & Autonomous Drain):**
  - `apps/web/src/server/domains/financial-transaction/repo/reconcile-bank-transaction.ts` (+ unit test)
  - `apps/web/src/server/domains/transaction-import/repo/statement-history.ts`
  - `apps/web/src/server/domains/transaction-import/service/drain-statement-history.ts` (+ unit test)
  - `apps/web/src/server/domains/purchase-money/repo/reconcile-purchase-order.ts` (+ unit test)
  - `apps/web/src/server/domains/email/repo/reconcile-email.ts` (+ unit test)
  - `apps/web/src/contracts/source-transaction-record.contract.ts`

### Phase B (After `pnpm generate` — 2 disjoint UI workers on `claude-opus-5-5`)

- **Slice B1 (Web UI):**
  - `apps/web/src/entity/machinery/needs-you*.tsx` and `needs-you-triage.ts`
  - `apps/web/src/features/activity/work-page.tsx`
  - `apps/web/src/features/finance/finance-triage.tsx`
  - `apps/web/src/features/finance/finance-anomalies.tsx`
  - `apps/web/src/features/finance/list-columns.tsx`
  - `apps/web/src/features/work-queue/triage-rules.tsx`
- **Slice B2 (Apple SwiftUI & CubbyKit):**
  - `apps/apple/CubbyKit/Sources/CubbyKit/Today/TodayNeedsYou.swift`
  - `apps/apple/CubbyKit/Sources/CubbyKit/Today/StandingRulesClient.swift`
  - `apps/apple/App/Shared/Today/NeedsYouClusterTriageSheet.swift`
  - `apps/apple/App/Shared/Today/TodayNeedsYouSection.swift`
  - `apps/apple/App/Shared/Today/TodayNeedsYouModel.swift`
  - `apps/apple/App/Shared/Activity/ActivityView.swift`
  - `apps/apple/App/Shared/Today/StandingRulesView.swift`

## Verification & Live Re-Drain Plan

1. Run `pnpm generate`, `pnpm exec oxlint .`, `pnpm --dir apps/web run typecheck:app`, `pnpm exec oxfmt --check`, targeted `vitest` (`unit`, `ui`, `mcp-contract`), and `pnpm apple check lint` + CubbyKit tests.
2. Merge PR to `main`, verify live Cloudflare deploy and zero new Sentry errors, and trigger Apple TestFlight on `main`.
3. Run dry-run investigator cost preview against production (confirming well under the `$15` cap).
4. Execute live autonomous re-drain across the existing ~1,045 open heads and 1,060 open cards (single active money writer at a time), verifying:
   - Open unbooked ready statement heads drop from `1,045` -> `0`.
   - Zero mutations to pre-existing `member_pinned` or `proven` Expenses; exact penny accounting of every new booking.
   - Zero person Vendors created.
   - Open `NeedsYouQuestion` cards drop from `1,060` -> only genuine `alert` items + material `missing_fact` items.
   - Total AI spend stays under `$15` and Sentry stays clean.
