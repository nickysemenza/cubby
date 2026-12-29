import {
  type ImageDescriptionResult,
  imageDescriptionResult,
} from "@cubby/schemas/image-processing";
import { productLabelNutrition } from "@cubby/schemas/nutrition";
import {
  TIER1_NUTRIENT_KEYS,
  TIER1_NUTRIENTS,
  type NutrientKey,
} from "@cubby/schemas/usda-food";
import type { SupportedExtractionModel } from "@cubby/schemas/values/ai/models";

import {
  type ClairicFieldsSchema,
  type ClairicPort,
  runClairicWithEscalation,
} from "~/server/ai/clairic-model";
import type { DecisionImage } from "~/server/ai/policy/decision-choice";
import { NUTRITION_FACTS_EXTRACTION_FEATURE } from "~/server/ai/policy/features";
import type { AiRunContext } from "~/server/ai/usage";

type ExtractedNutritionFacts = NonNullable<
  ImageDescriptionResult["nutritionFacts"]
>;

const NUTRITION_FACTS_CLAIRIC_STATE =
  "Extract the printed Nutrition Facts panel from this food or beverage package photo. Read only numeric per-serving amounts explicitly printed on the panel (never % Daily Value percentages). Leave omitted, unreadable, or footnote-only nutrients null. Copy any 'Not a significant source of ...' footnote verbatim.";

const PRINTED_NUMERIC_NOTE =
  "Printed numeric amount per serving only (NOT % Daily Value). Return null if omitted, unreadable, or only mentioned in a footnote.";

export const NUTRITION_FACTS_CLAIRIC_FIELDS = {
  serving_amount: {
    type: "number",
    source_only: true,
    nullable: true,
    instructions:
      "Numeric gram or milliliter serving size printed on the Serving size line (e.g. 40 from '1 cup (40g)'). Return null if unreadable or absent.",
  },
  serving_unit: {
    type: "text",
    source_only: true,
    nullable: true,
    instructions:
      "Unit for serving_amount exactly as printed (e.g. 'g' or 'ml'). Return null if unreadable or absent.",
  },
  household_serving: {
    type: "text",
    source_only: true,
    nullable: true,
    instructions:
      "Household serving measure as printed (e.g. '1 cup', '2 tortillas', '1 tbsp'). Return null if absent.",
  },
  servings_per_container: {
    type: "number",
    source_only: true,
    nullable: true,
    instructions:
      "Numeric servings per container printed on the Nutrition Facts panel. Return null if absent or unreadable.",
  },
  calories: {
    type: "number",
    decimals: 0,
    unit: "kcal",
    source_only: true,
    nullable: true,
    instructions:
      "Printed numeric Calories per serving only. Return null if omitted or unreadable.",
  },
  total_fat_g: {
    type: "number",
    unit: "g",
    source_only: true,
    nullable: true,
    instructions: `Total Fat in grams (g). ${PRINTED_NUMERIC_NOTE}`,
  },
  saturated_fat_g: {
    type: "number",
    unit: "g",
    source_only: true,
    nullable: true,
    instructions: `Saturated Fat in grams (g). ${PRINTED_NUMERIC_NOTE}`,
  },
  trans_fat_g: {
    type: "number",
    unit: "g",
    source_only: true,
    nullable: true,
    instructions: `Trans Fat in grams (g). ${PRINTED_NUMERIC_NOTE}`,
  },
  cholesterol_mg: {
    type: "number",
    unit: "mg",
    source_only: true,
    nullable: true,
    instructions: `Cholesterol in milligrams (mg). ${PRINTED_NUMERIC_NOTE}`,
  },
  sodium_mg: {
    type: "number",
    unit: "mg",
    source_only: true,
    nullable: true,
    instructions: `Sodium in milligrams (mg). ${PRINTED_NUMERIC_NOTE}`,
  },
  total_carbs_g: {
    type: "number",
    unit: "g",
    source_only: true,
    nullable: true,
    instructions: `Total Carbohydrate in grams (g). ${PRINTED_NUMERIC_NOTE}`,
  },
  dietary_fiber_g: {
    type: "number",
    unit: "g",
    source_only: true,
    nullable: true,
    instructions: `Dietary Fiber in grams (g). ${PRINTED_NUMERIC_NOTE}`,
  },
  total_sugars_g: {
    type: "number",
    unit: "g",
    source_only: true,
    nullable: true,
    instructions: `Total Sugars in grams (g). ${PRINTED_NUMERIC_NOTE}`,
  },
  added_sugars_g: {
    type: "number",
    unit: "g",
    source_only: true,
    nullable: true,
    instructions: `Added Sugars in grams (g). ${PRINTED_NUMERIC_NOTE}`,
  },
  protein_g: {
    type: "number",
    unit: "g",
    source_only: true,
    nullable: true,
    instructions: `Protein in grams (g). ${PRINTED_NUMERIC_NOTE}`,
  },
  vitamin_d_mcg: {
    type: "number",
    unit: "mcg",
    source_only: true,
    nullable: true,
    instructions: `Vitamin D in micrograms (mcg). ${PRINTED_NUMERIC_NOTE}`,
  },
  calcium_mg: {
    type: "number",
    unit: "mg",
    source_only: true,
    nullable: true,
    instructions: `Calcium in milligrams (mg). ${PRINTED_NUMERIC_NOTE}`,
  },
  iron_mg: {
    type: "number",
    unit: "mg",
    source_only: true,
    nullable: true,
    instructions: `Iron in milligrams (mg). ${PRINTED_NUMERIC_NOTE}`,
  },
  potassium_mg: {
    type: "number",
    unit: "mg",
    source_only: true,
    nullable: true,
    instructions: `Potassium in milligrams (mg). ${PRINTED_NUMERIC_NOTE}`,
  },
  not_significant_source_footnote: {
    type: "text",
    source_only: true,
    nullable: true,
    instructions:
      "Exact verbatim 'Not a significant source of ...' footnote if printed on the panel. Return null if no such footnote is printed.",
  },
} as const satisfies ClairicFieldsSchema;

