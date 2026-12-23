import {
  FAST_MODEL,
  QUALITY_MODEL,
  STANDARD_MODEL,
} from "@cubby/schemas/values/ai/models";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import { PRODUCT_IDENTIFICATION_FEATURE } from "~/server/ai/policy/features";
import { getDb } from "~/server/db/helpers/core";
import { answer } from "~/server/db/schema";

import {
  productionStructuredRunPorts,
  RESPOND_TOOL_NAME,
  runStructuredFeature,
} from "./run-feature";

describe("stored structured answers", () => {
  const ctx = withTestDb();
  const feature = {
    ...PRODUCT_IDENTIFICATION_FEATURE,
    tier: "quality" as const,
    model: QUALITY_MODEL,
    schema: z.object({ score: z.number() }),
  };
  const request: AiChatRequest = {
    systemPrompts: ["frame"],
    messages: [{ role: "user", content: "synthetic subject" }],
  };
  const atLeast = (minimum: number) => (value: { score: number }) =>
    value.score >= minimum
      ? { ok: true as const }
      : { ok: false as const, issues: [`Score must reach ${minimum}`] };
  const ask = (
    options: Pick<
      Parameters<typeof runStructuredFeature<{ score: number }>>[2],
      "validate" | "force"
    > = {},
  ) =>
    runStructuredFeature(feature, request, {
      db: ctx.db,
      operation: "synthetic.stored",
      interactive: true,
      ...options,
    });
  const stored = () =>
    getDb(ctx.db)
      .select({
        output: answer.output,
        model: answer.model,
        tier: answer.tier,
      })
      .from(answer)
      .where(eq(answer.feature, feature.feature))
      .orderBy(answer.createdAt);

  /** Models asked in order, and the score each call answers with. */
  let asked: string[];
  let scores: number[];
  beforeEach(() => {
    asked = [];
    scores = [];
    vi.spyOn(productionStructuredRunPorts, "callTarget").mockImplementation(
      (model) => {
        const faux = fauxProvider();
        const models = createModels();
        models.setProvider(faux.provider);
        return {
          model: faux.getModel(),
          complete: (context, options) => {
            asked.push(model);
            faux.setResponses([
              fauxAssistantMessage(
                fauxToolCall(RESPOND_TOOL_NAME, { score: scores.shift()! }),
                { stopReason: "toolUse" },
              ),
            ]);
            return models.complete(faux.getModel(), context, options);
          },
        };
      },
    );
  });
  afterEach(() => vi.restoreAllMocks());

  // Regression: an answer its caller rejected was asked again on the fast tier
  // and never reached the declared one, and the rejected answer stayed stored.
  it("climbs the tiers on a rejected answer and stores only the accepted one", async () => {
    scores = [0, 1, 2];
    expect(await ask({ validate: atLeast(2) })).toEqual({ score: 2 });
    expect(asked).toEqual([FAST_MODEL, STANDARD_MODEL, QUALITY_MODEL]);
    expect(await stored()).toEqual([
      {
        output: { value: { score: 2 }, model: QUALITY_MODEL },
        model: QUALITY_MODEL,
        tier: "quality",
      },
    ]);

    expect(await ask({ validate: atLeast(2) })).toEqual({ score: 2 });
    expect(asked).toHaveLength(3);
  });

  it("stores nothing when every tier is rejected", async () => {
    scores = [0, 0, 0];
    await expect(ask({ validate: atLeast(1) })).rejects.toThrow(
      "Score must reach 1",
    );
    expect(await stored()).toEqual([]);
  });

  // Regression: a stored answer its caller rejects was read back on every call.
  it("supersedes a stored answer its caller rejects", async () => {
    scores = [1, 5];
    expect(await ask()).toEqual({ score: 1 });
    expect(await ask({ validate: atLeast(5) })).toEqual({ score: 5 });
    expect(await ask()).toEqual({ score: 5 });
    expect(asked).toEqual([FAST_MODEL, FAST_MODEL]);
    // Answers are insert-only, so the rejected one stays below the new one.
    expect(await stored()).toMatchObject([
      { output: { value: { score: 1 } } },
      {
        output: { value: { score: 5 }, model: FAST_MODEL },
        model: FAST_MODEL,
        // The tier that answered, below the declared one.
        tier: "fast",
      },
    ]);
  });

  // Regression: a forced call returned the stored answer it was asked to replace.
  it("asks again and supersedes the stored answer when forced", async () => {
    scores = [1, 2, 3];
    expect(await ask()).toEqual({ score: 1 });
    expect(await ask({ force: true })).toEqual({ score: 2 });
    expect(await ask()).toEqual({ score: 2 });
    expect(await ask({ force: true })).toEqual({ score: 3 });
    expect(await ask()).toEqual({ score: 3 });
    expect(asked).toHaveLength(3);
  });
});
