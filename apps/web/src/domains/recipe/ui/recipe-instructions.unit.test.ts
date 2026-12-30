import { describe, expect, it } from "vite-plus/test";

import { lookupIngredientRef } from "./recipe-instructions";

describe("lookupIngredientRef", () => {
  const powder = { id: "powder", amount: "2 g" };
  const onion = { id: "onion", amount: "80 g" };
  const cloves = { id: "cloves", amount: "3 g" };
  const refs = new Map([
    ["onion powder", powder],
    ["yellow onion", onion],
    ["garlic cloves", cloves],
  ]);

  it("leaves ambiguous short names unlinked while keeping an exact name", () => {
    expect(lookupIngredientRef(refs, "onion")).toBeUndefined();
    expect(lookupIngredientRef(refs, "Yellow onion")).toBe(onion);
  });

  it("allows a unique whole-word match and refuses a partial word", () => {
    expect(lookupIngredientRef(refs, "garlic")).toBe(cloves);
    expect(lookupIngredientRef(refs, "gar")).toBeUndefined();
  });
});
