import type { ProductId } from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db";

import { resolveProductPublicUrls } from "./public-urls";

vi.mock("~/server/db/helpers/core", () => ({ getDb: () => ({}) }));

// Every URL and identifier here is synthetic.
const PRODUCT = "00000000-0000-4000-8000-0000000000aa" as ProductId;

type IdentifierRow = Parameters<typeof resolveProductPublicUrls>[2][number];

/** A stored identifier row; `kind` may be a legacy value outside the enum. */
const row = (patch: {
  source: string;
  kind: string;
  externalId: string;
  url: string | null;
}) => patch as IdentifierRow;

describe("product public URLs", () => {
  it("passes every recorded external-id URL through the safe page verifier", async () => {
    const urls = await resolveProductPublicUrls(
      {} as Database,
      PRODUCT,
      [
        row({
          source: "amazon",
          kind: "asin",
          externalId: "B000SYNTH1",
          url: null,
        }),
        row({
          source: "synthetic-shop",
          kind: "item_number",
          externalId: "SYN-1",
          url: "https://shop.example.test/products/syn-1?sku=SYN-1",
        }),
        row({
          source: "synthetic-shop",
          kind: "item_number",
          externalId: "SYN-2",
          url: "https://shop.example.test/products/syn-2?token=abc",
        }),
        row({
          source: "synthetic-shop",
          kind: "item_number",
          externalId: "SYN-3",
          url: "https://shop.example.test/p?id=member%40example.test",
        }),
        row({
          source: "synthetic-shop",
          kind: "item_number",
          externalId: "SYN-4",
          url: "http://shop.example.test/products/syn-4",
        }),
        row({
          source: "synthetic-shop",
          kind: "unknown_kind",
          externalId: "SYN-5",
          url: "https://shop.example.test/account/%2563ancel",
        }),
      ],
      [],
    );
    expect(urls).toEqual([
      "https://www.amazon.com/dp/B000SYNTH1",
      "https://shop.example.test/products/syn-1?sku=SYN-1",
    ]);
  });
});
