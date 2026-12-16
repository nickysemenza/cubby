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

import { stageNutritionRepair } from "./nutrition-repair";
import {
  discoverNutritionRepairs,
  singlePackageAmount,
} from "./nutrition-repair-discovery";

vi.mock("./nutrition-repair", () => ({ stageNutritionRepair: vi.fn() }));

const db = fromPartial<Database>({});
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
    [
      "Protein-Packed Honey Oat Granola Bag Ready to Eat 11 oz",
      { value: 11, unit: "oz" },
    ],
    ["Whole grain oats, 1.5 kilogram pouch", { value: 1.5, unit: "kg" }],
    ["Cereal box 400g", { value: 400, unit: "g" }],
    ["Granola bag 1 pound", { value: 1, unit: "lb" }],
    ["Granola 11 oz", null],
    ["Granola bag 11 oz, pack of 4", null],
    ["Granola pouch 4 x 11 oz", null],
    ["Granola bag 11 oz / 312 g", null],
    ["Milk box 8 fl oz", null],
    ["Granola bag 0 oz", null],
  ])("reads conservative package evidence from %s", (name, expected) => {
    expect(singlePackageAmount(name)).toEqual(expected);
  });

  it("groups products by ingredient and skips an ambiguous multipack", async () => {
    const ingredientId = testShortcode("ingredient", "grouped-oats");
    limit.mockResolvedValue([
      {
        ingredientId,
        productId: testShortcode("product", "oats-a"),
        name: "Oat granola pouch 11 oz",
      },
      {
        ingredientId,
        productId: testShortcode("product", "oats-b"),
        name: "Oat granola bag 10 oz",
      },
      {
        ingredientId,
        productId: testShortcode("product", "oats-c"),
        name: "Oat granola 12 oz box pack of 3",
      },
    ]);
    expect(await discoverNutritionRepairs(db)).toEqual({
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
        name: "Cereal box 400 g",
      })),
    );
    vi.mocked(stageNutritionRepair).mockResolvedValueOnce({ staged: false });
    expect(await discoverNutritionRepairs(db)).toEqual({
      considered: 6,
      staged: 3,
    });
    expect(stageNutritionRepair).toHaveBeenCalledTimes(4);
  });
});
