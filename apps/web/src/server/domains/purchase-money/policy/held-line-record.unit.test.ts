/** Synthetic captures: a refund capture's line-record answer never retains the charged item. */
import { describe, expect, it } from "vitest";

import { heldLineRecord } from "~/server/domains/purchase-money/policy/held-line-record";

const items = new Map<string, { cost: bigint | null }>([
  ["charged", { cost: 2742n }],
  ["refunded", { cost: -2742n }],
  ["tax-refund", { cost: -310n }],
  ["unpriced", { cost: null }],
]);
const recorded = (id: string) => items.get(id);
const set = (value: string) => ({ kind: "set", value });

describe("heldLineRecord", () => {
  it("lets a refund line retain the refunded item", () => {
    expect(heldLineRecord(set("refunded"), -2742n, recorded)).toEqual(
      set("refunded"),
    );
  });

  it("drops a refund answer for the confirmation's line at the same position", () => {
    expect(heldLineRecord(set("refunded"), 2742n, recorded)).toBeUndefined();
  });

  it("drops a refunded item for a free line", () => {
    expect(heldLineRecord(set("tax-refund"), 0n, recorded)).toBeUndefined();
  });

  it("keeps answers it cannot price or find", () => {
    expect(heldLineRecord(set("unpriced"), 2742n, recorded)).toEqual(
      set("unpriced"),
    );
    expect(heldLineRecord(set("elsewhere"), 2742n, recorded)).toEqual(
      set("elsewhere"),
    );
    expect(heldLineRecord(set("refunded"), null, recorded)).toEqual(
      set("refunded"),
    );
  });

  it("keeps an explicit no-item answer", () => {
    const none = { kind: "none" };
    expect(heldLineRecord(none, 2742n, recorded)).toBe(none);
  });
});
