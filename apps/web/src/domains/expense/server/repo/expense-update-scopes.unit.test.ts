import { type ExpenseUpdateInput } from "@cubby/schemas/entities/expense";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { buildExpenseUpdateScopes, expenseUpdateMoneyScopes } from "./crud";

type ExpenseUpdateData = ExpenseUpdateInput["data"];

const EXPENSE_ID = parseEntityId(
  "expense",
  "00000000-0000-4000-8000-000000000201",
);
const PURCHASE_ID = parseEntityId(
  "purchase",
  "00000000-0000-4000-8000-000000000202",
);
const PRODUCT_A = parseEntityId(
  "product",
  "00000000-0000-4000-8000-000000000203",
);
const PRODUCT_B = parseEntityId(
  "product",
  "00000000-0000-4000-8000-000000000204",
);

describe("buildExpenseUpdateScopes", () => {
  it("returns sorted, deduplicated scopes for expense, purchase, and old/new products", () => {
    expect(buildExpenseUpdateScopes(EXPENSE_ID, null, null, undefined)).toEqual(
      [`expense:${EXPENSE_ID}`],
    );

    expect(
      buildExpenseUpdateScopes(EXPENSE_ID, PURCHASE_ID, PRODUCT_B, PRODUCT_A),
    ).toEqual([
      `expense:${EXPENSE_ID}`,
      `product:${PRODUCT_A}`,
      `product:${PRODUCT_B}`,
      `purchase:${PURCHASE_ID}`,
    ]);

    expect(
      buildExpenseUpdateScopes(EXPENSE_ID, PURCHASE_ID, PRODUCT_A, PRODUCT_A),
    ).toEqual([
      `expense:${EXPENSE_ID}`,
      `product:${PRODUCT_A}`,
      `purchase:${PURCHASE_ID}`,
    ]);
  });
});

describe("expenseUpdateMoneyScopes", () => {
  it("retains exclusive cubby:money for charge resolution and purchaseId edits", async () => {
    const exclusivePayloads: ExpenseUpdateData[] = [
      { vendor: "Synthetic Vendor" },
      { vendor: null },
      { orderId: "SYN-100" },
      { orderId: null },
      { purchaseId: parseShortcodeFor("purchase", "PUR-AAAAA") },
      { purchaseId: null },
      { notes: "Safe note", vendor: "Synthetic Vendor" },
      { notes: "Safe note", orderId: "SYN-200" },
      {
        notes: "Safe note",
        purchaseId: parseShortcodeFor("purchase", "PUR-AAAAA"),
      },
    ];

    for (const payload of exclusivePayloads) {
      expect(
        await expenseUpdateMoneyScopes(EXPENSE_ID, payload),
      ).toBeUndefined();
    }
  });

  it("returns undefined when no database handle is supplied for preflight", async () => {
    expect(
      await expenseUpdateMoneyScopes(EXPENSE_ID, { notes: "Synthetic edit" }),
    ).toBeUndefined();
  });
});
