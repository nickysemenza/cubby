import { describe, expect, it } from "vite-plus/test";

import { hasCompleteCancellationOffsets } from "~/domains/purchase-money/server/policy/cancellation-offsets";
import {
  evaluateOrderCancellationPreChecks,
  hasBlockingCancellationMemberDecision,
  planCancellationOffsets,
  planOrderCancellationPostChecks,
  type CancellationExpenseInput,
  type OrderCancellationHold,
  type OrderCancellationPlan,
} from "~/domains/purchase-money/server/policy/order-cancellation";

type OrderCancellationInput<TExpense extends CancellationExpenseInput> =
  Parameters<typeof evaluateOrderCancellationPreChecks>[0] &
    Omit<
      Parameters<typeof planOrderCancellationPostChecks<TExpense>>[0],
      "preCheck"
    >;

function planOrderCancellation(
  input: OrderCancellationInput<SyntheticExpense>,
) {
  const preCheck = evaluateOrderCancellationPreChecks(input);
  if (preCheck.kind === "hold") return preCheck;
  return planOrderCancellationPostChecks({ ...input, preCheck });
}

const PURCHASE_ID = "00000000-0000-4000-8000-000000003001";
const PRODUCT_A = "00000000-0000-4000-8000-000000004001";

type SyntheticExpense = CancellationExpenseInput & {
  lineBasis: "item_line" | "allocation";
};

function makeExpense(
  overrides: Partial<SyntheticExpense> = {},
): SyntheticExpense {
  return {
    id: "exp-1",
    name: "Synthetic Widget",
    date: "2026-04-01",
    offsetsExpenseId: null,
    purchaseId: PURCHASE_ID,
    future: false,
    economicRole: "vendor",
    bookingTransactionCode: null,
    lineKind: "principal",
    lineBasis: "item_line",
    cost: 1500n,
    productId: PRODUCT_A,
    productQuantity: 2,
    ...overrides,
  };
}

function makeOffsetFor(
  original: SyntheticExpense,
  overrides: Partial<SyntheticExpense> = {},
): SyntheticExpense {
  return {
    ...original,
    id: `${original.id}-offset`,
    name: `${original.name} — cancelled`,
    offsetsExpenseId: original.id,
    cost: original.cost !== null ? -original.cost : null,
    productId: original.lineKind === "principal" ? original.productId : null,
    productQuantity:
      original.lineKind === "principal" &&
      original.productId &&
      original.productQuantity
        ? -original.productQuantity
        : null,
    ...overrides,
  };
}

function makeBaseInput(
  overrides: Partial<OrderCancellationInput<SyntheticExpense>> = {},
): OrderCancellationInput<SyntheticExpense> {
  return {
    observation: {
      id: "obs-cancel-1",
      sourceKind: "mail_message",
      printedGrandTotal: 15,
      lineCount: 1,
      paymentCount: 0,
    },
    existingPurchase: {
      lifecycleDisposition: "active",
      statedTotal: 1500n,
    },
    existingExpenses: [makeExpense()],
    hasLiveAllocations: false,
    priorObservations: [
      {
        id: "obs-confirm-1",
        sourceKind: "mail_message",
        sourceEvent: "confirmation",
      },
    ],
    hasShipments: false,
    memberDecisions: [],
    bookingDate: "2026-04-02",
    ...overrides,
  };
}

function expectHold(
  plan: OrderCancellationPlan<SyntheticExpense>,
): OrderCancellationHold {
  expect(plan.kind).toBe("hold");
  if (plan.kind !== "hold") {
    throw new Error("Expected cancellation hold");
  }
  return plan.hold;
}

