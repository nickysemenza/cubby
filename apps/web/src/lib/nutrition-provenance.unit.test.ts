import { foodSummary } from "@cubby/schemas/usda-food";
import { describe, expect, it } from "vite-plus/test";

import { mock } from "~/lib/test/mock-schema";

import {
  preparationCue,
  productNutritionProvenance,
} from "./nutrition-provenance";

const food = mock(foodSummary, {
  overrides: {
    fdc_id: 900001,
    foodInfo: {
      data_type: "sr_legacy_food",
      description: "Grain, example, cooked",
    },
  },
});

describe("productNutritionProvenance", () => {
  it("names the USDA record and its data type", () => {
    const provenance = productNutritionProvenance({
      labelNutrition: null,
      food,
    });
    expect(provenance).toMatchObject({
      source: "usda",
      usda: {
        fdcId: 900001,
        dataType: "sr_legacy_food",
        description: "Grain, example, cooked",
      },
    });
    expect(provenance?.detail).toBe(provenance?.usda?.dataTypeLabel);
  });

  it("prefers the package label but keeps the linked USDA record", () => {
    expect(
      productNutritionProvenance({
        labelNutrition: {
          servingGrams: 30,
          nutrients: { kcal: 120 },
          source: null,
        },
        food,
        brandName: "Example Brand",
      }),
    ).toMatchObject({
      source: "label",
      detail: "Example Brand",
      usda: { fdcId: 900001 },
    });
  });

  it("is null without any nutrition source", () => {
    expect(
      productNutritionProvenance({ labelNutrition: null, food: null }),
    ).toBeNull();
    expect(productNutritionProvenance(null)).toBeNull();
  });
});

describe("preparationCue", () => {
  it.each([
    ["Rice, white, long-grain, raw", "raw"],
    ["Beans, black, cooked, boiled, with salt", "cooked, boiled"],
    ["Beans, black, cooked, boiled, drained, with salt", "cooked, boiled"],
    ["Pasta, dry, not cooked", "dry"],
    ["Broccoli, frozen, unprepared", "frozen"],
    ["Cheese, cheddar", null],
  ])("reads %s as %s", (description, cue) => {
    expect(preparationCue(description)).toBe(cue);
  });
});
