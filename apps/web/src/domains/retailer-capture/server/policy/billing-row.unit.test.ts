import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { describe, expect, it } from "vite-plus/test";

import {
  citedCharge,
  endsWith,
  hasRowOf,
  isChargeList,
  planName,
} from "./billing-row";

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
const CELLS = { date: 0, description: 1, amount: 2, status: 3 };
const CITED = { table: 0, row: 1, ...CELLS };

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
  links: [],
  images: [],
  challenge: { detected: false },
  truncated: false,
  observedAt: "2026-03-10T00:00:00.000Z",
  ...over,
});
/** The name, once a second reader answers `answers` for the rows. */
const outcome = (
  cited: ReturnType<typeof citedCharge>,
  answers?: Parameters<
    Exclude<typeof cited, { doubt: string }>["isConfirmed"]
  >[0],
) => {
  if ("doubt" in cited) return cited.reason;
  return cited.isConfirmed(answers ?? cited.questions.map(() => CELLS))
    ? cited.name
    : "not confirmed";
};
const read = (
  rows: string[][],
  {
    alike = 1,
    header = HEADER,
    at = 1,
    cells = CELLS,
  }: {
    alike?: number;
    header?: string[];
    at?: number;
    cells?: typeof CELLS;
  } = {},
) =>
  citedCharge(
    history([header, ...rows]),
    CHARGE,
    { table: 0, row: at, ...cells },
    alike,
  );