type NutritionFactsClairicField = keyof typeof NUTRITION_FACTS_CLAIRIC_FIELDS;

const REQUIRED_NUTRITION_FIELDS = [
  "serving_amount",
  "serving_unit",
  "calories",
] as const satisfies readonly NutritionFactsClairicField[];

const SLOT_TO_TIER1_NUTRIENT: readonly (readonly [
  NutritionFactsClairicField,
  NutrientKey,
])[] = [
  ["calories", "kcal"],
  ["total_fat_g", "fat"],
  ["saturated_fat_g", "saturated_fat"],
  ["cholesterol_mg", "cholesterol"],
  ["sodium_mg", "sodium"],
  ["total_carbs_g", "carbs"],
  ["dietary_fiber_g", "fiber"],
  ["protein_g", "protein"],
  ["vitamin_d_mcg", "vitamin_d"],
  ["calcium_mg", "calcium"],
  ["iron_mg", "iron"],
  ["potassium_mg", "potassium"],
];

/**
 * Deterministically extract TIER1 nutrient keys explicitly named inside a
 * printed "Not a significant source of ..." footnote clause.
 */
export function parseInferredZeroNutrientsFromFootnote(
  footnote: string | null | undefined,
  candidates: readonly NutrientKey[] = TIER1_NUTRIENT_KEYS,
): NutrientKey[] {
  const trimmed = footnote?.trim();
  if (!trimmed) return [];
  const clauses = [
    ...trimmed.matchAll(
      /\bnot\s+(?:a\s+)?significant\s+source\s+of\s+([^.!?;\r\n]+)/gi,
    ),
  ].map((match) => match[1] ?? "");
  const names = new Set(
    clauses.flatMap((clause) =>
      clause
        .toLowerCase()
        .split(/,|\band\b/)
        .map((name) => name.trim().replace(/\s+/g, " ")),
    ),
  );
  return candidates.filter((key) => {
    const name = TIER1_NUTRIENTS[key].displayName.toLowerCase();
    if (names.has(name)) return true;
    if (key === "fiber") return names.has("dietary fiber");
    if (key === "carbs")
      return ["carbohydrate", "total carbohydrate", "total carbohydrates"].some(
        (alias) => names.has(alias),
      );
    return false;
  });
}

