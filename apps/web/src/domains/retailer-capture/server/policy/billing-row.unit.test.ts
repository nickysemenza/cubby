import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { describe, expect, it } from "vite-plus/test";

import { describeCharge, endsWith, hasRowOf, planName } from "./billing-row";

const HEADER = [
  "Date",
  "Description",
  "Charge Amount",
  "Status",
  "Payment Method",
  "Reason",
  "Credits Used",
  "Invoice Details",
];
const row = (over: Record<number, string> = {}) =>
  [
    "March 4, 2026",
    "Kiln Watch Plan",
    "$12.00",
    "Paid",
    "AMEX 4242 (4/2030)",
    "Subscription renewal",
    "$0.00",
    "View",
  ].map((cell, index) => over[index] ?? cell);
const OTHER = row({ 0: "February 4, 2026", 1: "Glaze Club" });
const CHARGE = { date: "2026-03-04", amountMinor: 1200n };

const history = (
  rows: string[][],
  over: Partial<BrowserCommandObservation> = {},
): BrowserCommandObservation => ({
  url: "https://studio.example/billing",
  finalUrl: "https://studio.example/billing",
  origin: "https://studio.example",
  title: "Synthetic Member's billing",
  kind: "page",
  headings: ["Glaze Club"],
  text: "Glaze Club February 4, 2026",
  tables: [{ caption: "Glaze Club", rows }],
  identifiers: { note: "Glaze Club" },
  jsonLdSummary: "Glaze Club",
  collapsedItems: ["Glaze Club"],
  links: [
    {
      ref: "l1",
      href: "https://studio.example/x",
      label: "Glaze Club",
      kind: "other",
    },
  ],
  images: [],
  challenge: { detected: false },
  truncated: false,
  observedAt: "2026-03-10T00:00:00.000Z",
  ...over,
});
const read = (
  rows: string[][],
  { alike = 1, header = HEADER }: { alike?: number; header?: string[] } = {},
) => describeCharge(history([header, ...rows]), CHARGE, alike);
const PLAIN = { name: "Kiln Watch Plan", cardEndings: ["4242"] };

