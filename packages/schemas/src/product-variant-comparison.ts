import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

const relation = z.object({
  relation: z.enum(["same", "different", "unknown"]),
});

/** Closed model judgments plus the original source titles used as evidence. */
export const productVariantComparison = withNativeMeta(
  z.object({
    color: relation,
    size: relation,
    evidence: z.object({
      firstTitle: z.string(),
      secondTitle: z.string(),
    }),
  }),
  { nativeRecord: true },
);
export type ProductVariantComparison = z.infer<typeof productVariantComparison>;
