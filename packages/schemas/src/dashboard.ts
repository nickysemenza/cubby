import { mapRecord } from "@cubby/shared";
import { withNativeMeta } from "@cubby/shared/native-schema-meta";
import { z } from "zod";
import { countableEntities } from "./generated/entity-roster.gen";

export const dashboardCountsOut = withNativeMeta(
  z.object({
    ...mapRecord(countableEntities, () => z.number().int()),
    usdaFoods: z.number().int(),
    usdaFoodsAvailable: z.boolean().optional(),
    ledgerParty: z.number().int().optional(),
    ledgerTransfer: z.number().int().optional(),
    vendorAccount: z.number().int().optional(),
    productCategory: z.number().int().optional(),
    device: z.number().int().optional(),
    spendingCategory: z.number().int().optional(),
  }),
  { nativeCodable: true },
);

export type DashboardCountsOut = z.infer<typeof dashboardCountsOut>;

/** The complete local snapshot; USDA remains a separate live worker read. */
export const dashboardLocalCounts = dashboardCountsOut
  .omit({ usdaFoods: true, usdaFoodsAvailable: true })
  .required();
export type DashboardLocalCounts = z.infer<typeof dashboardLocalCounts>;
