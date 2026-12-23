import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { minorToMoney } from "@cubby/schemas/values/money";

import { normalizeExtractedDate } from "./ai-receipt-extraction";
import { foldTitle } from "./order-item-evidence";
import { cardEndingsIn, FOREIGN_CURRENCY, orderIdsIn } from "./printed-order";

/** A store's billing history: a table of charges with a date, a description
 * and an amount. */

export type Charge = { date: string; amountMinor: bigint };
type Table = BrowserCommandObservation["tables"][number];

/** The first that fits a header names its column. */
const COLUMNS = [
  ["order", /\b(?:order|items?|qty|quantity|sku|units?|products?)\b/u],
  ["date", /\bdate\b/u],
  // Not zero, any of these means the amount is not the plan's own price.
  ["extra", /\b(?:credits?|discounts?|refund(?:s|ed)?|adjustments?|tax)\b/u],
  ["status", /\bstatus\b/u],
  ["card", /\b(?:payment|paid with|card)\b(?!.*\b(?:amount|total)\b)/u],
  ["amount", /\b(?:amount|total|charged?|price)\b/u],
  [
    "description",
    /^(?:description|plan|service|subscription)\b(?! (?:period|term|id)\b)/u,
  ],
] as const;
type Column = (typeof COLUMNS)[number][0];
const columnsOf = (header: readonly string[]) =>
  header.map(
    (cell) => COLUMNS.find(([, name]) => name.test(cell.toLowerCase()))?.[0],
  );

/** Capture reads no more rows of a table than this. */
const TABLE_ROWS = 40;
const NOT_A_PLAIN_CHARGE =
  /\b(?:refund|void|declin|fail|revers|cancel|pending|prorat|partial)/u;

/** A whole cell that is one amount, such as "US $19.99" or "$0 USD". */
const amountIn = (cell: string) =>
  Number(
    /^(?:us ?)?\$? ?(\d[\d,]*(?:\.\d{2})?)(?: ?usd)?$/iu
      .exec(cell)?.[1]
      ?.replaceAll(",", ""),
  );
const isNothing = (cell: string) =>
  /^(?:[-\u2013\u2014]|n\/a|none)?$/iu.test(cell) || amountIn(cell) === 0;

const dayOf = (cell: string) =>
  normalizeExtractedDate(
    cell
      .replace(/,?\s+(?:at\s+)?\d{1,2}:\d{2}\b.*$/u, "")
      .replace(/^(\d{1,2}\/\d{1,2}\/)(\d{2})$/u, "$120$2"),
  )?.slice(0, 10);

