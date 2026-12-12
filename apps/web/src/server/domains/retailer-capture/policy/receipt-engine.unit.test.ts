import { readFileSync } from "node:fs";

import {
  retailerIntakeSubmission,
  type RetailerIntakeOrder,
} from "@cubby/schemas/retailer-intake";
import { describe, expect, it } from "vite-plus/test";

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
    beyondSchema?: boolean;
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
  retailerIntakeSubmission.safeParse({
    version: 1,
    client: "chrome_extension",
    order,
  });

/** Every single-field change to `order` that keeps it an intake payload. */
function* variants(order: RetailerIntakeOrder): Generator<RetailerIntakeOrder> {
  const change = (path: Path, value: unknown) => changed(order, path, value);
  // A golden order is the payload as sent, where `charges` may be absent.
  const charges = order.charges ?? [];
  const amounts: [Path, number | null][] = [
    [["grandTotal"], order.grandTotal],
    ...order.lines.map((line, index): [Path, number | null] => [
      ["lines", index, "amount"],
      line.amount,
    ]),
    ...charges.map((charge, index): [Path, number] => [
      ["charges", index, "amount"],
      charge.amount,
    ]),
    ...(order.giftCardRefunds ?? []).map((refund, index): [Path, number] => [
      ["giftCardRefunds", index, "amount"],
      refund.amount,
    ]),
  ];
  if (order.giftCardApplied !== undefined)
    amounts.push([["giftCardApplied"], order.giftCardApplied]);
  for (const [path, amount] of amounts) {
    yield change(path, null);
    yield change(path, 0);
    if (amount === null) continue;
    yield change(path, -amount);
    for (const cents of [-1, 1, 100])
      yield change(path, (Math.round(amount * 100) + cents) / 100);
    yield change(path, amount + 0.005);
    yield change(path, 1_000_000.01);
  }
  for (const value of ["CAD", "usd"]) yield change(["currency"], value);
  for (const value of [null, "2026-02-30", "2027-01-01"])
    yield change(["orderedAt"], value);
  for (const path of ["gp/your-account", "uff/your-account", "fopo"])
    yield change(
      ["pageUrl"],
      `https://www.amazon.com/${path}/order-details?orderID=${order.orderId}`,
    );
  for (const index of order.lines.keys()) {
    yield change(["lines", index, "unit"], "lb");
    yield change(["lines", index, "unit"], "kg");
    for (const quantity of [0, 1.5, 3])
      yield change(["lines", index, "quantity"], quantity);
  }
  for (const index of charges.keys())
    for (const kind of ["shipping", "tax", "discount", "fee", "tip", "gift"])
      yield change(["charges", index, "kind"], kind);
  yield change(["giftCardApplied"], 10);
  yield change(
    ["giftCardRefunds"],
    [{ reference: "SYN-REF-9", amount: 1, creditedAt: "2026-01-21" }],
  );
}

describe("receipt engine", () => {
  it("gives every golden receipt the verdict the crate and the extension give", () => {
    expect(
      receipts.map(({ name, order }) => [name, validateReceipt(order)]),
    ).toEqual(receipts.map(({ name, refusal }) => [name, refusal === null]));
  });

  it("accepts a golden receipt as the endpoint sees it, after the schema parses it", () => {
    const accepted = receipts.filter(({ refusal }) => refusal === null);
    expect(accepted.length).toBeGreaterThan(0);
    expect(
      accepted.map(({ name, order }) => {
        const submission = submitted(order);
        return [
          name,
          submission.success && validateReceipt(submission.data.order),
        ];
      }),
    ).toEqual(accepted.map(({ name }) => [name, true]));
  });

  // The intake schema still carries its own copy of this arithmetic. Until it
  // defers to the engine, the two must not drift: delete this test with that
  // copy, not before.
  it("agrees with the intake schema's own receipt arithmetic", () => {
    expect(
      receipts.map(({ name, order }) => [name, submitted(order).success]),
    ).toEqual(
      receipts.map(({ name, refusal, beyondSchema }) => [
        name,
        refusal === null || beyondSchema === true,
      ]),
    );

    const verdicts = { accepted: 0, refused: 0 };
    const disagreements: unknown[] = [];
    for (const { name, refusal, order } of receipts) {
      if (refusal !== null) continue;
      for (const variant of variants(order)) {
        const submission = submitted(variant);
        // As the endpoint does: the engine sees what the schema parsed (an
        // upper-cased currency, say), or else the payload the schema refused.
        const valid = validateReceipt(
          submission.success ? submission.data.order : variant,
        );
        if (valid !== submission.success)
          disagreements.push({ name, variant, engine: valid });
        verdicts[submission.success ? "accepted" : "refused"] += 1;
      }
    }
    expect(disagreements).toEqual([]);
    expect(verdicts.accepted).toBeGreaterThan(50);
    expect(verdicts.refused).toBeGreaterThan(50);
  });

  it("parses golden printed USD amounts to signed whole cents", () => {
    expect(golden.usd.map(([text]) => [text, parsePrintedUsd(text)])).toEqual(
      golden.usd.map(([text, cents]) => [text, cents ?? NaN]),
    );
  });
});
