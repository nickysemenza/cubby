import { z } from "zod";
import { productShortcode } from "./identifier-fields";

/** Live Products sharing one brand and model; the member merges them through the Product merge. */
export const duplicateProductIdentitySchema = z.object({
  brandName: z.string().nullable(),
  model: z.string(),
  products: z.array(
    z.object({
      id: productShortcode,
      name: z.string(),
      gtins: z.array(z.string()),
      sources: z.array(z.string()),
    }),
  ),
});
