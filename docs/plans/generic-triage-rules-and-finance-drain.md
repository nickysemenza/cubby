# Generic Triage Rules, AI Funnel, and Finance Backfill Drain

Locked design from the 4-round interactive interview (Q1–Q17). Consolidates all backend primitives, 3 server bug fixes, AI-assisted classification/dedup, first-class P2P stored-value handling, and Web + Apple SwiftUI triage/rules UI into **one PR** with zero file overlap on the email/shipment tracking PR (`Email` / `Shipment` / `EntityReport`), followed by live deploy, TestFlight trigger, and the live finance backfill drain.

## Principles and Boundaries

- **Zero bespoke queue or job tables.** Build directly on Cubby's existing `NeedsYouQuestion`, `Answer` (AI response cache), `runFeature`, and `backgroundQueue` + `Run`.
- **Cross-domain by construction.** One `StandingRule` primitive and one `ai/triage-funnel` serve Finance today and expose clean typed hook points for Email noise pruning, Package tracking, and Purchase categorization without adding a second rule system.
- **Zero overlap with Email/Shipment / PR 2 Operator Inspector.** Do not edit `EntityReport`, `ReportSlotView.swift`, or email/shipment files. Document the `StandingRule` and `NeedsYouQuestion` hook points for `<entity>.operator` to adopt once PR 2 lands.
- **Safety guardrails on AI auto-apply.** Fast/cheap model tier via `runFeature` + `Answer` cache; `$2` hard spend ceiling for the historical finance drain with a dry-run cost estimate before firing. Auto-apply only high-confidence results under `< $1,000` for spending/P2P outflows and `< $5,000` for non-spending (`account_transfer`, `credit_card_payment`, `income`, `interest`, `adjustment`, `other`); hold anything above those caps or low-confidence as a `NeedsYouQuestion` with the AI recommendation for 1-click approval. AI never deletes accepted money.
- **Mechanical implementation.** Use `model:claudeAgent/claude-opus-5-5` (`effort: high`, `fastMode: false`) across disjoint file slices.

## Architecture

### 1. Generic `StandingRule` Primitive

- **Storage (`apps/web/src/server/db/tables/standing-rules.ts` + Drizzle migration):**
  - `StandingRule` table: `id`, `shortcode` (`RUL-...`), `domain` (`"finance" | "email" | "purchase"`), `status` (`"proposed" | "active" | "disabled"`), `source` (`"member" | "ai"`), `priority`, `label`, `match` (typed JSON discriminated by `domain`), `outcome` (typed JSON discriminated by `domain`), `confidence`, `hitCount`, `lastMatchedAt`, `createdAt`, `updatedAt`, `deletedAt`.
  - Finance `match`: `{ accountId?, accountKind?, source?, direction: "inflow" | "outflow" | "either", field: "descriptor" | "merchant" | "category", patternKind: "exact" | "contains" | "regex", pattern: string }`.
  - Finance `outcome`: `{ kind?: FinancialTransactionKind, disposition?: "ignored", dispositionReason?: SourceTransactionRecordDispositionReason, spendingCategoryId?: string }`.
  - Email / Purchase union branches declared in `@cubby/schemas` so email tracking and future domains plug straight in without a schema rewrite.
- **Evaluation order in `reconcileBankTransaction`:** explicit member `kind` Decision -> `movementClass` (`loan_payment`, `escrow_*`) -> active `StandingRule` (highest priority / most specific match; bumps `hitCount`/`lastMatchedAt`) -> `CATEGORY_RULES` -> cached AI triage funnel.
- **Operations & MCP:** CRUD (`list`, `create`, `update`, `delete`, `approve` proposed rule) + `preview_clusters` (groups open held rows by `(account, normalizedDescriptor, direction)` and shows match counts before activating a rule).

### 2. Upgraded `NeedsYouQuestion` (1 Card per Record + Cluster Bulk-Resolve + Save-as-Rule)

- **Schema (`apps/web/src/server/db/tables/needs-you.ts` + Drizzle migration):**
  - Add `"triage_decision"` to `needsYouQuestionKind` and `"classify_kind"` / `"approve_rule"` to `NeedsYouQuestionAction.kind`.
  - Refactor `duplicate_or_conflict` in place: **one `NeedsYouQuestion` per open `primaryEntityId`** (keyed by `dedupeKey: duplicate:bank:<recordId>`), carrying all candidate actions on one card (`merge_same` per candidate + `keep_distinct`) plus optional `aiSuggestion: { actionId, confidence, rationale, proposedRule? }` in `metadata`. Relax `NeedsYouQuestion_secondary_pair_check` so multi-candidate cards store their full candidate list cleanly.
  - Migration consolidates existing `2,696` open per-pair `NeedsYouQuestion` rows into 1-per-record cards with stable `clusterKey` (`<account>:<normalizedMerchant>:<direction>`).
