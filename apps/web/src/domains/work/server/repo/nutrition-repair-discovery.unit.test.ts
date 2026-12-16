import { testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import type { Database } from "~/server/db";
import * as databaseCore from "~/server/db/helpers/core";

import { labelEvidence } from "./nutrition-label-evidence";
import { stageNutritionRepair } from "./nutrition-repair";
import {
  discoverNutritionRepairs,
  previewNutritionCatalogPage,
  singlePackageAmount,
} from "./nutrition-repair-discovery";

vi.mock("./nutrition-usda", () => ({
  BRANDED_REVIEW_PREFIX: "USDA branded match",
  discoverFoods: vi.fn(async () => new Map()),
  reviewBrandedFood: vi.fn(async () => null),
}));
vi.mock("~/domains/product/server/repo/nutrition-facts", () => ({
  loadStoredNutritionProducts: vi.fn(async () => []),
}));
vi.mock("./nutrition-impact", () => ({
  nutritionImpact: vi.fn(async () => ({ recipes: [], portions: [] })),
}));
vi.mock("./nutrition-label-evidence", () => ({
  labelEvidence: vi.fn(async () => new Map()),
}));
vi.mock("./nutrition-repair", () => ({
  COUNT_UNITS: ["each"],
  stageNutritionRepair: vi.fn(),
}));

const db = fromPartial<Database>({});
const usda = { findFoodsBatch: vi.fn(), listFoods: vi.fn() };
const limit = vi.fn();

beforeEach(() => {
  const query = {
    select: vi.fn(),
    from: vi.fn(),
    innerJoin: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    limit,
  };
  for (const method of [
    query.select,
    query.from,
    query.innerJoin,
    query.where,
    query.orderBy,
  ])
    method.mockReturnValue(query);
  vi.spyOn(databaseCore, "getDb").mockReturnValue(fromPartial(query));
  limit.mockReset().mockResolvedValue([]);
  vi.mocked(stageNutritionRepair)
    .mockReset()
    .mockResolvedValue({ staged: true });
});

afterEach(() => vi.restoreAllMocks());

describe("single-container nutrition repair discovery", () => {
  it.each([
    ["Example Cereal Bag 11 oz", { value: 11, unit: "oz" }],
    ["Whole grain oats, 1.5 kilogram pouch", { value: 1.5, unit: "kg" }],
    ["Cereal box 400g", { value: 400, unit: "g" }],
    ["Granola bag 1 pound", { value: 1, unit: "lb" }],
    ["Granola 11 oz", null],
    ["Tomatoes can 400 g", { value: 400, unit: "g" }],
    ["Flour, 2 lb", { value: 2, unit: "lb" }],
    ["Flakes box serving size 35 g", null],
    ["Cereal box 20 g per serving", null],
    ["Granola bag 11 oz, pack of 4", null],
    ["Granola pouch 4 x 11 oz", null],
    ["Granola bag 11 oz / 312 g", null],
    ["Milk box 8 fl oz", null],
    ["Granola bag 0 oz", null],
    ["Granola bag 1/2 lb", null],
    ["Cereal box 4–6 oz", null],
    ["Granola pouch 12 g protein", null],
  ])("reads conservative package evidence from %s", (name, expected) => {
    expect(singlePackageAmount(name)).toEqual(expected);
  });

  it("can propose a photo serving when the package weight is already known", async () => {
    const ingredientId = testShortcode("ingredient", "rye");
    const id = testShortcode("product", "rye-meal");
    const label = {
      servingGrams: 40,
      nutrients: { kcal: 135 },
      source: "Example package photo",
    };
    limit.mockResolvedValue([
      {
        ingredientId,
        productId: id,
        rowId: "grain",
        name: "Rye meal bag 400 g",
        needsLabel: true,
        hasMapping: true,
      },
    ]);
    vi.mocked(labelEvidence).mockResolvedValueOnce(new Map([["grain", label]]));
    await discoverNutritionRepairs(db, usda);
    expect(stageNutritionRepair).toHaveBeenCalledWith(
      db,
      {
        ingredientId,
        products: [{ id, label, source: label.source }],
      },
      usda,
    );
  });
  it("groups products by ingredient and skips an ambiguous multipack", async () => {
    const ingredientId = testShortcode("ingredient", "grouped-oats");
    limit.mockResolvedValue([
      {
        ingredientId,
        productId: testShortcode("product", "oats-a"),
        rowId: "oats-a",
        name: "Oat granola pouch 11 oz",
      },
      {
        ingredientId,
        productId: testShortcode("product", "oats-b"),
        rowId: "oats-b",
        name: "Oat granola bag 10 oz",
      },
      {
        ingredientId,
        productId: testShortcode("product", "oats-c"),
        rowId: "oats-c",
        name: "Oat granola 12 oz box pack of 3",
      },
    ]);
    expect(await discoverNutritionRepairs(db, usda)).toEqual({
      considered: 3,
      staged: 1,
    });
    expect(stageNutritionRepair).toHaveBeenCalledOnce();
    expect(vi.mocked(stageNutritionRepair).mock.calls[0]?.[1]).toMatchObject({
      ingredientId,
      products: [
        {
          id: testShortcode("product", "oats-a"),
          packageAmount: { value: 11, unit: "oz" },
        },
        {
          id: testShortcode("product", "oats-b"),
          packageAmount: { value: 10, unit: "oz" },
        },
      ],
    });
  });

  it("counts staged groups toward its budget so an unchanged group cannot starve later work", async () => {
    limit.mockResolvedValue(
      Array.from({ length: 6 }, (_, index) => ({
        ingredientId: testShortcode("ingredient", `group-${index}`),
        productId: testShortcode("product", `package-${index}`),
        rowId: `package-${index}`,
        name: "Cereal box 400 g",
      })),
    );
    vi.mocked(stageNutritionRepair).mockResolvedValueOnce({ staged: false });
    expect(await discoverNutritionRepairs(db, usda)).toEqual({
      considered: 6,
      staged: 3,
    });
    expect(stageNutritionRepair).toHaveBeenCalledTimes(4);
  });
});

it("paginates inactive catalog proposals without staging them", async () => {
  const ingredientId = testShortcode("ingredient", "catalog-oats");
  const first = {
    ingredientId,
    productId: testShortcode("product", "catalog-oats-a"),
    rowId: "first",
    name: "Oat flakes pouch 400 g",
    priority: 3,
  };
  const second = {
    ...first,
    productId: testShortcode("product", "catalog-oats-b"),
    rowId: "second",
  };
  limit.mockResolvedValueOnce([first, second]).mockResolvedValueOnce([second]);
  const catalog = { ...usda, suggestForProduct: vi.fn() };
  const page = await previewNutritionCatalogPage(db, catalog, { batchSize: 1 });
  expect(limit).toHaveBeenCalledWith(2);
  expect(page.considered).toBe(1);
  expect(page.ingredients[0]?.products).toMatchObject([
    {
      id: first.productId,
      use: "inactive",
      existingServing: null,
      proposedServing: null,
      change: { packageAmount: { value: 400, unit: "g" } },
    },
  ]);
  expect(page.nextBatch).toMatchObject({ id: first.productId, priority: 3 });
  const next = await previewNutritionCatalogPage(db, catalog, {
    batchSize: 1,
    after: page.nextBatch!,
  });
  expect(next.ingredients[0]?.products[0]?.id).toBe(second.productId);
  expect(next.nextBatch).toBeNull();
  expect(stageNutritionRepair).not.toHaveBeenCalled();
});
