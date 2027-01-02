import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  attachFieldExplanationPresentation,
  buildFieldExplanationBlocks,
  buildFieldExplanationDraftActions,
  buildOriginSummaryLine,
} from "./field-explanation-blocks";

const spendingCategoryField = entityFieldModels.expense.fields.find(
  (field) => field.key === "spendingCategoryId",
)!;

const editableOverrideEnvelope: ReadableFieldEnvelope = {
  current: {
    assignment: {
      kind: "value",
      value: "SPC-1A2B",
      ownership: { kind: "record" },
    },
    controls: {
      kind: "editable",
      canConfirm: true,
      canSetNone: true,
      reset: {
        kind: "available",
        preview: {
          kind: "ready",
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "value", value: "SPC-1A2B" },
              provenance: {
                kind: "inherited",
                source: {
                  entityKind: "product",
                  entityId: "PRD-9K2M",
                  name: "Sketchbook",
                },
              },
            },
          },
        },
      },
    },
  },
  result: {
    kind: "live",
    decision: {
      outcome: { kind: "value", value: "SPC-1A2B" },
      provenance: { kind: "own", ownership: { kind: "record" } },
    },
  },
};

describe("field-explanation-blocks", () => {
  it("builds draft-staging actions with redundant reset preview description", () => {
    const actions = buildFieldExplanationDraftActions(
      spendingCategoryField,
      editableOverrideEnvelope,
    );
    expect(actions.every((action) => action.kind === "stagePatch")).toBe(true);
    const reset = actions.find((action) => action.mode === "useInherited");
    expect(reset?.label).toBe("Let Cubby decide");
    expect(reset?.description).toContain("Redundant override.");
    expect(reset?.description).toContain("Sketchbook");
    expect(actions.some((action) => action.mode === "setValue")).toBe(true);
  });

  it("omits draftActions when controls are readonly", () => {
    const readonlyEnvelope: ReadableFieldEnvelope = {
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: 42 },
          provenance: { kind: "computed" },
        },
      },
    };
    expect(
      buildFieldExplanationDraftActions(
        spendingCategoryField,
        readonlyEnvelope,
      ),
    ).toEqual([]);
  });

  it("builds quality checklist blocks grouped by tier with halved-score gate banner", () => {
    const qualityBreakdown: NonNullable<
      FieldExplanationOutput["qualityBreakdown"]
    > = {
      score: 40,
      passed: 1,
      missing: 1,
      exempt: 0,
      totalWeight: 5,
      earnedWeight: 2,
      halved: true,
      blankReason: null,
      status: "needs_data",
      scoreHalved: true,
      weightedScore: null,
      scoreCap: null,
      expectedWeight: 5,
      satisfiedWeight: 2,
      summary: "1 unresolved: Brand.",
      checks: [
        {
          check: "product_brand",
          label: "Brand",
          facet: "identity",
          kind: "missing",
          weight: 3,
          tier: "essential",
          scoreCap: 100,
          state: "gap",
          stateLabel: "Missing data",
          weightLabel: "Essential",
          scoreAfterExemption: 100,
          description: "Record the manufacturer or brand.",
          exceptionReasons: [
            { reason: "not_applicable", label: "Not applicable" },
          ],
        },
        {
          check: "product_category",
          label: "Category",
          facet: "classification",
          kind: "missing",
          weight: 2,
          tier: "core",
          scoreCap: 100,
          state: "satisfied",
          stateLabel: "Done",
          weightLabel: "Core",
          description: "Assign a product category.",
          exceptionReasons: [],
        },
      ],
    };

    const blocks = buildFieldExplanationBlocks({
      field: { key: "dataQuality", label: "Data quality", resolution: null },
      envelope: editableOverrideEnvelope,
      ruleDescription: "Quality rubric",
      qualityBreakdown,
      sources: [],
      truncated: false,
    });

    expect(blocks[0]).toMatchObject({ kind: "stats", title: "Quality checks" });
    expect(blocks[1]).toMatchObject({
      kind: "note",
      tone: "warning",
      strong: true,
    });
    expect(blocks[1]?.kind === "note" && blocks[1].text).toContain(
      "Essential check open: Brand — score halved",
    );
    const checklists = blocks.filter((block) => block.kind === "checklist");
    expect(checklists).toHaveLength(2);
    expect(checklists[0]?.items[0]).toMatchObject({
      id: "product_brand",
      state: "warning",
      value: "0/60 pts",
      badge: { label: "After exemption · 100/100" },
    });
  });

  it("formats origin summary lines matching Swift and Web copy", () => {
    const line = buildOriginSummaryLine(
      {
        holder: "cubby",
        apply: "auto",
        released: false,
        confidence: 0.92,
        at: null,
        keptAt: null,
        writer: null,
        fillOnly: false,
        guess: null,
      },
      editableOverrideEnvelope,
    );
    expect(line).toBe("Set by Cubby · 92% sure");
  });

  it("never emits raw shortcodes or UUIDs in stats, notes, or draftActions and emits entity predictions as records rows", () => {
    const categoryCode = testShortcode("spendingCategory", "art-supplies");
    const productCode = testShortcode("product", "sketchbook");
    const categoryEnvelope: ReadableFieldEnvelope = {
      ...editableOverrideEnvelope,
      current: {
        ...editableOverrideEnvelope.current,
        assignment: {
          kind: "value",
          value: categoryCode,
          ownership: { kind: "record" },
        },
        controls: {
          kind: "editable",
          canConfirm: true,
          canSetNone: true,
          reset: {
            kind: "available",
            preview: {
              kind: "ready",
              result: {
                kind: "live",
                decision: {
                  outcome: { kind: "value", value: categoryCode },
                  provenance: {
                    kind: "inherited",
                    source: {
                      entityKind: "product",
                      entityId: productCode,
                      name: "Sketchbook",
                    },
                  },
                },
              },
            },
          },
        },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: categoryCode },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      },
    };
    const blocks = buildFieldExplanationBlocks({
      field: spendingCategoryField,
      envelope: categoryEnvelope,
      ruleDescription: "Spending category",
      sources: [
        {
          label: "Category share",
          entity: { entityKind: "spendingCategory", entityId: categoryCode },
          value: { id: categoryCode, name: "Art supplies", amount: 18 },
        },
      ],
      origin: {
        holder: "open",
        apply: "review",
        released: false,
        confidence: null,
        at: null,
        keptAt: null,
        writer: null,
        fillOnly: false,
        guess: {
          suggestionId: "hash-1",
          fingerprint: "hash-1",
          value: categoryCode,
          confidence: 0.88,
          model: "gemini",
          runnerUp: null,
        },
      },
      truncated: false,
    });

    const stats = blocks.find((block) => block.kind === "stats");
    expect(stats).toMatchObject({
      kind: "stats",
      figures: expect.arrayContaining([
        expect.objectContaining({ id: "effectiveValue", text: "Art supplies" }),
        expect.objectContaining({ id: "assignment", text: "Art supplies" }),
      ]),
    });
    const figureTexts =
      stats?.kind === "stats" ? stats.figures.map((f) => f.text ?? "") : [];
    expect(
      figureTexts.every(
        (text) => !text.includes(categoryCode) && !text.includes(productCode),
      ),
    ).toBe(true);

    const predictionBlock = blocks.find(
      (block) => block.kind === "records" && block.key === "review-prediction",
    );
    expect(predictionBlock).toMatchObject({
      kind: "records",
      title: "Review prediction",
      rows: [
        {
          entity: "spendingCategory",
          id: categoryCode,
          title: "Art supplies",
          trailing: "gemini · 88% sure",
        },
      ],
    });

    const noteTexts = blocks
      .filter((block) => block.kind === "note")
      .map((block) => block.text);
    expect(
      noteTexts.every(
        (text) => !text.includes(categoryCode) && !text.includes(productCode),
      ),
    ).toBe(true);

    const uuidBlocks = buildFieldExplanationBlocks({
      field: spendingCategoryField,
      envelope: {
        current: {
          assignment: {
            kind: "value",
            value: "00000000-0000-4000-8000-000000000077",
            ownership: { kind: "record" },
          },
          controls: { kind: "readonly", reason: "computed" },
        },
        result: {
          kind: "live",
          decision: {
            outcome: {
              kind: "value",
              value: ["m18", "brushless"],
            },
            provenance: { kind: "computed" },
          },
        },
      },
      ruleDescription: "Computed tags",
      sources: [],
      origin: {
        holder: "open",
        apply: "offer",
        released: false,
        confidence: null,
        at: null,
        keptAt: null,
        writer: null,
        fillOnly: false,
        guess: {
          suggestionId: "hash-2",
          fingerprint: "hash-2",
          value: "00000000-0000-4000-8000-000000000077",
          confidence: 0.75,
          runnerUp: null,
        },
      },
      truncated: false,
    });

    const uuidStats = uuidBlocks.find((block) => block.kind === "stats");
    expect(uuidStats).toMatchObject({
      kind: "stats",
      figures: expect.arrayContaining([
        expect.objectContaining({
          id: "effectiveValue",
          text: "m18, brushless",
        }),
        expect.objectContaining({ id: "assignment", text: "Set here" }),
      ]),
    });
    const uuidNoteTexts = uuidBlocks
      .filter((block) => block.kind === "note")
      .map((block) => block.text);
    expect(
      uuidNoteTexts.every(
        (text) => !text.includes("00000000-0000-4000-8000-000000000077"),
      ),
    ).toBe(true);
  });

  it("attaches blocks and draftActions with shared entity name lookup", () => {
    const categoryCode = testShortcode("spendingCategory", "studio-tools");
    const output: FieldExplanationOutput = {
      subject: {
        entityKind: "expense",
        entityId: testShortcode("expense", "sample-1"),
      },
      field: "spendingCategoryId",
      label: "Spending category",
      evaluatedAt: "2026-09-20T12:00:00.000Z",
      envelope: {
        ...editableOverrideEnvelope,
        current: {
          ...editableOverrideEnvelope.current,
          assignment: {
            kind: "value",
            value: categoryCode,
            ownership: { kind: "record" },
          },
        },
        result: {
          kind: "live",
          decision: {
            outcome: { kind: "value", value: categoryCode },
            provenance: { kind: "own", ownership: { kind: "record" } },
          },
        },
      },
      rule: {
        id: "spendingCategoryId",
        revision: 1,
        description: "Spending category rule",
      },
      sources: [
        {
          label: "Category share",
          entity: { entityKind: "spendingCategory", entityId: categoryCode },
          value: { id: categoryCode, name: "Studio tools", amount: 12 },
        },
      ],
      truncated: false,
      actions: [],
    };
    const attached = attachFieldExplanationPresentation(
      spendingCategoryField,
      output,
    );
    expect(attached.blocks?.some((b) => b.kind === "stats")).toBe(true);
    expect(attached.draftActions?.some((a) => a.mode === "useInherited")).toBe(
      true,
    );
    const stats = attached.blocks?.find((b) => b.kind === "stats");
    expect(stats).toMatchObject({
      kind: "stats",
      figures: expect.arrayContaining([
        expect.objectContaining({ id: "effectiveValue", text: "Studio tools" }),
      ]),
    });
  });
});
