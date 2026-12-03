/** Private tool-report inputs; public report leaves select canonical field envelopes. */
import { z } from "zod";
import { productShortcode } from "./identifier-fields";

export const rawToolProductIdentity = z.object({
  productId: productShortcode,
  productName: z.string(),
  brandName: z.string().nullable(),
});
