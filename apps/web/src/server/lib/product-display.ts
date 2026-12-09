import {
  type getAllUnitMappingsFromProduct,
  productWasmInputs,
  toUnitMapping,
} from "~/lib/unit-mapping-utils";
import { wasm } from "~/server/wasm";

/** Page display uses one Worker WASM call; authored inputs remain available to editors. */
export const getProductDisplays = (
  products: readonly Parameters<typeof getAllUnitMappingsFromProduct>[0][],
) =>
  wasm
    .product_display_batch(
      products.map((product) => ({
        id: product.id,
        price: product.price,
        ...productWasmInputs(product),
      })),
    )
    .map((display) => ({
      unitPriceMappings: display.mappings.map(toUnitMapping),
      unitPrice: {
        natural: display.natural ?? null,
        perGram: display.per_gram ?? null,
      },
    }));
