# Autonomous Triage, Proof Tiers, and Missing Facts

## Goal

Eliminate artificial human review across Cubby while keeping totals accurate and surfacing only real-world anomalies and material missing facts.

After deterministic and fast-tier triage shrank the statement backlog, an audit of the remaining open cards showed almost none were genuine missing data:

- Roughly half were symmetric duplicate choices (identical same-day transit or repeat charges where every candidate is indistinguishable, even to a human).
- Dozens were confident duplicate attaches blocked by a dollar cap, although attaching books no new spending.
- Most of the rest were single-line bank strings that later evidence (a matched transfer leg, an order) settles on its own.
- Only a small slice lacked an external fact (a blank paper check, a memo-less person-to-person transfer).

The design books every row at its best hypothesis, stamps how firmly it is known, and lets later evidence firm it up. It adds no investigator, no evidence-packet loader and no extra write-path SQL.

## Core Policy

1. **Book always, with proof tiers.** Every statement row books immediately, stamped with `FinancialTransaction.proofTier`:
   - `member_pinned` (rank 4): a household member set or confirmed it.
   - `proven` (rank 3): deterministic identity, issuer-native authority, or downstream proof (a linked transfer leg or an order-backed Purchase allocation).
   - `inferred` (rank 2): an active `StandingRule` or a confident fast-tier AI answer.
   - `assumed` (rank 1): the safest best guess when nothing else settles the row.
   - `assumed` bookings stay in default spending totals with a quiet badge and filter, so totals never under-count.
2. **Self-correcting source authority.** A strictly more authoritative source attaching to an automated booking replaces its merchant, descriptor and category (`canSupersedeAutomatedBooking`). Source order: issuer-native exports (`apple-card`, bank CSV or PDF) above live aggregator sync (`monarch` MCP) above historical aggregator CSVs. Automation never changes a `member_pinned` booking.
3. **No proof-tier laundering.** Merchant history votes only from `member_pinned` or `proven` bookings, so a guess never promotes itself into evidence.
4. **Two-band `NeedsYouQuestion` contract.** `urgency: "alert" | "missing_fact"` (default `"missing_fact"`). Badges count only open alerts; missing facts stay quiet and optional. Neither band re-triggers purchase reconciliation.

## Resolution Ladder

The bank reconciler (`reconcile-bank-transaction`) settles each row with the first step that applies:

1. **Deterministic rules.** Member decisions, exact copies and re-exports, active `StandingRule`s, and category kinds.
2. **Fungible duplicate pairing.** Rows in one equivalence class (account, signed amount, normalized merchant) pair across snapshots by closest date with an id tie-break, and attach with no model call. Duplicate attaches have no dollar cap: `isDuplicateAttachAllowed` gates them on how often that exact amount recurs on the account. `match-transfer-pair` pairs symmetric equal-amount transfer legs the same way.
3. **Fast-tier cached AI.** One funnel (`triage-statement-kind`, `triage-p2p-counterparty`, `triage-duplicate-judge`) asks one canonical question per distinct row shape. Every answer is stored as an `Answer`, so a re-drain pays nothing for questions it has already asked. Confident answers book at `inferred`; in book-always mode no dollar cap applies.
4. **Book the best guess (`assumed`).** `assumedFallbackKind` picks the safest kind:
   - A loan movement or payment-app row books as `other`, so it is never spending and never creates a person Vendor.
   - An outflow on a spending account (card, bank, stored value, cash) books as `purchase`.
   - A card inflow books as `refund` only after a proven purchase at that merchant.
   - Everything else books as `other`.
   - An ambiguous duplicate under book-always never collapses two rows from the same source. It attaches only to a cross-source fungible twin, and otherwise books as a new `assumed` charge.

## Downstream Proof Upgrades

Later evidence firms bookings up where it already lands, with no extra query on the write path:

- **Transfer pairing.** When `match-transfer-pair` links two legs into a `LedgerTransfer`, any leg at `inferred` or `assumed` becomes `proven`.
- **Purchase matching.** When `reconcile-purchase-order` allocates a bank charge to an order-backed Purchase (an order id or an order observation), an `inferred` or `assumed` charge becomes `proven`.
- Neither upgrade touches a `member_pinned` or already `proven` row.

## Write-Time Signals

An `assumed` booking reads its signal from the row alone, with no extra query, and raises at most one card:

| Amount                 | Card                                                                                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$500` and up          | One `world_anomaly` alert (`large_assumed_charge`) with Acknowledge and Dismiss.                                                                         |
| `$250` to under `$500` | One quiet `missing_fact` card naming the fact, the searches tried, `supplier: "member"`, and a payment-app export hint when the row is on a payment app. |
| Under `$250`           | None; the row books silently.                                                                                                                            |

The email reconciler uses the same `$250` missing-fact threshold.

## Autonomous Drain

`sourceTransactionRecord.drainHistory` pages through open statement history in two phases per page:

1. **Outside the money lock.** When AI is on and budget remains, plan the page's model questions through the reconciler's read-only inspection and answer them from the cache or the fast tier.
2. **Under the money lock.** Snapshot the guarded Expense ledger, accept the page with standing rules, book-always and the warmed judge, and on the last page close stale statement cards and sweep legacy `duplicate:transfer:*`, `duplicate:tx-purchase:*` and `duplicate:order-purchase:*` cards. Then snapshot again. A change to any pre-existing `member_pinned` or `proven` Expense rolls the page back and stops the drain for review.

Defaults: AI spend capped at `$2` per run, `bookAlways: true`. A book-always drain whose budget is spent keeps going on rules, fungible pairing, cached answers and the `assumed` fallback instead of stopping. Progress reports bookings by proof tier, alerts and missing facts opened, AI spend, and the Expense delta.

## Data Model and Contract

- `FinancialTransaction.proofTier` (`member_pinned | proven | inferred | assumed`, default `proven`), with a filter, a badge, and an `Assumed` saved view.
- `NeedsYouQuestion.urgency` (`alert | missing_fact`), the `world_anomaly` kind, the `acknowledge_alert` and `upload_evidence` actions, and the optional `missingFact` and `anomaly` metadata. `NeedsYouListResponse` carries `alertCount` and `missingFactCount`.
- `drainHistory` takes `bookAlways` (default `true`) and `maxCostMicros` (default `$2`, at most `$20`).

## Verification

1. Run `pnpm generate`, `pnpm check`, targeted `vitest` projects, and `pnpm apple check lint` for the Apple surfaces.
2. Preview the drain's AI cost before any paid call, and confirm it is well under the `$2` cap.
3. Re-drain open history with one money writer at a time, and verify:
   - Open, unbooked, ready statement heads reach zero.
   - No pre-existing `member_pinned` or `proven` Expense changes.
   - No person Vendor is created.
   - The open cards left are genuine alerts and material missing facts.
