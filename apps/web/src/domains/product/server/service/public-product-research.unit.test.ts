import { describe, expect, it, vi } from "vite-plus/test";

import { researchPublicProduct } from "~/domains/purchase-agent/server/service/product-research";
import { extractHtmlStructuredMetadata } from "~/server/generic/web-fetch/service/readable-markdown";

import {
  publicProductResearchService,
  type PublicProductResearchAttempt,
  type PublicProductResearchHost,
} from "./public-product-research";

const gtin = "00036000291452";
const url = "https://example.com/products/synthetic-kettle";
const name = "Synthetic Brand Kettle 2 L 4 Pack";
const quote = `${name} NET WT 12 OZ (340g) — GTIN ${gtin}`;
const call = {
  callId: "synthetic-call",
  generation: "generation-1",
  focus: "listing",
} as const;

function page({
  code = gtin,
  text = quote,
  competingVariant = false,
  model = "MODEL-4",
  brand = "Synthetic Brand",
}: {
  code?: string;
  text?: string;
  competingVariant?: boolean;
  model?: string;
  brand?: string;
} = {}) {
  const item = {
    "@type": "Product",
    name,
    gtin14: code,
    brand,
    mpn: model,
  };
  const products = competingVariant
    ? [item, { ...item, name: "Synthetic Brand Kettle 1 L 2 Pack" }]
    : item;
  return new Response(
    `<html><head><script type="application/ld+json">${JSON.stringify(products)}</script></head><body><main><h1>${text}</h1><p>This is a synthetic public product detail page with manufacturer information and specifications.</p></main></body></html>`,
    { headers: { "content-type": "text/html" } },
  );
}

function fixture(
  fetcher = vi.fn(async () => page()),
  rendered?: string[],
  finalUrl = url,
) {
  const quickAction = vi.fn(
    async (_action: string, _options: { allowRequestPattern: string[] }) =>
      Response.json({
        success: true,
        result: {
          accessibilityTree: {
            role: "RootWebArea",
            children: rendered?.map((text) =>
              text.startsWith("# ")
                ? { role: "heading", level: 1, name: text.slice(2) }
                : { role: "StaticText", name: text },
            ),
          },
        },
        meta: { status: 200, finalUrl },
      }),
  );
  const target = {
    id: "product-1",
    gtins: [gtin],
    brand: "Synthetic Brand" as string | null,
    model: "MODEL-4" as string | null,
    name,
    size: "2 L",
    color: "Steel",
    unattended: false,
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
    // SAFETY: synthetic bindings use only quickAction and the gateway budget and recording methods.
    browser: rendered
      ? ({
          quickAction,
        } as unknown as import("~/server/generic/web-fetch/service/browser-run").BrowserRunBinding)
      : null,
    egress: rendered
      ? ({
          getHostCooldown: async () => null,
          checkAndReserveBrowserBudget: async () => ({ allowed: true }),
          recordAttempt: async () => null,
        } as unknown as import("~/server/generic/web-fetch/repo/egress-client").WebFetchEgressClient)
      : null,
  });
  const ask = vi.fn(async () => ({
    text: JSON.stringify({
      answer: "UNTRUSTED_GENERATED_ANSWER",
      sources: [{ url, title: "UNTRUSTED_TITLE", quote }],
    }),
  }));
  return { service, ask, fetcher, target, state, attempts, quickAction };
}

