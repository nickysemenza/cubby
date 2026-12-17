import { expect, it } from "vite-plus/test";

import { referenceName } from "./produce-reference";

it("matches only the same raw form and variety across packaging and aliases", () => {
  expect(referenceName("Green onions (scallions), 1 bunch", "scallions")).toBe(
    "Onions, spring or scallions (includes tops and bulb), raw",
  );
  expect(referenceName("Organic asparagus", "asparagus")).toBe(
    "Asparagus, raw",
  );
  expect(referenceName("Red bell peppers", "red bell pepper")).toBe(
    "Peppers, bell, red, raw",
  );
  expect(
    referenceName("Frozen Brussels sprouts", "Brussels sprouts"),
  ).toBeUndefined();
  expect(referenceName("Green cabbage", "red cabbage")).toBeUndefined();
  expect(referenceName("Cilantro paste", "cilantro")).toBeUndefined();
  expect(referenceName("Canned pineapple", "pineapple")).toBeUndefined();
});
