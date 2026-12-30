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
      [null],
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
      [0],
    );
    expect(result.outcome).toBe("suggestions");
    expect(result.candidates.map((entry) => entry.productId)).toEqual([
      "PRD-4K7N",
    ]);
    expect(result.coverage).toEqual({ retrieved: 2, referenced: 1 });
  });

  // The model answers by position, so a dropped reference must not shift Products.
  it("keeps each answer on its own Product when a reference can't be read", async () => {
    const result = await evaluateVisualProductCandidates({
      source,
      candidates: ["PRD-4K7M", "PRD-4K7N", "PRD-4K7P"].map((code) =>
        candidate(code, `https://example.test/${code}.jpg`),
      ),
      decide: async ({ choices }) => {
        expect(choices).toEqual([
          "Image 2: Synthetic PRD-4K7N",
          "Image 3: Synthetic PRD-4K7P",
        ]);
        return choice(1);
      },
      loadImage: async (url) => {
        if (url.includes("PRD-4K7M")) throw new Error("Synthetic bad image");
        return source;
      },
    });
    expect(result.candidates.map((entry) => entry.productId)).toEqual([
      "PRD-4K7P",
    ]);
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
    expect(describeImageIdentificationCoverage(base)).toEqual({
      reason: null,
      facts: "Category hint: Synthetic produce",
    });
  });

  it("compares reference images when a large-roster text shortlist abstains", async () => {
    const codes = [
      "PRD-4K7M",
      "PRD-4K7N",
      "PRD-4K7P",
      "PRD-4K7Q",
      "PRD-4K7R",
      "PRD-4K7S",
      "PRD-4K7T",
      "PRD-4K7V",
      "PRD-4K7W",
    ];
    const candidates = codes.map((code) =>
      candidate(code, `https://example.test/${code}.jpg`),
    );
    const loadedUrls: string[] = [];
    const decisions = [null, null];
    const rejected = await evaluateVisualProductCandidates({
      source,
      candidates,
      decide: async () => choice(decisions.shift() ?? null),
      loadImage: async (url) => {
        loadedUrls.push(url);
        return source;
      },
    });
    expect(loadedUrls).toHaveLength(8);
    expect(rejected).toMatchObject({
      outcome: "no_match",
      candidates: [],
      coverage: { retrieved: 9, referenced: 9, state: "compared_but_rejected" },
    });

    const loadedForMatch: string[] = [];
    const matchDecisions = [null, 0];
    const matched = await evaluateVisualProductCandidates({
      source,
      candidates,
      decide: async () => choice(matchDecisions.shift() ?? null),
      loadImage: async (url) => {
        loadedForMatch.push(url);
        return source;
      },
    });
    expect(loadedForMatch).toHaveLength(8);
    expect(matched.outcome).toBe("suggestions");
    expect(matched.candidates.map((entry) => entry.productId)).toEqual([
      "PRD-4K7M",
    ]);
  });
});
