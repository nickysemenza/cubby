import { z } from "zod";
import { describe, expect, it } from "vite-plus/test";
import {
  normalizeRecipeFlowAiPlan,
  recipeFlowAiPlanSchema,
  recipeFlowGenerateInputSchema,
  recipeFlowPlanSchema,
  recipeFlowAnnotationSchema,
} from "./recipe-flow";

const sectionId = "00000000-0000-4000-8000-000000000001";
const usageId = "00000000-0000-4000-8000-000000000002";

describe("recipeFlowPlanSchema", () => {
  it("keeps annotation bounds and unknown-key stripping when sharing annotation kinds", () => {
    // Sharing the provider's enum must not loosen the canonical annotation
    // object to the provider's unconstrained text contract.
    expect(
      recipeFlowAnnotationSchema.parse({
        kind: "cue",
        text: "Golden",
        extra: true,
      }),
    ).toEqual({ kind: "cue", text: "Golden" });
    expect(
      recipeFlowAnnotationSchema.safeParse({ kind: "cue", text: "" }).success,
    ).toBe(false);
    expect(
      recipeFlowAnnotationSchema.safeParse({
        kind: "cue",
        text: "x".repeat(161),
      }).success,
    ).toBe(false);
    expect(
      recipeFlowAnnotationSchema.safeParse({ kind: "unknown", text: "Golden" })
        .success,
    ).toBe(false);
  });

  it("parses the versioned provider output shape", () => {
    const result = recipeFlowPlanSchema.parse({
      schemaVersion: 1,
      setup: [],
      sources: [{ id: "flour", kind: "usage", usageId, role: null }],
      operations: [
        {
          id: "mix",
          label: "mix",
          outputLabel: "batter",
          inputs: [{ kind: "source", id: "flour" }],
          instructionRefs: [{ sectionId, instructionIndex: 0 }],
          annotations: [],
        },
      ],
      outputOperationIds: ["mix"],
      walkthrough: {
        overview: "Mix the batter, then bake it.",
        stops: [
          {
            id: "make-batter",
            title: "Make the batter",
            explanation:
              "This combines the recipe's only ingredient before baking.",
            operationIds: ["mix"],
          },
        ],
      },
    });

    expect(result.outputOperationIds).toEqual(["mix"]);
    expect(result.walkthrough?.stops[0]?.operationIds).toEqual(["mix"]);
  });

  it.each([
    {
      id: "Mix Batter",
      inputs: [{ kind: "source", id: "flour" }],
      field: "id",
    },
    { id: "mix", inputs: [], field: "inputs" },
  ])(
    "rejects invalid operation $field independently",
    ({ id, inputs, field }) => {
      const result = recipeFlowPlanSchema.safeParse({
        schemaVersion: 1,
        setup: [],
        sources: [{ id: "flour", kind: "usage", usageId, role: null }],
        operations: [
          {
            id,
            label: "mix",
            outputLabel: null,
            inputs,
            instructionRefs: [{ sectionId, instructionIndex: 0 }],
            annotations: [],
          },
        ],
        outputOperationIds: ["mix"],
      });
      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ path: ["operations", 0, field] }),
      );
    },
  );
});

describe("recipeFlowAiPlanSchema", () => {
  it("emits an Anthropic-compatible provider schema", () => {
    const jsonSchema = JSON.stringify(z.toJSONSchema(recipeFlowAiPlanSchema));

    expect(jsonSchema).not.toContain('"oneOf"');
    expect(jsonSchema).not.toContain('"minimum"');
    expect(jsonSchema).not.toContain('"maximum"');
  });

  it("normalizes the flat provider source shape into the canonical plan", () => {
    const result = normalizeRecipeFlowAiPlan(
      recipeFlowAiPlanSchema.parse({
        schemaVersion: 1,
        setup: [],
        sources: [
          {
            id: "flour",
            kind: "usage",
            usageId,
            role: null,
            label: null,
            instructionRefs: [],
          },
        ],
        operations: [
          {
            id: "mix",
            label: "mix",
            outputLabel: "batter",
            inputs: [{ kind: "source", id: "flour" }],
            instructionRefs: [{ sectionId, instructionIndex: 0 }],
            annotations: [],
          },
        ],
        outputOperationIds: ["mix"],
      }),
    );

    expect(result.sources).toEqual([
      { id: "flour", kind: "usage", usageId, role: null },
    ]);
  });

  it("keeps a provider walkthrough when it is present", () => {
    const result = normalizeRecipeFlowAiPlan(
      recipeFlowAiPlanSchema.parse({
        schemaVersion: 1,
        setup: [],
        sources: [
          {
            id: "flour",
            kind: "usage",
            usageId,
            role: null,
            label: null,
            instructionRefs: [],
          },
        ],
        operations: [
          {
            id: "mix",
            label: "mix",
            outputLabel: "batter",
            inputs: [{ kind: "source", id: "flour" }],
            instructionRefs: [{ sectionId, instructionIndex: 0 }],
            annotations: [],
          },
        ],
        outputOperationIds: ["mix"],
        walkthrough: {
          overview: "Make the batter.",
          stops: [
            {
              id: "make-batter",
              title: "Make the batter",
              explanation:
                "This brings the flour together as the recipe directs.",
              operationIds: ["mix"],
            },
          ],
        },
      }),
    );

    expect(result.walkthrough?.overview).toBe("Make the batter.");
  });
});

describe("recipeFlowGenerateInputSchema", () => {
  it("defaults force and trims guidance", () => {
    expect(
      recipeFlowGenerateInputSchema.parse({
        id: "RCP-2345",
        guidance: "  keep sauce separate  ",
      }),
    ).toMatchObject({
      force: false,
      guidance: "keep sauce separate",
    });
  });
});
