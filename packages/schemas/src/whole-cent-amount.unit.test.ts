import { expect, it } from "vite-plus/test";
import { generatedExpenseFieldSchemas } from "./generated/entity-field-schemas.expense.gen";
import { generatedPurchaseFieldSchemas } from "./generated/entity-field-schemas.purchase.gen";
import { wholeCentAmount } from "./money";
import { wholeCentToMinor } from "./values/money";

const amountSchemas = [
  wholeCentAmount,
  generatedExpenseFieldSchemas.read.cost,
  generatedExpenseFieldSchemas.create.cost,
  generatedExpenseFieldSchemas.update.cost,
  generatedPurchaseFieldSchemas.read.statedTotal,
];

const purchaseWriteSchemas = [
  generatedPurchaseFieldSchemas.create.statedTotal,
  generatedPurchaseFieldSchemas.update.statedTotal,
];

it.each([
  [10_000_000.03, 1_000_000_003n],
  [-10_000_000.03, -1_000_000_003n],
  [0.1 + 0.2, 30n],
  [0, 0n],
] as const)(
  "accepts %s consistently with whole-cent conversion",
  (amount, minor) => {
    expect(wholeCentToMinor(amount)).toBe(minor);
    for (const schema of amountSchemas)
      expect(schema.parse(amount)).toBe(amount);
  },
);

it.each([10_000_000.031, 8_000_000_000_000.061, 1e14, Infinity])(
  "rejects %s consistently with whole-cent conversion",
  (amount) => {
    expect(() => wholeCentToMinor(amount)).toThrow(RangeError);
    for (const schema of amountSchemas)
      expect(schema.safeParse(amount).success).toBe(false);
  },
);

it("requires exact cents within the settled wire range for purchase writes", () => {
  for (const schema of purchaseWriteSchemas) {
    expect(schema.parse(10_000_000.03)).toBe(10_000_000.03);
    expect(schema.parse(1e12)).toBe(1e12);
    expect(schema.parse(null)).toBeNull();
    expect(schema.safeParse(0.1 + 0.2).success).toBe(false);
    expect(schema.safeParse(1_000_000_000_000.01).success).toBe(false);
  }
  expect(
    generatedPurchaseFieldSchemas.create.statedTotal.parse(undefined),
  ).toBeNull();
  expect(
    generatedPurchaseFieldSchemas.update.statedTotal.parse(undefined),
  ).toBeUndefined();
});
