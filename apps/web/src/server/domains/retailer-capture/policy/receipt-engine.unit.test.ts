import { readFileSync } from "node:fs";

import {
  canonicalImageUrl,
  canonicalProductUrl,
  parsePrintedUsd,
  receiptRefusal,
} from "@cubby/schemas/receipt-validator";
import { type RetailerIntakeOrder } from "@cubby/schemas/retailer-intake";
import { describe, expect, it } from "vite-plus/test";

import { verifiedReceiptSubmission } from "./intake-to-capture";

/**
 * The shared validator's vectors, which the extension's service worker spec
 * (`apps/chrome/tests/receipt-engine.spec.ts`) also runs: the same payloads
 * must get the same answer from the same module in every host.
 */
type Golden = {
  usd: [text: string, cents: number | null][];
  product_urls: [url: string, canonical: string | null][];
  image_urls: [url: string, canonical: string | null][];
  orders: Record<string, RetailerIntakeOrder>;
  receipts: {
    name: string;
    refusal: string | null;
    base: string;
    set?: Record<string, unknown>;
    unset?: string[];
  }[];
};
// SAFETY: the Chrome spec reads this file into the same shape.
const golden = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../../../packages/schemas/src/__fixtures__/receipt-vectors.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Golden;

type Path = (string | number)[];
const REMOVE = Symbol("remove");

/** `order` with the value at `path` replaced, appended (`-`) or removed. */
function changed(order: RetailerIntakeOrder, path: Path, value: unknown) {
  const copy = structuredClone(order);
  // SAFETY: a path names a key inside an object or array of the order.
  let node = copy as unknown as Record<string | number, unknown>;
  for (const key of path.slice(0, -1))
    // SAFETY: as above, one level further in.
    node = node[key] as Record<string | number, unknown>;
  const key = path.at(-1)!;
  if (value === REMOVE) delete node[key];
  else if (Array.isArray(node) && key === "-") node.push(value);
  else node[key] = value;
  return copy;
}

/** Each golden receipt's payload: its base order after the case's changes. */
const receipts = golden.receipts.map(
  ({ base, set = {}, unset = [], ...receipt }) => {
    let order = golden.orders[base]!;
    for (const [pointer, value] of Object.entries(set))
      order = changed(order, pointer.slice(1).split("/"), value);
    for (const pointer of unset)
      order = changed(order, pointer.slice(1).split("/"), REMOVE);
    return { ...receipt, order };
  },
);

const submitted = (order: unknown) =>
  verifiedReceiptSubmission.safeParse({
    version: 1,
    client: "chrome_extension",
    order,
  });

describe("receipt validator", () => {
  it("gives every golden receipt its refusal code, or none", () => {
    expect(
      receipts.map(({ name, order }) => [name, receiptRefusal(order)]),
    ).toEqual(receipts.map(({ name, refusal }) => [name, refusal]));
  });

  it("enforces every golden verdict at the server intake boundary", () => {
    expect(
      receipts.map(({ name, order }) => [name, submitted(order).success]),
    ).toEqual(receipts.map(({ name, refusal }) => [name, refusal === null]));
  });

  it("names the refusal in the intake issue", () => {
    const refused = receipts.find(
      ({ refusal }) => refusal === "unsupported_payment",
    )!;
    expect(submitted(refused.order).error?.issues).toContainEqual(
      expect.objectContaining({
        path: ["order"],
        params: { refusal: "unsupported_payment" },
      }),
    );
  });

  it("refuses what is not an order payload", () => {
    for (const payload of [undefined, null, [], {}, { retailer: "amazon" }])
      expect(receiptRefusal(payload)).toBe("invalid_receipt");
  });

  it("parses golden printed USD amounts to signed whole cents", () => {
    expect(golden.usd.map(([text]) => [text, parsePrintedUsd(text)])).toEqual(
      golden.usd.map(([text, cents]) => [text, cents ?? NaN]),
    );
  });

  it("canonicalizes golden product and image addresses", () => {
    expect(
      golden.product_urls.map(([url]) => [url, canonicalProductUrl(url)]),
    ).toEqual(golden.product_urls);
    expect(
      golden.image_urls.map(([url]) => [url, canonicalImageUrl(url)]),
    ).toEqual(golden.image_urls);
  });
});