describe("order cancellation retraction hold precedence", () => {
  it("holds for refund accounting when live bank allocations exist", () => {
    const hold = expectHold(
      planOrderCancellation(
        makeBaseInput({
          hasLiveAllocations: true,
          // Also include lower-priority hold triggers to prove precedence.
          priorObservations: [
            {
              id: "obs-browser-1",
              sourceKind: "browser_order",
              sourceEvent: "confirmation",
            },
          ],
          hasShipments: true,
          memberDecisions: [{ field: "cost", slot: "cost" }],
        }),
      ),
    );

    expect(hold).toEqual({
      gapKind: "decision",
      reason: "refund accounting for the cancelled order's recorded settlement",
      cause: "purchaseEvent.order.cancellation-settled",
      actor: "member",
      workClass: "member_hold",
    });
  });

  it("holds for refund accounting when a prior active observation is refunded", () => {
    const hold = expectHold(
      planOrderCancellation(
        makeBaseInput({
          priorObservations: [
            {
              id: "obs-refund-1",
              sourceKind: "mail_message",
              sourceEvent: "refunded",
            },
          ],
        }),
      ),
    );

    expect(hold.cause).toBe("purchaseEvent.order.cancellation-settled");
  });

  it("holds for refund accounting when linked refund history exists without a refund observation", () => {
    const preCheck = evaluateOrderCancellationPreChecks({
      ...makeBaseInput(),
      hasRefundHistory: true,
    });
    expect(preCheck).toEqual({
      kind: "hold",
      hold: {
        gapKind: "decision",
        reason:
          "refund accounting for the cancelled order's recorded settlement",
        cause: "purchaseEvent.order.cancellation-settled",
        actor: "member",
        workClass: "member_hold",
      },
    });
  });

  it("ignores the current observation and prior cancelled observations when checking active priors", () => {
    const plan = planOrderCancellation(
      makeBaseInput({
        priorObservations: [
          {
            id: "obs-cancel-1",
            sourceKind: "browser_order",
            sourceEvent: "refunded",
          },
          {
            id: "obs-prior-cancel",
            sourceKind: "browser_order",
            sourceEvent: "cancelled",
          },
        ],
      }),
    );

    expect(plan.kind).toBe("apply");
  });

  it("holds non-mail independent captures ahead of shipment and member-decision checks", () => {
    const preCheck = evaluateOrderCancellationPreChecks({
      observation: {
        id: "obs-cancel-1",
        sourceKind: "mail_message",
        printedGrandTotal: 15,
        lineCount: 1,
        paymentCount: 0,
      },
      existingPurchase: { lifecycleDisposition: "active", statedTotal: 1500n },
      existingExpenses: [makeExpense()],
      hasLiveAllocations: false,
      priorObservations: [
        {
          id: "obs-receipt-1",
          sourceKind: "receipt_photo",
          sourceEvent: "confirmation",
        },
      ],
    });

    expect(preCheck).toEqual({
      kind: "hold",
      hold: {
        gapKind: "decision",
        reason:
          "whether the merchant's cancellation retracts the independently captured order",
        cause: "purchaseEvent.order.cancellation-source",
        actor: "member",
        workClass: "member_hold",
      },
    });
  });

  it("permits zero-total vendor_export lifecycle-only replay over complete verified offsets", () => {
    const orig = makeExpense();
    const offset = makeOffsetFor(orig);
    const plan = planOrderCancellation(
      makeBaseInput({
        observation: {
          id: "obs-export-cancel",
          sourceKind: "vendor_export",
          printedGrandTotal: 0,
          lineCount: 0,
          paymentCount: 0,
        },
        existingPurchase: {
          lifecycleDisposition: "cancelled",
          statedTotal: 0n,
        },
        existingExpenses: [orig, offset],
        priorObservations: [
          {
            id: "obs-export-confirm",
            sourceKind: "vendor_export",
            sourceEvent: undefined,
          },
          {
            id: "obs-mail-confirm",
            sourceKind: "mail_message",
            sourceEvent: "confirmation",
          },
        ],
        memberDecisions: [
          { field: "lineKind", slot: "lineKind" },
          { field: "notes", slot: "notes" },
        ],
      }),
    );

    expect(plan).toEqual({
      kind: "apply",
      alreadyCancelled: true,
      lifecycleOnly: true,
      purchaseUpdate: null,
      offsetLines: [],
    });
  });

  const lifecycleOnlyBreakCases: Array<
    [string, Partial<OrderCancellationInput<SyntheticExpense>>]
  > = [
    [
      "non-zero printed grand total",
      {
        observation: {
          id: "obs-export-cancel",
          sourceKind: "vendor_export",
          printedGrandTotal: 15,
          lineCount: 0,
          paymentCount: 0,
        },
      },
    ],
    [
      "non-empty cancellation lines",
      {
        observation: {
          id: "obs-export-cancel",
          sourceKind: "vendor_export",
          printedGrandTotal: 0,
          lineCount: 1,
          paymentCount: 0,
        },
      },
    ],
    [
      "non-empty cancellation payments",
      {
        observation: {
          id: "obs-export-cancel",
          sourceKind: "vendor_export",
          printedGrandTotal: 0,
          lineCount: 0,
          paymentCount: 1,
        },
      },
    ],
    [
      "non-zero existing statedTotal",
      {
        existingPurchase: {
          lifecycleDisposition: "cancelled",
          statedTotal: 1500n,
        },
      },
    ],
    [
      "prior non-confirmation vendor_export event",
      {
        priorObservations: [
          {
            id: "obs-export-ship",
            sourceKind: "vendor_export",
            sourceEvent: "shipped",
          },
        ],
      },
    ],
    ["no expenses", { existingExpenses: [] }],
    [
      "incomplete cancellation offsets",
      {
        existingExpenses: [makeExpense()],
      },
    ],
  ];

  it.each(lifecycleOnlyBreakCases)(
    "rejects lifecycle-only bypass on %s and holds on cancellation-source",
    (_label, override) => {
      const orig = makeExpense();
      const offset = makeOffsetFor(orig);
      const hold = expectHold(
        planOrderCancellation(
          makeBaseInput({
            observation: {
              id: "obs-export-cancel",
              sourceKind: "vendor_export",
              printedGrandTotal: 0,
              lineCount: 0,
              paymentCount: 0,
            },
            existingPurchase: {
              lifecycleDisposition: "cancelled",
              statedTotal: 0n,
            },
            existingExpenses: [orig, offset],
            priorObservations: [
              {
                id: "obs-export-confirm",
                sourceKind: "vendor_export",
                sourceEvent: "confirmation",
              },
            ],
            ...override,
          }),
        ),
      );

      expect(hold.cause).toBe("purchaseEvent.order.cancellation-source");
    },
  );
});

