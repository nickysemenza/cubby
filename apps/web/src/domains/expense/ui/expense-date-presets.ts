import { historicalDateRangePresets } from "@cubby/schemas/date-range";

type ExpenseDateRangePreset =
  (typeof historicalDateRangePresets)[number]["value"];

const expenseDateRangeSet = new Set<string>(
  historicalDateRangePresets.map(({ value }) => value),
);

export const isExpenseDateRangePreset = (
  value: string | undefined,
): value is ExpenseDateRangePreset =>
  value !== undefined && expenseDateRangeSet.has(value);
