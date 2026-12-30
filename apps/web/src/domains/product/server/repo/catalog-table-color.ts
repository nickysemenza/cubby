import type { ProductColorFact } from "@cubby/schemas/color";
import { vendorId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  resolveProductColor,
  type ColorBook,
} from "~/domains/color/server/policy/resolve-color";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";

/** Somebody decided an empty family of alias p stays empty. */
const heldEmptySql = (slot: "colorFamily" | "secondaryColorFamily") =>
  sql`coalesce((SELECT d.kind <> ${"release"} FROM "Decision" d
    WHERE d.subject = ${recordScopeKey("product", "")} || p.id::text
      AND d.channel = ${"assignment"} AND d.slot = ${slot}
    ORDER BY d.at DESC, d.id DESC LIMIT 1), false)`;

/** What resolving a Product's color reads beside its color text (alias p). */
export const productShadeSql = sql`p."brandId" AS "colorBrandId", p."colorFamily",
  p."secondaryColorFamily", p."colorSwatchHex",
  p."colorFamily" IS NULL AND ${heldEmptySql("colorFamily")} AS "noColor",
  p."secondaryColorFamily" IS NULL AND ${heldEmptySql("secondaryColorFamily")} AS "noSecondColor"`;

export const productShade = z.object({
  colorBrandId: vendorId.nullable(),
  colorFamily: z.string().nullable(),
  secondaryColorFamily: z.string().nullable(),
  colorSwatchHex: z.string().nullable(),
  noColor: z.boolean(),
  noSecondColor: z.boolean(),
});

/** The color to draw for a Product, or null when nothing states one. */
export function catalogColor(
  book: ColorBook,
  { colorBrandId: brandId, ...shade }: z.infer<typeof productShade>,
  color: string | null,
): ProductColorFact | null {
  const fact = resolveProductColor(book, {
    // First: a caller's row also carries the product's own, blank color text.
    ...shade,
    brandId,
    color,
  });
  return fact.name || fact.families.length ? fact : null;
}
