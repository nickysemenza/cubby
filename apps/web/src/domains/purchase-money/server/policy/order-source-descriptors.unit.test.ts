import { describe, expect, it } from "vite-plus/test";

import {
  canRefineOrderPrincipals,
  orderAuthorityRank,
} from "./order-source-descriptors";

describe("canRefineOrderPrincipals", () => {
  it("accepts identical principal lines with equal known prices", () => {
    expect(
      canRefineOrderPrincipals(
        [
          {
            lineKind: "principal",
            title: "Synthetic Wrench",
            amountMinor: 1500n,
            quantity: 1,
          },
          {
            lineKind: "other_adjustment",
            title: "Combined fees",
            amountMinor: 350n,
            quantity: null,
          },
        ],
        [
          {
            lineKind: "principal",
            title: "synthetic wrench",
            amountMinor: 1500n,
            quantity: 1,
          },
          {
            lineKind: "tax",
            title: "Tax",
            amountMinor: 150n,
            quantity: null,
          },
          {
            lineKind: "shipping",
            title: "Shipping",
            amountMinor: 200n,
            quantity: null,
          },
        ],
      ),
    ).toBe(true);
  });

  it("allows safe null-to-known unit-price refinement on unpriced principal lines", () => {
    expect(
      canRefineOrderPrincipals(
        [
          {
            lineKind: "principal",
            title: "Synthetic Filter Pack",
            amountMinor: null,
            quantity: 2,
          },
          {
            lineKind: "principal",
            title: "Synthetic Gasket",
            amountMinor: null,
            quantity: 1,
          },
        ],
        [
          {
            lineKind: "principal",
            title: "Synthetic Filter Pack",
            amountMinor: 2400n,
            quantity: 2,
          },
          {
            lineKind: "principal",
            title: "Synthetic Gasket",
            amountMinor: 600n,
            quantity: 1,
          },
        ],
      ),
    ).toBe(true);
  });

  it("allows mixed refinement when already-known prices stay equal and null prices become known", () => {
    expect(
      canRefineOrderPrincipals(
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: 1200n,
            quantity: 1,
          },
          {
            lineKind: "principal",
            title: "Item B",
            amountMinor: null,
            quantity: 1,
          },
        ],
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: 1200n,
            quantity: 1,
          },
          {
            lineKind: "principal",
            title: "Item B",
            amountMinor: 800n,
            quantity: 1,
          },
        ],
      ),
    ).toBe(true);
  });

  it("rejects conflicting known prices or known-to-null downgrades", () => {
    expect(
      canRefineOrderPrincipals(
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: 1200n,
            quantity: 1,
          },
        ],
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: 1500n,
            quantity: 1,
          },
        ],
      ),
    ).toBe(false);

    expect(
      canRefineOrderPrincipals(
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: 1200n,
            quantity: 1,
          },
        ],
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: null,
            quantity: 1,
          },
        ],
      ),
    ).toBe(false);
  });

  it("rejects quantity or title mismatches", () => {
    expect(
      canRefineOrderPrincipals(
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: null,
            quantity: 1,
          },
        ],
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: 1200n,
            quantity: 2,
          },
        ],
      ),
    ).toBe(false);

    expect(
      canRefineOrderPrincipals(
        [
          {
            lineKind: "principal",
            title: "Item A",
            amountMinor: null,
            quantity: 1,
          },
        ],
        [
          {
            lineKind: "principal",
            title: "Item B",
            amountMinor: 1200n,
            quantity: 1,
          },
        ],
      ),
    ).toBe(false);
  });

  it("ranks priced complete captures above unpriced aggregate captures", () => {
    const unpricedRank = orderAuthorityRank("mail_message", {
      orderId: "SYNTH-1",
      orderedAt: "2026-09-01T12:00:00Z",
      merchant: "Synthetic Shop",
      currency: "USD",
      printedGrandTotal: 30,
      lines: [{ title: "Item A", amount: null, lineKind: "principal" }],
      payments: [],
    });
    const pricedRank = orderAuthorityRank("mail_message", {
      orderId: "SYNTH-1",
      orderedAt: "2026-09-01T12:00:00Z",
      merchant: "Synthetic Shop",
      currency: "USD",
      printedGrandTotal: 30,
      lines: [{ title: "Item A", amount: 30, lineKind: "principal" }],
      payments: [],
    });
    expect(unpricedRank).toBeLessThan(pricedRank);
  });
});
