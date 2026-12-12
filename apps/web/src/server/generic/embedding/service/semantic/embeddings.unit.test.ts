import { fromPartial } from "@total-typescript/shoehorn";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { AI_CACHE_TTL_SECONDS } from "~/server/ai/gateway";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";

let embedTexts: typeof import("./embeddings").embedTexts;
beforeEach(async () => {
  vi.stubEnv("CI", "");
  vi.resetModules();
  (await import("~/server/cf-env")).setCfEnv(
    fromPartial<Env>(gatewayEgressEnv("test-gateway-key")),
  );
  // Cold module setup must finish before a test owns a fetch response or starts its timers.
  ({ embedTexts } = await import("./embeddings"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function embedding(dimensions = 512): number[] {
  return Array.from({ length: dimensions }, (_, index) => index / dimensions);
}

interface WorkersAiEmbeddingsResponse {
  result: {
    data: Array<{ object: "embedding"; index: number; embedding: number[] }>;
    usage: { prompt_tokens: number; total_tokens: number };
  };
}

async function embedTextsOverFakeGateway(
  response: WorkersAiEmbeddingsResponse,
) {
  const sent: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), init });
    return Promise.resolve(
      new Response(JSON.stringify(response), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  });
  return { embedTexts, sent };
}

const workersAiEmbeddingsResponse = (
  count: number,
): WorkersAiEmbeddingsResponse => ({
  result: {
    data: Array.from({ length: count }, (_, index) => ({
      object: "embedding",
      index,
      embedding: embedding(),
    })),
    usage: { prompt_tokens: 4, total_tokens: 4 },
  },
});

describe("embedTexts over the AI Gateway (Workers AI EmbeddingGemma 2)", () => {
  it("reports the embedding model and operation when the gateway rejects a request", async () => {
    const { embedTexts } = await embedTextsOverFakeGateway(
      workersAiEmbeddingsResponse(1),
    );
    vi.stubGlobal(
      "fetch",
      async () => new Response('{"error":"rate limited"}', { status: 429 }),
    );
    vi.useFakeTimers();
    await Promise.all([
      expect(
        embedTexts(["synthetic input"], {
          feature: "entity-embedding",
          operation: "refresh",
        }),
      ).rejects.toThrow(
        /model: @cf\/google\/embeddinggemma-2.*operation: refresh/u,
      ),
      vi.runAllTimersAsync(),
    ]);
  });

  it("sends one request carrying every text, 512 dimensions, and gateway metadata", async () => {
    const { embedTexts, sent } = await embedTextsOverFakeGateway(
      workersAiEmbeddingsResponse(3),
    );

    const vectors = await embedTexts(["eggs", "flour", "butter"], {
      feature: "entity-embedding",
      operation: "embeddingSync",
    });

    expect(vectors).toHaveLength(3);
    expect(sent).toHaveLength(1);
    const [call] = sent;
    expect(call?.url).toBe(
      "https://gateway.ai.cloudflare.com/v1/9f10f078d35d86c78dedece2300a6b88/cubby/workers-ai/run/@cf/google/embeddinggemma-2",
    );
    expect(JSON.parse(String(call?.init?.body))).toMatchObject({
      dimensions: 512,
      input: ["eggs", "flour", "butter"],
    });
    const headers = new Headers(call?.init?.headers);
    expect(headers.get("cf-aig-skip-cache")).toBeNull();
    expect(headers.get("cf-aig-cache-ttl")).toBe(String(AI_CACHE_TTL_SECONDS));
    expect(JSON.parse(headers.get("cf-aig-metadata") ?? "{}")).toEqual({
      feature: "entity-embedding",
      operation: "embeddingSync",
      environment: "development",
    });
  });

  it("embeds only the texts missing from the response cache", async () => {
    const { embedTexts } = await embedTextsOverFakeGateway(
      workersAiEmbeddingsResponse(1),
    );
    const inputs: string[][] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const { input } = z
        .object({ input: z.array(z.string()) })
        .parse(JSON.parse(String(init?.body)));
      inputs.push(input);
      return Response.json(workersAiEmbeddingsResponse(input.length));
    });
    await embedTexts(["eggs", "flour"]);
    expect(await embedTexts(["flour", "butter", "flour"])).toHaveLength(3);
    expect(inputs).toEqual([["eggs", "flour"], ["butter"]]);
  });

  it("returns vectors in input order even when the provider reorders them", async () => {
    const { embedTexts } = await embedTextsOverFakeGateway({
      result: {
        data: [
          { object: "embedding", index: 1, embedding: embedding().fill(0.5) },
          { object: "embedding", index: 0, embedding: embedding().fill(0.25) },
        ],
        usage: { prompt_tokens: 2, total_tokens: 2 },
      },
    });

    const vectors = await embedTexts(["first", "second"]);

    expect(vectors[0]?.[0]).toBe(0.25);
    expect(vectors[1]?.[0]).toBe(0.5);
  });

  it("makes no provider call for a cold query inside provider-free preparation", async () => {
    const { sent } = await embedTextsOverFakeGateway(
      workersAiEmbeddingsResponse(1),
    );
    const cfEnv = await import("~/server/cf-env");
    vi.spyOn(cfEnv, "getVectorIndex").mockReturnValue(
      fromPartial<NonNullable<ReturnType<typeof cfEnv.getVectorIndex>>>({}),
    );
    const { embedQuery, semanticEmbeddingsConfigured } =
      await import("./embeddings");
    const { withAiInputs } = await import("~/server/ai/evaluation-inputs");
    expect(semanticEmbeddingsConfigured()).toBe(true);

    const prepared = await withAiInputs(
      true,
      () => embedQuery("synthetic cold pantry staple"),
      { providerFree: true },
    );

    expect(prepared.result).toBeNull();
    expect(prepared.incomplete).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it("sends EmbeddingGemma 2 multimodal messages payload for embedImages and preserves order", async () => {
    const { sent } = await embedTextsOverFakeGateway({
      result: {
        data: [
          { object: "embedding", index: 1, embedding: embedding().fill(0.75) },
          { object: "embedding", index: 0, embedding: embedding().fill(0.25) },
        ],
        usage: { prompt_tokens: 516, total_tokens: 516 },
      },
    });
    const { embedImages } = await import("./embeddings");

    const vectors = await embedImages(
      [
        { base64: "AAA=", mimeType: "image/jpeg" },
        { base64: "BBB=", mimeType: "image/png" },
      ],
      { operation: "photoEmbeddingSync" },
    );

    expect(vectors).toHaveLength(2);
    expect(vectors[0]?.[0]).toBe(0.25);
    expect(vectors[1]?.[0]).toBe(0.75);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(String(sent[0]?.init?.body))).toEqual({
      messages: [
        [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: "data:image/jpeg;base64,AAA=" },
              },
            ],
          },
        ],
        [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: "data:image/png;base64,BBB=" },
              },
            ],
          },
        ],
      ],
      dimensions: 512,
    });
  });
});