- **Bulk resolution & Save-as-Rule:**
  - `answerNeedsYouCluster` mutation + MCP tool applies one chosen action across all open questions in a `clusterKey` (or selected IDs) under `withMoneyLock`, with an optional `saveAsStandingRule: true` flag that creates/activates the matching `StandingRule` in the same transaction.
  - Auto-dismiss open `NeedsYouQuestion`s whenever their `primaryEntityId` or event is accepted, attached, ignored, or retired.

### 3. Shared AI Triage Funnel (`apps/web/src/server/ai/triage-funnel.ts`)

- Generic helper built on existing `runFeature`, `Answer` cache, and `funding-sources`:
  - Deduplicates input items by canonical feature key before calling the model (collapsing ~1,530 sign-only rows, ~1,294 P2P rows, and ~500 ambiguous duplicates into ~800–1,200 cached prompts).
  - Supports `dryRun: true` returning exact unique-key count, cache-hit count, and estimated dollar cost before any paid call fires.
  - Enforces per-run `maxCostMicros` ceiling (`$2` default for historical drain) and confidence + dollar auto-apply gates (`< $1,000` spending/P2P outflows, `< $5,000` non-spending).
  - Three finance features wired through this funnel:
    1. **Statement Kind Classifier** (reusing `statementTransactionKindPrompt`, returning `{ kind, confidence, rationale, suggestedRulePattern }`).
    2. **P2P Counterparty Classifier** (classifying Venmo/Apple Cash/PayPal rows into `{ counterparty: "own_account" | "member" | "person" | "business", personName?, memo?, confidence }`).
    3. **Duplicate Pair Judge** (comparing one open observation against candidate `FinancialTransaction`s, returning `{ verdict: "attach" | "distinct" | "uncertain", targetTransactionId?, confidence, rationale }`; never deletes money).

### 4. First-Class P2P & Stored-Value (`household-ledger.md` Model)

- Applies to `stored_value` accounts (`Venmo`, `Apple Cash`, `PayPal`, `Splitwise`) and P2P rails:
  - **Pass-through suppression:** if a stored-value row mirrors a linked bank/card transaction within ±3 days on exact amount with a matching payment-app descriptor, mark `ignored` (`duplicate_of_other_source`) instead of double-booking.
  - **Own-account cashout/topup:** classify as `account_transfer` (eligible for transfer-pair linking).
  - **Member-to-member repayment:** classify as `account_transfer` / `LedgerTransfer` candidate.
  - **Person-to-person inflow (`< $5,000` high-confidence):** classify as `income` and auto-book `reimbursement` Credit onto a matched household Purchase (14d before to 2d after when unambiguous) or that year's payment-app settle-up Purchase (Vendor = `"Venmo"` / `"Apple Cash"` / `"PayPal"`, `orderEvidence: "not_expected"`).
  - **Person-to-person outflow (`< $1,000` high-confidence):** classify as `purchase` and book onto the payment-app Vendor with `<person> — <memo>` in the Expense `name` — **never creating a person as a Vendor**.
  - **Business merchant on payment app:** normal business Vendor `purchase`.
  - Rows `>= $1,000` (e.g. Venmo rent) or low-confidence emit a `triage_decision` `NeedsYouQuestion` with the AI recommendation.

### 5. Deterministic Dedup & 3 Server Bug Fixes + Background Drain

- **Deterministic dedup upgrades (`reconcile-bank-transaction.ts`):**
  - Auto-ignore `$0.00` rows (`disposition: "ignored"`, `dispositionReason: "not_a_purchase"`, `dispositionNote: "Zero-amount statement entry."`) instead of leaving them `open` forever.
  - Normalize raw-vs-cleaned descriptors via existing `parseBankDescriptor` (stripping `APLPAY`, phone numbers, trailing city/state, processor prefixes) inside `matchesCopyDateAndDescriptor` / `matchesExactTwin` so Apple Card raw descriptors match Monarch/Copilot cleaned names (~170 rows).
  - Add **n-to-n bipartite count matching** for identical-account, identical-day, identical-amount multi-source exports (e.g. 2 Monarch `$2.90` MTA taps + 2 Copilot `$2.90` MTA taps on the same day pair 1:1 instead of generating 4 duplicate questions).
