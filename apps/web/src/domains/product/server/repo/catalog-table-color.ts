import type { ProductColorFact } from "@cubby/schemas/color";
import { vendorId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  resolveProductColor,
  type ColorBook,
} from "~/domains/color/server/policy/resolve-color";

/** What resolving a Product's color reads beside its color text (alias p). */
export const productShadeSql = sql`p."brandId" AS "colorBrandId", p."colorFamily",
  p."secondaryColorFamily", p."colorSwatchHex", p."secondaryColorSwatchHex"`;

export const productShade = z.object({
  colorBrandId: vendorId.nullable(),
  colorFamily: z.string().nullable(),
  secondaryColorFamily: z.string().nullable(),
  colorSwatchHex: z.string().nullable(),
  secondaryColorSwatchHex: z.string().nullable(),
});

/** The color to draw for a Product, or null when nothing states one. */
export function catalogColor(
  book: ColorBook,
  { colorBrandId: brandId, ...shade }: z.infer<typeof productShade>,
  color: string | null,
): ProductColorFact | null {
  const fact = resolveProductColor(book, {
    brandId,
    color,
    colorFamily: shade.colorFamily,
    secondaryColorFamily: shade.secondaryColorFamily,
    colorSwatchHex: shade.colorSwatchHex,
    secondaryColorSwatchHex: shade.secondaryColorSwatchHex,
  });
  return fact.name || fact.families.length ? fact : null;
}
