import { recipeUpdateData } from "./generated/entity-contracts.recipe.gen";
import { describe, expect, it } from "vite-plus/test";
import { recipeSectionsInput } from "./recipe-fields";

const sectionId = "00000000-0000-4000-8000-000000000001";

describe("recipe section updates", () => {
  it.each(["ingredients", "instructions"] as const)(
    "preserves an explicit clear of %s on an existing section",
    (key) => {
      const update = { sections: [{ id: sectionId, [key]: [] }] };
      expect(recipeUpdateData.parse(update).sections).toEqual(update.sections);
    },
  );

  it("preserves omitted sections and omitted fields on existing sections", () => {
    expect(recipeUpdateData.parse({})).not.toHaveProperty("sections");
    expect(
      recipeUpdateData.parse({ sections: [{ id: sectionId }] }).sections,
    ).toEqual([{ id: sectionId }]);
  });

  it("rejects repeated existing section IDs in the generated update data", () => {
    const result = recipeUpdateData.safeParse({
      sections: [{ id: sectionId, ingredients: [] }, { id: sectionId }],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ code: "custom", path: ["sections", 1, "id"] }),
    );
  });

  it("accepts multiple new sections with omitted IDs", () => {
    const sections = [{ name: "Sauce" }, { name: "Filling" }];
    expect(recipeUpdateData.parse({ sections }).sections).toEqual(sections);
  });

  it.each(["ingredients", "instructions"] as const)(
    "requires at least one item when %s is supplied for a new section",
    (key) => {
      const section = { [key]: [] };
      expect(recipeUpdateData.safeParse({ sections: [section] }).success).toBe(
        false,
      );
      expect(
        recipeSectionsInput.safeParse([{ ...section, id: sectionId }]).success,
      ).toBe(false);
    },
  );
});
