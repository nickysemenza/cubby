import { isServiceProductCategory } from "@cubby/schemas/product-category-fields";
import {
  productAveragePrice,
  type ProductAveragePrice,
  productMeasuredPrice,
  type ProductMeasuredPrice,
} from "@cubby/schemas/product-fields";
import { rawProductList } from "@cubby/schemas/product-raw-read";
import type {
  RawProductList,
  RawProductDetail,
} from "@cubby/schemas/product-raw-read";
import { z } from "zod";

import {
  getProductDisplays,
  type ProductMappingInput,
} from "~/lib/unit-mapping-utils";
import { unitPriceLabel } from "~/server/generic/list/repo/list-display-labels";

// Nested categories are already public here; applicability comes from the selected price decision.
const unitPriceReadInput = rawProductList.pick({
  id: true,
  unitMappings: true,
  food: true,
  labelNutrition: true,
});

const measuredPricesSchema = z.array(productMeasuredPrice);
const averagePricesSchema = z.array(productAveragePrice);

type ProductAveragedPrices = ReturnType<
  typeof getProductDisplays
>[number]["averaged"];

const SERVICE_UNIT_PRICE_DETAIL_LABEL =
  "Not applicable—charges may cover different periods, usage, or seats. See Cost.";

const formatUnitPriceDetailLabel = (
  label: string | null,
  averaged: ProductAveragedPrices,
  service: boolean,
): string | null => {
  if (service) return SERVICE_UNIT_PRICE_DETAIL_LABEL;
  if (label === null || averaged === null || averaged.count <= 1) return label;
  const allEstimated =
    averaged.groups.length > 0 &&
    averaged.groups.every((group) => group.estimated);
  const countText = allEstimated
    ? `average of ${averaged.count} estimated prices`
    : `average of ${averaged.count}`;
  return `${label} · ${countText}`;
};

type ProductUnitPriceProjection = Pick<
  RawProductDetail,
  "unitPriceMappings"
> & {
  service: boolean;
  values: Pick<RawProductList, "unitPrice" | "unitPriceLabel"> & {
    unitPriceDetailLabel: Exclude<
      RawProductDetail["unitPriceDetailLabel"],
      undefined
    >;
  };
};

/** Public quotes use the selected valuation; private aggregates remain calculation evidence. */
export function projectProductUnitPrices({
  product,
  price,
  measuredPrices,
  averagePrices,
  service,
}: {
  product: unknown;
  price: number | null;
  measuredPrices: readonly ProductMeasuredPrice[];
  averagePrices?: readonly ProductAveragePrice[];
  service: boolean;
}): ProductUnitPriceProjection {
  const [projection] = projectProductUnitPriceBatch([
    { product, price, measuredPrices, averagePrices, service },
  ]);
  if (!projection) throw new Error("Product display batch omitted its input");
  return projection;
}

export function projectProductUnitPriceBatch(
  requests: readonly Parameters<typeof projectProductUnitPrices>[0][],
): ProductUnitPriceProjection[] {
  const prepared = requests.map(
    ({ product, price, measuredPrices, averagePrices }) => ({
      ...unitPriceReadInput.parse(product),
      price,
      measuredPrices: measuredPricesSchema.parse(measuredPrices),
      ...(averagePrices !== undefined
        ? { averagePrices: averagePricesSchema.parse(averagePrices) }
        : {}),
    }),
  );
  const displays = getProductDisplays(prepared);
  return requests.map(({ service }, index) => {
    const display = displays[index];
    if (!display) throw new Error("Product display batch omitted its input");
    const { unitPriceMappings, unitPrice: comparable } = display;
    const unitPrice =
      service || (comparable.natural === null && comparable.perGram === null)
        ? null
        : comparable;
    const label = unitPriceLabel(unitPrice);
    return {
      unitPriceMappings,
      service,
      values: {
        unitPrice,
        unitPriceLabel: label,
        unitPriceDetailLabel: formatUnitPriceDetailLabel(
          label,
          display.averaged,
          service,
        ),
      },
    };
  });
}

/** Detail labels and explanation evidence come from the same product display batch. */
export const productUnitPriceDetailFields = (
  product: Omit<ProductMappingInput, "measuredPrices"> &
    Pick<RawProductList, "category" | "pricing">,
): Pick<RawProductDetail, "unitPriceMappings" | "unitPriceDetailLabel"> => {
  const service = isServiceProductCategory(product.category);
  const [display] = getProductDisplays([
    {
      ...product,
      price: product.pricing.effectivePrice,
      measuredPrices: service ? [] : (product.pricing.measuredPrices ?? []),
      ...(service
        ? { averagePrices: [] }
        : product.pricing.averagePrices != null
          ? { averagePrices: product.pricing.averagePrices }
          : {}),
    },
  ]);
  if (!display) throw new Error("Product display batch omitted its input");
  return {
    unitPriceMappings: display.unitPriceMappings,
    unitPriceDetailLabel: formatUnitPriceDetailLabel(
      unitPriceLabel(display.unitPrice),
      display.averaged,
      service,
    ),
  };
};
