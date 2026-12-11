import { describe, expect, it } from "vitest";

import {
  extractToastReceiptUrl,
  mealKindFor,
  mealTypeFor,
  parseToastReceiptMarkdown,
  verifyCentConservation,
} from "./toast-receipt-parser";

const RECEIPT = `
# Synthetic Noodle House
123 Example St
Check #42
7/18/2026 12:15 PM
Dine In

| 2 x Synthetic Dumplings | $14.00 |
| Synthetic Noodle Bowl | $16.50 |
| Subtotal | $30.50 |
| Happy Hour Discount | -$2.00 |
| Service Fee | $1.00 |
| Tax | $2.76 |
| Tip | $5.00 |
| Suggested tip 20% | $6.10 |
| Total | $37.26 |
| Visa 4242 | $37.26 |
`;

describe("Toast receipt parser", () => {
  it("accepts Toast receipt links only on Toast's host", () => {
    expect(
      extractToastReceiptUrl(
        "Your receipt: https://www.toasttab.com/receipts/synthetic-token-1",
      ),
    ).toEqual({
      url: "https://www.toasttab.com/receipts/synthetic-token-1",
      token: "synthetic-token-1",
    });
    // Restaurant and check segments both: the same restaurant reappears across visits.
    expect(
      extractToastReceiptUrl(
        "Receipt for Order #12 at Synthetic Cafe: https://www.toasttab.com/receipts/SyntheticPlace01/SyntheticCheck1",
      ),
    ).toEqual({
      url: "https://www.toasttab.com/receipts/SyntheticPlace01/SyntheticCheck1",
      token: "SyntheticPlace01/SyntheticCheck1",
    });
    expect(
      extractToastReceiptUrl(
        "https://toasttab.com.example.com/receipts/synthetic-token-1",
      ),
    ).toBeNull();
    expect(
      extractToastReceiptUrl("http://www.toasttab.com/receipts/synthetic-1"),
    ).toBeNull();
  });

  it("reads lines, totals and payments and skips suggested tips", () => {
    const parsed = parseToastReceiptMarkdown(RECEIPT);
    expect(parsed).toMatchObject({
      restaurantName: "Synthetic Noodle House",
      streetAddress: "123 Example St",
      checkNumber: "42",
      orderDate: "2026-07-18",
      orderTime: "12:15",
      diningOption: "dine_in",
      lines: [
        { title: "Synthetic Dumplings", amount: 14, quantity: 2 },
        { title: "Synthetic Noodle Bowl", amount: 16.5, quantity: null },
      ],
      discounts: [{ title: "Happy Hour Discount", amount: 2 }],
      fees: [{ title: "Service Fee", amount: 1 }],
      tax: 2.76,
      tip: 5,
      grandTotal: 37.26,
      payments: [{ amount: 37.26, cardLastFour: "4242" }],
    });
    expect(verifyCentConservation(parsed!)).toEqual({
      ok: true,
      totalCents: 3726,
    });
  });

  it("fails a receipt whose lines do not reach the printed total", () => {
    const parsed = parseToastReceiptMarkdown(
      RECEIPT.replace("| Total | $37.26 |", "| Total | $38.26 |"),
    );
    expect(verifyCentConservation(parsed!)).toMatchObject({ ok: false });
  });

  it("returns null for a page without a total", () => {
    expect(
      parseToastReceiptMarkdown("Synthetic Noodle House\nThank you!"),
    ).toBeNull();
  });

  it("maps time and dining option to the meal", () => {
    expect(mealTypeFor("2026-07-18", "12:15")).toBe("brunch");
    expect(mealTypeFor("2026-07-15", "12:15")).toBe("lunch");
    expect(mealTypeFor("2026-07-15", "19:00")).toBe("dinner");
    expect(mealTypeFor(null, null)).toBeNull();
    expect(mealKindFor("takeout")).toBe("takeout");
    expect(mealKindFor("dine_in")).toBe("eating_out");
  });
});