describe("public Product research", () => {
  it("checks a bound public listing before sharing catalog terms with search", async () => {
    const { target, service, fetcher, ask } = fixture();
    Object.assign(target, {
      unattended: true,
      gtins: [],
      listingBindings: [
        {
          productId: target.id,
          host: "example.com",
          url,
          lineName: name,
          sku: null,
          issuer: null,
          identifier: null,
        },
      ],
    });
    await researchPublicProduct(service, call, ask);
    expect(ask).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await researchPublicProduct(service, call, ask);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  });

  it("searches from five catalog fields when an item has no barcode", async () => {
    const { service, ask, target } = fixture();
    target.gtins = [];
    target.unattended = true;
    target.name = `${name} (JANE EXAMPLE)`;
    Object.assign(target, {
      notes: "PRIVATE_NOTE",
      orderId: "PRIVATE_ORDER",
      account: "PRIVATE_ACCOUNT",
      price: "$123.45",
      personalization: "PRIVATE_MONOGRAM",
    });
    expect(await researchPublicProduct(service, call, ask)).toMatchObject({
      status: "unverified",
      preview: { sourceUrl: url, matchBasis: "product_terms" },
    });
    expect(ask.mock.calls).toEqual([
      [
        expect.any(String),
        `Find the manufacturer's or seller's product listing. ${JSON.stringify({
          name,
          brand: "Synthetic Brand",
          model: "MODEL-4",
          size: "2 L",
          color: "Steel",
        })}`,
        call.generation,
      ],
    ]);
    await researchPublicProduct(
      service,
      { ...call, callId: "another-run" },
      ask,
    );
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it.each([
    "Kettle (personalization Jane Example)",
    "Kettle — Order 123-456",
    "Kettle custom engraving",
    "Kettle $22.50",
    "Kettle\nJane Example",
    "Kettle user@example.com",
    "Travel mug - For Jane Smith",
    "Plaque - 123 Main Street",
    "Canvas tote embroidered Jane Doe",
    "Photo book jane.example.com",
    "Plate - Happy Birthday Sam",
    "Tee AB-123456",
  ])("refuses public discovery from %s", async (title) => {
    const { service, ask, target, fetcher } = fixture();
    target.name = title;
    target.unattended = true;
    expect(await researchPublicProduct(service, call, ask)).toEqual({
      status: "unverified",
      reason: "no_safe_search_terms",
    });
    expect(ask).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  const privateTerms = [
    "Embroidered Hat for Jamie Doe",
    "Mug 123 Test St Apt 4",
    "Kettle shop.example/p/ABCD",
    "Kettle 19.99USD",
    "Kettle ORD-AB12345",
  ];
  const catalogFields = ["name", "brand", "model", "size", "color"] as const;
  it.each(
    catalogFields.flatMap((field) =>
      privateTerms.map((text) => [field, text] as const),
    ),
  )("blocks private catalog %s before asking about %s", async (field, text) => {
    const { service, ask, target, fetcher } = fixture();
    target[field] = text;
    target.unattended = true;
    expect(await researchPublicProduct(service, call, ask)).toEqual({
      status: "unverified",
      reason: "no_safe_search_terms",
    });
    expect(ask).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["Synthetic Road Helmet for Adults", "Synthetic Embroidered Hat"])(
    "keeps the catalog name %s with an audience or product descriptor",
    async (catalogName) => {
      const { service, ask, target } = fixture();
      Object.assign(target, {
        unattended: true,
        name: catalogName,
        brand: "St. Ives",
        model: "AX-10",
        size: "10.25 in",
        color: "Ash Gray",
      });
      await researchPublicProduct(service, call, ask);
      expect(ask).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(
          JSON.stringify({
            name: target.name,
            brand: target.brand,
            model: target.model,
            size: target.size,
            color: target.color,
          }),
        ),
        call.generation,
      );
    },
  );

  it("keeps known GTINs local and independently checks a visible model", async () => {
    const modelQuote = `${quote} Model: MODEL-4`;
    const { service, target, fetcher } = fixture(
      vi.fn(async () => page({ text: modelQuote })),
    );
    target.unattended = true;
    target.model = null;
    const ask = vi.fn(async () => ({
      text: JSON.stringify({
        answer: "Model MODEL-4",
        sources: [{ url, title: name, quote: modelQuote }],
      }),
    }));
    expect(await researchPublicProduct(service, call, ask)).toMatchObject({
      status: "verified",
      gtin,
      facts: [
        {
          field: "model",
          value: "MODEL-4",
          sourceUrl: url,
          excerpt: modelQuote,
        },
      ],
    });
    expect(JSON.stringify(ask.mock.calls)).not.toContain(gtin);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    { field: "model", label: "Model", supplied: "AX-1", visible: "AX-10" },
    { field: "model", label: "Model", supplied: "AX-1", visible: "AX-1-B" },
    {
      field: "brand",
      label: "Brand",
      supplied: "Synthetic",
      visible: "Synthetic Brand",
    },
  ] as const)(
    "rejects the shortened $field $supplied when the listing prints $visible",
    async ({ field, label, supplied, visible }) => {
      const excerpt = `${quote} ${label}: ${supplied}`;
      const { service, target } = fixture(
        vi.fn(async () =>
          page({
            [field]: supplied,
            text: `${quote} ${label}: ${visible}`,
          }),
        ),
      );
      target.unattended = true;
      target[field] = null;
      const result = await researchPublicProduct(service, call, async () => ({
        text: JSON.stringify({
          answer: supplied,
          sources: [{ url, title: name, quote: excerpt }],
        }),
      }));
      expect(result.status).toBe("verified");
      expect(result).not.toHaveProperty("facts");
    },
  );

  it("keeps mixed variants out of no-barcode previews", async () => {
    const { service, ask, target } = fixture(
      vi.fn(async () => page({ competingVariant: true })),
    );
    target.gtins = [];
    target.unattended = true;
    expect(await researchPublicProduct(service, call, ask)).toEqual({
      status: "unverified",
      reason: "source_unverified",
      citationFailure: "ambiguous",
    });
  });

  it("keeps a fact with independent proof and holds conflicting model values", async () => {
    const otherUrl = "https://example.com/products/synthetic-kettle-details";
    const first = `${quote} Brand: Synthetic Brand | Model: MODEL-4`;
    const second = `${quote} Model: MODEL-8`;
    const fetcher = vi.fn(async () => page({ text: first }));
    fetcher.mockResolvedValueOnce(page({ text: first }));
    fetcher.mockResolvedValueOnce(page({ text: second, model: "MODEL-8" }));
    const { service, target } = fixture(fetcher);
    target.unattended = true;
    target.model = null;
    const answer = async () => ({
      text: JSON.stringify({
        answer: "Published information",
        sources: [
          { url, title: name, quote: first },
          { url: otherUrl, title: name, quote: second },
        ],
      }),
    });
    expect(await researchPublicProduct(service, call, answer)).toMatchObject({
      status: "verified",
      facts: [{ field: "brand", value: "Synthetic Brand", sourceUrl: url }],
      conflictingFacts: [
        { field: "model", value: "MODEL-4", sourceUrl: url, excerpt: first },
        {
          field: "model",
          value: "MODEL-8",
          sourceUrl: otherUrl,
          excerpt: second,
        },
      ],
    });
  });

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

  it("retains only measured label facts with the verified citation and reuses the same read", async () => {
    const product = {
      "@type": "Product",
      name,
      gtin14: gtin,
      brand: "Synthetic Brand",
      mpn: "MODEL-4",
      ingredients: "Oats, salt",
      weight: "340 g",
      nutrition: {
        servingSize: "35 g",
        calories: "120 kcal",
        sodiumContent: "0 mg",
        proteinContent: "<1 g",
      },
    };
    const markup = (value: unknown) =>
      `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
    expect(extractHtmlStructuredMetadata(markup(product))).not.toHaveProperty(
      "listingLabel",
    );
    const read = async (value: unknown, extra = "", status = 200) => {
      const { service, ask, fetcher } = fixture(
        vi.fn(
          async () =>
            new Response(
              `<html><head>${markup(value)}${extra}</head><body><main><h1>${quote}</h1><p>This is a synthetic manufacturer page with public product information and measured serving details.</p></main></body></html>`,
              { status, headers: { "content-type": "text/html" } },
            ),
        ),
      );
      const result = await researchPublicProduct(service, call, ask);
      expect(await researchPublicProduct(service, call, ask)).toEqual(result);
      expect(fetcher).toHaveBeenCalledTimes(1);
      return result;
    };
    expect(await read({ "@graph": [product] })).toMatchObject({
      status: "verified",
      sourceUrl: url,
      label: {
        ingredients: "Oats, salt",
        packageWeight: "340 g",
        servingGrams: 35,
        nutrients: { kcal: 120, sodium: 0 },
      },
    });
    expect(
      await read({
        ...product,
        ingredients: "Oats. Account: member@example.test",
      }),
    ).not.toHaveProperty("label.ingredients");
    for (const result of [
      await read({ ...product, gtin12: "012345678905" }),
      await read({
        ...product,
        related: { "@type": "Product", gtin12: "012345678905" },
      }),
      await read(
        product,
        markup({
          ...product,
          nutrition: { calories: "140 kcal", servingSize: "35 g" },
        }),
      ),
      await read(product, '<script type="application/ld+json">{</script>'),
      await read(product, markup({}).repeat(24)),
      await read(product, '<script type="application/ld+json">{'),
      await read(product, "", 206),
    ])
      expect(result).not.toHaveProperty("label");
  });
  const shell = () =>
    new Response(
      "<html><title>Store</title><script src='/app.js'></script></html>",
      { headers: { "content-type": "text/html" } },
    );
  const label = ["# " + name, "NET WT 12 OZ (340g) — GTIN", gtin];
  it("keeps one rendered public label as a preview and reuses the same citation", async () => {
    const { service, ask, quickAction, fetcher } = fixture(
      vi.fn(async () => shell()),
      label,
    );
    const first = await researchPublicProduct(service, call, ask);
    expect(first).toMatchObject({
      status: "unverified",
      preview: { sourceUrl: url, excerpt: quote },
    });
    const second = await researchPublicProduct(
      service,
      { ...call, callId: "two", focus: "specifications" },
      ask,
    );
    expect(second).toMatchObject({
      status: "unverified",
      preview: { sourceUrl: url, excerpt: quote },
    });
    expect(quickAction).toHaveBeenCalledTimes(1);
    const [action, options] = quickAction.mock.calls[0]!;
    expect(action).toBe("accessibilityTree");
    const allowed = (path: string) =>
      options.allowRequestPattern.some((pattern) =>
        new RegExp(pattern, "u").test(new URL(path, url).href),
      );
    expect(allowed(url)).toBe(true);
    expect(allowed("/assets/main.js?v=42")).toBe(true);
    expect(allowed("/assets/main.js?token=secret")).toBe(false);
    expect(allowed("/account")).toBe(false);
    expect(allowed("https://other.example/assets/main.js")).toBe(false);
    expect(second).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(
    [
      [...label, "# Another"],
      [...label, "04006381333931"],
      [label[0]!, label[1]!, "04006381333931"],
      [label[0]!, "part", gtin],
    ].map((body) => ({ body })),
  )("rejects ambiguous or unsupported rendered excerpts", async ({ body }) => {
    const { service, ask } = fixture(
      vi.fn(async () => shell()),
      body,
    );
    const result = await researchPublicProduct(service, call, ask);
    expect(result.status).toBe("unverified");
    expect(result).not.toHaveProperty("preview");
  });
  it("rejects a rendered page moved to another origin", async () => {
    const { service, ask } = fixture(
      vi.fn(async () => shell()),
      label,
      "https://unrelated.example/item",
    );
    expect(await researchPublicProduct(service, call, ask)).toMatchObject({
      status: "unverified",
    });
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
