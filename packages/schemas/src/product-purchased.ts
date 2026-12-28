import { z } from "zod";

import { expenseShortcode, purchaseShortcode } from "./identifiers";

export const productPurchased = z.object({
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

export type ProductPurchased = z.infer<typeof productPurchased>;
