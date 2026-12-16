import { describe, expect, it, vi } from "vite-plus/test";

import { researchPublicProduct } from "~/domains/purchase-agent/server/service/product-research";

import {
  publicProductResearchService,
  type PublicProductResearchAttempt,
  type PublicProductResearchHost,
} from "./public-product-research";

const gtin = "00036000291452";
const url = "https://example.com/products/synthetic-kettle";
const name = "Synthetic Brand Kettle 2 L 4 Pack";
const quote = `${name} — GTIN ${gtin}`;
const call = {
  callId: "synthetic-call",
  generation: "generation-1",
  focus: "listing",
} as const;

function page({
  code = gtin,
  text = quote,
  competingVariant = false,
}: { code?: string; text?: string; competingVariant?: boolean } = {}) {
  const item = {
    "@type": "Product",
    name,
    gtin14: code,
    brand: "Synthetic Brand",
    mpn: "MODEL-4",
  };
  const products = competingVariant
    ? [item, { ...item, name: "Synthetic Brand Kettle 1 L 2 Pack" }]
    : item;
  return new Response(
    `<html><head><script type="application/ld+json">${JSON.stringify(products)}</script></head><body><main><h1>${text}</h1><p>This is a synthetic public product detail page with manufacturer information and specifications.</p></main></body></html>`,
    { headers: { "content-type": "text/html" } },
  );
}

function fixture(fetcher = vi.fn(async () => page())) {
  const target = {
    id: "product-1",
    gtins: [gtin],
    brand: "Synthetic Brand",
    model: "MODEL-4",
  };
  const state = {
    ownerRunId: "run-1",
    generation: "generation-1",
    grantId: "grant-1",
  };
  const attempts: PublicProductResearchAttempt[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  const host: PublicProductResearchHost = {
    withTarget(generation, operation) {
      const next = tail.then(() => {
        if (generation !== state.generation) return null;
        return operation({
          ownerRunId: state.ownerRunId,
          grantId: state.grantId,
          target: { ...target },
          findCall: async (callId) =>
            attempts.find((attempt) => attempt.callId === callId),
          list: async (revision) =>
            attempts.filter((attempt) => attempt.revision === revision),
          recordReuse: vi.fn(),
          insert: async (attempt) => {
            attempts.push(attempt);
          },
          complete: async (attempt) => {
            const index = attempts.findIndex(
              (entry) =>
                entry.revision === attempt.revision &&
                entry.callId === attempt.callId,
            );
            if (index === -1) throw new Error("Missing reservation");
            attempts[index] = attempt;
          },
        });
      });
      tail = next;
      return next;
    },
  };
  const service = publicProductResearchService(host, {
    fetcher,
    browser: null,
    egress: null,
  });
  const ask = vi.fn(async () => ({
    text: JSON.stringify({
      answer: "UNTRUSTED_GENERATED_ANSWER",
      sources: [{ url, title: "UNTRUSTED_TITLE", quote }],
    }),
  }));
  return { service, ask, fetcher, target, state, attempts };
}

describe("public Product research", () => {
  it("uses only the registered public barcode and returns facts from the verified page", async () => {
    const { service, ask } = fixture();
    const result = await researchPublicProduct(service, call, ask);
    expect(result).toEqual({
      status: "verified",
      sourceUrl: url,
      publisherHost: "example.com",
      productName: name,
      gtin,
      excerpt: quote,
      observedAt: expect.any(String),
    });
    expect(ask.mock.calls).toEqual([
      [
        expect.any(String),
        `Find the manufacturer's or seller's product listing. Exact GTIN: ${gtin}.`,
        call.generation,
      ],
    ]);
  });

  it("coalesces in-flight replay, retains results across Runs and caps unchanged targets", async () => {
    const { service, ask, fetcher, state, attempts } = fixture();
    const results = await Promise.all([
      researchPublicProduct(service, call, ask),
      researchPublicProduct(service, call, ask),
    ]);
    expect(results).toEqual([
      expect.objectContaining({ status: "verified" }),
      { status: "unverified", reason: "already_attempted" },
    ]);
    state.ownerRunId = "run-2";
    state.generation = "generation-2";
    const resumed = { ...call, generation: state.generation };
    expect(await researchPublicProduct(service, resumed, ask)).toEqual(
      results[0],
    );
    expect(
      await researchPublicProduct(
        service,
        { ...resumed, focus: "specifications" },
        ask,
      ),
    ).toEqual({ status: "unverified", reason: "call_conflict" });
    await researchPublicProduct(
      service,
      { ...resumed, callId: "second", focus: "specifications" },
      ask,
    );
    await researchPublicProduct(service, { ...resumed, callId: "third" }, ask);
    expect(attempts).toHaveLength(2);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("only admits fresh research after a material change", async () => {
    const { service, ask, target } = fixture();
    await researchPublicProduct(service, call, ask);
    target.brand = "  SYNTHETIC  Brand ";
    await researchPublicProduct(
      service,
      { ...call, callId: "format-only" },
      ask,
    );
    expect(ask).toHaveBeenCalledTimes(1);
    target.model = "MODEL-7";
    expect(await researchPublicProduct(service, call, ask)).toEqual({
      status: "unverified",
      reason: "stale_target",
    });
    const changed = await researchPublicProduct(
      service,
      { ...call, callId: "changed" },
      ask,
    );
    expect(changed).toEqual({
      citationFailure: "identity",
      status: "unverified",
      reason: "source_unverified",
    });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "a different packaged GTIN",
      "identity",
      () => page({ code: "04006381333931" }),
    ],
    ["a fabricated quote", "quote", () => page({ text: name })],
    ["mixed variants", "ambiguous", () => page({ competingVariant: true })],
    ["a denied page", "unreadable", () => new Response(null, { status: 403 })],
  ])("leaves %s unverified", async (_label, citationFailure, response) => {
    const { service, ask } = fixture(vi.fn(async () => response()));
    expect(await researchPublicProduct(service, call, ask)).toEqual({
      status: "unverified",
      reason: "source_unverified",
      citationFailure,
    });
  });

  it("blocks private citations and private redirects before the destination is read", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "/account/orders/receipt" },
        }),
    );
    const { service } = fixture(fetcher);
    const ask = async () => ({
      text: JSON.stringify({
        answer: "lead",
        sources: [
          { url: "https://example.com/orders/private", title: "", quote },
          { url, title: "", quote },
        ],
      }),
    });
    expect(await researchPublicProduct(service, call, ask)).toEqual({
      status: "unverified",
      reason: "source_unverified",
      citationFailure: "unreadable",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("discards the page if the live generation is lost during retrieval", async () => {
    const fetcher = vi.fn(async () => {
      state.generation = "generation-2";
      return page();
    });
    const { service, state, ask, attempts } = fixture(fetcher);
    expect(await researchPublicProduct(service, call, ask)).toEqual({
      status: "unverified",
      reason: "stale_target",
    });
    expect(attempts[0]?.result).toBeNull();
  });
});
