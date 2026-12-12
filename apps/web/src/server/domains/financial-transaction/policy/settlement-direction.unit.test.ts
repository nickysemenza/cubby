/** Synthetic Purchases: automatic settlement never binds a movement that
 * runs against the Purchase's own direction. */
import { describe, expect, it } from "vite-plus/test";

import {
  opposesSettlementDirection,
  purchaseSettlementDirection,
} from "~/server/domains/financial-transaction/policy/settlement-direction";

const line = (
  costMinor: bigint | null,
  lineKind = "principal",
  options: { future?: boolean; economicRole?: string } = {},
) => ({
  costMinor,
  lineKind,
  future: options.future ?? false,
  economicRole: options.economicRole ?? "vendor",
});

describe("purchaseSettlementDirection", () => {
  it.each([
    ["a marketplace sale", [line(-1531n)], "sale"],
    ["a sale with a selling fee", [line(-1531n), line(200n, "fee")], "sale"],
    ["an acquisition", [line(3066n), line(250n, "tax")], "buy"],
    [
      "an acquisition with a discount",
      [line(3066n), line(-500n, "discount")],
      "buy",
    ],
    ["a purchase and a return", [line(3066n), line(-1000n)], "mixed"],
    ["no priced line", [line(null)], "unknown"],
    [
      "only future lines",
      [line(-1531n, "principal", { future: true })],
      "unknown",
    ],
    [
      "only reimbursement lines",
      [line(-1531n, "principal", { economicRole: "reimbursement" })],
      "unknown",
    ],
  ] as const)("%s → %s", (_, lines, expected) => {
    expect(purchaseSettlementDirection(lines)).toBe(expected);
  });
});

describe("opposesSettlementDirection", () => {
  it("refuses a buying charge onto a sale", () => {
    expect(
      opposesSettlementDirection("sale", {
        amountMinor: 3066n,
        kind: "purchase",
      }),
    ).toBe(true);
  });

  it("lets a payout settle a sale", () => {
    expect(
      opposesSettlementDirection("sale", {
        amountMinor: -1531n,
        kind: "income",
      }),
    ).toBe(false);
  });

  it("lets a refund to the buyer reach a sale", () => {
    expect(
      opposesSettlementDirection("sale", {
        amountMinor: 1531n,
        kind: "refund",
      }),
    ).toBe(false);
  });

  it("refuses a seller payout onto an acquisition", () => {
    expect(
      opposesSettlementDirection("buy", {
        amountMinor: -1531n,
        kind: "income",
      }),
    ).toBe(true);
  });

  it("lets a genuine refund reach an acquisition", () => {
    expect(
      opposesSettlementDirection("buy", {
        amountMinor: -1531n,
        kind: "refund",
      }),
    ).toBe(false);
  });

  it.each(["mixed", "unknown"] as const)(
    "never decides a %s Purchase",
    (direction) => {
      expect(
        opposesSettlementDirection(direction, {
          amountMinor: 3066n,
          kind: "purchase",
        }),
      ).toBe(false);
    },
  );
});
