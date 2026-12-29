import { FAST_MODEL } from "@cubby/schemas/values/ai/models";
import type { WardrobeStyleProviderInput } from "@cubby/schemas/wardrobe";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import * as effectRuntime from "~/server/lib/effect-runtime";
import { gatewayEgressEnv } from "~/server/testing/ai-gateway-egress";

import { generateWardrobeStyles } from "./wardrobe-styling";

const image = {
  mediaType: "image/png",
  base64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOtQAAAAASUVORK5CYII=",
} as const;

const candidates = [
  { ref: "p1", name: "Linen shirt", garmentType: "Shirt", cut: "Boxy" },
  { ref: "p2", name: "Wide trousers", garmentType: "Trousers", cut: "Wide" },
  { ref: "p3", name: "Slim trousers", garmentType: "Trousers", cut: "Slim" },
].map((candidate) => ({ ...candidate, brand: null, color: "Navy" }));

const input = {
  anchorRef: "p1",
  request: "Dinner outside, no heels. Balance the boxy shirt.",
  candidates,
} satisfies WardrobeStyleProviderInput;

const output = {
  options: [
    {
      refs: ["p1", "p3"],
      reason: "Slim trousers balance the boxy shirt.",
      gaps: ["Flat shoes for walking outside"],
    },
  ],
};

function openAiResponse(value: unknown) {
  const item = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "respond",
    arguments: JSON.stringify(value),
    status: "completed",
  };
  const events = [
    { type: "response.created", response: { id: "synthetic-response" } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "synthetic-response",
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

function stubProvider(getResponse: () => Response) {
  const requests: Request[] = [];
  const ingest = vi.fn(async () => new Response(null, { status: 204 }));
  const env = fromPartial<Env>({ ...gatewayEgressEnv(), OTLP: { ingest } });
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(url, init));
    return getResponse();
  });
  return {
    requests,
    ingest,
    generate: (input: WardrobeStyleProviderInput) =>
      withCfEnv(env, () => generateWardrobeStyles(input)),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("generateWardrobeStyles", () => {
  it("projects the consented text into a request for the included OpenAI credit route", async () => {
    const provider = stubProvider(() => openAiResponse(output));
    const outfitInput = {
      ...input,
      candidates: candidates.map((candidate) => ({
        ...candidate,
        productId: "synthetic-stable-id",
        privateNote: "synthetic-private-note",
      })),
    };

    await expect(provider.generate(outfitInput)).resolves.toEqual(output);

    expect(provider.requests).toHaveLength(1);
    const sent = provider.requests[0]!;
    expect(sent.url).toMatch(/\/openai\/responses$/);
    expect(sent.headers.get("cf-aig-byok-alias")).toBe("subscriber-credit");
    expect(sent.headers.get("cf-aig-no-wholesale")).toBe("true");
    expect(sent.headers.get("cf-aig-skip-cache")).toBe("true");
    expect(sent.headers.get("cf-aig-collect-log-payload")).toBe("false");
    const bodyText = await sent.text();
    expect(bodyText).not.toContain("synthetic-stable-id");
    expect(bodyText).not.toContain("synthetic-private-note");
    expect(JSON.parse(bodyText)).toMatchObject({
      model: FAST_MODEL,
      store: false,
      input: expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: [
            {
              type: "input_text",
              text: expect.stringContaining(input.request),
            },
          ],
        }),
        expect.objectContaining({
          type: "additional_tools",
          tools: [
            expect.objectContaining({ type: "function", name: "respond" }),
          ],
        }),
      ]),
    });
    for (const candidate of candidates)
      expect(bodyText).toContain(candidate.cut);
    expect(provider.ingest).not.toHaveBeenCalled();
  });

  it("sends a synthetic inspiration image inline on the same included route", async () => {
    const provider = stubProvider(() => openAiResponse({ options: [] }));
    await expect(
      provider.generate({
        request: "Find a pairing based on this reference",
        candidates,
        inspirationImage: image,
      }),
    ).resolves.toEqual({ options: [] });

    expect(provider.requests).toHaveLength(1);
    const body = await provider.requests[0]!.json();
    expect(body).toMatchObject({
      input: expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: [
            {
              type: "input_text",
              text: expect.stringContaining('"anchorRef":null'),
            },
            expect.objectContaining({
              type: "input_image",
              image_url: `data:${image.mediaType};base64,${image.base64}`,
            }),
          ],
        }),
      ]),
    });
    expect(body).not.toHaveProperty("prompt_cache_key");
    expect(body).not.toHaveProperty("prompt_cache_retention");
    expect(provider.ingest).not.toHaveBeenCalled();
  });

  it("scrubs echoed provider errors at both trace boundaries and refuses paid fallback", async () => {
    const traceErrors: Array<{ name: string; error: unknown }> = [];
    vi.spyOn(effectRuntime, "traced").mockImplementation(
      async (name, _attributes, work) => {
        try {
          return await work();
        } catch (error) {
          traceErrors.push({ name, error });
          throw error;
        }
      },
    );
    const provider = stubProvider(() =>
      Response.json(
        {
          error: { code: "insufficient_quota", message: input.request },
        },
        { status: 400 },
      ),
    );

    await expect(provider.generate(input)).rejects.toThrow(
      "AI styling is unavailable. You can still build a look manually.",
    );

    expect(traceErrors.map(({ name }) => name)).toEqual([
      "ai.call",
      "ai.structured",
    ]);
    for (const { error } of traceErrors) {
      expect(error).toMatchObject({
        message: "Private structured AI request failed.",
      });
      expect(error).not.toHaveProperty("cause");
    }
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]!.headers.get("cf-aig-no-wholesale")).toBe(
      "true",
    );
    expect(provider.ingest).not.toHaveBeenCalled();
  });

  it("rejects a provider result outside the shared response schema", async () => {
    const provider = stubProvider(() =>
      openAiResponse({
        options: [
          { refs: ["synthetic-stable-id"], reason: "Synthetic", gaps: [] },
        ],
      }),
    );

    await expect(provider.generate(input)).rejects.toThrow(
      "AI styling is unavailable.",
    );
  });
});