describe("hasBlockingCancellationMemberDecision", () => {
  it("never blocks on vendorAccountId regardless of cancellation state", () => {
    expect(
      hasBlockingCancellationMemberDecision(
        [
          { field: "vendorAccountId", slot: "vendorAccountId" },
          { field: null, slot: "vendorAccountId" },
        ],
        { alreadyCancelled: false, lifecycleOnly: false },
      ),
    ).toBe(false);
  });

  it("exempts lineKind only on lifecycle-only export replays", () => {
    expect(
      hasBlockingCancellationMemberDecision(
        [{ field: "lineKind", slot: "lineKind" }],
        { alreadyCancelled: true, lifecycleOnly: true },
      ),
    ).toBe(false);
    expect(
      hasBlockingCancellationMemberDecision(
        [{ field: "lineKind", slot: "lineKind" }],
        { alreadyCancelled: true, lifecycleOnly: false },
      ),
    ).toBe(true);
  });

  it("exempts every non-money cancellation field only after already cancelled", () => {
    const decisions = [
      "notes",
      "spendingCategoryId",
      "projectId",
      "defaultProjectId",
      "outingId",
      "defaultOutingId",
      "trade",
      "defaultTrade",
      "costType",
      "name",
      "url",
    ].map((field) => ({ field, slot: field }));

    expect(
      hasBlockingCancellationMemberDecision(decisions, {
        alreadyCancelled: true,
        lifecycleOnly: false,
      }),
    ).toBe(false);

    for (const decision of decisions) {
      expect(
        hasBlockingCancellationMemberDecision([decision], {
          alreadyCancelled: false,
          lifecycleOnly: false,
        }),
      ).toBe(true);
    }
  });

  it("always blocks on financial member decisions using field or slot fallback", () => {
    expect(
      hasBlockingCancellationMemberDecision([{ field: "cost", slot: "cost" }], {
        alreadyCancelled: true,
        lifecycleOnly: true,
      }),
    ).toBe(true);
    expect(
      hasBlockingCancellationMemberDecision(
        [{ field: null, slot: "productId" }],
        { alreadyCancelled: true, lifecycleOnly: true },
      ),
    ).toBe(true);
  });
});

