import { gardenGuidesDocument } from "@cubby/schemas/garden-guide";
import { expect, it } from "vite-plus/test";

import { plantingGuides } from "./garden-guides";

it("validates cross-references and unique keys in the shipped garden guide", () => {
  expect(gardenGuidesDocument.safeParse(plantingGuides).error).toBeUndefined();
});
