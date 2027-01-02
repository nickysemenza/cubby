import { shortcodeSchema } from "@cubby/schemas/identifiers";
import {
  plotQueryInputSchema,
  plotSeriesRequestSchema,
} from "@cubby/schemas/plot";
import { z } from "zod";

export const NO_PAYMENT_FOUND_PAGE_SIZE = 50;

export const noPaymentFoundScope = z.object({
  dateFrom: plotQueryInputSchema.shape.dateFrom,
  dateTo: plotQueryInputSchema.shape.dateTo,
  filters: plotSeriesRequestSchema.shape.filters
    .unwrap()
    .pick({
      spendingCategory: true,
      spendingCategoryParent: true,
      attributionRole: true,
      beneficiaries: true,
      funders: true,
      effectiveHouseholdSplit: true,
    })
    .optional(),
  page: z.number().int().min(1).optional(),
});

export const noPaymentFoundOutput = z.object({
  count: z.number().int().nonnegative(),
  totalCents: z.number().int(),
  orders: z.array(
    z.object({
      id: shortcodeSchema("purchase"),
      name: z.string().nullable(),
      date: z.iso.date().nullable(),
      cents: z.number().int(),
    }),
  ),
});

export type NoPaymentFoundScope = z.infer<typeof noPaymentFoundScope>;