/** The table's columns and its rows below them, or null for any other table. */
function chargesIn({ rows }: Table) {
  const at = rows.slice(0, 3).findIndex((row) => {
    const columns = columnsOf(row);
    return (["date", "description", "amount"] as const).every((name) =>
      columns.includes(name),
    );
  });
  const header = rows[at];
  if (!header) return null;
  const columns = columnsOf(header);
  if (columns.includes("order")) return null;
  const cellsOf = (row: readonly string[], name: Column) =>
    row.filter((_, index) => columns[index] === name);
  /** Each charge, with the rows of another shape right below it. */
  const body: string[][][] = [];
  for (const row of rows.slice(at + 1))
    if (row.length === header.length) body.push([row]);
    else body.at(-1)?.push(row);
  const isDayFirst = body
    .flatMap(([row = []]) => cellsOf(row, "date"))
    .some((cell) => Number(/^(\d{1,2})\//u.exec(cell)?.[1]) > 12);
  const isOf = ([row = []]: string[][], { date, amountMinor }: Charge) =>
    cellsOf(row, "date").some((cell) => dayOf(cell) === date) &&
    cellsOf(row, "amount").some(
      (cell) => amountIn(cell) === minorToMoney(amountMinor),
    );
  const isCut = rows.length >= TABLE_ROWS;
  return { header, body, cellsOf, isOf, isCut, isDayFirst };
}
type Charges = NonNullable<ReturnType<typeof chargesIn>>;

function chargeTables(page: BrowserCommandObservation): Charges[] {
  if (page.kind !== "page" || page.visibleOrders?.length) return [];
  const tables = page.tables.flatMap((table) => chargesIn(table) ?? []);
  // 13/01/2026 anywhere means the first number is the day, on every page.
  if (!tables.some(({ isDayFirst }) => isDayFirst)) return tables;
  return tables.map((table) => ({
    ...table,
    isOf: (row, charge) =>
      !table.cellsOf(row[0] ?? [], "date").some((cell) => cell.includes("/")) &&
      table.isOf(row, charge),
  }));
}

/** Whether a table lists charges, as a store's billing history does. */
export const isChargeList = (table: Table) => chargesIn(table) !== null;

/** Whether this charge's row ends the history, where the next page could go on
 * with another of the same day and amount. */
export function endsWith(page: BrowserCommandObservation, charge: Charge) {
  const last = chargeTables(page).at(-1);
  const row = last?.body.at(-1);
  return !!row && !!last?.isOf(row, charge);
}

/** Whether a row of the page has this charge's date and amount. */
export const hasRowOf = (page: BrowserCommandObservation, charge: Charge) =>
  chargeTables(page).some(({ body, isOf }) =>
    body.some((row) => isOf(row, charge)),
  );

/** What the history says one charge was for, or why that is in doubt. */
export function describeCharge(
  page: BrowserCommandObservation,
  charge: Charge,
  /** How many purchases at this store have the same day and amount. */
  alike: number,
):
  | { name: string; cardEndings: string[] }
  | { reason: "page_unusable" | "row_unclear"; doubt: string } {
  const tables = chargeTables(page);
  if (!tables.length || page.incomplete || page.challenge.detected)
    return {
      reason: "page_unusable",
      doubt:
        "The page has no table of charges with a date, a description and an amount.",
    };
  const unclear = (doubt: string) => ({
    reason: "row_unclear" as const,
    doubt,
  });
  const found = tables.flatMap((table) =>
    table.body
      .filter((one) => table.isOf(one, charge))
      .map(([row = [], ...below]) => ({ row, below, table })),
  );
  const [first] = found;
  if (!first)
    return unclear("No row has the date and amount of this purchase.");
  // The next row, which Capture did not read, could be of the same charge.
  const goesOn = tables.some(({ body, isOf, isCut }) => {
    const last = body.at(-1);
    return (
      isCut &&
      (!body.some((row) => isOf(row, charge)) || (last && isOf(last, charge)))
    );
  });
  if (goesOn)
    return unclear(
      "The history is longer than Capture reads, and another row could be of this charge.",
    );
  // A row can be read on two pages, so each table has to have enough.
  const most = Math.max(
    ...tables.map((one) => found.filter(({ table }) => table === one).length),
  );
  if (most < alike)
    return unclear("Several purchases have the date and amount of this row.");
  const cells = (name: Column) =>
    found.flatMap(({ row, table }) => table.cellsOf(row, name));
  for (const name of ["date", "description", "amount", "status"] as const)
    if (cells(name).length !== found.length)
      return unclear(`The history does not have one column for the ${name}.`);
  if (cells("status").some((cell) => cell.toLowerCase() !== "paid"))
    return unclear("The row's status is not Paid.");
  if (!cells("extra").every(isNothing))
    return unclear(
      "The row has a credit, a discount, a refund or tax, so its amount is not the plan's own price.",
    );
  const printed = found.map(({ row }) => row.join("\n").toLowerCase());
  if (
    found.some(({ below }) => below.length) ||
    printed.some(
      (text) => NOT_A_PLAIN_CHARGE.test(text) || orderIdsIn(text).length,
    )
  )
    return unclear("The row describes something else than one paid charge.");
  if (
    FOREIGN_CURRENCY.test(
      [...first.table.header, ...printed].join("\n").toLowerCase(),
    ) ||
    ![first.table.header.join("\n"), ...cells("amount")].some((text) =>
      /\$|\busd\b/iu.test(text),
    )
  )
    return unclear("The amount is not in US dollars.");
  const [name = ""] = cells("description");
  if (!/\p{L}{2}/u.test(name))
    return unclear("The row does not say what the charge was for.");
  if (
    cells("description").some((other) => foldTitle(other) !== foldTitle(name))
  )
    return unclear(
      "Several rows have this date and amount and do not say the same.",
    );
  return {
    name,
    cardEndings: cardEndingsIn(cells("card").join("\n").toLowerCase()),
  };
}

/** A plan's name, without the note a line can end with. */
export const planName = (title: string) =>
  foldTitle(title.replace(/\s*\([^()]*\)\s*$/u, ""));
