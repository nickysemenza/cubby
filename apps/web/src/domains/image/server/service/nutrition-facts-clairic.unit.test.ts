import {
  EXTRACTION_ESCALATION_MODEL,
  EXTRACTION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ClairicPort } from "~/server/ai/clairic-model";

import {
  extractNutritionFactsWithClairic,
  NUTRITION_FACTS_CLAIRIC_FIELDS,
  parseInferredZeroNutrientsFromFootnote,
} from "./nutrition-facts-clairic";

const SYNTHETIC_IMAGE = "data:image/jpeg;base64,aGVsbG8=";

type SlotOverride = {
  value: number | string | null;
  p_null?: number;
  confidence?: number;
  unit?: string;
};

function buildClairicBody(
  overrides: Partial<
    Record<keyof typeof NUTRITION_FACTS_CLAIRIC_FIELDS, SlotOverride>
  >,
) {
  const answers = Object.fromEntries(
    Object.entries(NUTRITION_FACTS_CLAIRIC_FIELDS).map(([key, spec]) => {
      const override =
        overrides[key as keyof typeof NUTRITION_FACTS_CLAIRIC_FIELDS];
      const value = override ? override.value : null;
      return [
        key,
        {
          type: spec.type,
          value,
          p_null: override?.p_null ?? (value === null ? 0.92 : 0.04),
          confidence: override?.confidence ?? 0.94,
          ...(override?.unit ? { unit: override.unit } : {}),
        },
      ];
    }),
  );
  return {
    result: {
      answers,
      usage: { input_tokens: 320, output_tokens: 0 },
    },
  };
}

describe("nutrition-facts-clairic", () => {
  it("extracts printed Nutrition Facts on clairic-flash and deterministically parses inferred zeros from the verbatim footnote", async () => {
    const calledModels: string[] = [];
    const port: ClairicPort = vi.fn(async ({ model, request }) => {
      calledModels.push(model);
      expect(request.images).toEqual([SYNTHETIC_IMAGE]);
      return {
        body: buildClairicBody({
          serving_amount: { value: 44 },
          serving_unit: { value: "g" },
          household_serving: { value: "1 tortilla" },
          servings_per_container: { value: 6 },
          calories: { value: 120 },
          total_fat_g: { value: 3.5 },
          saturated_fat_g: { value: 0.5 },
          trans_fat_g: { value: 0 },
          sodium_mg: { value: 210 },
          total_carbs_g: { value: 18 },
          dietary_fiber_g: { value: 11 },
          total_sugars_g: { value: 0 },
          added_sugars_g: { value: 0 },
          protein_g: { value: 6 },
          calcium_mg: { value: 30 },
          // High p_null on potassium should be coerced to null by Clairic runner.
          potassium_mg: { value: 99, p_null: 0.72, confidence: 0.45 },
          not_significant_source_footnote: {
            value:
              "Not a significant source of cholesterol, vitamin D, calcium, iron, and potassium.",
          },
        }),
      };
    });

    const result = await extractNutritionFactsWithClairic({
      image: SYNTHETIC_IMAGE,
      usage: { operation: "syntheticNutritionExtract" },
      port,
    });

    expect(calledModels).toEqual([EXTRACTION_MODEL]);
    expect(result.escalated).toBe(false);
    expect(result.model).toBe(EXTRACTION_MODEL);
    expect(result.nutritionFacts).toEqual({
      servingGrams: 44,
      nutrients: {
        kcal: 120,
        fat: 3.5,
        saturated_fat: 0.5,
        sodium: 210,
        carbs: 18,
        fiber: 11,
        protein: 6,
        calcium: 30,
      },
      // Calcium was explicitly measured above, so it must NOT also appear in inferredZeroNutrients.
      // Potassium was coerced to null by p_null > 0.5 and IS named in the footnote.
      inferredZeroNutrients: ["iron", "potassium", "vitamin_d", "cholesterol"],
      inferenceEvidence:
        "Not a significant source of cholesterol, vitamin D, calcium, iron, and potassium.",
    });
  });

  it("escalates from clairic-flash to clairic when serving_amount or calories have low confidence", async () => {
    const calledModels: string[] = [];
    const port: ClairicPort = vi.fn(async ({ model }) => {
      calledModels.push(model);
      if (model === EXTRACTION_MODEL) {
        return {
          body: buildClairicBody({
            serving_amount: { value: 30, confidence: 0.52 },
            serving_unit: { value: "g", confidence: 0.91 },
            calories: { value: 150, confidence: 0.61 },
            protein_g: { value: 4 },
          }),
        };
      }
      return {
        body: buildClairicBody({
          serving_amount: { value: 32, confidence: 0.95 },
          serving_unit: { value: "g", confidence: 0.96 },
          calories: { value: 160, confidence: 0.94 },
          protein_g: { value: 5 },
          sodium_mg: { value: 0 },
        }),
      };
    });

    const result = await extractNutritionFactsWithClairic({
      image: {
        content_type: "image/jpeg",
        base64: "aGVsbG8=",
        width: 800,
        height: 1000,
      },
      usage: { operation: "syntheticNutritionEscalation" },
      port,
    });

    expect(calledModels).toEqual([
      EXTRACTION_MODEL,
      EXTRACTION_ESCALATION_MODEL,
    ]);
    expect(result.escalated).toBe(true);
    expect(result.escalatedFields).toEqual(["serving_amount", "calories"]);
    expect(result.model).toBe(EXTRACTION_ESCALATION_MODEL);
    expect(result.nutritionFacts).toEqual({
      servingGrams: 32,
      nutrients: { kcal: 160, protein: 5, sodium: 0 },
      inferredZeroNutrients: [],
      inferenceEvidence: null,
    });
  });

  it("returns null when serving unit is volumetric (ml) or serving grams are missing", async () => {
    const port: ClairicPort = vi.fn(async () => ({
      body: buildClairicBody({
        serving_amount: { value: 240, confidence: 0.95 },
        serving_unit: { value: "ml", confidence: 0.95 },
        calories: { value: 110, confidence: 0.95 },
      }),
    }));

    const result = await extractNutritionFactsWithClairic({
      image: SYNTHETIC_IMAGE,
      usage: { operation: "syntheticLiquidLabel" },
      port,
    });

    expect(result.escalated).toBe(false);
    expect(result.nutritionFacts).toBeNull();
  });

  it("ignores non-footnote text and nutrients outside the significant-source clause", () => {
    expect(parseInferredZeroNutrientsFromFootnote("Model guess")).toEqual([]);
    expect(
      parseInferredZeroNutrientsFromFootnote(
        "Not a significant source of calcium. Total fat amount unreadable.",
      ),
    ).toEqual(["calcium"]);
    expect(
      parseInferredZeroNutrientsFromFootnote(
        "Not a significant source of total fat, dietary fiber, and iron.",
      ),
    ).toEqual(["fat", "fiber", "iron"]);
    expect(
      parseInferredZeroNutrientsFromFootnote(
        "Not a significant source of soluble fiber, total carbohydrate, and iron.",
      ),
    ).toEqual(["carbs", "iron"]);
  });
});
