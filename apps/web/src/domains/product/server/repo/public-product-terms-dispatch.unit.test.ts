import {
  cleanPublicProductTerms,
  type PublicProductTerms,
} from "@cubby/schemas/values/public-product-terms";
import { describe, expect, it, vi } from "vite-plus/test";

import { publicProductResearchService } from "~/domains/product/server/service/public-product-research";
import { researchPublicProduct } from "~/domains/purchase-agent/server/service/product-research";

const call = {
  callId: "synthetic-terms",
  generation: "synthetic-generation",
  focus: "listing",
} as const;

describe("public catalog search terms", () => {
  it("keeps packaging, color and weight but drops the title after free text", () => {
    const name = "PETG Matte - Ash Gray / Refill / 1kg";
    const color = "Ash Gray";
    expect(cleanPublicProductTerms({ name, color })).toEqual({ name, color });
    expect(
      cleanPublicProductTerms({ name: name.replace("Refill", "Refill Jamie") }),
    ).toEqual({ name: "PETG Matte - Ash Gray" });
  });

  it.each(["Cast iron skillet", "Running shoes", "Phone case"])(
    "accepts the ordinary catalog name %s",
    (name) => {
      expect(cleanPublicProductTerms({ name })).toEqual({ name });
    },
  );

  it.each([
    ["Mug - Rose", "Mug"],
    ["Mug - Gray Rose", "Mug"],
    ["Mug - Hope / Refill / 12 oz", "Mug"],
    ["Canvas Tote / Example Person", "Canvas Tote"],
    ["Travel Mug: Gift For Jamie Doe", "Travel Mug"],
    ["Dog Tag – 123 Example Way", "Dog Tag"],
  ])("sends only the safe heading from %s", async (title, name) => {
    const ask = vi.fn(async () => ({
      text: '{"answer":"not found","sources":[]}',
    }));
    const service = publicProductResearchService({
      withTarget: (_generation, operation) =>
        operation({
          target: {
            id: "synthetic-product",
            name: title,
            brand: null,
            model: "ORD-1234",
            size: "1234",
            color: "Rose",
            gtins: [],
            unattended: true,
          },
          ownerRunId: "synthetic-run",
          grantId: "synthetic-grant",
          findCall: async () => undefined,
          list: async () => [],
          insert: vi.fn(),
          recordReuse: vi.fn(),
          complete: vi.fn(),
        }),
    });
    await researchPublicProduct(service, call, ask);
    expect(ask).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      `Find the manufacturer's or seller's product listing. ${JSON.stringify({ name })}`,
      call.generation,
    );
  });

  it.each([
    "Plaque - 123 Example Way",
    "Kettle 0000 0000 0000 0000",
    "Mug Example Person",
    "Example Person Mug",
    "Plaque - Example Person",
    "Poster P.O. Box 1234",
    "Canvas Tote Printed With Example Person",
    "Canvas Tote 123 N. Example St",
    "Dog Tag Example 000/000/0000",
  ])("holds synthetic title %s before reserving or sending", async (name) => {
    const insert = vi.fn();
    const ask = vi.fn();
    const service = publicProductResearchService({
      withTarget: (_generation, operation) =>
        operation({
          target: {
            id: "synthetic-product",
            name,
            brand: null,
            model: null,
            gtins: [],
            unattended: true,
          },
          ownerRunId: "synthetic-run",
          grantId: "synthetic-grant",
          findCall: async () => undefined,
          list: async () => [],
          insert,
          recordReuse: vi.fn(),
          complete: vi.fn(),
        }),
    });
    expect(await researchPublicProduct(service, call, ask)).toEqual({
      status: "unverified",
      reason: "no_safe_search_terms",
    });
    expect(insert).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([
    "Poster P.O. Box 1234",
    "Canvas Tote Printed With Example Person",
    "Dog Tag Example 000/000/0000",
  ])("rejects unproved reserved terms before dispatch", async (name) => {
    const ask = vi.fn();
    const verify = vi.fn();
    expect(
      await researchPublicProduct(
        {
          reserve: async () => ({
            kind: "reserved",
            revision: "synthetic-revision",
            terms: { name },
          }),
          verify,
        },
        call,
        ask,
      ),
    ).toEqual({ status: "unverified", reason: "no_exact_identifier" });
    expect(ask).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });

  it("cleans reserved terms again immediately before dispatch", async () => {
    const ask = vi.fn(async () => ({
      text: '{"answer":"not found","sources":[]}',
    }));
    const verify = vi.fn(
      async () =>
        ({ status: "unverified", reason: "no_cited_source" }) as const,
    );
    await researchPublicProduct(
      {
        reserve: async () => ({
          kind: "reserved",
          revision: "synthetic-revision",
          terms: {
            name: "Mug - Rose",
            color: "Rose",
            model: "ORD-1234",
            size: "1234",
          },
        }),
        verify,
      },
      call,
      ask,
    );
    expect(ask).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      'Find the manufacturer\'s or seller\'s product listing. {"name":"Mug"}',
      call.generation,
    );
    expect(verify).toHaveBeenCalledOnce();
  });

  it("sends supported catalog qualifiers and drops unsupported optional terms", async () => {
    const raw = {
      name: "St. Ives Travel Mug - Stainless Steel 16 oz",
      brand: "St. Ives",
      model: "Example Person",
      color: "Summer Sunset",
      size: "16 oz",
    } satisfies PublicProductTerms;
    const terms = { name: raw.name, brand: raw.brand, size: raw.size };
    expect(cleanPublicProductTerms(raw, raw.brand)).toEqual(terms);
    const ask = vi.fn(async () => ({
      text: '{"answer":"not found","sources":[]}',
    }));
    await researchPublicProduct(
      {
        reserve: async () => ({
          kind: "reserved",
          revision: "synthetic-revision",
          terms: raw,
          trustedBrand: raw.brand,
        }),
        verify: async () => ({
          status: "unverified",
          reason: "no_cited_source",
        }),
      },
      call,
      ask,
    );
    expect(ask).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(JSON.stringify(terms)),
      call.generation,
    );
  });

  it("does not use an arbitrary brand to authorize unfamiliar title words", () => {
    expect(
      cleanPublicProductTerms({
        name: "Example Person Canvas Tote",
        brand: "Example Person",
      }),
    ).toEqual({ name: "Canvas Tote" });
    expect(
      cleanPublicProductTerms({ name: "Canvas Tote", brand: "Example Person" }),
    ).toEqual({ name: "Canvas Tote" });
    expect(
      cleanPublicProductTerms({ name: "Dog Tag", size: "000/000/0000" }),
    ).toEqual({ name: "Dog Tag" });
    expect(
      cleanPublicProductTerms({
        name: "Phone case",
        size: "12.50",
        color: "Red Green",
      }),
    ).toEqual({ name: "Phone case" });
  });
});
