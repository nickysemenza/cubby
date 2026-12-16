import { productShortcode } from "@cubby/schemas/identifiers";
import {
  describeImageIdentificationCoverage,
  imageIdentificationResult,
} from "@cubby/schemas/image-identification";
import { describe, expect, it } from "vite-plus/test";

import type { DecisionChoiceResult } from "~/server/ai/decision-model";

import { evaluateVisualProductCandidates } from "./image-identification-ranking";

const source = { content_type: "image/jpeg", base64: "c3ludGhldGlj" } as const;
const candidate = (code: string, imageUrl: string | null) => ({
  productId: productShortcode.parse(code),
  name: `Synthetic ${code}`,
  imageUrl,
});
const choice = (selectedIndex: number | null): DecisionChoiceResult => ({
  selectedIndex,
  confidence: "high",
  probability: 0.8,
  ranked:
    selectedIndex === null ? [] : [{ index: selectedIndex, probability: 0.8 }],
});
const evaluate = (
  candidates: ReturnType<typeof candidate>[],
  decisions: (number | null)[] = [],
) =>
  evaluateVisualProductCandidates({
    source,
    candidates,
    decide: async () => choice(decisions.shift() ?? null),
    loadImage: async () => source,
  });

// Each abstention asks for a different next step, so they must stay distinct.
describe("visual identification coverage", () => {
  it("separates not retrieved from no independent reference", async () => {
    await expect(evaluate([])).resolves.toMatchObject({
      outcome: "no_candidates",
      coverage: { retrieved: 0, referenced: 0, state: "not_retrieved" },
    });
    // Only the source image depicts the Product, so the reader drops it.
    await expect(
      evaluate([candidate("PRD-4K7M", null), candidate("PRD-4K7N", null)]),
    ).resolves.toMatchObject({
      outcome: "no_candidates",
      coverage: {
        retrieved: 2,
        referenced: 0,
        state: "no_independent_reference",
      },
    });
  });

  it("records a compared-but-rejected search apart from a missing reference", async () => {
    const result = await evaluate(
      [candidate("PRD-4K7M", "https://example.test/a.jpg")],
      [0, null],
    );
    expect(result).toMatchObject({
      outcome: "no_match",
      candidates: [],
      coverage: { retrieved: 1, referenced: 1, state: "compared_but_rejected" },
    });
  });

  it("counts retrieved and referenced candidates on a suggestion", async () => {
    const result = await evaluate(
      [
        candidate("PRD-4K7M", null),
        candidate("PRD-4K7N", "https://example.test/b.jpg"),
      ],
      [0, 0],
    );
    expect(result.outcome).toBe("suggestions");
    expect(result.candidates.map((entry) => entry.productId)).toEqual([
      "PRD-4K7N",
    ]);
    expect(result.coverage).toEqual({ retrieved: 2, referenced: 1 });
  });

  it("explains the retained coverage without claiming an exhaustive search", () => {
    const base = imageIdentificationResult.parse({
      subject: "single_object",
      identityScope: "single_identity",
      category: "Synthetic produce",
      outcome: "no_match",
      candidates: [],
      considered: 3,
      truncated: false,
    });
    expect(
      describeImageIdentificationCoverage({
        ...base,
        outcome: "no_candidates",
        coverage: {
          retrieved: 3,
          referenced: 0,
          state: "no_independent_reference",
        },
      }),
    ).toEqual({
      reason:
        "Product candidates were retrieved, but none has an independent reference image to compare.",
      facts:
        "Category hint: Synthetic produce · 3 candidates retrieved · 0 with an independent reference",
    });
    // Observations retained before coverage existed keep their outcome only.
    expect(
      describeImageIdentificationCoverage({ ...base, outcome: "no_match" }),
    ).toEqual({ reason: null, facts: "Category hint: Synthetic produce" });
  });
});
