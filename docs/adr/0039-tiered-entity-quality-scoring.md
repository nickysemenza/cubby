# ADR 0039: Tiered record quality scoring with unpadded defect gates

Status: Accepted December 21, 2026; amended January 1, 2027 (Checklists 100/100 overhaul). Extends the record completeness amendment in [ADR 0025](0025-radical-simplification-of-background-work.md#amendment--record-completeness).

## Decision

Every declared quality check has an integer weight (`0–3`) derived from its kind and **Quality tier**:

- **Essential (`3`)**: core record identity or structure. While any essential check is an open gap, the record's numeric score is halved (`round(50 × earnedWeight / totalWeight)`), guaranteeing the `low` band (`< 60`) while preserving ranking among incomplete records.
- **Core (`2`, default)**: important completeness facts.
- **Polish (`1`)**: secondary metadata or visual media on visual entities.
- **Defect gate (`0`)**: `kind: "defect"` checks and schema invariants. On ordinary records, passing a defect check never pads `earnedWeight` or `totalWeight`; an open defect forces `status = "defect"`, `band = "defect"`, and caps any numeric score at `99`.

### When a score is 100 (and when it is blank)

`score === 100` iff `status === "complete"` across every entity type:

- **Ordinary records**: every applicable weighted check passes, with zero open problems and zero active waivers. Any active terminal waiver (`complete_with_exceptions`) caps the score at `99` (a record with only waived checks remains blank, `"all_exempt"`). Unscored non-defect diagnostics are retired so a record never displays `100/100 · Needs data`.
- **System types with only problem checks** (`device`, `deviceInstall`, `imageJob`, `transactionImport`, `sourceTransactionRecord`, `ledgerParty`, `spendingCategory`, `artist`): every declared check has weight `0`. These types score **`100`** (`status = "complete"`) when at least one applicable check passes with zero open problems and zero active waivers. They remain **blank (`null`)** when no check applies (`nothing_to_check`), while waiting to finish (`waiting`), while any problem is open (`failed`, `status = "defect"`), or while covered only by exemptions (`all_exempt`).
- **Image jobs (`imageJob`)**: waiting, queued, or leased jobs (`pending`, `waiting_for_device`, `leased`) have no failure yet and must not claim `100` before finishing. Their checks apply only once finished (`ready`, `skipped`, `failed`) and not superseded, so unfinished jobs stay blank (`waiting`) and finished clean jobs (`ready` or explained `skipped`) score `100`.
- **Runs (`run`)**: a Run scores **`100`** only when Cubby verified its saved result against the live records it should have changed (`run_target_outcomes === "pass"`, covering `mail_import`, `file_import`, `purchase_repair`, `purchase_validation`, `product_enrichment`, and `photo_inventory`), with zero open problems and zero active waivers. A saved target alone does not prove success: each check compares the saved target against live database rows. Failed, stuck, cancelled, waiting, running, needs-review, finished-but-unchecked, and legacy Runs without saved target receipts all stay **blank (`null`)** — old Runs are never guessed. Scheduled waits, source pauses, and quiet hours are not treated as stalls.
- **USDA foods (`usdaFood`)**: scored on release found, food revision found, and nutrient basis known (declared in the entity manifest alongside the retired noise checks).

### Explicit blank-score reasons and parity invariants

- **Explicit blank-score reason.** Whenever `score === null`, `DataQuality.blankReason` and `qualityBreakdown.blankReason` emit the exact machine reason (`not_checked`, `failed`, `waiting`, `nothing_to_check`, or `all_exempt`) so Web, iPhone, Work, lists, Pi, and MCP all read the same result.
- **Scores stay local.** Linked records' scores never roll up recursively into a parent's score. When a parent is genuinely unusable without a child fact (such as an unitemized order's whole-order expense line or a recipe's ingredient cost coverage), a targeted single-hop check owns the gap and its refresh trigger.
- **One rule everywhere.** TypeScript (`packages/schemas/src/data-quality-score.ts`, `packages/schemas/src/data-quality.ts`), PostgreSQL (`stored-sql.ts`, `sql.ts`), Retailer Capture / Chrome (`purchase-state.ts`), System Quality (`cohorts.ts`), and Apple read the same generated `dataCheckWeight` map, `qualityScoringOptionsFor`, and server-computed breakdown fields (`earnedWeight`, `totalWeight`, `halved`, `blankReason`, `scoreAfterExemption`).
- **A check is data, not a function.** Each rule in `data-quality/repo/checks/` states when it applies and when it passes as conditions over the loaded record (`rules.ts`). The evaluator runs that object and System Quality → Rubric prints it, so the page cannot describe a rule Cubby does not apply. Logic no fact comparison can state carries its own label.

## Considered Options

- **Keeping system types permanently unscored (`not_assessed`).** Superseded in the January 2027 Checklists overhaul: every record page now shows a score or an explicit blank reason, and clean system records (devices, app installs, finished image jobs, verified runs, imports, source records, members, spending categories, artists) deserve `100/100` while broken, waiting, or unchecked records stay blank with a clear reason.
- **Equal weights across all checks (original rule).** Rejected because passing defect checks and required invariants padded denominators (for example, five passing defect checks plus date/expense invariants gave every purchase a ~7/8 floor so unitemized orders still scored ~82 `partial`), and missing polish carried the same penalty as missing settlement or items.
- **3-tier weights without essential halving.** Rejected because on entities with 5–10 applicable checks, missing a single weight-3 check still scored 75–85 (`partial`) instead of landing in `low (< 60)`.
- **Hard cap (e.g. cap at 55) instead of halving.** Rejected because clamping every record with an open essential check to one ceiling destroys sort order between a record missing only one essential check and one missing everything.
- **Recursive linked-record score rollup.** Rejected because it hides which record to fix, double-counts one gap across many parents, and triggers cascading `QualitySnapshot` republish storms across Cloudflare Worker queue budgets.

## Consequences

- Formula, tier, unpadding, problem-only 100, and waiver-cap changes take effect immediately on read from existing `QualitySnapshot.checks` JSONB without republishing snapshots for unchanged check sets.
- Check logic changes that alter published `QualitySnapshot.checks` bump each changed entity's `rulesVersion` (`run` → v3, `imageJob` → v4, `shipment` → v8; and each entity whose retired/added checks land in the manifest update) so stale snapshots are phased out under bounded background recalculation without flooding the queue.
- Removing `*_display_image` from abstract/financial entities and promoting it to `polish` on visual entities eliminates the `100/100 · Needs data` contradiction.
- Retiring the dead `QualitySnapshotCohort` table happens in two deploys: remove all readers and UI first, then drop the table in a follow-up migration.
