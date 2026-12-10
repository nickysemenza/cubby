import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import { MISSING_FACT_SINGLE_ROW_MIN_MINOR } from "~/server/domains/financial-transaction/policy/world-anomalies";

import {
  EMAIL_PURCHASER_SEARCHES,
  emailOrderAmountMinor,
  planEmailNeedsYou,
} from "./reconcile-email";

const MEMBER_ID = "00000000-0000-4000-8000-000000002001";

const unknownPurchaser = {
  settled: false,
  askPurchaser: true,
  hasPurchaserDecision: false,
  mailboxOwnerId: null,
  orderAmountMinor: 48_000n,
  retiredByRule: false,
};

describe("planEmailNeedsYou (zero-review Email contract)", () => {
  it("opens one quiet missing-fact card only for a material order nobody can attribute", () => {
    expect(planEmailNeedsYou(unknownPurchaser)).toEqual({
      kind: "ask_purchaser",
      missingFact: {
        fact: "Which household member made this purchase?",
        searchesTried: [...EMAIL_PURCHASER_SEARCHES],
        supplier: "member",
        unblocksCount: 1,
        materialityMinor: 48_000,
      },
    });
  });

  it("infers the purchaser from a member mailbox owner instead of asking", () => {
    expect(
      planEmailNeedsYou({ ...unknownPurchaser, mailboxOwnerId: MEMBER_ID }),
    ).toEqual({ kind: "none" });
  });

  it("emits nothing for an immaterial or unpriced order", () => {
    expect(
      planEmailNeedsYou({
        ...unknownPurchaser,
        orderAmountMinor: MISSING_FACT_SINGLE_ROW_MIN_MINOR - 1n,
      }),
    ).toEqual({ kind: "none" });
    expect(
      planEmailNeedsYou({ ...unknownPurchaser, orderAmountMinor: null }),
    ).toEqual({ kind: "none" });
  });

  it("weighs a refund by its magnitude", () => {
    expect(
      planEmailNeedsYou({
        ...unknownPurchaser,
        orderAmountMinor: -MISSING_FACT_SINGLE_ROW_MIN_MINOR,
      }),
    ).toMatchObject({
      kind: "ask_purchaser",
      missingFact: { materialityMinor: 25_000 },
    });
  });

  it("never asks once the Email is settled, decided, retired by a rule, or not a purchaser question", () => {
    for (const override of [
      { settled: true },
      { hasPurchaserDecision: true },
      { retiredByRule: true },
      // Order-to-Email ties alone never ask: the best Purchase is suggested.
      { askPurchaser: false },
    ]) {
      expect(planEmailNeedsYou({ ...unknownPurchaser, ...override })).toEqual({
        kind: "none",
      });
    }
  });
});

describe("emailOrderAmountMinor", () => {
  const observation = (printedGrandTotal: number | null, currency: string) => ({
    extraction: fromPartial<
      Parameters<typeof emailOrderAmountMinor>[1][number]["extraction"]
    >({ candidate: { printedGrandTotal, currency } }),
  });

  it("takes the largest magnitude across linked Purchases and USD extractions", () => {
    expect(
      emailOrderAmountMinor(
        [12_000n, null, -30_000n],
        [observation(310.5, "USD"), observation(999, "EUR")],
      ),
    ).toBe(31_050n);
  });

  it("is null when nothing carries an amount", () => {
    expect(
      emailOrderAmountMinor([null], [observation(null, "USD")]),
    ).toBeNull();
  });
});
