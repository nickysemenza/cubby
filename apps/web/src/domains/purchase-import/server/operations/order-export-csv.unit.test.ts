import { describe, expect, it } from "vite-plus/test";

import { parseOrderExport } from "./order-export-csv";

const amazonHeader =
  "Order ID,Order Date,Product Name,ASIN,Original Quantity,Unit Price,Total Amount,Currency,Order Status,Website";
const first =
  '111-1234567-1234567,2025-03-12T17:00:00Z,"Synthetic ""test"",\nitem",B000000001,2,4.05,8.55,USD,Closed,Amazon.com';
const second =
  "111-1234567-1234567,2025-03-12T17:00:00Z,Sample item,B000000002,1,1.00,0.95,USD,Closed,Amazon.com";
const ebayHeader =
  'Transaction creation date,Type,Order number,Net amount,Payout currency,Payout date,Payout ID,Payout status,Item ID,Transaction ID,Final Value Fee - fixed,Final Value Fee - variable,"Very high ""item not as described"" fee",Gross transaction amount,Transaction currency,Exchange rate,Reference ID';
const sale =
  '"Oct 3, 2025",Order,11-00001-00001,19.80,USD,Oct 6 2025,P-SYNTH,Paid,11111,22222,-0.30,-1.50,--,21.60,USD,--,--';
const refund =
  '"Oct 5, 2025",Refund,11-00001-00001,-8.04,USD,--,--,--,11111,22222,0.00,0.96,--,-9.00,USD,--,REF-SYNTH';
const payout =
  '"Oct 6, 2025",Payout,--,-11.76,USD,Oct 6 2025,P-SYNTH,Paid,--,--,--,--,--,--,USD,--,--';

