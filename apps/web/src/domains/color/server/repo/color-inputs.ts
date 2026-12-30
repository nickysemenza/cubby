import type { ProductId } from "@cubby/schemas/identifiers";

import type { ProductColorInputs } from "~/domains/color/server/policy/resolve-color";
import { assignmentsInForceByRecord } from "~/server/ai/fields/repo/field-decisions";
import type { Database } from "~/server/db/database";
import { product } from "~/server/db/schema";

/** The Product columns `resolveProductColor` reads. */
export const productColorColumns = {
  brandId: product.brandId,
  color: product.color,
  colorFamily: product.colorFamily,
  secondaryColorFamily: product.secondaryColorFamily,
  colorSwatchHex: product.colorSwatchHex,
};

type NoColor = Pick<ProductColorInputs, "noColor" | "noSecondColor">;

/**
 * Who said a product has no color, or no second one. Only an empty column needs
 * asking about, so callers pass the products whose name would fill it in.
 */
export async function loadNoColor(
  db: Database,
  productIds: readonly ProductId[],
): Promise<Map<ProductId, NoColor>> {
  const held = await assignmentsInForceByRecord(db, "product", productIds, [
    "colorFamily",
    "secondaryColorFamily",
  ]);
  return new Map(
    productIds.flatMap((id) => {
      const fields = held.get(id);
      return fields
        ? [
            [
              id,
              {
                noColor: fields.has("colorFamily"),
                noSecondColor: fields.has("secondaryColorFamily"),
              },
            ] as const,
          ]
        : [];
    }),
  );
}

/** Whether the product keeps any color value of its own, a lone shade too. */
export const hasOwnColor = (
  row: Pick<
    ProductColorInputs,
    "colorFamily" | "secondaryColorFamily" | "colorSwatchHex"
  >,
) =>
  row.colorFamily !== null ||
  row.secondaryColorFamily !== null ||
  row.colorSwatchHex !== null;
