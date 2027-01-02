import { UNRESOLVABLE_ENTITY_FILTER } from "@cubby/schemas/values/filter";
import { describe, expect, it } from "vite-plus/test";

import { search as expense } from "~/entity/generated/entity-search.expense.gen";
import { search as financialAccount } from "~/entity/generated/entity-search.financialAccount.gen";
import { search as financialTransaction } from "~/entity/generated/entity-search.financialTransaction.gen";
import { search as image } from "~/entity/generated/entity-search.image.gen";
import { search as inventory } from "~/entity/generated/entity-search.inventory.gen";
import { search as location } from "~/entity/generated/entity-search.location.gen";
import { search as meal } from "~/entity/generated/entity-search.meal.gen";
import { search as product } from "~/entity/generated/entity-search.product.gen";
import { search as project } from "~/entity/generated/entity-search.project.gen";
import { search as purchase } from "~/entity/generated/entity-search.purchase.gen";
import { search as recipe } from "~/entity/generated/entity-search.recipe.gen";
import { search as task } from "~/entity/generated/entity-search.task.gen";

const allEntitySearchModules = import.meta.glob<{
  search: {
    schema: { shape: Record<string, unknown> };
    defaults: Record<string, unknown>;
  };
}>("../../entity/generated/entity-search.*.gen.ts", { eager: true });

describe("detail filter link route contracts", () => {
  it("keeps Product, Location, and exact Inventory facets across navigation", () => {
    expect(
      product.schema.parse({
        brandId: "VEN-ABCDE",
        model: "2853-20",
        category: "CAT-2224",
        tags: "M18",
        ingredient: "ING-4K7M",
        location: "LOC-2ABC,__none__",
      }),
    ).toMatchObject({
      brandId: "VEN-ABCDE",
      model: "2853-20",
      category: "CAT-2224",
      tags: "M18",
      ingredient: "ING-4K7M",
      location: "LOC-2ABC,__none__",
    });

    expect(
      location.schema.parse({
        type: "shelf",
        product: "PRD-4K7M",
        parent: "LOC-2ABC",
      }),
    ).toMatchObject({
      type: "shelf",
      product: "PRD-4K7M",
      parent: "LOC-2ABC",
    });

    expect(
      inventory.schema.parse({
        productId: "prd-4k7m",
        locationId: " loc-2abc ",
      }),
    ).toMatchObject({
      productId: "PRD-4K7M",
      locationId: "LOC-2ABC",
    });
  });

  it("exposes each entity's literal filter keys to typed links", () => {
    const parsedProduct = product.schema.parse({ brandId: "VEN-ABCDE" });
    const parsedLocation = location.schema.parse({ type: "shelf" });
    const parsedTask = task.schema.parse({ status: "in_progress" });

    // Compile-time proof that each generated search output spells literal keys
    // without widening to a string index signature.
    type Assert<T extends true> = T;
    type IsLiteralKey<T, K extends PropertyKey> = string extends keyof T
      ? false
      : K extends keyof T
        ? true
        : false;
    const _literalChecks: [
      Assert<IsLiteralKey<typeof parsedProduct, "brandId">>,
      Assert<IsLiteralKey<typeof parsedProduct, "model">>,
      Assert<IsLiteralKey<typeof parsedProduct, "tags">>,
      Assert<IsLiteralKey<typeof parsedLocation, "type">>,
      Assert<IsLiteralKey<typeof parsedTask, "status">>,
    ] = [true, true, true, true, true];
    const _rejectUnknown = (
      p: typeof parsedProduct,
      l: typeof parsedLocation,
      t: typeof parsedTask,
    ) => [
      // @ts-expect-error unknown filter keys must not typecheck on product search
      p.unknownFilterKey,
      // @ts-expect-error unknown filter keys must not typecheck on location search
      l.unknownFilterKey,
      // @ts-expect-error unknown filter keys must not typecheck on task search
      t.unknownFilterKey,
    ];
    expect(_literalChecks).toEqual([true, true, true, true, true]);
    expect(_rejectUnknown(parsedProduct, parsedLocation, parsedTask)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    expect(parsedProduct.model).toBeUndefined();
    expect(parsedProduct.tags).toBeUndefined();
  });

  it("names every schema key in defaults so stripSearchParams sees them all", () => {
    const entries = Object.values(allEntitySearchModules).map((m) => m.search);
    expect(entries.length).toBeGreaterThan(20);
    for (const { schema, defaults } of entries) {
      expect(Object.keys(defaults)).toEqual(Object.keys(schema.shape));
      expect(
        Object.values(defaults).every((value) => value === undefined),
      ).toBe(true);
    }
  });

  it("keeps malformed filters safe without widening exact entity scopes", () => {
    const malformedKnownValues = [
      [task.schema, { status: "almost_done" }, undefined],
      [
        product.schema,
        { category: "not_a_category" },
        UNRESOLVABLE_ENTITY_FILTER,
      ],
      [
        product.schema,
        { ingredient: "ingredient name" },
        UNRESOLVABLE_ENTITY_FILTER,
      ],
      [location.schema, { type: "planet" }, undefined],
      [location.schema, { parent: "Kitchen" }, UNRESOLVABLE_ENTITY_FILTER],
      [project.schema, { statuses: "planning,almost_done" }, undefined],
      [project.schema, { parent: "Project name" }, UNRESOLVABLE_ENTITY_FILTER],
      [task.schema, { trade: "magic" }, undefined],
      [task.schema, { project: "Project name" }, UNRESOLVABLE_ENTITY_FILTER],
      [expense.schema, { lineKind: "subtotal" }, undefined],
      [expense.schema, { costType: "unknown" }, undefined],
      [expense.schema, { lineBasis: "guess" }, undefined],
      [purchase.schema, { vendor: "Vendor name" }, UNRESOLVABLE_ENTITY_FILTER],
      [financialAccount.schema, { identity: "mortgage" }, undefined],
      [financialTransaction.schema, { kind: "withdrawal" }, undefined],
      [financialTransaction.schema, { status: "settled" }, undefined],
      [
        financialTransaction.schema,
        { accountId: "Visa" },
        UNRESOLVABLE_ENTITY_FILTER,
      ],
      [meal.schema, { mealType: "supper" }, undefined],
      [meal.schema, { mealKind: "delivery" }, undefined],
      [recipe.schema, { sourceType: "Magazine" }, undefined],
      [recipe.schema, { source: "Joy of Cooking" }, UNRESOLVABLE_ENTITY_FILTER],
      [image.schema, { status: "PROCESSING" }, undefined],
      [
        inventory.schema,
        { productId: "Milwaukee drill" },
        UNRESOLVABLE_ENTITY_FILTER,
      ],
      [
        inventory.schema,
        { locationId: "LOC-0OIL" },
        UNRESOLVABLE_ENTITY_FILTER,
      ],
    ] as const;

    for (const [schema, search, expected] of malformedKnownValues) {
      const result = schema.safeParse(search);
      // oxlint-disable-next-line vitest/valid-expect -- The second argument is an assertion label for this table-driven check.
      expect(result.success, JSON.stringify(search)).toBe(true);
      if (!result.success) continue;
      for (const key of Object.keys(search)) {
        const actual = Object.entries(result.data).find(
          ([parsedKey]) => parsedKey === key,
        )?.[1];
        expect(actual, `${JSON.stringify(search)}: ${key}`).toBe(expected);
      }
    }
  });
});