describe("retailer CSV formats", () => {
  it("groups Amazon’s per-item totals and preserves a signed net adjustment", () => {
    const result = parseOrderExport(
      `\uFEFF${amazonHeader}\r\n${first}\r\n${second}\r\n`,
    );
    expect(result.provider).toBe("amazon");
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      row: {
        amounts: [
          { label: "Printed total", minor: 950, currency: "USD" },
          { label: "Net adjustment", minor: 40, currency: "USD" },
        ],
      },
      candidate: {
        printedGrandTotal: 9.5,
        lines: [
          { title: 'Synthetic "test",\nitem', amount: 8.1, quantity: 2 },
          { title: "Sample item", amount: 1 },
          { lineKind: "other_adjustment", amount: 0.4 },
        ],
      },
    });
  });

  it("reads the older Amazon columns and holds cancellations, duplicate rows and mixed currencies", () => {
    const legacy = amazonHeader
      .replace("Original Quantity", "Quantity")
      .replace("Total Amount", "Total Owed");
    expect(
      parseOrderExport(`${legacy}
${first}
${second}`).rows,
    ).toMatchObject([
      {
        candidate: {
          printedGrandTotal: 9.5,
          lines: [{ quantity: 2 }, { amount: 1 }, { amount: 0.4 }],
        },
      },
    ]);
    expect(
      parseOrderExport(`${legacy}\n${first}\n${first}`).rows[0]?.row.status,
    ).toBe("conflict");
    expect(
      parseOrderExport(
        `${legacy}\n${first}\n${second.replace("Closed", "Cancelled")}`,
      ).rows[0]?.row.status,
    ).toBe("adjustment");
    const mixed = parseOrderExport(
      `${legacy}\n${first}\n${second.replace("USD", "EUR")}`,
    ).rows[0];
    expect(mixed).toMatchObject({ row: { status: "held" } });
    expect(mixed?.candidate).toBeUndefined();
  });

  it("groups same-day Amazon shipments by tracking with single-card evidence", () => {
    const header = `${amazonHeader},Carrier Name & Tracking Number,Ship Date,Shipment Status,Payment Method Type`;
    const shipping = "2025-03-14T17:00:00Z,Shipped,Visa - 1234";
    const third = second
      .replace("Sample item", "Third item")
      .replace("B000000002", "B000000003");
    const rows = [
      `${first},UPS(TEST0001),${shipping}`,
      `${second},UPS(TEST0002),${shipping}`,
      `${third},UPS(TEST0001),${shipping}`,
    ];
    const csv = [header, ...rows].join("\n");
    const [order] = parseOrderExport(csv).rows;
    expect(order?.amazonShipments).toEqual([
      {
        tracking: "UPS(TEST0001)",
        shipDate: "2025-03-14",
        amountMinor: 950n,
        cardLastFour: "1234",
      },
      {
        tracking: "UPS(TEST0002)",
        shipDate: "2025-03-14",
        amountMinor: 95n,
        cardLastFour: "1234",
      },
    ]);
    expect(order?.candidate?.payments).toEqual([]);
    for (const revision of [
      csv.replace("UPS(TEST0001)", "UPS(TEST0001) and UPS(TEST0003)"),
      csv.replace("Visa - 1234", "Gift Certificate/Card and Visa - 1234"),
      csv.replace("2025-03-14", "2025-03-15"),
    ]) {
      expect(parseOrderExport(revision).rows[0]?.amazonShipments).toEqual([]);
    }
  });

  it("recognizes eBay’s report preamble, signed fees and standalone payout and refund references", () => {
    const parsed = parseOrderExport(
      `"Transaction report"\n"Report period: Oct 1–31"\n\n${ebayHeader}\n${sale}\n${refund}\n${payout}\n${refund}`,
    );
    expect(parsed.provider).toBe("ebay");
    expect(
      parsed.rows.map(({ row, settlementKey }) => [row.status, settlementKey]),
    ).toEqual([
      ["unmatched", "order:11-00001-00001"],
      ["adjustment", "reference:REF-SYNTH"],
      ["unmatched", "payout:P-SYNTH"],
      ["duplicate", "reference:REF-SYNTH"],
    ]);
    expect(parsed.rows[0]?.row.amounts).toEqual([
      { label: "Gross", minor: 2160, currency: "USD" },
      { label: "Net", minor: 1980, currency: "USD" },
      { label: "Fixed final value fee", minor: -30, currency: "USD" },
      { label: "Variable final value fee", minor: -150, currency: "USD" },
    ]);
    expect(parsed.rows[2]?.row.amounts).toEqual([
      { label: "Net", minor: -1176, currency: "USD" },
    ]);
  });

  it("holds conflicting eBay event copies and preserves distinct gross and payout currencies", () => {
    const conflicting = parseOrderExport(
      `${ebayHeader}\n${refund}\n${refund.replace("-8.04", "-8.05")}`,
    );
    expect(conflicting.rows.map(({ row }) => row.status)).toEqual([
      "conflict",
      "conflict",
    ]);
    const foreign = parseOrderExport(
      `${ebayHeader}\n${sale.replace("21.60,USD", "21.60,CAD")}`,
    ).rows[0]?.row;
    expect(foreign).toMatchObject({
      status: "held",
      amounts: expect.arrayContaining([
        { label: "Gross", minor: 2160, currency: "CAD" },
        { label: "Net", minor: 1980, currency: "USD" },
      ]),
    });
  });

  it("holds both copies when only one omits an invalid settlement amount", () => {
    const missingFee = refund.replace(",0.96,", ",--,");
    const invalidFee = refund.replace(",0.96,", ",invalid,");
    const parsed = parseOrderExport(
      `${ebayHeader}\n${invalidFee}\n${missingFee}`,
    );
    expect(parsed.rows.map(({ row }) => row.status)).toEqual([
      "conflict",
      "conflict",
    ]);
  });

  it("rejects a malformed record so it cannot appear to be a complete order", () => {
    expect(() =>
      parseOrderExport(`${amazonHeader}\n${first}\n"unterminated`),
    ).toThrow(/Malformed CSV/u);
    expect(() =>
      parseOrderExport(`${amazonHeader}\n${first}\nmalformed,row`),
    ).toThrow(/wrong number/u);
  });
});
