import { describe, expect, it } from "vite-plus/test";

import {
  areIncompatibleIngredientForms,
  classifySalt,
  isSafeIngredientAlias,
} from "./alias-guard";

describe("classifySalt", () => {
  it("classifies distinct salt grinds", () => {
    expect(classifySalt("Diamond Crystal kosher salt")).toBe("diamond_crystal");
    expect(classifySalt("Morton kosher salt")).toBe("morton_kosher");
    expect(classifySalt("Morton iodized table salt")).toBe("fine_or_table");
    expect(classifySalt("fine sea salt")).toBe("fine_or_table");
    expect(classifySalt("table salt")).toBe("fine_or_table");
    expect(classifySalt("Maldon flaky sea salt")).toBe("flaky");
    expect(classifySalt("coarse sea salt")).toBe("coarse_sea");
    expect(classifySalt("kosher salt")).toBeNull();
    expect(classifySalt("sea salt")).toBeNull();
  });
});

describe("areIncompatibleIngredientForms", () => {
  it("blocks merging incompatible salt crystal classes", () => {
    expect(
      areIncompatibleIngredientForms(
        "fine sea salt",
        "Diamond Crystal kosher salt",
      ),
    ).toBe(true);
    expect(
      areIncompatibleIngredientForms(
        "Morton kosher salt",
        "Diamond Crystal kosher salt",
      ),
    ).toBe(true);
    expect(
      areIncompatibleIngredientForms(
        "Diamond Crystal kosher salt",
        "Diamond Crystal salt",
      ),
    ).toBe(false);
  });

  it("blocks merging solid ice onto liquid water", () => {
    expect(areIncompatibleIngredientForms("ice cubes", "water")).toBe(true);
    expect(areIncompatibleIngredientForms("ice", "cold water")).toBe(true);
    expect(areIncompatibleIngredientForms("warm water", "water")).toBe(false);
  });
});

describe("isSafeIngredientAlias", () => {
  it("rejects quantity- and clause-polluted aliases and incompatible forms", () => {
    expect(
      isSafeIngredientAlias(
        "plus 2½ teaspoons kosher salt",
        "Diamond Crystal kosher salt",
      ),
    ).toBe(false);
    expect(
      isSafeIngredientAlias("cilantro leaves and stems plus more", "cilantro"),
    ).toBe(false);
    expect(
      isSafeIngredientAlias("Several long cilantro sprigs", "cilantro"),
    ).toBe(false);
    expect(
      isSafeIngredientAlias("fine sea salt", "Diamond Crystal kosher salt"),
    ).toBe(false);
    expect(isSafeIngredientAlias("ice cubes", "water")).toBe(false);
    expect(isSafeIngredientAlias("coriander leaves", "cilantro")).toBe(true);
    expect(
      isSafeIngredientAlias("kosher salt", "Diamond Crystal kosher salt"),
    ).toBe(true);
  });
});
