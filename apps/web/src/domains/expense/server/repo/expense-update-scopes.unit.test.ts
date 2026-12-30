import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { buildExpenseUpdateScopes, expenseUpdateMoneyScopes } from "./crud";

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
  it("returns undefined when no database handle is supplied for preflight", async () => {
    expect(
      await expenseUpdateMoneyScopes(EXPENSE_ID, { notes: "Synthetic edit" }),
    ).toBeUndefined();
  });
});