describe("post-check cancellation protection guards", () => {
  it("reports invalidOffsets ahead of member-decision reason and partial-cancellation hold", () => {
    const orig = makeExpense({ cost: 2000n });
    const badOffset = makeOffsetFor(orig, { cost: -1000n });
    const hold = expectHold(
      planOrderCancellation(
        makeBaseInput({
          observation: {
            id: "obs-cancel-1",
            sourceKind: "mail_message",
            printedGrandTotal: 5,
            lineCount: 1,
            paymentCount: 0,
          },
          existingPurchase: {
            lifecycleDisposition: "cancelled",
            statedTotal: 0n,
          },
          existingExpenses: [orig, badOffset],
          hasShipments: true,
          memberDecisions: [{ field: "cost", slot: "cost" }],
        }),
      ),
    );

    expect(hold).toEqual({
      gapKind: "unsupported",
      reason:
        "the cancellation does not have a complete set of verified reversals",
      cause: "purchaseEvent.order.cancellation-hold",
      actor: "member",
      workClass: "member_hold",
    });
  });

  it("holds with distinct reasons when shipments exist, an expense is non-reversible, or member decisions block", () => {
    const cases: Array<{
      scenario: Partial<OrderCancellationInput<SyntheticExpense>>;
      reason: string;
    }> = [
      {
        scenario: { hasShipments: true },
        reason:
          "the merchant cancelled this order, but it has linked shipments",
      },
      {
        scenario: {
          existingExpenses: [makeExpense({ economicRole: "reimbursement" })],
        },
        reason:
          "the merchant cancelled this order, and its booking has lines that cannot be reversed automatically",
      },
      {
        scenario: { existingExpenses: [makeExpense({ future: true })] },
        reason:
          "the merchant cancelled this order, and its booking has lines that cannot be reversed automatically",
      },
      {
        scenario: { existingExpenses: [makeExpense({ cost: null })] },
        reason:
          "the merchant cancelled this order, and its booking has lines that cannot be reversed automatically",
      },
      {
        scenario: {
          existingExpenses: [
            makeExpense({ bookingTransactionCode: "TX-SYN-001" }),
          ],
        },
        reason:
          "the merchant cancelled this order, and its booking has lines that cannot be reversed automatically",
      },
      {
        scenario: { memberDecisions: [{ field: "notes", slot: "notes" }] },
        reason:
          "the merchant cancelled this order, and its booking carries member decisions",
      },
    ];

    for (const { scenario, reason } of cases) {
      const hold = expectHold(planOrderCancellation(makeBaseInput(scenario)));
      expect(hold).toEqual({
        gapKind: "unsupported",
        reason,
        cause: "purchaseEvent.order.cancellation-hold",
        actor: "member",
        workClass: "member_hold",
      });
    }
  });

  it("does not flag invalidOffsets on an already-cancelled Purchase with zero expenses", () => {
    const plan = planOrderCancellation(
      makeBaseInput({
        existingPurchase: {
          lifecycleDisposition: "cancelled",
          statedTotal: 0n,
        },
        existingExpenses: [],
      }),
    );

    expect(plan).toEqual({
      kind: "apply",
      alreadyCancelled: true,
      lifecycleOnly: false,
      purchaseUpdate: null,
      offsetLines: [],
    });
  });

  it("holds partial cancellations when cancellation lines and totals disagree with original lines", () => {
    const hold = expectHold(
      planOrderCancellation(
        makeBaseInput({
          observation: {
            id: "obs-cancel-partial",
            sourceKind: "mail_message",
            printedGrandTotal: 10,
            lineCount: 1,
            paymentCount: 0,
          },
          existingExpenses: [
            makeExpense({ id: "exp-1", cost: 1000n }),
            makeExpense({ id: "exp-2", cost: 500n }),
          ],
        }),
      ),
    );

    expect(hold).toEqual({
      gapKind: "decision",
      reason: "accounting for the merchant's partial cancellation",
      cause: "purchaseEvent.order.accounting-merchant-s-partial-cancellation",
    });
  });

  it("allows whole-order cancellation when cancellation lines match original sum or omit total/lines", () => {
    const exactMatch = planOrderCancellation(
      makeBaseInput({
        observation: {
          id: "obs-cancel-full",
          sourceKind: "mail_message",
          printedGrandTotal: 17.25,
          lineCount: 2,
          paymentCount: 0,
        },
        existingPurchase: {
          lifecycleDisposition: "active",
          statedTotal: 1725n,
        },
        existingExpenses: [
          makeExpense({ id: "exp-1", cost: 1500n }),
          makeExpense({
            id: "exp-2",
            name: "Tax",
            lineKind: "tax",
            cost: 225n,
            productId: null,
            productQuantity: null,
          }),
        ],
      }),
    );
    expect(exactMatch.kind).toBe("apply");

    const omittedLines = planOrderCancellation(
      makeBaseInput({
        observation: {
          id: "obs-cancel-nolines",
          sourceKind: "mail_message",
          printedGrandTotal: 0,
          lineCount: 0,
          paymentCount: 0,
        },
      }),
    );
    expect(omittedLines.kind).toBe("apply");

    const nullTotal = planOrderCancellation(
      makeBaseInput({
        observation: {
          id: "obs-cancel-nulltotal",
          sourceKind: "mail_message",
          printedGrandTotal: null,
          lineCount: 1,
          paymentCount: 0,
        },
      }),
    );
    expect(nullTotal.kind).toBe("apply");
  });
});

