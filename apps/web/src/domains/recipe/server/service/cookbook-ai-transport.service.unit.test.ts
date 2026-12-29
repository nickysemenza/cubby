import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type RunId,
  type RunShortcode,
  userId,
} from "@cubby/schemas/identifiers";
import {
  DECISION_MODEL,
  FAST_MODEL,
  FAST_VISION_DECISION_MODEL,
  STANDARD_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import type {
  DecisionChoiceArgs,
  DecisionChoiceResult,
} from "~/server/ai/decision-model";
import {
  COOKBOOK_EXTRACT_SPANS_ESCALATION_FEATURE,
  COOKBOOK_EXTRACT_SPANS_FEATURE,
  COOKBOOK_IMAGE_TRIAGE_FEATURE,
} from "~/server/ai/policy/features";
import {
  cookbookSpansPayloadSchema,
  type CookbookSpansPayload,
} from "~/server/ai/policy/prompts/cookbook-extract";
import {
  RESPOND_TOOL_NAME,
  runStructuredFeature,
  type StructuredRunPorts,
} from "~/server/ai/run-feature";
import type { Database } from "~/server/db";

import {
  COOKBOOK_IMAGE_PRIMARY_MODEL,
  type CookbookAiTransportPorts,
  finishCookbookExtractionRun,
  runCookbookDecision,
  runCookbookStructuredExtraction,
  startCookbookExtractionRun,
} from "./cookbook-ai-transport.service";

const SYNTHETIC_RUN_ID = parseEntityId(
  "run",
  "00000000-0000-4000-8000-000000000101",
);
const SYNTHETIC_RUN_SHORTCODE = parseShortcodeFor("run", "RUN-CBK2");
const SYNTHETIC_DB = {} as Database;
const SYNTHETIC_ACTOR: ActorContext = {
  userId: userId.parse("synthetic-user-1"),
  channel: "web",
  oauthClientId: null,
  deviceId: null,
  deviceInstallId: null,
  agentId: null,
  runId: null,
};

function makeChoiceResult(
  selectedIndex: number | null,
  probability: number,
): DecisionChoiceResult {
  return {
    selectedIndex,
    probability,
    confidence:
      probability >= 0.85 ? "high" : probability >= 0.6 ? "medium" : "low",
    ranked:
      selectedIndex === null ? [] : [{ index: selectedIndex, probability }],
  };
}

function createPorts(
  overrides: Partial<CookbookAiTransportPorts> = {},
): CookbookAiTransportPorts {
  return {
    startRun: vi.fn(async () => ({
      id: SYNTHETIC_RUN_ID,
      runId: SYNTHETIC_RUN_SHORTCODE,
    })),
    finishRun: vi.fn(async () => ({ ok: true as const })),
    resolveRunId: vi.fn(
      async (
        _db: Database,
        _actor: ActorContext,
        _code: RunShortcode,
      ): Promise<RunId> => SYNTHETIC_RUN_ID,
    ),
    runDecisionChoice: vi.fn(async () => makeChoiceResult(0, 0.95)),
    runStructuredFeature: vi.fn(async (_spec, _req, ctx) => {
      ctx.onAnswered?.(FAST_MODEL);
      return {
        items: [
          {
            kind: "recipe" as const,
            title: [[0, 0]],
            sections: [{ ingredients: [[1, 3]], steps: [[4, 5]] }],
          },
        ],
      };
    }),
    ...overrides,
  };
}

describe("cookbook-ai-transport.service", () => {
  it("keeps cookbook-spans-v2 JSON Schema provider-safe", () => {
    expect(COOKBOOK_IMAGE_TRIAGE_FEATURE.model).toBe(
      COOKBOOK_IMAGE_PRIMARY_MODEL,
    );

    const jsonSchema = z.toJSONSchema(cookbookSpansPayloadSchema);
    expect(JSON.stringify(jsonSchema)).not.toContain("prefixItems");
    const roundTripped = z.fromJSONSchema(jsonSchema);
    const sample: CookbookSpansPayload = {
      items: [
        {
          kind: "recipe",
          title: [[0, 1]],
          recipe_yield: [[2, 2]],
          times: { prep: [[3, 3]], total: [[4, 4]] },
          sections: [
            { name: [[5, 5]], ingredients: [[6, 10]], steps: [[11, 14]] },
          ],
          notes: [[15, 16]],
          photos: [[17, 17]],
        },
      ],
      captions: [[18, 18]],
      chapter_headings: [[0, 0]],
    };
    expect(roundTripped.parse(sample)).toEqual(sample);
  });

  it("starts and finishes a cookbook extraction file_import Run", async () => {
    const ports = createPorts();

    const started = await startCookbookExtractionRun(
      SYNTHETIC_DB,
      SYNTHETIC_ACTOR,
      {
        sourceLabel: "synthetic-cookbook.epub",
        title: "Synthetic Baking",
        sha256: "a".repeat(64),
      },
      ports,
    );
    expect(started).toEqual({ runId: SYNTHETIC_RUN_SHORTCODE });
    expect(ports.startRun).toHaveBeenCalledWith(SYNTHETIC_DB, SYNTHETIC_ACTOR, {
      sourceLabel: "synthetic-cookbook.epub",
      title: "Synthetic Baking",
      sha256: "a".repeat(64),
    });

    const finished = await finishCookbookExtractionRun(
      SYNTHETIC_DB,
      SYNTHETIC_ACTOR,
      {
        runId: SYNTHETIC_RUN_SHORTCODE,
        status: "completed",
        summary: "Extracted 42 recipes",
      },
      ports,
    );
    expect(finished).toEqual({ ok: true });
    expect(ports.finishRun).toHaveBeenCalledWith(
      SYNTHETIC_DB,
      SYNTHETIC_ACTOR,
      {
        runId: SYNTHETIC_RUN_SHORTCODE,
        status: "completed",
        summary: "Extracted 42 recipes",
      },
    );
  });

  describe("triage_section", () => {
    const baseSection = {
      kind: "triage_section" as const,
      runId: SYNTHETIC_RUN_SHORTCODE,
      doc_index: 4,
      doc_path: "OEBPS/text/ch04.xhtml",
      first_line: 120,
      line_count: 80,
      char_count: 3400,
      quantity_lines: 10,
      has_yield: true,
      headings: ["Roasted Carrots"],
      preview: "Serves 4\n2 lb carrots\n2 tbsp olive oil",
    };

    it("uses DECISION_MODEL without escalating when confidence is above 0.85", async () => {
      const calls: DecisionChoiceArgs[] = [];
      const ports = createPorts({
        runDecisionChoice: vi.fn(async (args) => {
          calls.push(args);
          return makeChoiceResult(0, 0.93);
        }),
      });

      const out = await runCookbookDecision(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        baseSection,
        ports,
      );

      expect(out).toEqual({ kind: "section", class: "single_recipe" });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.decisionModel).toBe(DECISION_MODEL);
      expect(calls[0]?.usage.runId).toBe(SYNTHETIC_RUN_ID);
      expect(calls[0]?.usage.interactive).toBe(false);
    });

    it("escalates probabilities in [0.40, 0.85] from DECISION_MODEL to VISION_DECISION_MODEL", async () => {
      const calls: DecisionChoiceArgs[] = [];
      const ports = createPorts({
        runDecisionChoice: vi.fn(async (args) => {
          calls.push(args);
          if (calls.length === 1) return makeChoiceResult(2, 0.62);
          return makeChoiceResult(1, 0.91);
        }),
      });

      const out = await runCookbookDecision(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        baseSection,
        ports,
      );

      expect(out).toEqual({ kind: "section", class: "multi_recipe" });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.decisionModel).toBe(DECISION_MODEL);
      expect(calls[1]?.decisionModel).toBe(VISION_DECISION_MODEL);
      expect(calls[1]?.usage.operation).toBe(
        "cookbook.triage_section.escalate",
      );
      expect(calls[1]?.usage.runId).toBe(SYNTHETIC_RUN_ID);
    });
    it("keeps a usable section choice when escalation abstains", async () => {
      const runDecisionChoice = vi
        .fn()
        .mockResolvedValueOnce(makeChoiceResult(1, 0.62))
        .mockResolvedValueOnce(makeChoiceResult(null, 0));
      await expect(
        runCookbookDecision(
          { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
          baseSection,
          createPorts({ runDecisionChoice }),
        ),
      ).resolves.toEqual({ kind: "section", class: "multi_recipe" });
      expect(runDecisionChoice).toHaveBeenCalledTimes(2);
    });
  });

  describe("triage_image", () => {
    const baseImage = {
      kind: "triage_image" as const,
      runId: SYNTHETIC_RUN_SHORTCODE,
      path: "OEBPS/images/dish01.jpg",
      mime: "image/jpeg",
      alt: "Plated roasted carrots",
      caption: null,
      item_title: "Roasted Carrots",
      imageBase64: Buffer.from("synthetic-jpeg-bytes").toString("base64"),
      imageMime: "image/jpeg",
    };

    it("routes to CHAT_CLASSIFIER_MODEL primary with embedded image and never DECISION_MODEL", async () => {
      const calls: DecisionChoiceArgs[] = [];
      const ports = createPorts({
        runDecisionChoice: vi.fn(async (args) => {
          calls.push(args);
          return makeChoiceResult(0, 0.97);
        }),
      });

      const out = await runCookbookDecision(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        baseImage,
        ports,
      );

      expect(out).toEqual({ kind: "image", class: "finished_dish" });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.decisionModel).toBe(COOKBOOK_IMAGE_PRIMARY_MODEL);
      expect(calls[0]?.decisionModel).not.toBe(DECISION_MODEL);
      expect(calls[0]?.images).toEqual([
        { content_type: "image/jpeg", base64: baseImage.imageBase64 },
      ]);
      expect(calls[0]?.usage.runId).toBe(SYNTHETIC_RUN_ID);
    });

    it("falls back to FAST_VISION_DECISION_MODEL and then VISION_DECISION_MODEL when primary fails, never DECISION_MODEL", async () => {
      const calls: DecisionChoiceArgs[] = [];
      const ports = createPorts({
        runDecisionChoice: vi.fn(async (args) => {
          calls.push(args);
          if (args.decisionModel === COOKBOOK_IMAGE_PRIMARY_MODEL) {
            throw new Error("synthetic openai decision outage");
          }
          if (args.decisionModel === FAST_VISION_DECISION_MODEL) {
            return makeChoiceResult(1, 0.89);
          }
          return makeChoiceResult(2, 0.88);
        }),
      });

      const out = await runCookbookDecision(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        baseImage,
        ports,
      );

      expect(out).toEqual({ kind: "image", class: "process_step" });
      expect(calls.map((c) => c.decisionModel)).toEqual([
        COOKBOOK_IMAGE_PRIMARY_MODEL,
        FAST_VISION_DECISION_MODEL,
      ]);
      expect(calls.every((c) => c.decisionModel !== DECISION_MODEL)).toBe(true);
    });

    it("takes the third vision result when the earlier rungs abstain", async () => {
      const runDecisionChoice = vi
        .fn()
        .mockResolvedValueOnce(makeChoiceResult(null, 0))
        .mockResolvedValueOnce(makeChoiceResult(null, 0))
        .mockResolvedValueOnce(makeChoiceResult(2, 0.97));
      await expect(
        runCookbookDecision(
          { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
          baseImage,
          createPorts({ runDecisionChoice }),
        ),
      ).resolves.toEqual({ kind: "image", class: "decorative_or_logo" });
      expect(runDecisionChoice).toHaveBeenCalledTimes(3);
    });

    it("still uses CHAT_CLASSIFIER_MODEL (never DECISION_MODEL) when imageBase64 is omitted", async () => {
      const calls: DecisionChoiceArgs[] = [];
      const ports = createPorts({
        runDecisionChoice: vi.fn(async (args) => {
          calls.push(args);
          return makeChoiceResult(2, 0.94);
        }),
      });

      const { imageBase64: _b, imageMime: _m, ...metadataOnly } = baseImage;
      const out = await runCookbookDecision(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        metadataOnly,
        ports,
      );

      expect(out).toEqual({ kind: "image", class: "decorative_or_logo" });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.decisionModel).toBe(COOKBOOK_IMAGE_PRIMARY_MODEL);
      expect(calls[0]?.images).toBeUndefined();
    });

    it("drops oversized (> 4 MiB) triage images and falls back to metadata-only classification", async () => {
      const calls: DecisionChoiceArgs[] = [];
      const ports = createPorts({
        runDecisionChoice: vi.fn(async (args) => {
          calls.push(args);
          return makeChoiceResult(0, 0.91);
        }),
      });
      const oversizedBase64 = Buffer.alloc(
        4 * 1024 * 1024 + 4096,
        0xaa,
      ).toString("base64");

      const out = await runCookbookDecision(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        {
          ...baseImage,
          imageBase64: oversizedBase64,
          imageMime: "image/jpeg",
        },
        ports,
      );

      expect(out).toEqual({ kind: "image", class: "finished_dish" });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.decisionModel).toBe(COOKBOOK_IMAGE_PRIMARY_MODEL);
      expect(calls[0]?.images).toBeUndefined();
    });
  });

  describe("qa_chunk", () => {
    const baseQa = {
      kind: "qa_chunk" as const,
      runId: SYNTHETIC_RUN_SHORTCODE,
      chunk_id: "k003",
      chunk_index: 3,
      lines: 180,
      chars: 9_200,
      recipes: 2,
      items: 2,
      ingredient_lines: 16,
      step_lines: 10,
      ignored_quantity_lines: 5,
      flags: ["missing_nav_title"],
      titles: ["Roasted Carrots", "Herb Oil"],
    };

    it("escalates ambiguous QA scores in [0.40, 0.85] from DECISION_MODEL to VISION_DECISION_MODEL", async () => {
      const calls: DecisionChoiceArgs[] = [];
      const ports = createPorts({
        runDecisionChoice: vi.fn(async (args) => {
          calls.push(args);
          if (calls.length === 1) return makeChoiceResult(0, 0.52);
          return makeChoiceResult(1, 0.9);
        }),
      });

      const out = await runCookbookDecision(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        baseQa,
        ports,
      );

      expect(out).toEqual({ kind: "qa", verdict: "escalate" });
      expect(calls.map((c) => c.decisionModel)).toEqual([
        DECISION_MODEL,
        VISION_DECISION_MODEL,
      ]);
      expect(calls[0]?.usage.runId).toBe(SYNTHETIC_RUN_ID);
      expect(calls[1]?.usage.runId).toBe(SYNTHETIC_RUN_ID);
    });
  });

  describe("runCookbookStructuredExtraction", () => {
    it("routes FAST_MODEL to COOKBOOK_EXTRACT_SPANS_FEATURE with interactive: false (Flex) and runId", async () => {
      const captured: Array<{
        spec: Parameters<CookbookAiTransportPorts["runStructuredFeature"]>[0];
        ctx: Parameters<CookbookAiTransportPorts["runStructuredFeature"]>[2];
      }> = [];
      const ports = createPorts({
        runStructuredFeature: vi.fn(async (spec, _request, ctx) => {
          captured.push({ spec, ctx });
          ctx.onAnswered?.(FAST_MODEL);
          ctx.onUsage?.({
            inputTokens: 1200,
            outputTokens: 340,
            cacheReadTokens: 800,
            cacheWriteTokens: 0,
          });
          return {
            items: [
              {
                kind: "recipe" as const,
                title: [[0, 0]],
                sections: [{ ingredients: [[1, 2]], steps: [[3, 4]] }],
              },
            ],
          };
        }),
      });

      const out = await runCookbookStructuredExtraction(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        {
          runId: SYNTHETIC_RUN_SHORTCODE,
          model: FAST_MODEL,
          system: "Synthetic system prompt",
          user: "0: Soup\n1: 1 cup broth",
          toolName: "emit_items",
          maxTokens: 12_000,
          reasoning: "off",
        },
        ports,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0]?.spec.feature).toBe(
        COOKBOOK_EXTRACT_SPANS_FEATURE.feature,
      );
      expect(captured[0]?.spec.tier).toBe("fast");
      expect(captured[0]?.spec.model).toBe(FAST_MODEL);
      expect(captured[0]?.spec.effort).toBe("none");
      expect(captured[0]?.spec.maxTokens).toBe(12_000);
      expect(captured[0]?.ctx.interactive).toBe(false);
      expect(captured[0]?.ctx.runId).toBe(SYNTHETIC_RUN_ID);
      expect(captured[0]?.ctx.minTier).toBeUndefined();
      expect(out.actual_model).toBe(FAST_MODEL);
      expect(out.truncated).toBe(false);
      expect(out.usage).toEqual({
        input_tokens: 1200,
        output_tokens: 340,
        cache_read_tokens: 800,
        cache_write_tokens: 0,
      });
      expect(out.input).toEqual({
        items: [
          {
            kind: "recipe",
            title: [[0, 0]],
            sections: [{ ingredients: [[1, 2]], steps: [[3, 4]] }],
          },
        ],
      });
    });

    it("routes STANDARD_MODEL escalation requests to COOKBOOK_EXTRACT_SPANS_ESCALATION_FEATURE with interactive: false", async () => {
      const captured: Array<{
        spec: Parameters<CookbookAiTransportPorts["runStructuredFeature"]>[0];
        ctx: Parameters<CookbookAiTransportPorts["runStructuredFeature"]>[2];
      }> = [];
      const ports = createPorts({
        runStructuredFeature: vi.fn(async (spec, _request, ctx) => {
          captured.push({ spec, ctx });
          ctx.onAnswered?.(STANDARD_MODEL);
          return {
            items: [
              {
                kind: "recipe" as const,
                title: [[0, 0]],
                sections: [{ ingredients: [[1, 5]], steps: [[6, 9]] }],
              },
            ],
          };
        }),
      });

      const out = await runCookbookStructuredExtraction(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        {
          runId: SYNTHETIC_RUN_SHORTCODE,
          model: STANDARD_MODEL,
          system: "Synthetic system prompt",
          user: "0: Tart\n1: 200 g flour",
          toolName: "emit_items",
          maxTokens: 20_000,
          reasoning: "medium",
        },
        ports,
      );

      expect(captured).toHaveLength(1);
      expect(captured[0]?.spec.feature).toBe(
        COOKBOOK_EXTRACT_SPANS_ESCALATION_FEATURE.feature,
      );
      expect(captured[0]?.spec.tier).toBe("standard");
      expect(captured[0]?.spec.model).toBe(STANDARD_MODEL);
      expect(captured[0]?.spec.effort).toBe("medium");
      // Clamped to feature ceiling (16_384).
      expect(captured[0]?.spec.maxTokens).toBe(16_384);
      expect(captured[0]?.ctx.interactive).toBe(false);
      expect(captured[0]?.ctx.runId).toBe(SYNTHETIC_RUN_ID);
      expect(captured[0]?.ctx.minTier).toBe("standard");
      expect(captured[0]?.ctx.operation).toBe(
        "cookbook.extract_spans.escalate",
      );
      expect(out.actual_model).toBe(STANDARD_MODEL);
      expect(out.truncated).toBe(false);
      expect(Object.hasOwn(out, "usage")).toBe(false);
    });

    it("starts escalation on standard tier (never fast) and propagates real token usage from runStructuredFeature", async () => {
      const requestedModels: string[] = [];
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const samplePayload = {
        items: [
          {
            kind: "recipe" as const,
            title: [[0, 0]],
            sections: [{ ingredients: [[1, 2]], steps: [[3, 4]] }],
          },
        ],
      };
      const scripted = fauxAssistantMessage(
        fauxToolCall(RESPOND_TOOL_NAME, samplePayload),
        { stopReason: "toolUse" },
      );
      scripted.usage = {
        ...scripted.usage,
        input: 2400,
        output: 610,
        cacheRead: 1100,
        cacheWrite: 150,
        totalTokens: 4260,
      };
      faux.setResponses([scripted]);

      const structuredPorts: StructuredRunPorts = {
        callTarget: (model) => ({
          model: faux.getModel(),
          complete: async (context, options) => {
            requestedModels.push(model);
            const msg = await models.complete(
              faux.getModel(),
              context,
              options,
            );
            return {
              ...msg,
              model,
              usage: {
                ...msg.usage,
                input: 2400,
                output: 610,
                cacheRead: 1100,
                cacheWrite: 150,
                totalTokens: 4260,
              },
            };
          },
        }),
      };

      const ports = createPorts({
        runStructuredFeature: (spec, request, ctx) =>
          runStructuredFeature(
            spec,
            request,
            { ...ctx, db: undefined },
            structuredPorts,
          ),
      });

      const out = await runCookbookStructuredExtraction(
        { db: SYNTHETIC_DB, actorContext: SYNTHETIC_ACTOR },
        {
          runId: SYNTHETIC_RUN_SHORTCODE,
          model: STANDARD_MODEL,
          system: "Synthetic escalation system prompt",
          user: "0: Curry\n1: 1 tbsp spice",
          toolName: "emit_items",
          maxTokens: 16_000,
          reasoning: "low",
        },
        ports,
      );

      expect(requestedModels).toEqual([STANDARD_MODEL]);
      expect(requestedModels).not.toContain(FAST_MODEL);
      expect(out.actual_model).toBe(STANDARD_MODEL);
      expect(out.truncated).toBe(false);
      expect(out.usage).toEqual({
        input_tokens: 2400,
        output_tokens: 610,
        cache_read_tokens: 1100,
        cache_write_tokens: 150,
      });
    });
  });
});
