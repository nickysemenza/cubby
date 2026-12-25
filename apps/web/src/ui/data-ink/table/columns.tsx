import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { DateDisplay } from "~/ui/data-ink/date-display";

import type { StaticTableColumn } from "./static-table";

/** Report columns by what they hold. The header names the column. */
export function columnsFor<T>() {
  type Column = StaticTableColumn<T>;
  type Options = Partial<Omit<Column, "header" | "cell">>;
  const text = (
    header: string,
    cell: Column["cell"],
    options?: Options,
  ): Column => ({ id: header, header, cell, ...options });
  /** Right-aligned tabular mono. */
  const number = (header: string, cell: Column["cell"], options?: Options) =>
    text(header, cell, { numeric: true, ...options });
  return {
    text,
    number,
    /** A calendar day; an absent one reads as a dash. */
    date: (header: string, day: (row: T) => string | null | undefined) =>
      text(header, (row) => {
        const start = day(row);
        return start ? <DateDisplay start={start} /> : "—";
      }),
    /** A dollar amount; an absent one reads as a dash. */
    money: (header: string, amount: (row: T) => number | null | undefined) =>
      number(header, (row) => {
        const value = amount(row);
        return value != null ? <CurrencyValue value={value} /> : "—";
      }),
  };
}
