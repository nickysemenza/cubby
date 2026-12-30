import fs from "node:fs";
import { compose } from "node:stream";
import { parse } from "csv-parse";
import { z } from "zod";

const cells = z.array(z.string());

export type CsvRow<C extends string> = (column: C) => string;

/**
 * Stream one FDC CSV, yielding a reader over `columns` per row. Rows stay
 * arrays so a 27M-row food_nutrient.csv never pays for per-row header
 * objects; the header is checked once so a renamed USDA column fails before
 * any row is read.
 */
export async function* readCsv<const C extends string>(
  file: string,
  columns: readonly C[],
): AsyncGenerator<CsvRow<C>> {
  const parser = compose(
    fs.createReadStream(file),
    parse({
      skip_empty_lines: true,
      trim: true,
      quote: '"',
      escape: '"',
    }),
  );
  let indexes: Map<C, number> | null = null;
  for await (const record of parser) {
    const row = cells.parse(record);
    if (indexes === null) {
      const header = row;
      indexes = new Map(
        columns.map((column) => {
          const index = header.indexOf(column);
          if (index < 0) throw new Error(`${file}: missing column ${column}`);
          return [column, index];
        }),
      );
      continue;
    }
    const columnIndexes = indexes;
    yield (column) => row[columnIndexes.get(column) ?? -1] ?? "";
  }
  if (indexes === null) throw new Error(`${file}: missing header`);
}

/** Empty CSV cells are absent values, as in the old importer. */
export const text = (value: string): string | null =>
  value === "" ? null : value;

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
const INTEGER = /^[+-]?\d+$/u;

export const number = <C extends string>(
  row: CsvRow<C>,
  column: C,
): number | null => {
  const value = row(column).trim();
  if (value === "") return null;
  const parsed = Number(value);
  if (!DECIMAL.test(value) || !Number.isFinite(parsed)) {
    throw new Error(`invalid ${column} number ${JSON.stringify(value)}`);
  }
  return parsed;
};

export const integer = <C extends string>(
  row: CsvRow<C>,
  column: C,
): number | null => {
  const value = row(column).trim();
  if (value === "") return null;
  const parsed = Number(value);
  if (!INTEGER.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`invalid ${column} integer ${JSON.stringify(value)}`);
  }
  return parsed;
};
