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
      quantity: z.number().nonnegative().nullable(),
    }),
  ),
});

export const productPurchased = paidLines.extend({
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
