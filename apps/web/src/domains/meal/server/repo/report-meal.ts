import type {
  ReportBlock,
  ReportCommand,
  ReportCommandInput,
} from "@cubby/schemas/entity-report";
import { mealShortcode } from "@cubby/schemas/identifiers";
import {
  MEAL_PORTIONS_BLOCK_KEY,
  type MealRecipePreparationOut,
} from "@cubby/schemas/meal";
import { MEAL_KIND_LABELS } from "@cubby/schemas/meal-classification";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, asc, inArray } from "drizzle-orm";

import { operationCommandRequest } from "~/contracts/define";
import { mealContract } from "~/domains/meal/meal.contract";
import { readMealById } from "~/domains/meal/server/repo/crud";
import { getMealPreparations } from "~/domains/meal/server/repo/portions";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { formatEstimate } from "~/lib/nutrition-format";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";
import { parseInput } from "~/server/errors/parse-input";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

type Records = Extract<ReportBlock, { kind: "records" }>;
type Row = Records["rows"][number];

const scaleInput = (initial: number): ReportCommandInput => ({
  kind: "number",
  key: "scale",
  label: "Recipe scale",
  initial,
  min: 0.01,
});

/** "1 serving", "250 g": the amount as the person entered it. */
const amountText = (amount: { value: number; unit: string }) =>
  amount.unit === "serving"
    ? countLabel(amount.value, "serving")
    : `${amount.value} ${amount.unit}`;

const targetLabel = (target: { displayName: string; date: string }) =>
  `${target.displayName}, ${formatCalendarDay(target.date, "monthDay")}`;

type Preparation = MealRecipePreparationOut;
type Portion = Preparation["portions"][number];