function servingGramsFromClairic(
  amount: number | null,
  unit: string | null,
): number | null {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) return null;
  const normalizedUnit = unit?.trim().toLowerCase().replace(/\.$/, "") ?? "";
  switch (normalizedUnit) {
    case "g":
    case "gram":
    case "grams":
      return amount;
    case "mg":
    case "milligram":
    case "milligrams":
      return amount / 1_000;
    case "kg":
    case "kilogram":
    case "kilograms":
      return amount * 1_000;
    default:
      return null;
  }
}

type NutritionFactsClairicAnswers = Awaited<
  ReturnType<
    typeof runClairicWithEscalation<typeof NUTRITION_FACTS_CLAIRIC_FIELDS>
  >
>["answers"];

function mapClairicAnswersToNutritionFacts(
  answers: NutritionFactsClairicAnswers,
): ExtractedNutritionFacts | null {
  const servingGrams = servingGramsFromClairic(
    answers.serving_amount.value,
    answers.serving_unit.value ?? answers.serving_amount.unit ?? null,
  );
  if (servingGrams === null) return null;

  const nutrients: Partial<Record<NutrientKey, number>> = {};
  for (const [slot, nutrientKey] of SLOT_TO_TIER1_NUTRIENT) {
    const value = answers[slot].value;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      nutrients[nutrientKey] = value;
    }
  }
  if (Object.keys(nutrients).length === 0) return null;

  const footnote =
    answers.not_significant_source_footnote.value?.trim() || null;
  const inferredZeroNutrients = parseInferredZeroNutrientsFromFootnote(
    footnote,
  ).filter((key) => nutrients[key] === undefined);

  const candidate = {
    servingGrams,
    nutrients,
    inferredZeroNutrients,
    inferenceEvidence: inferredZeroNutrients.length > 0 ? footnote : null,
  };
  if (
    !productLabelNutrition.safeParse({ ...candidate, source: null }).success
  ) {
    return null;
  }
  return imageDescriptionResult.shape.nutritionFacts.parse(candidate) ?? null;
}

/**
 * Extract printed Nutrition Facts from a food/beverage package image using
 * Workers AI Clairic (`EXTRACTION_MODEL` with automatic escalation
 * to `EXTRACTION_ESCALATION_MODEL` when required serving or calorie slots are null
 * or low-confidence).
 */
export async function extractNutritionFactsWithClairic(args: {
  image: DecisionImage;
  usage: AiRunContext;
  port?: ClairicPort;
}): Promise<{
  nutritionFacts: ExtractedNutritionFacts | null;
  model: SupportedExtractionModel;
  escalated: boolean;
  escalatedFields: NutritionFactsClairicField[];
}> {
  const extraction = await runClairicWithEscalation({
    feature: NUTRITION_FACTS_EXTRACTION_FEATURE,
    state: NUTRITION_FACTS_CLAIRIC_STATE,
    fields: NUTRITION_FACTS_CLAIRIC_FIELDS,
    images: [args.image],
    requiredFields: REQUIRED_NUTRITION_FIELDS,
    usage: args.usage,
    port: args.port,
  });

  return {
    nutritionFacts: mapClairicAnswersToNutritionFacts(extraction.answers),
    model: extraction.model,
    escalated: extraction.escalated,
    escalatedFields: extraction.escalatedFields,
  };
}
