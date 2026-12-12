import { readFileSync } from "node:fs";

import { type RetailerIntakeOrder } from "@cubby/schemas/retailer-intake";
import { describe, expect, it } from "vite-plus/test";

import { verifiedReceiptSubmission } from "./intake-to-capture";
import { parsePrintedUsd, validateReceipt } from "./receipt-engine";

/**
 * The crate's own vectors, which its native tests and the extension's service
 * worker spec (`apps/chrome/tests/receipt-engine.spec.ts`) also run: the same
 * payloads must get the same answer from the same module in every host.
 */
type Golden = {
  usd: [text: string, cents: number | null][];
  orders: Record<string, RetailerIntakeOrder>;
  receipts: {
    name: string;
    refusal: string | null;
    base: string;
    set?: Record<string, unknown>;
    unset?: string[];
  }[];
};
// SAFETY: the crate's tests deserialize this file into the same shape.
const golden = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../../../crates/cubby-receipt/fixtures/receipts.json",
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

describe("receipt engine", () => {
  it("gives every golden receipt the verdict the crate and the extension give", () => {
    expect(
      receipts.map(({ name, order }) => [name, validateReceipt(order)]),
    ).toEqual(receipts.map(({ name, refusal }) => [name, refusal === null]));
  });

  it("enforces every golden verdict at the server intake boundary", () => {
    expect(
      receipts.map(({ name, order }) => [name, submitted(order).success]),
    ).toEqual(receipts.map(({ name, refusal }) => [name, refusal === null]));
  });

  it("parses golden printed USD amounts to signed whole cents", () => {
    expect(golden.usd.map(([text]) => [text, parsePrintedUsd(text)])).toEqual(
      golden.usd.map(([text, cents]) => [text, cents ?? NaN]),
    );
  });
});
