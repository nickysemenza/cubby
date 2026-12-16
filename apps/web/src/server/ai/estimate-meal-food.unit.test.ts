import { readFileSync } from "node:fs";

import { mealFoodEstimateInput } from "@cubby/schemas/ai";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type Context,
  type ImageContent,
  type JsonObject,
  type ModelsApiStreamOptions,
  type TextContent,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vite-plus/test";

import { aiContract } from "~/domains/ai/ai.contract";
import * as directAnswer from "~/server/ai/direct-answer";
import type { GatewayCallOptions } from "~/server/ai/gateway";
import * as modelMedia from "~/server/ai/model-media";
import {
  AI_FEATURES,
  MEAL_FOOD_ESTIMATE_FEATURE,
} from "~/server/ai/policy/features";
import * as responseCache from "~/server/ai/response-cache";
import * as runFeature from "~/server/ai/run-feature";
import {
  planStructuredRun,
  RESPOND_TOOL_NAME,
  type StructuredRunPorts,
} from "~/server/ai/run-feature";
import { createDatabase } from "~/server/db/database-runtime";

import { estimateMealFood } from "./estimate-meal-food";

const syntheticJpeg = readFileSync(
  new URL("../../../tests/e2e/fixtures/synthetic-white.jpg", import.meta.url),
);
const syntheticJpegBase64 = syntheticJpeg.toString("base64");

const syntheticPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOtQAAAAASUVORK5CYII=";

const throwingDb = createDatabase(() => {
  throw new Error("meal food estimate tests never touch the database");
});

function respondWith(args: JsonObject): AssistantMessage {
  return fauxAssistantMessage(fauxToolCall(RESPOND_TOOL_NAME, args), {
    stopReason: "toolUse",
  });
}

interface CapturedCall {
  model: string;
  call: GatewayCallOptions;
  context: Context;
}

function fakePorts(responses: readonly AssistantMessage[]) {
  const calls: CapturedCall[] = [];
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([...responses]);
  const ports: StructuredRunPorts = {
    callTarget: (model, call) => ({
      model: faux.getModel(),
      complete: async (context, options) => {
        calls.push({ model, call, context });
        return models.complete(
          faux.getModel(),
          context,
          options as ModelsApiStreamOptions<string>,
        );
      },
    }),
  };
  return { calls, ports };
}

describe("ai.estimateMealFood contract & policy", () => {
  it("exposes a view mutation with native method estimateMealFood and no MCP tool exposure", () => {
    expect(aiContract.exposure).toBe("view");
    const op = aiContract.ops.estimateMealFood;
    expect(op.kind).toBe("mutation");
    expect(op.exposure).toBeUndefined();
    expect(op.native).toEqual({ method: "estimateMealFood" });
    expect(op.invalidates).toEqual([]);
    expect(op.note).toBeTruthy();
  });

  it("registers MEAL_FOOD_ESTIMATE_FEATURE with caching and payload logging disabled", () => {
    expect(AI_FEATURES).toContain(MEAL_FOOD_ESTIMATE_FEATURE);
    expect(MEAL_FOOD_ESTIMATE_FEATURE.feature).toBe("meal-food-estimate");
    expect(MEAL_FOOD_ESTIMATE_FEATURE.cache).toBe(false);
    expect(MEAL_FOOD_ESTIMATE_FEATURE.collectPayload).toBe(false);

    const plan = planStructuredRun(MEAL_FOOD_ESTIMATE_FEATURE, {
      interactive: true,
      operation: "estimateMealFood",
      ownAsk: true,
    });
    expect(plan.call.skipCache).toBe(true);
    expect(plan.call.cacheTtlSeconds).toBeUndefined();
    expect(plan.call.collectPayload).toBe(false);
    expect(plan.call.flex).toBe(false);
    expect(plan.call.requestTimeoutMs).toBe(30_000);
    expect(plan.call.metadata).toEqual({
      feature: "meal-food-estimate",
      operation: "estimateMealFood",
    });
    expect(plan.funded).toBeDefined();
  });

  it("enforces at least one of description or jpegBase64 at the schema boundary", () => {
    expect(mealFoodEstimateInput.safeParse({}).success).toBe(false);
    expect(
      mealFoodEstimateInput.safeParse({ description: "   ", jpegBase64: "  " })
        .success,
    ).toBe(false);
    expect(
      mealFoodEstimateInput.safeParse({
        description: "Synthetic bowl of oatmeal with berries",
      }).success,
    ).toBe(true);
    expect(
      mealFoodEstimateInput.safeParse({
        jpegBase64: syntheticJpegBase64,
      }).success,
    ).toBe(true);
    expect(
      mealFoodEstimateInput.safeParse({
        description: "",
        jpegBase64: syntheticJpegBase64,
      }).success,
    ).toBe(true);
  });
});

