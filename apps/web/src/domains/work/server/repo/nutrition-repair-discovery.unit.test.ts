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

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import type { Database } from "~/server/db";
import * as databaseCore from "~/server/db/helpers/core";

import { labelEvidence } from "./nutrition-label-evidence";
import { stageNutritionRepair } from "./nutrition-repair";
import {
  discoverNutritionRepairs,
  previewNutritionCatalogPage,
  singlePackageAmount,
  stageNutritionCatalogPage,
} from "./nutrition-repair-discovery";
import { reviewBrandedFood } from "./nutrition-usda";

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- discovery imports its USDA lookups directly; the stub keeps the test off USDA.
vi.mock("./nutrition-usda", () => ({
  BRANDED_REVIEW_PREFIX: "USDA branded match",
  discoverFoods: vi.fn(async () => new Map()),
  reviewBrandedFood: vi.fn(async () => null),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- discovery imports its repositories directly; the stub keeps the test off a database.
vi.mock("~/domains/product/server/repo/nutrition-facts", () => ({
  loadStoredNutritionProducts: vi.fn(async () => []),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- discovery imports its repositories directly; the stub keeps the test off a database.
vi.mock("./nutrition-impact", () => ({
  nutritionImpact: vi.fn(async () => ({ recipes: [], portions: [] })),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- discovery imports its repositories directly; the stub keeps the test off a database.
vi.mock("./nutrition-label-evidence", () => ({
  labelEvidence: vi.fn(async () => new Map()),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the spy records staged repairs without writing them.
vi.mock("./nutrition-repair", () => ({
  COUNT_UNITS: ["each"],
  stageNutritionRepair: vi.fn(),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the spy records Needs-you questions without writing them.
vi.mock("~/domains/needs-you/server/repo/needs-you", () => ({
  upsertNeedsYouQuestion: vi.fn(),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the stub runs the locked section without an advisory lock.
vi.mock("~/server/db/money-lock", () => ({
  withMoneyLock: (db: Database, run: (db: Database) => unknown) => run(db),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the stub serves question rows without a database.
vi.mock("~/server/db/repository-access.boundary", () => ({
  repositoryQueries: () => ({
    select: () => ({ from: () => ({ where: readQuestions }) }),
    update: () => ({ set: updateQuestions }),
  }),
}));

const db = fromPartial<Database>({});
const usda = { findFoodsBatch: vi.fn(), listFoods: vi.fn() };
const limit = vi.fn();
const readQuestions = vi.fn();
const updateQuestions = vi.fn();

beforeEach(() => {
  const query = {
    select: vi.fn(),
    from: vi.fn(),
    innerJoin: vi.fn(),
    where: vi.fn(),
    groupBy: vi.fn(),
    having: vi.fn(),
    orderBy: vi.fn(),
    limit,
  };
  for (const method of [
    query.select,
    query.from,
    query.innerJoin,
    query.where,
    query.groupBy,
    query.having,
    query.orderBy,
  ])
    method.mockReturnValue(query);
  vi.spyOn(databaseCore, "getDb").mockReturnValue(fromPartial(query));
  limit.mockReset().mockResolvedValue([]);
  readQuestions.mockReset().mockResolvedValue([]);
  updateQuestions.mockReset().mockReturnValue({ where: vi.fn() });
  vi.mocked(reviewBrandedFood).mockReset().mockResolvedValue(null);
  vi.mocked(upsertNeedsYouQuestion)
    .mockReset()
    .mockImplementation(async (_db, { dedupeKey }) =>
      fromPartial({ dedupeKey }),
    );
  vi.mocked(stageNutritionRepair)
    .mockReset()
    .mockResolvedValue({ staged: true });
});

describe("catalog package-label questions", () => {
  const ingredientId = testShortcode("ingredient", "catalog-cereal");
  const clusterKey = `nutrition-label-conflict:${ingredientId}`;
  const catalog = { ...usda, suggestForProduct: vi.fn() };
  const row = (name: string, priority = 0) => ({
    ingredientId,
    ingredientRowId: "example-ingredient",
    productId: testShortcode("product", name),
    rowId: name,
    name,
    priority,
    hasMapping: true,
  });
  const first = row("First cereal");
  const second = row("Second cereal");
  const inactive = row("Inactive cereal", 3);

  const stagePage = async (
    rows: ReturnType<typeof row>[],
    options: Parameters<typeof previewNutritionCatalogPage>[2] = {},
  ) => {
    limit.mockResolvedValue(rows);
    const page = await previewNutritionCatalogPage(db, catalog, options);
    return stageNutritionCatalogPage(db, catalog, {
      ...options,
      revision: page.revision,
    });
  };

  it("opens one ingredient question and retains each active product's candidates across pages", async () => {
    vi.mocked(reviewBrandedFood).mockImplementation(async (_db, product) => ({
      conflict: product.rowId === first.rowId ? [1, 2] : [3, 4],
    }));
    const firstPage = await stagePage([first, second], { batchSize: 1 });
    expect(firstPage.labelQuestions).toBe(1);
    const firstQuestion = vi.mocked(upsertNeedsYouQuestion).mock.calls[0]![1];
    expect(firstQuestion).toMatchObject({
      clusterKey,
      primaryEntity: "ingredient",
      primaryShortcode: ingredientId,
      metadata: {
        products: [
          { id: first.productId, name: first.name, candidateFdcIds: [1, 2] },
        ],
      },
    });
    readQuestions.mockResolvedValue([{ ...firstQuestion, status: "open" }]);
    const nextPage = await stagePage([second, inactive], {
      after: firstPage.nextBatch!,
    });
    expect(nextPage.labelQuestions).toBe(0);
    const mergedQuestion = vi.mocked(upsertNeedsYouQuestion).mock.calls[1]![1];
    expect(mergedQuestion.dedupeKey).toBe(firstQuestion.dedupeKey);
    expect(mergedQuestion.actions[0]?.id).not.toBe(
      firstQuestion.actions[0]?.id,
    );
    expect(mergedQuestion.prompt).toContain(first.name);
    expect(mergedQuestion.prompt).toContain(second.name);
    expect(mergedQuestion.metadata?.products).toEqual(
      expect.arrayContaining([
        { id: first.productId, name: first.name, candidateFdcIds: [1, 2] },
        { id: second.productId, name: second.name, candidateFdcIds: [3, 4] },
      ]),
    );
    expect(mergedQuestion.metadata?.products).toHaveLength(2);

    readQuestions.mockResolvedValue([{ ...mergedQuestion, status: "open" }]);
    await stagePage([{ ...first, priority: 3 }]);
    const remainingQuestion = vi.mocked(upsertNeedsYouQuestion).mock
      .calls[2]![1];
    expect(remainingQuestion.dedupeKey).toBe(mergedQuestion.dedupeKey);
    expect(remainingQuestion.metadata?.products).toEqual([
      { id: second.productId, name: second.name, candidateFdcIds: [3, 4] },
    ]);
  });

  it("keeps conflicting matches visible but does not ask again for a label already proposed from a photo", async () => {
    vi.mocked(reviewBrandedFood).mockResolvedValue({ conflict: [1, 2] });
    const label = {
      servingGrams: 35,
      nutrients: { kcal: 125 },
      source: "Package label example",
    };
    vi.mocked(labelEvidence).mockResolvedValueOnce(
      new Map([[first.rowId, label]]),
    );
    limit.mockResolvedValue([{ ...first, needsLabel: true }]);
    const page = await previewNutritionCatalogPage(db, catalog);
    expect(page.ingredients[0]?.products[0]).toMatchObject({
      change: { label },
      candidateFdcIds: [1, 2],
      requestPackageLabel: false,
    });
  });

  it("carries an off-page legacy question forward without reopening dismissed products", async () => {
    vi.mocked(reviewBrandedFood).mockResolvedValue({ conflict: [3, 4] });
    const legacy = {
      dedupeKey: `nutrition-label-conflict:${first.productId}`,
      primaryEntity: "product",
      primaryShortcode: first.productId,
      status: "open",
      prompt: `Add the current package label for ${first.name}`,
      metadata: { candidateFdcIds: [1, 2] },
    };
    readQuestions.mockResolvedValue([
      legacy,
      {
        ...legacy,
        dedupeKey: `nutrition-label-conflict:${second.productId}`,
        primaryShortcode: second.productId,
        status: "dismissed",
      },
    ]);
    expect((await stagePage([second])).labelQuestions).toBe(1);
    expect(updateQuestions).toHaveBeenCalledWith(
      expect.objectContaining({ status: "dismissed" }),
    );
    const grouped = vi.mocked(upsertNeedsYouQuestion).mock.calls[0]![1];
    expect(grouped.metadata?.products).toEqual([
      { id: first.productId, name: first.name, candidateFdcIds: [1, 2] },
    ]);
    readQuestions.mockResolvedValue([
      { ...grouped, status: "open" },
      { ...legacy, status: "dismissed", metadata: { superseded: true } },
    ]);
    await stagePage([inactive]);
    expect(upsertNeedsYouQuestion).toHaveBeenCalledOnce();
    expect(updateQuestions).toHaveBeenCalledOnce();

    readQuestions.mockResolvedValue([{ ...grouped, status: "dismissed" }]);
    await stagePage([first]);
    expect(upsertNeedsYouQuestion).toHaveBeenCalledOnce();
  });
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
    ["Flour bag .5 lb", { value: 0.5, unit: "lb" }],
    ["Flour, .5 lb", { value: 0.5, unit: "lb" }],
    ["Flakes box serving size 35 g", null],
    ["Cereal box 20 g per serving", null],
    ["Granola bag 11 oz, pack of 4", null],
    ["Granola pouch 4 x 11 oz", null],
    ["Granola pouch 4 x .5 lb", null],
    ["Granola bag 11 oz / 312 g", null],
    ["Milk box 8 fl oz", null],
    ["Granola bag 0 oz", null],
    ["Granola bag 1/2 lb", null],
    ["Granola bag 1 / .5 lb", null],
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
