import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type ClairicPort,
  runClairicExtraction,
  runClairicWithEscalation,
} from "~/server/ai/clairic-model";
import { defineFeature } from "~/server/ai/policy/feature-identity";
import type { AiExtractionFeature } from "~/server/ai/policy/features";
import * as usageModule from "~/server/ai/usage";
import { createDatabase } from "~/server/db/database-runtime";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";

const SYNTHETIC_FEATURE = defineFeature({
  feature: "synthetic-clairic-extraction",
  tier: "extraction",
  cache: true,
  promptVersion: "2026-12-05.1",
}) satisfies AiExtractionFeature;

const dummyDb = createDatabase(() => {
  throw new Error("Unit test must not touch PostgreSQL");
});

afterEach(async () => {
  (await import("~/server/cf-env")).setCfEnv(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("clairic-model", () => {
  it("never buys Workers AI extraction on an included-only call", async () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    await expect(
      runClairicExtraction({
        feature: { ...SYNTHETIC_FEATURE, cache: false },
        state: "Synthetic label",
        fields: { title: { type: "text", instructions: "Title" } },
        usage: { operation: "syntheticExtract", funding: "included" },
      }),
    ).rejects.toMatchObject({ reason: "ai_funding_window" });
    expect(send).not.toHaveBeenCalled();
  });

  it("extracts typed fields across supported types and unwraps Workers AI envelopes", async () => {
    const port: ClairicPort = vi.fn(async () => ({
      body: {
        result: {
          answers: {
            title: {
              type: "text",
              value: "Tomato Soup",
              p_null: 0.02,
              confidence: 0.96,
              raw: "Tomato Soup",
              valid: true,
              complete: true,
            },
            servings: {
              type: "number",
              value: 4,
              p_null: 0.05,
              confidence: 0.92,
              unit: "servings",
            },
            cookedOn: {
              type: "date",
              value: "2026-12-05",
              p_null: 0.1,
              confidence: 0.9,
            },
            startAt: {
              type: "time",
              value: "18:30",
              p_null: 0.1,
              confidence: 0.88,
            },
            loggedAt: {
              type: "datetime",
              value: "2026-12-05T18:30:00Z",
              p_null: 0.12,
              confidence: 0.85,
            },
            prepMinutes: {
              type: "duration",
              value: 25,
              p_null: 0.04,
              confidence: 0.91,
              unit: "minutes",
            },
            tags: {
              type: "list",
              value: ["soup", "vegetarian"],
              p_null: 0.01,
              confidence: 0.95,
            },
          },
          usage: { input_tokens: 420, output_tokens: 0 },
        },
      },
      transport: "gateway" as const,
      gateway: {
        gatewayLogId: "log-clairic-1",
        gatewayCacheStatus: "miss" as const,
      },
    }));

    const result = await runClairicExtraction({
      feature: SYNTHETIC_FEATURE,
      state: "Synthetic recipe note: Tomato Soup, 4 servings, 25 min prep.",
      fields: {
        title: { type: "text", instructions: "Recipe title" },
        servings: { type: "number", decimals: 0 },
        cookedOn: { type: "date" },
        startAt: { type: "time" },
        loggedAt: { type: "datetime" },
        prepMinutes: { type: "duration", unit: "minutes" },
        tags: { type: "list", items: "text" },
      },
      usage: { operation: "syntheticExtract" },
      port,
    });

    expect(result.model).toBe("@cf/cloudflare/clairic-flash");
    expect(result.usage).toEqual({ inputTokens: 420, outputTokens: 0 });
    expect(result.answers.title).toEqual({
      value: "Tomato Soup",
      confidence: 0.96,
      pNull: 0.02,
      raw: "Tomato Soup",
      valid: true,
      complete: true,
    });
    expect(result.answers.servings.value).toBe(4);
    expect(result.answers.servings.unit).toBe("servings");
    expect(result.answers.prepMinutes.value).toBe(25);
    expect(result.answers.tags.value).toEqual(["soup", "vegetarian"]);
  });

  it("coerces values to null when p_null exceeds nullThreshold", async () => {
    const port: ClairicPort = vi.fn(async () => ({
      body: {
        answers: {
          exactBoundary: {
            type: "text",
            value: "Keep me",
            p_null: 0.5,
            confidence: 0.72,
          },
          aboveThreshold: {
            type: "text",
            value: "Uncertain guess",
            p_null: 0.51,
            confidence: 0.65,
            raw: "Uncertain guess",
          },
          alreadyNull: {
            type: "number",
            value: null,
            p_null: 0.92,
            confidence: 0.92,
          },
        },
        usage: { input_tokens: 100 },
      },
    }));

    const defaultResult = await runClairicExtraction({
      feature: SYNTHETIC_FEATURE,
      state: "Synthetic state",
      fields: {
        exactBoundary: { type: "text" },
        aboveThreshold: { type: "text" },
        alreadyNull: { type: "number" },
      },
      usage: { operation: "syntheticNullTest" },
      port,
    });

    expect(defaultResult.answers.exactBoundary.value).toBe("Keep me");
    expect(defaultResult.answers.aboveThreshold).toEqual({
      value: null,
      confidence: 0.65,
      pNull: 0.51,
      raw: "Uncertain guess",
    });
    expect(defaultResult.answers.alreadyNull.value).toBeNull();
    expect(defaultResult.usage).toEqual({
      inputTokens: 100,
      outputTokens: null,
    });

    const strictResult = await runClairicExtraction({
      feature: SYNTHETIC_FEATURE,
      state: "Synthetic state",
      fields: {
        exactBoundary: { type: "text" },
        aboveThreshold: { type: "text" },
        alreadyNull: { type: "number" },
      },
      nullThreshold: 0.25,
      usage: { operation: "syntheticNullTestStrict" },
      port,
    });

    expect(strictResult.answers.exactBoundary.value).toBeNull();
  });

  it.each([
    {
      label: "missing requested field",
      body: { answers: {} },
    },
    {
      label: "extra unexpected field",
      body: {
        answers: {
          title: { type: "text", value: "Soup", p_null: 0.1, confidence: 0.9 },
          extra: { type: "text", value: "Oops", p_null: 0.1, confidence: 0.9 },
        },
      },
    },
    {
      label: "mismatched answer type",
      body: {
        answers: {
          title: { type: "number", value: 42, p_null: 0.1, confidence: 0.9 },
        },
      },
    },
    {
      label: "incompatible value for field type",
      body: {
        answers: {
          title: { type: "text", value: 123, p_null: 0.1, confidence: 0.9 },
        },
      },
    },
    {
      label: "out-of-range p_null",
      body: {
        answers: {
          title: {
            type: "text",
            value: "Soup",
            p_null: 1.2,
            confidence: 0.9,
          },
        },
      },
    },
  ])("rejects malformed Clairic response: $label", async ({ body }) => {
    const port: ClairicPort = vi.fn(async () => ({ body }));
    await expect(
      runClairicExtraction({
        feature: SYNTHETIC_FEATURE,
        state: "Synthetic state",
        fields: { title: { type: "text" } },
        usage: { operation: "syntheticMalformed" },
        port,
      }),
    ).rejects.toThrow(/Clairic returned/);
  });

  it("escalates from clairic-flash to clairic only when a required slot has low confidence or null", async () => {
    const calledModels: string[] = [];
    const port: ClairicPort = vi.fn(async ({ model }) => {
      calledModels.push(model);
      if (model === "@cf/cloudflare/clairic-flash") {
        return {
          body: {
            answers: {
              title: {
                type: "text",
                value: "Quick Bread",
                p_null: 0.05,
                confidence: 0.55,
              },
              notes: {
                type: "text",
                value: null,
                p_null: 0.8,
                confidence: 0.3,
              },
            },
            usage: { input_tokens: 200, output_tokens: 0 },
          },
        };
      }
      return {
        body: {
          answers: {
            title: {
              type: "text",
              value: "Sourdough Boule",
              p_null: 0.02,
              confidence: 0.94,
            },
            notes: {
              type: "text",
              value: "Rest overnight",
              p_null: 0.1,
              confidence: 0.88,
            },
          },
          usage: { input_tokens: 200, output_tokens: 0 },
        },
      };
    });

    const escalated = await runClairicWithEscalation({
      feature: SYNTHETIC_FEATURE,
      state: "Synthetic bread notes",
      fields: {
        title: { type: "text" },
        notes: { type: "text" },
      },
      requiredFields: ["title"],
      minConfidence: 0.7,
      usage: { operation: "syntheticEscalation" },
      port,
    });

    expect(calledModels).toEqual([
      "@cf/cloudflare/clairic-flash",
      "@cf/cloudflare/clairic",
    ]);
    expect(escalated.escalated).toBe(true);
    expect(escalated.escalatedFields).toEqual(["title"]);
    expect(escalated.model).toBe("@cf/cloudflare/clairic");
    expect(escalated.answers.title.value).toBe("Sourdough Boule");

    // When all required slots are confident and non-null, optional low-confidence slots do not escalate.
    calledModels.length = 0;
    const confidentPort: ClairicPort = vi.fn(async ({ model }) => {
      calledModels.push(model);
      return {
        body: {
          answers: {
            title: {
              type: "text",
              value: "Confident Title",
              p_null: 0.03,
              confidence: 0.93,
            },
            notes: {
              type: "text",
              value: null,
              p_null: 0.85,
              confidence: 0.2,
            },
          },
          usage: { input_tokens: 180, output_tokens: 0 },
        },
      };
    });

    const accepted = await runClairicWithEscalation({
      feature: SYNTHETIC_FEATURE,
      state: "Synthetic confident notes",
      fields: {
        title: { type: "text" },
        notes: { type: "text" },
      },
      requiredFields: ["title"],
      minConfidence: 0.7,
      usage: { operation: "syntheticNoEscalation" },
      port: confidentPort,
    });

    expect(calledModels).toEqual(["@cf/cloudflare/clairic-flash"]);
    expect(accepted.escalated).toBe(false);
    expect(accepted.escalatedFields).toEqual([]);
    expect(accepted.model).toBe("@cf/cloudflare/clairic-flash");
  });

  it("respects escalateOnNull: false for a confident null required slot", async () => {
    const port: ClairicPort = vi.fn(async () => ({
      body: {
        answers: {
          servings: {
            type: "number",
            value: null,
            p_null: 0.95,
            confidence: 0.95,
          },
        },
        usage: { input_tokens: 100, output_tokens: 0 },
      },
    }));

    const result = await runClairicWithEscalation({
      feature: SYNTHETIC_FEATURE,
      state: "No servings listed",
      fields: { servings: { type: "number" } },
      requiredFields: ["servings"],
      minConfidence: 0.7,
      escalateOnNull: false,
      usage: { operation: "syntheticConfidentNull" },
      port,
    });

    expect(port).toHaveBeenCalledOnce();
    expect(result.escalated).toBe(false);
    expect(result.answers.servings.value).toBeNull();
  });

  it.each([
    {
      images: Array.from({ length: 5 }, () => "data:image/png;base64,aGVsbG8="),
      error: /at most 4 images/,
    },
    {
      images: ["https://example.com/photo.png"],
      error: /embedded PNG, JPEG, or WebP/,
    },
    {
      images: ["data:image/png;base64,not-base64!"],
      error: /invalid base64/,
    },
    {
      images: [
        { content_type: "image/png" as const, base64: "aGVsbG8=", width: 100 },
      ],
      error: /both width and height/,
    },
    {
      images: [
        {
          content_type: "image/png" as const,
          base64: "aGVsbG8=",
          width: 4001,
          height: 4001,
        },
      ],
      error: /16 megapixels/,
    },
    {
      images: [
        {
          content_type: "image/png" as const,
          base64: "AAAA".repeat(1_400_000),
        },
      ],
      error: /4 MiB/,
    },
    {
      images: Array.from({ length: 3 }, () => ({
        content_type: "image/png" as const,
        base64: "AAAA".repeat(1_000_000),
      })),
      error: /8 MiB/,
    },
  ])(
    "rejects invalid media before calling the transport: $error",
    async ({ images, error }) => {
      const port: ClairicPort = vi.fn();
      await expect(
        runClairicExtraction({
          feature: SYNTHETIC_FEATURE,
          state: "Synthetic photo",
          fields: { title: { type: "text" } },
          images,
          usage: { operation: "syntheticImageLimit" },
          port,
        }),
      ).rejects.toThrow(error);
      expect(port).not.toHaveBeenCalled();
    },
  );

  it("records usage on misses and replays cached answers via AI_RESPONSE_CACHE", async () => {
    const featureUsageSpy = vi
      .spyOn(usageModule, "recordFeatureUsage")
      .mockResolvedValue();
    const cacheHitSpy = vi
      .spyOn(usageModule, "recordApplicationCacheHit")
      .mockResolvedValue();

    const port: ClairicPort = vi.fn(async () => ({
      body: {
        answers: {
          title: {
            type: "text",
            value: "Cached Pasta",
            p_null: 0.35,
            confidence: 0.91,
          },
        },
        usage: { input_tokens: 310, output_tokens: 0 },
      },
      transport: "gateway" as const,
      gateway: {
        gatewayLogId: "log-clairic-cache",
        gatewayCacheStatus: "miss" as const,
      },
    }));

    const sharedState = `Synthetic cached note ${crypto.randomUUID()}`;
    const args = {
      feature: SYNTHETIC_FEATURE,
      state: sharedState,
      fields: { title: { type: "text" as const } },
      usage: {
        db: dummyDb,
        operation: "syntheticCacheTest",
        applicationCache: true,
      },
      port,
    };

    const first = await runClairicExtraction(args);
    expect(first.answers.title.value).toBe("Cached Pasta");
    expect(port).toHaveBeenCalledOnce();
    expect(featureUsageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: SYNTHETIC_FEATURE.feature,
        model: "@cf/cloudflare/clairic-flash",
      }),
      args.usage,
      expect.objectContaining({
        transport: "gateway",
        inputTokens: 310,
        outputTokens: 0,
        applicationCacheStatus: "miss",
        status: "succeeded",
        gatewayLogId: "log-clairic-cache",
        gatewayCacheStatus: "miss",
      }),
    );

    // Second call hits the application cache and still re-applies a stricter nullThreshold.
    const second = await runClairicExtraction({
      ...args,
      nullThreshold: 0.3,
    });
    expect(port).toHaveBeenCalledOnce();
    expect(second.answers.title.value).toBeNull();
    expect(cacheHitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: SYNTHETIC_FEATURE.feature,
        model: "@cf/cloudflare/clairic-flash",
      }),
      args.usage,
      expect.any(Number),
      expect.objectContaining({ inputTokens: 310, outputTokens: 0 }),
    );
  });

  it("routes production calls through Workers AI gateway egress", async () => {
    const { setCfEnv } = await import("~/server/cf-env");
    setCfEnv(fromPartial<Env>(gatewayEgressEnv()));
    const fetchSpy = vi.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) =>
        Response.json(
          {
            answers: {
              title: {
                type: "text",
                value: "Gateway Soup",
                p_null: 0.01,
                confidence: 0.99,
              },
            },
            usage: { input_tokens: 120, output_tokens: 0 },
          },
          {
            headers: {
              "cf-aig-log-id": "log-gw-clairic",
              "cf-aig-cache-status": "MISS",
            },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    const result = await runClairicExtraction({
      feature: { ...SYNTHETIC_FEATURE, cache: false },
      state: "Gateway Soup recipe",
      fields: { title: { type: "text" } },
      usage: { operation: "syntheticGatewayEgress" },
    });

    expect(result.answers.title.value).toBe("Gateway Soup");
    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toContain(
      "/workers-ai/run/@cf/cloudflare/clairic-flash",
    );
    expect(JSON.parse(String(init?.body))).toEqual({
      state: "Gateway Soup recipe",
      fields: { title: { type: "text" } },
    });
  });

  it("extracts enum fields, enforces membership, applies p_null threshold, and reports compute-only token usage", async () => {
    const port: ClairicPort = vi.fn(async ({ request }) => {
      const choice = request.state.includes("abstain")
        ? null
        : request.state.includes("uncertain")
          ? "Home > Hardware"
          : "Food > Pantry";
      const pNull =
        choice === null
          ? 0.8
          : request.state.includes("uncertain")
            ? 0.6
            : 0.01;
      return {
        body: {
          result: {
            model: "clairic-flash",
            answers: {
              selection: {
                type: "enum",
                value: choice,
                valid: true,
                complete: true,
                p_null: pNull,
                confidence: choice === null ? pNull : 0.98,
              },
            },
            usage: { input_tokens: 210, output_tokens: 5 },
          },
        },
      };
    });

    const choices = ["Food > Pantry", "Home > Hardware"] as const;
    const onTokenUsage = vi.fn();

    const picked = await runClairicExtraction({
      feature: SYNTHETIC_FEATURE,
      state: "Synthetic dry pasta box",
      fields: {
        selection: {
          type: "enum",
          enum: choices,
          instructions: "Choose one synthetic category.",
          nullable: true,
        },
      },
      usage: { operation: "syntheticEnumExtract" },
      onTokenUsage,
      port,
    });
    expect(picked.answers.selection).toMatchObject({
      value: "Food > Pantry",
      confidence: 0.98,
      pNull: 0.01,
      valid: true,
      complete: true,
    });
    expect(onTokenUsage).toHaveBeenCalledWith({
      inputTokens: 210,
      outputTokens: 5,
    });

    const abstained = await runClairicExtraction({
      feature: SYNTHETIC_FEATURE,
      state: "Synthetic abstain item",
      fields: {
        selection: {
          type: "enum",
          enum: choices,
          instructions: "Choose one synthetic category.",
          nullable: true,
        },
      },
      usage: { operation: "syntheticEnumExtract" },
      port,
    });
    expect(abstained.answers.selection.value).toBeNull();

    const thresholded = await runClairicExtraction({
      feature: SYNTHETIC_FEATURE,
      state: "Synthetic uncertain item",
      fields: {
        selection: {
          type: "enum",
          enum: choices,
          instructions: "Choose one synthetic category.",
          nullable: true,
        },
      },
      usage: { operation: "syntheticEnumExtract" },
      port,
    });
    expect(thresholded.answers.selection.value).toBeNull();
  });

  it("rejects invalid enum definitions, out-of-enum answers, and valid:false enum answers", async () => {
    const port: ClairicPort = vi.fn();
    await expect(
      runClairicExtraction({
        feature: SYNTHETIC_FEATURE,
        state: "Synthetic state",
        fields: {
          selection: { type: "enum", enum: [], nullable: true },
        },
        usage: { operation: "syntheticEnumInvalid" },
        port,
      }),
    ).rejects.toThrow(/requires at least one choice/);

    await expect(
      runClairicExtraction({
        feature: SYNTHETIC_FEATURE,
        state: "Synthetic state",
        fields: {
          selection: { type: "enum", enum: ["A", "A"], nullable: true },
        },
        usage: { operation: "syntheticEnumDuplicate" },
        port,
      }),
    ).rejects.toThrow(/requires unique choices/);
    expect(port).not.toHaveBeenCalled();

    const outsidePort: ClairicPort = vi.fn(async () => ({
      body: {
        answers: {
          selection: {
            type: "enum",
            value: "Invented Category",
            p_null: 0.02,
            confidence: 0.99,
            valid: true,
          },
        },
      },
    }));
    await expect(
      runClairicExtraction({
        feature: SYNTHETIC_FEATURE,
        state: "Synthetic state",
        fields: {
          selection: { type: "enum", enum: ["Alpha", "Beta"], nullable: true },
        },
        usage: { operation: "syntheticEnumOutside" },
        port: outsidePort,
      }),
    ).rejects.toThrow(/incompatible value for enum field "selection"/);

    const invalidFlagPort: ClairicPort = vi.fn(async () => ({
      body: {
        answers: {
          selection: {
            type: "enum",
            value: "Alpha",
            p_null: 0.02,
            confidence: 0.99,
            valid: false,
          },
        },
      },
    }));
    await expect(
      runClairicExtraction({
        feature: SYNTHETIC_FEATURE,
        state: "Synthetic state",
        fields: {
          selection: { type: "enum", enum: ["Alpha", "Beta"], nullable: true },
        },
        usage: { operation: "syntheticEnumInvalidFlag" },
        port: invalidFlagPort,
      }),
    ).rejects.toThrow(/invalid value for enum field "selection"/);
  });
});
