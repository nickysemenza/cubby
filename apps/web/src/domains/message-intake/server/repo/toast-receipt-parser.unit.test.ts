import { describe, expect, it } from "vite-plus/test";

import {
  extractToastReceiptUrl,
  mealKindFor,
  mealTypeFor,
  parseToastReceiptMarkdown,
  toastPurchaseLines,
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

  it("conserves a complete ungrouped amount without reading a suffix", () => {
    const receipt = parseToastReceiptMarkdown(`
# Synthetic Cafe
| Synthetic Item | $123456.00 |
| Total | $123456.00 |
`)!;
    expect(receipt.lines).toEqual([
      { title: "Synthetic Item", amount: 123456, quantity: null },
    ]);
    expect(verifyCentConservation(receipt)).toEqual({
      ok: true,
      totalCents: 12345600,
    });
  });

  it("keeps invalid numeric entities literal", () => {
    expect(
      parseToastReceiptMarkdown(
        RECEIPT.replace(
          "Synthetic Noodle Bowl",
          "Synthetic Noodle &#1114112; Bowl",
        ),
      )?.lines[1]?.title,
    ).toBe("Synthetic Noodle &#1114112; Bowl");
  });

  it("keeps a dish, discount total and explicit dining option distinct", () => {
    const receipt = parseToastReceiptMarkdown(`
# Synthetic Cafe
Dine In
| Tax Day Special | $11.00 |
| Synthetic Item | $5.00 |
| Subtotal | $16.00 |
| Total Discounts | $2.00 |
| Delivery Fee | $1.00 |
| Sales Tax | $1.00 |
| Total | $16.00 |
`)!;
    expect(receipt).toMatchObject({
      diningOption: "dine_in",
      lines: [{ title: "Tax Day Special" }, { title: "Synthetic Item" }],
      tax: 1,
      grandTotal: 16,
    });
    expect(verifyCentConservation(receipt)).toEqual({
      ok: true,
      totalCents: 1600,
    });
  });

  it("fails a receipt whose lines do not reach the printed total", () => {
    const parsed = parseToastReceiptMarkdown(
      RECEIPT.replace("| Total | $37.26 |", "| Total | $38.26 |"),
    );
    expect(verifyCentConservation(parsed!)).toMatchObject({ ok: false });
  });

  it("books only the member's share of a split check, plus their slip tip", () => {
    const receipt = parseToastReceiptMarkdown(`
# Synthetic Pasta Bar
Check #12
7/18/2026 6:46 PM
| Synthetic Ravioli | $28.00 |
| Synthetic Spritz | $13.00 |
| Synthetic Mandate (6.50%) | $2.67 |
| Subtotal | $43.67 |
| Tax | $3.77 |
| Total | $47.44 |
| Amount | $23.72 |
| + Tip: | $5.00 |
| = Total: | $28.72 |
`)!;
    expect(receipt.tip).toBeNull();
    expect(receipt.cardSlip).toEqual({ amount: 23.72, tip: 5, total: 28.72 });
    expect(verifyCentConservation(receipt)).toEqual({
      ok: true,
      totalCents: 2872,
    });
    const lines = toastPurchaseLines(receipt);
    expect(lines.at(-1)).toEqual({ title: "Tip", amount: 5, lineKind: "tip" });
    expect(
      Math.round(lines.reduce((total, line) => total + line.amount * 100, 0)),
    ).toBe(2872);
    expect(lines[0]).toMatchObject({
      title: "Synthetic Ravioli (share)",
      amount: 14,
    });
  });

  it("reads per-item discounts once, not again from their total", () => {
    const receipt = parseToastReceiptMarkdown(`
# Synthetic Wine Bar
| 4 SYNTHETIC SPRITZ $14 | $56.00 |
| Happy Hour | - $4.00 |
| 1 SYNTHETIC BOTTLE $78 | $78.00 |
| Pre-discount Subtotal | $134.00 |
| Discount Total | - $4.00 |
| Subtotal | $130.00 |
| Tax | $11.21 |
| Tip | $26.00 |
| Total | $167.21 |
`)!;
    expect(receipt.lines).toHaveLength(2);
    expect(receipt.discounts).toEqual([{ title: "Happy Hour", amount: 4 }]);
    expect(verifyCentConservation(receipt)).toEqual({
      ok: true,
      totalCents: 16721,
    });
  });

  it("reads the receipt page's label-then-amount rows", () => {
    // The page as the direct fetch renders it: each cell on its own line.
    const receipt = parseToastReceiptMarkdown(
      [
        "Your Receipt for Synthetic Wine Bar",
        "|",
        "Synthetic Wine Bar",
        "123 Example St",
        "Check #13 |",
        "Ordered: |",
        "8/21/25 4:15 PM |",
        "4 SYNTHETIC SPRITZ $14 |",
        "$56.00 |",
        "Happy Hour |",
        "- $4.00 |",
        "1 SYNTHETIC BOTTLE $78 |",
        "$78.00 |",
        "|",
        "|",
        "Pre-discount Subtotal |",
        "$134.00 |",
        "Discount Total |",
        "- $4.00 |",
        "Subtotal |",
        "$130.00 |",
        "Tax |",
        "$11.21 |",
        "Tip |",
        "$26.00 |",
        "Total |",
        "$167.21 |",
        "Credit Card |",
        "Incremental pre-authorization |",
        "Visa |",
        "xxxxxxxxxxxx |",
      ].join("\n\n"),
    )!;
    expect(receipt.restaurantName).toBe("Synthetic Wine Bar");
    expect(receipt.orderDate).toBe("2025-08-21");
    expect(receipt.lines).toEqual([
      { title: "SYNTHETIC SPRITZ $14", amount: 56, quantity: 4 },
      { title: "SYNTHETIC BOTTLE $78", amount: 78, quantity: 1 },
    ]);
    expect(verifyCentConservation(receipt)).toEqual({
      ok: true,
      totalCents: 16721,
    });
  });

  it("reads a live split-check page: surcharges, unit prices and the card slip", () => {
    // Title then address (no location line), a dish named like a summary
    // row, a unit-priced line, surcharges above and below the subtotal, and
    // the member's card slip below the total.
    const receipt = parseToastReceiptMarkdown(
      [
        "Your Receipt for Synthetic Grill",
        "|",
        "123 Example St",
        "Check #7 |",
        "Ordered: |",
        "7/18/26 7:30 PM |",
        "1 Tri-Tip Sandwich |",
        "$18.00 |",
        "2 SYNTHETIC SODA $3.00 |",
        "$6.00 |",
        "Spicy |",
        "SF Mandate (5.00%) |",
        "$1.20 |",
        "Subtotal |",
        "$25.20 |",
        "Large Party (20.00%) |",
        "$4.80 |",
        "Tax |",
        "$2.00 |",
        "Total |",
        "$32.00 |",
        "VISA CREDIT |",
        "xxxxxxxxxxxx |",
        "Amount |",
        "$16.00 |",
        "+ Tip: |",
        "$3.00 |",
        "= Total: |",
        "$19.00 |",
        "Suggested Tip 20% |",
        "$6.40 |",
      ].join("\n\n"),
    )!;
    expect(receipt).toMatchObject({
      restaurantName: "Synthetic Grill",
      lines: [
        { title: "Tri-Tip Sandwich", amount: 18, quantity: 1 },
        { title: "SYNTHETIC SODA $3.00", amount: 6, quantity: 2 },
      ],
      fees: [
        { title: "SF Mandate (5.00%)", amount: 1.2 },
        { title: "Large Party (20.00%)", amount: 4.8 },
      ],
      tax: 2,
      tip: null,
      grandTotal: 32,
      cardSlip: { amount: 16, tip: 3, total: 19 },
    });
    expect(verifyCentConservation(receipt)).toEqual({
      ok: true,
      totalCents: 1900,
    });
    const lines = toastPurchaseLines(receipt);
    expect(
      lines.reduce((sum, line) => sum + Math.round(line.amount * 100), 0),
    ).toBe(1900);
    expect(lines.every((line) => line.amount !== 0)).toBe(true);
  });

  it("refuses a card slip with a negative tip", () => {
    const receipt = parseToastReceiptMarkdown(`
# Synthetic Pasta Bar
| Synthetic Ravioli | $28.00 |
| Total | $28.00 |
| Amount | $28.00 |
| + Tip: | -$2.00 |
| = Total: | $26.00 |
`)!;
    expect(verifyCentConservation(receipt).ok).toBe(false);
  });

  it("refuses a card slip that does not add up", () => {
    const receipt = parseToastReceiptMarkdown(`
# Synthetic Pasta Bar
| Synthetic Ravioli | $28.00 |
| Total | $28.00 |
| Amount | $28.00 |
| + Tip: | $5.00 |
| = Total: | $34.00 |
`)!;
    expect(verifyCentConservation(receipt).ok).toBe(false);
  });

  it("returns null for a page without a total", () => {
    expect(
      parseToastReceiptMarkdown("Synthetic Noodle House\nThank you!"),
    ).toBeNull();
  });

  it("skips invalid slash-separated dates and times to find the real receipt timestamp", () => {
    const parsed = parseToastReceiptMarkdown(`
# Synthetic Bistro
Promo 12/34/56 and hours 24/7/99 and bogus 02/30/26
Bad time 03/15/2026 13:75 PM
07/18/2026 6:45 PM
| Synthetic Salad | $12.00 |
| Total | $12.00 |
`);
    expect(parsed).toMatchObject({
      orderDate: "2026-07-18",
      orderTime: "18:45",
    });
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
