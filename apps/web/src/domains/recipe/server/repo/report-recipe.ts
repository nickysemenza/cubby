import {
  AVAILABILITY_STATUS_LABELS,
  type IngredientAvailability,
  needRowLabel,
} from "@cubby/schemas/availability";
import type { ReportBlock, ReportSetting } from "@cubby/schemas/entity-report";
import { recipeShortcode, type RecipeId } from "@cubby/schemas/identifiers";

import {
  formatCount,
  formatCurrency,
  formatCurrencyRange,
} from "~/lib/number-format";
import {
  computeDualCost,
  resolvePackageBuy,
  resolveQuantityDisplay,
} from "~/lib/quantity-presentation-core";
import { deriveRecipeTotalsGaps } from "~/lib/recipe-totals-gaps";
import {
  suggestionFor,
  TOTALS_MISSING_MEASURES,
} from "~/lib/recipe-totals-gaps";
import { parseInput } from "~/server/errors/parse-input";
import type { ReportServices as Services } from "~/server/generic/entity-report/repo/dependency";
import { formatAmount } from "~/server/generic/entity-report/repo/records";

type Records = Extract<ReportBlock, { kind: "records" }>;
type Tone = "positive" | "warning" | "destructive" | "muted";

const STATUS_TONE = {
  ok: "positive",
  short: "warning",
  missing: "destructive",
  unconvertible: "muted",
  subrecipe: "muted",
} as const satisfies Record<IngredientAvailability["status"], Tone>;

/**
 * What "can I make this?" comes to, from the engine's per-ingredient verdicts. Planning coverage
 * can include a household staple assumption; that stays apart from the inventory verdict so a
 * client never presents an assumption as a recorded count. A `subrecipe` row is one the engine
 * could not expand, so its ingredients are unknown: it is left out of coverage and out of the
 * "need to buy" list (you cannot score what you cannot see).
 */
function recipeAvailabilityVerdict(
  rows: readonly IngredientAvailability[],
  unexpandedSubRecipes: number,
) {
  const assumedNames = [
    ...new Set(
      rows
        .filter((row) => row.availabilitySource === "assumed")
        .map((row) => row.name),
    ),
  ];
  const hasQuantityIssues = rows.some((row) => row.quantityIssues.length > 0);
  const shortfalls = rows.filter(
    (row) => row.status !== "subrecipe" && !row.covered,
  );
  return {
    assumedNames,
    hasQuantityIssues,
    shortfalls,
    ready:
      shortfalls.length === 0 &&
      !hasQuantityIssues &&
      unexpandedSubRecipes === 0,
  };
}

/**
 * "Can I make this?": the recipe's ingredient availability at the scale and line choices the
 * member has set (1x as written when unset), worded once for web and native. The same engine as /meals/suggestions and the shopping list.
 */