/** "200 g · 40% of batch": what a portion weighs and how much of the batch it takes, when known. */
const portionEstimate = (portion: Portion) => {
  const parts = [
    ...(portion.grams !== null
      ? [`${formatCount(portion.grams, 2)} g`]
      : hasKnownEstimate(portion.weight)
        ? [formatEstimate(portion.weight, "macro", "g")]
        : []),
    ...(hasKnownEstimate(portion.batchShare)
      ? [`${formatEstimate(portion.batchShare, "share")} of batch`]
      : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : "weight unknown";
};

const yieldText = (basis: Preparation["yieldBasis"]) => {
  switch (basis.kind) {
    case "actual":
      return `${basis.lowerGrams} g made`;
    case "estimated":
      return `${basis.lowerGrams} g estimated`;
    case "recipe":
      return basis.upperGrams !== null && basis.upperGrams !== basis.lowerGrams
        ? `${basis.lowerGrams}–${basis.upperGrams} g recipe yield`
        : `${basis.lowerGrams} g recipe yield`;
    case "missing":
      return "Yield needed";
  }
};

/** How much of a batch made here its portions account for, and what is left. */
const assignedText = (summary: NonNullable<Preparation["sourceSummary"]>) => {
  const assigned =
    summary.assignedGrams !== null
      ? `${formatCount(summary.assignedGrams, 1)} g assigned`
      : summary.assignedShare.status === "complete" ||
          summary.assignedShare.status === "partial"
        ? `${formatEstimate(summary.assignedShare, "share")} of batch assigned`
        : "assigned weight unknown";
  const left =
    summary.unassignedGrams === null
      ? "remainder unknown"
      : summary.unassignedGrams < 0
        ? `over-assigned by ${Math.round(-summary.unassignedGrams)} g`
        : `${Math.round(summary.unassignedGrams)} g unassigned`;
  return `${assigned} · ${left}`;
};

/** The units a portion of this recipe can be entered in: its yield's, servings, and grams. */
const portionUnits = (preparation: Preparation) => {
  const units = [
    ...(preparation.recipeServings !== null ? ["serving"] : []),
    ...(preparation.recipeYield ? [preparation.recipeYield.unit] : []),
    "g",
  ];
  return [...new Set(units)].map((unit) => ({ value: unit, label: unit }));
};

/**
 * A meal's composition: the recipes it serves, each with the commands that change it, then each
 * prepared recipe's portions. The server composes every row's wording and every command's exact
 * request (`meal.addRecipe`, `updateRecipe`, `removeRecipe`, `savePreparation`); what a person
 * enters (scale, recipe, eater, amount, yield) is a declared input, never a guess. Foods that are
 * not recipes, leftovers from another meal, and the per-person nutrition stay with the meal's
 * other sections.
 */
export async function mealCompositionReport(
  db: Database,
  code: string,
): Promise<ReportBlock[]> {
  const id = await resolveOrThrow(db, "meal", code);
  // SAFETY: `resolveOrThrow` just resolved a live meal, so the read cannot miss.
  const meal = (await readMealById(db, id))!;
  const mealId = parseInput(mealShortcode, code);
  // The same recipe can be served twice; number the repeats like the web list.
  const seen = new Map<string, number>();
  const total = new Map<string, number>();
  for (const entry of meal.recipes)
    total.set(entry.recipeId, (total.get(entry.recipeId) ?? 0) + 1);
  const nameOf = (entry: (typeof meal.recipes)[number]) => {
    const ordinal = (seen.get(entry.recipeId) ?? 0) + 1;
    seen.set(entry.recipeId, ordinal);
    return (total.get(entry.recipeId) ?? 0) > 1
      ? `${entry.recipe.name} · ${ordinal}`
      : entry.recipe.name;
  };

  const recipes: Records = {
    kind: "records",
    title: "Recipes",
    rows: meal.recipes.map((entry): Row => {
      const name = nameOf(entry);
      return {
        entity: "recipe",
        id: entry.recipe.id,
        title: name,
        lines: [
          {
            text: `×${entry.scale} · ${formatEstimate(entry.scaledTotals.cost, "cost")}`,
            tone: "muted",
          },
        ],
        trailing: null,
        key: entry.id,
        commands: [
          {
            id: `scale:${entry.id}`,
            label: "Change scale",
            prominent: false,
            confirm: null,
            inputs: [scaleInput(entry.scale)],
            request: operationCommandRequest(mealContract, "updateRecipe", {
              id: entry.id,
              scale: null,
            }),
          },
          {
            id: `remove:${entry.id}`,
            label: "Remove",
            prominent: false,
            confirm: `Remove ${name} from this meal?`,
            request: operationCommandRequest(mealContract, "removeRecipe", {
              id: entry.id,
            }),
          },
        ],
      };
    }),
    empty:
      meal.mealKind === "cooked"
        ? "No recipes yet. Add food when you're ready to plan or log this meal."
        : meal.mealKind === "leftovers"
          ? "No new recipes. Add leftovers from another meal."
          : `${MEAL_KIND_LABELS[meal.mealKind]} — no recipe required.`,
    commands: [
      {
        id: "add-recipe",
        label: "Add recipe",
        prominent: true,
        confirm: null,
        inputs: [
          {
            kind: "record",
            key: "recipeId",
            label: "Recipe",
            entity: "recipe",
          },
          scaleInput(1),
          // A recipe on a meal that is not cooked yet converts it, so the person reviews that.
          ...(meal.mealKind === "cooked"
            ? []
            : [
                {
                  kind: "choice" as const,
                  key: "convertToCooked",
                  label: "This meal is not cooked yet",
                  options: [
                    { value: "true", label: "Switch this meal to cooked" },
                    { value: "false", label: "Keep it as it is" },
                  ],
                  initial: "true",
                },
              ]),
        ],
        request: operationCommandRequest(mealContract, "addRecipe", {
          mealId,
          recipeId: null,
          scale: null,
          convertToCooked: meal.mealKind === "cooked" ? false : null,
        }),
      },
    ],
  };

  const { preparations } = await getMealPreparations(db, { mealId });
  // Members and guests can eat; Add portion offers only those without a portion on this meal yet,
  // so it can never replace one silently (changing a portion is Mark eaten/planned or Remove).
  const parties = await getDb(db)
    .select({ code: ledgerParty.shortcode, name: ledgerParty.name })
    .from(ledgerParty)
    .where(
      and(
        inArray(ledgerParty.kind, ["member", "guest"]),
        notDeleted(ledgerParty),
      ),
    )
    .orderBy(asc(ledgerParty.name));
  return [
    recipes,
    ...preparations.flatMap((entry) => {
      const taken = new Set<string>(
        entry.portions
          .filter((portion) => portion.targetMeal.id === mealId)
          .map((portion) => portion.eater.id),
      );
      return portionBlocks(
        entry,
        mealId,
        parties
          .filter((party) => !taken.has(party.code))
          .map((party) => ({ value: party.code, label: party.name })),
      );
    }),
  ];
}

/** One prepared recipe's portions, how much of the batch they account for, and what to add. */
function portionBlocks(
  preparation: Preparation,
  mealId: ReturnType<typeof mealShortcode.parse>,
  freeEaters: readonly { value: string; label: string }[],
): ReportBlock[] {
  const { mealRecipeId } = preparation;
  const summary = preparation.sourceSummary;
  const block: Records = {
    kind: "records",
    key: `${MEAL_PORTIONS_BLOCK_KEY}${mealRecipeId}`,
    title: `Portions · ${preparation.recipe.name}`,
    rows: preparation.portions.map((portion): Row => {
      const target = {
        mealRecipeId,
        mealId: portion.targetMeal.id,
      };
      const rowState =
        portion.intakeState === "logged"
          ? ({ kind: "done", label: "Eaten" } as const)
          : portion.intakeState === "assumed_eaten"
            ? ({ kind: "done", label: "Assumed eaten" } as const)
            : portion.intakeState === "skipped"
              ? ({ kind: "skipped", label: "Skipped" } as const)
              : ({ kind: "not_reached", label: "Planned" } as const);
      const overrideCommand = (
        idSuffix: string,
        label: string,
        intakeIntent: "logged" | "planned" | "skipped",
      ): ReportCommand => ({
        id: `portion-intent:${idSuffix}:${portion.targetMeal.id}:${portion.eater.id}`,
        label,
        prominent: false,
        confirm: null,
        request: operationCommandRequest(mealContract, "setIntakeIntent", {
          entryKind: "recipePortion",
          mealRecipeId: target.mealRecipeId,
          mealId: target.mealId,
          ledgerPartyId: portion.eater.id,
          intakeIntent,
        }),
      });
      const statusCommands: ReportCommand[] =
        portion.intakeState === "logged"
          ? [
              overrideCommand("planned", "Mark planned", "planned"),
              overrideCommand("skipped", "Mark skipped", "skipped"),
            ]
          : portion.intakeState === "assumed_eaten"
            ? [
                overrideCommand("logged", "Confirm eaten", "logged"),
                overrideCommand("skipped", "Mark skipped", "skipped"),
              ]
            : portion.intakeState === "skipped"
              ? [
                  overrideCommand("logged", "Mark eaten", "logged"),
                  overrideCommand("planned", "Restore to plan", "planned"),
                ]
              : [
                  overrideCommand("logged", "Mark eaten", "logged"),
                  overrideCommand("skipped", "Mark skipped", "skipped"),
                ];
      return {
        entity: null,
        id: null,
        title: portion.eater.name,
        lines: [
          {
            text: [
              amountText(portion.amount),
              portionEstimate(portion),
              ...(portion.servedHere
                ? []
                : [`for ${targetLabel(portion.targetMeal)}`]),
            ].join(" · "),
          },
        ],
        trailing: null,
        key: `${portion.targetMeal.id}:${portion.eater.id}`,
        state: rowState,
        commands: [
          ...statusCommands,
          {
            id: `portion-remove:${portion.targetMeal.id}:${portion.eater.id}`,
            label: "Remove portion",
            prominent: false,
            confirm: `Remove ${portion.eater.name}'s portion of ${preparation.recipe.name}?`,
            request: operationCommandRequest(mealContract, "savePreparation", {
              mealRecipeId: target.mealRecipeId,
              changes: [
                {
                  action: "remove",
                  mealId: target.mealId,
                  ledgerPartyId: portion.eater.id,
                },
              ],
            }),
          },
        ],
      };
    }),
    // An empty ledger drops its title, so the empty copy names the recipe.
    empty: `No one has a portion of ${preparation.recipe.name} yet.`,
    // A batch made here has a source summary; leftovers name the meal that made them.
    footer: [
      yieldText(preparation.yieldBasis),
      summary
        ? assignedText(summary)
        : `From ${targetLabel(preparation.sourceMeal)}`,
      ...(preparation.sharedGrams > 0
        ? [`Shared ${preparation.sharedGrams} g`]
        : []),
      ...(preparation.closedAt ? ["Finished"] : []),
      ...(preparation.cookNote ? [preparation.cookNote] : []),
    ].join(" · "),
    commands: [
      ...(preparation.preparedHere && freeEaters.length > 0
        ? [
            {
              id: `portion-add:${mealRecipeId}`,
              label: "Add portion",
              prominent: true,
              confirm: null,
              inputs: [
                {
                  kind: "choice",
                  key: "ledgerPartyId",
                  label: "Eater",
                  options: [...freeEaters],
                  initial: null,
                },
                {
                  kind: "number",
                  key: "value",
                  label: "Amount",
                  initial: 1,
                  min: 0.01,
                },
                {
                  kind: "choice",
                  key: "unit",
                  label: "Unit",
                  options: portionUnits(preparation),
                  initial: portionUnits(preparation)[0]?.value ?? null,
                },
              ],
              request: operationCommandRequest(
                mealContract,
                "savePreparation",
                {
                  mealRecipeId: mealRecipeId,
                  changes: [
                    {
                      action: "set",
                      mealId: mealId,
                      ledgerPartyId: null,
                      amount: { value: null, unit: null },
                      intakeIntent: "planned",
                    },
                  ],
                },
                {
                  ledgerPartyId: "changes.0.ledgerPartyId",
                  value: "changes.0.amount.value",
                  unit: "changes.0.amount.unit",
                },
              ),
            } satisfies ReportCommand,
          ]
        : []),
      {
        id: `yield:${mealRecipeId}`,
        label: "Set actual yield",
        prominent: false,
        confirm: null,
        inputs: [
          {
            kind: "number",
            key: "grams",
            label: "Made (g)",
            initial: preparation.actualYieldGrams,
            min: 1,
          },
        ],
        request: operationCommandRequest(
          mealContract,
          "savePreparation",
          { mealRecipeId: mealRecipeId, actualYieldGrams: null, changes: [] },
          { grams: "actualYieldGrams" },
        ),
      },
      ...(preparation.preparedHere
        ? [
            {
              id: `shared:${mealRecipeId}`,
              label:
                preparation.sharedGrams > 0
                  ? `Shared with guests (${preparation.sharedGrams} g)`
                  : "Shared with guests",
              prominent: false,
              confirm: null,
              inputs: [
                {
                  kind: "number",
                  key: "grams",
                  label: "Shared (g)",
                  initial: preparation.sharedGrams || null,
                  min: 0,
                },
              ],
              request: operationCommandRequest(
                mealContract,
                "savePreparation",
                { mealRecipeId: mealRecipeId, sharedGrams: 0, changes: [] },
                { grams: "sharedGrams" },
              ),
            } satisfies ReportCommand,
            {
              id: `note:${mealRecipeId}`,
              label: preparation.cookNote ? "Edit cook note" : "Add cook note",
              prominent: false,
              confirm: null,
              inputs: [
                {
                  kind: "text",
                  key: "note",
                  label: "Cook note",
                  initial: preparation.cookNote ?? null,
                },
              ],
              request: operationCommandRequest(
                mealContract,
                "savePreparation",
                { mealRecipeId: mealRecipeId, cookNote: null, changes: [] },
                { note: "cookNote" },
              ),
            } satisfies ReportCommand,
            {
              id: `close:${mealRecipeId}`,
              label: preparation.closedAt
                ? "Reopen leftovers"
                : "Mark finished",
              prominent: false,
              confirm: null,
              request: operationCommandRequest(
                mealContract,
                "savePreparation",
                {
                  mealRecipeId: mealRecipeId,
                  closed: !preparation.closedAt,
                  changes: [],
                },
              ),
            } satisfies ReportCommand,
          ]
        : []),
    ],
  };
  return [block];
}
