import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  productUnitPriceDetailFields,
  projectProductUnitPrices,
} from "./list-enrichment";
import { resolveProductPricing } from "./pricing";

const baseProduct = {
  id: testShortcode("product", "PRD-2345"),
  unitMappings: [],
  food: null,
  labelNutrition: null,
};

describe("unitPriceDetailLabel average counts", () => {
  it("appends 'average of N' from winning averaged groups only, leaving short unitPriceLabel unchanged", () => {
    const projected = projectProductUnitPrices({
      product: baseProduct,
      price: null,
      measuredPrices: [],
      averagePrices: [
        { unit: "lb", price: 32, count: 2, estimated: false },
        { unit: "bunch", price: 3, count: 1, estimated: false },
        { unit: "lb", price: 48, count: 1, estimated: true },
      ],
      service: false,
    });
    expect(projected.values.unitPriceLabel).toBe("$2/oz · $0.071/g");
    expect(projected.values.unitPriceDetailLabel).toBe(
      "$2/oz · $0.071/g · average of 2",
    );
  });

  it("uses 'average of N estimated prices' when every contributing group is an estimate", () => {
    const projected = projectProductUnitPrices({
      product: baseProduct,
      price: null,
      measuredPrices: [],
      averagePrices: [{ unit: "lb", price: 32, count: 2, estimated: true }],
      service: false,
    });
    expect(projected.values.unitPriceLabel).toBe("$2/oz · $0.071/g");
    expect(projected.values.unitPriceDetailLabel).toBe(
      "$2/oz · $0.071/g · average of 2 estimated prices",
    );

    const detail = productUnitPriceDetailFields({
      ...baseProduct,
      price: null,
      category: null,
      pricing: resolveProductPricing(
        undefined,
        null,
        [],
        [{ unit: "lb", price: 32, count: 2, estimated: true }],
      ),
    });
    expect(detail.unitPriceDetailLabel).toBe(
      "$2/oz · $0.071/g · average of 2 estimated prices",
    );
  });

  it("adds nothing for a single averaged price, legacy non-averaged price, or service product", () => {
    const single = projectProductUnitPrices({
      product: baseProduct,
      price: null,
      measuredPrices: [],
      averagePrices: [{ unit: "lb", price: 32, count: 1, estimated: false }],
      service: false,
    });
    expect(single.values.unitPriceLabel).toBe("$2/oz · $0.071/g");
    expect(single.values.unitPriceDetailLabel).toBe("$2/oz · $0.071/g");

    const legacy = projectProductUnitPrices({
      product: baseProduct,
      price: 5,
      measuredPrices: [],
      service: false,
    });
    expect(legacy.values.unitPriceLabel).toBe("$5/ea");
    expect(legacy.values.unitPriceDetailLabel).toBe("$5/ea");

    const service = projectProductUnitPrices({
      product: baseProduct,
      price: null,
      measuredPrices: [],
      averagePrices: [{ unit: "lb", price: 32, count: 3, estimated: false }],
      service: true,
    });
    expect(service.values.unitPriceLabel).toBeNull();
    expect(service.values.unitPriceDetailLabel).toMatch(/^Not applicable/u);
  });
});
