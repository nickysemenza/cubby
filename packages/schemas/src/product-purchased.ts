import { z } from "zod";

import {
  expenseShortcode,
  productShortcode,
  purchaseShortcode,
} from "./identifiers";

const paidLines = z.object({
  knownUnitCount: z.number().nonnegative(),
  orderCount: z.number().int().nonnegative(),
  unknownQuantityCount: z.number().int().nonnegative(),
  lines: z.array(
    z.object({
      expenseId: expenseShortcode,
      expenseName: z.string().nullable(),
      purchase: z
        .object({ id: purchaseShortcode, name: z.string().nullable() })
        .nullable(),
      date: z.iso.date().nullable(),
      /** Packs; null when the line was weighed or states no quantity. */
      quantity: z.number().nonnegative().nullable(),
      /** What a weighed line bought, such as `0.12 lb`. */
      weight: z.string().nullish(),
    }),
  ),
});

export const productPurchased = paidLines.extend({
  /** This Product's own purchases in words, such as `3 units (6 oz)`. */
  quantityLabel: z.string().nullish(),
  /**
   * Purchases of kits that contain this Product, with quantities in units of
   * this Product. The totals above count only its own lines. Left out of a
   * vendor's own list.
   */
  viaKits: z
    .array(
      paidLines.extend({
        kit: z.object({ id: productShortcode, name: z.string() }),
      }),
    )
    .optional(),
});

export type ProductPurchased = z.infer<typeof productPurchased>;
