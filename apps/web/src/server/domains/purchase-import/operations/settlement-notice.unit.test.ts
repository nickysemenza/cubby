import { describe, expect, it } from "vite-plus/test";

import { parseSettlementNotice } from "~/server/domains/message-intake/policy/settlement-notice";

const paypal = {
  sender: "PayPal <service@paypal.com>",
  subject: "Receipt for Your Payment to Example Shop",
  bodyText:
    "Transaction ID: SYNTHETIC00000001\nYou sent a payment of $1,234.50 USD to Example Shop\nTotal $1,234.50 USD",
  htmlText: null,
  htmlComplete: true,
};

describe("settlement notice templates", () => {
  it("extracts a single literal payment without translating currency or date", () => {
    expect(parseSettlementNotice(paypal)).toMatchObject({
      status: "ready",
      event: {
        kind: "purchase_payment",
        amountText: "$1,234.50 USD",
        currency: "USD",
        occurredOn: null,
        providerEventId: "SYNTHETIC00000001",
      },
    });
  });

  it("holds conflicting totals and a different currency", () => {
    expect(
      parseSettlementNotice({
        ...paypal,
        bodyText: paypal.bodyText.replace("Total $1,234.50", "Total $1,000.50"),
      }),
    ).toMatchObject({ status: "review" });
    expect(
      parseSettlementNotice({
        ...paypal,
        bodyText: paypal.bodyText.replaceAll("USD", "CAD"),
      }),
    ).toMatchObject({
      status: "review",
      amounts: expect.arrayContaining([
        { label: "Total", minor: 123450, currency: "CAD" },
      ]),
    });
  });

  it("holds an eBay payout containing separately printed fees", () => {
    expect(
      parseSettlementNotice({
        ...paypal,
        sender: "payments@ebay.com",
        subject: "Your eBay payout was sent",
        bodyText:
          "Payout ID: SYNTH-77\nPayout amount: USD 20.45\nPayout fee: USD 2.00",
      }),
    ).toMatchObject({
      status: "review",
      kind: "payout",
      reference: "SYNTH-77",
      amounts: [
        { label: "Payout amount", minor: 2045, currency: "USD" },
        { label: "Payout fee", minor: 200, currency: "USD" },
      ],
    });
  });

  it("extracts a single explicit refund for existing posted-transaction review", () => {
    expect(
      parseSettlementNotice({
        ...paypal,
        subject: "You received a refund",
        bodyText:
          "Refund Transaction ID: SYNTHETIC00000001\nRefund amount: $5.25 USD",
      }),
    ).toMatchObject({
      status: "ready",
      event: { kind: "refund", providerEventId: "SYNTHETIC00000001" },
      kind: "refund",
      amounts: [{ label: "Refund amount", minor: 525, currency: "USD" }],
    });
  });

  it("checks the envelope domain and rejects forwarded, incomplete and ambiguous originals", () => {
    expect(
      parseSettlementNotice({
        ...paypal,
        sender: "PayPal <fraud@paypal.example>",
      }),
    ).toBeNull();
    expect(
      parseSettlementNotice({
        ...paypal,
        bodyText: `----- Forwarded message -----\n${paypal.bodyText}`,
      }),
    ).toMatchObject({ status: "review" });
    expect(
      parseSettlementNotice({ ...paypal, htmlComplete: false }),
    ).toMatchObject({ status: "review" });
    expect(
      parseSettlementNotice({
        ...paypal,
        bodyText: paypal.bodyText.replaceAll(" USD", ""),
      }),
    ).toMatchObject({ status: "review" });
    expect(
      parseSettlementNotice({
        ...paypal,
        bodyText: `${paypal.bodyText}\nFee: $2.00`,
      }),
    ).toMatchObject({ status: "review" });
  });
});