describe("a store's billing history", () => {
  it.each([
    ["an order list", history([HEADER, row()], { kind: "order_list" })],
    [
      "a page with orders",
      history([HEADER, row()], {
        visibleOrders: [{ orderId: "1001", linkRef: "l1" }],
      }),
    ],
    [
      "a table with an order column",
      history([["Order #", ...HEADER.slice(1)], row()]),
    ],
    [
      "a table of items",
      history([[...HEADER.slice(0, 7), "Qty"], row({ 7: "1" })]),
    ],
    [
      "a table without amounts",
      history([
        ["Date", "Description"],
        ["x", "y"],
      ]),
    ],
  ])("takes %s for no billing history", (_, page) => {
    expect(hasRowOf(page, CHARGE)).toBe(false);
    expect(describeCharge(page, CHARGE, 1)).toMatchObject({
      reason: "page_unusable",
    });
  });

  it.each([
    "2026-03-04",
    "Mar 4, 2026",
    "3/4/2026",
    "03/04/26",
    "4 March 2026",
    "March 4, 2026 10:31 AM",
  ])("reads the date %s", (date) => {
    expect(read([row({ 0: date })])).toEqual(PLAIN);
  });

  it.each([
    "$0 USD",
    "US $0.00",
    "$0",
    "0.00",
    "",
    "-",
    "\u2014",
    "N/A",
    "None",
  ])("takes %j for no credit", (credit) => {
    expect(read([row({ 2: "$12.00 USD", 6: credit })])).toEqual(PLAIN);
  });

  it("reads no slashed date where the day comes first", () => {
    expect(
      read([row({ 0: "3/4/2026" }), row({ 0: "13/2/2026" })]),
    ).toMatchObject({ reason: "row_unclear" });
  });

  it.each([
    ["another day", { 0: "March 5, 2026" }],
    ["another amount", { 2: "$12.01" }],
    ["a refund's amount", { 2: "-$12.00" }],
    ["a status other than Paid", { 3: "Processing" }],
    ["no status", { 3: "" }],
    ["a credit", { 6: "$3.00" }],
    ["a credit in US dollars", { 6: "$3 USD" }],
    ["a credit it cannot read", { 6: "Yes" }],
    ["a refund", { 5: "Refunded" }],
    ["a part of a period", { 5: "Prorated upgrade" }],
    ["an order", { 1: "Order #1001" }],
    ["another currency", { 2: "$12.00", 5: "Billed in CAD" }],
    ["an amount without a currency", { 2: "12.00" }],
    ["no name", { 1: "1001" }],
  ])("leaves a row with %s", (_, over) => {
    expect(read([row(over)])).toMatchObject({ reason: "row_unclear" });
  });

  it.each([
    ["two amounts", ["Amount", "Total"]],
    ["two dates", ["Date", "Due date"]],
  ])("leaves a history with %s", (_, [first, second]) => {
    const header = HEADER.map((name, index) =>
      index === (first === "Date" ? 0 : 2) ? first! : name,
    );
    header[7] = second!;
    expect(
      read([row({ 7: first === "Date" ? "March 4, 2026" : "$12.00" })], {
        header,
      }),
    ).toMatchObject({
      reason: "row_unclear",
    });
  });

  it("leaves a row with another line below it", () => {
    expect(read([row(), ["Given back on March 6"]])).toMatchObject({
      reason: "row_unclear",
    });
  });

  it("takes several rows that say the same, and leaves ones that differ", () => {
    expect(read([row(), row()])).toMatchObject({ name: PLAIN.name });
    expect(read([row(), row({ 1: "Kiln Alarm Plan" })])).toMatchObject({
      reason: "row_unclear",
    });
    expect(read([row(), row({ 3: "Processing" })])).toMatchObject({
      reason: "row_unclear",
    });
  });

  it("needs a row for each purchase of that day and amount", () => {
    expect(read([row()], { alike: 2 })).toMatchObject({
      reason: "row_unclear",
    });
    expect(read([row(), row()], { alike: 2 })).toMatchObject({
      name: PLAIN.name,
    });
  });

  it("reads several pages of a history as one", () => {
    const pages = (...of: string[][][]) => ({
      ...history([]),
      tables: of.map((rows) => ({ rows: [HEADER, ...rows] })),
    });
    const name = PLAIN.name;
    const unclear = { reason: "row_unclear" };
    expect(describeCharge(pages([OTHER], [row()]), CHARGE, 1)).toMatchObject({
      name,
    });
    // The same row can be read on two pages, so it stands for one purchase.
    expect(
      describeCharge(pages([OTHER, row()], [row()]), CHARGE, 1),
    ).toMatchObject({ name });
    expect(
      describeCharge(pages([OTHER, row()], [row()]), CHARGE, 2),
    ).toMatchObject(unclear);
    expect(
      describeCharge(
        pages([row()], [row({ 1: "Kiln Alarm Plan" })]),
        CHARGE,
        1,
      ),
    ).toMatchObject(unclear);
    // The other page shows that the day comes first.
    expect(
      describeCharge(
        pages([row({ 0: "3/4/2026" })], [row({ 0: "13/2/2026" })]),
        CHARGE,
        1,
      ),
    ).toMatchObject(unclear);
  });

  it("leaves a row that could go on where Capture stopped reading", () => {
    const full = Array.from({ length: 38 }, () => OTHER);
    const cut = {
      reason: "row_unclear",
      doubt: expect.stringContaining("longer than Capture reads"),
    };
    expect(read([row(), ...full])).toEqual(PLAIN);
    expect(read([...full, row()])).toMatchObject(cut);
    // The row may be on in a second table that was cut before it.
    const page = history([HEADER, row()]);
    const second = { rows: [HEADER, ...full, OTHER] };
    expect(
      describeCharge({ ...page, tables: [...page.tables, second] }, CHARGE, 1),
    ).toMatchObject(cut);
    // Only its text was cut, which says nothing about the table.
    expect(describeCharge({ ...page, truncated: true }, CHARGE, 1)).toEqual(
      PLAIN,
    );
  });

  it("knows the charge its last row is of", () => {
    expect(endsWith(history([HEADER, OTHER, row()]), CHARGE)).toBe(true);
    expect(endsWith(history([HEADER, row(), OTHER]), CHARGE)).toBe(false);
  });

  it("compares a plan's name without its note", () => {
    expect(planName("Kiln Watch Plan (monthly)")).toBe(planName(PLAIN.name));
    expect(planName("Kiln Alarm Plan")).not.toBe(planName(PLAIN.name));
  });
});
