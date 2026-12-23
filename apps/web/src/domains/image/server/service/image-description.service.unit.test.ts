import { EXTRACTION_MODEL } from "@cubby/schemas/values/ai/models";
import { expect, it } from "vite-plus/test";

it("does not adopt model-invented zero nutrients or foreign image attribution", async () => {
  const { normalizeImageDescriptionResult } =
    await import("./image-description.service");
  const result = normalizeImageDescriptionResult(
    {
      description: "A package nutrition panel",
      cutoutEligibility: "ineligible",
      claims: [
        { text: "Nutrition Facts", evidenceKind: "ocr", imageId: "IMG-0001" },
      ],
      nutritionFacts: {
        servingGrams: 40,
        nutrients: { kcal: 120 },
        inferredZeroNutrients: ["vitamin_c"],
        inferenceEvidence: "Model guess",
      },
    },
    "IMG-2345",
  );
  expect(result.claims[0]?.imageId).toBe("IMG-2345");
  expect(result.nutritionFacts).toMatchObject({
    nutrients: { kcal: 120 },
    inferredZeroNutrients: [],
    inferenceEvidence: null,
  });
});

it.each([
  { footnote: "Not a significant source of total fat.", named: ["fat"] },
  {
    footnote: "Not a significant source of total fat, calcium, and iron.",
    named: ["fat", "calcium", "iron"],
  },
  {
    footnote: "Not a significant source of total fat and calcium.",
    named: ["fat", "calcium"],
  },
])(
  "retains named inferred zeros from the quoted footnote $footnote",
  async ({ footnote, named }) => {
    const { normalizeImageDescriptionResult } =
      await import("./image-description.service");
    const result = normalizeImageDescriptionResult(
      {
        description: "A package nutrition panel",
        cutoutEligibility: "ineligible",
        claims: [{ text: footnote, evidenceKind: "ocr" }],
        nutritionFacts: {
          servingGrams: 40,
          nutrients: { kcal: 120 },
          inferredZeroNutrients: [...named, "vitamin_c"],
          inferenceEvidence: footnote,
        },
      },
      "IMG-2345",
    );
    expect(result.nutritionFacts).toMatchObject({
      inferredZeroNutrients: named,
      inferenceEvidence: footnote,
    });
  },
);

it("keeps nutrients outside the significant-source footnote unknown", async () => {
  const { normalizeImageDescriptionResult } =
    await import("./image-description.service");
  const evidence =
    "Not a significant source of calcium. Total fat amount unreadable.";
  const result = normalizeImageDescriptionResult(
    {
      description: "A package nutrition panel",
      cutoutEligibility: "ineligible",
      claims: [{ text: evidence, evidenceKind: "ocr" }],
      nutritionFacts: {
        servingGrams: 40,
        nutrients: { kcal: 120 },
        inferredZeroNutrients: ["fat"],
        inferenceEvidence: evidence,
      },
    },
    "IMG-2345",
  );
  expect(result.nutritionFacts).toMatchObject({
    nutrients: { kcal: 120 },
    inferredZeroNutrients: [],
    inferenceEvidence: null,
  });
});

it("merges Clairic-extracted nutritionFacts and records its verbatim footnote as a label claim", async () => {
  const { normalizeImageDescriptionResult } =
    await import("./image-description.service");
  const footnote = "Not a significant source of total fat, calcium, and iron.";
  const result = normalizeImageDescriptionResult(
    {
      description: "Back panel of a synthetic cereal box",
      cutoutEligibility: "ineligible",
      claims: [{ text: "Nutrition Facts", evidenceKind: "label" }],
    },
    "IMG-2345",
    {
      nutritionFacts: {
        servingGrams: 40,
        nutrients: { kcal: 150, protein: 5 },
        inferredZeroNutrients: ["fat", "calcium", "iron"],
        inferenceEvidence: footnote,
      },
    },
  );
  expect(result.nutritionFacts).toEqual({
    servingGrams: 40,
    nutrients: { kcal: 150, protein: 5 },
    inferredZeroNutrients: ["fat", "calcium", "iron"],
    inferenceEvidence: footnote,
  });
  expect(result.claims).toContainEqual({
    text: footnote,
    evidenceKind: "label",
    imageId: "IMG-2345",
  });
});

it("keeps chat description prompts focused on visual description without Nutrition Facts extraction", async () => {
  const { descriptionRequest } =
    await import("~/server/ai/policy/prompts/vision");
  const { AI_FEATURES, NUTRITION_FACTS_EXTRACTION_FEATURE } =
    await import("~/server/ai/policy/features");
  const req = descriptionRequest("https://example.com/synthetic.jpg");
  expect(req.systemPrompts.join("\n")).not.toMatch(/Nutrition Facts/i);
  expect(NUTRITION_FACTS_EXTRACTION_FEATURE).toMatchObject({
    feature: "nutrition-facts-extraction",
    tier: "extraction",
    model: EXTRACTION_MODEL,
  });
  expect(AI_FEATURES).toContain(NUTRITION_FACTS_EXTRACTION_FEATURE);
});