const NAME = "Kiln Watch Plan";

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
      "a table without amounts",
      history([
        ["Date", "Description"],
        ["March 4, 2026", "y"],
      ]),
    ],
  ])("takes %s for no billing history", (_, page) => {
    expect(hasRowOf(page, CHARGE)).toBe(false);
    expect(outcome(citedCharge(page, CHARGE, CITED, 1))).toBe(
      "source_unusable",
    );
  });

  it.each([
    "2026-03-04",
    "Mar 4, 2026",
    "3/4/2026",
    "03/04/26",
    "4 March 2026",
    "March 4, 2026 10:31 AM",
  ])("reads the date %s", (date) => {
    expect(outcome(read([row({ 0: date })]))).toBe(NAME);
  });

  it("knows no word of the page, and asks the second reader without the citation", () => {
    const cells = { date: 3, description: 0, amount: 2, status: 1 };
    const header = ["Tarif", "Stand", "Betrag", "Tag"];
    const months = ["2026-04-04", "2026-03-04"].map((day) => [
      "Brennofen Plus",
      "Bezahlt",
      "$12.00",
      day,
    ]);
    const cited = read(months, { header, at: 2, cells });
    expect(outcome(cited, [cells])).toBe("Brennofen Plus");
    expect(cited).toMatchObject({
      questions: [
        {
          header: [header],
          row: ["Brennofen Plus", "Bezahlt", "$12.00", "(this day)"],
        },
      ],
    });
  });

  it("gives the second reader the same question for each month of a plan", () => {
    const rows = [row(), row({ 0: "February 4, 2026" })];
    const of = (date: string, at: number) =>
      citedCharge(
        history([HEADER, ...rows]),
        { ...CHARGE, date },
        { ...CITED, row: at },
        1,
      );
    const [march, february] = [of("2026-03-04", 1), of("2026-02-04", 2)];
    expect(march).toHaveProperty("questions");
    expect("questions" in february && february.questions).toEqual(
      "questions" in march && march.questions,
    );
  });

  it.each([
    ["finds no plain paid charge", null],
    ["finds another name", { ...CELLS, description: 5 }],
    ["finds the payment elsewhere", { ...CELLS, status: 5 }],
    ["finds another amount", { ...CELLS, amount: 6 }],
    ["finds another day", { ...CELLS, date: 1 }],
  ])("is not confirmed when the second reader %s", (_, answer) => {
    expect(outcome(read([row()]), [answer])).toBe("not confirmed");
  });

  it("needs an answer for every row that could be meant", () => {
    const twins = read([row(), row({ 7: "Another invoice" })], { alike: 2 });
    expect(outcome(twins)).toBe(NAME);
    for (const answers of [[], [CELLS], [CELLS, null], [CELLS, CELLS, CELLS]])
      expect(outcome(twins, answers)).toBe("not confirmed");
    for (const other of [
      row({ 1: "Kiln Alarm Plan" }),
      row({ 3: "Processing" }),
    ])
      expect(outcome(read([row(), other]))).toBe("not confirmed");
  });

  it.each([
    ["another row", { row: 2 }],
    ["the header", { row: 0 }],
    ["a row that is not there", { row: 9 }],
    ["another table", { table: 1 }],
    ["another date column", { date: 1 }],
    ["another amount column", { amount: 6 }],
  ])("refuses a citation of %s, and says where the charge is", (_, over) => {
    expect(
      citedCharge(
        history([HEADER, row(), OTHER]),
        CHARGE,
        { ...CITED, ...over },
        1,
      ),
    ).toMatchObject({
      reason: "unclear_evidence",
      doubt: expect.stringContaining("Table 0, row 1 does."),
    });
  });

  it("reads no slashed date where the day comes first", () => {
    expect(
      outcome(read([row({ 0: "3/4/2026" }), row({ 0: "13/2/2026" })])),
    ).toBe("unclear_evidence");
  });

  it.each(["$0 USD", "US $0.00", "$0", "0.00", "", "-", "\u2014", "N/A"])(
    "takes %j for no other amount",
    (credit) => {
      expect(outcome(read([row({ 2: "$12.00 USD", 6: credit })]))).toBe(NAME);
    },
  );

  it.each([
    ["another day", { 0: "March 5, 2026" }],
    ["another amount", { 2: "$12.01" }],
    ["a refund's amount", { 2: "-$12.00" }],
    ["a credit", { 6: "$3.00" }],
    ["a credit in US dollars", { 6: "$3 USD" }],
    ["a credit with a sign", { 6: "-$3.00" }],
    ["another currency", { 2: "$12.00", 5: "Billed in CAD" }],
    ["an amount without a currency", { 2: "12.00" }],
    ["no name", { 1: "1001" }],
    ["no status", { 3: "" }],
  ])("leaves a row with %s", (_, over) => {
    expect(outcome(read([row(over)]))).toBe("unclear_evidence");
  });

  it("leaves a row with another line below it", () => {
    expect(outcome(read([row(), ["Given back on March 6"]]))).toBe(
      "unclear_evidence",
    );
  });

  it("needs a row for each purchase of that day and amount", () => {
    expect(outcome(read([row()], { alike: 2 }))).toBe("unclear_evidence");
    expect(outcome(read([row(), row()], { alike: 2 }))).toBe(NAME);
  });

  it("reads several pages of a history as one", () => {
    const of = (alike: number, table: number, ...pages: string[][][]) =>
      outcome(
        citedCharge(
          {
            ...history([]),
            tables: pages.map((rows) => ({ rows: [HEADER, ...rows] })),
          },
          CHARGE,
          { ...CITED, table },
          alike,
        ),
      );
    expect(of(1, 1, [OTHER], [row()])).toBe(NAME);
    // The same row can be read on two pages, so it stands for one purchase.
    expect(of(1, 1, [OTHER, row()], [row()])).toBe(NAME);
    expect(of(2, 1, [OTHER, row()], [row()])).toBe("unclear_evidence");
    expect(of(1, 0, [row()], [row({ 1: "Kiln Alarm Plan" })])).toBe(
      "not confirmed",
    );
    // The other page shows that the day comes first.
    expect(of(1, 0, [row({ 0: "3/4/2026" })], [row({ 0: "13/2/2026" })])).toBe(
      "unclear_evidence",
    );
  });

  it("keeps a page that shows the day comes first", () => {
    const rows = [HEADER, row({ 0: "13/2/2026" })];
    expect(isChargeList({ rows })).toBe(true);
    expect(isChargeList({ rows: [["Setting", "Value"]] })).toBe(false);
  });

  it("leaves a row that could go on where Capture stopped reading", () => {
    const full = Array.from({ length: 38 }, () => OTHER);
    const cut = {
      reason: "unclear_evidence",
      doubt: expect.stringContaining("longer than Capture reads"),
    };
    expect(outcome(read([row(), ...full]))).toBe(NAME);
    expect(read([...full, row()], { at: 39 })).toMatchObject(cut);
    // The row may be on in a second table that was cut before it.
    const page = history([HEADER, row()]);
    const second = { rows: [HEADER, ...full, OTHER] };
    expect(
      citedCharge(
        { ...page, tables: [...page.tables, second] },
        CHARGE,
        CITED,
        1,
      ),
    ).toMatchObject(cut);
    // Only its text was cut, which says nothing about the table.
    expect(
      outcome(citedCharge({ ...page, truncated: true }, CHARGE, CITED, 1)),
    ).toBe(NAME);
  });

  it("finds the card wherever the row prints it", () => {
    expect(read([row()])).toMatchObject({ cardEndings: ["4242"] });
    expect(
      read([row({ 4: "", 5: "Renewal, Visa ending in 1111" })]),
    ).toMatchObject({ cardEndings: expect.arrayContaining(["1111"]) });
  });

  it("knows the charge its last row is of", () => {
    expect(endsWith(history([HEADER, OTHER, row()]), CHARGE)).toBe(true);
    expect(endsWith(history([HEADER, row(), OTHER]), CHARGE)).toBe(false);
  });

  it("compares a plan's name without its note", () => {
    expect(planName("Kiln Watch Plan (monthly)")).toBe(planName(NAME));
    expect(planName("Kiln Alarm Plan")).not.toBe(planName(NAME));
  });
});
