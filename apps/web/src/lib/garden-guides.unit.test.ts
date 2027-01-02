import { gardenGuidesDocument } from "@cubby/schemas/garden-guide";
import { expect, it } from "vite-plus/test";

import { plantingGuides } from "./garden-guides";

it("validates cross-references and unique keys in the shipped garden guide", () => {
  expect(gardenGuidesDocument.safeParse(plantingGuides).error).toBeUndefined();
});

it("has no duplicate planting window rows within any crop", () => {
  for (const guide of plantingGuides.guides) {
    const seen = new Set<string>();
    for (const window of guide.windows) {
      const signature = JSON.stringify(window);
      expect(seen.has(signature), `duplicate window on ${guide.key}`).toBe(
        false,
      );
      seen.add(signature);
    }
  }
});