- **3 server bug fixes:**
  - `converge` HTTP 503 (`apps/web/src/server/domains/purchase-money/repo/financial-convergence.ts`): remove the full-table `SELECT * FROM "SourceOrderObservation"` scan; scope `settleOrderEvidence` strictly to observations matching the target transaction's amount/date window (or rely directly on `reconcilePurchaseOrder` for `kind: "transaction"`).
  - Loan escrow booking (`apps/web/src/server/domains/purchase-money/repo/financial-booking.ts`): recognize proven `escrow_disbursement` transactions on a household loan account in `loanBookingSupported` so `book_transaction` and `reconcilePurchaseOrder` book property-tax escrow spending cleanly.
  - `CUBBY-37Y` (`apps/web/src/server/machinery/cron-gate/durable-object-impl.ts:330,340`): replace SQLite `key LIKE ?` prefix queries with indexed range predicates (`key >= ? AND key < ?`) to eliminate `LIKE or GLOB pattern too complex`.
- **Persisted `accountId` + Self-Paging Background Drain:**
  - Persist resolved `accountId` onto `SourceTransactionRecord` during intake and whenever `FinancialAccount.sourceAliases` updates (plus a one-time idempotent backfill on existing open rows), unlocking SQL `o."accountId" = $accountId` pushdown in `statement-history.ts`.
  - Add a self-paging `drain_statement_history` job on existing `backgroundQueue` + `Run` (processes 100-head pages sequentially under `withMoneyLock`, invokes `StandingRule` + optional AI triage funnel, records per-page `SUM(Expense.costMinor)` delta and counters on the `Run`, and stops cleanly on any unexpected pre-existing Expense mutation or budget cap).

### 6. Full-Stack Web + Apple SwiftUI Triage & Rules UI

- **Web (`/finance` Triage & Rules):**
  - Grouped `NeedsYou` cluster view (1 card per record, grouped by `clusterKey`, AI suggestion badge + rationale, 1-click bulk-approve cluster, optional "Save as Standing Rule" toggle).
  - `StandingRules` management tab (filter by `domain` / `status`, approve AI-proposed rules, edit/disable rules, hit-count badges, "Preview matching open rows").
  - "Drain Safe History" trigger + live `Run` progress card (shows accepted, attached, held, AI spend, and ledger delta).
- **Apple SwiftUI (`apps/apple` iOS + macOS):**
  - Parity `NeedsYou` cluster triage sheet/view (1 card per record with AI suggestion + bulk cluster approve + Save-as-Rule toggle) and `StandingRules` list/approval view consuming the generated OpenAPI/Swift client.
  - Verify with `pnpm apple check lint`, CI host tests + simulator build, and trigger TestFlight on `main` after merge.

## Live Verification & Finance Backfill Drain (Post-Merge)

1. Verify Cloudflare deploy + Drizzle migration + Sentry (`0` new errors) + trigger TestFlight on `main`.
2. Add the missing credit-card symbol alias on the primary card account; verify the 28 Mint `"Cash"` rows against Apple Card exports before attaching/ignoring.
3. Run dry-run AI cost estimate (`< $2` cap); confirm expected spend and trigger the self-paging background drain across remaining open heads (`~4,000 -> ~0` non-member-held rows).
4. Book the two unbooked property-tax loan escrow disbursements, refresh pending credit-card transactions, and resolve the duplicate utility expense and credit-card airline credit spot-checks.
5. Verify final `SUM(Expense.costMinor)` invariant, `NeedsYou` open count, Sentry (`CUBBY-37Y` resolved), and close the backfill issue (or post final aggregate-only summary if any genuine member holds remain).

## Hook Points for Email Tracking / Universal Operator Inspector

- `StandingRule` (`domain: "email"`, `domain: "purchase"`): email noise-pruning rules and carrier/vendor overrides can read/write `StandingRule` directly with zero new schema.
- `<entity>.operator` (`EntityReport` + `ReportSlotView.swift`): can surface matched `StandingRule` shortcode (`RUL-...`), AI `Answer` rationale/cost, and linked `NeedsYouQuestion` cluster straight from the shared tables once PR 2 of the email/shipment stack lands.
