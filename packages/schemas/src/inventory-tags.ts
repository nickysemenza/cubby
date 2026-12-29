import { z } from "zod";

export const inventoryTag = z
  .string()
  .normalize()
  .trim()
  .overwrite((tag) => tag.replace(/\s+/gu, " "))
  .min(1)
  .max(120)
  .refine(
    (tag) => !/\p{Cc}/u.test(tag),
    "Tags cannot contain control characters.",
  );
export type InventoryTag = z.infer<typeof inventoryTag>;

export const inventoryTagGroup = z
  .object({
    tags: z.array(inventoryTag).min(1),
    quantity: z.number().positive(),
  })
  .meta({ id: "InventoryTagGroup" });
export type InventoryTagGroup = z.infer<typeof inventoryTagGroup>;
