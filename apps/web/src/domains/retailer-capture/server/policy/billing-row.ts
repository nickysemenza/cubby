import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import type { BillingCells, BillingRow } from "@cubby/schemas/repair-writes";
import { minorToMoney } from "@cubby/schemas/values/money";

import { normalizeExtractedDate } from "~/lib/printed-date";

import { foldTitle } from "./order-item-evidence";
import { cardEndingsIn, FOREIGN_CURRENCY } from "./printed-order";

/** What code alone can prove of a store's billing history: the day, the amount,
 * the card and that no other row could be meant. What a column or a status
 * means is for the Run and its second reader to say. */

export type Charge = { date: string; amountMinor: bigint };
type Table = BrowserCommandObservation["tables"][number];
type Row = readonly string[];

/** Capture reads no more rows of a table than this. */
const TABLE_ROWS = 40;

/** A whole cell that is one amount, such as "US $19.99" or "$0 USD". */
const amountIn = (cell: string) =>
  Number(
    /^(?:us ?)?\$? ?(\d[\d,]*(?:\.\d{2})?)(?: ?usd)?$/iu
      .exec(cell)?.[1]
      ?.replaceAll(",", ""),
  );
/** Such a cell with a sign, a currency or cents, so not a mere count. */
const isMoney = (cell: string) =>
  /^[-\u2212(+]?(?:us ?)?(?:\$ ?[-\u2212]?\d[\d,]*(?:\.\d{2})?|\d[\d,]*\.\d{2}|\d[\d,]*(?= ?usd))(?: ?usd)?\)?$/iu.test(
    cell,
  );
const isZero = (cell: string) => !/[1-9]/u.test(cell);

const dayOf = (cell: string) =>
  normalizeExtractedDate(
    cell
      .replace(/,?\s+(?:at\s+)?\d{1,2}:\d{2}\b.*$/u, "")
      .replace(/^(\d{1,2}\/\d{1,2}\/)(\d{2})$/u, "$120$2"),
  )?.slice(0, 10);

const isSlashed = (cell: string) => /^\d{1,2}\/\d{1,2}\/\d/u.test(cell);
const isDated = (cell: string) => !!dayOf(cell) || isSlashed(cell);

/** Whether a table lists charges: some row prints a day and an amount. */
export const isChargeList = ({ rows }: Table) =>
  rows.some((row) => row.some(isDated) && row.some(isMoney));

/** The page's lists of charges, and how a cell of them prints a charge. */
function chargeTables(page: BrowserCommandObservation) {
  const tables =
    page.kind === "page" && !page.visibleOrders?.length
      ? page.tables.map((table) => (isChargeList(table) ? table.rows : []))
      : [];
  // 13/01/2026 anywhere means the first number is the day, on every page.
  const isDayFirst = tables.some((rows) =>
    rows.some((row) => row.some((cell) => isSlashed(cell) && !dayOf(cell))),
  );
  const isDay = (cell: string | undefined, { date }: Charge) =>
    !!cell && !(isDayFirst && isSlashed(cell)) && dayOf(cell) === date;
  const isAmount = (cell: string | undefined, { amountMinor }: Charge) =>
    !!cell && isMoney(cell) && amountIn(cell) === minorToMoney(amountMinor);
  const isOf = (row: Row, charge: Charge) =>
    row.some((cell) => isDay(cell, charge)) &&
    row.some((cell) => isAmount(cell, charge));
  return { tables, isDay, isAmount, isOf };
}

/** Prepared per-page charge matcher so callers do not rescan tables per charge. */
export function chargeMatcher(page: BrowserCommandObservation) {
  const { tables, isOf } = chargeTables(page);
  const tail = tables.findLast((rows) => rows.length)?.at(-1);
  return {
    hasRowOf: (charge: Charge) =>
      tables.some((rows) => rows.some((row) => isOf(row, charge))),
    endsWith: (charge: Charge) => !!tail && isOf(tail, charge),
  };
}

/** Whether this charge's row ends the history, where the next page could go on
 * with another of the same day and amount. */
export function endsWith(page: BrowserCommandObservation, charge: Charge) {
  return chargeMatcher(page).endsWith(charge);
}

/** Whether a row of the page has this charge's date and amount. */
export function hasRowOf(page: BrowserCommandObservation, charge: Charge) {
  return chargeMatcher(page).hasRowOf(charge);
}

