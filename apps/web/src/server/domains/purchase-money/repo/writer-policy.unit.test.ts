import { describe, expect, it } from "vitest";

import {
  decideLineWrite,
  matchCompletePaymentSet,
} from "~/server/domains/purchase-money/policy/import-lines";
import { completePaymentMatches } from "~/server/domains/purchase-money/policy/payment-match";
import { normalizePaymentSet } from "~/server/domains/purchase-money/policy/retained-payments";

describe("retained payment legs", () => {
  const chargedAt = new Date("2026-09-19T10:00:00.000Z");
  const fact = (
    evidenceIndex: number,
    cardLastFour: string | null,
    sourceClaimId = "receipt",
  ) => ({
    id: `${sourceClaimId}-${evidenceIndex}`,
    evidenceIndex,
    cardLastFour,
    sourceClaimId,
    amountMinor: 2_000n,
    chargedAt,
    tender: "card" as const,
  });

  it.each(["2222", null])(
    "preserves each same-day equal-amount leg with second card %s",
    (secondCard) => {
      const payments = normalizePaymentSet([
        fact(5, "1111"),
        fact(8, secondCard),
      ]);
      if (payments === "conflicting_sources")
        throw new Error("Valid split rejected");
      expect(
        payments.map(({ cardLastFour, facts }) => ({ cardLastFour, facts })),
      ).toEqual([
        {
          cardLastFour: "1111",
          facts: [{ id: "receipt-5", evidenceIndex: 5 }],
        },
        {
          cardLastFour: secondCard,
          facts: [{ id: "receipt-8", evidenceIndex: 8 }],
        },
      ]);
      expect(
        completePaymentMatches(
          payments,
          ["2222", "1111"].map((card) => ({
            id: card,
            amountMinor: 2_000n,
            occurredAt: chargedAt,
            cardLastFours: [card],
            storedValue: false,
          })),
        ),
      ).toMatchObject([
        { transactionId: "1111", paymentIndex: 0 },
        { transactionId: "2222", paymentIndex: 1 },
      ]);
    },
  );

  it("refines one unknown total into the printed split without assigning the aggregate to either leg", () => {
    const total = {
      ...fact(0, null, "summary"),
      tender: "unknown" as const,
      amountMinor: 4_000n,
    };
    const split = [fact(1, "1111"), fact(2, "2222")];
    for (const rows of [
      [total, ...split],
      [...split, total],
    ]) {
      expect(normalizePaymentSet(rows)).toEqual(normalizePaymentSet(split));
    }
    expect(
      normalizePaymentSet([{ ...total, amountMinor: 3_999n }, ...split]),
    ).toBe("conflicting_sources");
  });

  it("retains corroborating fact IDs across sources with different leg indices", () => {
    const payments = normalizePaymentSet([
      fact(5, "1111"),
      fact(8, "2222"),
      fact(1, "2222", "export"),
      fact(2, "1111", "export"),
    ]);
    if (payments === "conflicting_sources")
      throw new Error("Agreeing sources rejected");
    expect(payments.map(({ facts }) => facts.map(({ id }) => id))).toEqual([
      ["receipt-5", "export-2"],
      ["receipt-8", "export-1"],
    ]);
  });

  it("keeps the precise roster when another source cannot distinguish the legs", () => {
    const payments = normalizePaymentSet([
      fact(5, null),
      fact(8, null),
      fact(1, "2222", "export"),
      fact(2, "1111", "export"),
    ]);
    if (payments === "conflicting_sources")
      throw new Error("Agreeing sources rejected");
    expect(
      payments.map(({ cardLastFour, facts }) => [
        cardLastFour,
        facts.map(({ id }) => id),
      ]),
    ).toEqual([
      ["2222", ["export-1"]],
      ["1111", ["export-2"]],
    ]);
  });

  it("settles interchangeable split-ticket legs when the set of charges is unique", () => {
    const payments = normalizePaymentSet([fact(5, "1111"), fact(8, "1111")]);
    if (payments === "conflicting_sources")
      throw new Error("Valid split rejected");
    expect(
      completePaymentMatches(
        payments,
        ["one", "two"].map((id) => ({
          id,
          amountMinor: 2_000n,
          occurredAt: chargedAt,
          cardLastFours: ["1111"],
          storedValue: false,
        })),
      )
        ?.map((match) => match.transactionId)
        .sort(),
    ).toEqual(["one", "two"]);
  });
});

