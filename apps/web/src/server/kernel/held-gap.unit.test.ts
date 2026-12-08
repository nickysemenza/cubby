import { describe, expect, it } from "vitest";

import { writes } from "./define";
import {
  heldBaselineCarries,
  heldBaselineGap,
  heldBaselineHold,
} from "./held-gap";
import { fixtureAllocation, fixturePurchase } from "./testing/kernel.fixtures";

const purchase = writes(
  fixturePurchase,
  ["orderRef", "amountMinor", "merchant", "receiptId", "category"],
  { review: { money: ["amountMinor"], ownership: ["receiptId"] } },
);
const allocation = writes(
  fixtureAllocation,
  ["purchaseId", "expenseId", "amountMinor"],
  {
    review: { money: [], ownership: ["purchaseId"], moneyRecord: true },
  },
);
const PURCHASE = purchase.name;
const ALLOCATION = allocation.name;

const update = (table: string, to: Record<string, unknown>) => ({
  updates: [{ table, to }],
});

describe("held baseline review", () => {
  it("holds declared money columns as a settlement conflict", () => {
    expect(
      heldBaselineHold(update(PURCHASE, { amountMinor: 1200 }), [purchase]),
    ).toBe("settlement_conflict");
  });

  it("reads the declaration, not the column name", () => {
    // `amountMinor` is money on the purchase target but not declared on allocation.
    expect(
      heldBaselineHold(update(ALLOCATION, { amountMinor: 1200 }), [allocation]),
    ).toBeNull();
    expect(
      heldBaselineHold(update(PURCHASE, { merchant: "Synthetic Shop" }), [
        purchase,
      ]),
    ).toBeNull();
  });

  it("holds ownership changes as identity ambiguity after a member sweep", () => {
    const change = update(PURCHASE, { receiptId: "synthetic-receipt" });
    expect(heldBaselineHold(change, [purchase])).toBe("settlement_conflict");
    expect(heldBaselineHold({ ...change, memberSweep: true }, [purchase])).toBe(
      "identity_ambiguity",
    );
  });

  it("holds removal of a money record and ignores undeclared tables", () => {
    expect(
      heldBaselineHold({ removals: [{ table: ALLOCATION }] }, [allocation]),
    ).toBe("settlement_conflict");
    expect(
      heldBaselineHold({ removals: [{ table: PURCHASE }] }, [allocation]),
    ).toBeNull();
  });

  it("files undeclared rewrites as agent work", () => {
    const gap = heldBaselineGap(
      { kind: "purchaseEvent", key: "synthetic" },
      "hash",
      update(PURCHASE, { category: "Synthetic" }),
      [purchase],
    );
    expect(gap).toMatchObject({ workClass: "agent_work", actor: "agent" });
  });

  it("never holds a change of evidence bindings alone for a member", () => {
    const dropped = {
      fact: { kind: "manualEntry", id: "synthetic-entry" },
      eventKey: "synthetic-event",
      basis: "proven",
    };
    const bindingOnly = {
      keepsBaseline: true,
      emits: [{ kind: "fixture.downstream", key: "synthetic" }],
      bindings: { add: [], remove: [dropped] },
    };
    expect(heldBaselineHold(bindingOnly, [purchase, allocation])).toBeNull();
    expect(
      heldBaselineHold({ ...bindingOnly, memberSweep: true }, [purchase]),
    ).toBeNull();
    // A moved proof is still evidence only.
    expect(
      heldBaselineHold(
        {
          bindings: {
            add: [{ ...dropped, eventKey: "synthetic-other" }],
            remove: [dropped],
          },
        },
        [purchase],
      ),
    ).toBeNull();
    expect(
      heldBaselineGap(
        { kind: "purchaseEvent", key: "synthetic" },
        "hash",
        bindingOnly,
        [purchase],
      ),
    ).toMatchObject({ workClass: "agent_work", holdKind: null });
  });

  it("still holds an attachment, which changes ownership", () => {
    expect(
      heldBaselineHold(
        { ownership: { add: [{ entity: PURCHASE, id: "synthetic" }] } },
        [purchase],
      ),
    ).toBe("settlement_conflict");
  });

  it("asks whether a first booking over an empty baseline is new history", () => {
    const firstBooking = {
      inserts: [
        { table: PURCHASE, values: { orderRef: "SYN-1", amountMinor: 1250 } },
        { table: ALLOCATION, values: { amountMinor: 1250 } },
      ],
      ownership: { add: [{ entity: PURCHASE }, { entity: ALLOCATION }] },
      bindings: {
        add: [
          {
            fact: { kind: "fixtureCharge", id: "synthetic" },
            eventKey: "SYN-1",
            basis: "proven",
          },
        ],
        remove: [
          {
            fact: { kind: "manualEntry", id: "synthetic-cutover" },
            eventKey: "baseline:empty:purchaseEvent:SYN-1",
            basis: "baseline",
          },
        ],
      },
    };
    expect(heldBaselineHold(firstBooking, [purchase, allocation])).toBe(
      "identity_ambiguity",
    );
    expect(
      heldBaselineGap(
        { kind: "purchaseEvent", key: "SYN-1" },
        "hash",
        firstBooking,
        [purchase, allocation],
      ),
    ).toMatchObject({ workClass: "member_hold", actor: "you" });
    // Accepted history under a snapshot baseline keeps its money review.
    expect(
      heldBaselineHold(
        {
          ...firstBooking,
          bindings: {
            add: [],
            remove: [
              {
                fact: { kind: "manualEntry", id: "synthetic-cutover" },
                eventKey: "baseline:snapshot:synthetic",
                basis: "baseline",
              },
            ],
          },
        },
        [purchase, allocation],
      ),
    ).toBe("settlement_conflict");
    // Rewriting a recorded total is never a first booking.
    expect(
      heldBaselineHold(
        { ...firstBooking, ...update(PURCHASE, { amountMinor: 1300 }) },
        [purchase, allocation],
      ),
    ).toBe("settlement_conflict");
  });
});

describe("held baseline gap carry", () => {
  const stored = {
    input: "the reviewed Product identity for this accepted item",
    cause: "purchaseEvent.order.reviewed-product-identity-accepted-item",
    roster: "stable" as const,
    causeRev: 1,
  };
  const causes = { [stored.cause]: 1 };

  it("keeps a stable gap the fresh visit did not emit", () => {
    expect(heldBaselineCarries(stored, { acceptedOutput: true, causes })).toBe(
      true,
    );
  });

  it("drops a gap from an older revision of its cause", () => {
    for (const gap of [stored, { ...stored, causeRev: undefined }])
      expect(
        heldBaselineCarries(gap, {
          acceptedOutput: true,
          causes: { [stored.cause]: 2 },
        }),
      ).toBe(false);
  });

  it("never carries a stored candidate roster", () => {
    expect(
      heldBaselineCarries(
        { ...stored, roster: "candidates" },
        { acceptedOutput: true, causes },
      ),
    ).toBe(false);
  });

  it("carries a gap whose cause declares no revision", () => {
    expect(
      heldBaselineCarries(
        { ...stored, causeRev: undefined },
        { acceptedOutput: false, causes: {} },
      ),
    ).toBe(true);
  });
});
