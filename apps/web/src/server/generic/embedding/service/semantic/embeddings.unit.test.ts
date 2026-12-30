import { DEFAULT_EMBEDDING_MODEL } from "@cubby/schemas/values/ai/models";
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

import * as directAnswer from "~/server/ai/direct-answer";
import { withAiInputs } from "~/server/ai/evaluation-inputs";
import { AI_CACHE_TTL_SECONDS } from "~/server/ai/gateway";
import * as modelAnswer from "~/server/ai/repo/model-answer";
import * as cfEnv from "~/server/cf-env";
import { createDatabase } from "~/server/db/database-runtime";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";

import {
  embedTexts,
  embedImages,
  embedQuery,
  embedQueryWithMeta,
  semanticEmbeddingsConfigured,
} from "./embeddings";

beforeEach(() => {
  vi.stubEnv("CI", "");
  cfEnv.setCfEnv(fromPartial<Env>(gatewayEgressEnv("test-gateway-key")));
});

afterEach(() => {
  cfEnv.setCfEnv(undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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

function stubEmbeddingGateway(response: WorkersAiEmbeddingsResponse) {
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
  return { sent };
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
    const { sent } = stubEmbeddingGateway(workersAiEmbeddingsResponse(3));

    // The response cache survives watch reruns in the shared unit worker.
    const texts = ["rice", "beans", "salt"].map(
      (text) => text + crypto.randomUUID(),
    );
    const vectors = await embedTexts(texts, {
      feature: "entity-embedding",
      operation: "embeddingSync",
    });

    expect(vectors).toHaveLength(3);
    expect(sent).toHaveLength(1);
    const [call] = sent;
    expect(call?.url).toBe(
      `https://gateway.ai.cloudflare.com/v1/9f10f078d35d86c78dedece2300a6b88/cubby/workers-ai/run/${DEFAULT_EMBEDDING_MODEL}`,
    );
    expect(JSON.parse(String(call?.init?.body))).toMatchObject({
      dimensions: 512,
      input: texts,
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
    const inputs: string[][] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const { input } = z
        .object({ input: z.array(z.string()) })
        .parse(JSON.parse(String(init?.body)));
      inputs.push(input);
      return Response.json(workersAiEmbeddingsResponse(input.length));
    });
    const eggs = crypto.randomUUID();
    const flour = crypto.randomUUID();
    const butter = crypto.randomUUID();
    await embedTexts([eggs, flour]);
    expect(await embedTexts([flour, butter, flour])).toHaveLength(3);
    expect(inputs).toEqual([[eggs, flour], [butter]]);
  });

  it("returns vectors in input order even when the provider reorders them", async () => {
    stubEmbeddingGateway({
      result: {
        data: [
          { object: "embedding", index: 1, embedding: embedding().fill(0.5) },
          { object: "embedding", index: 0, embedding: embedding().fill(0.25) },
        ],
        usage: { prompt_tokens: 2, total_tokens: 2 },
      },
    });

    const vectors = await embedTexts([
      crypto.randomUUID(),
      crypto.randomUUID(),
    ]);

    expect(vectors[0]?.[0]).toBe(0.25);
    expect(vectors[1]?.[0]).toBe(0.5);
  });

  it("makes no provider call for a cold query inside provider-free preparation", async () => {
    const { sent } = stubEmbeddingGateway(workersAiEmbeddingsResponse(1));
    vi.spyOn(cfEnv, "getVectorIndex").mockReturnValue(
      fromPartial<NonNullable<ReturnType<typeof cfEnv.getVectorIndex>>>({}),
    );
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

  it("rejects duplicate provider positions for different photos", async () => {
    stubEmbeddingGateway({
      result: {
        data: [
          { object: "embedding", index: 0, embedding: embedding().fill(0.75) },
          { object: "embedding", index: 0, embedding: embedding().fill(0.25) },
        ],
        usage: { prompt_tokens: 516, total_tokens: 516 },
      },
    });
    await expect(
      embedImages([
        { base64: "AAA=", mimeType: "image/jpeg" },
        { base64: "BBB=", mimeType: "image/png" },
      ]),
    ).rejects.toThrow(/embedding response.*position/i);
  });

  it("sends EmbeddingGemma 2 multimodal messages payload for embedImages and preserves order", async () => {
    const { sent } = stubEmbeddingGateway({
      result: {
        data: [
          { object: "embedding", index: 1, embedding: embedding().fill(0.75) },
          { object: "embedding", index: 0, embedding: embedding().fill(0.25) },
        ],
        usage: { prompt_tokens: 516, total_tokens: 516 },
      },
    });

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

  it("reads the stored Answer once through withDirectAnswer and distinguishes ask vs provider status", async () => {
    vi.spyOn(cfEnv, "getVectorIndex").mockReturnValue(
      fromPartial<NonNullable<ReturnType<typeof cfEnv.getVectorIndex>>>({}),
    );
    const readSpy = vi.spyOn(modelAnswer, "readModelAnswer");
    const db = createDatabase(() => {
      throw new Error("Stubbed direct answer should not hit Postgres");
    });

    const replayVector = embedding();
    vi.spyOn(directAnswer, "withDirectAnswer").mockResolvedValueOnce(
      replayVector,
    );
    const replay = await embedQueryWithMeta(`replay-${crypto.randomUUID()}`, {
      db,
    });
    expect(replay).toEqual({ vector: replayVector, cacheStatus: "ask" });
    expect(readSpy).not.toHaveBeenCalled();

    const { sent } = stubEmbeddingGateway(workersAiEmbeddingsResponse(1));
    vi.spyOn(directAnswer, "withDirectAnswer").mockImplementationOnce(
      async (_db, spec, input) =>
        (await spec.produce(spec.input.parse(input), { runId: null })).output,
    );
    const produced = await embedQueryWithMeta(
      `produced-${crypto.randomUUID()}`,
      { db, interactive: true },
    );
    expect(produced?.cacheStatus).toBe("provider");
    expect(produced?.vector).toHaveLength(512);
    expect(
      sent.filter((call) => call.url.includes("gateway.ai.cloudflare.com")),
    ).toHaveLength(1);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("tags interactive query embeddings with interactive priority and background batches with background priority", async () => {
    vi.spyOn(cfEnv, "getVectorIndex").mockReturnValue(
      fromPartial<NonNullable<ReturnType<typeof cfEnv.getVectorIndex>>>({}),
    );
    const priorities: Array<string | undefined> = [];
    const baseEgress = gatewayEgressEnv("test-gateway-key");
    cfEnv.setCfEnv(
      fromPartial<Env>({
        AI_GATEWAY_EGRESS: {
          getByName: () => {
            const inner = baseEgress.AI_GATEWAY_EGRESS.getByName();
            return fromPartial<
              ReturnType<Env["AI_GATEWAY_EGRESS"]["getByName"]>
            >({
              ...inner,
              fetch: async (request: Request) => {
                const clone = request.clone();
                const parsed = z
                  .object({
                    controls: z.object({
                      priority: z.string().optional(),
                    }),
                  })
                  .parse(await clone.json());
                priorities.push(parsed.controls.priority);
                return inner.fetch(request);
              },
            });
          },
        },
      }),
    );
    stubEmbeddingGateway(workersAiEmbeddingsResponse(1));
    const db = createDatabase(() => {
      throw new Error("Stubbed direct answer should not hit Postgres");
    });
    vi.spyOn(directAnswer, "withDirectAnswer").mockImplementationOnce(
      async (_db, spec, input) =>
        (await spec.produce(spec.input.parse(input), { runId: null })).output,
    );

    await embedQueryWithMeta(`priority-${crypto.randomUUID()}`, {
      db,
      interactive: true,
    });
    await embedTexts([`background-${crypto.randomUUID()}`], {
      feature: "entity-embedding",
      operation: "embeddingSync",
      cache: false,
    });

    expect(priorities).toEqual(["interactive", "background"]);
  });

  it("launches an interactive query embedding instead of waiting behind an in-flight background request", async () => {
    vi.spyOn(cfEnv, "getVectorIndex").mockReturnValue(
      fromPartial<NonNullable<ReturnType<typeof cfEnv.getVectorIndex>>>({}),
    );
    const priorities: Array<string | undefined> = [];
    const backgroundStarted = Promise.withResolvers<void>();
    const backgroundGate = Promise.withResolvers<void>();
    const interactiveStarted = Promise.withResolvers<void>();
    const interactiveGate = Promise.withResolvers<void>();
    const baseEgress = gatewayEgressEnv("test-gateway-key");
    cfEnv.setCfEnv(
      fromPartial<Env>({
        AI_GATEWAY_EGRESS: {
          getByName: () => {
            const inner = baseEgress.AI_GATEWAY_EGRESS.getByName();
            return fromPartial<
              ReturnType<Env["AI_GATEWAY_EGRESS"]["getByName"]>
            >({
              ...inner,
              fetch: async (request: Request) => {
                const clone = request.clone();
                const parsed = z
                  .object({
                    controls: z.object({
                      priority: z.string().optional(),
                    }),
                  })
                  .parse(await clone.json());
                priorities.push(parsed.controls.priority);
                if (parsed.controls.priority === "background") {
                  backgroundStarted.resolve();
                  await backgroundGate.promise;
                } else if (parsed.controls.priority === "interactive") {
                  interactiveStarted.resolve();
                  await interactiveGate.promise;
                }
                return inner.fetch(request);
              },
            });
          },
        },
      }),
    );
    stubEmbeddingGateway(workersAiEmbeddingsResponse(1));
    const db = createDatabase(() => {
      throw new Error("Stubbed direct answer should not hit Postgres");
    });
    vi.spyOn(directAnswer, "withDirectAnswer").mockImplementation(
      async (_db, spec, input) =>
        (await spec.produce(spec.input.parse(input), { runId: null })).output,
    );

    const query = `priority-inversion-${crypto.randomUUID()}`;
    const backgroundCall = embedQueryWithMeta(query, {
      db,
      interactive: false,
    });
    await backgroundStarted.promise;

    const interactiveFirst = embedQueryWithMeta(query, {
      db,
      interactive: true,
    });
    const interactiveSecond = embedQueryWithMeta(query, {
      db,
      interactive: true,
    });
    await interactiveStarted.promise;
    interactiveGate.resolve();

    const [firstResult, secondResult] = await Promise.all([
      interactiveFirst,
      interactiveSecond,
    ]);
    expect(firstResult?.cacheStatus).toBe("provider");
    expect(secondResult?.cacheStatus).toBe("provider");
    expect(priorities).toEqual(["background", "interactive"]);

    const memoryHit = await embedQueryWithMeta(query, {
      db,
      interactive: false,
    });
    expect(memoryHit?.cacheStatus).toBe("memory");
    expect(priorities).toEqual(["background", "interactive"]);

    backgroundGate.resolve();
    const backgroundResult = await backgroundCall;
    expect(backgroundResult?.cacheStatus).toBe("provider");
  });
});