export async function recipeAvailabilityReport(
  code: string,
  id: RecipeId,
  services: Services,
  setting?: ReportSetting,
): Promise<ReportBlock[]> {
  const availability = await services.availability.getRecipeAvailability(
    parseInput(recipeShortcode, code),
    id,
    setting?.decisions,
    setting?.scale,
  );
  const { assumedNames, hasQuantityIssues, shortfalls, ready } =
    recipeAvailabilityVerdict(
      availability.ingredients,
      availability.unexpandedSubRecipes,
    );
  const shortfallOf = (entry: IngredientAvailability): number | null =>
    entry.needValue == null
      ? null
      : Math.max(
          0,
          (entry.needUpperValue ?? entry.needValue) - (entry.haveValue ?? 0),
        );
  const formatQuantity = (
    value: number,
    entry: IngredientAvailability,
    upperValue?: number | null,
  ): string => {
    if (!entry.presentation && upperValue == null) {
      return formatAmount({ value, unit: entry.basisUnit || "whole" });
    }
    const resolved = resolveQuantityDisplay(
      value,
      entry.basisUnit,
      entry.presentation,
      "auto",
      upperValue,
    );
    return resolved.secondary
      ? `${resolved.primary} (${resolved.secondary})`
      : resolved.primary;
  };
  const shortfallDualCost = computeDualCost(
    shortfalls.map((entry) => ({
      estimatedCost: entry.estimatedCost,
      checkoutCost: entry.checkoutCost,
      shortfall: shortfallOf(entry),
      presentation: entry.presentation,
      hasAllocatedStock: (entry.haveValue ?? 0) > 0,
    })),
  );
  const anyCheckout =
    shortfallDualCost.checkoutUnknownCount < shortfallDualCost.pricedCount;
  const checkoutKnown = shortfallDualCost.checkoutUnknownCount === 0;
  const usedKnown = shortfallDualCost.usedUnknownCount === 0;
  const usedText =
    shortfallDualCost.usedUnknownCount === shortfallDualCost.pricedCount
      ? "Unknown"
      : `~${formatCurrency(shortfallDualCost.usedTotal)}${shortfallDualCost.usedUnknownCount > 0 ? " (partial)" : ""}`;
  const estToBuyText = !anyCheckout
    ? `${usedText} used · checkout unknown`
    : !checkoutKnown
      ? `~${formatCurrency(shortfallDualCost.checkoutTotal)} to buy · ${usedText} used (${shortfallDualCost.checkoutUnknownCount} without a package price)`
      : !usedKnown
        ? shortfallDualCost.usedUnknownCount === shortfallDualCost.pricedCount
          ? `~${formatCurrency(shortfallDualCost.checkoutTotal)} to buy`
          : `~${formatCurrency(shortfallDualCost.checkoutTotal)} to buy · ${usedText} used`
        : shortfallDualCost.hasOverages
          ? `~${formatCurrency(shortfallDualCost.checkoutTotal)} to buy · ~${formatCurrency(shortfallDualCost.usedTotal)} used`
          : `~${formatCurrency(shortfallDualCost.usedTotal)} est.`;
  const row = (entry: IngredientAvailability): Records["rows"][number] => {
    const shortfall = entry.covered ? 0 : (shortfallOf(entry) ?? 0);
    const buy =
      shortfall > 0 && entry.presentation?.package
        ? resolvePackageBuy(
            shortfall,
            entry.basisUnit,
            entry.presentation,
            "auto",
          )
        : null;
    return {
      entity: entry.ingredientId ? "ingredient" : null,
      id: entry.ingredientId,
      title: needRowLabel(entry),
      lines: [
        {
          text:
            entry.needValue == null
              ? "Quantity unresolved"
              : [
                  ...(buy?.hasPackage ? [`Buy ${buy.plainText}`] : []),
                  `Need ${formatQuantity(entry.needValue, entry, entry.needUpperValue)}`,
                  ...(entry.haveValue != null && entry.haveValue > 0
                    ? [`Recorded ${formatQuantity(entry.haveValue, entry)}`]
                    : []),
                ].join(" · "),
          tone: "muted",
        },
      ],
      trailing: null,
      badges: [
        ...(entry.availabilitySource === "assumed"
          ? [{ label: "Assumed on hand", tone: "positive" as const }]
          : []),
        {
          label:
            entry.availabilitySource === "assumed"
              ? `Recorded: ${AVAILABILITY_STATUS_LABELS[entry.status]}`
              : AVAILABILITY_STATUS_LABELS[entry.status],
          tone: STATUS_TONE[entry.status],
        },
      ],
    };
  };
  return [
    {
      kind: "stats",
      figures: [
        {
          label: "Can I make this?",
          icon: "ingredient",
          value: availability.availableIngredients,
          format: "text",
          text: `${availability.availableIngredients} of ${availability.totalIngredients} covered`,
          tone: ready ? "positive" : "warning",
        },
        ...(shortfallDualCost.pricedCount > 0
          ? [
              {
                label: "Est. to buy",
                icon: "shoppingList",
                value: checkoutKnown
                  ? shortfallDualCost.checkoutTotal
                  : shortfallDualCost.usedTotal,
                format: "text" as const,
                text: estToBuyText,
                tone: "muted" as const,
              },
            ]
          : []),
        ...(availability.unexpandedSubRecipes > 0
          ? [
              {
                label: "Not counted",
                icon: "recipe",
                value: availability.unexpandedSubRecipes,
                format: "text" as const,
                text: `+${availability.unexpandedSubRecipes} not counted`,
                tone: "warning" as const,
              },
            ]
          : []),
      ],
    },
    ...(ready
      ? [
          {
            kind: "note" as const,
            text:
              assumedNames.length > 0
                ? "All required ingredients are covered. Staples are assumed on hand; recorded inventory stays separate."
                : "Everything this recipe needs is in recorded inventory.",
          },
        ]
      : [
          ...(hasQuantityIssues
            ? [
                {
                  kind: "note" as const,
                  tone: "warning" as const,
                  text: "Some required quantities need review.",
                },
              ]
            : []),
          ...(availability.unexpandedSubRecipes > 0
            ? [
                {
                  kind: "note" as const,
                  tone: "warning" as const,
                  text: "Some sub-recipes could not be expanded, so their ingredients are not counted.",
                },
              ]
            : []),
        ]),
    ...(assumedNames.length > 0
      ? [
          {
            kind: "note" as const,
            tone: "muted" as const,
            text: `Staples assumed (${assumedNames.length}): ${assumedNames.join(", ")}`,
          },
        ]
      : []),
    ...(shortfalls.length > 0
      ? [
          {
            kind: "records" as const,
            title: "Need",
            rows: shortfalls.map(row),
            empty: "",
          },
        ]
      : []),
    {
      kind: "records",
      title: `All ingredients (${availability.ingredients.length})`,
      rows: availability.ingredients.map(row),
      empty: "This recipe lists no ingredients.",
    },
  ];
}

