import { purchaseUpdateData } from "@cubby/schemas/purchase";
import { expect, it } from "vite-plus/test";

import { planOrderReferenceCorrection } from "./order-reference-correction";

const item = {
  id: "permanent",
  purchaseId: "order",
  productId: null,
  shortcode: "EXP-ABCDE",
  name: "Complimentary sample",
  cost: 0n,
  lineKind: "principal",
  productQuantity: null,
  economicRole: "vendor",
  lineBasis: "item_line",
  offsetsExpenseId: null,
};
const source = { id: "source", productBindings: [{ lineIndex: 0 }] };
const line = {
  title: item.name,
  amount: 0,
  lineKind: "principal" as const,
  quantity: 1,
};
const clear = {
  subject: "purchaseEvent:order:source:test",
  slot: "line-record:0",
  kind: "none" as const,
  value: null,
  actor: "test",
  actorKind: "agent" as const,
  at: "2026-01-01",
  batch: "1",
};
const set = { ...clear, kind: "set" as const, value: item.id };
const review = purchaseUpdateData.parse({
  lineReferenceCorrection: {
    vendorAccountId: "VACCT-ABCDE",
    lines: [
      {
        expenseId: item.shortcode,
        name: item.name,
        amount: 0,
        missingShares: 0,
        lineIndex: 0,
      },
    ],
  },
}).lineReferenceCorrection!;

it("recovers an unallocated free line for either winner without inventing a share", () => {
  for (const records of [
    [clear, set],
    [set, clear],
  ]) {
    const plan = planOrderReferenceCorrection(
      source,
      [line],
      [item],
      [],
      records,
      review,
    );
    expect([...plan.changes]).toEqual([
      [clear.slot, { prior: records[0], value: item.id }],
    ]);
    expect(plan.missing.size).toBe(0);
  }
});
it("holds different reviewers, transactions, ambiguous Expenses and competing links", () => {
  const plan = (
    records: Parameters<typeof planOrderReferenceCorrection>[4],
    items = [item],
  ) => planOrderReferenceCorrection(source, [line], items, [], records, review);
  for (const records of [
    [set, { ...clear, actor: "other" }],
    [set, { ...clear, batch: "2" }],
    [set, { ...clear, subject: "other" }],
    [
      { ...set, actorKind: "member" as const },
      { ...clear, actorKind: "member" as const },
    ],
    [set, clear, { ...set, slot: "line-record:1" }],
    [set, clear, set],
  ])
    expect(() => plan(records)).toThrow(/original order/u);
  expect(() => plan([set, clear], [item, { ...item, id: "second" }])).toThrow(
    /original order/u,
  );
});
