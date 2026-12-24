import { plainDate } from "@cubby/schemas/base-entity";
import {
  purchaseShortcode,
  vendorAccountShortcode,
} from "@cubby/schemas/identifiers";
import { wholeCentAmount } from "@cubby/schemas/money";
import { z } from "zod";

/**
 * Household utility use: one number per meter per day, and the bills those
 * days add up to. Money stays on Expense; a bill only names what was billed.
 */

/** Daily readings. Electricity is kWh, gas is therms and water is gallons. */
export const utilityStreamSchema = z.enum([
  "electricity",
  /** The part of `electricity` used in the rate plan's peak hours. */
  "electricity_peak",
  "gas",
  "water",
]);
export type UtilityStream = z.infer<typeof utilityStreamSchema>;

export const utilityServiceSchema = z.enum([
  "electricity",
  "gas",
  "water",
  "sewer",
]);
export type UtilityService = z.infer<typeof utilityServiceSchema>;

/** Water is billed in units of a hundred cubic feet. */
export const GALLONS_PER_WATER_UNIT = 748;
/** Sewer has no meter: it is billed as this share of metered water. */
export const SEWER_SHARE_OF_WATER = 0.9;

/**
 * How each service is billed, the readings that check it, and how far the two
 * may differ. Gas readings are rounded daily, so a month drifts by a few therms.
 */
export const UTILITY_SERVICES = {
  electricity: {
    unit: "kWh",
    stream: "electricity",
    perUnit: 1,
    tolerance: 0.1,
  },
  gas: { unit: "therms", stream: "gas", perUnit: 1, tolerance: 3 },
  water: {
    unit: "units",
    stream: "water",
    perUnit: GALLONS_PER_WATER_UNIT,
    tolerance: 0.1,
  },
  sewer: { unit: "units", stream: null, perUnit: 1, tolerance: 0 },
} as const satisfies Record<
  UtilityService,
  {
    unit: string;
    stream: UtilityStream | null;
    /** Reading units in one billed unit. */
    perUnit: number;
    tolerance: number;
  }
>;

export const utilityDaySchema = z.strictObject({
  stream: utilityStreamSchema,
  date: plainDate,
  value: z.number().nonnegative(),
});
export type UtilityDay = z.infer<typeof utilityDaySchema>;

export const utilityBillLineSchema = z
  .strictObject({
    service: utilityServiceSchema,
    periodStart: plainDate,
    periodEnd: plainDate.describe("The last day of use, included."),
    quantity: z
      .number()
      .nonnegative()
      .describe(
        "Billed use: kWh, therms, or hundred-cubic-foot units for water and sewer.",
      ),
    amount: wholeCentAmount.describe("Net of credits printed for the service."),
  })
  .refine((line) => line.periodStart <= line.periodEnd, {
    message: "periodEnd is before periodStart",
  });
export type UtilityBillLine = z.infer<typeof utilityBillLineSchema>;

export const utilityBillSchema = z
  .strictObject({
    vendorAccountId: vendorAccountShortcode,
    statementDate: plainDate,
    dueDate: plainDate.nullable(),
    amount: wholeCentAmount.describe("What this bill charged, in dollars."),
    purchaseId: purchaseShortcode
      .nullable()
      .describe("The payment's Purchase; null until it is booked."),
    lines: z.array(utilityBillLineSchema).min(1).max(4),
  })
  .refine(
    (bill) =>
      new Set(bill.lines.map((line) => line.service)).size ===
      bill.lines.length,
    { message: "Each service has one line" },
  )
  .refine(
    (bill) =>
      bill.lines.reduce(
        (sum, line) => sum + Math.round(line.amount * 100),
        0,
      ) === Math.round(bill.amount * 100),
    { message: "The lines must add up to the bill's amount" },
  );
export type UtilityBill = z.infer<typeof utilityBillSchema>;

const hasNoRepeats = (keys: string[]) => new Set(keys).size === keys.length;

export const recordUtilityInput = z.strictObject({
  days: z
    .array(utilityDaySchema)
    .max(5000)
    .default([])
    .refine((days) => hasNoRepeats(days.map((d) => `${d.stream}/${d.date}`)), {
      message: "A stream has one value per day",
    }),
  bills: z
    .array(utilityBillSchema)
    .max(100)
    .default([])
    .refine(
      (bills) =>
        hasNoRepeats(
          bills.map((b) => `${b.vendorAccountId}/${b.statementDate}`),
        ),
      { message: "An account has one bill per statement date" },
    ),
  dryRun: z.boolean().default(false),
});
export type RecordUtilityInput = z.output<typeof recordUtilityInput>;

const recordCounts = z.object({
  inserted: z.number().int(),
  changed: z.number().int(),
  unchanged: z.number().int(),
});
export const recordUtilityOut = z.object({
  dryRun: z.boolean(),
  days: recordCounts,
  bills: recordCounts,
});

export const utilityBillsInput = z.strictObject({
  dateFrom: plainDate.optional().describe("Earliest statement date."),
  dateTo: plainDate.optional().describe("Latest statement date."),
});

export const utilityBillCheckSchema = z.object({
  status: z.enum(["match", "differs", "no_readings"]),
  /** What the readings add up to, in the billed unit. */
  measured: z.number().nullable(),
  note: z.string(),
});
export type UtilityBillCheck = z.infer<typeof utilityBillCheckSchema>;

export const utilityBillsOut = z.object({
  bills: z.array(
    z.object({
      vendorAccountId: vendorAccountShortcode,
      statementDate: plainDate,
      dueDate: plainDate.nullable(),
      amount: z.number(),
      purchaseId: purchaseShortcode.nullable(),
      lines: z.array(
        z.object({
          service: utilityServiceSchema,
          periodStart: plainDate,
          periodEnd: plainDate,
          quantity: z.number(),
          unit: z.string(),
          amount: z.number(),
          check: utilityBillCheckSchema,
        }),
      ),
    }),
  ),
});