describe("purchase import writer policy", () => {
  const lines = [
    { title: "Filter", amount: 18, lineKind: "principal" as const },
    { title: "Shipping", amount: 2, lineKind: "shipping" as const },
  ];

  it("attaches equivalent independently arriving item lines without duplicating spend", () => {
    expect(
      decideLineWrite(
        lines.map((line, index) => ({
          id: `expense-${index}`,
          title: line.title,
          amount: line.amount,
          lineKind: line.lineKind,
          productId: null,
          tradeId: null,
          projectId: null,
          costType: "materials",
          sourceClaimed: true,
        })),
        lines,
      ),
    ).toEqual({ kind: "no_op" });
  });

  it("does not attach an equivalent price when the owned Product quantity conflicts", () => {
    expect(
      decideLineWrite(
        [
          {
            id: "expense-quantity",
            title: "Filter",
            amount: 18,
            lineKind: "principal",
            productId: "product-filter",
            productQuantity: 2,
            lineBasis: "item_line",
            tradeId: null,
            projectId: null,
            costType: "materials",
            sourceClaimed: false,
          },
        ],
        [{ title: "Filter", amount: 18, lineKind: "principal", quantity: 3 }],
      ),
    ).toEqual({ kind: "conflict", reason: "duplicate_lines" });
  });

  it("requires explicit review of even an exact, unlinked, unclaimed principal aggregate", () => {
    const decision = decideLineWrite(
      [
        {
          id: "expense-1",
          title: "House supplies",
          amount: 20,
          lineKind: "principal",
          productId: null,
          tradeId: "trade-1",
          projectId: "project-1",
          costType: "material",
          sourceClaimed: false,
        },
      ],
      lines,
    );

    expect(decision).toMatchObject({
      kind: "review_aggregate",
      aggregate: { title: "House supplies", projectId: "project-1" },
    });
  });

  it.each([
    { productId: "product-1", sourceClaimed: false, amount: 20 },
    { productId: null, sourceClaimed: true, amount: 20 },
    { productId: null, sourceClaimed: false, amount: 19.99 },
  ])("refuses an unsafe aggregate shape", (override) => {
    expect(
      decideLineWrite(
        [
          {
            id: "expense-1",
            title: "Existing evidence",
            lineKind: "principal",
            tradeId: null,
            projectId: null,
            costType: null,
            ...override,
          },
        ],
        lines,
      ),
    ).toEqual({ kind: "conflict", reason: "duplicate_lines" });
  });

  it("never prices an aggregate's items from its total", () => {
    expect(
      decideLineWrite(
        [
          {
            id: "expense-1",
            title: "Synthetic order",
            amount: 5.52,
            lineKind: "principal",
            productId: null,
            tradeId: null,
            projectId: null,
            costType: null,
            sourceClaimed: false,
          },
        ],
        [{ title: "Synthetic soap", amount: null, lineKind: "principal" }],
      ),
    ).toEqual({ kind: "conflict", reason: "duplicate_lines" });
  });

  it("settles only when every payment has one distinct match", () => {
    const payments = [
      { amount: 12, chargedAt: "2026-09-18T10:00:00.000Z" },
      { amount: 8, chargedAt: "2026-09-19T10:00:00.000Z" },
    ];
    const transactions = [
      {
        id: "txn-1",
        amount: 12,
        occurredAt: new Date("2026-09-18T18:00:00Z"),
        cardLastFours: [],
        storedValue: false,
      },
      {
        id: "txn-2",
        amount: 8,
        occurredAt: new Date("2026-09-19T18:00:00Z"),
        cardLastFours: [],
        storedValue: false,
      },
    ];

    expect(matchCompletePaymentSet(payments, transactions)).toHaveLength(2);
    expect(
      matchCompletePaymentSet(payments, transactions.slice(0, 1)),
    ).toBeNull();

    const datedPayment = (day: number) => ({
      amount: 10,
      chargedAt: `2026-01-0${day}T12:00:00Z`,
    });
    const datedCharge = (day: number) => ({
      id: `charge-${day}`,
      amount: 10,
      occurredAt: new Date(datedPayment(day).chargedAt),
      cardLastFours: [],
      storedValue: false,
    });
    const overlapping = [datedCharge(1), datedCharge(5)];
    for (const days of [
      [1, 3],
      [3, 1],
    ]) {
      expect(
        matchCompletePaymentSet(days.map(datedPayment), overlapping),
      ).toEqual(
        days.map((day, paymentIndex) => ({
          transactionId: day === 1 ? "charge-1" : "charge-5",
          paymentIndex,
          amount: 10,
        })),
      );
    }
    expect(
      matchCompletePaymentSet([datedPayment(3), datedPayment(4)], overlapping),
    ).toBeNull();
    expect(
      matchCompletePaymentSet(
        [datedPayment(3), datedPayment(1)],
        [datedCharge(5), datedCharge(9)],
      ),
    ).toBeNull();
  });

  it("matches receipt digits against any card the account carried, and stays out on a tie", () => {
    const payment = [
      {
        amount: 226.05,
        chargedAt: "2026-09-19T10:00:00.000Z",
        cardLastFour: "4700",
      },
    ];
    const walletCharge = {
      id: "txn-atmos",
      amount: 226.05,
      occurredAt: new Date("2026-09-19T18:00:00Z"),
      // Statement labels the account ...2125; the terminal saw the Apple Pay
      // device number 4700.
      cardLastFours: ["2125", "4700"],
      storedValue: false,
    };
    const otherCard = {
      ...walletCharge,
      id: "txn-other",
      cardLastFours: ["2125"],
    };

    expect(matchCompletePaymentSet(payment, [walletCharge, otherCard])).toEqual(
      [{ transactionId: "txn-atmos", paymentIndex: 0, amount: 226.05 }],
    );
    expect(matchCompletePaymentSet(payment, [otherCard])).toBeNull();
    expect(
      matchCompletePaymentSet(payment, [
        walletCharge,
        { ...walletCharge, id: "txn-twin" },
      ]),
    ).toBeNull();
  });

  it("never settles a gift-card payment line against a card charge", () => {
    const giftLine = {
      amount: 13.59,
      chargedAt: "2026-09-19T10:00:00.000Z",
      tender: "stored_value" as const,
    };
    const giftCard = [giftLine];
    const cardCharge = {
      id: "txn-card",
      amount: 13.59,
      occurredAt: new Date("2026-09-19T18:00:00Z"),
      cardLastFours: ["2125"],
      storedValue: false,
    };
    const balanceDebit = {
      ...cardCharge,
      id: "txn-balance",
      cardLastFours: [],
      storedValue: true,
    };

    expect(matchCompletePaymentSet(giftCard, [cardCharge])).toBeNull();
    expect(
      matchCompletePaymentSet(giftCard, [cardCharge, balanceDebit]),
    ).toEqual([
      { transactionId: "txn-balance", paymentIndex: 0, amount: 13.59 },
    ]);
    expect(
      matchCompletePaymentSet(
        [{ ...giftLine, tender: "card" as const }],
        [balanceDebit],
      ),
    ).toBeNull();
  });
});
