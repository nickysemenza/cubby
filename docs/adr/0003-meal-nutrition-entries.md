# ADR 0003: Unified meal intake timing, explicit intent, and per-portion overrides

Status: Accepted (supersedes the date-only intake derivation and legacy `confirmedAt`-only checks while preserving historical facts and unknown-vs-zero semantics)

Meal nutrition totals belong to the person and target Meal. Every nutrition, preparation, and intake read evaluates all direct food entries (`MealFoodEntry`) and recipe portions (`MealRecipePortion`, including leftovers served at another Meal) through one pure household-timezone resolver against a single `asOf` instant per request. Adding a Recipe without assigning an amount to a person contributes no intake.

## Household timezone and target mealtime

Calendar days and canonical meal times resolve in the household timezone (`America/Los_Angeles`, via `householdLocalDate` / `householdDateTime` in TypeScript and `HouseholdDay` in CubbyKit). Each Meal's target household mealtime comes from its `(date, mealType)` via `MEAL_TYPE_START_MINUTES` (`breakfast` 09:00, `brunch` 11:00, `lunch` 12:00, `snack` 15:00, `dinner` 19:00, `dessert` 20:00). Unslotted meals (`mealType === null`) default to dinner time (`19:00` household local time).

## Explicit intake intent, state resolution, and transitions

Both `MealFoodEntry` and `MealRecipePortion` store a nullable `intakeIntent` (`"logged" | "planned" | "skipped" | null`) and `intakeUpdatedAt`. `MealRecipePortion.confirmedAt` remains populated for legacy compatibility and consumed-at history when a portion is explicitly logged. The intake resolver uses it only when intent is missing.

At a single `asOf` instant (with `today = householdLocalDate(asOf)`):

- `intakeIntent = "logged"` resolves to effective state `"logged"` (`source: "explicit"`). It counts immediately in both actual totals (`person.totals`) and projected totals (`person.projectedTotals`), regardless of meal date or time, with `nextTransitionAt: null`.
- `intakeIntent = "skipped"` resolves to effective state `"skipped"` (`source: "explicit"`). It is excluded from actual totals, projected totals, and recipe batch allocation/consumption totals, while remaining visible on the meal so it can be restored or changed. `nextTransitionAt: null`.
- `intakeIntent = "planned"` compares `asOf` against the target meal's household mealtime:
  - Before target mealtime (`asOf < mealTime`): effective state `"planned"` (`source: "explicit"`). Excluded from actual totals (`person.totals`), included in `projectedTotals`, with `nextTransitionAt = mealTime`.
  - At or after target mealtime (`asOf >= mealTime`): effective state `"assumed_eaten"` (`source: "planned_elapsed"`). Included in both actual totals (`person.totals`) and `projectedTotals`, with `nextTransitionAt: null`.
- `intakeIntent = null` (legacy pre-intent rows) preserves historical day behavior without rewriting old rows while distinguishing legacy inference from explicit intent:
  - A legacy `MealRecipePortion` with `confirmedAt != null` on `meal.date <= today` resolves to `"logged"` (`source: "legacy_confirmed"`).
  - A legacy `MealRecipePortion` with `confirmedAt != null` on `meal.date > today` resolves to `"planned"` (`source: "legacy_inferred"`, `nextTransitionAt = mealTime`), because earlier UI forms wrote `confirmed: true` unconditionally when planning future meals.
  - Any other legacy row (`MealFoodEntry` or unconfirmed `MealRecipePortion`) resolves by target mealtime: `"assumed_eaten"` (`source: "legacy_inferred"`) when `asOf >= mealTime` (always true for past dates `meal.date < today`), and `"planned"` (`source: "legacy_inferred"`, `nextTransitionAt = mealTime`) when `asOf < mealTime` (always true for future dates `meal.date > today`).

`meal.getNutrition` exposes `asOf`, `nextTransitionAt` (the earliest pending transition across the response so clients refresh once at the next mealtime), actual consumed totals as `person.totals`, projected totals as `person.projectedTotals`, per-meal actual and projected subtotals, and `intakeState`, `intakeIntent`, `intakeSource`, and `nextTransitionAt` on every food entry. `meal.setIntakeIntent` provides a single per-entry override mutation for both direct foods (`entryKind: "food"`) and recipe portions (`entryKind: "recipePortion"`).

## Write defaults and copies

- Explicit direct food creation (`meal.saveFood`) defaults an omitted `intakeIntent` to `"logged"` on today and past meals (immediate) and `"planned"` on future meals; edits with omitted `intakeIntent` preserve the row's existing intent.
- Recipe preparation saves (`meal.savePreparation`) honor explicit `intakeIntent` first. For legacy callers passing only `confirmed`, `confirmed: false` writes `"planned"`, while `confirmed: true` writes `"logged"` on today/past meals and `"planned"` on future meals. Edits specifying neither preserve existing intent.
- Meal copies (`meal.duplicate`, `meal.copyRange`) always reset both copied `MealFoodEntry` and copied `MealRecipePortion` rows to `intakeIntent = "planned"` (and `confirmedAt = null` on portions), so copies always behave as plans.

## Amounts, nutrition resolution, and lifecycle

Recipe intake remains a `MealRecipePortion` of a preparation, including leftovers served at another Meal. Direct Ingredient, Product, and named manual intake use a Meal-owned `MealFoodEntry`, with a member or guest as eater. Food entries and recipe portions share one scalar amount: `{ value, unit }`. The amount is the recorded fact, and the source owns its conversions. Calculations never use an entry-level conversion override or a cached batch share.

Nutrition and weight resolve on read from current source data. Ingredient nutrition resolves through its linked products. Product nutrition follows its label and mappings. Recipe servings use the current serving count and preparation scale. `batch` means the whole source preparation. Recipe yields also supply conversion units, with actual cooked weight before estimated or recipe weight. A serving or batch fraction can contribute nutrition without a gram yield. Correcting a source conversion changes existing estimates, never the input.

Keep original food evidence separate from the amount used for calculation. A recorded serving may include its reported gram equivalent, local time, original name, sparse nutrient totals, estimate status and source. Reported grams do not override a catalog conversion. A recorded time does not change when a planned meal counts as eaten. Moving an entry preserves its evidence. Repeating a food creates a new entry without copying the previous event's time.

Linking a manual food to a catalog source preserves the original evidence. The linked entry follows current catalog nutrition, including on past days. For a bulk change, show the selected entries and the effect on each person's daily intake. Recheck the selection, source and conversion when applying the review. If any changed, request a fresh review.

Manual entries store a required name and sparse nutrient totals for the entered portion. An optional amount describes that portion and does not multiply the supplied nutrients. Blank nutrients mean unknown; explicit zero is known zero. Missing conversions or days with no actual intake remain unavailable (`empty` / `no_data`) rather than becoming zero, while preserving the entry. Manual entries have no independent entity page or catalogue identity.

Deleting a Meal removes its owned entries. Product, Ingredient, and person deletion is blocked by live direct entries; merges repoint them. Ingredient merges repoint deleted entries too because absorbed ingredients are hard-deleted. Recipe over-allocation is refused for non-skipped portions when current data proves it; missing conversions alone do not prevent logging. Source corrections can reveal an existing excess, which remains visible in the preparation summary.