/**
 * Why a recipe's cost, weight or nutrition totals are incomplete, and the one fix that most
 * advances each blocking ingredient or sub-recipe. The gaps are `deriveRecipeTotalsGaps` over the
 * engine's per-row results, the same derivation web's coverage popover and missing-cost cells
 * use. Cost and weight are for the scale the member has set. Read without a scale, the figure with
 * id `weightGrams` is the unscaled total weight that the total-weight scale anchor measures a
 * target against (`scale_factor_for_total_weight`).
 */
export async function recipeCostingCoverageReport(
  code: string,
  id: RecipeId,
  services: Services,
  setting?: ReportSetting,
): Promise<ReportBlock[]> {
  const { costing, ingMap } = await services.recipeCosting.costingWithContext(
    id,
    setting?.decisions,
  );
  const scale = setting?.scale ?? 1;
  const gaps = deriveRecipeTotalsGaps(costing, ingMap);
  const weight = costing.totals.weight * scale;
  const price = costing.totals.price * scale;
  const priceUpper =
    costing.totals.priceUpper == null
      ? costing.totals.priceUpper
      : costing.totals.priceUpper * scale;
  const missingPriceCount = costing.totals.missingByType.price.length;
  const hasKnownPrice =
    price > 0 ||
    (costing.totals.totalIngredients > 0 && missingPriceCount === 0);
  const priceText = hasKnownPrice
    ? missingPriceCount > 0
      ? `${formatCurrencyRange(price, priceUpper)} known · partial`
      : formatCurrencyRange(price, priceUpper)
    : "—";
  const counts = TOTALS_MISSING_MEASURES.map((measure) => ({
    label: measure.label,
    count: gaps.filter((gap) => gap.missing[measure.key]).length,
  })).filter((entry) => entry.count > 0);
  return [
    {
      kind: "stats",
      figures: [
        {
          id: "estimatedCost",
          label: "Estimated cost",
          icon: "money",
          value: hasKnownPrice ? price : null,
          format: "text",
          text: priceText,
          ...(missingPriceCount > 0 ? { tone: "warning" as const } : {}),
        },
        {
          id: "weightGrams",
          label: "Total weight",
          icon: "weight",
          value: weight > 0 ? weight : null,
          format: "text",
          text: weight > 0 ? `${formatCount(Math.round(weight))} g` : "—",
        },
        // A recipe without ingredients has no totals to call complete.
        ...(costing.totals.totalIngredients > 0
          ? [
              {
                label: "Totals",
                icon: "calories",
                value: gaps.length,
                format: "text" as const,
                text: gaps.length === 0 ? "Complete" : `${gaps.length} missing`,
                tone:
                  gaps.length === 0
                    ? ("positive" as const)
                    : ("warning" as const),
              },
            ]
          : []),
        ...counts.map((entry) => ({
          label: `Missing ${entry.label}`,
          icon: "warning",
          value: entry.count,
          format: "text" as const,
          text: String(entry.count),
          tone: "warning" as const,
        })),
      ],
    },
    ...(gaps.length === 0
      ? []
      : [
          {
            kind: "records" as const,
            title: "Why aren't these totals complete?",
            rows: gaps.map((gap) => {
              const { lead, cta } = suggestionFor(gap);
              return {
                // An ingredient gap is fixed on the ingredient; a sub-recipe gap on the child
                // recipe, or on this recipe for a missing amount.
                entity: gap.source === "ingredient" ? "ingredient" : "recipe",
                id:
                  gap.source === "ingredient"
                    ? gap.ingredientShortcode
                    : gap.kind === "set-subrecipe-amount"
                      ? code
                      : gap.recipeShortcode,
                title: gap.name,
                lines: lead ? [{ text: lead, tone: "muted" as const }] : [],
                trailing: cta,
                badges: TOTALS_MISSING_MEASURES.filter(
                  (measure) => gap.missing[measure.key],
                ).map((measure) => ({
                  label: measure.label,
                  tone: "warning" as const,
                })),
              };
            }),
            empty: "",
          },
        ]),
  ];
}
