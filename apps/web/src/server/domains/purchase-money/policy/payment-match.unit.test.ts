/** Synthetic split tickets: each traveller's identical leg posts as its own
 * equal charge, and every such charge settles the order. */
import { describe, expect, it } from "vitest";

import {
  completePaymentMatches,
  uniquePaymentAssignment,
  type ChargeMatchRead,
  type PaymentMatchRead,
} from "~/server/domains/purchase-money/policy/payment-match";

const chargedAt = new Date("2026-05-02T12:00:00.000Z");
const leg = (amountMinor: bigint, cardLastFour = "4242"): PaymentMatchRead => ({
  amountMinor,
  chargedAt,
  cardLastFour,
  tender: "card",
});
const charge = (id: string, amountMinor: bigint): ChargeMatchRead => ({
  id,
  amountMinor,
  occurredAt: chargedAt,
  cardLastFours: ["4242"],
  storedValue: false,
});

describe("completePaymentMatches", () => {
  it("allocates every equal split-ticket charge, not only the first", () => {
    const matches = completePaymentMatches(
      [leg(74801n), leg(74801n)],
      [charge("charge-a", 74801n), charge("charge-b", 74801n)],
    );
    expect(matches?.map((match) => match.transactionId).sort()).toEqual([
      "charge-a",
      "charge-b",
    ]);
  });

  it("still refuses when a third equal charge could pay either leg", () => {
    expect(
      completePaymentMatches(
        [leg(74801n), leg(74801n)],
        [
          charge("charge-a", 74801n),
          charge("charge-b", 74801n),
          charge("charge-c", 74801n),
        ],
      ),
    ).toBeNull();
  });

  it("still refuses a single leg with two equal charges", () => {
    expect(
      completePaymentMatches(
        [leg(18780n)],
        [charge("charge-a", 18780n), charge("charge-b", 18780n)],
      ),
    ).toBeNull();
  });
});

describe("uniquePaymentAssignment", () => {
  it("treats permutations inside an interchangeable class as one assignment", () => {
    const eligible = [
      ["a", "b"],
      ["a", "b"],
    ];
    expect(uniquePaymentAssignment(eligible)).toBe("ambiguous");
    const assigned = uniquePaymentAssignment(eligible, ["leg", "leg"]);
    expect(assigned).toBeInstanceOf(Map);
    expect([...(assigned as Map<number, string>).values()].sort()).toEqual([
      "a",
      "b",
    ]);
  });

  it("keeps distinguishable rows ambiguous", () => {
    expect(
      uniquePaymentAssignment(
        [
          ["a", "b"],
          ["a", "b"],
        ],
        ["leg-1", "leg-2"],
      ),
    ).toBe("ambiguous");
  });
});