/** What the second reader gets of a row. It is told no column and no name. */
export type BillingQuestion = { header: Row[]; row: Row };

/**
 * The row a Run cites for a charge, with every other row of the page that could
 * be meant, or why it proves nothing.
 */
export function citedCharge(
  page: BrowserCommandObservation,
  charge: Charge,
  cited: BillingRow,
  /** How many purchases at this store have the same day and amount. */
  alike: number,
) {
  const { tables, isDay, isAmount, isOf } = chargeTables(page);
  if (
    !tables.some((rows) => rows.length) ||
    page.incomplete ||
    page.challenge.detected
  )
    return {
      reason: "source_unusable" as const,
      doubt: "The page has no table of charges with a date and an amount.",
    };
  const unclear = (doubt: string) => ({
    reason: "unclear_evidence" as const,
    doubt,
  });
  const found = tables.flatMap((rows, table) =>
    rows.flatMap((row, at) =>
      isOf(row, charge) ? { rows, row, table, at } : [],
    ),
  );
  if (!found.length)
    return unclear("No row has the date and amount of this purchase.");
  const own = found.find(
    ({ table, at }) => table === cited.table && at === cited.row,
  )?.row;
  /** Whether these columns of a row print this charge. */
  const prints = (row: Row, { date, amount }: BillingCells) =>
    isDay(row[date], charge) && isAmount(row[amount], charge);
  if (!own || !prints(own, cited))
    return unclear(
      `The cited cells do not print the date and amount of this purchase. Table ${found[0]!.table}, row ${found[0]!.at} does.`,
    );
  // The next row, which Capture did not read, could be of the same charge.
  const goesOn = tables.some((rows) => {
    const last = rows.at(-1);
    return (
      rows.length >= TABLE_ROWS &&
      (!rows.some((row) => isOf(row, charge)) || (last && isOf(last, charge)))
    );
  });
  if (goesOn)
    return unclear(
      "The history is longer than Capture reads, and another row could be of this charge.",
    );
  // A row can be read on two pages, so each table has to have enough.
  const most = Math.max(
    ...found.map(({ rows }) => found.filter((one) => one.rows === rows).length),
  );
  if (most < alike)
    return unclear("Several purchases have the date and amount of this row.");
  if (
    found.some(
      ({ rows, row, at }) =>
        rows[at + 1] && rows[at + 1]!.length !== row.length,
    )
  )
    return unclear("Another line below the row could change what it says.");
  if (
    found.some(({ row }) =>
      row.some(
        (cell) => isMoney(cell) && !isZero(cell) && !isAmount(cell, charge),
      ),
    )
  )
    return unclear(
      "The row has another amount, so its amount may not be the plan's own price.",
    );
  const questions = found.map(({ rows, row }): BillingQuestion => ({
    header: rows.slice(
      0,
      rows.findIndex((one) => one.some(isDated)),
    ),
    // Each month of one plan is then the same question.
    row: row.map((cell) =>
      isDay(cell, charge)
        ? "(this day)"
        : isDated(cell)
          ? "(another day)"
          : cell,
    ),
  }));
  const heads = questions.flatMap(({ header }) => header.flat());
  const printed = [...heads, ...found.flatMap(({ row }) => row)].join("\n");
  if (
    FOREIGN_CURRENCY.test(printed.toLowerCase()) ||
    !/\$|\busd\b/iu.test([...heads, own[cited.amount]].join("\n"))
  )
    return unclear("The amount is not in US dollars.");
  const name = own[cited.description] ?? "";
  const status = own[cited.status] ?? "";
  if (!/\p{L}{2}/u.test(name) || !status)
    return unclear(
      "The cited cells do not say what the charge was for and that it was paid.",
    );
  return {
    name,
    cardEndings: cardEndingsIn(printed.toLowerCase()),
    questions,
    /** Whether the second reader took every row for this same paid charge. */
    isConfirmed: (answers: readonly (BillingCells | null)[]) =>
      answers.length === found.length &&
      found.every(({ row }, at) => {
        const answer = answers[at];
        return (
          !!answer &&
          prints(row, answer) &&
          foldTitle(row[answer.description] ?? "") === foldTitle(name) &&
          row[answer.status]?.toLowerCase() === status.toLowerCase()
        );
      }),
  };
}

/** A plan's name, without the note a line can end with. */
export const planName = (title: string) =>
  foldTitle(title.replace(/\s*\([^()]*\)\s*$/u, ""));
