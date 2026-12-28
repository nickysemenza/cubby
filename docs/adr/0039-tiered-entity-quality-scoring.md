# ADR 0039: Tiered record quality scoring with unpadded defect gates

Status: Accepted December 21, 2026. Extends the record completeness amendment in [ADR 0025](0025-radical-simplification-of-background-work.md#amendment--record-completeness).

## Decision

Every declared quality check has an integer weight (`0–3`) derived from its kind and **Quality tier**:

- **Essential (`3`)**: core record identity or structure. While any essential check is an open gap, the record's numeric score is halved (`round(50 × earnedWeight / totalWeight)`), guaranteeing the `low` band (`< 60`) while preserving ranking among incomplete records.
- **Core (`2`, default)**: important completeness facts.
- **Polish (`1`)**: secondary metadata or visual media on visual entities.
- **Defect gate (`0`)**: `kind: "defect"` checks and schema invariants. Passing a defect check never pads `earnedWeight` or `totalWeight`; an open defect forces `status = "defect"`, `band = "defect"`, and caps any numeric score at `99`.

Additional invariants:

- **`score === 100` iff `status === "complete"`.** Unscored non-defect diagnostics are retired so a record never displays `100/100 · Needs data`. Any active terminal waiver (`complete_with_exceptions`) caps the score at `99` (a record with only waived checks remains scoreless, "All exempt").
- **System and audit entities are defect-gated only.** Entities whose checks are purely operational invariants (`run`, `sourceTransactionRecord`, `imageJob`, `transactionImport`, `device`, `deviceInstall`, `ledgerParty`, `spendingCategory`) carry weight-0 defect checks so clean rows read as `not_assessed` instead of inflating completeness averages at `100`.
- **Scores stay local.** Linked records' scores never roll up recursively into a parent's score. When a parent is genuinely unusable without a child fact (such as an unitemized order's whole-order expense line or a recipe's ingredient cost coverage), a targeted single-hop check owns the gap and its refresh trigger.
- **One rule everywhere.** TypeScript (`packages/schemas/src/data-quality-score.ts`), PostgreSQL (`stored-sql.ts`), Retailer Capture / Chrome (`purchase-state.ts`), System Quality (`cohorts.ts`), and Apple read the same generated `dataCheckWeight` map and server-computed breakdown fields (`earnedWeight`, `totalWeight`, `halved`, `scoreAfterExemption`).
- **A check is data, not a function.** Each rule in `data-quality/repo/checks/` states when it applies and when it passes as conditions over the loaded record (`rules.ts`). The evaluator runs that object and System Quality → Rubric prints it, so the page cannot describe a rule Cubby does not apply. Logic no fact comparison can state carries its own label.

## Considered Options

- **Equal weights across all checks (previous rule).** Rejected because passing defect checks and required invariants padded denominators (for example, five passing defect checks plus date/expense invariants gave every purchase a ~7/8 floor so unitemized orders still scored ~82 `partial`), and missing polish carried the same penalty as missing settlement or items.
- **3-tier weights without essential halving.** Rejected because on entities with 5–10 applicable checks, missing a single weight-3 check still scored 75–85 (`partial`) instead of landing in `low (< 60)`.
- **Hard cap (e.g. cap at 55) instead of halving.** Rejected because clamping every record with an open essential check to one ceiling destroys sort order between a record missing only one essential check and one missing everything.
- **Recursive linked-record score rollup.** Rejected because it hides which record to fix, double-counts one gap across many parents, and triggers cascading `QualitySnapshot` republish storms across Cloudflare Worker queue budgets.

## Consequences

- Formula, tier, unpadding, and waiver-cap changes take effect immediately on read from existing `QualitySnapshot.checks` JSONB without republishing snapshots.
- Removing `*_display_image` from abstract/financial entities and promoting it to `polish` on visual entities eliminates the `100/100 · Needs data` contradiction.
- Retiring the dead `QualitySnapshotCohort` table happens in two deploys: remove all readers and UI first, then drop the table in a follow-up migration.