describe("estimateMealFood", () => {
  it("estimates from a text or voice transcript alone and normalizes output precision", async () => {
    const { calls, ports } = fakePorts([
      respondWith({
        name: "  Synthetic oatmeal bowl with berries  ",
        kcal: 342.6,
        protein: 11.44,
        carbs: 58.26,
        fat: -0,
        assumptions: "  Assumed 1 cup cooked oats and 1/2 cup mixed berries.  ",
      }),
    ]);

    const result = await estimateMealFood(
      { description: "Synthetic bowl of oatmeal and mixed berries" },
      { interactive: true },
      { structuredRunPorts: ports },
    );

    expect(result).toEqual({
      name: "Synthetic oatmeal bowl with berries",
      kcal: 343,
      protein: 11.4,
      carbs: 58.3,
      fat: 0,
      assumptions: "Assumed 1 cup cooked oats and 1/2 cup mixed berries.",
    });
    expect(Object.is(result.fat, -0)).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.call.skipCache).toBe(true);
    expect(calls[0]!.call.collectPayload).toBe(false);
    expect(calls[0]!.call.flex).toBe(false);
    expect(calls[0]!.context.messages).toHaveLength(1);
    expect(typeof calls[0]!.context.messages[0]!.content).toBe("string");
    expect(calls[0]!.context.messages[0]!.content).toContain(
      "Synthetic bowl of oatmeal and mixed berries",
    );
  });

  it("estimates from a synthetic JPEG photo alone using inline bytes", async () => {
    const { calls, ports } = fakePorts([
      respondWith({
        name: "Synthetic plate of scrambled eggs",
        kcal: 220,
        protein: 18,
        carbs: 2,
        fat: 15,
        assumptions: "Assumed 3 large eggs cooked in 1 tsp butter.",
      }),
    ]);

    const result = await estimateMealFood(
      { jpegBase64: syntheticJpegBase64 },
      { interactive: true },
      { structuredRunPorts: ports },
    );

    expect(result.name).toBe("Synthetic plate of scrambled eggs");
    expect(result.kcal).toBe(220);
    expect(calls).toHaveLength(1);
    const content = calls[0]!.context.messages[0]!.content;
    expect(Array.isArray(content)).toBe(true);
    if (!Array.isArray(content)) return;
    const imagePart = content.find(
      (part): part is ImageContent => part.type === "image",
    );
    const textPart = content.find(
      (part): part is TextContent => part.type === "text",
    );
    expect(imagePart).toEqual({
      type: "image",
      data: syntheticJpegBase64,
      mimeType: "image/jpeg",
    });
    expect(textPart?.text).toContain("meal photo");
  });

  it("accepts a data:image/jpeg;base64 prefix with line breaks alongside a description", async () => {
    const { calls, ports } = fakePorts([
      respondWith({
        name: "Half synthetic chicken rice bowl",
        kcal: 380,
        protein: 32,
        carbs: 40,
        fat: 9.5,
        assumptions:
          "Applied member note that half of the pictured bowl was eaten.",
      }),
    ]);
    const wrapped = `data:image/jpeg;base64,\n${syntheticJpegBase64.slice(0, 40)}\n${syntheticJpegBase64.slice(40)}`;

    const result = await estimateMealFood(
      {
        description: "ate about half of this synthetic bowl",
        jpegBase64: wrapped,
      },
      { interactive: true },
      { structuredRunPorts: ports },
    );

    expect(result.kcal).toBe(380);
    expect(calls).toHaveLength(1);
    const content = calls[0]!.context.messages[0]!.content;
    expect(Array.isArray(content)).toBe(true);
    if (!Array.isArray(content)) return;
    const imagePart = content.find(
      (part): part is ImageContent => part.type === "image",
    );
    const textPart = content.find(
      (part): part is TextContent => part.type === "text",
    );
    expect(imagePart?.data).toBe(syntheticJpegBase64);
    expect(imagePart?.mimeType).toBe("image/jpeg");
    expect(textPart?.text).toContain("ate about half of this synthetic bowl");
  });

  it("never retains media in R2, persists ModelAsk/ModelAnswer, or writes response cache", async () => {
    const retainSpy = vi.spyOn(modelMedia, "retainModelMedia");
    const directAnswerSpy = vi.spyOn(directAnswer, "withDirectAnswer");
    const cacheSpy = vi.spyOn(responseCache, "withAiResponseCache");
    const { ports } = fakePorts([
      respondWith({
        name: "Synthetic toast",
        kcal: 150,
        protein: 5,
        carbs: 28,
        fat: 2,
        assumptions: "Assumed 2 slices of plain toast.",
      }),
    ]);

    try {
      await estimateMealFood(
        {
          description: "synthetic toast",
          jpegBase64: syntheticJpegBase64,
        },
        { interactive: true },
        { structuredRunPorts: ports },
      );

      expect(retainSpy).not.toHaveBeenCalled();
      expect(directAnswerSpy).not.toHaveBeenCalled();
      expect(cacheSpy).toHaveBeenCalledTimes(1);
      expect(cacheSpy.mock.calls[0]?.[0]?.enabled).toBe(false);
    } finally {
      retainSpy.mockRestore();
      directAnswerSpy.mockRestore();
      cacheSpy.mockRestore();
    }
  });

  it("passes ownAsk=true and applicationCache=false even when db is provided", async () => {
    const runSpy = vi
      .spyOn(runFeature, "runStructuredFeature")
      .mockResolvedValue({
        name: "Synthetic apple",
        kcal: 95,
        protein: 0.5,
        carbs: 25,
        fat: 0.3,
        assumptions: "Assumed one medium apple.",
      });
    try {
      await estimateMealFood(
        { description: "synthetic apple" },
        { db: throwingDb, interactive: true },
      );
      expect(runSpy).toHaveBeenCalledTimes(1);
      const passedCtx = runSpy.mock.calls[0]?.[2];
      expect(passedCtx?.ownAsk).toBe(true);
      expect(passedCtx?.applicationCache).toBe(false);
      expect(passedCtx?.cacheStatus).toBe("none");
      expect(passedCtx?.operation).toBe("estimateMealFood");
      expect(passedCtx?.entity).toBeUndefined();
      expect(passedCtx?.interactive).toBe(true);
    } finally {
      runSpy.mockRestore();
    }
  });

  it("rejects empty, non-JPEG, malformed base64, and corrupt JPEG inputs before calling AI", async () => {
    const { calls, ports } = fakePorts([]);

    await expect(
      estimateMealFood(
        { description: "   " },
        { db: throwingDb, interactive: true },
        { structuredRunPorts: ports },
      ),
    ).rejects.toThrow("Provide a food description, a JPEG photo, or both.");

    await expect(
      estimateMealFood(
        { jpegBase64: syntheticPngBase64 },
        { db: throwingDb, interactive: true },
        { structuredRunPorts: ports },
      ),
    ).rejects.toThrow("Meal photo must be a JPEG image.");

    await expect(
      estimateMealFood(
        { jpegBase64: `data:image/png;base64,${syntheticPngBase64}` },
        { db: throwingDb, interactive: true },
        { structuredRunPorts: ports },
      ),
    ).rejects.toThrow("Meal photo must be a JPEG image.");

    await expect(
      estimateMealFood(
        { jpegBase64: "not valid base64!!!" },
        { db: throwingDb, interactive: true },
        { structuredRunPorts: ports },
      ),
    ).rejects.toThrow("valid base64-encoded JPEG");

    const corruptJpegBase64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01,
    ]).toString("base64");
    await expect(
      estimateMealFood(
        { jpegBase64: corruptJpegBase64 },
        { db: throwingDb, interactive: true },
        { structuredRunPorts: ports },
      ),
    ).rejects.toThrow(/Image/u);

    expect(calls).toHaveLength(0);
  });

  it("repairs one invalid numeric or blank-name model answer without echoing private input in issues", async () => {
    const { calls, ports } = fakePorts([
      respondWith({
        name: "   ",
        kcal: -50,
        protein: 10,
        carbs: 20,
        fat: 5,
        assumptions: "Assumed synthetic snack.",
      }),
      respondWith({
        name: "Synthetic granola bar",
        kcal: 190,
        protein: 5,
        carbs: 26,
        fat: 7,
        assumptions: "Assumed one standard 40g bar.",
      }),
    ]);

    const result = await estimateMealFood(
      { description: "synthetic granola bar" },
      { interactive: true },
      { structuredRunPorts: ports },
    );

    expect(result).toEqual({
      name: "Synthetic granola bar",
      kcal: 190,
      protein: 5,
      carbs: 26,
      fat: 7,
      assumptions: "Assumed one standard 40g bar.",
    });
    expect(calls).toHaveLength(2);
    const repairMsg = calls[1]!.context.messages[1]!.content;
    expect(typeof repairMsg).toBe("string");
    expect(repairMsg).toContain("name must be a non-empty food name");
    expect(repairMsg).toContain("kcal must be a finite number");
  });
});
