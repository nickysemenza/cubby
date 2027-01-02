import { dataQuality } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { computedFieldEnvelope } from "@cubby/schemas/field-envelope";
import { productCategoryShortcode } from "@cubby/schemas/identifiers";
import { productCategorySummary } from "@cubby/schemas/product-category-fields";
import { productCost } from "@cubby/schemas/product-fields";
import type { ReactNode } from "react";
import { z } from "zod";

import {
  CategoryLabel,
  CategoryLabelById,
} from "~/entity/presentation/category-label";
import { formatUnits } from "~/lib/number-format";
import { NoneValue } from "~/ui/primitives/none-value";

import { EntityQualityFact } from "./data-quality-value";
import { ProductCostValue } from "./product-cost-value";

type ProductListItem = EntityFieldEnvelopeRead<"product", "list">;

/** `label`: a value's known display name, shown while its record resolves. */
type CompactFieldContext = { label?: string };
type CompactFieldRenderer = <TRecord extends object>(
  record: TRecord,
  context?: CompactFieldContext,
) => ReactNode | undefined;

function checkedRenderer<TSchema extends z.ZodType>(
  schema: TSchema,
  render: (
    record: z.output<TSchema>,
    context: CompactFieldContext,
  ) => ReactNode,
): CompactFieldRenderer {
  return <TRecord extends object>(
    record: TRecord,
    context: CompactFieldContext = {},
  ) => {
    const parsed = schema.safeParse(record);
    return parsed.success ? render(parsed.data, context) : undefined;
  };
}

const qualityRow = z.object({
  id: z.string(),
  fields: z.object({ dataQuality: computedFieldEnvelope(dataQuality) }),
});

const costRow = z.object({
  fields: z.object({ cost: computedFieldEnvelope(productCost) }),
});
const categoryRow = z.object({ category: productCategorySummary.nullable() });
const externalIdsRow = z.object({
  externalIds: z.array(z.object({ source: z.string() })),
});

const productCostValue = checkedRenderer(costRow, (record) => (
  <ProductCostValue envelope={record.fields.cost} />
));

const resolvedCategory = checkedRenderer(categoryRow, (record) => (
  <CategoryLabel category={record.category} />
));
// A proposed value carries only the stored code, never the resolved path.
const categoryCodeRow = z.object({ categoryId: productCategoryShortcode });
const categoryById = checkedRenderer(categoryCodeRow, (record, context) => (
  <CategoryLabelById id={record.categoryId} name={context.label} />
));
const productCategory: CompactFieldRenderer = (record, context) =>
  resolvedCategory(record, context) ?? categoryById(record, context);

const productExternalIds = checkedRenderer(externalIdsRow, (record) => {
  const ids = record.externalIds;
  const sourceLabels = ids.map((id) => id.source).join(", ");
  return ids.length > 0 ? (
    <span
      className="block truncate text-xs text-muted-foreground"
      title={sourceLabels}
    >
      {sourceLabels}
    </span>
  ) : (
    <NoneValue />
  );
});

// Both the stored category reference and the shelf's resolved projection have
// the same domain value. The row schema checks it before the renderer reads it.
const productRenderers = {
  categoryId: productCategory,
  category: productCategory,
  cost: productCostValue,
  externalIds: productExternalIds,
} satisfies Partial<
  Record<
    keyof ProductListItem | keyof ProductListItem["fields"],
    CompactFieldRenderer
  >
>;

const quantityRow = z.object({
  productQuantity: z.number().nullish(),
  productQuantityUnit: z.string().nullish(),
  printedQuantity: z.number().nullish(),
});

/** The product quantity with its unit, else the count the receipt printed. */
const expenseQuantity: CompactFieldRenderer = (record) => {
  const parsed = quantityRow.safeParse(record);
  if (!parsed.success) return undefined;
  const { productQuantity, productQuantityUnit, printedQuantity } = parsed.data;
  if (productQuantity != null)
    return (
      <span className="tabular-nums">
        {formatUnits(productQuantity)}
        {productQuantityUnit ? ` ${productQuantityUnit}` : null}
      </span>
    );
  return printedQuantity == null ? undefined : (
    <span
      className="text-muted-foreground tabular-nums"
      title="Printed on the receipt"
    >
      {formatUnits(printedQuantity)}
    </span>
  );
};

/** A row-backed domain renderer shared by lists, relation tables, and shelves. */
export function compactFieldRendererFor(
  entity: Entity,
  fieldKey: string,
): CompactFieldRenderer | null {
  if (fieldKey === "dataQuality")
    return checkedRenderer(qualityRow, (record) => (
      <EntityQualityFact
        entity={entity}
        id={record.id}
        envelope={record.fields.dataQuality}
      />
    ));
  if (entity === "expense" && fieldKey === "productQuantity")
    return expenseQuantity;
  if (entity !== "product") return null;
  return (
    Object.entries(productRenderers).find(([key]) => key === fieldKey)?.[1] ??
    null
  );
}
