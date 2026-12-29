import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";
import { describe, expect, it } from "vite-plus/test";

import { decideLineWrite, type ExistingExpenseSnapshot } from "./import-lines";

describe("decideLineWrite", () => {
  it("preserves the itemized roster when wildcard quantities precede exact matches", () => {
    const existing: ExistingExpenseSnapshot = {
      id: "expense-wildcard",
      title: "Synthetic item",
      amount: 5,
      lineKind: "principal",
      productId: null,
      tradeId: null,
      projectId: null,
      costType: null,
      sourceClaimed: true,
      productQuantity: null,
    };
    const extracted: ExtractedPurchaseLine = {
      title: "Synthetic item",
      amount: 5,
      lineKind: "principal",
      quantity: 2,
    };
    const rows = [
      existing,
      { ...existing, id: "expense-qty-2", productQuantity: 2 },
    ];
    expect(
      decideLineWrite(rows, [extracted, { ...extracted, quantity: 1 }]),
    ).toEqual({
      kind: "no_op",
    });
    expect(
      decideLineWrite(
        [rows[1]!, { ...existing, productQuantity: 2 }],
        [extracted, { ...extracted, quantity: 1 }],
      ),
    ).toEqual({ kind: "conflict", reason: "duplicate_lines" });
  });
});
