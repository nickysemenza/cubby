import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductCategoryFeature } from "@cubby/schemas/product-category-fields";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import type { EntityActionRow } from "~/entity/actions/entity-actions";
import { entityDetailFor } from "~/entity/entity-detail";

const productDetailOut = productFieldEnvelopeSchemas.detail;

const featureRow = z.object({
  fields: productDetailOut.shape.fields.pick({ categoryFeature: true }),
});

/**
 * What the row's category is for. Undefined when the row does not carry it: a
 * nested record's row and a typed shortcode name a product and nothing else.
 */
export function rowCategoryFeature(
  row: unknown,
): ProductCategoryFeature | null | undefined {
  const parsed = featureRow.safeParse(row);
  return parsed.success
    ? (fieldValueOf(parsed.data.fields.categoryFeature) ?? null)
    : undefined;
}

/** The row's own answer, or the product record's when the row has none. */
export function useRowCategoryFeature(row: EntityActionRow) {
  const own = rowCategoryFeature(row);
  const record = useQuery({
    ...entityDetailFor("product").queryOptions(row.id),
    enabled: own === undefined,
  });
  return {
    feature: own === undefined ? rowCategoryFeature(record.data) : own,
    isPending: own === undefined && record.isPending,
  };
}