describe("idempotent cancellation mutation & signed offset planning", () => {
  it("plans header update, audit diff, and reversible inverse offsets for an active order", () => {
    const principal = makeExpense({
      id: "exp-principal",
      name: "Synthetic Filter Cartridge",
      date: "2026-04-01",
      cost: 2450n,
      lineKind: "principal",
      productId: PRODUCT_A,
      productQuantity: 3,
    });
    const tax = makeExpense({
      id: "exp-tax",
      name: "Sales Tax",
      date: "2026-04-01",
      cost: 215n,
      lineKind: "tax",
      productId: null,
      productQuantity: null,
    });
    const zeroCostTracked = makeExpense({
      id: "exp-promo-qty",
      name: "Synthetic Bonus Unit",
      date: "2026-04-01",
      cost: 0n,
      lineKind: "principal",
      productId: PRODUCT_A,
      productQuantity: 1,
    });
    const zeroEffect = makeExpense({
      id: "exp-zero",
      name: "Free Shipping",
      date: "2026-04-01",
      cost: 0n,
      lineKind: "shipping",
      productId: null,
      productQuantity: null,
    });

    const preCheck = evaluateOrderCancellationPreChecks({
      observation: {
        id: "obs-cancel-1",
        sourceKind: "mail_message",
        printedGrandTotal: 26.65,
        lineCount: 4,
        paymentCount: 0,
      },
      existingPurchase: {
        lifecycleDisposition: "active",
        statedTotal: 2665n,
      },
      existingExpenses: [principal, tax, zeroCostTracked, zeroEffect],
      hasLiveAllocations: false,
      priorObservations: [
        {
          id: "obs-confirm-1",
          sourceKind: "mail_message",
          sourceEvent: "confirmation",
        },
      ],
    });
    expect(preCheck.kind).toBe("continue");
    if (preCheck.kind !== "continue") throw new Error("Expected continue");

    const plan = planOrderCancellationPostChecks({
      preCheck,
      observation: { printedGrandTotal: 26.65, lineCount: 4 },
      existingPurchase: {
        lifecycleDisposition: "active",
        statedTotal: 2665n,
      },
      existingExpenses: [principal, tax, zeroCostTracked, zeroEffect],
      hasShipments: false,
      memberDecisions: [],
      bookingDate: "2026-04-03",
    });

    expect(plan.kind).toBe("apply");
    if (plan.kind !== "apply") throw new Error("Expected apply");

    expect(plan.purchaseUpdate).toEqual({
      lifecycleDisposition: "cancelled",
      statedTotal: 0n,
      auditChanges: {
        lifecycleDisposition: { from: "active", to: "cancelled" },
        statedTotal: { from: "2665", to: "0" },
      },
    });
    expect(plan.offsetLines).toEqual([
      {
        source: principal,
        offsetsExpenseId: "exp-principal",
        name: "Synthetic Filter Cartridge — cancelled",
        cost: -2450n,
        date: "2026-04-03",
        productId: PRODUCT_A,
        productQuantity: -3,
      },
      {
        source: tax,
        offsetsExpenseId: "exp-tax",
        name: "Sales Tax — cancelled",
        cost: -215n,
        date: "2026-04-03",
        productId: null,
        productQuantity: null,
      },
      {
        source: zeroCostTracked,
        offsetsExpenseId: "exp-promo-qty",
        name: "Synthetic Bonus Unit — cancelled",
        cost: 0n,
        date: "2026-04-03",
        productId: PRODUCT_A,
        productQuantity: -1,
      },
    ]);

    const standardLines = [principal, tax, zeroCostTracked, zeroEffect];
    const generated = plan.offsetLines.map(({ source, ...offset }, idx) => ({
      ...source,
      ...offset,
      id: `offset-${idx}`,
    }));
    expect(
      hasCompleteCancellationOffsets([...standardLines, ...generated]),
    ).toBe(true);
  });

  it.each([
    { lineKind: "tax", productId: PRODUCT_A, productQuantity: 1 },
    { lineKind: "principal", productId: null, productQuantity: 2 },
  ])(
    "holds an unverifiable $lineKind reversal before changing the header",
    (line) => {
      const hold = expectHold(
        planOrderCancellation(
          makeBaseInput({ existingExpenses: [makeExpense(line)] }),
        ),
      );
      expect(hold.cause).toBe("purchaseEvent.order.cancellation-hold");
      expect(hold.reason).toContain("product and quantity");
    },
  );

  it("truncates offset names at 200 characters and falls back to the line date when bookingDate is null", () => {
    const longName = "A".repeat(210);
    const line = makeExpense({
      name: longName,
      date: "2026-03-19",
      productId: null,
      productQuantity: 2,
    });

    const offsets = planCancellationOffsets([line], null);
    expect(offsets).toHaveLength(1);
    expect(offsets[0]?.name).toBe("A".repeat(200));
    expect(offsets[0]?.date).toBe("2026-03-19");
    expect(offsets[0]?.productId).toBeNull();
    expect(offsets[0]?.productQuantity).toBeNull();
  });

  it("omits statedTotal from auditChanges when statedTotal is already 0n and records null when unset", () => {
    const zeroStated = planOrderCancellation(
      makeBaseInput({
        existingPurchase: {
          lifecycleDisposition: "active",
          statedTotal: 0n,
        },
        existingExpenses: [],
      }),
    );
    expect(zeroStated.kind).toBe("apply");
    if (zeroStated.kind !== "apply") throw new Error("Expected apply");
    expect(zeroStated.purchaseUpdate?.auditChanges).toEqual({
      lifecycleDisposition: { from: "active", to: "cancelled" },
    });

    const nullStated = planOrderCancellation(
      makeBaseInput({
        existingPurchase: {
          lifecycleDisposition: "active",
          statedTotal: null,
        },
        existingExpenses: [],
      }),
    );
    expect(nullStated.kind).toBe("apply");
    if (nullStated.kind !== "apply") throw new Error("Expected apply");
    expect(nullStated.purchaseUpdate?.auditChanges).toEqual({
      lifecycleDisposition: { from: "active", to: "cancelled" },
      statedTotal: { from: null, to: "0" },
    });
  });

  it("skips duplicate offset creation on idempotent replay when complete offsets already exist", () => {
    const orig = makeExpense();
    const offset = makeOffsetFor(orig);

    // Already cancelled Purchase with non-zero stale statedTotal still updates header, never duplicates offsets.
    const staleTotalReplay = planOrderCancellation(
      makeBaseInput({
        existingPurchase: {
          lifecycleDisposition: "cancelled",
          statedTotal: 1500n,
        },
        existingExpenses: [orig, offset],
      }),
    );
    expect(staleTotalReplay.kind).toBe("apply");
    if (staleTotalReplay.kind !== "apply") throw new Error("Expected apply");
    expect(staleTotalReplay.alreadyCancelled).toBe(true);
    expect(staleTotalReplay.purchaseUpdate).toEqual({
      lifecycleDisposition: "cancelled",
      statedTotal: 0n,
      auditChanges: {
        lifecycleDisposition: { from: "cancelled", to: "cancelled" },
        statedTotal: { from: "1500", to: "0" },
      },
    });
    expect(staleTotalReplay.offsetLines).toEqual([]);

    // Active lifecycleDisposition with existing complete offsets still treats order as alreadyCancelled.
    const offsetDetected = planOrderCancellation(
      makeBaseInput({
        existingPurchase: {
          lifecycleDisposition: "active",
          statedTotal: 0n,
        },
        existingExpenses: [orig, offset],
      }),
    );
    expect(offsetDetected.kind).toBe("apply");
    if (offsetDetected.kind !== "apply") throw new Error("Expected apply");
    expect(offsetDetected.alreadyCancelled).toBe(true);
    expect(offsetDetected.offsetLines).toEqual([]);
  });
});
